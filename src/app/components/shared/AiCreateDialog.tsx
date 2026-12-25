// KAIZEN202612-090-1 MD を取り込む画面に置く「AIで作成」のモーダル（共通の部品）。
//
// 作るもの（何を書くか）を入れて「プロンプトをコピー」を押すと、AI に貼るだけで
// MD の作成から Dev Ticket への取り込みまで進むプロンプトがコピーされる（中身は src/app/lib/aiCreatePrompt.ts）。
// 画面ごとに違うところ（取り込み先・MD の書き方・API）は、置く側が target で渡す。
//
// キーの読み込み・復号・その場での発行は「API連携」の「AIで修正」（ApiIntegrationDialog の AiUpdatePanel）と同じ作り。
// 取り込みの API（チケットの登録・doc-import）は、権限が「登録のみ」か「すべて」のキーで使えるので、その2つを選ばせる。
// キーを1本も見られない人（管理者以外。RLS で一覧が空になる）は、キーの欄を空にしたプロンプトをコピーできる（「API連携」と同じ）。
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyRound, Loader2, Sparkles, Terminal, Globe } from "lucide-react";
import { isSupabaseEnabled } from "@/lib/supabase";
import { copyText as copyToClipboard } from "@/lib/clipboard";
import { escStack } from "@/app/lib/escStack";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import {
  listApiKeys, createApiKey, revealApiKey, isActiveKey, maskedKey, scopeLabel, canCreateTickets,
  type ApiKeyRow,
} from "@/app/lib/apiKeys";
import { buildAiCreatePrompt, AI_CREATE_KIND_LABEL, type AiCreateTarget } from "@/app/lib/aiCreatePrompt";
import { BtnSpinner } from "@/app/components/shared/PageLoader";
import { CopyPromptButton } from "@/app/components/shared/CopyPromptButton";
import { AiDialogFrame, AiDialogFooter } from "@/app/components/shared/AiDialogFrame";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { SplitColumns, PromptFill, PromptViewer } from "@/app/components/tickets/ApiDialogSplit";

const GREEN = "#059669";
const PURPLE = "#7C3AED";

/** その場で発行するキーの名前と期限。取り込みは「登録のみ」で足りるので、いちばん狭い権限で発行する */
const CREATE_KEY_NAME = "AIで作成用";
const CREATE_KEY_DAYS = 90;

