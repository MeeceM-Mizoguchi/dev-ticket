// 「AIで手直し」（KAIZEN202612-077）。チケット詳細の「API連携」（ApiIntegrationDialog）の1つのタブとして出す。
//
// 実装済みのチケットを、UAT・動作確認のあとに、元のブランチのまま AI に直させる手順書をコピーする。
// 「AIで実装」で既にある開発ブランチを選び直す手間を省き、AI が別のブランチを切って入れないようにするためのもの。
// 「AIで修正」（ENHA2-057）はチケットの項目を直すもので、こちらはコードを直す。
//
// 元のブランチは、ブランチ管理の記録（github_flow_branch_tickets・github_flow_branches）と、
// チケットから作ったブランチの記録（ticket_github_branches）から決める。子チケットに自分の記録が無ければ、親の記録を使う
// （子チケットは親のブランチで実装するため。TicketBranchSection と同じ）。
// AI が作ったPR（ticket-pull-create）は、親が main だけのリポジトリの feature/〈番号〉 も、PRを作った時点で記録に残る。
// 入れ先は、そのブランチの前回のPRのマージ先（github_flow_merges）。PRの記録が無ければ、記録の入れ先（parent_branch・base_branch）。
// main にマージ済み・マージ中か、GitHub にあるかは、fetchFlowState（baseMerge・live）で確かめる。
// 手順書の中身は src/app/lib/apiImplementPrompt.ts の buildFixPrompt が持つ。
// 「直してほしい内容」には画像も添付できる（KAIZEN202612-115）。画像は ticket-images の tickets/<チケットのID>/fix/ に置き、
// 手順書に URL の一覧と「必ず開いて見てから直す」の決まりが入る。モーダルを閉じたら（この画面が消えたら）画像の選択も消える。
import { useEffect, useMemo, useRef, useState } from "react";
import { Loader2, Terminal, KeyRound, AlertTriangle } from "lucide-react";
import { isSupabaseEnabled, supabase } from "@/lib/supabase";
import { copyText as copyToClipboard, copyTextWhenReady } from "@/lib/clipboard";
import { runbookEntryOrFull } from "@/app/lib/runbook";
import { CurlAllowHint } from "@/app/components/shared/CurlAllowHint";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import {
  listApiKeys, createApiKey, revealApiKey,
  isActiveKey, maskedKey, scopeLabel, canReadTickets, canUpdateStatus,
  type ApiKeyRow,
} from "@/app/lib/apiKeys";
import { buildFixPrompt, deployOf } from "@/app/lib/apiImplementPrompt";
import { fetchFlowState, reachesProd, type FlowState } from "@/app/lib/githubFlow";
import { submitOnModEnter } from "@/app/lib/submitKey";
import { BtnSpinner } from "@/app/components/shared/PageLoader";
import { CopyPromptButton } from "@/app/components/shared/CopyPromptButton";
import { SplitColumns, PromptFill, PromptViewer } from "@/app/components/tickets/ApiDialogSplit";
import { AiDialogFooter } from "@/app/components/shared/AiDialogFrame";
import { ImageAttachments } from "@/app/components/shared/ImageAttachments";
import { usePlan } from "@/app/contexts/PlanContext";

const GREEN = "#059669";
const PURPLE = "#7C3AED";

/** この画面から発行するキーの名前と期限。PRの作成に要るので、権限は「すべて」固定 */
const FIX_KEY_NAME = "AIで手直し用";
const FIX_KEY_DAYS = 90;

/** 手直しに使える元のブランチ1本ぶん */
export interface FixBranch {
  repo: string;
  name: string;
  /** ブランチ管理の記録の種類。チケットから作ったブランチの記録だけのときは null */
  kind: "dev" | "bundle" | "hotfix" | null;
  /** 入れ先（前回のPRのマージ先）。分からなければ空 */
  target: string;
  /** 前回のPRがマージ済みか（「マージまで進める」の既定） */
  lastMerged: boolean;
  /** GitHub から消えたことが記録にある */
  deleted: boolean;
  /** 記録の持ち主のチケット（子チケットは親の記録を使うことがある） */
  ownerId: string;
}

