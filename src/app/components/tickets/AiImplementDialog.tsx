// 「AIで実装」の本体。チケット詳細の「API連携」（ApiIntegrationDialog）の1つのタブとして出す。
// モーダル枠（AiImplementDialog）は、本体を単独で開くときのためのもの。
// 一覧の一括操作のバーからは、選んだ複数のチケット（tickets）を渡して枠ごと開く。
//
// ApiIntegrationDialog（AI にチケットを登録させる）の逆向きで、
// AI にチケットを読み取らせて実装させるための手順書をコピーする。
// 利用者がやるのは「どこまでやるかを選ぶ → コピー → AI に貼る」だけ。
// 本文・画像・コメント・子チケットは、AI が API（GET /api/v1/ticket）で自分で取りに行く。
//
// どこまでやるかは6つのチェックボックスで選ぶ。
//   ・初期値はすべて OFF。「実装」を選ぶまでコピーできない（うっかり全部やらせない）
//   ・前提が揃っていない項目は選べない（「PR作成」だけ ON、のような矛盾を作らせない）
//   ・「マージ」は取り消せないので、ON にするときに確認を1回挟む
//   ・「チケットのステータスの更新」の下で、最後に進めるステータスを選ぶ（BRU21-004）。
//     作業のチェックを切り替えるたびに、範囲に合わせた値（マージ → クローズ／PR作成 → レビュー中）へ切り替わる
// 「クローズ後に動作確認する」のチェック（KAIZEN202612-017）は、手順をコピーしたときに選んだ親チケットへ保存する。
//   付けたら、クローズ後に「動作確認」を押すまで「動作確認待ち」を出す。付けなければ、クローズしても出さない
//   （人が手で進めたチケットは、クローズしたときに DB のトリガーが一律で付ける。値が入っていればトリガーは変えない）
// 親のブランチ（dev・stg・main・production）が2本以上あるリポジトリでは、「ブランチ作成」の下で
//   入れ先と開発ブランチを選ぶ（ENHA2-061-3。欄と読み込みは components/branches/useFlowTarget.tsx）
// モーダルの枠から開いたときは、左に選ぶもの・右にステータスの進み方と APIキー・フッターに手順をコピーの2列で出す（KAIZEN202612-065）。
//   左のチェックの行は、チェックを付け外ししても高さを変えない。選んだ作業の設定（最後に進めるステータス・入れ先・マージ・SQL）は右の列の上に出す
//   API連携のタブの中（ApiIntegrationDialog）では、今までどおり1列で出す
// 依存関係と手順書の中身は src/app/lib/apiImplementPrompt.ts が持つ。
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Sparkles, Copy, AlertTriangle, Loader2, ChevronRight, ChevronDown, Terminal, KeyRound, Lock } from "lucide-react";
import { isSupabaseEnabled, supabase } from "@/lib/supabase";
import { copyText as copyToClipboard, copyTextWhenReady } from "@/lib/clipboard";
import { escStack } from "@/app/lib/escStack";
import { fetchProjectRepos, mainRepoOf } from "@/app/lib/githubRepos";
import { RepoSelect } from "@/app/components/github/RepoSelect";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import type { ProjectGithubRepo } from "@/app/types";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { saveImplementConditions } from "@/app/lib/aiImplementConditions";
import { BULK_RUNBOOK_NOTE, runbookEntryOrFull } from "@/app/lib/runbook";
import { CurlAllowHint } from "@/app/components/shared/CurlAllowHint";
import {
  listApiKeys, createApiKey, revealApiKey,
  isActiveKey, maskedKey, scopeLabel, canReadTickets, canUpdateStatus,
  type ApiKeyRow,
} from "@/app/lib/apiKeys";
import {
  IMPLEMENT_STEPS, EMPTY_SELECTION, toggleStep, lockedReason, statusPlan, buildImplementPrompt,
  bulkStatusPlan, buildBulkImplementPrompt, FINAL_STATUSES, finalStatusLockedReason, setFinalStatus, setNotProd, deployOf,
  type ImplementSelection, type ImplementStep, type BulkImplementTicket, type FinalStatus,
} from "@/app/lib/apiImplementPrompt";
import { AiSqlOption, AiSqlOptionCompact, aiSqlHeightKey, useAiSql } from "@/app/components/branches/AiSqlOption";
import { LoadingField, knownFieldHeight } from "@/app/components/branches/parts";
import { FlowFinalNote, FlowMergeNote, FlowTargetField, useFlowTarget } from "@/app/components/branches/useFlowTarget";
import { BtnSpinner } from "@/app/components/shared/PageLoader";
import { CopyPromptButton } from "@/app/components/shared/CopyPromptButton";
import { HelpPopover } from "@/app/components/shared/HelpPopover";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP, useModalPortalTarget } from "@/app/components/shared/ModalLayer";
import { AiDialogFrame, AiDialogFooter } from "@/app/components/shared/AiDialogFrame";
import { PromptFill } from "@/app/components/tickets/ApiDialogSplit";

const GREEN = "#059669";
const PURPLE = "#7C3AED";

/** この画面から発行するキーの名前と期限。権限は「すべて」固定（読み取り・ステータス更新・PRの紐づけに要る） */
const QUICK_KEY_NAME = "AIで実装用";
const QUICK_KEY_DAYS = 90;

/**
 * 2列のときの「実装するチケット」の一覧の最低の高さ（KAIZEN202612-083）。
 * 1行 34px（上下の余白 8px ＋ 文字）×2行 ＋ 行の区切りの線 1px ＋ 枠の上下の線 2px。
 * BULK_TITLE_HEIGHT は、見出し（文字 11px の行の高さ 16px ＋ 下の余白 7px）
 */
const BULK_LIST_MIN_HEIGHT = 34 * 2 + 1 + 2;
const BULK_TITLE_HEIGHT = 16 + 7;

/**
 * 幅の狭い画面では、2列をやめて1列に並べ、本文全体をスクロールする（KAIZEN202612-065）。
 * 「どこまでやりますか」の各行の説明文は、一覧の一括操作から2列で開いたときは「？」の中だけに出し、1列のときは今までどおり行の中に出す（KAIZEN202612-084）
 */
const SPLIT_CSS = `.aiimpl-step-desc { display: none; }
@media (max-width: 760px) {
  .aiimpl-step-desc { display: block; }
  .aiimpl-steps-help { display: none !important; }
  .aiimpl-split { flex-direction: column !important; overflow-y: auto; }
  .aiimpl-split > .aiimpl-col { flex: none !important; overflow: visible !important; }
  .aiimpl-right-inner { position: static !important; }
  .aiimpl-split > .aiimpl-right { padding: 0 !important; }
  .aiimpl-split > .aiimpl-right { border-left: none !important; border-top: 1px solid rgba(26,23,20,0.07); }
  .aiimpl-fill { flex: none !important; }
  .aiimpl-prompt { flex: none !important; max-height: 280px; }
}`;

/**
 * 手順をコピーしたチケット（親だけ）に、クローズ後に動作確認するかを保存する（KAIZEN202612-017）。
 * 列が無い DB（SQL を当てる前）では何もしない。保存できなかったときはエラーの文を返す
 */
async function saveOperationCheck(projectId: string, wbsList: string[], required: boolean): Promise<string | null> {
  if (!isSupabaseEnabled || !projectId || wbsList.length === 0) return null;
  const missingColumn = (e: { code?: string; message?: string }) =>
    e.code === "42703" || e.code === "PGRST204" || /operation_check_required/.test(e.message ?? "");
  const { data, error } = await supabase!.from("sprint_tickets").select("id, sprints!inner(project_id)")
    .in("wbs", wbsList).eq("sprints.project_id", projectId).is("parent_id", null);
  if (error) return error.message;
  const ids = (data ?? []).map((r: { id: string }) => r.id);
  if (ids.length === 0) return null;
  const { error: updateError } = await supabase!.from("sprint_tickets").update({ operation_check_required: required }).in("id", ids);
  if (updateError && !missingColumn(updateError)) return updateError.message;
  return null;
}

