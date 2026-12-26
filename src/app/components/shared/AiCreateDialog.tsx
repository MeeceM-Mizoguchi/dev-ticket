// KAIZEN202612-090-1 MD を取り込む画面に置く「AIで作成」のモーダル（共通の部品）。
//
// 作るもの（何を書くか）を入れて「プロンプトをコピー」を押すと、AI に貼るだけで
// MD の作成から Dev Ticket への取り込みまで進むプロンプトがコピーされる（中身は src/app/lib/aiCreatePrompt.ts）。
// 画面ごとに違うところ（取り込み先・MD の書き方・API）は、置く側が target で渡す。
//
// キーの読み込み・復号・その場での発行は「API連携」の「AIで修正」（ApiIntegrationDialog の AiUpdatePanel）と同じ作り。
// 取り込みの API（チケットの登録・doc-import）は、権限が「登録のみ」か「すべて」のキーで使えるので、その2つを選ばせる。
// キーを1本も見られない人（管理者以外。RLS で一覧が空になる）は、キーの欄を空にしたプロンプトをコピーできる（「API連携」と同じ）。
//
// KAIZEN202612-090 手直し：元にする資料（MD・Excel・Word・PowerPoint・PDF など）を添付できる。
// 中の文字はブラウザで取り出してプロンプトに入れる（src/app/lib/attachmentText.ts）。ファイルはどこにも保存しない。
// プロンプトに中身が入るので、ブラウザの AI でもコネクタ無しで資料を読める。
import { useEffect, useMemo, useRef, useState } from "react";
import { KeyRound, Loader2, Sparkles, Terminal, Globe, Paperclip, X, AlertCircle } from "lucide-react";
import { isSupabaseEnabled } from "@/lib/supabase";
import { copyTextWhenReady } from "@/lib/clipboard";
import { runbookEntryOrFull } from "@/app/lib/runbook";
import { CurlAllowHint } from "@/app/components/shared/CurlAllowHint";
import { escStack } from "@/app/lib/escStack";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import {
  listApiKeys, createApiKey, revealApiKey, isActiveKey, maskedKey, scopeLabel, canCreateTickets,
  type ApiKeyRow,
} from "@/app/lib/apiKeys";
import { buildAiCreatePrompt, AI_CREATE_KIND_LABEL, type AiCreateTarget, type AiCreateAttachment } from "@/app/lib/aiCreatePrompt";
import { extractAttachmentText, ATTACHMENT_ACCEPT } from "@/app/lib/attachmentText";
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

/** 添付できるファイルの数 */
const MAX_ATTACHMENTS = 10;

