// API連携モーダル。「新規チケット」メニューの「API連携」から開く。
// チケット詳細の 🔑（API連携）からも開ける。そのときは implementTicket を受け取り、
// 「AIで実装」タブ（AiImplementPanel）を出す。子チケットを登録できる人・チケット・プランのときだけ
// parentTicket も受け取り、「すべてこの親の子として登録する」プロンプトをコピーさせる。
//
// タブ:
//   ・AIで実装 … AIにチケットを読み取らせて実装させる手順をコピーする（チケット詳細から開いたときだけ）
//   ・AIで修正 … AIにチケットを読み取らせ、利用者が書き足した内容で項目を直させる手順をコピーする
//                （チケット詳細から開いたときだけ。表示できる人は「AIで実装」と同じ。ENHA2-057）
//   ・AIで手直し … 実装済みのチケットを、元のブランチのまま AI に直させる手順をコピーする（AiFixPanel）
//                （チケット詳細から開き、そのチケットにブランチの記録があるときだけ。表示できる人は「AIで実装」と同じ。KAIZEN202612-077）
//   ・使い方   … AIに貼り付ける、チケットを登録するプロンプトをコピーする（毎フェーズ使う）
//   ・組み込み … 外部のシステムから API を叩くサンプル（登録・読み取り・ステータス更新・PR紐づけ）
//   ・APIキー … キーの発行・失効・棚卸し（年に数回しか使わない）
// チケット詳細から開いたときは、表示条件の違うタブを出し分ける（TicketDetailPanel の 🔑 の注記を参照）。
// バックログ画面から開いたとき（backlog を渡したとき。BRU24-002）は、プロンプトとサンプルを
// バックログ登録用（POST/GET /api/v1/backlog）に差し替え、スプリントの指定は出さない。キーはチケットと共通。
//
// キーの平文は AES-256-GCM で暗号化して保存してある（暗号鍵はサーバー側の環境変数から導出）。
// そのため「使用するキー」で選ぶだけで、サーバーが復号した平文をプロンプトへ埋め込める。
// 利用者がキーを控えて貼り直す必要はない。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  KeyRound, Plus, Copy, Trash2, AlertTriangle, Sparkles, Loader2,
  ChevronRight, ChevronDown, ShieldCheck, Ban, Terminal, Globe, GitBranch,
} from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { copyText as copyToClipboard } from "@/lib/clipboard";
import { escStack } from "@/app/lib/escStack";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import {
  listApiKeys, createApiKey, revealApiKey, revokeApiKey, deleteApiKey,
  isActiveKey, keyStatus, maskedKey, formatRelative, formatDay,
  API_KEY_SCOPES, scopeLabel, canCreateTickets, canReadTickets, canUpdateStatus, canUpdateTickets,
  type ApiKeyRow, type ApiKeyScope,
} from "@/app/lib/apiKeys";
import { buildApiSetupPrompt, buildBacklogApiPrompt, buildTicketUpdatePrompt } from "@/app/lib/apiKeyPrompt";
import {
  buildApiSample, buildKeySetupSnippet, SAMPLE_LANGS, SAMPLE_KINDS, API_LIMITS,
  buildBacklogApiSample, BACKLOG_SAMPLE_KINDS,
  type SampleLang, type SampleKind, type BacklogSampleKind,
} from "@/app/lib/apiSamples";
import { AiImplementPanel } from "@/app/components/tickets/AiImplementDialog";
import { AiFixPanel, useFixBranches } from "@/app/components/tickets/AiFixPanel";
import { MD_STATUS_LABELS, MD_PRIORITY_LABELS } from "@/app/lib/mdTickets/parse";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";
import { CopyPromptButton } from "@/app/components/shared/CopyPromptButton";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP, modalVh, modalTopVh } from "@/app/components/shared/ModalLayer";
import { SplitColumns, ViewButton, ContentViewer, PromptViewer } from "@/app/components/tickets/ApiDialogSplit";

const GREEN = "#059669";
const PURPLE = "#7C3AED";

const EXPIRY_OPTIONS: { label: string; days: number | null }[] = [
  { label: "30日", days: 30 },
  { label: "90日", days: 90 },
  { label: "1年", days: 365 },
  { label: "無期限", days: null },
];

// コンポーネント外に置く。中で定義すると再レンダーのたびに別コンポーネント扱いになり、
// 配下の input からフォーカスが外れる。
function Btn({ onClick, children, tone = "primary", disabled, loading = false }: {
  onClick: () => void; children: React.ReactNode; tone?: "primary" | "ghost" | "danger"; disabled?: boolean;
  /** 押したあと待っている間。ぐるぐるを出し、押せなくする（KAIZEN202612-069） */
  loading?: boolean;
}) {
  const color = tone === "danger" ? "#DC2626" : tone === "ghost" ? "#6B6458" : "#FFFFFF";
  const bg = tone === "danger" ? "#FEF2F2" : tone === "ghost" ? "#FFFFFF" : GREEN;
  const border = tone === "primary" ? "none" : `1px solid ${tone === "danger" ? "rgba(220,38,38,0.25)" : "rgba(26,23,20,0.12)"}`;
  return (
    <button type="button" onClick={onClick} disabled={disabled || loading} aria-busy={loading || undefined}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "9px 16px",
        fontSize: 12.5, fontWeight: 700, color, background: bg, border, borderRadius: 9,
        cursor: loading ? "progress" : disabled ? "not-allowed" : "pointer", opacity: disabled && !loading ? 0.5 : 1, whiteSpace: "nowrap",
      }}>
      {children}{loading && <BtnSpinner inFlex />}
    </button>
  );
}

function SectionNote({ children }: { children: React.ReactNode }) {
  return <p style={{ fontSize: 11.5, color: "#9E9690", lineHeight: 1.7 }}>{children}</p>;
}

type DialogTab = "implement" | "update" | "fix" | "usage" | "embed" | "keys";

/** 「AIで修正」タブから発行するキーの名前と期限。修正のAPIは権限「すべて」のキーだけが使える */
const UPDATE_KEY_NAME = "AIで修正用";
const UPDATE_KEY_DAYS = 90;

/**
 * 「AIで修正」タブの本体（ENHA2-057）。使うキーを選んで手順をコピーし、AIに貼ったあと直したい内容を書き足してもらう。
 * AI はチケットを読み取り（GET /api/v1/ticket）、頼まれた項目だけを POST /api/v1/ticket-update で直す。
 * キーの読み込み・復号・その場での発行は「AIで実装」（AiImplementPanel）と同じ作り。
 */