export interface AiImplementPanelProps {
  /** 1件のチケットを実装させるとき（チケット詳細から開いたとき） */
  ticket?: { wbs: string; title: string; parentId?: string | null };
  /** 開いているチケットの子の数（子チケットなら 0） */
  childCount?: number;
  /** 複数のチケットを実装させるとき（一覧で選んだとき）。渡すと複数件用の手順書になる */
  tickets?: BulkImplementTicket[];
  projectId: string;
  projectName: string;
  /** マージの確認を重ねる高さの基準（モーダル枠と同じ値を渡す） */
  zIndexBase?: number;
  /** 変わったらキーの一覧を読み直す（同じ画面の「APIキー」タブで発行・失効したとき） */
  keysRevision?: number;
  /** この画面からキーを発行したとき。同じ画面の「APIキー」タブの一覧へ足すために使う */
  onKeyIssued?: (row: ApiKeyRow) => void;
  /** 最初に選んでおくリポジトリと入れ先（ブランチ管理からドラッグして開いたとき）。渡すと「ブランチ作成」まで選んだ状態で開く */
  initialTarget?: { repo: string; target: string };
  /** モーダルの枠（AiImplementDialog）から開いたとき。左右2列とフッターで出す（KAIZEN202612-065） */
  split?: { onClose: () => void };
}

/**
 * 「AIで実装」の本体（どこまでやるか・キー・コピー）。ESC で閉じる処理はモーダル枠の側が持つ。
 * マージの確認だけはポータルで枠の外（タブの中の出し先。タブの外では body 直下）へ出す。枠が transform を持つため、中に fixed で置くと枠に引きずられる。
 */