/** 添付したファイル1つ分（読み込み中・読めた・読めなかった） */
type AttachedFile = {
  id: string;
  fileName: string;
  size: number;
  status: "reading" | "ok" | "error";
  text?: string;
  truncated?: boolean;
  error?: string;
};

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)}KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)}MB`;
}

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
  const [attached, setAttached] = useState<AttachedFile[]>([]);
  const [attachNote, setAttachNote] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const attachSeqRef = useRef(0);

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

  /** 選んだ（落とした）ファイルを添付し、中の文字を取り出す。同じ名前・大きさのファイルは2回入れない */
  const addFiles = (list: FileList | File[]) => {
    const incoming = Array.from(list);
    if (incoming.length === 0) return;
    const known = new Set(attached.map(a => `${a.fileName}|${a.size}`));
    const fresh = incoming.filter(f => !known.has(`${f.name}|${f.size}`));
    const room = Math.max(0, MAX_ATTACHMENTS - attached.length);
    const accepted = fresh.slice(0, room);
    setAttachNote(fresh.length > room ? `添付できるのは${MAX_ATTACHMENTS}件までです。${fresh.length - room}件は添付していません。` : null);
    if (accepted.length === 0) return;
    const rows = accepted.map(f => ({ file: f, row: { id: `att-${++attachSeqRef.current}`, fileName: f.name, size: f.size, status: "reading" as const } }));
    setAttached(prev => [...prev, ...rows.map(r => r.row)]);
    for (const { file, row } of rows) {
      void extractAttachmentText(file).then(result => {
        setAttached(prev => prev.map(a => a.id !== row.id ? a
          : result.ok ? { ...a, status: "ok", text: result.text, truncated: result.truncated }
            : { ...a, status: "error", error: result.error }));
      });
    }
  };
  const removeAttached = (id: string) => setAttached(prev => prev.filter(a => a.id !== id));

  const readingAttachments = attached.some(a => a.status === "reading");
  const attachments: AiCreateAttachment[] = useMemo(() => attached
    .filter(a => a.status === "ok" && a.text)
    .map(a => ({ fileName: a.fileName, text: a.text ?? "", truncated: !!a.truncated })), [attached]);
  const attachedChars = attachments.reduce((n, a) => n + a.text.length, 0);

  const selectedKey = keys.find(k => k.id === selectedKeyId) ?? null;
  const prompt = useMemo(() => buildAiCreatePrompt({
    baseUrl, target, request, plainKey: revealedKey ?? undefined, today, attachments,
  }), [baseUrl, target, request, revealedKey, today, attachments]);
  const keyEmbedded = !!revealedKey;
  const blockedReason: string | null =
    loading || revealing ? "キーを読み込んでいます"
      : selectedKey && !revealedKey ? (revealError ?? "キーを読み込めませんでした")
        : readingAttachments ? "添付したファイルを読み込んでいます"
          : !request.trim() ? "作るものを書いてください"
            : null;

  /**
   * entry … コマンドを実行できる AI 向け。キーを入れられるときは、手順書を段階に分けてサーバーに置き、入口の文（数行・一時キー入り）をコピーする（KAIZEN202612-098-4）
   * full  … ブラウザの AI 向け。今までどおり全文をコピーする（curl で手順を取りに行けないため）
   */
  const [copying, setCopying] = useState(false);
  const handleCopy = async (mode: "entry" | "full" = "entry") => {
    if (copyingRef.current) return;
    copyingRef.current = true;
    setCopying(true);
    try {
      const textPromise = mode === "entry" && revealedKey && selectedKeyId
        ? runbookEntryOrFull({ keyId: selectedKeyId, plainKey: revealedKey, kind: "create", title: `AIで作成（${kindLabel}）`, full: prompt })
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
        toast(copied !== prompt ? "入口の文をコピーしました（一時キー入り）。AIに貼ってください"
          : keyEmbedded ? "プロンプトをコピーしました（APIキー入り）。AIに貼ってください" : "プロンプトをコピーしました。AIに貼ってください");
        setManualCopyText(null);
      } else {
        setManualCopyText(copied);
        toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
      }
    } finally {
      copyingRef.current = false;
      setCopying(false);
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
      : `プロジェクト「${target.projectName}」の${kindLabel}${target.folder ? ` ／ フォルダ「${target.folder.name}」`
        : target.kind === "wiki" && target.parentPage ? ` ／ ページ「${target.parentPage.name}」の子ページ` : ""}`;

  const placeholder = target.kind === "tickets"
    ? "例：ログイン画面にパスワードの再設定を足すチケットを、画面・API・メールの3つに分けて作って"
    : target.kind === "minutes" || target.kind === "client-notes"
      ? "例：添付した打ち合わせの文字起こしから、決まったことと宿題が分かる議事録を作って"
      : target.kind === "wiki"
        ? "例：新しく入った人向けに、開発環境の作り方の手順を1ページにまとめて"
        : "例：添付した資料を、見出しごとに分けて検索しやすい形に整えて";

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
          </div>

          {/* 元にする資料の添付（ファイルを落としても添付できる） */}
          <div
            data-ai-create-attach=""
            onDragOver={e => { if (e.dataTransfer.types.includes("Files")) { e.preventDefault(); setDragOver(true); } }}
            onDragLeave={() => setDragOver(false)}
            onDrop={e => { if (e.dataTransfer.files.length > 0) { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); } }}
            style={{
              padding: "10px 12px", borderRadius: 10,
              border: `1px dashed ${dragOver ? PURPLE : "rgba(26,23,20,0.18)"}`,
              background: dragOver ? "#F5F3FF" : "#FAFAF8",
            }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <button type="button" onClick={() => fileInputRef.current?.click()} disabled={attached.length >= MAX_ATTACHMENTS}
                style={{
                  display: "inline-flex", alignItems: "center", gap: 6, padding: "6px 12px", fontSize: 12, fontWeight: 700,
                  color: PURPLE, background: "#FFFFFF", border: `1px solid ${PURPLE}44`, borderRadius: 8,
                  cursor: attached.length >= MAX_ATTACHMENTS ? "not-allowed" : "pointer", opacity: attached.length >= MAX_ATTACHMENTS ? 0.5 : 1,
                }}>
                <Paperclip style={{ width: 13, height: 13 }} />元にする資料を添付
              </button>
              <span style={{ fontSize: 10.5, color: "#9E9690", lineHeight: 1.6 }}>
                MD・テキスト・Excel・Word・PowerPoint・PDF（ここにファイルを落としても添付できます）
              </span>
              <input ref={fileInputRef} type="file" multiple accept={ATTACHMENT_ACCEPT} style={{ display: "none" }}
                onChange={e => { if (e.target.files) addFiles(e.target.files); e.target.value = ""; }} />
            </div>
            {attached.length > 0 && (
              <ul style={{ listStyle: "none", margin: "8px 0 0", padding: 0, display: "flex", flexDirection: "column", gap: 4 }}>
                {attached.map(a => (
                  <li key={a.id} data-ai-create-attachment={a.status}
                    style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "4px 8px", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 7 }}>
                    {a.status === "reading"
                      ? <Loader2 className="animate-spin" style={{ width: 13, height: 13, color: PURPLE, flexShrink: 0, marginTop: 2 }} />
                      : a.status === "error"
                        ? <AlertCircle style={{ width: 13, height: 13, color: "#DC2626", flexShrink: 0, marginTop: 2 }} />
                        : <Paperclip style={{ width: 13, height: 13, color: GREEN, flexShrink: 0, marginTop: 2 }} />}
                    <div style={{ flex: 1, minWidth: 0 }}>
                      {/* 1件を1行に出す（読めなかったときだけ、理由を2行目に出す） */}
                      <p style={{ fontSize: 11.5, lineHeight: 1.6, color: "#1A1714", overflowWrap: "anywhere" }}>
                        <strong>{a.fileName}</strong>
                        <span style={{ fontSize: 10.5, color: a.status === "error" ? "#DC2626" : "#9E9690" }}>
                          {"　"}{formatSize(a.size)}{" ／ "}
                          {a.status === "reading" ? "読み込み中"
                            : a.status === "error" ? "読めませんでした（プロンプトには入りません）"
                              : `${(a.text ?? "").length.toLocaleString()}文字${a.truncated ? "（長いため、200,000文字で切っています）" : ""}`}
                        </span>
                      </p>
                      {a.status === "error" && <p style={{ fontSize: 10.5, lineHeight: 1.6, color: "#DC2626" }}>{a.error}</p>}
                    </div>
                    <button type="button" onClick={() => removeAttached(a.id)} aria-label={`${a.fileName} の添付を外す`} title="添付を外す"
                      style={{ display: "inline-flex", padding: 2, border: "none", background: "transparent", color: "#9E9690", cursor: "pointer", flexShrink: 0 }}>
                      <X style={{ width: 13, height: 13 }} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {attachNote && <p style={{ fontSize: 10.5, color: "#D97706", marginTop: 6, lineHeight: 1.6 }}>{attachNote}</p>}
            <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 6, lineHeight: 1.7 }}>
              添付したファイルは、中の文字だけをプロンプトに入れます（画像・図は入りません）。ファイルは Dev Ticket に保存しません。
              {attachedChars > 0 && ` 合計 ${attachedChars.toLocaleString()}文字。`}
              {attachedChars > 100_000 && " 資料が長いため、ブラウザのAIでは貼り付けられないことがあります。"}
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
                      : keyEmbedded ? "✅ コマンドを実行できる AI（Claude Code など）には、数行の入口の文がコピーされます。キーは、選択中のキーと同じ権限で7日だけ使える一時キーが入ります。ブラウザの AI には「ブラウザの AI 用（全文）」でコピーしてください。"
                        : "キーを読み込めませんでした。"}
                </p>
                {keyEmbedded && <div style={{ marginTop: 4 }}><CurlAllowHint /></div>}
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
        {keyEmbedded && (
          <button type="button" onClick={() => void handleCopy("full")} disabled={!!blockedReason || copying}
            title="コマンドを実行できないブラウザの AI（Gemini・ChatGPT・Claude など）に貼るときは、今までどおり全文（APIキー入り）をコピーします"
            style={{ padding: "9px 14px", fontSize: 12, fontWeight: 700, color: "#6B6458", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 9, cursor: blockedReason || copying ? "not-allowed" : "pointer", opacity: blockedReason ? 0.5 : 1, whiteSpace: "nowrap" }}>
            ブラウザの AI 用（全文）
          </button>
        )}
        <CopyPromptButton onClick={() => void handleCopy("entry")} disabled={!!blockedReason}
          waiting={loading || revealing} busy={copying}
          label={keyEmbedded ? "プロンプトをコピー（一時キー入り）" : "プロンプトをコピー"} />
      </AiDialogFooter>
    </AiDialogFrame>
  );
}