function AiUpdatePanel({ ticket, projectId, projectName, keysRevision, onKeyIssued, memberNames, categoryNames, candidatesLoading, split = false, zIndexBase = 310 }: {
  ticket: { wbs: string; title: string; parentId?: string | null };
  /** 左右2列で出す（チケット詳細から開いたとき。KAIZEN202612-079） */
  split?: boolean;
  /** 「手順の中身を見る」の枠を重ねる高さ */
  zIndexBase?: number;
  projectId: string;
  projectName: string;
  keysRevision: number;
  onKeyIssued: (row: ApiKeyRow) => void;
  /** 親チケットで子チケットを足すときの担当者・分類の候補（KAIZEN2611-011。「AIで子チケット登録」と同じもの） */
  memberNames: string[];
  categoryNames: string[];
  /** 候補を読み込み中か。読み込む前にコピーすると「メンバー未設定」の手順になるので止める */
  candidatesLoading: boolean;
}) {
  const { userRole } = useAuth();
  const { toast } = useToast();
  const canManage = userRole === "admin" || userRole === "owner";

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

  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
  const today = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}`;
  }, []);

  useEffect(() => {
    if (!isSupabaseEnabled || !projectId) { setLoading(false); return; }
    let cancelled = false;
    void listApiKeys(projectId).then(rows => {
      if (cancelled) return;
      // 修正のAPIは「すべて」のキーだけが使えるので、それ以外は選ばせない
      const usable = rows.filter(k => isActiveKey(k) && canUpdateTickets(k));
      setKeys(usable);
      setSelectedKeyId(prev => (prev && usable.some(k => k.id === prev) ? prev : (usable[0]?.id ?? "")));
      setLoading(false);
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
      const result = await createApiKey({ name: UPDATE_KEY_NAME, projectId, expiresInDays: UPDATE_KEY_DAYS, scope: "full" });
      if (!result.ok) { setIssueError(result.error); return; }
      revealedForRef.current = result.result.row.id;
      setRevealedKey(result.result.plainKey);
      setRevealing(false);
      setRevealError(null);
      setKeys(prev => [result.result.row, ...prev]);
      setSelectedKeyId(result.result.row.id);
      onKeyIssued(result.result.row);
      toast(`APIキー「${UPDATE_KEY_NAME}」を発行しました`);
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  };

  const selectedKey = keys.find(k => k.id === selectedKeyId) ?? null;
  const isChild = !!ticket.parentId;
  const prompt = useMemo(() => buildTicketUpdatePrompt({
    baseUrl, projectName, wbs: ticket.wbs, title: ticket.title, isChild, today,
    plainKey: revealedKey ?? undefined, memberNames, categoryNames,
  }), [baseUrl, projectName, ticket.wbs, ticket.title, isChild, today, revealedKey, memberNames, categoryNames]);
  const keyEmbedded = !!revealedKey;
  // キーを1本も見られない人（管理者以外。RLS で一覧が空になる）は、キー欄を空にした手順をコピーできる
  const blockedReason: string | null =
    loading || revealing ? "キーを読み込んでいます"
      : !isChild && candidatesLoading ? "担当者・分類の候補を読み込んでいます"
      : selectedKey && !revealedKey ? (revealError ?? "キーを読み込めませんでした")
        : null;

  const handleCopy = async () => {
    const ok = await copyToClipboard(prompt);
    if (ok) {
      toast(keyEmbedded ? "手順をコピーしました（APIキー入り）。AIに貼り、直したい内容を書き足してください" : "手順をコピーしました。AIに貼り、直したい内容を書き足してください");
      setManualCopyText(null);
    } else {
      setManualCopyText(prompt);
      toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
    }
  };

  const sectionTitle: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 };
  const issueButton = canManage && (
    <button type="button" onClick={() => void handleQuickIssue()} disabled={issuing}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 12, fontWeight: 700,
        color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9,
        cursor: issuing ? "not-allowed" : "pointer", opacity: issuing ? 0.6 : 1,
      }}>
      <KeyRound style={{ width: 13, height: 13 }} />
      {`権限「すべて」のキーを発行する（${UPDATE_KEY_DAYS}日間有効）`}{issuing && <BtnSpinner inFlex />}
    </button>
  );

  const promptText = revealedKey ? prompt.split(revealedKey).join(`${maskedKey(selectedKey?.keyPrefix ?? "")}（コピー時は実際のキーが入ります）`) : prompt;

  // 2列のとき：左に説明とAIでできること、右にキー・コピー・貼り付け先・手順の中身（KAIZEN202612-079）
  return (
    <SplitColumns split={split} gap={17} left={<>
      <p style={{ fontSize: 12.5, color: "#4B4640", lineHeight: 1.8 }}>
        手順をコピーしてAIに貼り、<strong>そのあとに直したい内容を書き足してください</strong>
        （例：「期限日を11/25にして、優先度を高に」「本文の受入条件に〜を足して」）。
        AIがこのチケットを読み取り、頼んだ項目だけを直します。変えた内容はコメント欄に履歴として残ります。
      </p>

      {/* AIに貼ったあとの書き方。コピーした文章の末尾が「直したい内容」の見出しになっている */}
      <div style={{ padding: "12px 14px", background: "#F5F3FF", border: `1px solid ${PURPLE}22`, borderRadius: 10 }}>
        <p style={{ fontSize: 11.5, fontWeight: 800, color: "#1A1714", marginBottom: 5 }}>AIでできること</p>
        <ul style={{ margin: 0, paddingLeft: 17, fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
          <li>タイトル・本文・ラベル・優先度・分類・担当者・開始日・期限日・PR不要を直す（担当者を変えても通知は送りません）</li>
          <li>ステータスを画面のボタンと同じく変える（保留・取下・未着手に戻すも可）。レビュー中にしてレビュアーを指定すると、レビュアーに通知が届きます</li>
          <li>画面で誰かが直したあとの古い内容では上書きしません</li>
          {!isChild && (
            <li>親チケットでは、このチケットの子チケットを足す・既にある子チケットを直すこともできます（例：「本文を直して、子を2つ足して、既存の子の期限を変えて」）。足す子チケットの親はこのチケットに決まっています</li>
          )}
        </ul>
        <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 6, lineHeight: 1.7 }}>
          画像・添付ファイルの追加、スプリントの移動、親の変更、削除はできません。画面から操作してください。
        </p>
      </div>
    </>} right={<>
      <div>
        <p style={sectionTitle}>使用するAPIキー（権限「すべて」のキーだけ使えます）</p>
        {loading ? (
          <p style={{ fontSize: 11.5, color: "#9E9690", display: "flex", alignItems: "center", gap: 6 }}>
            <Loader2 className="animate-spin" style={{ width: 13, height: 13, color: GREEN }} />APIキーを読み込んでいます
          </p>
        ) : keys.length === 0 ? (
          <div style={{ padding: "12px 14px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10 }}>
            <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E" }}>
              {canManage ? "権限が「すべて」のAPIキーがまだありません" : "APIキーは管理者だけが参照できます"}
            </p>
            <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 5, lineHeight: 1.8 }}>
              {canManage
                ? "チケットの修正は、権限が「すべて」のキーだけが使えます。"
                : "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取った権限が「すべて」のキーに置き換えてください。"}
            </p>
            {canManage && <div style={{ marginTop: 10 }}>{issueButton}</div>}
            {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
          </div>
        ) : (
          <div>
            <select
              value={selectedKeyId}
              onChange={e => setSelectedKeyId(e.target.value)}
              style={{
                width: "100%", padding: "10px 12px", fontSize: 12.5, color: "#1A1714",
                background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.14)", borderRadius: 9, cursor: "pointer",
              }}>
              {keys.map(k => (
                <option key={k.id} value={k.id}>
                  {maskedKey(k.keyPrefix)}（{k.name}） ／ 権限: {scopeLabel(k.scope)}
                </option>
              ))}
            </select>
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

      <div>
        {/* キー・担当者や分類の候補の読み込み中は、ボタンにぐるぐるを出す（KAIZEN202612-080） */}
        <CopyPromptButton onClick={() => void handleCopy()} disabled={!!blockedReason}
          waiting={loading || revealing || (!isChild && candidatesLoading)}
          label={keyEmbedded ? "手順をコピー（APIキー入り）" : "手順をコピー"} />
        {blockedReason && !revealError && (
          <p style={{ fontSize: 11, color: "#9E9690", marginTop: 7, lineHeight: 1.7 }}>{!isChild && candidatesLoading ? <InlineLoading label={blockedReason} size={11} /> : blockedReason}</p>
        )}
      </div>

      <div style={{ padding: "12px 14px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
          <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
          <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>貼り付け先：コマンドを実行できるAI</p>
        </div>
        <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
          <strong>Claude Code</strong>・<strong>Cursor</strong>・<strong>Gemini CLI</strong> などに貼り付けてください。
          ブラウザ版のAI（Claude.ai・ChatGPT など）は外部へ通信できないため動きません。
        </p>
      </div>

      {split ? (
        // 2列のときはボタンにし、押すと大きな枠で中身を出す（列の高さを一定にする。「AIで実装」と同じ）
        <div>
          <ViewButton onClick={() => setPromptOpen(true)}>手順の中身を見る</ViewButton>
          {promptOpen && <PromptViewer title="手順の中身" text={promptText} zIndexBase={zIndexBase} onClose={() => setPromptOpen(false)} />}
        </div>
      ) : (
        <div>
          <button type="button" onClick={() => setPromptOpen(v => !v)}
            style={{ display: "flex", alignItems: "center", gap: 5, background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 11.5, fontWeight: 600, color: GREEN }}>
            {promptOpen ? <ChevronDown style={{ width: 13, height: 13 }} /> : <ChevronRight style={{ width: 13, height: 13 }} />}
            手順の中身を表示
          </button>
          {promptOpen && (
            <pre style={{
              marginTop: 8, padding: "12px 14px", maxHeight: 280, overflow: "auto",
              background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9,
              fontSize: 10.5, lineHeight: 1.65, fontFamily: "var(--font-mono)",
              color: "#4B4640", whiteSpace: "pre-wrap", wordBreak: "break-word",
            }}>{promptText}</pre>
          )}
        </div>
      )}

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
  );
}

export function ApiIntegrationDialog({
  sprintId, sprintName, projectId, projectName, parentTicket, implementTicket, backlog, keysOnly = false, zIndexBase = 300, onClose,
}: {
  /**
   * 「APIキー」タブだけを出す（高度検索の画面の「APIキー管理」から開いたとき。ENHA2-055-3）。
   * キーの一覧・発行・失効だけを行い、プロンプトのコピーやサンプルは出さない。
   */
  keysOnly?: boolean;
  sprintId: string;
  sprintName: string;
  projectId?: string;
  projectName: string;
  /** チケット詳細から開いたときの登録先の親チケット。渡すとプロンプトが親指定の文面になる */
  parentTicket?: { wbs: string; title: string };
  /**
   * チケット詳細から開いたときの対象チケット。渡すと「AIで実装」タブを出し、そこを初めに開く。
   * 渡さないとき（スプリント画面）は「使い方」を初めに開く。
   */
  implementTicket?: { id?: string; wbs: string; title: string; parentId?: string | null; childCount: number };
  /**
   * バックログ画面から開いたとき（BRU24-002）。渡すとバックログ登録用の表示になる。
   * folder はフォルダを選んだ状態で開いたときの登録先（プロンプトの folderId を固定する）。
   */
  backlog?: { folder: { id: string; name: string } | null };
  /** チケット詳細（zIndex 300/301）の上に重ねるときに上げる */
  zIndexBase?: number;
  onClose: () => void;
}) {
  const { userRole } = useAuth();
  const { toast } = useToast();

  const canManage = userRole === "admin" || userRole === "owner";
  // チケット詳細から開いたときは、どのタブも「AIで実装」と同じ横長の枠で、左右2列に出す（KAIZEN202612-079）。
  // スプリント・バックログ・高度検索から開いたときは、今までどおりの幅・1列
  const wide = !!implementTicket;

  // 「AIで手直し」の元のブランチ（KAIZEN202612-077）。記録が無いチケットではタブを出さない
  const fixBranches = useFixBranches(implementTicket ? projectId : undefined, implementTicket?.id, implementTicket?.parentId);

  // チケット詳細から開いたときは、タブごとに使える人が違う。
  //   AIで実装 … 編集権限があれば誰でも（子チケットでも・プランの制限なし）
  //   使い方   … 子チケットを登録できるとき（親から parentTicket が渡されたとき）だけ
  //   組み込み・APIキー … 管理者だけ（管理者以外はキーの一覧が RLS で空になる）
  const tabs = useMemo(() => {
    const list: [DialogTab, string][] = [];
    if (keysOnly) return canManage ? [["keys", "APIキー"]] as [DialogTab, string][] : list;
    if (implementTicket) list.push(["implement", "AIで実装"]);
    // 「AIで修正」を出せる人は「AIで実装」と同じ（ENHA2-057）
    if (implementTicket) list.push(["update", "AIで修正"]);
    // 「AIで手直し」を出せる人も「AIで実装」と同じ。ブランチの記録があるときだけ（KAIZEN202612-077）
    if (implementTicket && fixBranches && fixBranches.length > 0) list.push(["fix", "AIで手直し"]);
    if (!implementTicket || parentTicket) list.push(["usage", parentTicket ? "AIで子チケット登録" : "AIから使う"]);
    if (!implementTicket || canManage) {
      list.push(["embed", "システムに組み込む"]);
      list.push(["keys", "APIキー"]);
    }
    return list;
  }, [implementTicket, parentTicket, canManage, keysOnly, fixBranches]);
  const initialTab: DialogTab = keysOnly ? "keys" : implementTicket ? "implement" : "usage";

  const [tab, setTab] = useState<DialogTab>(initialTab);
  /** 「組み込み」タブで表示中のサンプル言語 */
  const [lang, setLang] = useState<SampleLang>("curl");
  /** 「組み込み」タブで表示中のサンプルの種類 */
  const [sampleKind, setSampleKind] = useState<SampleKind>("create");
  /** バックログ画面から開いたときのサンプルの種類 */
  const [backlogSampleKind, setBacklogSampleKind] = useState<BacklogSampleKind>("backlog-create");
  /** 2列のときの「組み込み」タブで、大きな枠で開いている一覧（KAIZEN202612-079） */
  const [embedView, setEmbedView] = useState<null | "endpoints" | "fields" | "limits">(null);
  /** 「AIで実装」タブにキーの一覧を読み直させる（この画面で発行・失効したとき） */
  const [keysRevision, setKeysRevision] = useState(0);
  const [loading, setLoading] = useState(true);
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [memberNames, setMemberNames] = useState<string[]>([]);
  const [categoryNames, setCategoryNames] = useState<string[]>([]);

  const [selectedKeyId, setSelectedKeyId] = useState<string>("");
  const [promptOpen, setPromptOpen] = useState(false);
  // 「AIで子チケット登録」タブでだけ使う。発行直後の画面のコピーは常にオフ
  const [promptPrLinkWaived, setPromptPrLinkWaived] = useState(false);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);
  // 「使用するキー」で選ばれたキーの平文。プロンプトへ埋め込む。
  // 暗号化して保存してあるので、選ぶたびにサーバーへ復号を依頼して取り出す。
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<{ message: string; needsReissue: boolean } | null>(null);
  // どのキーの復号を済ませた（または実行中）か。初回読み込みで復号済みのキーを
  // 選択キーの effect がもう一度復号しに行かないようにする。
  const revealedForRef = useRef<string>("");

  // 発行フォーム
  const [formOpen, setFormOpen] = useState(false);
  const [formName, setFormName] = useState("");
  const [formExpiry, setFormExpiry] = useState<number | null>(90);
  // 既定は従来と同じ「登録のみ」。この画面はチケットを登録するためのものなので、
  // 何も考えずに発行したキーが読み取り・ステータス更新までできてしまわないようにする。
  const [formScope, setFormScope] = useState<ApiKeyScope>("write");
  const [issuing, setIssuing] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  // 発行直後に大きく見せるための平文（あとから「APIキー」タブでも取り出せる）
  const [issuedKey, setIssuedKey] = useState<{ plain: string; name: string; scope: ApiKeyScope } | null>(null);

  // 失効の確認
  const [revokeTarget, setRevokeTarget] = useState<ApiKeyRow | null>(null);

  useEffect(() => { escStack.push(onClose); return () => escStack.pop(onClose); }, [onClose]);

  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";

  const today = useMemo(() => {
    const now = new Date();
    return `${now.getFullYear()}/${String(now.getMonth() + 1).padStart(2, "0")}/${String(now.getDate()).padStart(2, "0")}`;
  }, []);

  // ── 読み込み ──────────────────────────────────────────────────
  const reloadKeys = useCallback(async () => {
    if (!projectId) { setKeys([]); setLoading(false); return; }
    const rows = await listApiKeys(projectId);
    setKeys(rows);
    setLoading(false);
    return rows;
  }, [projectId]);

  useEffect(() => {
    if (!isSupabaseEnabled) {
      setLoading(false);
      setLoadError("この環境ではAPI連携をご利用いただけません");
      return;
    }
    if (!projectId) { setLoading(false); return; }

    // 既定キーの復号まで済ませてから本文を出す。
    // 一覧だけ先に出すと、復号が終わるまでの1〜3秒「キー無しのコピーボタン」が押せてしまい、
    // APIキーの入っていないプロンプトがコピーされていた。
    let cancelled = false;
    void (async () => {
      const [{ data: project }, { data: categories }, rows] = await Promise.all([
        supabase!.from("projects").select("members").eq("id", projectId).maybeSingle(),
        supabase!.from("ticket_categories").select("name").eq("project_id", projectId).order("created_at"),
        listApiKeys(projectId),
      ]);
      // 既定の選択キー（一覧は作成日の降順なので、最後に発行した有効なキー）。
      // 「読み取りのみ」のキーでは登録できないので、この画面の「使用するキー」には出さない
      const first = rows.find(k => isActiveKey(k) && canCreateTickets(k));
      const revealed = first ? await revealApiKey(first.id) : null;
      if (cancelled) return;

      setMemberNames(Array.isArray(project?.members) ? (project!.members as string[]) : []);
      setCategoryNames(Array.isArray(categories) ? categories.map((c: { name: string }) => c.name) : []);
      setKeys(rows);
      if (first && revealed) {
        revealedForRef.current = first.id;
        setSelectedKeyId(first.id);
        if (revealed.ok) { setRevealedKey(revealed.plainKey); setRevealError(null); }
        else { setRevealedKey(null); setRevealError({ message: revealed.error, needsReissue: revealed.needsReissue }); }
      }
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [projectId]);

  const activeKeys = useMemo(() => keys.filter(k => isActiveKey(k) && canCreateTickets(k)), [keys]);

  // 既定の選択キー。最後に使ったものではなく、最後に発行したもの（一覧は作成日の降順）
  useEffect(() => {
    if (selectedKeyId && activeKeys.some(k => k.id === selectedKeyId)) return;
    setSelectedKeyId(activeKeys[0]?.id ?? "");
  }, [activeKeys, selectedKeyId]);

  // 選ばれたキーの平文をサーバーで復号して取り出す（プルダウンで切り替えたとき）。
  // 初回の既定キーと発行直後のキーは平文が手元にあるので、revealedForRef で復号を省く。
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
      setRevealedKey(null);
      setRevealError({ message: result.error, needsReissue: result.needsReissue });
    });
    return () => {
      cancelled = true;
      // 復号の途中で打ち切られたら、次回やり直せるように「復号済み」の印を外す
      if (!done && revealedForRef.current === selectedKeyId) revealedForRef.current = "";
    };
  }, [selectedKeyId]);

  // ── コピー ────────────────────────────────────────────────────
  const copy = useCallback(async (text: string, label: string) => {
    const ok = await copyToClipboard(text);
    if (ok) {
      toast(`${label}をコピーしました`);
      setManualCopyText(null);
    } else {
      setManualCopyText(text);
      toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
    }
  }, [toast]);

  const parentWbs = parentTicket?.wbs;
  const parentTitle = parentTicket?.title ?? "";
  const isBacklog = !!backlog;
  const backlogFolderId = backlog?.folder?.id ?? null;
  const backlogFolderName = backlog?.folder?.name ?? "";
  const buildPrompt = useCallback((plainKey?: string, prLinkWaived = false) => isBacklog
    ? buildBacklogApiPrompt({
      baseUrl, projectName,
      folder: backlogFolderId ? { id: backlogFolderId, name: backlogFolderName } : null,
      memberNames, categoryNames, today, plainKey,
    })
    : buildApiSetupPrompt({
      baseUrl, projectName, sprintId, sprintName,
      memberNames, categoryNames, today, plainKey,
      parentTicket: parentWbs ? { wbs: parentWbs, title: parentTitle } : undefined,
      prLinkWaived,
    }), [isBacklog, backlogFolderId, backlogFolderName, baseUrl, projectName, sprintId, sprintName, memberNames, categoryNames, today, parentWbs, parentTitle]);

  // ── 発行 ──────────────────────────────────────────────────────
  const handleIssue = async () => {
    if (!projectId) return;
    setFormError(null);
    setIssuing(true);
    // 乱数生成・ハッシュ化・暗号化・組織IDの解決はすべてサーバー側で行う
    const result = await createApiKey({
      name: formName,
      projectId,
      expiresInDays: formExpiry,
      scope: formScope,
    });
    setIssuing(false);
    if (!result.ok) { setFormError(result.error); return; }

    setIssuedKey({ plain: result.result.plainKey, name: result.result.row.name, scope: result.result.row.scope });
    if (canCreateTickets(result.result.row)) {
      // 「使い方」タブへそのまま引き継ぐ（復号のための往復を省く）
      revealedForRef.current = result.result.row.id;
      setRevealedKey(result.result.plainKey);
      setRevealing(false);
      setRevealError(null);
    }
    setFormOpen(false);
    setFormName("");
    setFormExpiry(90);
    setFormScope("write");
    setKeys(prev => [result.result.row, ...prev]);
    // 「読み取りのみ」のキーは登録に使えないので、「使用するキー」の選択は動かさない
    if (canCreateTickets(result.result.row)) setSelectedKeyId(result.result.row.id);
    setKeysRevision(v => v + 1);
  };

  // 押して待っている操作（"revoke:キーのID" など）。押したボタンにぐるぐるを出す（KAIZEN202612-069）。BUG-05 は ref で止める
  const [keyBusy, setKeyBusy] = useState<string | null>(null);
  const keyBusyRef = useRef(false);
  const withKeyBusy = async (what: string, fn: () => Promise<void>) => {
    if (keyBusyRef.current) return;
    keyBusyRef.current = true;
    setKeyBusy(what);
    try { await fn(); } finally { keyBusyRef.current = false; setKeyBusy(null); }
  };

  const handleRevoke = (key: ApiKeyRow) => withKeyBusy(`revoke:${key.id}`, async () => {
    const { error } = await revokeApiKey(key.id);
    if (error) { setRevokeTarget(null); toast(error, "error"); return; }
    toast(`「${key.name}」を失効させました`);
    await reloadKeys();
    setRevokeTarget(null);
    setKeysRevision(v => v + 1);
  });

  // 「AIで実装」タブで発行したキーを「APIキー」タブの一覧にも出す
  const handleImplementKeyIssued = useCallback((row: ApiKeyRow) => {
    setKeys(prev => (prev.some(k => k.id === row.id) ? prev : [row, ...prev]));
  }, []);

  /** 一覧からキーの平文をコピーする。暗号化して保存してあるので後からでも取り出せる。 */
  const handleCopyKey = (key: ApiKeyRow) => withKeyBusy(`copy:${key.id}`, async () => {
    const result = await revealApiKey(key.id);
    if (!result.ok) {
      toast(
        result.needsReissue
          ? "このキーは以前の方式で発行されているため取り出せません。発行し直してください"
          : result.error,
        "error",
      );
      return;
    }
    await copy(result.plainKey, `APIキー（${key.name}）`);
  });

  const handleDelete = (key: ApiKeyRow) => withKeyBusy(`delete:${key.id}`, async () => {
    const { error } = await deleteApiKey(key.id);
    if (error) { toast(error, "error"); return; }
    setKeys(prev => prev.filter(k => k.id !== key.id));
  });

  // ── 発行直後の表示（最優先で出す） ────────────────────────────
  const renderIssued = () => issuedKey && (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <div style={{ display: "flex", gap: 10, padding: "13px 15px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.28)", borderRadius: 11 }}>
        <AlertTriangle style={{ width: 16, height: 16, color: "#D97706", flexShrink: 0, marginTop: 1 }} />
        <div>
          <p style={{ fontSize: 12.5, fontWeight: 800, color: "#92400E" }}>キーはパスワードと同じものです</p>
          <p style={{ fontSize: 11.5, color: "#B45309", marginTop: 3, lineHeight: 1.7 }}>
            Gitにコミットしたり、外部に共有したりしないでください。
            漏れた可能性があれば、その場で失効させて発行し直してください。
            なお、このキーは暗号化して保存されているため、あとから「APIキー」タブでコピーし直すこともできます。
          </p>
        </div>
      </div>

      <div>
        <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 6 }}>
          Dev Ticket のAPIキー（{issuedKey.name}）
        </p>
        <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
          <code style={{
            flex: 1, minWidth: 0, padding: "11px 13px", background: "#F7F6F4",
            border: "1px solid rgba(26,23,20,0.10)", borderRadius: 9,
            fontSize: 12, fontFamily: "var(--font-mono)", color: "#1A1714",
            wordBreak: "break-all", lineHeight: 1.6,
          }}>{issuedKey.plain}</code>
          <Btn onClick={() => void copy(issuedKey.plain, "APIキー")}><Copy style={{ width: 13, height: 13 }} />コピー</Btn>
        </div>
        <p style={{ fontSize: 10.5, color: "#B0A9A4", marginTop: 6 }}>
          先頭の <code style={{ fontFamily: "var(--font-mono)" }}>dvt</code> は Dev Ticket の意味です。他サービスのキーとは無関係です。
        </p>
      </div>

      {issuedKey.scope !== "write" && (
        <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 15 }}>
          <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714" }}>AIにチケットを読み取らせて実装する場合</p>
          <SectionNote>
            このキー（権限: {scopeLabel(issuedKey.scope)}）は、AIがチケットの本文・画像・コメント・子チケットを読み取るのに使えます。
            <strong>チケットの詳細画面を開き、ヘッダーの 🔑（API連携）の「AIで実装」タブ</strong>から、どこまでやるかを選んで手順をコピーしてください。
            キーはそこで自動的に埋め込まれます。
          </SectionNote>
        </div>
      )}

      {issuedKey.scope !== "read" && (
        <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 15 }}>
          <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714" }}>{isBacklog ? "AIにバックログへ登録してもらう場合" : "AIにチケットを登録してもらう場合"}</p>
          <SectionNote>
            キーだけを渡してもAIは動きません。エンドポイント・JSONの形式・このプロジェクトのメンバー名や分類名を含んだプロンプトに、
            <strong>上のAPIキーを埋め込んだ状態</strong>でコピーします。AIに貼るだけで登録できます。
            文章の先頭に「## APIキー」の項目として入るので、<strong>キーを別にコピーする必要はありません。</strong>
          </SectionNote>
          <div style={{ marginTop: 10 }}>
            <Btn onClick={() => void copy(buildPrompt(issuedKey.plain), "プロンプト")}>
              <Sparkles style={{ width: 13, height: 13 }} />プロンプトをコピー（APIキー入り）
            </Btn>
          </div>
        </div>
      )}
    </div>
  );

  // ── 使い方タブ ────────────────────────────────────────────────
  const renderUsage = () => {
    if (activeKeys.length === 0) {
      return (
        <div style={{ textAlign: "center", padding: "26px 12px" }}>
          <div style={{ width: 46, height: 46, borderRadius: 13, background: "#F5F3FF", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 12px" }}>
            <KeyRound style={{ width: 21, height: 21, color: PURPLE }} />
          </div>
          <p style={{ fontSize: 13.5, fontWeight: 700, color: "#1A1714" }}>使えるAPIキーがまだありません</p>
          <p style={{ fontSize: 11.5, color: "#9E9690", marginTop: 5, lineHeight: 1.8 }}>
            {isBacklog
              ? <>APIキーを発行すると、AIや外部のシステムが{backlogFolderName ? `バックログの「${backlogFolderName}」フォルダに` : "バックログに"}直接項目を登録できるようになります。<br /></>
              : <>APIキーを発行すると、AIやCIが{parentTicket ? `「${parentTicket.wbs}」の子として` : `「${sprintName}」に`}直接チケットを登録できるようになります。<br /></>}
            MDファイルを書き出して取り込む作業が不要になります。
          </p>
          <div style={{ marginTop: 16 }}>
            {canManage
              ? <Btn onClick={() => { setTab("keys"); setFormOpen(true); }}><Plus style={{ width: 13, height: 13 }} />APIキーを発行する</Btn>
              : <SectionNote>APIキーの発行は管理者のみ行えます。管理者に発行を依頼してください。</SectionNote>}
          </div>
        </div>
      );
    }

    const selected = activeKeys.find(k => k.id === selectedKeyId) ?? activeKeys[0];
    const prompt = buildPrompt(revealedKey ?? undefined, promptPrLinkWaived);
    const keyEmbedded = !!revealedKey;

    // 2列のとき（チケット詳細から開いたとき）：左に説明と貼り付け先、右にキー・PR不要・コピー・プロンプトの中身（KAIZEN202612-079）
    return (
      <SplitColumns split={wide} gap={16} left={<>
        <p style={{ fontSize: 12.5, color: "#4B4640", lineHeight: 1.8 }}>
          {isBacklog
            ? <>下のプロンプトをAIに渡すと、{backlogFolderName
              ? <>バックログの <strong>「{backlogFolderName}」フォルダ</strong> に</>
              : <><strong>バックログ</strong> に</>}直接項目を登録できます（親子の項目もまとめて登録できます）。</>
            : parentTicket
              ? <>{wide ? "右" : "下"}のプロンプトをAIに渡すと、<strong>{parentTicket.wbs}</strong> の子チケットとして直接登録できます。
                親チケットをAIに別に伝える必要はありません。</>
              : <>下のプロンプトをAIに渡すと、<strong>{sprintName}</strong> に直接チケットを登録できます。</>}
          MDファイルの書き出しと取り込みは不要です。
        </p>

        {/* 貼り付け先を誤ると必ず失敗するため、コピーボタンより前に置く。
            ブラウザで動くAIはサンドボックスの外へ通信できず、プロンプトだけでは動かない。 */}
        <div style={{ padding: "13px 15px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 11 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
            <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
            <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>貼り付け先：コマンドを実行できるAI</p>
          </div>
          <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
            <strong>Claude Code</strong>（デスクトップアプリの「Code」タブ / ターミナル）、
            <strong>Cursor</strong>、<strong>Gemini CLI</strong> などに、
            {wide ? "右" : "上"}のキー入りプロンプトを貼るだけで登録されます。設定は要りません。
          </p>

          <div style={{ marginTop: 10, paddingTop: 10, borderTop: `1px solid ${GREEN}1A`, display: "flex", gap: 6 }}>
            <Globe style={{ width: 13, height: 13, color: "#D97706", flexShrink: 0, marginTop: 2 }} />
            <p style={{ fontSize: 11, color: "#6B6458", lineHeight: 1.8 }}>
              <strong style={{ color: "#B45309" }}>Claude.ai・ChatGPT・Gemini のブラウザ版では動きません。</strong>
              これらは外部への通信が遮断されているため、プロンプトを貼っても登録されません
              （AIが「登録しました」と答えても実際には登録されていないことがあります）。
              ブラウザのAIを使う場合は「新規チケット → MDファイルから取り込み」で、
              AIの出力をそのまま貼り付けてください。
            </p>
          </div>
        </div>
      </>} right={<>
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 6 }}>使用するキー</p>
          <select
            value={selected?.id ?? ""}
            onChange={e => setSelectedKeyId(e.target.value)}
            style={{
              width: "100%", padding: "10px 12px", fontSize: 12.5, color: "#1A1714",
              background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.14)", borderRadius: 9, cursor: "pointer",
            }}>
            {activeKeys.map(k => (
              <option key={k.id} value={k.id}>
                {maskedKey(k.keyPrefix)}（{k.name}） ／ 最終利用 {formatRelative(k.lastUsedAt)}
              </option>
            ))}
          </select>
          {/* 選ばれたキーの平文をサーバーで復号し、そのままプロンプトへ埋め込む。
              利用者がキーを控えて貼り直す必要はない。 */}
          <p style={{ fontSize: 10.5, marginTop: 6, lineHeight: 1.7, color: revealError ? "#DC2626" : keyEmbedded ? GREEN : "#B0A9A4", display: "flex", alignItems: "center", gap: 5 }}>
            {revealing
              ? <><Loader2 className="animate-spin" style={{ width: 12, height: 12, color: GREEN, flexShrink: 0 }} />キーを読み込んでいます</>
              : revealError
                ? (revealError.needsReissue
                  ? "⚠ このキーは以前の方式で発行されているため、プロンプトへ埋め込めません。「APIキー」タブで新しく発行し直してください。"
                  : `⚠ ${revealError.message}`)
                : keyEmbedded
                  ? "✅ 選択中のキーを埋め込んだ状態でコピーされます。AIに貼るだけで使えます。"
                  : "キーを読み込めませんでした。"}
          </p>
        </div>

        {/* PR を作らない作業を登録したとき、リリース待ち以降で「プルリクエストが紐付いていません」が出ないようにする */}
        {!isBacklog && <label style={{ display: "flex", alignItems: "flex-start", gap: 7, cursor: "pointer", userSelect: "none" }}>
          <input type="checkbox" checked={promptPrLinkWaived}
            onChange={e => setPromptPrLinkWaived(e.target.checked)}
            style={{ width: 14, height: 14, marginTop: 2, accentColor: GREEN, cursor: "pointer", flexShrink: 0 }} />
          <span>
            <span style={{ display: "block", fontSize: 12, fontWeight: 700, color: "#1A1714" }}>登録するチケットをすべて「PR不要」にする</span>
            <span style={{ display: "block", fontSize: 10.5, color: "#9E9690", marginTop: 2, lineHeight: 1.7 }}>
              仕様の確認・資料作成など、プルリクエストを作らない作業のとき
            </span>
          </span>
        </label>}

        <div>
          {/* 復号中に押されるとキー無しのプロンプトがコピーされるため、終わるまで押させない */}
          <Btn onClick={() => void copy(prompt, "プロンプト")} disabled={revealing}>
            <Sparkles style={{ width: 13, height: 13 }} />
            {keyEmbedded ? "プロンプトをコピー（APIキー入り）" : "プロンプトをコピー"}{revealing && <BtnSpinner inFlex />}
          </Btn>
          {/* 「キーも一緒にコピーされている」ことが分からず、キーを別途コピーして貼る手間が
              生まれていたため、何がコピーされたのかをボタンの直下で明示する。 */}
          {keyEmbedded && (
            <p style={{ fontSize: 11, color: "#4B4640", marginTop: 8, lineHeight: 1.8 }}>
              コピーした文章の先頭に <strong>「## APIキー」</strong> の項目があり、
              そこに <code style={{ fontFamily: "var(--font-mono)", color: "#6B6458" }}>{maskedKey(selected?.keyPrefix ?? "")}</code> の平文が入っています。
              <strong style={{ color: GREEN }}>APIキーを別にコピーして貼る必要はありません。</strong>
            </p>
          )}
        </div>

        {wide ? (
          // 2列のときはボタンにし、押すと大きな枠で中身を出す（列の高さを一定にする。「AIで実装」と同じ）
          <div>
            <ViewButton onClick={() => setPromptOpen(true)}>プロンプトの中身を見る</ViewButton>
            {promptOpen && <PromptViewer title="プロンプトの中身" text={prompt} zIndexBase={zIndexBase} onClose={() => setPromptOpen(false)} />}
          </div>
        ) : (
          <div>
            <button type="button" onClick={() => setPromptOpen(v => !v)}
              style={{ display: "flex", alignItems: "center", gap: 5, background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 11.5, fontWeight: 600, color: GREEN }}>
              {promptOpen ? <ChevronDown style={{ width: 13, height: 13 }} /> : <ChevronRight style={{ width: 13, height: 13 }} />}
              プロンプトの中身を表示
            </button>
            {promptOpen && (
              <pre style={{
                marginTop: 8, padding: "12px 14px", maxHeight: 260, overflow: "auto",
                background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9,
                fontSize: 10.5, lineHeight: 1.65, fontFamily: "var(--font-mono)",
                color: "#4B4640", whiteSpace: "pre-wrap", wordBreak: "break-word",
              }}>{prompt}</pre>
            )}
          </div>
        )}

        <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 13, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
          <span style={{ fontSize: 11.5, color: "#9E9690" }}>キーの発行・失効はこちら</span>
          <button type="button" onClick={() => setTab("keys")}
            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 11.5, fontWeight: 700, color: GREEN }}>
            キーを管理する →
          </button>
        </div>
      </>} />
    );
  };

  // ── 組み込みタブ ──────────────────────────────────────────────
  /** 自社システム・CI・バッチから叩くための説明。MCP など追加の仕組みは要らない。 */
  const renderEmbed = () => {
    // バックログ画面から開いたときは、サンプルの種類（登録／一覧）が別になる
    const kinds: { id: string; label: string; endpoint: string; permission: string; notes: string[] }[] =
      isBacklog ? BACKLOG_SAMPLE_KINDS : SAMPLE_KINDS;
    const currentKind: string = isBacklog ? backlogSampleKind : sampleKind;
    const kindInfo = kinds.find(k => k.id === currentKind) ?? kinds[0];
    // curl に埋め込むのは「使い方」タブで選んでいるキー（登録できるキー）。
    // その権限でこのサンプルの操作ができないときは、埋め込まずにプレースホルダを出す（送ると 403 になるため）
    const selectedKey = activeKeys.find(k => k.id === selectedKeyId) ?? null;
    const keyFits = !!selectedKey && (
      isBacklog
        ? (backlogSampleKind === "backlog-create" ? canCreateTickets(selectedKey) : canReadTickets(selectedKey))
        : sampleKind === "create" ? canCreateTickets(selectedKey)
          : sampleKind === "read" ? canReadTickets(selectedKey)
            : canUpdateStatus(selectedKey));
    const sampleKey = keyFits ? revealedKey ?? undefined : undefined;
    // 例の WBS は親チケットのもの（子の例は「親-1」で出す）。子チケットから開いたときは枝番を落とす
    const sampleWbs = implementTicket
      ? (implementTicket.parentId ? implementTicket.wbs.replace(/-\d+$/, "") : implementTicket.wbs)
      : parentTicket?.wbs;
    const sample = isBacklog
      ? buildBacklogApiSample(lang, { baseUrl, folderId: backlogFolderId, plainKey: sampleKey }, backlogSampleKind)
      : buildApiSample(lang, {
        baseUrl, sprintId, plainKey: sampleKey, wbs: sampleWbs,
      }, sampleKind);
    const endpoints = isBacklog
      ? [
        { m: "POST", path: "/api/v1/backlog", desc: "バックログへ項目を登録する（親子まとめて・フォルダ指定も）" },
        { m: "GET", path: "/api/v1/backlog", desc: "既存のバックログ項目を一覧する（重複確認。権限: 読み取りのみ／すべて）" },
        { m: "GET", path: "/api/v1/context", desc: "担当者・分類・バックログのフォルダの候補を取得する" },
      ]
      : [
        { m: "POST", path: "/api/v1/tickets", desc: "チケットを登録する（既存チケットへの子の追加も）" },
        { m: "GET", path: "/api/v1/tickets", desc: "既存チケットを一覧する（子を足す親を探す）" },
        { m: "GET", path: "/api/v1/context", desc: "スプリント・担当者・分類の候補を取得する" },
        { m: "GET", path: "/api/v1/ticket?wbs=…", desc: "チケット1件の本文・画像・コメント・子チケットを読み取る（権限: 読み取りのみ／すべて）" },
        { m: "POST", path: "/api/v1/ticket-update", desc: "既存チケットの項目を修正する（権限: すべて）" },
        { m: "POST", path: "/api/v1/ticket-status", desc: "ステータスを前へ進める（権限: すべて）" },
        { m: "POST", path: "/api/v1/ticket-pull", desc: "作成したPRをチケットへ紐づける（権限: すべて）" },
        { m: "POST", path: "/api/github/ticket-pull-create", desc: "Dev Ticket の bot 名義でPRを作り、チケットへ紐づける（権限: すべて）" },
        { m: "POST", path: "/api/github/ticket-merge", desc: "チケットに紐づいたPRを bot 名義で Squash マージする。dev・stg などの環境のあるリポジトリではマージコミット（権限: すべて）" },
        { m: "POST", path: "/api/github/ticket-sql-run", desc: "チケットに紐づいたPRのマージ先の環境が今見ている DB に、まだ流していない SQL を流す（権限: すべて）" },
      ];
    const fields = isBacklog
      ? [
        { k: "title", req: true, v: "項目名（500文字まで）", def: "—" },
        { k: "priority", req: false, v: MD_PRIORITY_LABELS.join(" / "), def: "中" },
        { k: "category", req: false, v: categoryNames.length > 0 ? categoryNames.join(" / ") : "（このプロジェクトには分類が未登録）", def: "分類なし" },
        { k: "assignee", req: false, v: `プロジェクトのメンバー名（完全一致）。${memberNames.length}名が登録済み。名前は GET /api/v1/context で取得`, def: "空欄" },
        { k: "estimatedHours", req: false, v: "整数（時間）", def: "0" },
        { k: "description", req: false, v: "本文（Markdown文字列）", def: "空欄" },
        { k: "children", req: false, v: "子の項目の配列（同じ形・1段まで）。子は親と同じフォルダに入る", def: "なし" },
      ]
      : [
        { k: "title", req: true, v: "チケット名（500文字まで）", def: "—" },
        { k: "status", req: false, v: MD_STATUS_LABELS.join(" / "), def: "未着手" },
        { k: "priority", req: false, v: MD_PRIORITY_LABELS.join(" / "), def: "中" },
        { k: "category", req: false, v: categoryNames.length > 0 ? categoryNames.join(" / ") : "（このプロジェクトには分類が未登録）", def: "分類なし" },
        // 実名を画面に並べない（画面共有や資料に映るため）。
        // 名前の一覧が必要なときは API から取る。
        { k: "assignee", req: false, v: `プロジェクトのメンバー名（完全一致）。${memberNames.length}名が登録済み。名前は GET /api/v1/context で取得`, def: "空欄" },
        { k: "startDate", req: false, v: "YYYY/MM/DD", def: "空欄" },
        { k: "dueDate", req: false, v: "YYYY/MM/DD", def: "空欄" },
        { k: "estimatedHours", req: false, v: "整数（時間）", def: "0" },
        { k: "description", req: false, v: "本文（Markdown文字列）", def: "空欄" },
        { k: "children", req: false, v: "子チケットの配列（同じ形・1階層まで）", def: "なし" },
        { k: "parentWbs", req: false, v: "既存チケットのWBS（例: T-012）。指定するとその子として登録され、枝番は既存の子の続きから自動で振られる。親は GET /api/v1/tickets で探せる", def: "新しい親として登録" },
        { k: "prLinkWaived", req: false, v: "true / false。true で「PR不要」として登録し、リリース待ち以降でも「プルリクエストが紐付いていません」の警告を出さない。リクエスト直下に書くと子チケットも含めて全件の既定値になり、1件ずつの指定がそれより優先される", def: "false" },
        { k: "pullRequests", req: false, v: "登録と同時に紐づける作成済みのPRの配列。1件は { url, number, title, state }。url（https://github.com/<owner>/<repo>/pull/<番号>）・number・title は必須、state は open / merged / closed。プロジェクトに登録したリポジトリのPRで、number と URL の番号が一致するものだけが紐づき、合わないものは warnings に理由が出る（チケットは登録される）。親・子・parentWbs 付きのどれにも書ける", def: "なし（state は省略で open）" },
      ];

    const necessarySection = (
        <div style={{ padding: "13px 15px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 11 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 7 }}>
            <ShieldCheck style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
            <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>必要なのはAPIキーだけです</p>
          </div>
          <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
            Bearer認証の一般的なHTTPS APIです。自社サーバー・バッチ処理・CI・Zapier など、
            HTTPリクエストを送れるものなら何からでも使えます。
            MCPサーバーやSDKの導入は不要です。
          </p>
        </div>
    );

    const flowSection = (
        // 組み込みの流れ。サンプルを写すだけでは動かないので、前後にやることを先に示す
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 }}>組み込みの流れ</p>
          {/* 2列のときは 2×2 に並べ、左の列の高さを抑える（KAIZEN202612-079） */}
          <div style={wide ? { display: "grid", gridTemplateColumns: "1fr 1fr", gap: "9px 12px" } : { display: "flex", flexDirection: "column", gap: 7 }}>
            {[
              { n: 1, t: "APIキーを発行する", d: "「APIキー」タブで発行します。発行は最初の1回だけです" },
              { n: 2, t: "キーを自分のシステムに設定する", d: "環境変数に入れます。この画面に毎回入力するのではありません" },
              { n: 3, t: `自分のデータを ${isBacklog ? "items" : "tickets"} の形に変換する`, d: `${wide ? "「送れる項目」のボタン" : "下の「送れる項目」"}を見て、自社データの項目を対応づけます` },
              { n: 4, t: "POST する", d: isBacklog ? "登録されると id（B-001 形式のバックログ番号）が返ります" : "登録されると wbs（チケット番号）が返ります" },
            ].map(s => (
              <div key={s.n} style={{ display: "flex", gap: 9, alignItems: "flex-start" }}>
                <span style={{
                  width: 19, height: 19, borderRadius: 6, background: GREEN, color: "#FFFFFF", flexShrink: 0,
                  fontSize: 10.5, fontWeight: 800, display: "flex", alignItems: "center", justifyContent: "center", marginTop: 1,
                }}>{s.n}</span>
                <div>
                  <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{s.t}</p>
                  <p style={{ fontSize: 10.5, color: "#9E9690", lineHeight: 1.7, marginTop: 1 }}>{s.d}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
    );

    const endpointsSection = (
        // エンドポイント
        <div>
          {!wide && <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 }}>エンドポイント</p>}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {endpoints.map(e => (
              <div key={`${e.m} ${e.path}`} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 11px", background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 8 }}>
                <span style={{ fontSize: 10, fontWeight: 800, color: e.m === "POST" ? GREEN : "#0284C7", minWidth: 34 }}>{e.m}</span>
                <code style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "#1A1714" }}>{e.path}</code>
                <span style={{ fontSize: 10.5, color: "#9E9690", marginLeft: "auto", textAlign: "right" }}>{e.desc}</span>
              </div>
            ))}
          </div>
          <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 7, lineHeight: 1.75 }}>
            プロジェクトはAPIキーに紐づいているため指定不要です。
            {isBacklog
              ? <>登録先フォルダは <code style={{ fontFamily: "var(--font-mono)", color: "#4B4640" }}>folderId</code> で指定します（省略すると一番上の階層）
                {backlogFolderId && <>（このフォルダは <code style={{ fontFamily: "var(--font-mono)", color: "#4B4640" }}>{backlogFolderId}</code>）</>}。</>
              : <>登録先スプリントは <code style={{ fontFamily: "var(--font-mono)", color: "#4B4640" }}>sprintId</code> で指定します
                （このスプリントは <code style={{ fontFamily: "var(--font-mono)", color: "#4B4640" }}>{sprintId}</code>）。</>}
          </p>
        </div>
    );

    const keyPlaceSection = (
        // キーの置き場所。「画面に入力するのか？」という誤解が起きやすいので明示する
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 }}>APIキーの置き場所</p>
          <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85, marginBottom: 8 }}>
            キーはこの画面で発行して、<strong>自分のシステム側の環境変数に設定します</strong>。
            Dev Ticket の画面に毎回入力するものではありません。
            ソースコードに直接書くとGitに残って漏れるため、環境変数を使ってください。
          </p>
          <pre style={{
            padding: "11px 13px", overflow: "auto",
            background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9,
            fontSize: 10.5, lineHeight: 1.7, fontFamily: "var(--font-mono)", color: "#4B4640", whiteSpace: "pre",
          }}>{buildKeySetupSnippet(revealedKey ?? "dvt_live_ここにAPIキー")}</pre>
          <div style={{ marginTop: 7 }}>
            <Btn onClick={() => void copy(buildKeySetupSnippet(revealedKey ?? "dvt_live_ここにAPIキー"), "設定例")} tone="ghost">
              <Copy style={{ width: 13, height: 13 }} />設定例をコピー
            </Btn>
          </div>
        </div>
    );

    const sampleSection = (
        // サンプルコード。登録だけでなく、読み取り・ステータス更新・PR紐づけ・PR作成・マージも外部のシステムから使える。
        // 2列のときは、右の列の残りの高さにコードの枠を伸ばす（コードは枠の中でスクロールする）
        <div style={wide ? { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0 } : undefined}>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 }}>サンプルコード</p>
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginBottom: 9 }}>
            {kinds.map(k => (
              <button key={k.id} type="button"
                onClick={() => { if (isBacklog) setBacklogSampleKind(k.id as BacklogSampleKind); else setSampleKind(k.id as SampleKind); }}
                style={{
                  padding: "6px 12px", fontSize: 11.5, fontWeight: 700, borderRadius: 8, cursor: "pointer",
                  border: `1px solid ${currentKind === k.id ? GREEN : "rgba(26,23,20,0.12)"}`,
                  background: currentKind === k.id ? "#ECFDF5" : "#FFFFFF",
                  color: currentKind === k.id ? GREEN : "#6B6458",
                }}>{k.label}</button>
            ))}
          </div>

          <div style={{ padding: "10px 12px", marginBottom: 9, background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <code style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "#1A1714", fontWeight: 600 }}>{kindInfo.endpoint}</code>
              <span style={{ fontSize: 10, fontWeight: 700, color: "#6B6458", background: "#F3F4F6", padding: "2px 8px", borderRadius: 5 }}>
                必要なキーの権限: {kindInfo.permission}
              </span>
            </div>
            {kindInfo.notes.length > 0 && (
              <ul style={{ margin: "7px 0 0", paddingLeft: 17, fontSize: 11, color: "#4B4640", lineHeight: 1.8 }}>
                {kindInfo.notes.map(n => <li key={n}>{n}</li>)}
              </ul>
            )}
          </div>

          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 7 }}>
            <div style={{ display: "flex", gap: 3 }}>
              {SAMPLE_LANGS.map(l => (
                <button key={l.id} type="button" onClick={() => setLang(l.id)}
                  style={{
                    padding: "4px 10px", fontSize: 10.5, fontWeight: 700, borderRadius: 6, cursor: "pointer",
                    border: `1px solid ${lang === l.id ? GREEN : "rgba(26,23,20,0.12)"}`,
                    background: lang === l.id ? GREEN : "#FFFFFF",
                    color: lang === l.id ? "#FFFFFF" : "#6B6458",
                  }}>{l.label}</button>
              ))}
            </div>
          </div>

          <pre className={wide ? "apidlg-fill" : undefined} data-embed-sample="" style={{
            padding: "12px 14px", overflow: "auto", margin: 0,
            ...(wide ? { flex: "1 1 0", minHeight: 0 } : { maxHeight: 300 }),
            background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9,
            fontSize: 10.5, lineHeight: 1.7, fontFamily: "var(--font-mono)",
            color: "#4B4640", whiteSpace: "pre", wordBreak: "normal",
          }}>{sample}</pre>

          <div style={{ marginTop: 8, display: "flex", alignItems: "center", gap: 10 }}>
            <Btn onClick={() => void copy(sample, "サンプルコード")} tone="ghost">
              <Copy style={{ width: 13, height: 13 }} />サンプルをコピー
            </Btn>
            {/* curl は手元で1回叩く用途なのでキーを直に入れる。
                コード側は環境変数から読む形にしてあるので、埋め込み済みと書くと嘘になる。 */}
            <span style={{ fontSize: 10.5, color: lang === "curl" && sampleKey ? GREEN : "#9E9690", lineHeight: 1.6 }}>
              {lang === "curl"
                ? (sampleKey
                  ? "✅ キーが埋め込まれています。このまま実行できます"
                  : selectedKey && revealedKey && !keyFits
                    ? `選択中のキー（権限: ${scopeLabel(selectedKey.scope)}）ではこの操作ができません。キーの部分を権限が「${kindInfo.permission}」のキーに差し替えてください`
                    : "キーの部分は自分で差し替えてください")
                : `このコードにキーは含まれません。${wide ? "左" : "上"}の「APIキーの置き場所」で環境変数に設定してください`}
            </span>
          </div>
        </div>
    );

    const fieldsSection = (
        // 送れる項目。このプロジェクトの実際の分類名・メンバー名を出すので、そのまま写せる
        <div>
          {!wide && <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 3 }}>送れる項目</p>}
          <p style={{ fontSize: 10.5, color: "#9E9690", lineHeight: 1.7, marginBottom: 8 }}>
            {isBacklog ? "items" : "tickets"} 配列の1要素に指定できるキーです。<strong>title 以外はすべて任意</strong>で、
            省略すると「未指定のとき」の値になります。判断材料が無い項目は、空文字を入れずに
            <strong>キーごと省略</strong>してください。
          </p>
          <div style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9, overflow: "hidden" }}>
            {fields.map((f, i) => (
              <div key={f.k} style={{
                display: "flex", gap: 9, padding: "7px 11px", alignItems: "flex-start",
                background: i % 2 === 0 ? "#FFFFFF" : "#FAFAF8",
                borderTop: i === 0 ? "none" : "1px solid rgba(26,23,20,0.05)",
              }}>
                <code style={{ fontSize: 10.5, fontFamily: "var(--font-mono)", color: "#1A1714", minWidth: 104, flexShrink: 0 }}>
                  {f.k}
                  {f.req && <span style={{ color: "#DC2626", fontWeight: 800 }}> *</span>}
                </code>
                <span style={{ fontSize: 10.5, color: "#4B4640", lineHeight: 1.65, flex: 1 }}>{f.v}</span>
                <span style={{ fontSize: 10, color: "#B0A9A4", flexShrink: 0, textAlign: "right", minWidth: 62 }}>{f.def}</span>
              </div>
            ))}
          </div>
          <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 7, lineHeight: 1.75 }}>
            右端は未指定のときの値です。<code style={{ fontFamily: "var(--font-mono)" }}>category</code> /
            <code style={{ fontFamily: "var(--font-mono)" }}>assignee</code> は登録済みの名前と完全一致させてください。
            一致しない場合は空欄で登録され、レスポンスの <code style={{ fontFamily: "var(--font-mono)" }}>warnings</code> に理由が入ります
            （エラーにはなりません）。表に無いキーは送っても無視されます。
          </p>
        </div>
    );

    const limitsSection = (
        // 制限と注意
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 }}>制限</p>
          <ul style={{ margin: 0, paddingLeft: 17, fontSize: 11.5, color: "#4B4640", lineHeight: 1.9 }}>
            <li>1分あたり {API_LIMITS.requestsPerMinute} リクエストまで（超過すると 429）</li>
            <li>1リクエストで {isBacklog ? "items" : "tickets"} {API_LIMITS.parentsPerRequest} 件、親1件あたり子 {API_LIMITS.childrenPerParent} 件まで</li>
            {isBacklog
              ? <li>子の項目の階層は1段まで（子の中の <code style={{ fontFamily: "var(--font-mono)" }}>children</code> は無視されます）</li>
              : <li>子チケットの階層は1段まで（子チケットに <code style={{ fontFamily: "var(--font-mono)" }}>parentWbs</code> を指定することはできません）</li>}
            <li>一覧（GET）は1回に {API_LIMITS.listMaxLimit} 件まで（既定 {API_LIMITS.listDefaultLimit} 件）</li>
          </ul>
        </div>
    );

    const idempotencySection = (
        <div style={{ display: "flex", gap: 7, padding: "11px 13px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.18)", borderRadius: 10 }}>
          <AlertTriangle style={{ width: 14, height: 14, color: "#D97706", flexShrink: 0, marginTop: 1 }} />
          <p style={{ fontSize: 11, color: "#6B6458", lineHeight: 1.8 }}>
            <strong style={{ color: "#B45309" }}>冪等キーはありません。</strong>
            同じ内容を2回送ると2件登録されます。タイムアウトした場合は、自動で再送せず
            <code style={{ fontFamily: "var(--font-mono)" }}>GET /api/v1/context</code> などで
            登録済みかを確認してから判断してください。
          </p>
        </div>
    );

    if (!wide) {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 15 }}>
          {necessarySection}{flowSection}{endpointsSection}{keyPlaceSection}{sampleSection}{fieldsSection}{limitsSection}{idempotencySection}
        </div>
      );
    }

    // 2列のとき（チケット詳細から開いたとき。KAIZEN202612-079）：左に流れとキーの置き場所、右に「必要なのはAPIキーだけ」とサンプルコード。
    // 長い一覧（エンドポイント・送れる項目・制限と注意）は、ボタンで開く大きな枠に出し、画面の中でスクロールさせない
    return (
      <>
        <SplitColumns split gap={15} fillRight left={<>
          {flowSection}{keyPlaceSection}
          <div data-embed-views="" style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            <ViewButton onClick={() => setEmbedView("endpoints")}>エンドポイントの一覧</ViewButton>
            <ViewButton onClick={() => setEmbedView("fields")}>送れる項目</ViewButton>
            <ViewButton onClick={() => setEmbedView("limits")}>制限と注意</ViewButton>
          </div>
        </>} right={<>{necessarySection}{sampleSection}</>} />
        {embedView === "endpoints" && <ContentViewer title="エンドポイント" zIndexBase={zIndexBase} onClose={() => setEmbedView(null)} label="endpoints">{endpointsSection}</ContentViewer>}
        {embedView === "fields" && <ContentViewer title="送れる項目" zIndexBase={zIndexBase} onClose={() => setEmbedView(null)} label="fields">{fieldsSection}</ContentViewer>}
        {embedView === "limits" && (
          <ContentViewer title="制限と注意" zIndexBase={zIndexBase} onClose={() => setEmbedView(null)} label="limits">
            <div style={{ display: "flex", flexDirection: "column", gap: 15 }}>{limitsSection}{idempotencySection}</div>
          </ContentViewer>
        )}
      </>
    );
  };

  // ── APIキータブ ───────────────────────────────────────────────
  const renderKeys = () => {
    const issueSection = <>
      {!canManage && (
        <div style={{ display: "flex", gap: 9, padding: "11px 14px", background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10 }}>
          <ShieldCheck style={{ width: 15, height: 15, color: "#9E9690", flexShrink: 0, marginTop: 1 }} />
          <p style={{ fontSize: 11.5, color: "#6B6458", lineHeight: 1.7 }}>
            APIキーの発行・失効は管理者のみ行えます。閲覧のみ可能です。
          </p>
        </div>
      )}

      {canManage && !formOpen && (
        <div><Btn onClick={() => { setFormOpen(true); setFormError(null); }}><Plus style={{ width: 13, height: 13 }} />新規発行</Btn></div>
      )}

      {canManage && formOpen && (
        <div style={{ padding: "15px 16px", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.10)", borderRadius: 12, display: "flex", flexDirection: "column", gap: 13 }}>
          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 5 }}>このキーの用途名</label>
            <input
              value={formName}
              onChange={e => setFormName(e.target.value)}
              placeholder="例: Claude Code用"
              autoFocus
              style={{ width: "100%", padding: "9px 11px", fontSize: 12.5, border: "1px solid rgba(26,23,20,0.14)", borderRadius: 8, color: "#1A1714" }}
            />
            <p style={{ fontSize: 10.5, color: "#B0A9A4", marginTop: 5 }}>
              どのツール・システムで使うキーかが分かる名前を付けてください（後で見分けるためのラベルです）
            </p>
          </div>

          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 6 }}>有効期限</label>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {EXPIRY_OPTIONS.map(o => {
                const active = formExpiry === o.days;
                return (
                  <button key={o.label} type="button" onClick={() => setFormExpiry(o.days)}
                    style={{
                      padding: "7px 14px", fontSize: 11.5, fontWeight: 600, borderRadius: 8, cursor: "pointer",
                      background: active ? GREEN : "#FFFFFF", color: active ? "#FFFFFF" : "#6B6458",
                      border: active ? "none" : "1px solid rgba(26,23,20,0.14)",
                    }}>{o.label}</button>
                );
              })}
            </div>
            {formExpiry === null && (
              <p style={{ fontSize: 10.5, color: "#D97706", marginTop: 6 }}>
                無期限のキーは漏れたときに影響が続きます。期限を付けることを推奨します。
              </p>
            )}
          </div>

          <div>
            <label style={{ display: "block", fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 6 }}>権限</label>
            <select
              value={formScope}
              onChange={e => setFormScope(e.target.value as ApiKeyScope)}
              style={{
                width: "100%", padding: "9px 11px", fontSize: 12.5, color: "#1A1714",
                background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.14)", borderRadius: 8, cursor: "pointer",
              }}>
              {API_KEY_SCOPES.map(s => (
                <option key={s.value} value={s.value}>{s.label} — {s.description}</option>
              ))}
            </select>
            <p style={{ fontSize: 10.5, color: formScope === "full" ? "#D97706" : "#B0A9A4", marginTop: 5, lineHeight: 1.7 }}>
              {formScope === "full"
                ? "AIにチケットを読み取らせて実装し、ステータスも進めさせる場合や、既存チケットを修正させる場合に選びます。このキーが漏れると、チケットの中身を読まれ、書き換えられます。"
                : formScope === "read"
                  ? "AIにチケットを読み取らせて実装する場合に選びます。チケットの登録とステータスの更新はできません。"
                  : "チケットを登録するだけの場合に選びます。チケットの中身の読み取りとステータスの更新はできません。"}
            </p>
          </div>

          <div>
            <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 4 }}>対象プロジェクト</p>
            <p style={{ fontSize: 12, color: "#1A1714" }}>{projectName}</p>
            <p style={{ fontSize: 10.5, color: "#B0A9A4", marginTop: 4, lineHeight: 1.7 }}>
              このキーで操作できるのはこのプロジェクトだけです。他のプロジェクトには一切アクセスできません。
            </p>
          </div>

          {formError && (
            <p style={{ fontSize: 11.5, color: "#DC2626", lineHeight: 1.7 }}>{formError}</p>
          )}

          <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
            <Btn tone="ghost" onClick={() => { setFormOpen(false); setFormError(null); }}>キャンセル</Btn>
            <Btn onClick={() => void handleIssue()} disabled={issuing || !formName.trim()}>
              <KeyRound style={{ width: 13, height: 13 }} />
              発行する{issuing && <BtnSpinner inFlex />}
            </Btn>
          </div>
        </div>
      )}
    </>;

    const listSection = <>
      {/* 2列のときは発行の欄が左にあるので、欄を開いていても「まだありません」を出す */}
      {keys.length === 0 && (!formOpen || wide) && (
        <p style={{ fontSize: 12, color: "#9E9690", textAlign: "center", padding: "20px 0" }}>
          このプロジェクトにはまだAPIキーがありません
        </p>
      )}

      {keys.map(k => {
        const st = keyStatus(k);
        const stColor = st.kind === "active" ? GREEN : st.kind === "expired" ? "#D97706" : "#9E9690";
        const stBg = st.kind === "active" ? "#ECFDF5" : st.kind === "expired" ? "#FFFBEB" : "#F3F4F6";
        return (
          <div key={k.id} style={{
            display: "flex", alignItems: "flex-start", gap: 12, padding: "13px 15px",
            background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 11,
            opacity: st.kind === "active" ? 1 : 0.66,
          }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <code style={{ fontSize: 12, fontFamily: "var(--font-mono)", color: "#1A1714", fontWeight: 600 }}>
                  {maskedKey(k.keyPrefix)}
                </code>
                <span style={{ fontSize: 10, fontWeight: 700, color: stColor, background: stBg, padding: "2px 8px", borderRadius: 5 }}>
                  {st.label}
                </span>
                <span style={{ fontSize: 10, fontWeight: 700, color: "#6B6458", background: "#F3F4F6", padding: "2px 8px", borderRadius: 5 }}>
                  権限: {scopeLabel(k.scope)}
                </span>
              </div>
              <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 4 }}>{k.name}</p>
              <p style={{ fontSize: 10.5, color: "#B0A9A4", marginTop: 3, lineHeight: 1.6 }}>
                {k.createdBy ? `${k.createdBy} / ` : ""}{formatDay(k.createdAt)}発行
                {k.expiresAt ? ` ／ 期限 ${formatDay(k.expiresAt)}` : " ／ 無期限"}
                {" ／ 最終利用 "}{formatRelative(k.lastUsedAt)}
              </p>
            </div>
            {canManage && (
              st.kind === "active"
                ? (
                  <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
                    {/* 暗号化して保存してあるので、後からでも平文を取り出せる */}
                    <button type="button" onClick={() => void handleCopyKey(k)} title="このキーをコピーする" disabled={keyBusy === `copy:${k.id}`}
                      style={{ padding: 7, borderRadius: 8, border: "none", background: "transparent", cursor: keyBusy === `copy:${k.id}` ? "progress" : "pointer", color: "#C9C4BB", display: "inline-flex" }}
                      onMouseEnter={e => { e.currentTarget.style.background = "#ECFDF5"; e.currentTarget.style.color = GREEN; }}
                      onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#C9C4BB"; }}>
                      {keyBusy === `copy:${k.id}` ? <BtnSpinner size={14} inFlex /> : <Copy style={{ width: 14, height: 14 }} />}
                    </button>
                    <button type="button" onClick={() => setRevokeTarget(k)} title="このキーを失効させる"
                      style={{ padding: 7, borderRadius: 8, border: "none", background: "transparent", cursor: "pointer", color: "#C9C4BB" }}
                      onMouseEnter={e => { e.currentTarget.style.background = "#FEF2F2"; e.currentTarget.style.color = "#DC2626"; }}
                      onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#C9C4BB"; }}>
                      <Ban style={{ width: 14, height: 14 }} />
                    </button>
                  </div>
                )
                : (
                  <button type="button" onClick={() => void handleDelete(k)} title="一覧から削除する" disabled={keyBusy === `delete:${k.id}`}
                    style={{ padding: 7, borderRadius: 8, border: "none", background: "transparent", cursor: keyBusy === `delete:${k.id}` ? "progress" : "pointer", color: "#C9C4BB", flexShrink: 0, display: "inline-flex" }}
                    onMouseEnter={e => { e.currentTarget.style.background = "#FEF2F2"; e.currentTarget.style.color = "#DC2626"; }}
                    onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#C9C4BB"; }}>
                    {keyBusy === `delete:${k.id}` ? <BtnSpinner size={14} inFlex /> : <Trash2 style={{ width: 14, height: 14 }} />}
                  </button>
                )
            )}
          </div>
        );
      })}
    </>;

    const handlingSection = (
      <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 13 }}>
        <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 6 }}>⚠ キーの取り扱い</p>
        <ul style={{ margin: 0, paddingLeft: 16, fontSize: 11, color: "#9E9690", lineHeight: 1.9 }}>
          <li>キーはパスワードと同じです。Gitにコミットしないでください</li>
          <li>漏れた可能性があれば、その場で失効させて発行し直してください</li>
          <li>キーは暗号化して保存されているため、📋 アイコンでいつでもコピーし直せます</li>
          <li>1本のキーにつき1分あたり60リクエストまでです</li>
        </ul>
      </div>
    );

    if (!wide) {
      return (
        <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {issueSection}{listSection}{handlingSection}
        </div>
      );
    }
    // 2列のとき（チケット詳細から開いたとき。KAIZEN202612-079）：左に発行と取り扱いの注意、右にキーの一覧
    return <SplitColumns split gap={14} left={<>{issueSection}{handlingSection}</>} right={listSection} />;
  };

  // ── 描画 ──────────────────────────────────────────────────────
  const showImplement = !!implementTicket && tab === "implement" && !issuedKey;
  const showUpdate = !!implementTicket && tab === "update" && !issuedKey;
  const showFix = !!implementTicket && tab === "fix" && !issuedKey && !!fixBranches && fixBranches.length > 0;

  return (
    <>
      <div {...modalLayerAttrs()} onClick={onClose} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase, background: "rgba(10,14,12,0.35)", backdropFilter: "blur(3px)" }} />

      {/* チケット詳細から開いたときは、どのタブも一覧から開く「AIで実装」のモーダル（AiImplementDialog）と同じ幅・高さの上限にし、左右2列で出す。
          タブを切り替えても枠の幅は変わらない（KAIZEN202612-079）。スプリント・バックログ・高度検索から開いたときは今までの幅のまま */}
      <div data-api-dialog="" style={{
        position: "fixed", top: wide ? modalTopVh(3) : modalTopVh(5), left: "50%", transform: "translateX(-50%)",
        width: wide ? "min(96vw, 1040px)" : "min(94vw, 640px)", maxHeight: wide ? modalVh(94) : modalVh(90),
        background: "#FAFAF8", zIndex: zIndexBase + 1, borderRadius: 16,
        boxShadow: "0 24px 80px rgba(0,0,0,0.22)",
        display: "flex", flexDirection: "column", overflow: "hidden",
      }}>
        {/* ヘッダー */}
        <div style={{ padding: "18px 24px 14px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div style={{ width: 32, height: 32, borderRadius: 9, background: "#F5F3FF", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <KeyRound style={{ width: 16, height: 16, color: PURPLE }} />
            </div>
            <div style={{ minWidth: 0 }}>
              <p style={{ fontSize: 14, fontWeight: 800, color: "#1A1714", letterSpacing: "-0.01em" }}>
                {issuedKey ? "APIキーを発行しました" : "API連携"}
              </p>
              <p style={{ fontSize: 11, color: "#9E9690", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {keysOnly ? `${projectName} ／ APIキー管理`
                  : implementTicket ? `${implementTicket.wbs} ／ ${implementTicket.title}`
                  : isBacklog ? `${projectName} ／ バックログ${backlogFolderName ? ` ／ ${backlogFolderName}` : ""}`
                    : `${projectName} ／ ${sprintName}`}
              </p>
            </div>
          </div>
          <button type="button" onClick={onClose}
            style={{ width: 28, height: 28, borderRadius: 8, border: "1px solid rgba(26,23,20,0.10)", background: "#FFFFFF", cursor: "pointer", color: "#9E9690", flexShrink: 0, fontSize: 15, lineHeight: 1 }}>×</button>
        </div>

        {/* 登録先の親チケット。チケット詳細から開いたときの「使い方」タブだけに出し、何をコピーするのかを先に見せる */}
        {parentTicket && tab === "usage" && !issuedKey && (
          <div style={{ padding: "11px 24px", background: "#F5F3FF", borderBottom: "1px solid rgba(124,58,237,0.12)", flexShrink: 0, display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
            <GitBranch style={{ width: 14, height: 14, color: PURPLE, flexShrink: 0 }} />
            <span style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", flexShrink: 0 }}>登録先の親チケット</span>
            <span style={{ fontSize: 12, fontWeight: 800, color: PURPLE, fontFamily: "var(--font-mono)", flexShrink: 0 }}>{parentTicket.wbs}</span>
            <span title={parentTicket.title} style={{ fontSize: 12, fontWeight: 600, color: "#1A1714", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {parentTicket.title}
            </span>
          </div>
        )}

        {/* タブ（発行直後は隠す。キーのコピーに集中させるため） */}
        {!issuedKey && tabs.length > 1 && (
          <div style={{ display: "flex", gap: 4, flexWrap: "wrap", padding: "12px 24px 0", background: "#FAFAF8", flexShrink: 0 }}>
            {tabs.map(([id, label]) => (
              <button key={id} type="button" onClick={() => setTab(id)}
                style={{
                  padding: "7px 16px", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "none", cursor: "pointer",
                  background: tab === id ? GREEN : "transparent", color: tab === id ? "#FFFFFF" : "#6B6458",
                }}>{label}</button>
            ))}
          </div>
        )}

        {/* 「AIで実装」は、一覧から開くモーダルと同じ左右2列とフッター（閉じる・手順をコピー）で、本体が出す（KAIZEN202612-079）。
            キーの読み込みを自分で持つので、下の読み込み中の表示を待たない。
            タブを切り替えてもチェックの状態が消えないよう、外さずに隠すだけにする */}
        {implementTicket && projectId && (
          <div data-api-implement="" style={{ display: showImplement ? "flex" : "none", flexDirection: "column", flex: "1 1 auto", minHeight: 0 }}>
            <AiImplementPanel
              ticket={{ wbs: implementTicket.wbs, title: implementTicket.title, parentId: implementTicket.parentId }}
              childCount={implementTicket.childCount}
              projectId={projectId}
              projectName={projectName}
              zIndexBase={zIndexBase}
              keysRevision={keysRevision}
              onKeyIssued={handleImplementKeyIssued}
              split={{ onClose }}
            />
          </div>
        )}

        {/* 本文（「AIで実装」の間は隠す。ほかのタブの中身は外さずに残す） */}
        <div style={{ padding: "18px 24px 20px", overflowY: "auto", flex: 1, display: showImplement ? "none" : undefined }}>
          {/* 「AIで修正」もキーの読み込みを自分で持つ。タブを切り替えても選んだキーが残るよう、隠すだけにする */}
          {implementTicket && projectId && (
            <div style={{ display: showUpdate ? "block" : "none" }}>
              <AiUpdatePanel
                ticket={{ wbs: implementTicket.wbs, title: implementTicket.title, parentId: implementTicket.parentId }}
                projectId={projectId}
                projectName={projectName}
                keysRevision={keysRevision}
                onKeyIssued={handleImplementKeyIssued}
                memberNames={memberNames}
                categoryNames={categoryNames}
                candidatesLoading={loading}
                split={wide}
                zIndexBase={zIndexBase}
              />
            </div>
          )}
          {/* 「AIで手直し」もキーの読み込みを自分で持つ。タブを切り替えても書いた内容が残るよう、隠すだけにする（KAIZEN202612-077） */}
          {implementTicket && projectId && fixBranches && fixBranches.length > 0 && (
            <div style={{ display: showFix ? "block" : "none" }}>
              <AiFixPanel
                ticket={{ wbs: implementTicket.wbs, title: implementTicket.title, parentId: implementTicket.parentId }}
                projectId={projectId}
                projectName={projectName}
                branches={fixBranches}
                keysRevision={keysRevision}
                onKeyIssued={handleImplementKeyIssued}
                split={wide}
                zIndexBase={zIndexBase}
              />
            </div>
          )}
          {!showImplement && !showUpdate && !showFix && (loadError
            ? <p style={{ fontSize: 12, color: "#DC2626" }}>{loadError}</p>
            : loading
              ? (
                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 10, padding: "40px 0" }}>
                  <Loader2 className="animate-spin" style={{ width: 22, height: 22, color: GREEN }} />
                  <p style={{ fontSize: 12, color: "#9E9690" }}>APIキーを読み込んでいます</p>
                </div>
              )
              : issuedKey
                ? renderIssued()
                : tab === "usage" ? renderUsage()
                  : tab === "embed" ? renderEmbed()
                    : renderKeys())}

          {manualCopyText && (
            <div style={{ marginTop: 14 }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: "#D97706", marginBottom: 5 }}>
                下のテキストを選択してコピーしてください
              </p>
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
        </div>

        {/* フッター（「AIで実装」の間は、本体が出すフッターと二重にならないよう出さない） */}
        {!showImplement && <div style={{ padding: "13px 24px", borderTop: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", display: "flex", justifyContent: "flex-end", gap: 8, flexShrink: 0 }}>
          {issuedKey
            ? <Btn onClick={() => { setIssuedKey(null); setTab(initialTab); }}>コピーしました。閉じる</Btn>
            : <Btn tone="ghost" onClick={onClose}>閉じる</Btn>}
        </div>}
      </div>

      {/* 失効の確認 */}
      {revokeTarget && (
        <>
          <div {...modalLayerAttrs()} onClick={() => setRevokeTarget(null)} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase + 20, background: "rgba(10,14,12,0.35)" }} />
          <div style={{
            position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%,-50%)",
            width: "min(92vw, 420px)", background: "#FFFFFF", zIndex: zIndexBase + 21, borderRadius: 14,
            boxShadow: "0 24px 80px rgba(0,0,0,0.24)", padding: "20px 22px",
          }}>
            <p style={{ fontSize: 13.5, fontWeight: 800, color: "#1A1714", display: "flex", alignItems: "center", gap: 7 }}>
              <AlertTriangle style={{ width: 15, height: 15, color: "#D97706" }} />このキーを失効させますか
            </p>
            <p style={{ fontSize: 12, color: "#4B4640", marginTop: 10, lineHeight: 1.8 }}>
              「{revokeTarget.name}」（<code style={{ fontFamily: "var(--font-mono)" }}>{maskedKey(revokeTarget.keyPrefix)}</code>）
            </p>
            <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 8, lineHeight: 1.8 }}>
              失効させると、このキーを使っている連携はただちに 401 で失敗するようになります。
              この操作は取り消せません。
            </p>
            <p style={{ fontSize: 11.5, color: "#D97706", marginTop: 8 }}>
              最終利用: {formatRelative(revokeTarget.lastUsedAt)}
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18 }}>
              <Btn tone="ghost" onClick={() => setRevokeTarget(null)} disabled={keyBusy === `revoke:${revokeTarget.id}`}>キャンセル</Btn>
              <Btn tone="danger" onClick={() => void handleRevoke(revokeTarget)} loading={keyBusy === `revoke:${revokeTarget.id}`}>失効させる</Btn>
            </div>
          </div>
        </>
      )}
    </>
  );
}