const keyOf = (b: Pick<FixBranch, "repo" | "name">) => `${b.repo}\n${b.name}`;

/** チケットの元のブランチを、DB の記録から集める。新しく実装したものから並べる。表が無い DB では空 */
async function loadFixBranches(projectId: string, ticketId: string, parentId: string | null): Promise<FixBranch[]> {
  const ids = parentId ? [ticketId, parentId] : [ticketId];
  const [flowRes, ghRes] = await Promise.all([
    // PR を作ったブランチだけ。「AIで実装」で手順をコピーしただけの記録（implemented_at が空）は使わない（KAIZEN202612-072）
    supabase!.from("github_flow_branch_tickets").select("ticket_id, branch_id")
      .eq("project_id", projectId).in("ticket_id", ids).not("implemented_at", "is", null)
      .order("implemented_at", { ascending: true }).order("branch_id", { ascending: true }),
    supabase!.from("ticket_github_branches").select("ticket_id, repo, branch_name, base_branch")
      .eq("project_id", projectId).in("ticket_id", ids)
      .order("created_at", { ascending: true }).order("id", { ascending: true }),
  ]);
  const flowRows = (flowRes.error ? [] : flowRes.data ?? []) as { ticket_id: string; branch_id: number }[];
  const ghRows = (ghRes.error ? [] : ghRes.data ?? []) as { ticket_id: string; repo: string; branch_name: string; base_branch: string | null }[];
  const has = (id: string) => flowRows.some(r => r.ticket_id === id) || ghRows.some(r => r.ticket_id === id);
  const ownerId = has(ticketId) ? ticketId : parentId && has(parentId) ? parentId : null;
  if (!ownerId) return [];

  const branchIds = flowRows.filter(r => r.ticket_id === ownerId).map(r => r.branch_id);
  const branchRes = branchIds.length
    ? await supabase!.from("github_flow_branches").select("id, repo, name, kind, parent_branch, deleted_at").in("id", branchIds)
    : { data: [], error: null };
  const byId = new Map(((branchRes.error ? [] : branchRes.data ?? []) as {
    id: number; repo: string; name: string; kind: FixBranch["kind"]; parent_branch: string | null; deleted_at: string | null;
  }[]).map(b => [b.id, b]));

  const out = new Map<string, FixBranch>();
  // 新しく実装したものを先に（既定で選ぶのは、最後に実装したブランチ）
  for (const id of [...branchIds].reverse()) {
    const b = byId.get(id);
    if (!b || b.kind === "bundle") continue;
    const k = keyOf(b);
    if (!out.has(k)) out.set(k, { repo: b.repo, name: b.name, kind: b.kind, target: b.parent_branch ?? "", lastMerged: false, deleted: !!b.deleted_at, ownerId });
  }
  for (const r of [...ghRows].reverse()) {
    if (r.ticket_id !== ownerId) continue;
    const k = keyOf({ repo: r.repo, name: r.branch_name });
    if (!out.has(k)) out.set(k, { repo: r.repo, name: r.branch_name, kind: null, target: r.base_branch ?? "", lastMerged: false, deleted: false, ownerId });
  }
  if (!out.size) return [];

  // 入れ先は前回のPRのマージ先。閉じたまま（マージしていない）PRは数えない
  const names = Array.from(new Set(Array.from(out.values(), b => b.name)));
  const { data: merges, error: mergeError } = await supabase!.from("github_flow_merges")
    .select("repo, head_branch, target_branch, state")
    .eq("project_id", projectId).in("head_branch", names).eq("pull_down", false).neq("state", "closed")
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (!mergeError) {
    for (const m of (merges ?? []) as { repo: string; head_branch: string; target_branch: string; state: string }[]) {
      const b = out.get(keyOf({ repo: m.repo, name: m.head_branch }));
      if (!b) continue;
      b.target = m.target_branch;
      b.lastMerged = m.state === "merged";
    }
  }
  return Array.from(out.values());
}