export function AiImplementPanel({
  ticket, childCount = 0, tickets, projectId, projectName, zIndexBase = 310, keysRevision = 0, onKeyIssued, initialTarget, split,
}: AiImplementPanelProps) {
  // KAIZEN202612-075 body の直下ではなく、このタブの出し先へ出す（別のタブへ移ったら、いっしょに隠れる）
  const modalRoot = useModalPortalTarget();
  const bulk = tickets && tickets.length > 0 ? tickets : null;
  // 一覧の一括操作から2列で開いたとき（1件だけ選んだときも）は、「どこまでやりますか」の各行の説明文を「？」の中へ移して1行ずつにする。
  // 「実装するチケット」の一覧の分だけ左の列が高くなり、説明文があると入りきらないため（KAIZEN202612-084）。1つのチケットから開いたときは今までどおり
  const compactSteps = !!split && !!bulk;
  const { userRole, userName } = useAuth();
  const { toast } = useToast();
  const canManage = userRole === "admin" || userRole === "owner";

  const [selection, setSelection] = useState<ImplementSelection>(() =>
    initialTarget ? toggleStep(toggleStep(EMPTY_SELECTION, "implement", true), "branch", true) : EMPTY_SELECTION);
  // クローズ後に動作確認する（KAIZEN202612-017）。初期値は OFF
  const [operationCheck, setOperationCheck] = useState(false);
  // 「マージ」を ON にする前の確認
  const [mergeConfirm, setMergeConfirm] = useState(false);

  const [loading, setLoading] = useState(true);
  const [keys, setKeys] = useState<ApiKeyRow[]>([]);
  const [selectedKeyId, setSelectedKeyId] = useState("");
  const [revealedKey, setRevealedKey] = useState<string | null>(null);
  const [revealing, setRevealing] = useState(false);
  const [revealError, setRevealError] = useState<string | null>(null);
  // どのキーの復号を済ませた（または実行中）か。発行直後のキーは平文が手元にあるので復号を省く
  const revealedForRef = useRef("");

  /**
   * プロジェクトに登録したリポジトリと、反映するリポジトリ（KAIZEN202612-013）。
   * 最初はメイン。手順書のリポジトリ・既定ブランチ・API の repo は、選んだリポジトリのものになる
   */
  const [projectRepos, setProjectRepos] = useState<ProjectGithubRepo[]>([]);
  const [repoSel, setRepoSel] = useState(initialTarget?.repo ?? "");
  const selectedRepo = projectRepos.find(r => r.repoFullName === repoSel) ?? mainRepoOf(projectRepos);
  const repo = selectedRepo?.repoFullName ?? null;

  // 入れ先と開発ブランチ（ENHA2-061-3）
  const wbsList = useMemo(() => (bulk ? bulk.map(t => t.wbs) : ticket ? [ticket.wbs] : []), [bulk, ticket?.wbs]);
  const branchTarget = useFlowTarget({ projectId, repo, wbsList, initialTarget: repo === initialTarget?.repo ? initialTarget?.target : undefined });
  // 既定ブランチは GitHub の今の値を優先する。読めないときは控えの値
  const defaultBranch = branchTarget.flow?.defaultBranch ?? selectedRepo?.defaultBranch ?? null;
  // ブランチを作らないときは、いまのブランチのまま進めるので入れ先は関係しない
  const flow = selection.branch ? branchTarget.promptFlow : null;
  const notProd = flow && !flow.isProd ? flow.target : null;
  useEffect(() => { setSelection(prev => setNotProd(prev, notProd)); }, [notProd]);
  // SQLも自動で実行する（KAIZEN202612-054-3）。入れ先が決まるまでは調べない
  const aiSql = useAiSql({
    projectId, repo, enabled: selection.merge && !branchTarget.loading,
    base: flow?.target ?? defaultBranch,
  });
  // マージ先の環境のデプロイの仕方（KAIZEN202612-082）。ブランチを読み込めなかったときは null（手順書に「読み込めなかった」と書く）
  const deploy = selection.merge ? deployOf(branchTarget.flow, flow?.target ?? defaultBranch ?? "") : null;

  const [issuing, setIssuing] = useState(false);
  const issuingRef = useRef(false);
  const [issueError, setIssueError] = useState<string | null>(null);

  const [promptOpen, setPromptOpen] = useState(false);
  const [manualCopyText, setManualCopyText] = useState<string | null>(null);

  // 確認ダイアログが開いている間の ESC は、確認だけを閉じる（枠の ESC より後に積まれるので先に効く）
  useEffect(() => {
    if (!mergeConfirm) return;
    const close = () => setMergeConfirm(false);
    escStack.push(close);
    return () => escStack.pop(close);
  }, [mergeConfirm]);

  // 手順の中身の大きな枠（2列のとき）を開いている間の ESC は、その枠だけを閉じる
  useEffect(() => {
    if (!split || !promptOpen) return;
    const close = () => setPromptOpen(false);
    escStack.push(close);
    return () => escStack.pop(close);
  }, [split, promptOpen]);

  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
  const target = useMemo(
    () => ({ isChild: !!ticket?.parentId, childCount: ticket?.parentId ? 0 : childCount }),
    [ticket?.parentId, childCount],
  );
  // 子チケットは「対応完了」までなので、最後に進めるステータスは選ばせない
  const canChooseFinal = bulk ? bulk.some(t => !t.isChild) : !target.isChild;

  // ── 読み込み ──────────────────────────────────────────────────
  useEffect(() => {
    if (!isSupabaseEnabled || !projectId) { setLoading(false); return; }
    let cancelled = false;
    void (async () => {
      const [rows, repoList] = await Promise.all([
        listApiKeys(projectId),
        // リポジトリの表（add_project_github_repos.sql）が無い環境では projects の列からメインの1本を作る。
        // GitHub連携の列も無い環境ではエラーになるが、その場合はリポジトリ未登録として手順書を作るだけなので握りつぶしてよい
        fetchProjectRepos(projectId).catch(() => [] as ProjectGithubRepo[]),
      ]);
      if (cancelled) return;
      const active = rows.filter(isActiveKey);
      setKeys(active);
      // 既定は「すべて」のキー。無ければ読み取れるキー（一覧は作成日の降順）。
      // 読み直したときは、選んでいたキーがまだ使えるならそのままにする
      const first = active.find(canUpdateStatus) ?? active.find(canReadTickets);
      setSelectedKeyId(prev => (prev && active.some(k => k.id === prev && canReadTickets(k)) ? prev : (first?.id ?? "")));
      setProjectRepos(repoList);
      // 読み直したときは、選んでいたリポジトリがまだ登録されていればそのままにする（無ければメインに戻す）
      setRepoSel(prev => (prev && repoList.some(r => r.repoFullName === prev) ? prev : (mainRepoOf(repoList)?.repoFullName ?? "")));
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, [projectId, keysRevision]);

  // 選ばれたキーの平文をサーバーで復号して取り出す（ApiIntegrationDialog と同じ仕組み）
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

  // ── チェックボックス ──────────────────────────────────────────
  const handleToggle = (step: ImplementStep, on: boolean) => {
    if (on && lockedReason(step, selection)) return;
    // マージは取り消せないので、ON にするときだけ確認を挟む
    if (step === "merge" && on) { setMergeConfirm(true); return; }
    setSelection(prev => toggleStep(prev, step, on));
  };

  // ── キー ──────────────────────────────────────────────────────
  const selectedKey = keys.find(k => k.id === selectedKeyId) ?? null;
  const readableKeys = keys.filter(canReadTickets);

  /** 選んだ範囲に対して、いまのキーで足りないこと。足りていれば null */
  const keyProblem: string | null = (() => {
    if (!selectedKey) return null;
    if (!canReadTickets(selectedKey)) return "このキーは「登録のみ」のため、チケットを読み取れません。";
    if (selection.status && !canUpdateStatus(selectedKey)) {
      return "このキーは「読み取りのみ」のため、ステータスを更新できません。権限が「すべて」のキーを選ぶか、「チケットのステータスの更新」を外してください。";
    }
    // PRの作成・マージは AI が POST /api/github/ticket-pull-create・ticket-merge で行う（BRU21-001）。
    // これも「すべて」のキーだけに許している
    if (selection.pr && !canUpdateStatus(selectedKey)) {
      return "このキーは「読み取りのみ」のため、PRを作成できません。権限が「すべて」のキーを選ぶか、「PR作成」を外してください。";
    }
    return null;
  })();

  const handleQuickIssue = async () => {
    // BUG-05: state だけだと同じレンダーのハンドラが2回走ったとき両方すり抜け、キーが2本発行される
    if (issuingRef.current) return;
    issuingRef.current = true;
    setIssuing(true);
    setIssueError(null);
    try {
      const result = await createApiKey({
        name: QUICK_KEY_NAME, projectId, expiresInDays: QUICK_KEY_DAYS, scope: "full",
      });
      if (!result.ok) { setIssueError(result.error); return; }
      // 発行直後は平文が手元にあるので、復号の往復を省いてそのまま使う
      revealedForRef.current = result.result.row.id;
      setRevealedKey(result.result.plainKey);
      setRevealing(false);
      setRevealError(null);
      setKeys(prev => [result.result.row, ...prev]);
      setSelectedKeyId(result.result.row.id);
      onKeyIssued?.(result.result.row);
      toast(`APIキー「${QUICK_KEY_NAME}」を発行しました`);
    } finally {
      issuingRef.current = false;
      setIssuing(false);
    }
  };

  // ── 手順書 ────────────────────────────────────────────────────
  const prompt = useMemo(() => bulk
    ? buildBulkImplementPrompt({
      baseUrl, projectName, tickets: bulk, selection, repo, defaultBranch, flow, sql: aiSql.sql, deploy,
      plainKey: revealedKey ?? undefined,
    })
    : buildImplementPrompt({
      baseUrl, projectName, wbs: ticket?.wbs ?? "", title: ticket?.title ?? "",
      target, selection, repo, defaultBranch, flow, sql: aiSql.sql, deploy,
      plainKey: revealedKey ?? undefined,
      // flow・deploy は描画のたびに作り直されるので、中身で比べる
    }), [bulk, baseUrl, projectName, ticket?.wbs, ticket?.title, target, selection, repo, defaultBranch, JSON.stringify(flow), JSON.stringify(aiSql.sql), JSON.stringify(deploy), revealedKey]);

  const keyEmbedded = !!revealedKey && !keyProblem;
  /**
   * コピーできない理由。null ならコピーできる。
   * キーを1本も見られない人（管理者以外。RLS で一覧が空になる）は、キー欄を空にした手順書をコピーできる。
   */
  const blockedReason: string | null =
    !selection.implement ? "「実装」にチェックを入れると、コピーできるようになります"
      : loading || revealing ? "キーを読み込んでいます"
        : selection.branch && branchTarget.problem ? branchTarget.problem
        : aiSql.loading ? "SQL の実行先を調べています"
        : keyProblem ? keyProblem
          : selectedKey && !revealedKey ? (revealError ?? "キーを読み込めませんでした")
            : null;
  /** 押せない理由が読み込みの待ち（キー・ブランチ・SQL の実行先）か。ボタンにぐるぐるを出す（KAIZEN202612-080） */
  const copyWaiting = !!selection.implement && (
    loading || revealing
    || (selection.branch && branchTarget.problem ? branchTarget.loading : aiSql.loading)
  );

  /** 動作確認の印を保存する親チケット。子チケットはクローズにならないので外す */
  const parentWbsList = useMemo(
    () => (bulk ? bulk.filter(t => !t.isChild).map(t => t.wbs) : (ticket && !target.isChild ? [ticket.wbs] : [])),
    [bulk, ticket, target.isChild],
  );

  const [reserving, setReserving] = useState(false);
  const reservingRef = useRef(false);
  const [reserveError, setReserveError] = useState<string | null>(null);

  /** 選んだブランチとチケットを記録してから、手順を返す。記録できなければ例外 */
  const reserveThenPrompt = async () => {
    await branchTarget.reserve();
    return prompt;
  };

  /** 入口の文（一時キー入り）をコピーしたか（KAIZEN202612-098-2）。false なら全文 */
  const copiedEntryRef = useRef(false);
  const notifyCopied = () => {
    toast(copiedEntryRef.current ? "入口の文をコピーしました（一時キー入り）。AIに貼り付けてください"
      : keyEmbedded ? "手順をコピーしました（APIキー入り）。AIに貼り付けてください" : "手順をコピーしました。AIに貼り付けてください");
    setManualCopyText(null);
  };

  /**
   * コピーする文。キーを入れられるときは、手順書を段階に分けてサーバーに置き、入口の文（数行・一時キー入り）にする（KAIZEN202612-098-2）。
   * キーを入れられないとき（キーを見られない人）・表が無い DB では、今までどおり全文
   */
  const buildCopyText = async (): Promise<string> => {
    const full = flow ? await reserveThenPrompt() : prompt;
    copiedEntryRef.current = false;
    if (!keyEmbedded || !revealedKey || !selectedKeyId) return full;
    const title = bulk
      ? `AIで実装（${bulk.length}件：${bulk.map(t => t.wbs).join("・")}）`
      : `AIで実装 ${ticket?.wbs ?? ""} ${ticket?.title ?? ""}`.trim();
    const text = await runbookEntryOrFull({
      keyId: selectedKeyId, plainKey: revealedKey, kind: "implement", title, full, note: bulk ? BULK_RUNBOOK_NOTE : null,
    });
    copiedEntryRef.current = text !== full;
    return text;
  };

  const handleCopy = async () => {
    // BUG-05 記録・手順書の用意（一時キーの発行）の間に押し直されても、2回走らないようにする
    if (reservingRef.current) return;
    reservingRef.current = true;
    setReserving(true);
    try {
      await copyAndSave();
    } finally {
      reservingRef.current = false;
      setReserving(false);
    }
  };

  const copyAndSave = async () => {
    setReserveError(null);
    let ok: boolean;
    let copied: string;
    try {
      // 記録できないまま渡すと、番号の無いブランチ名では PR を作れないので、記録できたときだけ手順をコピーする。
      // コピーは押した時点で始める。記録・手順書の用意を待ってから始めると、ブラウザに断られることがある（KAIZEN202612-048）
      const textPromise = buildCopyText();
      ok = await copyTextWhenReady(textPromise);
      copied = await textPromise;
    } catch (e) {
      // ここへ来るのは記録・手順書の用意の失敗だけ（コピーの失敗は false で返る）
      setReserveError((e as Error)?.message ?? "ブランチを記録できませんでした。");
      return;
    }
    // コピーしたら、そのときのチェックの値をチケットへ保存する（コピーし直したら、最後のコピーの値になる）
    void saveOperationCheck(projectId, parentWbsList, operationCheck).then(err => {
      if (err) toast(`「クローズ後に動作確認する」を保存できませんでした（${err}）`, "error");
    });
    // コピーした条件をチケットごとに残す。コメントの「この返信で実装を続ける」が使う（KAIZEN202612-097）。キーは id だけを残す
    void saveImplementConditions({
      projectId, wbsList,
      condition: {
        selection, operationCheck, repo, defaultBranch, flow,
        sql: selection.merge ? aiSql.sql ?? null : null, deploy: deploy ?? null,
      },
      apiKeyId: keyEmbedded ? selectedKeyId : null,
      copiedBy: userName || null,
    }).then(err => {
      if (err) toast(`コピーした条件を保存できませんでした（${err}）`, "error");
    });
    if (ok) {
      notifyCopied();
    } else {
      setManualCopyText(copied);
      toast("自動コピーできませんでした。下のテキストを手動でコピーしてください", "error");
    }
  };

  /** 手動コピーの欄の「コピー」。記録は済んでいるので、何も待たずに欄の全文をコピーする */
  const handleManualCopy = async () => {
    if (!manualCopyText) return;
    if (await copyToClipboard(manualCopyText)) notifyCopied();
    else toast("コピーできませんでした。下のテキストを選択してコピーしてください", "error");
  };

  // ── 描画 ──────────────────────────────────────────────────────
  const renderKeySection = () => {
    if (loading) {
      return (
        <p style={{ fontSize: 11.5, color: "#9E9690", display: "flex", alignItems: "center", gap: 6 }}>
          <Loader2 className="animate-spin" style={{ width: 13, height: 13, color: GREEN }} />APIキーを読み込んでいます
        </p>
      );
    }

    const issueButton = canManage && (
      <button type="button" onClick={() => void handleQuickIssue()} disabled={issuing}
        style={{
          display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 12, fontWeight: 700,
          color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9,
          cursor: issuing ? "not-allowed" : "pointer", opacity: issuing ? 0.6 : 1,
        }}>
        <KeyRound style={{ width: 13, height: 13 }} />
        {`権限「すべて」のキーを発行する（${QUICK_KEY_DAYS}日間有効）`}{issuing && <BtnSpinner inFlex />}
      </button>
    );

    // 2列（モーダル）のときは、説明の文を「？」に移し、1行の状態だけを出す（KAIZEN202612-065）
    if (split && readableKeys.length === 0) {
      const head = canManage ? "チケットを読み取れるAPIキーがまだありません" : "APIキーは管理者だけが参照できます";
      return (
        <div>
          <p style={{ fontSize: 11.5, fontWeight: 700, color: "#92400E", display: "flex", alignItems: "center", gap: 4 }}>
            ⚠ {head}
            <HelpPopover title={head}>
              <p>
                {canManage
                  ? "これまでのキーは「登録のみ」です。AIがチケットを読み取るには、権限が「読み取りのみ」または「すべて」のキーが必要です。"
                  : selection.pr
                    ? "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取った権限が「すべて」のキーに置き換えてください（PRをチケットに紐づけるのに必要です）。"
                    : "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取ったキー（権限が「すべて」または「読み取りのみ」のもの）に置き換えてください。"}
              </p>
            </HelpPopover>
          </p>
          {canManage && <div style={{ marginTop: 8 }}>{issueButton}</div>}
          {issueError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 6, lineHeight: 1.6 }}>{issueError}</p>}
        </div>
      );
    }
    if (split) {
      const problem = keyProblem ?? revealError;
      return (
        <div>
          <CustomSelect
            value={selectedKeyId}
            onChange={setSelectedKeyId}
            options={readableKeys.map(k => ({ value: k.id, label: `${maskedKey(k.keyPrefix)}（${k.name}） ／ 権限: ${scopeLabel(k.scope)}` }))}
          />
          <p data-key-state="" style={{ fontSize: 11, marginTop: 6, lineHeight: 1.6, color: problem ? "#DC2626" : keyEmbedded ? GREEN : "#B0A9A4", display: "flex", alignItems: "center", gap: 4 }}>
            {revealing
              ? <><Loader2 className="animate-spin" style={{ width: 12, height: 12, color: GREEN, flexShrink: 0 }} />キーを読み込んでいます</>
              : problem ? <>⚠ このキーでは手順をコピーできません<HelpPopover title="このキーでは手順をコピーできません"><p>{problem}</p></HelpPopover></>
                : keyEmbedded ? <>✅ キーを埋め込んでコピーします<HelpPopover title="APIキー"><p>選択中のキーを埋め込んだ状態でコピーされます。APIキーを別に貼る必要はありません。</p></HelpPopover></>
                  : "キーを読み込めませんでした。"}
          </p>
          {keyProblem && canManage && !keys.some(canUpdateStatus) && (
            <div style={{ marginTop: 6 }}>
              {issueButton}
              {issueError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 6, lineHeight: 1.6 }}>{issueError}</p>}
            </div>
          )}
        </div>
      );
    }

    if (readableKeys.length === 0) {
      return (
        <div style={{ padding: "12px 14px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10 }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E" }}>
            {canManage ? "チケットを読み取れるAPIキーがまだありません" : "APIキーは管理者だけが参照できます"}
          </p>
          <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 5, lineHeight: 1.8 }}>
            {canManage
              ? "これまでのキーは「登録のみ」です。AIがチケットを読み取るには、権限が「読み取りのみ」または「すべて」のキーが必要です。"
              : selection.pr
                ? "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取った権限が「すべて」のキーに置き換えてください（PRをチケットに紐づけるのに必要です）。"
                : "キーの欄を空にした手順がコピーされます。AIに貼り付けたあと、管理者から受け取ったキー（権限が「すべて」または「読み取りのみ」のもの）に置き換えてください。"}
          </p>
          {canManage && <div style={{ marginTop: 10 }}>{issueButton}</div>}
          {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
        </div>
      );
    }

    return (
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
                : keyEmbedded ? "✅ 数行の入口の文がコピーされます。AI は書かれた URL から段階ごとに手順を取りに行きます。キーは、選択中のキーと同じ権限で7日だけ使える一時キーが入ります（APIキーそのものは入りません）。"
                  : "キーを読み込めませんでした。"}
        </p>
        {keyEmbedded && <div style={{ marginTop: 4 }}><CurlAllowHint /></div>}
        {/* ステータス更新・PR作成を選んだのに「すべて」のキーが無いときは、その場で発行できるようにする */}
        {keyProblem && canManage && !keys.some(canUpdateStatus) && (
          <div style={{ marginTop: 8 }}>
            {issueButton}
            {issueError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 8, lineHeight: 1.7 }}>{issueError}</p>}
          </div>
        )}
      </div>
    );
  };

  const sectionTitle: React.CSSProperties = { fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 7 };

  /** 手順をコピーするボタン（モーダルではフッター、API連携のタブでは本文のいちばん下に置く。KAIZEN202612-065） */
  const copyButton = (
      <CopyPromptButton onClick={() => void handleCopy()} disabled={!!blockedReason} waiting={copyWaiting} busy={reserving}
        label={keyEmbedded ? "手順をコピー（一時キー入り）" : "手順をコピー"} />
  );
  const introText = (oneBranch: boolean) => (
        <p style={{ fontSize: 12.5, color: "#4B4640", lineHeight: 1.8 }}>
          どこまでやるかを選んで手順をコピーし、AIに貼り付けてください。
          {bulk
            ? <>選んだ <strong>{bulk.length} 件のチケット</strong>を、AIが上から1件ずつ読み取って実装します（{oneBranch ? "ブランチ・PRは、全部のチケットで1本です" : "ブランチ・PRを作るときは、チケットごとに分かれます"}）。本文・画像・コメント・子チケットは、AIが自分で読み取ります。</>
            : <>チケットの本文・画像・コメント{target.childCount > 0 ? <>・<strong>子チケット {target.childCount} 件</strong></> : ""}は、AIが自分で読み取ります。</>}
          <strong>コピーして貼り直す必要はありません。</strong>
        </p>
  );
  // 2列（モーダル）のときは、画面の高さに収めるため冒頭の説明文を出さない（KAIZEN202612-065）
  const intro = split ? null : introText(!!flow && !flow.hotfix);
  const ticketList = <>
        {/* 実装するチケット（複数選んだときだけ）。この順に実装させる */}
        {/* 2列のときは、枠の高さ（shared/AiDialogFrame。どのタブも同じ）に入りきらない分だけ一覧を縮め、一覧の中でスクロールさせる。
            縮めるのは2行分（BULK_LIST_MIN_HEIGHT）まで。包む div の最低の高さも見出し＋2行分にして、一覧が下の「反映するリポジトリ」に重ならないようにする（KAIZEN202612-083）。
            左の列はスクロールさせない。入りきらない分は、この一覧の高さで吸収する（KAIZEN202612-065・KAIZEN202612-084） */}
        {bulk && (
          <div style={split ? { display: "flex", flexDirection: "column", flex: "0 1 auto", minHeight: BULK_LIST_MIN_HEIGHT + BULK_TITLE_HEIGHT } : undefined}>
            <p style={sectionTitle}>実装するチケット（上から順に）</p>
            <div data-aiimpl-tickets="" style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 11, background: "#FFFFFF", maxHeight: split ? 100 : 180, overflowY: "auto", ...(split ? { flex: "0 1 auto", minHeight: BULK_LIST_MIN_HEIGHT } : {}) }}>
              {bulk.map((t, i) => (
                <div key={t.wbs} style={{ display: "flex", alignItems: "center", gap: 9, padding: "8px 14px", borderTop: i === 0 ? "none" : "1px solid rgba(26,23,20,0.06)", minWidth: 0 }}>
                  <span style={{ fontSize: 10.5, color: "#B0A9A4", width: 16, flexShrink: 0, textAlign: "right" }}>{i + 1}</span>
                  <span style={{ fontSize: 11.5, fontWeight: 800, color: PURPLE, fontFamily: "var(--font-mono)", flexShrink: 0 }}>{t.wbs}</span>
                  <span title={t.title} style={{ fontSize: 12, color: "#1A1714", minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.title}</span>
                  {t.childCount > 0 && (
                    <span style={{ fontSize: 10, fontWeight: 700, color: "#6B6458", background: "#F3F4F6", padding: "1px 7px", borderRadius: 5, flexShrink: 0 }}>子 {t.childCount} 件を含む</span>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </>;
  const repoSection = <>
        {/*
          反映するリポジトリ（KAIZEN202612-013）。最初はメイン。
          登録が1本だけのときも欄は出し、その1本を選んだ状態で変えられない（RepoSelect が非活性にする）。
          リポジトリが未登録のプロジェクトでは出さない（今までどおり、開いているリポジトリで進める手順書になる）
        */}
        {projectRepos.length > 0 && (
          <div>
            <p style={sectionTitle}>反映するリポジトリ{bulk ? "（選んだチケットは、すべてこのリポジトリに入れます）" : ""}</p>
            {/* 2列のときは、既定ブランチをプルダウンの横に置いて1行にする（KAIZEN202612-065） */}
            <div style={split ? { display: "flex", alignItems: "center", gap: 12 } : undefined}>
            <RepoSelect repos={projectRepos} value={repo ?? ""} onChange={setRepoSel}
              style={{ width: "100%", maxWidth: 420, fontSize: 12, ...(split ? { flex: "1 1 auto", minWidth: 0 } : {}) }} />
            <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: split ? 0 : 4, lineHeight: 1.6, ...(split ? { flexShrink: 0, whiteSpace: "nowrap" } : {}) }}>
              既定ブランチ：{defaultBranch
                ? <code style={{ fontFamily: "var(--font-mono)" }}>{defaultBranch}</code>
                : "未設定（GitHub のリポジトリの既定ブランチを使います）"}
            </p>
            </div>
          </div>
        )}
      </>;
  /** 最後に進めるステータスの欄（1列のときは「ステータスの更新」の下、2列のときは右の列に出す） */
  const finalStatusField = <>
                    <p style={{ fontSize: 11, fontWeight: 700, color: "#4B4640", marginBottom: 5 }}>最後に進めるステータス</p>
                    <div style={{ maxWidth: 280 }}>
                      <CustomSelect
                        value={selection.finalStatus}
                        onChange={v => setSelection(prev => setFinalStatus(prev, v as FinalStatus))}
                        options={FINAL_STATUSES.map(st => {
                          const why = finalStatusLockedReason(st, selection);
                          return { value: st, label: why ? `${st}（${why}）` : st, disabled: !!why };
                        })}
                      />
                    </div>
                    <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 4, lineHeight: 1.6 }}>
                      作業のチェックを付け外しすると、範囲に合わせて切り替わります（マージ → {notProd ? "進行中" : "クローズ"}／PR作成 → レビュー中）。
                      {bulk && bulk.some(t => t.isChild) ? "子チケットは「対応完了」までです。" : ""}
                    </p>
                    <FlowFinalNote s={branchTarget} merge={selection.merge} />
  </>;
  /**
   * 2列のときに右の列の上に出す、選んだ作業の設定（KAIZEN202612-065）。
   * 左のチェックの行の下へ差し込むと、下の行が押し下げられてチェックボックスの位置が動くので、こちらへ分ける
   */
  // 説明の文は「？」の中へ出し、右の列には選ぶものだけを並べる（右の列もスクロールさせないため）
  const statusHelp = (
    <>
      {canChooseFinal && (
        <p>
          作業のチェックを付け外しすると、最後に進めるステータスは範囲に合わせて切り替わります（マージ → {notProd ? "進行中" : "クローズ"}／PR作成 → レビュー中）。
          {bulk && bulk.some(t => t.isChild) ? "子チケットは「対応完了」までです。" : ""}
        </p>
      )}
      <FlowFinalNote s={branchTarget} merge={selection.merge} />
      <p style={{ fontWeight: 800, color: "#1A1714", marginTop: 8 }}>この範囲でのステータスの進み方</p>
      <ul style={{ margin: "2px 0 0", paddingLeft: 17 }}>
        {(bulk ? bulkStatusPlan(selection, bulk) : statusPlan(selection, target)).map(line => <li key={line}>{line}</li>)}
      </ul>
      <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 6, lineHeight: 1.7 }}>
        ステータスは前にしか進みません。「レビュー中」以降にしても、レビュアーの指定・レビュー依頼の通知は行いません。レビューは画面からレビュアーを指定して依頼してください。
      </p>
    </>
  );
  const sqlBox = aiSql.loading || aiSql.error || aiSql.plan;
  const sqlHoldKey = repo ? `${aiSqlHeightKey(repo)}|compact` : null;
  const showStatus = selection.status;
  const showBranch = selection.branch && !!(branchTarget.flow || branchTarget.loading || branchTarget.error);
  const showMerge = selection.merge && !!(sqlBox || branchTarget.promptFlow || (branchTarget.loading && sqlHoldKey && knownFieldHeight(sqlHoldKey)));
  const firstSetting = showStatus ? "status" : showBranch ? "branch" : "merge";
  const settingRow = (key: string, title: string, help: React.ReactNode | null, body: React.ReactNode) => (
    <div key={key} data-aiimpl-setting={key} style={{ padding: "10px 14px", borderTop: key === firstSetting ? "none" : "1px solid rgba(26,23,20,0.06)" }}>
      <p style={{ fontSize: 11.5, fontWeight: 800, color: GREEN, marginBottom: body ? 6 : 0, display: "flex", alignItems: "center", gap: 4 }}>
        {title}{help && <HelpPopover title={title}>{help}</HelpPopover>}
      </p>
      {body}
    </div>
  );
  const settingsSection = (showStatus || showBranch || showMerge) ? (
        <div data-aiimpl-settings="" style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 11, background: "#FFFFFF" }}>
          {showStatus && settingRow("status", "ステータスの更新", statusHelp, canChooseFinal ? (
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: "#4B4640", flexShrink: 0, width: 92, whiteSpace: "nowrap" }}>最後に進める</p>
              <div style={{ flex: 1, minWidth: 0, maxWidth: 280 }}>
                <CustomSelect
                  value={selection.finalStatus}
                  onChange={v => setSelection(prev => setFinalStatus(prev, v as FinalStatus))}
                  options={FINAL_STATUSES.map(st => {
                    const why = finalStatusLockedReason(st, selection);
                    return { value: st, label: why ? `${st}（${why}）` : st, disabled: !!why };
                  })}
                />
              </div>
            </div>
          ) : null)}
          {showBranch && settingRow("branch", "ブランチ作成", null, <FlowTargetField s={branchTarget} compact />)}
          {showMerge && settingRow("merge", "マージ", branchTarget.promptFlow ? <FlowMergeNote s={branchTarget} /> : null, sqlBox
            ? <AiSqlOptionCompact s={aiSql} note={branchTarget.promptFlow ? <FlowMergeNote s={branchTarget} /> : undefined} />
            : branchTarget.loading && sqlHoldKey && knownFieldHeight(sqlHoldKey)
              ? <LoadingField label="SQL の実行先を調べています" height={knownFieldHeight(sqlHoldKey)!} />
              : null)}
        </div>
      ) : null;
  const stepsSection = <>
        {/* どこまでやるか */}
        {/* 2列のときは、左の列の残りの高さいっぱいまでこの枠を伸ばし、伸びた分を6行に同じだけ分けて行間を広げる（下に余白を作らない。KAIZEN202612-084）。
            縮めはしない（flex-shrink: 0）。入りきらないときは「実装するチケット」の一覧が縮む。行の高さは残りの高さだけで決まり、チェックの付け外しでは変わらない */}
        <div style={split ? { flex: "1 0 auto", display: "flex", flexDirection: "column" } : undefined}>
          {compactSteps ? (
            // 一括操作から2列で開いたときは、各行の説明文を「？」の中にまとめて出し、6行を1行ずつにする（左の列をスクロールさせないため。KAIZEN202612-084）
            <p style={{ ...sectionTitle, display: "flex", alignItems: "center", gap: 4 }}>
              どこまでやりますか（選んだものだけを実行します）
              <span className="aiimpl-steps-help" style={{ display: "inline-flex" }}>
              <HelpPopover title="どこまでやりますか">
                <ul style={{ margin: 0, paddingLeft: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 6 }}>
                  {IMPLEMENT_STEPS.map(s => (
                    <li key={s.id} data-step-help={s.id}>
                      <b>{s.label}</b>：{s.id === "branch" && branchTarget.multi ? "入れ先を選び、そこへ入れるためのブランチを作る（既にある開発ブランチに入れることもできる）" : s.description}
                    </li>
                  ))}
                </ul>
              </HelpPopover>
              </span>
            </p>
          ) : (
            <p style={sectionTitle}>どこまでやりますか（選んだものだけを実行します）</p>
          )}
          <div style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 11, overflow: "hidden", background: "#FFFFFF", ...(split ? { flex: "1 0 auto", display: "flex", flexDirection: "column" } : {}) }}>
            {IMPLEMENT_STEPS.map((s, i) => {
              const checked = selection[s.id];
              const locked = !checked ? lockedReason(s.id, selection) : null;
              return (
                <Fragment key={s.id}>
                <label style={{
                  display: "flex", alignItems: split ? "center" : "flex-start", gap: 11, padding: split ? "8px 14px" : "11px 14px",
                  ...(split ? { flex: "1 0 auto" } : {}),
                  borderTop: i === 0 ? "none" : "1px solid rgba(26,23,20,0.06)",
                  cursor: locked ? "not-allowed" : "pointer",
                  background: checked ? "#F0FDF4" : "#FFFFFF",
                  opacity: locked ? 0.55 : 1,
                }}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!!locked}
                    onChange={e => handleToggle(s.id, e.target.checked)}
                    style={{ width: 16, height: 16, marginTop: 1, accentColor: GREEN, flexShrink: 0, cursor: locked ? "not-allowed" : "pointer" }}
                  />
                  {split ? (
                    // 2列のとき：行の中身はチェックの状態で変えない。鍵の理由は見出しと同じ行の右に出し、
                    // 選んだ作業の設定（ステータス・入れ先・マージ・SQL）は右の列に出す（KAIZEN202612-065）
                    <div style={{ minWidth: 0, flex: 1 }}>
                      <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                        <span style={{ flexShrink: 0 }}>{s.label}</span>
                        {s.id === "merge" && (
                          <span style={{ fontSize: 10, fontWeight: 700, color: "#B45309", background: "#FFFBEB", padding: "1px 7px", borderRadius: 5, flexShrink: 0 }}>取り消せません</span>
                        )}
                        <span data-step-lock="" title={locked ?? undefined} style={{
                          marginLeft: "auto", fontSize: 10.5, fontWeight: 400, color: "#6B6458", display: "inline-flex", alignItems: "center", gap: 4,
                          minWidth: 0, overflow: "hidden", whiteSpace: "nowrap", visibility: locked ? "visible" : "hidden",
                        }}>
                          <Lock style={{ width: 10, height: 10, flexShrink: 0 }} />
                          <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{locked ?? "\u00A0"}</span>
                        </span>
                      </p>
                      {/* 一括操作から2列で開いたときは、説明文を出さない（見出しの「？」の中に出す）。1列のとき（幅 760px 以下）は出す（SPLIT_CSS。KAIZEN202612-084） */}
                      <p className={compactSteps ? "aiimpl-step-desc" : undefined} style={{ fontSize: 11, color: "#9E9690", marginTop: 2, lineHeight: 1.65 }}>
                        {s.description}
                      </p>
                    </div>
                  ) : (
                  <div style={{ minWidth: 0, flex: 1 }}>
                    <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 6 }}>
                      {s.label}
                      {s.id === "merge" && (
                        <span style={{ fontSize: 10, fontWeight: 700, color: "#B45309", background: "#FFFBEB", padding: "1px 7px", borderRadius: 5 }}>取り消せません</span>
                      )}
                    </p>
                    <p style={{ fontSize: 11, color: "#9E9690", marginTop: 2, lineHeight: 1.65 }}>
                      {s.id === "branch" && branchTarget.multi ? "入れ先を選び、そこへ入れるためのブランチを作る（既にある開発ブランチに入れることもできる）" : s.description}
                    </p>
                    {s.id === "merge" && checked && <FlowMergeNote s={branchTarget} />}
                    {s.id === "pr" && (
                      <p style={{ fontSize: 11, color: "#9E9690", lineHeight: 1.65 }}>他のPRと衝突するときは、PRの本文にそのことを書きます</p>
                    )}
                    {locked && (
                      <p style={{ fontSize: 10.5, color: "#6B6458", marginTop: 3, display: "flex", alignItems: "center", gap: 4 }}>
                        <Lock style={{ width: 10, height: 10, flexShrink: 0 }} />{locked}
                      </p>
                    )}
                  </div>
                  )}
                </label>
                {/* 入れ先と開発ブランチ（ENHA2-061-3）。リポジトリが未登録・SQL を当てる前は出さない */}
                {!split && s.id === "branch" && checked && (branchTarget.flow || branchTarget.loading || branchTarget.error) && (
                  <div style={{ padding: "0 14px 12px 41px", background: "#F0FDF4" }}>
                    <FlowTargetField s={branchTarget} />
                  </div>
                )}
                {!split && s.id === "merge" && checked && (aiSql.loading || aiSql.error || aiSql.plan) && (
                  <div style={{ padding: "0 14px 12px 41px", background: "#F0FDF4" }}>
                    <AiSqlOption s={aiSql} />
                  </div>
                )}
                {/* 入れ先を読み込んでいる間は、前にこのリポジトリで SQL の欄が出ていたら、その高さで場所を取る（KAIZEN202612-065） */}
                {!split && s.id === "merge" && checked && !(aiSql.loading || aiSql.error || aiSql.plan) && branchTarget.loading && repo && knownFieldHeight(aiSqlHeightKey(repo)) && (
                  <div style={{ padding: "0 14px 12px 41px", background: "#F0FDF4" }}>
                    <LoadingField label="SQL の実行先を調べています" height={knownFieldHeight(aiSqlHeightKey(repo))!} />
                  </div>
                )}
                {/* 最後に進めるステータス。label の中に置くと、選ぶたびにチェックが切り替わりうるので外に出す */}
                {!split && s.id === "status" && checked && canChooseFinal && (
                  <div style={{ padding: "0 14px 12px 41px", background: "#F0FDF4" }}>
                    {finalStatusField}
                  </div>
                )}
                </Fragment>
              );
            })}
          </div>
        </div>
      </>;
  const operationCheckSection = <>
        {/* クローズ後に動作確認する（KAIZEN202612-017）。子チケットだけのときは、クローズにならないので出さない */}
        {parentWbsList.length > 0 && (
          <label data-operation-check-option="" style={{
            display: "flex", alignItems: split ? "center" : "flex-start", gap: 11, padding: split ? "9px 14px" : "11px 14px", cursor: "pointer",
            border: "1px solid rgba(26,23,20,0.10)", borderRadius: 11, background: operationCheck ? "#FFFBEB" : "#FFFFFF",
          }}>
            <input type="checkbox" checked={operationCheck} onChange={e => setOperationCheck(e.target.checked)}
              style={{ width: 16, height: 16, marginTop: 1, accentColor: "#D97706", flexShrink: 0, cursor: "pointer" }} />
            {split ? (
              // 2列のときは、説明を「？」に移して1行にする（KAIZEN202612-065）
              <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 4 }}>
                クローズ後に動作確認する
                <HelpPopover title="クローズ後に動作確認する">
                  <p>
                    付けると、クローズしたあと「動作確認」ボタンを押すまで、チケット詳細とスプリント一覧の行に「動作確認待ち」を出します。
                    付けなければ、クローズしても出しません。手順をコピーしたときに{bulk ? "選んだチケット" : "このチケット"}へ保存されます。
                  </p>
                </HelpPopover>
              </p>
            ) : (
            <div style={{ minWidth: 0, flex: 1 }}>
              <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714" }}>クローズ後に動作確認する</p>
              <p style={{ fontSize: 11, color: "#9E9690", marginTop: 2, lineHeight: 1.65 }}>
                付けると、クローズしたあと「動作確認」ボタンを押すまで、チケット詳細とスプリント一覧の行に「動作確認待ち」を出します。
                付けなければ、クローズしても出しません。手順をコピーしたときに{bulk ? "選んだチケット" : "このチケット"}へ保存されます。
              </p>
            </div>
            )}
          </label>
        )}
      </>;
  const statusPlanSection = <>
        {/* ステータスがどこまで進むか。選んだ範囲で変わるので、コピーの前に見せる */}
        {selection.status && (
          <div style={{ padding: "12px 14px", background: "#F5F3FF", border: `1px solid ${PURPLE}22`, borderRadius: 10 }}>
            <p style={{ fontSize: 11.5, fontWeight: 800, color: "#1A1714", marginBottom: 5 }}>この範囲でのステータスの進み方</p>
            <ul style={{ margin: 0, paddingLeft: 17, fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
              {(bulk ? bulkStatusPlan(selection, bulk) : statusPlan(selection, target)).map(line => <li key={line}>{line}</li>)}
            </ul>
            <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 6, lineHeight: 1.7 }}>
              ステータスは前にしか進みません。「レビュー中」以降にしても、レビュアーの指定・レビュー依頼の通知は行いません。レビューは画面からレビュアーを指定して依頼してください。
            </p>
          </div>
        )}
      </>;
  const keySection = <>
        {/* 使用するキー。2列のときは、読み込み中も読み終わったあとと同じ高さで場所を取る */}
        <div data-aiimpl-key="" style={split ? { minHeight: 86 } : undefined}>
          <p style={sectionTitle}>使用するAPIキー</p>
          {renderKeySection()}
        </div>
      </>;
  const pasteHelp = (
          <p>
            <strong>Claude Code</strong>・<strong>Cursor</strong>・<strong>Gemini CLI</strong> などで、
            {repo ? <>リポジトリ <code style={{ fontFamily: "var(--font-mono)", color: "#1A1714" }}>{repo}</code> </> : "実装するリポジトリ"}を開いた状態で貼り付けてください。
            ブランチ・コミット・PR・マージは、AIが手元の <code style={{ fontFamily: "var(--font-mono)" }}>git</code> と <code style={{ fontFamily: "var(--font-mono)" }}>gh</code> で行います。
            ブラウザ版のAI（Claude.ai・ChatGPT など）では動きません。
          </p>
  );
  const pasteSection = split ? (
        // 2列のときは1行にし、説明は「？」に移す（KAIZEN202612-065）
        <p data-aiimpl-paste="" style={{ fontSize: 11.5, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 6 }}>
          <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
          貼り付け先：リポジトリを開いた Claude Code など
          <HelpPopover title="貼り付け先：対象のリポジトリを開いた、コマンドを実行できるAI">{pasteHelp}</HelpPopover>
        </p>
      ) : <>
        {/* 貼り付け先 */}
        <div style={{ padding: "12px 14px", background: "#F0FDF4", border: `1px solid ${GREEN}22`, borderRadius: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
            <Terminal style={{ width: 14, height: 14, color: GREEN, flexShrink: 0 }} />
            <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714" }}>貼り付け先：対象のリポジトリを開いた、コマンドを実行できるAI</p>
          </div>
          <p style={{ fontSize: 11.5, color: "#4B4640", lineHeight: 1.85 }}>
            <strong>Claude Code</strong>・<strong>Cursor</strong>・<strong>Gemini CLI</strong> などで、
            {repo ? <>リポジトリ <code style={{ fontFamily: "var(--font-mono)", color: "#1A1714" }}>{repo}</code> </> : "実装するリポジトリ"}を開いた状態で貼り付けてください。
            ブランチ・コミット・PR・マージは、AIが手元の <code style={{ fontFamily: "var(--font-mono)" }}>git</code> と <code style={{ fontFamily: "var(--font-mono)" }}>gh</code> で行います。
            ブラウザ版のAI（Claude.ai・ChatGPT など）では動きません。
          </p>
        </div>
      </>;
  const promptText = revealedKey ? prompt.split(revealedKey).join(`${maskedKey(selectedKey?.keyPrefix ?? "")}（コピー時は実際のキーが入ります）`) : prompt;
  const promptSection = split ? (
        // 2列のときは、右の列の残りの高さいっぱいに中身を出す。「大きく表示」で大きな枠でも見られる（KAIZEN202612-065。枠の高さはどのタブでも同じ）
        <PromptFill title="手順の中身" text={promptText} onExpand={() => setPromptOpen(true)} />
      ) : <>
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
      </>;
  const manualSection = <>
        {manualCopyText && (
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, marginBottom: 7 }}>
              <p style={{ fontSize: 11, fontWeight: 700, color: "#D97706" }}>
                下のテキストを選択してコピーしてください
              </p>
              <button type="button" data-manual-copy="" onClick={() => void handleManualCopy()}
                style={{
                  display: "inline-flex", alignItems: "center", gap: 6, padding: "8px 14px", fontSize: 12, fontWeight: 700, flexShrink: 0,
                  color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9, cursor: "pointer",
                }}>
                <Copy style={{ width: 13, height: 13 }} />コピー
              </button>
            </div>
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
      </>;
  const mergeConfirmDialog = mergeConfirm && createPortal(
        <>
          <div {...modalLayerAttrs()} onClick={() => setMergeConfirm(false)} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase + 10, background: "rgba(10,14,12,0.35)" }} />
          <div style={{
            position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%,-50%)",
            width: "min(92vw, 440px)", background: "#FFFFFF", zIndex: zIndexBase + 11, borderRadius: 14,
            boxShadow: "0 24px 80px rgba(0,0,0,0.24)", padding: "20px 22px",
          }}>
            <p style={{ fontSize: 13.5, fontWeight: 800, color: "#1A1714", display: "flex", alignItems: "center", gap: 7 }}>
              <AlertTriangle style={{ width: 15, height: 15, color: "#D97706" }} />マージまでAIに任せますか
            </p>
            <p style={{ fontSize: 12, color: "#4B4640", marginTop: 10, lineHeight: 1.85 }}>
              マージは取り消せません。AIは CI のチェックが通ったことを確かめてからマージしますが、
              <strong>人のレビューを挟まずに {flow?.target ?? defaultBranch ?? "ベースブランチ"} へ入ります。</strong>
            </p>
            <p style={{ fontSize: 11.5, color: "#6B6458", marginTop: 8, lineHeight: 1.8 }}>
              チェックの失敗・コンフリクト・レビュー必須の設定がある場合、AIはマージせずに止まります。
            </p>
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end", marginTop: 18 }}>
              <button type="button" onClick={() => setMergeConfirm(false)}
                style={{ padding: "9px 16px", fontSize: 12.5, fontWeight: 700, color: "#6B6458", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 9, cursor: "pointer" }}>
                キャンセル
              </button>
              <button type="button"
                onClick={() => { setSelection(prev => toggleStep(prev, "merge", true)); setMergeConfirm(false); }}
                style={{ padding: "9px 16px", fontSize: 12.5, fontWeight: 700, color: "#DC2626", background: "#FEF2F2", border: "1px solid rgba(220,38,38,0.25)", borderRadius: 9, cursor: "pointer" }}>
                マージまで任せる
              </button>
            </div>
          </div>
        </>,
        modalRoot,
  );

  /** 手順の中身を大きな枠で見る（2列のとき。「手順の中身を見る」で開く。KAIZEN202612-065） */
  const promptViewer = split && promptOpen && createPortal(
        <>
          <div {...modalLayerAttrs()} onClick={() => setPromptOpen(false)} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase + 20, background: "rgba(10,14,12,0.35)" }} />
          <div role="dialog" aria-label="手順の中身" data-aiimpl-prompt-viewer="" style={{
            position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%,-50%)",
            width: "min(92vw, 880px)", height: "82vh", background: "#FFFFFF", zIndex: zIndexBase + 21, borderRadius: 14,
            boxShadow: "0 24px 80px rgba(0,0,0,0.24)", display: "flex", flexDirection: "column", overflow: "hidden",
          }}>
            <div style={{ padding: "14px 20px", borderBottom: "1px solid rgba(26,23,20,0.07)", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
              <p style={{ fontSize: 13.5, fontWeight: 800, color: "#1A1714" }}>手順の中身</p>
              <button type="button" onClick={() => setPromptOpen(false)} aria-label="閉じる"
                style={{ width: 28, height: 28, borderRadius: 8, border: "1px solid rgba(26,23,20,0.10)", background: "#FFFFFF", cursor: "pointer", color: "#9E9690", fontSize: 15, lineHeight: 1 }}>×</button>
            </div>
            <pre style={{
              flex: "1 1 0", minHeight: 0, margin: 0, padding: "16px 20px", overflow: "auto",
              background: "#F7F6F4", fontSize: 11, lineHeight: 1.7, fontFamily: "var(--font-mono)",
              color: "#4B4640", whiteSpace: "pre-wrap", wordBreak: "break-word",
            }}>{promptText}</pre>
          </div>
        </>,
        modalRoot,
  );

  // モーダル（AiImplementDialog）から開いたとき：左に選ぶもの、右に選んだ作業の設定・APIキー・貼り付け先・手順の中身、フッターに手順をコピー（KAIZEN202612-065）。
  // 説明の文は「？」の中に出し、左右どちらの列もスクロールしない高さに収める。幅の狭い画面では1列に並べる（SPLIT_CSS）
  if (split) {
    return (
      <>
        <style>{SPLIT_CSS}</style>
        <div className="aiimpl-split" data-aiimpl-split="" style={{ display: "flex", flex: "1 1 auto", minHeight: 0 }}>
          <div className="aiimpl-col" data-aiimpl-left="" style={{ flex: "1.45 1 0", minWidth: 0, overflowY: "auto", padding: "14px 22px 14px 24px", display: "flex", flexDirection: "column", gap: 12 }}>
            {intro}{ticketList}{repoSection}{stepsSection}{operationCheckSection}
          </div>
          {/* 右の列は、中身を枠いっぱいに重ねて置き、本文の高さに数えない（本文の高さは左の列で決まる）。左右の余白は外側にも持たせ、列の幅を左の列との割合どおりに保つ。
              右の中身はチェックで増減するので、高さに数えると枠が伸び縮みする（KAIZEN202612-065） */}
          <div className="aiimpl-col aiimpl-right" style={{ flex: "1 1 0", minWidth: 0, position: "relative", padding: "0 24px 0 22px", borderLeft: "1px solid rgba(26,23,20,0.07)" }}>
            <div className="aiimpl-right-inner" data-aiimpl-right="" style={{ position: "absolute", inset: 0, overflowY: "auto", padding: "14px 24px 14px 22px", display: "flex", flexDirection: "column", gap: 14 }}>
              {settingsSection}{keySection}{pasteSection}{promptSection}{manualSection}
            </div>
          </div>
        </div>
        <AiDialogFooter note={reserveError ?? blockedReason} noteError={!!(reserveError || keyProblem)} onClose={split.onClose}>
          {copyButton}
        </AiDialogFooter>
        {mergeConfirmDialog}
        {promptViewer}
      </>
    );
  }

  return (
    <>
      <div style={{ display: "flex", flexDirection: "column", gap: 17 }}>
        {intro}{ticketList}{repoSection}{stepsSection}{operationCheckSection}{statusPlanSection}{keySection}
        <div>
          {copyButton}
          {reserveError && <p style={{ fontSize: 11.5, color: "#DC2626", marginTop: 7, lineHeight: 1.7 }}>{reserveError}</p>}
          {blockedReason && !keyProblem && (
            <p style={{ fontSize: 11, color: "#9E9690", marginTop: 7, lineHeight: 1.7 }}>{blockedReason}</p>
          )}
        </div>
        {pasteSection}{promptSection}{manualSection}
      </div>
      {mergeConfirmDialog}
    </>
  );
}