export function AiCreateDialog({ target, keyProjects, zIndexBase = 320, onClose }: {
  /** 取り込み先。画面ごとに違うところ（プロジェクト・フォルダ・親チケットなど） */
  target: AiCreateTarget;
  /**
   * APIキーを探すプロジェクト。プロジェクトの画面ではそのプロジェクト1つ。
   * クライアントのメモはプロジェクトに属さないので、そのクライアントのプロジェクトを渡す（キーは同じ組織のものだけ使える）。
   * 先頭のプロジェクトに、その場でキーを発行する。
   */
  keyProjects: { id: string; name: string }[];
  zIndexBase?: number;
  onClose: () => void;
}) {
  const { userRole } = useAuth();
  const { toast } = useToast();
  const canManage = userRole === "admin" || userRole === "owner";
  const kindLabel = AI_CREATE_KIND_LABEL[target.kind];

  useEffect(() => { escStack.push(onClose); return () => escStack.pop(onClose); }, [onClose]);

  const [request, setRequest] = useState("");
  const [loading, setLoading] = useState(true);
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
  const [promptOpen, setPromptOpen] = useState(false);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  // BUG-05: コピーの連打で、トーストが重ならないようにする
  const copyingRef = useRef(false);

  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
  const today = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}`;
  }, []);

  const projectIdsKey = keyProjects.map(p => p.id).join(",");
  const projectName = useMemo(() => new Map(keyProjects.map(p => [p.id, p.name])), [projectIdsKey]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const ids = projectIdsKey ? projectIdsKey.split(",") : [];
    if (!isSupabaseEnabled || ids.length === 0) { setLoading(false); return; }
    let cancelled = false;
    setLoading(true);
    void Promise.all(ids.map(id => listApiKeys(id))).then(lists => {
      if (cancelled) return;
      // 取り込みは「登録のみ」「すべて」のキーだけが使えるので、「読み取りのみ」は選ばせない
      const usable = lists.flat().filter(k => isActiveKey(k) && canCreateTickets(k));
      setKeys(usable);
      setSelectedKeyId(prev => (prev && usable.some(k => k.id === prev) ? prev : (usable[0]?.id ?? "")));
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [projectIdsKey]);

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
        ? "このキーは以前の方式で発行されているため、プロンプトへ埋め込めません。新しく発行し直してください。"
        : result.error);
    });
    return () => {
      cancelled = true;
      if (!done && revealedForRef.current === selectedKeyId) revealedForRef.current = "";
    };
  }, [selectedKeyId]);

  const handleQuickIssue = async () => {
    // BUG-05: state だけだと同じレンダーのハンドラが2回走ったとき両方すり抜け、キーが2本発行される
    if (issuingRef.current || keyProjects.length === 0) return;
    issuingRef.current = true;
    setIssuing(true);
    setIssueError(null);
    try {
      const result = await createApiKey({ name: CREATE_KEY_NAME, projectId: keyProjects[0].id, expiresInDays: CREATE_KEY_DAYS, scope: "write" });
      if (!result.ok) { setIssueError(result.error); return; }
      revealedForRef.current = result.result.row.id;
      setRevealedKey(result.result.plainKey);
      setRevealing(false);
      setRevealError(null);
      setKeys(prev => [result.result.row, ...prev]);
      setSelectedKeyId(result.result.row.id);
      toast(`APIキー「${CREATE_KEY_NAME}」を発行しました`);
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  };

  const selectedKey = keys.find(k => k.id === selectedKeyId) ?? null;
  const prompt = useMemo(() => buildAiCreatePrompt({
    baseUrl, target, request, plainKey: revealedKey ?? undefined, today,
  }), [baseUrl, target, request, revealedKey, today]);
  const keyEmbedded = !!revealedKey;
  const blockedReason: string | null =
    loading || revealing ? "キーを読み込んでいます"
      : selectedKey && !revealedKey ? (revealError ?? "キーを読み込めませんでした")
        : !request.trim() ? "作るものを書いてください"
          : null;

  const handleCopy = async () => {
    if (copyingRef.current) return;
    copyingRef.current = true;
    try {
      const ok = await copyToClipboard(prompt);
      if (ok) {
        toast(keyEmbedded ? "プロンプトをコピーしました（APIキー入り）。AIに貼ってください" : "プロンプトをコピーしました。AIに貼ってください");
        setManualCopyText(null);
      } else {
        setManualCopyText(prompt);
        toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
      }
    } finally {
      copyingRef.current = false;
    }
  };

  const sectionTitle: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 };
  const issueButton = canManage && keyProjects.length > 0 && (
    <button type="button" onClick={() => void handleQuickIssue()} disabled={issuing}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 12, fontWeight: 700,
        color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9,
        cursor: issuing ? "not-allowed" : "pointer", opacity: issuing ? 0.6 : 1,
      }}>
      <KeyRound style={{ width: 13, height: 13 }} />
      {`権限「登録のみ」のキーを発行する（${CREATE_KEY_DAYS}日間有効）`}{issuing && <BtnSpinner inFlex />}
    </button>
  );

  // 画面の「プロンプトの中身」ではキーを伏せる（コピーしたときだけ実際のキーが入る）
  const promptText = revealedKey ? prompt.split(revealedKey).join(`${maskedKey(selectedKey?.keyPrefix ?? "")}（コピー時は実際のキーが入ります）`) : prompt;

  const placeText = target.kind === "tickets"
    ? (target.parentTicket ? `チケット「${target.parentTicket.wbs} ${target.parentTicket.title}」の子チケット` : `スプリント「${target.sprintName}」`)
    : target.kind === "client-notes"
      ? `クライアント「${target.clientName}」のメモ${target.folder ? ` ／ フォルダ「${target.folder.name}」` : ""}`
      : `プロジェクト「${target.projectName}」の${kindLabel}${target.folder ? ` ／ フォルダ「${target.folder.name}」` : ""}`;

  const placeholder = target.kind === "tickets"
    ? "例：ログイン画面にパスワードの再設定を足すチケットを、画面・API・メールの3つに分けて作って"
    : target.kind === "minutes" || target.kind === "client-notes"
      ? "例：下に貼る打ち合わせの文字起こしから、決まったことと宿題が分かる議事録を作って"
      : target.kind === "wiki"
        ? "例：新しく入った人向けに、開発環境の作り方の手順を1ページにまとめて"
        : "例：この資料（下に貼ります）を、見出しごとに分けて検索しやすい形に整えて";

  return (
    <AiDialogFrame zIndexBase={zIndexBase} onClose={onClose}
      icon={<Sparkles style={{ width: 16, height: 16, color: PURPLE }} />}
      title={`AIで作成（${kindLabel}）`}
      subtitle={`取り込み先：${placeText}`}
      frameAttrs={{ "data-ai-create": target.kind }}>
      {/* 左右2列（API連携のモーダルと同じ SplitColumns。余白とスクロールは SplitColumns が持つ） */}
        <SplitColumns gap={16} left={<>
          <p style={{ fontSize: 12.5, color: "#4B4640", lineHeight: 1.8 }}>
            作るものを書いてプロンプトをコピーし、AIに貼ってください。
            AIが{kindLabel}の MD を作り、<strong>{placeText}</strong>に取り込むところまで進めます。
            取り込んだ中身は、同じ MD を画面で取り込んだときと同じになります。
          </p>

          <div>
            <p style={sectionTitle}>作るもの（何を書くか）</p>
            {/* 複数行の欄なので Enter は改行。送信はしない（コピーはボタンで行う） */}
            <textarea value={request} onChange={e => setRequest(e.target.value)} placeholder={placeholder} rows={5}
              data-ai-create-request=""
              style={{
                width: "100%", padding: "10px 12px", fontSize: 12.5, lineHeight: 1.7, color: "#1A1714",
                border: "1px solid rgba(26,23,20,0.14)", borderRadius: 9, resize: "vertical", background: "#FFFFFF",
                fontFamily: "inherit", boxSizing: "border-box",
              }} />
            <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 5, lineHeight: 1.7 }}>
              元にする資料（文字起こし・メモ など）は、AIに貼ったあとに続けて渡してもかまいません。
            </p>
          </div>

          <div style={{ padding: "12px 14px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
              <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
              <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>作成から取り込みまで：コマンドを実行できるAI</p>
            </div>
            <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
              <strong>Claude Code</strong>・<strong>Codex</strong> などに貼ると、AIが MD を作り、Dev Ticket に取り込みます。
            </p>
          </div>

          <div style={{ padding: "12px 14px", background: "#F5F3FF", border: `1px solid ${PURPLE}22`, borderRadius: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
              <Globe style={{ width: 14, height: 14, color: PURPLE, flexShrink: 0 }} />
              <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>作成まで：ブラウザのAI</p>
            </div>
            <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
              <strong>Gemini</strong>・<strong>ChatGPT</strong>・<strong>Claude</strong>（ブラウザ）は外へ送れないため、MD を作るところまでです。
              できた MD は、この画面の MD 取り込みで取り込んでください。
            </p>
          </div>
        </>} right={<>
          <div>
            <p style={sectionTitle}>使用するAPIキー（権限「登録のみ」「すべて」のキーが使えます）</p>
            {loading ? (
              <p style={{ fontSize: 11.5, color: "#9E9690", display: "flex", alignItems: "center", gap: 6 }}>
                <Loader2 className="animate-spin" style={{ width: 13, height: 13, color: GREEN }} />APIキーを読み込んでいます
              </p>
            ) : keys.length === 0 ? (
              <div style={{ padding: "12px 14px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10 }}>
                <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E" }}>
                  {canManage ? "使えるAPIキーがまだありません" : "APIキーは管理者だけが参照できます"}
                </p>
                <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 5, lineHeight: 1.8 }}>
                  {canManage
                    ? (keyProjects.length === 0
                      // APIキーはプロジェクトごとに作る。クライアントのメモは、その会社をクライアントに持つプロジェクトのキーを使う
                      ? "APIキーはプロジェクトごとに作ります。この会社をクライアントに持つプロジェクトが無いため、キーを用意できません。キーの欄を空にしたプロンプトがコピーされます。"
                      : "取り込みには、権限が「登録のみ」か「すべて」のキーが要ります。")
                    : "キーの欄を空にしたプロンプトがコピーされます。AIに貼り付けたあと、管理者から受け取ったキーに置き換えてください。"}
                </p>
                {canManage && issueButton && <div style={{ marginTop: 10 }}>{issueButton}</div>}
                {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
              </div>
            ) : (
              <div>
                <CustomSelect
                  value={selectedKeyId}
                  onChange={setSelectedKeyId}
                  options={keys.map(k => ({
                    value: k.id,
                    label: `${maskedKey(k.keyPrefix)}（${k.name}） ／ 権限: ${scopeLabel(k.scope)}${keyProjects.length > 1 ? ` ／ ${projectName.get(k.projectId) ?? ""}` : ""}`,
                  }))}
                />
                <p style={{ fontSize: 10.5, marginTop: 6, lineHeight: 1.7, color: revealError ? "#DC2626" : keyEmbedded ? GREEN : "#B0A9A4", display: "flex", alignItems: "flex-start", gap: 5 }}>
                  {revealing
                    ? <><Loader2 className="animate-spin" style={{ width: 12, height: 12, color: GREEN, flexShrink: 0, marginTop: 2 }} />キーを読み込んでいます</>
                    : revealError ? `⚠ ${revealError}`
                      : keyEmbedded ? "✅ 選択中のキーを埋め込んだ状態でコピーされます。APIキーを別に貼る必要はありません。"
                        : "キーを読み込めませんでした。"}
                </p>
              </div>
            )}
          </div>

          <PromptFill title="プロンプトの中身" text={promptText} onExpand={() => setPromptOpen(true)} />
          {promptOpen && <PromptViewer title="プロンプトの中身" text={promptText} zIndexBase={zIndexBase} onClose={() => setPromptOpen(false)} />}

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
                  borderRadius: 9, color: "#4B4640", resize: "vertical", boxSizing: "border-box",
                }}
              />
            </div>
          )}
        </>} />
      <AiDialogFooter onClose={onClose} note={blockedReason && !revealError ? blockedReason : null}>
        <CopyPromptButton onClick={() => void handleCopy()} disabled={!!blockedReason}
          waiting={loading || revealing}
          label={keyEmbedded ? "プロンプトをコピー（APIキー入り）" : "プロンプトをコピー"} />
      </AiDialogFooter>
    </AiDialogFrame>
  );
}
