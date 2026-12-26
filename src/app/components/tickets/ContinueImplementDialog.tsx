// KAIZEN202612-097 コメントの「⋯」の「この返信で実装を続ける」の確認モーダル。
//
// 前回「AIで実装」で手順をコピーしたときの条件（ai_implement_conditions）を並べて見せ、
// 「実行する」で、同じ条件の手順書（返信の内容と「前回止まったところから続ける」決まりを前に置いたもの）をコピーする。
// ブランチは新しく作らず、前回のブランチに積む。
//
// 押せないとき（理由を出す）
//   ・前回の条件が残っていない（「AIで実装」を開くボタンを出す）
//   ・前回のキーが失効・期限切れ・見つからない・復号できない
//   ・前回のブランチが見つからない（ブランチ管理・チケットのブランチの記録に無い、または GitHub から消えた）

import { useEffect, useMemo, useRef, useState } from "react";
import { Sparkles } from "lucide-react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { useToast } from "@/app/contexts/ToastContext";
import { copyText } from "@/lib/clipboard";
import { htmlToMarkdown } from "@/app/lib/helpers";
import { buildCommentLink } from "@/app/lib/commentLink";
import { listApiKeys, revealApiKey, type ApiKeyRow } from "@/app/lib/apiKeys";
import { loadImplementConditions, type SavedImplementConditions } from "@/app/lib/aiImplementConditions";
import {
  IMPLEMENT_STEPS, buildContinuePrompt, hotfixBranchOf, type ImplementFlow,
} from "@/app/lib/apiImplementPrompt";
import { useFixBranches } from "@/app/components/tickets/AiFixPanel";

export interface ContinueImplementDialogProps {
  ticket: { id: string; wbs: string; title: string; parentId?: string | null };
  childCount: number;
  projectId: string;
  projectName: string;
  projectSlug: string;
  /** 続けるもとにしたコメント（返信） */
  comment: { id: string; authorName: string; content: string };
  zIndex?: number;
  onClose: () => void;
  /** 前回の条件が残っていないとき、「AIで実装」を開く */
  onOpenAiImplement: () => void;
}

const formatJst = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};