/**
 * チケットの元のブランチ。読み込み中は null。
 * 記録が1本も無ければ空（「AIで手直し」のタブを出さない）
 */
export function useFixBranches(projectId: string | undefined, ticketId: string | undefined, parentId?: string | null): FixBranch[] | null {
  const [list, setList] = useState<FixBranch[] | null>(null);
  useEffect(() => {
    setList(null);
    if (!isSupabaseEnabled || !projectId || !ticketId) { setList([]); return; }
    let alive = true;
    void loadFixBranches(projectId, ticketId, parentId ?? null)
      .then(r => { if (alive) setList(r); })
      .catch(() => { if (alive) setList([]); });
    return () => { alive = false; };
  }, [projectId, ticketId, parentId]);
  return list;
}

/** 手順書をコピーさせない理由（ブランチの状態）。コピーできるなら null */
function branchBlock(b: FixBranch, flow: FlowState | null, target: string): string | null {
  if (b.deleted) return "GitHub にこのブランチがありません。";
  if (!flow) return null;
  const t = flow.tickets[b.ownerId];
  if (b.kind === "hotfix") {
    // main・production に直接入れた一時的なブランチは、マージのあと消える
    return t?.branch === b.name && t.direct ? `このブランチは ${t.direct.into} に入っています（PR #${t.direct.number}）。` : null;
  }
  if (b.kind === "dev" && !flow.live.some(x => x.name === b.name)) return "GitHub にこのブランチがありません。";
  const m = flow.baseMerge?.[b.name];
  if (m?.state === "merged") return `このブランチは ${flow.base} にマージ済みです（PR #${m.number}）。`;
  // 入れ先が main のときは、このブランチから main への前回のPRが開いているだけなので、そのPRに積める
  if (m?.state === "merging" && !(target === flow.base && m.via === b.name)) return `このブランチは ${flow.base} へのマージ中です（PR #${m.number}）。`;
  return null;
}