/**
 * 「AIで実装」を単独のモーダルとして開くときの枠。一覧の一括操作のバーから開く。
 * チケット詳細からは ApiIntegrationDialog のタブとして開く。
 */
export function AiImplementDialog({
  onClose, ...panel
}: AiImplementPanelProps & { onClose: () => void }) {
  const zIndexBase = panel.zIndexBase ?? 310;
  useEffect(() => { escStack.push(onClose); return () => escStack.pop(onClose); }, [onClose]);

  // 枠は「API連携」（ApiIntegrationDialog）と共通。どちらから開いても同じ位置・同じ大きさになる
  return (
    <AiDialogFrame zIndexBase={zIndexBase} onClose={onClose}
      icon={<Sparkles style={{ width: 16, height: 16, color: PURPLE }} />}
      title="AIで実装"
      subtitle={panel.tickets && panel.tickets.length > 0
        ? `選択中のチケット ${panel.tickets.length} 件`
        : `${panel.ticket?.wbs ?? ""} ／ ${panel.ticket?.title ?? ""}`}>
      {/* 本文（左右2列）とフッター（閉じる・手順をコピー）は、本体が出す（KAIZEN202612-065） */}
      <AiImplementPanel {...panel} zIndexBase={zIndexBase} split={{ onClose }} />
    </AiDialogFrame>
  );
}