const excerpt = (text: string, max = 80) => {
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max)}…` : one;
};

export function ContinueImplementDialog({
  ticket, childCount, projectId, projectName, projectSlug, comment, zIndex = 330, onClose, onOpenAiImplement,
}: ContinueImplementDialogProps) {
  const { toast } = useToast();

  // undefined … 読み込み中、null … 残っていない
  const [saved, setSaved] = useState<SavedImplementConditions | null | undefined>(undefined);
  const [keyRow, setKeyRow] = useState<ApiKeyRow | null | undefined>(undefined);
  const [plainKey, setPlainKey] = useState<string | null>(null);
  const [keyError, setKeyError] = useState<string | null>(null);
  const [keyLoading, setKeyLoading] = useState(false);
  const branches = useFixBranches(projectId, ticket.id, ticket.parentId ?? null);

  useEffect(() => {
    let alive = true;
    void loadImplementConditions(ticket.id).then(r => { if (alive) setSaved(r); });
    return () => { alive = false; };
  }, [ticket.id]);

  // 前回のキーを探して復号する。キーを入れずにコピーしていた（キーを見られない人）ときは何もしない
  useEffect(() => {
    if (!saved?.apiKeyId) { setKeyRow(null); return; }
    let alive = true;
    setKeyLoading(true);
    void (async () => {
      const rows = await listApiKeys(projectId).catch(() => [] as ApiKeyRow[]);
      if (!alive) return;
      const row = rows.find(k => k.id === saved.apiKeyId) ?? null;
      setKeyRow(row);
      if (!row) { setKeyError("前回のAPIキーが見つかりません（削除されたか、見る権限がありません）。"); setKeyLoading(false); return; }
      if (row.revokedAt) { setKeyError(`前回のAPIキー「${row.name}」は失効しています。`); setKeyLoading(false); return; }
      if (row.expiresAt && new Date(row.expiresAt).getTime() < Date.now()) {
        setKeyError(`前回のAPIキー「${row.name}」は有効期限が切れています。`); setKeyLoading(false); return;
      }
      const result = await revealApiKey(row.id);
      if (!alive) return;
      setKeyLoading(false);
      if (result.ok) { setPlainKey(result.plainKey); return; }
      setKeyError(result.needsReissue
        ? `前回のAPIキー「${row.name}」は以前の方式で発行されているため、手順書へ埋め込めません。`
        : `前回のAPIキー「${row.name}」を読み込めませんでした（${result.error}）。`);
    })();
    return () => { alive = false; };
  }, [saved?.apiKeyId, projectId]);

  const cond = saved?.condition ?? null;
  const commentText = useMemo(() => htmlToMarkdown(comment.content ?? "").trim(), [comment.content]);
  const commentUrl = projectSlug ? buildCommentLink(projectSlug, ticket.wbs, comment.id) : null;

  /** 前回のブランチ。ブランチを作らなかったときは null（今のブランチのまま続ける） */
  const prevBranch = useMemo(() => {
    if (!cond || !cond.selection.branch) return null;
    if (cond.flow) return cond.flow.hotfix ? hotfixBranchOf(ticket.wbs) : cond.flow.branch;
    // 入れ先を選ばないリポジトリでは、AI が名前を決めている。記録に残っている最新のブランチを使う
    const hit = (branches ?? []).find(b => b.repo === cond.repo && !b.deleted);
    return hit?.name ?? null;
  }, [cond, branches, ticket.wbs]);

  const branchFound = !cond || !cond.selection.branch
    ? true
    : branches === null ? null
      : !!prevBranch && branches.some(b => b.repo === cond.repo && b.name === prevBranch && !b.deleted);

  /** 続きの入れ先とブランチ。前回のブランチに積む（新しく作らない） */
  const flow: ImplementFlow | null = useMemo(() => {
    if (!cond || !cond.selection.branch || !prevBranch) return null;
    if (cond.flow) return { ...cond.flow, create: false, branch: cond.flow.hotfix ? cond.flow.branch : prevBranch };
    const rec = (branches ?? []).find(b => b.repo === cond.repo && b.name === prevBranch);
    const target = rec?.target || cond.defaultBranch || "";
    return {
      target, branch: prevBranch, create: false, hotfix: false,
      isProd: !cond.defaultBranch || target === cond.defaultBranch,
      prodBranch: cond.defaultBranch ?? target, defaultBranch: cond.defaultBranch ?? target,
    };
  }, [cond, prevBranch, branches]);

  const loading = saved === undefined || (!!saved?.apiKeyId && (keyRow === undefined || keyLoading)) || branchFound === null;

  const blockedReason: string | null =
    loading ? "前回の条件を読み込んでいます"
      : !cond ? "前回の条件が残っていません"
        : keyError ? keyError
          : branchFound === false ? "前回のブランチが見つかりません"
            : null;

  const prompt = useMemo(() => {
    if (!cond || blockedReason) return "";
    const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
    return buildContinuePrompt({
      baseUrl, projectName, wbs: ticket.wbs, title: ticket.title,
      target: { isChild: !!ticket.parentId, childCount: ticket.parentId ? 0 : childCount },
      selection: cond.selection, repo: cond.repo, defaultBranch: cond.defaultBranch, flow,
      sql: cond.sql, deploy: cond.deploy, plainKey: plainKey ?? undefined,
    }, { url: commentUrl, authorName: comment.authorName, text: commentText });
  }, [cond, blockedReason, projectName, ticket.wbs, ticket.title, ticket.parentId, childCount, flow, plainKey, commentUrl, comment.authorName, commentText]);

  const runningRef = useRef(false);
  const [running, setRunning] = useState(false);
  const handleRun = async () => {
    // BUG-05 連打で2回コピー・2回閉じる処理が走らないようにする
    if (runningRef.current || blockedReason || !prompt) return;
    runningRef.current = true;
    setRunning(true);
    try {
      if (await copyText(prompt)) {
        onClose();
        toast("コピーしました。AI に貼ってください");
      } else {
        toast("コピーできませんでした。もう一度押してください", "error");
      }
    } finally {
      runningRef.current = false;
      setRunning(false);
    }
  };

  const rows: { label: string; value: string }[] = cond && saved ? [
    { label: "コピーした日時", value: `${formatJst(saved.copiedAt)}${saved.copiedBy ? ` ／ ${saved.copiedBy}` : ""}` },
    { label: "どこまでやるか", value: IMPLEMENT_STEPS.filter(s => cond.selection[s.id]).map(s => s.label).join("・") || "（なし）" },
    { label: "最後に進めるステータス", value: cond.selection.status ? cond.selection.finalStatus : "（ステータスを更新しない）" },
    { label: "リポジトリ", value: cond.repo ?? "（未接続）" },
    { label: "前回のブランチ", value: !cond.selection.branch ? "（ブランチを作らない。今のブランチのまま）" : prevBranch ?? "（見つかりません）" },
    { label: "マージ", value: cond.selection.merge ? `する（${cond.flow?.target ?? flow?.target ?? cond.defaultBranch ?? "既定ブランチ"} へ）` : "しない" },
    { label: "SQL", value: cond.selection.merge && cond.sql ? `自動で実行する（${cond.sql.database}）` : "手で実行する" },
    { label: "動作確認", value: cond.operationCheck ? "クローズ後に動作確認する" : "しない" },
    {
      label: "APIキー",
      value: !saved.apiKeyId ? "（キーを入れずにコピー）"
        : keyRow ? `${keyRow.name}（末尾 ${plainKey ? plainKey.slice(-4) : "????"}）` : "（見つかりません）",
    },
    { label: "続けるもとの返信", value: `${comment.authorName || "（不明）"}：${excerpt(commentText) || "（本文なし）"}` },
  ] : [];

  return (
    <DialogShell title="この返信で実装を続けます" size="md" zIndex={zIndex} minHeight={0} onClose={onClose}
      footer={<>
        <BtnSecondary onClick={onClose}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void handleRun()} disabled={!!blockedReason} loading={running}>実行する</BtnPrimary>
      </>}>
      {saved === undefined ? (
        <InlineLoading label="前回の条件を読み込んでいます" />
      ) : !cond ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: "#B91C1C" }}>前回の条件が残っていません</p>
          <p style={{ fontSize: 12, color: "#6B635C", lineHeight: 1.7 }}>
            このチケットは、まだ「AIで実装」で手順をコピーしていないか、条件を残す前にコピーしています。「AIで実装」で条件を選んでコピーしてください。
          </p>
          <div>
            <button type="button" onClick={onOpenAiImplement}
              style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", borderRadius: 9, border: "1px solid #DDD6FE", background: "#F5F3FF", color: "#6D28D9", fontSize: 12, fontWeight: 700, cursor: "pointer" }}>
              <Sparkles style={{ width: 13, height: 13 }} />「AIで実装」を開く
            </button>
          </div>
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <p style={{ fontSize: 13, fontWeight: 700, color: "#1A1714" }}>前回と同じ条件で進めます。よろしいですか？</p>
          <dl style={{ display: "grid", gridTemplateColumns: "max-content 1fr", gap: "6px 14px", margin: 0, fontSize: 12 }}>
            {rows.map(r => (
              <div key={r.label} style={{ display: "contents" }}>
                <dt style={{ color: "#8A817A", fontWeight: 600, whiteSpace: "nowrap" }}>{r.label}</dt>
                <dd style={{ margin: 0, color: "#1A1714", wordBreak: "break-all" }}>{r.value}</dd>
              </div>
            ))}
          </dl>
          {blockedReason && !loading && (
            <p role="alert" style={{ fontSize: 12, fontWeight: 600, color: "#B91C1C", background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 8, padding: "8px 10px" }}>
              {blockedReason}
            </p>
          )}
          {loading && <InlineLoading label={blockedReason ?? "読み込んでいます"} />}
        </div>
      )}
    </DialogShell>
  );
}