export function AiFixPanel({ ticket, projectId, projectName, branches, keysRevision = 0, onKeyIssued, onClose, zIndexBase = 310, active = true }: {
  ticket: { id: string; wbs: string; title: string; parentId?: string | null };
  /**
   * このタブが今見えているか。ほかのタブを開いている間も画面に残すので、見えていないときは画像の貼り付け（Ctrl+V）を受けない
   * （ほかのタブで貼った画像が、手直しの画像に入らないようにする。KAIZEN202612-115）
   */
  active?: boolean;
  /** フッターの「閉じる」 */
  onClose: () => void;
  /** 「大きく表示」の枠を重ねる高さ */
  zIndexBase?: number;
  projectId: string;
  projectName: string;
  /** 元のブランチ（useFixBranches の結果。1本以上） */
  branches: FixBranch[];
  /** 変わったらキーの一覧を読み直す（同じ画面の「APIキー」タブで発行・失効したとき） */
  keysRevision?: number;
  onKeyIssued?: (row: ApiKeyRow) => void;
}) {
  const { userRole } = useAuth();
  const { toast } = useToast();
  const canManage = userRole === "admin" || userRole === "owner";

  const [branchSel, setBranchSel] = useState(() => (branches[0] ? keyOf(branches[0]) : ""));
  const branch = branches.find(b => keyOf(b) === branchSel) ?? branches[0];
  const [request, setRequest] = useState("");
  // 「直してほしい内容」に添付した画像（KAIZEN202612-115）。枚数の上限は、ほかの画像の添付と同じプランの上限
  const { plan } = usePlan();
  const [images, setImages] = useState<string[]>([]);
  const [imagesUploading, setImagesUploading] = useState(0);
  const [merge, setMerge] = useState(branch?.lastMerged ?? false);
  // ブランチを選び直したら、マージの既定もそのブランチの前回に合わせる
  useEffect(() => { setMerge(branch?.lastMerged ?? false); }, [branch?.repo, branch?.name, branch?.lastMerged]);

  // ── ブランチの状態（main にマージ済みか・GitHub にあるか） ──
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [flowLoading, setFlowLoading] = useState(true);
  const [flowError, setFlowError] = useState<string | null>(null);
  const flowTurn = useRef(0);
  const repo = branch?.repo ?? "";
  useEffect(() => {
    const mine = ++flowTurn.current;
    setFlow(null);
    setFlowError(null);
    if (!repo) { setFlowLoading(false); return; }
    setFlowLoading(true);
    fetchFlowState(projectId, repo, { light: true })
      .then(next => { if (mine === flowTurn.current) setFlow(next); })
      .catch(e => { if (mine === flowTurn.current) setFlowError((e as Error)?.message ?? "読み込めませんでした"); })
      .finally(() => { if (mine === flowTurn.current) setFlowLoading(false); });
  }, [projectId, repo]);

  // ── キー（「AIで実装」と同じ選び方。既定は「すべて」のキー） ──
  const [keysLoading, setKeysLoading] = useState(true);
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [selectedKeyId, setSelectedKeyId] = useState("");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  // どのキーの復号を済ませた（または実行中）か。発行直後のキーは平文が手元にあるので復号を省く
  const revealedForRef = useRef("");
  const [issuing, setIssuing] = useState(false);
  const issuingRef = useRef(false);
  const [issueError, setIssueError] = useState<string | null>(null);

  useEffect(() => {
    if (!isSupabaseEnabled || !projectId) { setKeysLoading(false); return; }
    let cancelled = false;
    void listApiKeys(projectId).then(rows => {
      if (cancelled) return;
      const active = rows.filter(isActiveKey);
      setKeys(active);
      const first = active.find(canUpdateStatus) ?? active.find(canReadTickets);
      setSelectedKeyId(prev => (prev && active.some(k => k.id === prev && canReadTickets(k)) ? prev : (first?.id ?? "")));
      setKeysLoading(false);
    });
    return () => { cancelled = true; };
  }, [projectId, keysRevision]);

  useEffect(() => {
    if (!selectedKeyId) { revealedForRef.current = ""; setRevealedKey(null); setRevealError(null); return; }
    if (revealedForRef.current === selectedKeyId) return;
    revealedForRef.current = selectedKeyId;
    let cancelled = false;
    let done = false;
    setRevealing(true);
    // 前のキーの平文を残したままにすると、復号中に押されたとき別のキー入りでコピーされる
    setRevealedKey(null);
    setRevealError(null);
    void revealApiKey(selectedKeyId).then(result => {
      done = true;
      if (cancelled) return;
      setRevealing(false);
      if (result.ok) { setRevealedKey(result.plainKey); return; }
      setRevealError(result.needsReissue
        ? "このキーは以前の方式で発行されているため、手順書へ埋め込めません。新しく発行し直してください。"
        : result.error);
    });
    return () => {
      cancelled = true;
      if (!done && revealedForRef.current === selectedKeyId) revealedForRef.current = "";
    };
  }, [selectedKeyId]);

  const handleQuickIssue = async () => {
    // BUG-05: state だけだと同じレンダーのハンドラが2回走ったとき両方すり抜け、キーが2本発行される
    if (issuingRef.current) return;
    issuingRef.current = true;
    setIssuing(true);
    setIssueError(null);
    try {
      const result = await createApiKey({ name: FIX_KEY_NAME, projectId, expiresInDays: FIX_KEY_DAYS, scope: "full" });
      if (!result.ok) { setIssueError(result.error); return; }
      revealedForRef.current = result.result.row.id;
      setRevealedKey(result.result.plainKey);
      setRevealing(false);
      setRevealError(null);
      setKeys(prev => [result.result.row, ...prev]);
      setSelectedKeyId(result.result.row.id);
      onKeyIssued?.(result.result.row);
      toast(`APIキー「${FIX_KEY_NAME}」を発行しました`);
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  };

  const readableKeys = keys.filter(canReadTickets);
  const selectedKey = keys.find(k => k.id === selectedKeyId) ?? null;
  // 手直しはいつも PR を作るので、「すべて」のキーが要る
  const keyProblem = selectedKey && !canUpdateStatus(selectedKey)
    ? `このキー（権限: ${scopeLabel(selectedKey.scope)}）では、PRを作成できません。権限が「すべて」のキーを選んでください。`
    : null;

  // ── 手順書 ──
  const target = branch?.target ?? "";
  const blocked = branch ? branchBlock(branch, flow, target) : null;
  const targetIsBase = !!flow && !!target && target === flow.base;
  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
  const prompt = useMemo(() => buildFixPrompt({
    baseUrl, projectName, wbs: ticket.wbs, title: ticket.title, isChild: !!ticket.parentId,
    repo: branch?.repo ?? "", branch: branch?.name ?? "", target,
    isProd: !!flow && !!target && reachesProd(flow, target), prodBranch: flow?.releaseBranch ?? target,
    targetIsBase, merge, request, images, plainKey: revealedKey ?? undefined,
    // マージ先の環境のデプロイの仕方（KAIZEN202612-082）。ブランチの状態を読めなかったときは null
    deploy: merge ? deployOf(flow, target) : null,
  }), [baseUrl, projectName, ticket.wbs, ticket.title, ticket.parentId, branch?.repo, branch?.name, target, flow, targetIsBase, merge, request, images, revealedKey]);
  const keyEmbedded = !!revealedKey && !keyProblem;

  /** コピーできない理由。null ならコピーできる。キーを1本も見られない人は、キー欄を空にした手順書をコピーできる */
  const blockedReason: string | null =
    blocked ? "このブランチはもう main に入っています（または GitHub にありません）。「AIで実装」で新しいブランチを選んでください。"
      : imagesUploading > 0 ? "画像をアップロードしています"
      : flowLoading ? "ブランチの状態を確かめています"
        : !target ? "前回のプルリクエストのマージ先が分かりません。「AIで実装」で入れ先とブランチを選んでください。"
          : keysLoading || revealing ? "キーを読み込んでいます"
            : keyProblem ? keyProblem
              : selectedKey && !revealedKey ? (revealError ?? "キーを読み込めませんでした")
                : null;
  /** 押せない理由が読み込みの待ち（ブランチの状態・キー）か。ボタンにぐるぐるを出す（KAIZEN202612-080） */
  const copyWaiting = !blocked && (imagesUploading > 0 || flowLoading || (!!target && (keysLoading || revealing)));

  const [promptOpen, setPromptOpen] = useState(false);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  const copyingRef = useRef(false);
  const [copying, setCopying] = useState(false);
  const handleCopy = async () => {
    // 二重押しで2回コピー・2回の通知にならないようにする（BUG-05）
    if (blockedReason || copyingRef.current) return;
    copyingRef.current = true;
    setCopying(true);
    try {
      // キーを入れられるときは、手順書を段階に分けてサーバーに置き、入口の文（数行・一時キー入り）をコピーする（KAIZEN202612-098-2）。
      // コピーは押した時点で始める（用意を待ってから始めると、ブラウザに断られることがある）
      const useRunbook = keyEmbedded && !!revealedKey && !!selectedKeyId;
      const textPromise = useRunbook
        ? runbookEntryOrFull({ keyId: selectedKeyId, plainKey: revealedKey!, kind: "implement", title: `AIで直す ${ticket.wbs} ${ticket.title}`.trim(), full: prompt })
        : Promise.resolve(prompt);
      let ok: boolean;
      let copied: string;
      try {
        ok = await copyTextWhenReady(textPromise);
        copied = await textPromise;
      } catch (e) {
        toast((e as Error)?.message ?? "手順書を用意できませんでした", "error");
        return;
      }
      if (ok) {
        toast(copied !== prompt ? "入口の文をコピーしました（一時キー入り）。AIに貼り付けてください"
          : keyEmbedded ? "手順をコピーしました（APIキー入り）。AIに貼り付けてください" : "手順をコピーしました。AIに貼り付けてください");
        setManualCopyText(null);
      } else {
        setManualCopyText(copied);
        toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
      }
    } finally {
      setCopying(false);
      copyingRef.current = false;
    }
  };

  if (!branch) return null;
  const sectionTitle: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 };
  const code: React.CSSProperties = { fontFamily: "var(--font-mono)", fontWeight: 700, color: GREEN };
  const manyRepos = new Set(branches.map(b => b.repo)).size > 1;
  const issueButton = canManage && (
    <button type="button" onClick={() => void handleQuickIssue()} disabled={issuing}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 12, fontWeight: 700,
        color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9,
        cursor: issuing ? "not-allowed" : "pointer", opacity: issuing ? 0.6 : 1,
      }}>
      <KeyRound style={{ width: 13, height: 13 }} />
      {`権限「すべて」のキーを発行する（${FIX_KEY_DAYS}日間有効）`}{issuing && <BtnSpinner inFlex />}
    </button>
  );

  const promptText = revealedKey ? prompt.split(revealedKey).join(`${maskedKey(selectedKey?.keyPrefix ?? "")}（コピー時は実際のキーが入ります）`) : prompt;

  // 左に説明・ブランチ・直してほしい内容、右にマージ・キー・貼り付け先・手順の中身、フッターに手順書をコピー（KAIZEN202612-079。枠は shared/AiDialogFrame）
  return (<>
    <SplitColumns gap={14} left={<>
      <p style={{ fontSize: 12.5, color: "#4B4640", lineHeight: 1.8 }}>
        実装済みのチケットを、<strong>元のブランチのまま</strong>AIに直させる手順をコピーします。
        直してほしい内容を書いてコピーし、AIに貼り付けてください。AIは新しいブランチを作らずに元のブランチへ直しを積み、
        プルリクエストに入れます（開いているプルリクエストがあれば、そこに入ります）。ステータスは変えません。
      </p>
      <p style={{ fontSize: 11, color: "#9E9690", lineHeight: 1.7, marginTop: -10 }}>
        チケットの項目（期限・本文など）を直すときは「AIで修正」を使ってください。こちらはコードを直します。
      </p>

      {/* 元のブランチと入れ先 */}
      <div style={{ padding: "12px 14px", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.10)", borderRadius: 11, display: "flex", flexDirection: "column", gap: 9 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#4B4640", flexShrink: 0, width: 80 }}>元のブランチ</p>
          {branches.length > 1 ? (
            <div style={{ flex: 1, minWidth: 0, maxWidth: 380 }}>
              <CustomSelect value={keyOf(branch)} onChange={setBranchSel}
                options={branches.map(b => ({ value: keyOf(b), label: manyRepos ? `${b.name}（${b.repo}）` : b.name }))} />
            </div>
          ) : (
            <code style={{ ...code, fontSize: 12, minWidth: 0, wordBreak: "break-all" }}>{branch.name}</code>
          )}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#4B4640", flexShrink: 0, width: 80 }}>リポジトリ</p>
          <code style={{ fontFamily: "var(--font-mono)", fontSize: 11.5, color: "#4B4640", minWidth: 0, wordBreak: "break-all" }}>{branch.repo}</code>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#4B4640", flexShrink: 0, width: 80 }}>入れ先</p>
          {target
            ? <span style={{ fontSize: 11.5, color: "#4B4640" }}><code style={{ ...code, fontSize: 12 }}>{target}</code>（前回のプルリクエストのマージ先）</span>
            : <span style={{ fontSize: 11.5, color: "#9E9690" }}>分かりません</span>}
        </div>
        <p style={{ fontSize: 10.5, color: "#9E9690", lineHeight: 1.6 }}>
          {branches.length > 1 ? "このチケットのブランチが複数あります。直しを入れるブランチを選んでください。" : "元のブランチは変えられません。別のブランチで直すときは「AIで実装」を使ってください。"}
        </p>
      </div>

      {blocked && (
        <div data-fix-blocked="" style={{ display: "flex", gap: 9, padding: "12px 14px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.28)", borderRadius: 10 }}>
          <AlertTriangle style={{ width: 15, height: 15, color: "#D97706", flexShrink: 0, marginTop: 2 }} />
          <div>
            <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E", lineHeight: 1.7 }}>
              このブランチはもう main に入っています（または GitHub にありません）。「AIで実装」で新しいブランチを選んでください。
            </p>
            <p style={{ fontSize: 11, color: "#B45309", marginTop: 3, lineHeight: 1.7 }}>{blocked}</p>
          </div>
        </div>
      )}
      {!blocked && flowError && (
        <p style={{ fontSize: 11, color: "#B45309", lineHeight: 1.7 }}>
          ⚠ ブランチの状態を読み込めませんでした（{flowError}）。コピーはできます。AIが作業の前と push の前に、ブランチの状態を確かめます。
        </p>
      )}

      {/* 直してほしい内容。左の列にスクロールを出さないよう、入力欄は列の残りの高さに合わせて伸び縮みする（画像を足すと、2行分まで縮む。KAIZEN202612-115） */}
      <div style={{ display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 }}>
        <p style={sectionTitle}>直してほしい内容（手順書にそのまま入ります。⌘/Ctrl+Enter でコピー）</p>
        <textarea
          value={request}
          onChange={e => setRequest(e.target.value)}
          onKeyDown={submitOnModEnter(() => void handleCopy(), { enabled: !blockedReason })}
          placeholder={"例：UATで、一覧の並び順が登録の新しい順になっていなかった。新しい順に直してほしい。\n（空のままでもコピーできます。そのときはチケットの最新のコメントを読んで直します）"}
          rows={4}
          style={{
            width: "100%", padding: "10px 12px", fontSize: 12.5, lineHeight: 1.7, color: "#1A1714",
            background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.14)", borderRadius: 9, resize: "vertical", fontFamily: "inherit",
            flex: "1 1 auto", minHeight: 65,
          }}
        />
        {/* KAIZEN202612-115 画像の添付（ほかの画面と同じ共通の部品） */}
        <div data-fix-images="" style={{ marginTop: 8, flexShrink: 0 }}>
          <ImageAttachments images={images} onImagesChange={setImages}
            uploadPathPrefix={`tickets/${ticket.id}/fix`} maxImages={plan.maxImagesPerItem}
            readOnly={!active || !ticket.id} onUploadingChange={setImagesUploading} />
        </div>
      </div>
    </>} right={<>
      {/* マージ */}
      <label style={{ display: "flex", alignItems: "flex-start", gap: 9, cursor: "pointer", userSelect: "none" }}>
        <input type="checkbox" checked={merge} onChange={e => setMerge(e.target.checked)}
          style={{ width: 16, height: 16, marginTop: 1, accentColor: GREEN, cursor: "pointer", flexShrink: 0 }} />
        <span>
          <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 700, color: "#1A1714" }}>
            マージまで進める
            <span style={{ fontSize: 10, fontWeight: 700, color: "#B45309", background: "#FFFBEB", padding: "1px 7px", borderRadius: 5 }}>取り消せません</span>
          </span>
          <span style={{ display: "block", fontSize: 11, color: "#9E9690", marginTop: 2, lineHeight: 1.65 }}>
            CIが通ったことを確かめてから、プルリクエストを{target ? ` ${target} へ` : ""}マージします。外すと、プルリクエストに入れたところで止めます。
            {branch.lastMerged ? "（前回のプルリクエストはマージ済みです）" : "（前回のプルリクエストはマージしていません）"}
          </span>
        </span>
      </label>

      {/* APIキー */}
      <div>
        <p style={sectionTitle}>使用するAPIキー（PRを作るので、権限「すべて」のキーが要ります）</p>
        {keysLoading ? (
          <p style={{ fontSize: 11.5, color: "#9E9690", display: "flex", alignItems: "center", gap: 6 }}>
            <Loader2 className="animate-spin" style={{ width: 13, height: 13, color: GREEN }} />APIキーを読み込んでいます
          </p>
        ) : readableKeys.length === 0 ? (
          <div style={{ padding: "12px 14px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10 }}>
            <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E" }}>
              {canManage ? "権限が「すべて」のAPIキーがまだありません" : "APIキーは管理者だけが参照できます"}
            </p>
            <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 5, lineHeight: 1.8 }}>
              {canManage
                ? "手直しでは、AIがチケットを読み取り、PRを作ります。権限が「すべて」のキーが必要です。"
                : "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取った権限が「すべて」のキーに置き換えてください。"}
            </p>
            {canManage && <div style={{ marginTop: 10 }}>{issueButton}</div>}
            {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
          </div>
        ) : (
          <div>
            <CustomSelect
              value={selectedKeyId}
              onChange={setSelectedKeyId}
              options={readableKeys.map(k => ({ value: k.id, label: `${maskedKey(k.keyPrefix)}（${k.name}） ／ 権限: ${scopeLabel(k.scope)}` }))}
            />
            <p style={{ fontSize: 10.5, marginTop: 6, lineHeight: 1.7, color: keyProblem || revealError ? "#DC2626" : keyEmbedded ? GREEN : "#B0A9A4", display: "flex", alignItems: "flex-start", gap: 5 }}>
              {revealing
                ? <><Loader2 className="animate-spin" style={{ width: 12, height: 12, color: GREEN, flexShrink: 0, marginTop: 2 }} />キーを読み込んでいます</>
                : keyProblem ? `⚠ ${keyProblem}`
                  : revealError ? `⚠ ${revealError}`
                    : keyEmbedded ? "✅ 数行の入口の文がコピーされます。キーは、選択中のキーと同じ権限で7日だけ使える一時キーが入ります（APIキーそのものは入りません）。"
                      : "キーを読み込めませんでした。"}
            </p>
            {keyEmbedded && <div style={{ marginTop: 4 }}><CurlAllowHint /></div>}
            {keyProblem && canManage && !keys.some(canUpdateStatus) && (
              <div style={{ marginTop: 8 }}>
                {issueButton}
                {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
              </div>
            )}
          </div>
        )}
      </div>

      <div style={{ padding: "12px 14px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
          <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
          <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>貼り付け先：リポジトリを開いた、コマンドを実行できるAI</p>
        </div>
        <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
          <strong>Claude Code</strong>・<strong>Cursor</strong>・<strong>Gemini CLI</strong> などに貼り付けてください。
          ブラウザ版のAI（Claude.ai・ChatGPT など）は外部へ通信できないため動きません。
        </p>
      </div>

      <PromptFill title="手順の中身" text={promptText} onExpand={() => setPromptOpen(true)} />
      {promptOpen && <PromptViewer title="手順の中身" text={promptText} zIndexBase={zIndexBase} onClose={() => setPromptOpen(false)} />}

      {manualCopyText && (
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#D97706", marginBottom: 5 }}>下のテキストを選択してコピーしてください</p>
          <textarea
            readOnly
            value={manualCopyText}
            onFocus={e => e.currentTarget.select()}
            autoFocus
            style={{
              width: "100%", height: 140, padding: "10px 12px", fontSize: 11,
              fontFamily: "var(--font-mono)", border: "1px solid rgba(26,23,20,0.14)",
              borderRadius: 9, color: "#4B4640", resize: "vertical",
            }}
          />
        </div>
      )}
    </>} />
    {/* 手順書をコピーするボタン（フッターの右下。ほかのAIのタブと同じ） */}
    <AiDialogFooter onClose={onClose}
      note={blockedReason && !blocked && !revealError && !keyProblem
        ? <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {(imagesUploading > 0 || flowLoading || keysLoading || revealing) && <Loader2 className="animate-spin" style={{ width: 12, height: 12, color: PURPLE }} />}
            {blockedReason}
          </span>
        : null}>
      <CopyPromptButton onClick={() => void handleCopy()} disabled={!!blockedReason} waiting={copyWaiting} busy={copying}
        label={keyEmbedded ? "手順書をコピー（一時キー入り）" : "手順書をコピー"} />
    </AiDialogFooter>
  </>);
}
