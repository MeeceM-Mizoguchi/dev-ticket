import { useEffect, useLayoutEffect, useMemo, useRef, useState, useCallback } from "react";
// 🌟 修正: 取下ボタン用のアイコン (Ban) を追加
import { X, Paperclip, ChevronDown, Trash2, ClipboardList, FileCode2, FileText, ImageIcon, Pencil, Check, ChevronDown as CaretDown, Copy, CheckCheck, ArrowRightLeft, GitBranch, Plus, Activity, CornerDownRight, Link, Link2, MoreHorizontal, ChevronLeft, PauseCircle, PlayCircle, Ban, ClipboardCheck, RotateCcw, ArrowLeftRight } from "lucide-react";
import type { SprintTicket, TicketCategory, TicketComment, TicketSourceFile, TicketAttachment, Priority, TicketStatus, CommentType, Skill } from "@/app/types";
// ENHA2-034 担当者レコメンド（自動アサイン）
import { AssigneeRecommendModal, type RequiredSkill } from "@/app/components/tickets/TicketSkillFields";
import { fetchSkills } from "@/app/lib/skillsApi";
import { Sparkles, KeyRound } from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { copyText } from "@/lib/clipboard";
import { buildCommentAnchor, buildCommentLink, parseCommentAnchor } from "@/app/lib/commentLink";
import { TICKET_STATUSES, getTicketStatusMeta, getStatusMeta, ticketStatusLabel, labelCls, inputCls, validateParentStatusChange, htmlToMarkdown, computeSprintStatus, getSprintStatusMeta, calcTicketActualHours, calcWorkingHours, formatPersonDays, isBlankRichText } from "@/app/lib/helpers";
import { calcHoldHours, HOLD_START_MARKER, HOLD_END_MARKER } from "@/app/lib/holdHours";
import { fetchAssignmentSegments, previewCurrentShare, applyHandoverDetails, saveAssigneeHours } from "@/app/lib/handover";
import { HandoverDialog, type HandoverResult } from "@/app/components/tickets/HandoverDialog";
import type { AssigneeHoursState } from "@/app/components/tickets/AssigneeHoursFields";
import { syncSprintStatusInDb } from "@/app/lib/syncSprintStatus";
import { syncProjectStatusBySprintId } from "@/app/lib/syncProjectStatus";
import { CustomSelect, type SelectOption } from "@/app/components/shared/CustomSelect";
import { acceptOkLabel, acceptStatusLabel, loadAcceptEnvChoices } from "@/app/lib/acceptEnv";
import { useAuth } from "@/app/contexts/AuthContext";
import { useAlert } from "@/app/contexts/AlertContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { PlanTooltip } from "@/app/components/shared/PlanTooltip";
import { usePreviewPanel } from "@/app/contexts/PreviewPanelContext";
import { navigateInActiveTab } from "@/app/contexts/TabContext";
import { subscribeTicket, emitTicketUpdate } from "@/app/lib/ticketSync";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { useTabRefresh } from "@/app/hooks/useTabRefresh";
import { emitLinkItemsChanged } from "@/app/lib/linkSuggestSync";
import { Avatar } from "@/app/components/shared/Avatar";
import { RichEditor, clipboardHasTable } from "@/app/components/shared/RichEditor";
import { ImageLightbox, useImageLightbox } from "@/app/components/shared/ImageLightbox";
import { mapComment, mapSourceFile, mapSprintTicket, mapTicketCategory, mapSprint } from "@/app/lib/mappers";
import { isAckTarget, isUnackedComment, isUnackedForMe, setCommentAck, emitCommentAckChanged, LEGACY_RESOLVED_BY, useUnackedCommentCounts } from "@/app/lib/commentAck";
import { UnackedCommentChip } from "@/app/components/tickets/UnackedCommentChip";
import { FileAttachments } from "@/app/components/shared/FileAttachments";
import {
  fetchTicketAttachments, uploadTicketAttachment, deleteTicketAttachment,
  downloadTicketAttachment, purgeTicketAttachments,
} from "@/app/lib/ticketAttachments";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnSpinner, InlineLoading, UploadingNote } from "@/app/components/shared/PageLoader";
import { NewTicketDialog } from "@/app/components/tickets/NewTicketDialog";
import { NewSprintDialog } from "@/app/components/sprints/NewSprintDialog";
import { fetchSprintOrder, applySprintOrder } from "@/app/lib/sprintOrder";
import { MdBulkCreateDialog } from "@/app/components/tickets/MdBulkCreateDialog";
import { ApiIntegrationDialog } from "@/app/components/tickets/ApiIntegrationDialog";
import { ContinueImplementDialog } from "@/app/components/tickets/ContinueImplementDialog";
import { MoveToBacklogDialog } from "@/app/components/tickets/MoveToBacklogDialog";
import { ReparentTicketDialog } from "@/app/components/tickets/ReparentTicketDialog";
import { useTruncatedTip } from "@/app/components/shared/TruncatedText";
import { TicketDetailLoadingOverlay } from "@/app/components/tickets/TicketDetailLoadingOverlay";
import { ProjectMonitor } from "@/app/components/projects/ProjectMonitor";
import { CompletionOverlay } from "@/app/components/tickets/CompletionOverlay";
import { TicketPrSection, type TicketPrState } from "@/app/components/github/TicketPrSection";
import { TicketBranchSection } from "@/app/components/branches/TicketBranchSection";
import { TicketManualSqlSection } from "@/app/components/tickets/TicketManualSqlSection";
import { PrLinkLeaveDialog } from "@/app/components/github/PrLinkLeaveDialog";
import { recordMilestoneFromTicketStatus, fetchMilestones } from "@/app/hooks/useProject";
import { acceptOkTicket, closeAsReleased, isWaivedReleaseDue, waivedReleaseHistoryHtml, type WaivedReleaseTarget } from "@/app/lib/releaseAutoClose";
import { fireSlackNotify, slackTicketLink } from "@/app/utils/slackNotify";
import { escStack } from "@/app/lib/escStack";
import { submitOnEnter } from "@/app/lib/submitKey";
import { OperationCheckChip, needsOperationCheck } from "@/app/components/tickets/OperationCheckChip";
import { AiImplementingChip, isAiImplementing } from "@/app/components/tickets/AiImplementingChip";
import { MODAL_LAYER_POSITION, modalLayerAttrs, TAB_MODAL_TOP } from "@/app/components/shared/ModalLayer";

function truncateQuoteHtml(html: string, maxLength = 100): string {
  if (!html) return "";
  const plainText = html.replace(/<[^>]*>/g, "").trim();
  if (plainText.length <= maxLength) return html;
  const truncated = plainText.slice(0, maxLength);
  return `<p>${truncated}...</p>`;
}

const STATUS_PROGRESS: Record<TicketStatus | "pending", number> = {
  todo: 0, "in-progress": 10, "in-review": 30,
  "review-done": 50, "stg-test": 70, uat: 90, done: 100, closed: 100, pending: 0,
  "waiting-release": 100, released: 100,
  // KAIZEN202612-091
  implemented: 20, paused: 10,
  // KAIZEN202612-093
  verifying: 90,
};

// 初回ロードのオーバーレイ制御値。
// チケットを開いた直後は本体・コメント・子チケット・パンくずが別々のクエリで返るため、
// 揃うまでオーバーレイで覆って段階的なレイアウトシフトを見せない（BUG-04 の恒久対策）。
const INITIAL_LOAD_GRACE_MS = 120;    // これ以内に終わればオーバーレイを出さない（一瞬の点滅を防ぐ）
const INITIAL_LOAD_MIN_MS = 250;      // 一度出したら最低これだけ見せる（チカチカ防止）
const INITIAL_LOAD_TIMEOUT_MS = 8000; // クエリが失敗・ハングしてもパネルが永久に隠れないためのフェイルセーフ

// 保留／取下の解除コメントに載せる「戻した先のステータス名」を解決する。
// TICKET_STATUSES には closed / done の単独エントリが無く、find が undefined になるため
// （子チケットの「対応完了」= closed がここに該当する）、見つからない時だけ getStatusMeta で補う。
function statusLabelOf(status: string): string {
  return TICKET_STATUSES.find(s => s.value === status)?.label
    ?? getStatusMeta(status as TicketStatus).label;
}

const ACTION_BUTTONS: Partial<Record<TicketStatus, { label: string; next: TicketStatus; color: string; bg: string }>> = {
  todo: { label: "着手開始", next: "in-progress", color: "#D97706", bg: "#FFF7ED" },
  // STG完了は選択肢から外したので、レビュー完了の次は UAT完了（KAIZEN202612-091）。
  // すでに STG完了 のチケットは、今までどおり UAT完了 へ進められる
  "review-done": { label: "UAT完了", next: "uat", color: "#4F46E5", bg: "#EEF2FF" },
  "stg-test": { label: "UAT完了", next: "uat", color: "#4F46E5", bg: "#EEF2FF" },
  // 実装中断（コメントあり）は、コメントに答えたら作業を再開する
  paused: { label: "再開", next: "in-progress", color: "#D97706", bg: "#FFF7ED" },
  // uat は「リリースノートに追加」UIで個別処理するため削除
};

const priorityMeta: Record<Priority, { label: string; color: string; bg: string }> = {
  high: { label: "高", color: "#DC2626", bg: "#FEF2F2" },
  medium: { label: "中", color: "#D97706", bg: "#FFFBEB" },
  low: { label: "低", color: "#0284C7", bg: "#F0F9FF" },
};

const PRIORITY_OPTIONS: SelectOption[] = [
  { value: "high", label: "高", color: "#DC2626", bg: "#FEF2F2" },
  { value: "medium", label: "中", color: "#D97706", bg: "#FFFBEB" },
  { value: "low", label: "低", color: "#0284C7", bg: "#F0F9FF" },
];

let isParentNavigationActive = false;

// ↑↓キーでのチケット切り替え用。背後の一覧に並んでいる行（data-wbs）を
// 画面上の並び順（DOM順）で拾い、今のチケットの1つ上／下を返す。
// 絞り込み・並び替え・折りたたみ後の「見えている順番」にそのまま従うため、各画面で順序を持たなくてよい。
function findAdjacentTicketRow(currentWbs: string, dir: -1 | 1): { wbs: string; el: HTMLElement } | null {
  const seen = new Set<string>();
  const rows: HTMLElement[] = [];
  document.querySelectorAll<HTMLElement>("[data-wbs]").forEach(el => {
    const wbs = el.dataset.wbs;
    // 非表示（display:none の折りたたみ等）と、同じWBSの重複は除く
    if (!wbs || seen.has(wbs) || el.getClientRects().length === 0) return;
    seen.add(wbs);
    rows.push(el);
  });
  const idx = rows.findIndex(el => el.dataset.wbs === currentWbs);
  if (idx < 0) return null;
  const next = rows[idx + dir];
  return next ? { wbs: next.dataset.wbs!, el: next } : null;
}

/** 入力中の欄・選択メニュー上での↑↓はその部品の操作なので、チケット切り替えに使わない */
function isArrowKeyOwnedByTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  return !!target.closest('input, textarea, select, [contenteditable="true"], [role="textbox"], [role="combobox"], [role="listbox"], [role="menu"], [role="slider"]');
}

function formatTs(ts: string) {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

// チケット詳細で出すステータスの表示（KAIZEN202612-029）。
// closed（子チケットの「対応完了」）は TICKET_STATUSES に行が無いため、
// 親の「子チケット」欄と同じく getTicketStatusMeta で「クローズ」(released) に読み替える。
// それ以外で行の無い値（done など）は、今までどおり何も出さない（未着手に読み替えない）。
function detailStatusMeta(status: string) {
  return status === "closed"
    ? getTicketStatusMeta("closed")
    : TICKET_STATUSES.find(x => x.value === status);
}

function StatusBadge({ status }: { status: string }) {
  const s = detailStatusMeta(status);
  if (!s) return null;
  return <span style={{ fontSize: 9, fontWeight: 700, padding: "2px 7px", borderRadius: 20, background: s.bg, color: s.color, flexShrink: 0 }}>{s.label}</span>;
}

function rawSegmentHour(a?: string | null, b?: string | null): number {
  if (!a || !b) return 0;
  return Math.max(0, Math.round(((new Date(b).getTime() - new Date(a).getTime()) / 3600000) * 100) / 100);
}

function computeRawSegments(t: {
  startedAt?: string | null;
  reviewRequestedAt?: string | null;
  reviewApprovedAt?: string | null;
  stgCompletedAt?: string | null;
  uatCompletedAt?: string | null;
  releasedAt?: string | null;
}): number[] {
  return [
    rawSegmentHour(t.startedAt, t.reviewRequestedAt),
    rawSegmentHour(t.reviewRequestedAt, t.reviewApprovedAt),
    rawSegmentHour(t.reviewApprovedAt, t.stgCompletedAt),
    rawSegmentHour(t.stgCompletedAt, t.uatCompletedAt),
    rawSegmentHour(t.uatCompletedAt, t.releasedAt),
  ];
}

// 返信元コメントへスクロールし、そのテキストボックスの枠線をふわっとパルス表示する
function pointToComment(targetEl: HTMLElement) {
  targetEl.scrollIntoView({ behavior: "smooth", block: "center" });
  // 名前・日時を含む外枠ではなく、内側のテキストボックスだけを対象にする
  const box = (targetEl.querySelector("[data-comment-box]") as HTMLElement) ?? targetEl;
  // クラスを付け直してアニメーションを再生（連続クリックにも対応）
  box.classList.remove("comment-ring-pulse");
  void box.offsetWidth;
  box.classList.add("comment-ring-pulse");
  window.setTimeout(() => box.classList.remove("comment-ring-pulse"), 2100);
}

// コメント右端の三点リーダーメニュー（BRU10-049）。項目は「内容をコピー」「リンクをコピー」。
// 開閉状態はこのコンポーネントが持つ。他の ⋯ を押した時点で前のメニューには
// 「外側 mousedown」が届くので、同時に複数開くことはない。
function CommentLinkMenu({ projectSlug, wbs, commentId, content, onError, onContinue }: {
  projectSlug: string; wbs: string; commentId: string; content: string; onError: (message: string) => void;
  /** 「この返信で実装を続ける」を押したとき（KAIZEN202612-097）。渡さなければ出さない */
  onContinue?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    // Esc は escStack を使う。escStack は capture かつ先に登録済みなので、
    // 自前の keydown を足すとパネル本体のEscハンドラが先に走って閉じてしまう。
    const closeOnEsc = () => setOpen(false);
    document.addEventListener("mousedown", onDown);
    escStack.push(closeOnEsc);
    return () => {
      document.removeEventListener("mousedown", onDown);
      escStack.pop(closeOnEsc);
    };
  }, [open]);

  // コメント本文（HTML）をMarkdownテキストにしてコピーする
  const handleCopyContent = async () => {
    const text = htmlToMarkdown(content ?? "").trim();
    if (!text) {
      setOpen(false);
      onError("コピーできる本文がありません");
      return;
    }
    if (await copyText(text)) {
      setOpen(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setOpen(false);
      onError("クリップボードへのコピーに失敗しました");
    }
  };

  const handleCopy = async () => {
    const url = buildCommentLink(projectSlug, wbs, commentId);
    if (!url) {
      setOpen(false);
      onError("共有URLの設定(VITE_PUBLIC_APP_ORIGIN)がないためリンクを作れません");
      return;
    }
    if (await copyText(url)) {
      setOpen(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } else {
      setOpen(false);
      onError("クリップボードへのコピーに失敗しました");
    }
  };

  return (
    <div ref={wrapRef} style={{ position: "relative", display: "flex" }}>
      {copied && (
        <div style={{
          position: "absolute", bottom: "calc(100% + 6px)", left: "50%", transform: "translateX(-50%)", background: "#1E293B", color: "#fff", fontSize: 12, padding: "4px 8px", borderRadius: 6, whiteSpace: "nowrap", pointerEvents: "none", zIndex: 9999,
        }}>
          コピーしました！
          <div style={{ position: "absolute", top: "100%", left: "50%", transform: "translateX(-50%)", border: "5px solid transparent", borderTopColor: "#1E293B" }} />
        </div>
      )}
      <button onClick={() => setOpen(o => !o)}
        style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: open ? "#0284C7" : "#D5D0CB" }}
        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = open ? "#0284C7" : "#D5D0CB"; }}
        title="その他">
        <MoreHorizontal style={{ width: 11, height: 11 }} />
      </button>
      {open && (
        <div style={{
          position: "absolute", top: "calc(100% + 4px)", right: 0, minWidth: 150, padding: 4,
          background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 8,
          boxShadow: "0 8px 24px rgba(0,0,0,0.12)", zIndex: 60,
        }}>
          <button onClick={handleCopyContent}
            style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "7px 9px", background: "transparent", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}
            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
            <Copy style={{ width: 12, height: 12, color: "#059669" }} />
            内容をコピー
          </button>
          <button onClick={handleCopy}
            style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "7px 9px", background: "transparent", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F0F9FF"; }}
            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
            <Link2 style={{ width: 12, height: 12, color: "#0284C7" }} />
            リンクをコピー
          </button>
          {onContinue && (
            <button onClick={() => { setOpen(false); onContinue(); }}
              style={{ display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "7px 9px", background: "transparent", border: "none", borderRadius: 6, cursor: "pointer", fontSize: 11, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F5F3FF"; }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
              <Sparkles style={{ width: 12, height: 12, color: "#7C3AED" }} />
              この返信で実装を続ける
            </button>
          )}
        </div>
      )}
    </div>
  );
}

// 進捗率(progress)から元のステータスを逆引きするヘルパー
function getStatusFromProgress(progress: number): TicketStatus {
  if (progress >= 100) return "done";
  if (progress >= 90) return "uat";
  if (progress >= 70) return "stg-test";
  if (progress >= 50) return "review-done";
  if (progress >= 30) return "in-review";
  if (progress > 0) return "in-progress";
  return "todo";
}

// 子チケットの実績工数バッジ（BRU5-028）。0Hのときは自前ツールチップで理由を表示する。
// native title は表示が不安定なため、hoverで確実に出す自前実装にする。
function ChildHoursBadge({ hours }: { hours: number }) {
  const [hover, setHover] = useState(false);
  const measured = hours > 0;
  return (
    <span
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{ position: "relative", fontSize: 10, fontWeight: 700, color: measured ? "#6B6458" : "#B0A9A4", fontFamily: "var(--font-mono)", flexShrink: 0, cursor: "default" }}
    >
      {hours}H
      {hover && !measured && (
        <span style={{ position: "absolute", top: "calc(100% + 6px)", right: 0, whiteSpace: "nowrap", background: "#1A1714", color: "#fff", fontSize: 10, fontWeight: 600, padding: "5px 9px", borderRadius: 6, boxShadow: "0 4px 14px rgba(0,0,0,0.22)", zIndex: 60, pointerEvents: "none" }}>
          着手開始から1分未満の場合は計測されません
        </span>
      )}
    </span>
  );
}

export function TicketDetailPanel({
  ticket, projectId, sprintId, sprintSlug, projectSlug, onClose, onUpdated, onDeleted, onMoved, onSelectTicket, onNavigateTicket, projectPermissions, anchor, showParentBackground, forceNoAnim,
}: {
  ticket: SprintTicket | null; projectId?: string; sprintId?: string; sprintSlug?: string; projectSlug?: string; onClose: () => void; onUpdated?: () => void | Promise<void>; onDeleted?: () => void;
  /**
   * 🌟 BRU10-077: 別スプリントへ移動したときに呼ばれる。移動後（採番し直し後）のWBSと
   * 移動先スプリントIDを渡すので、呼び出し側で移動先までスクロールして強調表示する。
   * onUpdated の完了後・onClose の直前に呼ぶ。
   */
  onMoved?: (movedWbs: string, targetSprintId: string) => void;
  /**
   * ↑↓キーで背後の一覧の上／下のチケットへ切り替えるときに、切り替え先のWBSを渡して呼ばれる。
   * 渡した画面だけ↑↓での切り替えが有効になる（一覧の行に data-wbs が付いていること）。
   */
  onNavigateTicket?: (wbs: string) => void;
  onSelectTicket?: (t: SprintTicket) => void; projectPermissions?: import("@/app/types").UserPermissions; anchor?: string; showParentBackground?: boolean; forceNoAnim?: boolean
}) {

  const { userName, userId, userRole, userPermissions, userOrgId } = useAuth();
  const { showAlert } = useAlert();
  const { plan } = usePlan();
  const isAdminOrPM = userRole === "admin" || userRole === "project-manager";
  // APIキーを扱えるのは管理者だけ（スプリント画面の「API連携」と同じ判定）
  const canManageApiKeys = userRole === "admin" || userRole === "owner";
  const effectivePermissions = (userRole === "owner") ? userPermissions : (projectPermissions ?? userPermissions);
  const canEdit = userRole === "owner" || userRole === "admin" || userRole === "project-manager" || !!effectivePermissions?.canEditDelete || !!effectivePermissions?.canEdit;
  // API連携で子チケットを登録できるか（スプリント画面の「API連携」と同じ条件。buildCreateTicketDisabled）
  const canRegisterChildrenByApi = canEdit && canManageApiKeys && !!ticket && !ticket.parentId && plan.featureBulkCreate;
  // コメントの「この返信で実装を続ける」は、「AIで実装」（API連携のボタン）と同じ条件で出す（KAIZEN202612-097）
  const canContinueImplement = canEdit && !!projectId && isSupabaseEnabled;
  const hasReviewPermission = effectivePermissions.canReview;
  const hasSkipReviewPermission = effectivePermissions.canSkipReview;

  const [breadcrumbProjName, setBreadcrumbProjName] = useState("");
  const [breadcrumbSprintName, setBreadcrumbSprintName] = useState("");
  const [breadcrumbSprintIdentifier, setBreadcrumbSprintIdentifier] = useState<string | null>(null);
  const [breadcrumbParentTicket, setBreadcrumbParentTicket] = useState<SprintTicket | null>(null);
  const [isClosing, setIsClosing] = useState(false);
  // Tracks whether the next ticket change is a parent back-nav (so we suppress slideIn).
  const isParentNavRef = useRef(false);
  // Animation name for the main panel div — alternates between pair names to re-trigger browser animation.
  const [panelAnim, setPanelAnim] = useState("slideInPanel 0.28s cubic-bezier(0.16,1,0.3,1)");

  const [title, setTitle] = useState(ticket?.title ?? "");
  // タイトル欄は <input> なので TruncatedText で包めない。見切れ時の全文ツールチップはフックで付ける
  // （編集中はカーソル位置の邪魔になるので出さない）
  const [titleFocused, setTitleFocused] = useState(false);
  const titleTip = useTruncatedTip<HTMLInputElement>(title, { disabled: titleFocused });
  const [showMonitor, setShowMonitor] = useState(false);
  const [showDeleteConfirm, setShowDeleteConfirm] = useState(false);
  // 🌟 追加: 取下の確認モーダル表示用ステート
  const [showWithdrawConfirm, setShowWithdrawConfirm] = useState(false);
  // 🌟 追加(BRU4-059): 親未開始の子チケットを着手する際の「親も開始しますか？」確認モーダル
  const [showParentStartConfirm, setShowParentStartConfirm] = useState(false);
  const [showMoveModal, setShowMoveModal] = useState(false);
  // BRU25-005 子チケットの「親を変更」ダイアログ
  const [showReparent, setShowReparent] = useState(false);
  // BRU24-001-3 バックログへ戻す。対象は開いた時点のチケットで固定する
  const [moveToBacklogIds, setMoveToBacklogIds] = useState<string[] | null>(null);
  const movedToBacklogRef = useRef(false);
  // 🌟 修正: isUpdating だと名前が被る可能性があるため、専用の名前に変更
  const [isWithdrawLoading, setIsWithdrawLoading] = useState(false);
  const [moveTargetSprintId, setMoveTargetSprintId] = useState<string | null>(null);
  const [availableSprints, setAvailableSprints] = useState<{ id: string; name: string; status: string; startDate: string; endDate: string; identifier: string | null }[]>([]);
  // 移動ダイアログから開く新規スプリント作成（BRU20-003）。件数はプラン上限の判定用で、今いるスプリントも含めた全件
  const [showNewSprintFromMove, setShowNewSprintFromMove] = useState(false);
  const [projectSprintCount, setProjectSprintCount] = useState(0);
  const [isMoveLoading, setIsMoveLoading] = useState(false);

  const [status, setStatus] = useState<TicketStatus>(ticket?.status ?? "todo");
  // KAIZEN202612-094 受入待ちの環境の名前（「受入待ち(dev)」の dev）と、このプロジェクトで選べる環境
  const [acceptEnv, setAcceptEnv] = useState<string | null>(ticket?.acceptEnv ?? null);
  useEffect(() => { setAcceptEnv(ticket?.acceptEnv ?? null); }, [ticket?.id, ticket?.acceptEnv]);
  const [acceptEnvChoices, setAcceptEnvChoices] = useState<string[]>([]);
  // KAIZEN202612-095 クローズの条件（何をしたらクローズか）と、受入待ちの OK ボタン
  const [closeCondition, setCloseCondition] = useState(ticket?.closeCondition ?? "");
  const savedCloseConditionRef = useRef(ticket?.closeCondition ?? "");
  const closeConditionDraftRef = useRef(ticket?.closeCondition ?? "");
  useEffect(() => {
    setCloseCondition(ticket?.closeCondition ?? "");
    savedCloseConditionRef.current = ticket?.closeCondition ?? "";
    closeConditionDraftRef.current = ticket?.closeCondition ?? "";
  }, [ticket?.id, ticket?.closeCondition]);
  const acceptOkBusyRef = useRef(false); // BUG-05
  const [acceptOkBusy, setAcceptOkBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    void loadAcceptEnvChoices(projectId).then(c => { if (alive) setAcceptEnvChoices(c); });
    return () => { alive = false; };
  }, [projectId]);
  const acceptBusyRef = useRef(false);
  const [priority, setPriority] = useState<Priority>(ticket?.priority ?? "medium");
  const [assignee, setAssignee] = useState<string>(ticket?.assignee ?? "");
  const [assigneeOpen, setAssigneeOpen] = useState(false);
  // 引継ぎダイアログの待ち状態。null = 出していない
  const [pendingHandover, setPendingHandover] = useState<{ prev: string; next: string; totalHours: number; suggested: number } | null>(null);
  // ENHA2-034 担当者レコメンド（自動アサイン）
  const [skills, setSkills] = useState<Skill[]>([]);
  const [showRecommend, setShowRecommend] = useState(false);
  const [startDate, setStartDate] = useState(ticket?.startDate ?? "");
  const [dueDate, setDueDate] = useState(ticket?.dueDate ?? "");
  const [estimatedH, setEstimatedH] = useState(ticket?.estimatedHours ?? 0);
  const [progress, setProgress] = useState(ticket?.progress ?? 0);
  const [description, setDescription] = useState(ticket?.description ?? "");
  const [reviewerName, setReviewerName] = useState(ticket?.reviewerName ?? "");
  const [reviewRound, setReviewRound] = useState(ticket?.reviewRound ?? 0);
  const [reviewerOpen, setReviewerOpen] = useState(false);
  const [createdBy, setCreatedBy] = useState(ticket?.createdBy ?? "");
  const [createdAt, setCreatedAt] = useState(ticket?.createdAt ?? "");

  const [categoryId, setCategoryId] = useState<string | null>(ticket?.categoryId ?? null);
  const [categories, setCategories] = useState<TicketCategory[]>([]);

  // 初回ロード用オーバーレイの表示フラグ。詳細は INITIAL_LOAD_* 定数のコメント参照。
  // 定期ポーリング／ticketSync の再取得では絶対に true にしない（BUG-02 / BUG-03 の再発防止）。
  const [showLoadOverlay, setShowLoadOverlay] = useState(false);

  // related data
  const [comments, setComments] = useState<TicketComment[]>([]);
  const [sourceFiles, setSourceFiles] = useState<TicketSourceFile[]>([]);
  const [memberNames, setMemberNames] = useState<string[]>([]);
  const [reviewerEligibleNames, setReviewerEligibleNames] = useState<string[]>([]);
  const [adminMemberNames, setAdminMemberNames] = useState<string[]>([]);

  // メンション候補(チケット/バックログ/Wiki/議事録/メンバー)。
  // 別タブでの作成・改題に追随して再取得される。(BRU5-032)
  const {
    tickets: projectTickets,
    backlogItems: projectBacklogItems,
    wikiItems: projectWikiItems,
    minuteItems: projectMinuteItems,
    fileItems: projectFileItems,
    members: projectMemberNames,
    prefixLabels: fetchedPrefixLabels,
  } = useLinkSuggestions(projectId);

  // review request form
  const [reviewContent, setReviewContent] = useState("");
  const [reviewFiles, setReviewFiles] = useState<{ name: string; file: File }[]>([]);
  const [reviewImages, setReviewImages] = useState<string[]>([]);
  // reviewer's input for revision/approval comment
  const [revisionInput, setRevisionInput] = useState("");
  // 再レビュー依頼フォームの表示フラグ
  const [showReReviewForm, setShowReReviewForm] = useState(false);
  const [revisionImages, setRevisionImages] = useState<string[]>([]);

  // comment form
  const [commentText, setCommentText] = useState("");
  const [commentImages, setCommentImages] = useState<string[]>([]);

  // 投稿／返信の二重送信ガード（BRU12-022）
  // state はボタンの見た目（非活性・ぐるぐる）用。判定そのものは ref で行う：
  // state は再レンダー後の値しか読めないため、連打で同じレンダーのハンドラが2回走ると
  // どちらも「送信中ではない」と判断してしまう。ref は同期的に立つのでその隙間が無い。
  const [isPostingComment, setIsPostingComment] = useState(false);
  const postingCommentRef = useRef(false);
  const [isPostingReply, setIsPostingReply] = useState(false);
  const postingReplyRef = useRef(false);

  // ticket-level images
  const [ticketImages, setTicketImages] = useState<string[]>(ticket?.images ?? []);
  const ticketImagesRef = useRef<string[]>(ticket?.images ?? []);

  // ticket-level files（画像以外の添付。ticket_attachments テーブル）
  const [attachments, setAttachments] = useState<TicketAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  // BUG-05: await を挟む追加処理は ref でガードしないと連打で二重登録される
  const uploadingAttachmentRef = useRef(false);
  // 追加／削除の最中は10秒ポーリングの取得結果で一覧を上書きしない（消したものが復活して見える）
  const attachmentsBusyRef = useRef(false);

  // image preview
  const { lightbox, openLightbox, closeLightbox, setLightboxIndex } = useImageLightbox();

  // drag over states
  const [imageDragOver, setImageDragOver] = useState(false);
  const [fileDragOver, setFileDragOver] = useState(false);

  const [copiedImageUrl, setCopiedImageUrl] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState(false);
  const [copiedContent, setCopiedContent] = useState(false);

  // comment editing
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editContent, setEditContent] = useState("");
  const [editImages, setEditImages] = useState<string[]>([]);

  // reply form
  const [replyingToId, setReplyingToId] = useState<string | null>(null);
  const [replyText, setReplyText] = useState("");
  const [replyImages, setReplyImages] = useState<string[]>([]);

  // 返信アイコン押下時：返信が多く積み重なっていても、その場に開くインライン入力欄まで
  // 自動スクロールし、手動で下までスクロールせずすぐ入力できるようにする（BRU4-041）
  useEffect(() => {
    if (!replyingToId) return;
    const raf = requestAnimationFrame(() => {
      const el = document.getElementById(`reply-form-${replyingToId}`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
    return () => cancelAnimationFrame(raf);
  }, [replyingToId]);

  // 子チケット
  const [childTickets, setChildTickets] = useState<SprintTicket[]>([]);
  // 子チケットの取得が済んだかどうか（BRU11-046）。
  // 工数入力画面の初期値に子の実績合計を入れるため、取得前に入力欄を出さないようにする。
  const [childTicketsLoaded, setChildTicketsLoaded] = useState(false);
  // KAIZEN2611-020 子チケットごとの、自分宛ての未確認のコメントの件数（スプリント一覧の子の行と同じ数え方）。
  // 行は先に出し、件数は取れてから足す（子の表示を件数の取得で待たせない・スピナーで隠さない）。
  // 子でコメントを確認済みにすると、commentAck の知らせで取り直される
  const childUnackedCounts = useUnackedCommentCounts(childTickets.map(c => c.id), childTickets, userName);
  const childUnackedTotal = childTickets.reduce((n, c) => n + (childUnackedCounts.get(c.id) ?? 0), 0);
  const [showCreateChild, setShowCreateChild] = useState(false);
  // MDファイルから子チケットをまとめて作る（1件ずつの showCreateChild と同じ場所から開く）
  const [showMdChildImport, setShowMdChildImport] = useState(false);
  // API連携（スプリント画面の「API連携」と同じモーダル）。「AIで実装」タブを初めに開く。
  // AIにこのチケットを読み取らせて実装させる手順と、子チケットを登録させる手順（親チケット番号入り）をコピーする
  const [showApiIntegration, setShowApiIntegration] = useState(false);
  // コメントの「この返信で実装を続ける」で開く確認（KAIZEN202612-097）。続けるもとにしたコメント
  const [continueFrom, setContinueFrom] = useState<{ id: string; authorName: string; content: string } | null>(null);

  // 🌟 追加(BRU11-046): 子チケットの実績工数の合計。
  // 一覧の各行に出しているバッジ（ChildHoursBadge）と同じ計算をそのまま足し上げる。
  // 取下・保留の子も行に出ている以上は合計に含める（表示と合計を一致させる）。
  const childActualHoursTotal = useMemo(
    () => Math.round(childTickets.reduce((sum, c) => sum + calcTicketActualHours(c), 0) * 10) / 10,
    [childTickets],
  );

  // 🌟 追加(BRU11-046): 親チケット完了時の工数入力欄は、子チケットの実績合計を
  // 「開始 → レビュー依頼」の初期値として入れる（実作業は子で積み上がっているため）。
  // 子が無い／実績が0のときは従来どおりマイルストーンの実測値をそのまま使う。
  const withChildHours = useCallback((segments: number[]) => {
    if (childActualHoursTotal <= 0) return segments;
    const next = [...segments];
    next[0] = childActualHoursTotal;
    return next;
  }, [childActualHoursTotal]);

  // リリースノート用
  const [releaseDate, setReleaseDate] = useState(ticket?.releaseDate ?? "");
  const [isReleaseDateUndecided, setIsReleaseDateUndecided] = useState(ticket?.isReleaseDateUndecided ?? false);
  const [showChangeDatePicker, setShowChangeDatePicker] = useState(false);
  const [pendingReleaseDate, setPendingReleaseDate] = useState<string | null>(null);
  const [showUndecidedConfirm, setShowUndecidedConfirm] = useState(false);
  // リリース不要（作業のみ）のチェック（KAIZEN2611-006）。付けるときは確認を挟む
  const [releaseNotRequired, setReleaseNotRequired] = useState(ticket?.releaseNotRequired ?? false);
  const [showReleaseNotRequiredConfirm, setShowReleaseNotRequiredConfirm] = useState(false);
  const releaseNotRequiredBusyRef = useRef(false);
  /** リリース不要のチェックを保存している間。チェックの横にぐるぐるを出す（KAIZEN202612-069） */
  const [releaseNotRequiredSaving, setReleaseNotRequiredSaving] = useState(false);

  // 関連PR（BRU13-013）。リリースノートに追加したのにPRが紐付いていないチケットを取り残さないための状態。
  // 判定材料は TicketPrSection が持っているので、そこから上げてもらう
  const [prState, setPrState] = useState<TicketPrState>({ ticketId: "", loaded: false, level: "none", pullCount: 0 });
  const [prLinkWaived, setPrLinkWaived] = useState(ticket?.prLinkWaived ?? false);
  /** 「対応完了してリリースノートに追加」を押した直後だけ、関連PRを強調して紐付けを促す */
  const [prGuide, setPrGuide] = useState(false);
  const [showPrLeaveConfirm, setShowPrLeaveConfirm] = useState(false);

  // 対応工数
  const [actualWorkHours, setActualWorkHours] = useState<number | null>(ticket?.actualWorkHours ?? null);
  // 動作確認チェック
  const [isOperationVerified, setIsOperationVerified] = useState(ticket?.isOperationVerified ?? false);
  // クローズ後に動作確認するか（KAIZEN202612-017）。クローズにしたときに DB のトリガーが付けるので、クローズになったら読み直す
  const [operationCheckRequired, setOperationCheckRequired] = useState<boolean | null>(ticket?.operationCheckRequired ?? null);
  // AI が API で進行中にした時刻（KAIZEN202612-019）。進行中のあいだ「AI実装中」を出す
  const [aiImplementingSince, setAiImplementingSince] = useState<string | null>(ticket?.aiImplementingSince ?? null);
  const [showCompletionOverlay, setShowCompletionOverlay] = useState(false);

  // プレフィックス
  const [prefixes, setPrefixes] = useState<string[]>(ticket?.prefixes ?? []);
  const [showPrefixInput, setShowPrefixInput] = useState(false);
  const [prefixInputValue, setPrefixInputValue] = useState("");
  const [allProjectPrefixLabels, setAllProjectPrefixLabels] = useState<string[]>([]);
  const prefixInputRef = useRef<HTMLInputElement>(null);
  const [completionSegmentHours, setCompletionSegmentHours] = useState<number[]>([]);
  // waiting-release で工数未入力のとき true → パネル内を工数入力のみ表示
  const [showHoursInputMode, setShowHoursInputMode] = useState(
    ticket?.status === "waiting-release" && (ticket?.actualWorkHours == null)
  );

  const [isEditingActualHours, setIsEditingActualHours] = useState(false); // 実績の打ち直し（修正モード）フラグ

  // 子チケットの実績工数（かかった時間）の手直し。
  // 子は完了時に「着手→完了の稼働時間」を自動計測するだけで（BRU5-028）、あとから直す手段が無かった。
  // 実測が実態と合わない（着手を押し忘れた・別作業を挟んだ 等）ケースがあるため手入力できるようにする。
  const [editChildHours, setEditChildHours] = useState(false);
  const [childHoursInput, setChildHoursInput] = useState("");

  // レビューフロー アコーディオン
  const [expandedRounds, setExpandedRounds] = useState<Set<number>>(new Set());

  // 🌟 カテゴリー一覧を最新の状態に更新する関数
  // どの projectId のカテゴリーを取得済みかを覚えておき、初回ロード時の二重フェッチを避ける
  const categoriesLoadedForRef = useRef<string | null>(null);
  const refreshCategories = useCallback(async () => {
    if (!isSupabaseEnabled || !projectId) return;
    const { data } = await supabase!.from("ticket_categories").select("*").eq("project_id", projectId).order("created_at");
    if (data) {
      setCategories(data.map(mapTicketCategory));
      categoriesLoadedForRef.current = projectId;
    }
  }, [projectId]);

  const timerRef = useRef<ReturnType<typeof setTimeout>>();
  const descTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const closeTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const reviewerDropRef = useRef<HTMLDivElement>(null);

  // mention tracking
  const prevDescRef = useRef<string>(ticket?.description ?? "");
  const notifiedMentionsRef = useRef(new Map<string, Set<string>>());
  const memberNamesRef = useRef<string[]>([]);
  const anchorScrolledRef = useRef<string | null>(null);
  // このパネルインスタンスの識別子。ticketSync で自分発の更新を無視するのに使う。
  const instanceIdRef = useRef<string>(`tdp-${Math.random().toString(36).slice(2)}`);

  // いま画面に出しているチケットのID。非同期に返ってきた取得結果が
  // 「もう別のチケットに切り替わったあとの結果」かどうかを判定するために使う。
  const activeTicketIdRef = useRef<string | null>(null);
  activeTicketIdRef.current = ticket?.id ?? null;

  // クローズになったら「動作確認待ち」の印を DB から読み直す（KAIZEN202612-017）。
  // 印は DB のトリガーがクローズにしたときに付ける。画面はステータスを先に変えてから保存する経路があるので、
  // 付いていなければ少し待ってもう1回だけ読む。列が無い DB（SQL を当てる前）では何もしない
  useEffect(() => {
    const id = ticket?.id;
    if (!id || status !== "released" || !isSupabaseEnabled || ticket?.parentId) return;
    let cancelled = false;
    const read = async (): Promise<boolean | null | undefined> => {
      const { data, error } = await supabase!.from("sprint_tickets").select("operation_check_required").eq("id", id).maybeSingle();
      if (cancelled || error || !data || activeTicketIdRef.current !== id) return undefined;
      return (data as { operation_check_required: boolean | null }).operation_check_required ?? null;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    void read().then(v => {
      if (v === undefined || cancelled) return;
      setOperationCheckRequired(v);
      if (v === null) {
        timer = setTimeout(() => { void read().then(v2 => { if (v2 !== undefined && !cancelled) setOperationCheckRequired(v2); }); }, 1500);
      }
    });
    return () => { cancelled = true; if (timer) clearTimeout(timer); };
  }, [ticket?.id, ticket?.parentId, status]);

  // ───────── 詳細本文(description)はレンダー中に同期する ─────────
  // このパネルは `if (!ticket) return null` で中身ごと消えるため、閉じて開き直すたびに
  // RichEditor(tiptap) は作り直される。作り直しの初期値は「そのときの description state」で、
  // effect(描画後)で合わせていると **前に開いていたチケットの本文を積んだエディタ** が
  // 生まれてしまう。そのまま1文字でも触れば、その本文が今のチケットへ保存される。
  // 描画前に確実に合わせることで、エディタが誤った初期値で生まれる隙間をなくす。
  const descSyncedTicketIdRef = useRef<string | null>(null);
  if (ticket && descSyncedTicketIdRef.current !== ticket.id) {
    descSyncedTicketIdRef.current = ticket.id;
    const initialDescription = ticket.description ?? "";
    setDescription(initialDescription);
    prevDescRef.current = initialDescription;
  }
  // 自分が更新したことを、同じチケットを開いている他タブのパネルへ通知する。
  const emitMine = useCallback(() => {
    if (ticket?.id) emitTicketUpdate(ticket.id, instanceIdRef.current);
  }, [ticket?.id]);

  const loadChildTickets = useCallback(async (ticketId: string) => {
    if (!isSupabaseEnabled) { setChildTicketsLoaded(true); return; }
    const { data } = await supabase!
      .from("sprint_tickets")
      .select("id,wbs,title,status,priority,progress,parent_id,actual_work_hours,started_at,review_requested_at,review_approved_at,stg_completed_at,uat_completed_at,released_at")
      .eq("parent_id", ticketId);
    if (data) {
      // 🌟 修正(BRU4-057): 子チケットのwbsはゼロ埋め無しのため、DBの文字列ソート(order by wbs)だと
      // "…-10" が "…-2" より前に並んでしまう。末尾の枝番を数値として昇順に並べ替える。
      const childNum = (wbs: string) => {
        const s = String(wbs);
        const n = parseInt(s.slice(s.lastIndexOf("-") + 1), 10);
        return Number.isNaN(n) ? Number.MAX_SAFE_INTEGER : n;
      };
      const sorted = [...data].sort((a, b) => childNum(a.wbs) - childNum(b.wbs));
      setChildTickets(sorted.map(mapSprintTicket));
    }
    setChildTicketsLoaded(true);
  }, []);

  /** コメントを最後に読んだ時刻（KAIZEN2701-001 裏のタブから戻ったときに、読み直すかを決める） */
  const commentsReadRef = useRef(0);
  const loadCommentFiles = useCallback(async (ticketId: string) => {
    if (!isSupabaseEnabled) return;
    commentsReadRef.current = Date.now();
    const [{ data: cData }, { data: fData }, aData] = await Promise.all([
      supabase!.from("ticket_comments").select("*").eq("ticket_id", ticketId).order("created_at"),
      supabase!.from("ticket_source_files").select("*").eq("ticket_id", ticketId).order("created_at"),
      fetchTicketAttachments(ticketId),
    ]);
    if (cData) setComments(cData.map(mapComment));
    if (fData) setSourceFiles(fData.map(mapSourceFile));
    // 追加／削除の最中は取得結果が古い可能性があるので上書きしない
    if (!attachmentsBusyRef.current) setAttachments(aData);
  }, []);

  // パンくず（プロジェクト名 / スプリント名 / 親チケット）。
  // 初回ロードの完了待ちに含めるため、それぞれ Promise を返す形に切り出してある。
  const loadBreadcrumbProject = useCallback(async (pid: string) => {
    const { data } = await supabase!.from("projects").select("name").eq("id", pid).single();
    if (data?.name) setBreadcrumbProjName(data.name);
  }, []);

  const loadBreadcrumbSprint = useCallback(async (sid: string) => {
    const { data } = await supabase!.from("sprints").select("name, identifier").eq("id", sid).single();
    if (data?.name) setBreadcrumbSprintName(data.name);
    if (data?.identifier) setBreadcrumbSprintIdentifier(data.identifier);
  }, []);

  const loadBreadcrumbParent = useCallback(async (parentId: string) => {
    const { data } = await supabase!.from("sprint_tickets").select("*").eq("id", parentId).single();
    if (data) setBreadcrumbParentTicket(mapSprintTicket(data));
  }, []);

  // Supabase 無効時のパンくず（モックデータから同期的に解決する）
  const applyMockBreadcrumbs = useCallback((t: SprintTicket) => {
    const fallbackProj = require("@/app/data/mock").PROJECTS.find((p: any) => p.id === projectId);
    const fallbackSprint = require("@/app/data/mock").SPRINTS.find((s: any) => s.id === sprintId);
    if (fallbackProj) setBreadcrumbProjName(fallbackProj.name);
    if (fallbackSprint) setBreadcrumbSprintName(fallbackSprint.name);
    if (t.parentId) {
      const allTickets = require("@/app/data/mock").SPRINTS.flatMap((s: any) => s.tickets ?? []) as SprintTicket[];
      const parent = allTickets.find(pt => pt.id === t.parentId);
      if (parent) setBreadcrumbParentTicket(parent);
    }
  }, [projectId, sprintId]);

  // サーバから最新のチケット本体を取得してフィールド state を更新する。
  // 初回ロードと、他タブからの ticketSync 通知時の再取得で共用する。
  // 初回ロードのオーバーレイ解除は「全クエリの完了」を待つため、必ず Promise を返す。
  const reloadTicketFields = useCallback((ticketId: string): Promise<void> => {
    if (!ticketId || !isSupabaseEnabled) return Promise.resolve();
    return supabase!.from("sprint_tickets").select("*").eq("id", ticketId).single()
      .then(({ data }) => {
        if (!data) return;
        // 取得している間に別のチケットへ切り替わっていたら捨てる。
        // 入れてしまうと「いま開いているチケットの画面に、前のチケットの本文や担当が入る」状態になり、
        // その状態で何か操作すると前のチケットの内容で上書き保存されてしまう。
        if (activeTicketIdRef.current !== ticketId) return;
        const t = mapSprintTicket(data);
        setTitle(t.title);
        setStatus(t.status as any);
        setPriority(t.priority);
        setAssignee(t.assignee ?? "");
        setStartDate(t.startDate ?? "");
        setDueDate(t.dueDate ?? "");
        setEstimatedH(t.estimatedHours);
        setProgress(t.progress);
        setDescription(t.description ?? "");
        setReviewerName(t.reviewerName ?? "");
        setReviewRound(t.reviewRound ?? 0);
        const freshImages = t.images ?? [];
        setTicketImages(freshImages);
        ticketImagesRef.current = freshImages;
        setCategoryId(t.categoryId ?? null);
        setCreatedBy(t.createdBy ?? "");
        setCreatedAt(t.createdAt ?? "");
        setReleaseDate(t.releaseDate ?? "");
        setIsReleaseDateUndecided(t.isReleaseDateUndecided ?? false);
        setIsOperationVerified(t.isOperationVerified ?? false);
        setOperationCheckRequired(t.operationCheckRequired ?? null);
        setAiImplementingSince(t.aiImplementingSince ?? null);
        setPrLinkWaived(t.prLinkWaived ?? false);
        setReleaseNotRequired(t.releaseNotRequired ?? false);
        // KAIZEN202612-095 入力の途中（保存前）なら上書きしない
        if (closeConditionDraftRef.current === savedCloseConditionRef.current) {
          setCloseCondition(t.closeCondition ?? "");
          closeConditionDraftRef.current = t.closeCondition ?? "";
        }
        savedCloseConditionRef.current = t.closeCondition ?? "";
        setPrefixes(t.prefixes ?? []);
      });
  }, []);

  // ───────── 初回ロードのオーケストレーション ─────────
  // チケットを開いたときに走るクエリを1か所に集約し、全部揃うまでオーバーレイで覆う。
  // ここを通るのは「チケットを開いた／切り替えた」ときだけ。
  // 定期ポーリング(10秒)や ticketSync の再取得は従来どおり loadCommentFiles を直接呼び、
  // オーバーレイには一切触れない（BUG-02 / BUG-03 の再発防止）。
  const loadRunIdRef = useRef(0);
  const overlayShownAtRef = useRef(0);
  const graceTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const failsafeTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const minVisibleTimerRef = useRef<ReturnType<typeof setTimeout>>();

  const clearLoadTimers = useCallback(() => {
    clearTimeout(graceTimerRef.current);
    clearTimeout(failsafeTimerRef.current);
    clearTimeout(minVisibleTimerRef.current);
  }, []);

  const hideLoadOverlay = useCallback(() => {
    clearLoadTimers();
    overlayShownAtRef.current = 0;
    setShowLoadOverlay(false);
  }, [clearLoadTimers]);

  // データ確定後、実際に描画されるフレームまで待ってからオーバーレイを解除する。
  // ここを待たないと、消えた直後に高さが確定してガタッと動くのが見えてしまう。
  const finishInitialLoad = useCallback((runId: number) => {
    clearLoadTimers();
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (runId !== loadRunIdRef.current) return;
      const shownFor = overlayShownAtRef.current ? performance.now() - overlayShownAtRef.current : Infinity;
      const wait = Math.max(0, INITIAL_LOAD_MIN_MS - shownFor);
      if (wait === 0) { hideLoadOverlay(); return; }
      minVisibleTimerRef.current = setTimeout(() => {
        if (runId !== loadRunIdRef.current) return;
        hideLoadOverlay();
      }, wait);
    }));
  }, [clearLoadTimers, hideLoadOverlay]);

  // 関連PR（GitHub）は TicketPrSection が自前で取りに行くため、下の jobs には並べられない。
  //
  // 以前はその取得完了までオーバーレイを外さずに待っていた（BRU13-016：待たずに外すと
  // 「オーバーレイが消えたあとに関連PRが生えてくる」ため）。しかし紐付け一覧のAPIは
  // Supabaseへの往復が直列に積み上がり、チケットが開くまでの時間そのものになっていた。
  //
  // BRU13-023 で待ち合わせをやめ、セクション側が自前でプログレスを出して枠を確保する形にした。
  // ここで待つのは本体のクエリ（すべて並列）だけ。
  const jobsDoneRunRef = useRef(0);

  const tryFinishInitialLoad = useCallback((runId: number) => {
    if (!runId || runId !== loadRunIdRef.current) return;
    if (jobsDoneRunRef.current !== runId) return;
    finishInitialLoad(runId);
  }, [finishInitialLoad]);

  // 離脱確認（リリースノート追加後のPR未紐付け）の判定材料として受け取るだけ。
  // オーバーレイの解除条件には入れない
  const handlePrStateChange = useCallback((s: TicketPrState) => {
    setPrState(s);
  }, []);

  const runInitialLoad = useCallback(async (t: SprintTicket) => {
    const runId = ++loadRunIdRef.current;
    clearLoadTimers();
    jobsDoneRunRef.current = 0;

    if (!isSupabaseEnabled) {
      applyMockBreadcrumbs(t);
      finishInitialLoad(runId);
      return;
    }

    // 走らせるクエリを条件付きで組み立てる。
    // profiles(担当者候補) / skills(モーダル用) / メンション候補は初期表示のレイアウトを
    // 動かさないため、意図的に待ち合わせに含めていない。
    const jobs: Array<() => Promise<unknown>> = [];
    if (t.id) {
      jobs.push(() => reloadTicketFields(t.id));
      jobs.push(() => loadCommentFiles(t.id));
      jobs.push(() => loadChildTickets(t.id));
      if (t.parentId) jobs.push(() => loadBreadcrumbParent(t.parentId!));
    }
    if (projectId) jobs.push(() => loadBreadcrumbProject(projectId));
    if (sprintId) jobs.push(() => loadBreadcrumbSprint(sprintId));
    if (projectId && categoriesLoadedForRef.current !== projectId) jobs.push(() => refreshCategories());

    // 待つものが無い（モック相当 / wbs だけの仮チケット）ならオーバーレイは出さない
    if (jobs.length === 0) { finishInitialLoad(runId); return; }

    graceTimerRef.current = setTimeout(() => {
      if (runId !== loadRunIdRef.current) return;
      overlayShownAtRef.current = performance.now();
      setShowLoadOverlay(true);
    }, INITIAL_LOAD_GRACE_MS);

    failsafeTimerRef.current = setTimeout(() => {
      if (runId !== loadRunIdRef.current) return;
      console.warn("[TicketDetailPanel] 初回ロードがタイムアウトしました。取得済みのデータで表示を続行します。");
      hideLoadOverlay();
    }, INITIAL_LOAD_TIMEOUT_MS);

    await Promise.allSettled(jobs.map(run => run()));

    if (runId !== loadRunIdRef.current) return; // 別チケットに切り替わっていたら破棄
    jobsDoneRunRef.current = runId;
    tryFinishInitialLoad(runId);
  }, [projectId, sprintId, applyMockBreadcrumbs, clearLoadTimers, finishInitialLoad, hideLoadOverlay, tryFinishInitialLoad,
    reloadTicketFields, loadCommentFiles, loadChildTickets,
    loadBreadcrumbParent, loadBreadcrumbProject, loadBreadcrumbSprint, refreshCategories]);

  useEffect(() => clearLoadTimers, [clearLoadTimers]);

  const handleClose = useCallback(() => {
    setIsClosing(true);
    closeTimerRef.current = setTimeout(() => {
      onClose();
    }, 260);
  }, [onClose]);

  useEffect(() => {
    return () => { if (closeTimerRef.current) clearTimeout(closeTimerRef.current); };
  }, []);

  // Refs allow the stable escStack handler to always read latest values without re-registering.
  // Re-registering on every render breaks the stack order when dialogs are also registered.
  const breadcrumbParentRef = useRef<SprintTicket | null>(null);
  const onSelectTicketRef = useRef(onSelectTicket);
  const handleCloseRef = useRef(handleClose);
  const onCloseRef = useRef(onClose);
  useEffect(() => { breadcrumbParentRef.current = breadcrumbParentTicket; }, [breadcrumbParentTicket]);
  useEffect(() => { onSelectTicketRef.current = onSelectTicket; }, [onSelectTicket]);
  useEffect(() => { handleCloseRef.current = handleClose; }, [handleClose]);
  useEffect(() => { onCloseRef.current = onClose; }, [onClose]);

  // リリースノートに追加したのにPRが紐付いていない間は、閉じる前に必ず離脱確認を挟む。
  // stableEscHandler は mount 時に1回しか登録しないので、最新の判定は ref から読む
  const prGuardRef = useRef(false);
  const prGuardActive = prGuide && prState.loaded && prState.level !== "none"
    && prState.pullCount === 0 && !prLinkWaived;
  useEffect(() => { prGuardRef.current = prGuardActive; }, [prGuardActive]);

  // 関連PRはパネルのかなり下にあるので、案内を出したら見える位置まで送る
  const prSectionRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!prGuardActive) return;
    prSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [prGuardActive]);

  // Animate the child panel out (260ms) then navigate to the parent ticket.
  // Falls back to handleCloseRef (close) if no onSelectTicket handler is provided (e.g. Dashboard, ReleaseNotes).
  // All deps accessed via stable setters or refs so this callback is stable across re-renders.
  const handleNavigateToParent = useCallback((parent: SprintTicket) => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current);
    if (onSelectTicketRef.current) {
      setIsClosing(false);
      isParentNavRef.current = true;
      isParentNavigationActive = true;
      onSelectTicketRef.current(parent);
    } else {
      onCloseRef.current();
    }
    setIsClosing(true);
    closeTimerRef.current = setTimeout(() => {
      if (onSelectTicketRef.current) {
        setIsClosing(false);
        isParentNavRef.current = true;
        isParentNavigationActive = true;
        onSelectTicketRef.current(parent);
      } else {
        onCloseRef.current();
      }
    }, 260);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // Stable handler registered once on mount: navigates to parent on Esc if child ticket, else closes.
  const stableEscHandler = useCallback(() => {
    // 親チケットへ戻る場合もこのパネルからは離れるので、先に離脱確認を出す
    if (prGuardRef.current) { setShowPrLeaveConfirm(true); return; }
    const parent = breadcrumbParentRef.current;
    if (parent) {
      handleNavigateToParent(parent);
    } else {
      handleCloseRef.current();
    }
  }, [handleNavigateToParent]);

  /** 離脱確認で「閉じる」を選んだとき。ガードを外してから通常の閉じる動線に乗せる */
  const leaveWithoutPrLink = useCallback(() => {
    prGuardRef.current = false;
    setShowPrLeaveConfirm(false);
    setPrGuide(false);
    const parent = breadcrumbParentRef.current;
    if (parent) handleNavigateToParent(parent);
    else handleCloseRef.current();
  }, [handleNavigateToParent]);

  useEffect(() => {
    escStack.push(stableEscHandler);
    return () => escStack.pop(stableEscHandler);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  // ───────── ↑↓キーで背後の一覧の上／下のチケットへ切り替える ─────────
  // リスナーは1回だけ登録し、最新の値は ref から読む（Esc と同じ考え方）。
  const onNavigateTicketRef = useRef(onNavigateTicket);
  onNavigateTicketRef.current = onNavigateTicket;
  const currentWbsRef = useRef<string | null>(null);
  currentWbsRef.current = ticket?.wbs ?? null;
  // パネル内でモーダル・ドロップダウン等を開いている間は切り替えない
  const arrowNavBlockedRef = useRef(false);
  arrowNavBlockedRef.current = isClosing || prGuardActive || showMonitor || !!pendingHandover || showRecommend
    || showDeleteConfirm || showWithdrawConfirm || showParentStartConfirm || showMoveModal
    || showCreateChild || showMdChildImport || showApiIntegration || showPrLeaveConfirm || showUndecidedConfirm
    || showChangeDatePicker || showCompletionOverlay || assigneeOpen || reviewerOpen;

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      // 押しっぱなしの連続切り替えは各種取得が詰まるので受けない
      if (e.defaultPrevented || e.repeat || e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey) return;
      const navigate = onNavigateTicketRef.current;
      const currentWbs = currentWbsRef.current;
      if (!navigate || !currentWbs || arrowNavBlockedRef.current) return;
      // ダイアログ・画像プレビュー等が上に重なっている間は、そちらの操作を優先する
      if (!escStack.isTop(stableEscHandler)) return;
      if (isArrowKeyOwnedByTarget(e.target)) return;
      const next = findAdjacentTicketRow(currentWbs, e.key === "ArrowUp" ? -1 : 1);
      if (!next) return;
      e.preventDefault();
      // 一覧を上下に送る操作なので、開くたびのスライドインは出さずにその場で差し替える
      isParentNavRef.current = true;
      navigate(next.wbs);
      next.el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [stableEscHandler]);

  // Runs synchronously before paint — sets the panel animation value without any visible flash.
  // useLayoutEffect + setState causes a sync re-render before the browser draws, so the first
  // paint always shows the correct animation (slideIn, suppressed, etc.).
  useLayoutEffect(() => {
    if (!ticket?.id) return;
    // isClosing が前のチケットのクローズ操作から残っていると開く瞬間に
    // slideOutPanel アニメーションが一瞬走るため、描画前にリセットする。
    setIsClosing(false);
    if (forceNoAnim || isParentNavigationActive) {
      isParentNavigationActive = false;
      isParentNavRef.current = false;
      setPanelAnim("none");
    } else if (isParentNavRef.current) {
      isParentNavRef.current = false;
      setPanelAnim("none");
    } else if (ticket?.parentId) {
      // Alternate between two identical keyframe names so the browser always re-triggers.
      setPanelAnim(prev => prev.startsWith("slideInPanelChild2")
        ? "slideInPanelChild 0.28s cubic-bezier(0.16,1,0.3,1)"
        : "slideInPanelChild2 0.28s cubic-bezier(0.16,1,0.3,1)");
    } else {
      // Fresh parent open — alternate names to re-trigger.
      setPanelAnim(prev => prev.startsWith("slideInPanel2")
        ? "slideInPanel 0.28s cubic-bezier(0.16,1,0.3,1)"
        : "slideInPanel2 0.28s cubic-bezier(0.16,1,0.3,1)");
    }
  }, [ticket?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!ticket) return;
    if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); }
    setIsClosing(false);
    setBreadcrumbSprintIdentifier(null);
    setTitle(ticket.title);
    setStatus(ticket.status as any);
    setPriority(ticket.priority);
    setAssignee(ticket.assignee ?? "");
    setStartDate(ticket.startDate ?? "");
    setDueDate(ticket.dueDate ?? "");
    setEstimatedH(ticket.estimatedHours);
    setProgress(ticket.progress);
    // description / prevDescRef はレンダー中に同期済み（上の descSyncedTicketIdRef を参照）。
    // ここで一覧由来の値を入れ直すと、同じチケットを開き直したときに
    // 一覧側の古い本文へ巻き戻ることがあるため、この effect では触らない。
    setReviewerName(ticket.reviewerName ?? "");
    setReviewRound(ticket.reviewRound ?? 0);
    const initImages = ticket.images ?? [];
    setTicketImages(initImages);
    ticketImagesRef.current = initImages;
    setChildTickets([]);
    setChildTicketsLoaded(false);
    setComments([]);
    setSourceFiles([]);
    setAttachments([]);
    setCommentText("");
    setCommentImages([]);
    setReviewContent("");
    setReviewFiles([]);
    setRevisionInput("");
    setRevisionImages([]);
    setEditingId(null);
    setAssigneeOpen(false);
    setExpandedRounds(new Set());
    setReplyingToId(null);
    setReplyText("");
    setReplyImages([]);
    notifiedMentionsRef.current.clear();
    anchorScrolledRef.current = null;
    setCategoryId(ticket.categoryId ?? null);
    setReleaseDate(ticket.releaseDate ?? "");
    setIsReleaseDateUndecided(ticket.isReleaseDateUndecided ?? false);
    setShowChangeDatePicker(false);
    setPendingReleaseDate(null);
    setActualWorkHours(ticket.actualWorkHours ?? null);
    setIsOperationVerified(ticket.isOperationVerified ?? false);
    setOperationCheckRequired(ticket.operationCheckRequired ?? null);
    setAiImplementingSince(ticket.aiImplementingSince ?? null);
    // チケットを切り替えたら、前のチケットの案内・離脱確認を持ち越さない
    setPrLinkWaived(ticket.prLinkWaived ?? false);
    setReleaseNotRequired(ticket.releaseNotRequired ?? false);
    setShowReleaseNotRequiredConfirm(false);
    setPrState({ ticketId: "", loaded: false, level: "none", pullCount: 0 });
    setPrGuide(false);
    setShowPrLeaveConfirm(false);
    setShowCompletionOverlay(false);
    setShowHoursInputMode(ticket.status === "waiting-release" && (ticket.actualWorkHours == null));
    setEditChildHours(false);
    setPrefixes(ticket.prefixes ?? []);
    setShowPrefixInput(false);
    setPrefixInputValue("");
    setBreadcrumbParentTicket(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket?.id]);

  // 初回ロード。上のリセットとは分離してある。
  // 以前は同じ effect に同居していたため、projectId が遅れて確定するページでは
  // コメント／子チケットがもう一度空に戻る二重フラッシュが起きていた。
  useEffect(() => {
    // パネルを閉じたら進行中の実行を破棄してオーバーレイも消す。
    // 残したままだと次に開いたチケットで一瞬オーバーレイが見えてしまう。
    if (!ticket) { loadRunIdRef.current++; hideLoadOverlay(); return; }
    runInitialLoad(ticket);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [ticket?.id, projectId, sprintId, runInitialLoad, hideLoadOverlay]);

  // ticketSync: 同じチケットを別タブで開いている他パネルが更新したら、
  // 自分のローカル state をサーバ最新値で再取得する(自分発は無視)。
  // アプリ内タブ(同一ランタイム)前提のローカル同期。Web/iPhone でも
  // 害はない(同一チケットを複数箇所で開けば同様に同期される)。
  useEffect(() => {
    const id = ticket?.id;
    if (!id) return;
    const unsub = subscribeTicket(id, (sourceId) => {
      if (sourceId === instanceIdRef.current) return; // 自分発は無視
      reloadTicketFields(id);
      loadCommentFiles(id);
    });
    return unsub;
  }, [ticket?.id, reloadTicketFields, loadCommentFiles]);

  // カテゴリー一覧の取得は runInitialLoad の job に統合済み（projectId 変化時も上の effect が再実行される）。

  // フックが取得したプレフィックスを取り込む。ここで入力しただけでまだ保存していない
  // ラベルが再取得で消えないよう、置き換えではなくマージする。
  useEffect(() => {
    if (!fetchedPrefixLabels.length) return;
    setAllProjectPrefixLabels(prev => {
      const merged = [...new Set([...prev, ...fetchedPrefixLabels])].sort();
      const same = merged.length === prev.length && merged.every((l, i) => l === prev[i]);
      return same ? prev : merged;
    });
  }, [fetchedPrefixLabels]);

  useEffect(() => {
    if (!isSupabaseEnabled) return;
    let q = supabase!.from("profiles").select("name, role, permissions").order("name");
    if (userOrgId) q = (q as any).or(`organization_id.eq.${userOrgId},role.eq.owner`);
    q.then(({ data }) => {
      if (!data) return;
      setMemberNames(data.map((r: { name: string }) => r.name));
      const eligible = data
        .filter((r: { name: string; role: string; permissions?: Record<string, boolean> | null }) =>
          r.role === "admin" || r.role === "owner" || r.role === "project-manager" || r.permissions?.canReview === true
        )
        .map((r: { name: string }) => r.name);
      setReviewerEligibleNames(eligible);
      const admins = data
        .filter((r: { name: string; role: string }) => r.role === "admin")
        .map((r: { name: string }) => r.name);
      setAdminMemberNames(admins);
    });
  }, [userOrgId]);

  useEffect(() => { memberNamesRef.current = memberNames; }, [memberNames]);

  // コメントの定期の読み直し（表のタブにある間だけ）
  useTabRefresh(() => { if (ticket?.id) void loadCommentFiles(ticket.id); },
    { enabled: isSupabaseEnabled && !!ticket?.id, intervalMs: 10_000, lastReadRef: commentsReadRef });

  useEffect(() => {
    if (!reviewerOpen) return;
    const h = (e: MouseEvent) => {
      if (reviewerDropRef.current && !reviewerDropRef.current.contains(e.target as Node)) setReviewerOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [reviewerOpen]);

  const handleTicketMentionClick = useCallback((wbs: string) => {
    onSelectTicket?.({ id: "", wbs, title: wbs, status: "todo", priority: "medium", assignee: "", startDate: "", dueDate: "", estimatedHours: 0, progress: 0 });
  }, [onSelectTicket]);

  const { open: openPreview } = usePreviewPanel();
  const handleBacklogMentionClick = useCallback((id: string) => { openPreview("backlog", id); }, [openPreview]);
  const handleWikiMentionClick = useCallback((id: string) => { openPreview("wiki", id); }, [openPreview]);
  const handleMinuteMentionClick = useCallback((id: string) => { openPreview("minute", id); }, [openPreview]);
  const handleFileMentionClick = useCallback((id: string) => { openPreview("file", id); }, [openPreview]);

  const save = useCallback(async (fields: Record<string, unknown>) => {
    if (!ticket || !isSupabaseEnabled) return;
    await supabase!.from("sprint_tickets").update(fields).eq("id", ticket.id);
    onUpdated?.();
    emitMine();
    // タイトルが変わるとメンション候補の表示名も変わるので、他タブへ再取得を促す
    if ("title" in fields) emitLinkItemsChanged(projectId, "ticket");
  }, [ticket?.id, emitMine, projectId]);

  const saveDebounced = useCallback((fields: Record<string, unknown>) => {
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => save(fields), 1200);
  }, [save]);

  const saveDescriptionNow = useCallback(async (v: string) => {
    if (!ticket || !isSupabaseEnabled) return;
    await supabase!.from("sprint_tickets").update({ description: v }).eq("id", ticket.id);
    onUpdated?.();
    emitMine();
    const stripped = v.replace(/<[^>]*>/g, " ");
    const prevStripped = prevDescRef.current.replace(/<[^>]*>/g, " ");
    const ctx = "description";
    if (!notifiedMentionsRef.current.has(ctx)) notifiedMentionsRef.current.set(ctx, new Set());
    const alreadyNotified = notifiedMentionsRef.current.get(ctx)!;
    if (!projectSlug) { prevDescRef.current = v; return; }
    const newlyMentioned = memberNamesRef.current.filter(name =>
      name !== userName && stripped.includes(`@${name}`) && !prevStripped.includes(`@${name}`) && !alreadyNotified.has(name)
    );
    for (const name of newlyMentioned) {
      alreadyNotified.add(name);
      const { error } = await supabase!.from("notifications").insert({
        user_name: name,
        type: "mention",
        title: `${userName}さんにメンションされました`,
        body: `${ticket.wbs}: ${ticket.title}（チケット詳細）`,
        ticket_id: ticket.id,
        ticket_wbs: ticket.wbs,
        ticket_title: ticket.title,
        project_slug: projectSlug,
        is_read: false,
      });
      if (error) console.error("[mention] description notification insert failed:", error.message);
    }
    if (newlyMentioned.length > 0) {
      const ticketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
      fireSlackNotify({
        recipientUserNames: newlyMentioned,
        projectSlug,
        title: `${userName}さんにメンションされました`,
        body: `<${ticketUrl}|${ticket.wbs}: ${ticket.title}>（チケット詳細）`,
      });
    }
    prevDescRef.current = v;
  }, [save, ticket?.id, projectSlug, userName]); // eslint-disable-line

  // 待機中(1.2秒)の自動保存を今すぐ書き切るための関数。予約が無いときは null。
  const pendingDescFlushRef = useRef<(() => void) | null>(null);

  const saveDescriptionDebounced = useCallback((v: string) => {
    clearTimeout(descTimerRef.current);
    // saveDescriptionNow はこの時点のチケットに束縛されているので、
    // あとから flush しても別チケットへ書き込まれることはない。
    const flush = () => {
      clearTimeout(descTimerRef.current);
      pendingDescFlushRef.current = null;
      void saveDescriptionNow(v);
    };
    pendingDescFlushRef.current = flush;
    descTimerRef.current = setTimeout(flush, 1200);
  }, [saveDescriptionNow]);

  // 打ってすぐ閉じる／別チケットへ移ると、1.2秒の待ちに入ったままの変更が
  // 宙に浮いて失われる。切り替わる前に必ず書き切る。
  useEffect(() => () => { pendingDescFlushRef.current?.(); }, [ticket?.id]);

  // ⌘/Ctrl + Enter は自動保存(1.2秒待ち)を待たずに即座に確定させる
  const saveDescriptionImmediate = useCallback((v: string) => {
    clearTimeout(descTimerRef.current);
    pendingDescFlushRef.current = null;
    void saveDescriptionNow(v);
  }, [saveDescriptionNow]);

  useEffect(() => {
    if (!anchor || anchor === anchorScrolledRef.current) return;
    const commentId = parseCommentAnchor(anchor);
    const el = document.getElementById(commentId ? `panel-comment-${commentId}` : "panel-description-section");
    if (el) {
      // コメント指定のときは返信元ジャンプと同じ挙動（スクロール＋枠線パルス）にして、
      // リンクで飛んできたときにどのコメントが対象か分かるようにする。
      if (commentId) pointToComment(el);
      else el.scrollIntoView({ behavior: "smooth", block: "start" });
      anchorScrolledRef.current = anchor;
    }
  }, [anchor, comments.length, ticket?.id]); // eslint-disable-line

  const uploadImageToStorage = useCallback(async (file: Blob, folder: string): Promise<string> => {
    if (!isSupabaseEnabled || !ticket) return URL.createObjectURL(file);
    const extMap: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };
    const ext = extMap[file.type] ?? 'png';
    const path = `${folder}/${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
    const { data, error } = await supabase!.storage.from("ticket-images").upload(path, file, {
      upsert: true,
      contentType: file.type || 'image/png',
    });
    if (error || !data) {
      console.error("[image upload] failed:", error?.message ?? "no data");
      return "";
    }
    const { data: urlData } = supabase!.storage.from("ticket-images").getPublicUrl(path);
    return urlData.publicUrl;
  }, [ticket?.id]);

  const handleCopyContent = useCallback(async () => {
    if (!ticket) return;
    const categoryName = categoryId ? (categories.find(c => c.id === categoryId)?.name ?? "") : "";
    const descriptionText = htmlToMarkdown(description).trim();
    const text = [
      "【基本情報】",
      `チケット番号: ${ticket.wbs}`,
      `チケット名: ${title}`,
      `分類: ${categoryName || "なし"}`,
      "",
      "【チケット詳細】",
      descriptionText,
    ].join("\n");
    if (await copyText(text)) {
      setCopiedContent(true);
      setTimeout(() => setCopiedContent(false), 2000);
    } else {
      console.error("Failed to copy ticket content");
    }
  }, [ticket, title, categoryId, categories, description]);

  const copyImageToClipboard = useCallback(async (url: string) => {
    try {
      const res = await fetch(url);
      const blob = await res.blob();
      let pngBlob: Blob;
      if (blob.type === "image/png") {
        pngBlob = blob;
      } else {
        const bmp = await createImageBitmap(blob);
        const canvas = document.createElement("canvas");
        canvas.width = bmp.width;
        canvas.height = bmp.height;
        canvas.getContext("2d")!.drawImage(bmp, 0, 0);
        pngBlob = await new Promise<Blob>((resolve, reject) =>
          canvas.toBlob(b => b ? resolve(b) : reject(new Error("toBlob failed")), "image/png")
        );
      }
      await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
      setCopiedImageUrl(url);
      setTimeout(() => setCopiedImageUrl(null), 2000);
    } catch (e) {
      console.error("Failed to copy image to clipboard:", e);
    }
  }, []);

  /** slot … アップロード中の表示を出す欄（KAIZEN202612-069） */
  const pasteImage = useCallback((e: React.ClipboardEvent, setter: React.Dispatch<React.SetStateAction<string[]>>, pathPrefix: string, slot?: string) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const imgFiles = items.filter(i => i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean) as File[];
    if (imgFiles.length === 0) return;
    e.preventDefault();
    imgFiles.forEach(async f => {
      if (slot) setCommentUploads(m => ({ ...m, [slot]: (m[slot] ?? 0) + 1 }));
      try {
        const url = await uploadImageToStorage(f, pathPrefix);
        if (url) setter(prev => [...prev, url]);
      } finally {
        if (slot) setCommentUploads(m => ({ ...m, [slot]: Math.max(0, (m[slot] ?? 0) - 1) }));
      }
    });
  }, [uploadImageToStorage]);

  // D: 配列列(images)のロストアップデート防御。
  // 別タブで同じチケットを開いて画像を追加/削除していると、ローカル配列を
  // そのまま上書きすると相手の変更が消える。書き込み直前にサーバ最新の
  // images を取得し、その上に「追加/削除」を適用してから保存する。
  const fetchServerImages = useCallback(async (ticketId: string): Promise<string[]> => {
    const { data } = await supabase!.from("sprint_tickets").select("images").eq("id", ticketId).single();
    return Array.isArray(data?.images) ? (data!.images as string[]) : [];
  }, []);

  /** 詳細の画像をアップロード・保存している数と、外している画像。待つ間ぐるぐるを出す（KAIZEN202612-069） */
  const [imagesUploading, setImagesUploading] = useState(0);
  const [removingImage, setRemovingImage] = useState<string | null>(null);
  const removingImageRef = useRef(false);
  const addTicketImages = useCallback(async (files: FileList | File[]) => {
    if (!ticket) return;
    const list = Array.from(files).filter(f => f.type.startsWith("image/"));
    let left = list.length;
    setImagesUploading(n => n + left);
    const done = () => { left--; setImagesUploading(n => n - 1); };
    try {
      for (const f of list) {
        if (plan.maxImagesPerItem !== null && ticketImagesRef.current.length >= plan.maxImagesPerItem) break;
        const url = await uploadImageToStorage(f, `tickets/${ticket.id}/detail`);
        if (!url) { done(); continue; }
        if (isSupabaseEnabled) {
          // サーバ最新値に追加(他タブの追加分を保持)
          const server = await fetchServerImages(ticket.id);
          const next = server.includes(url) ? server : [...server, url];
          ticketImagesRef.current = next;
          setTicketImages(next);
          const { error } = await supabase!.from("sprint_tickets").update({ images: next }).eq("id", ticket.id);
          if (error) console.error("[images] DB save failed:", error.message);
          else emitMine();
        } else {
          const next = [...ticketImagesRef.current, url];
          ticketImagesRef.current = next;
          setTicketImages(next);
        }
        done();
      }
    } finally {
      // 上限で途中でやめたとき・失敗したときの残り
      if (left > 0) setImagesUploading(n => n - left);
    }
  }, [ticket?.id, uploadImageToStorage, plan.maxImagesPerItem, fetchServerImages, emitMine]);

  const removeTicketImage = useCallback(async (idx: number) => {
    if (!ticket) return;
    // 削除対象はインデックスではなくURL値で特定(サーバ側の並びズレに強い)
    const target = ticketImagesRef.current[idx];
    if (isSupabaseEnabled) {
      if (removingImageRef.current) return; // BUG-05
      removingImageRef.current = true;
      setRemovingImage(target);
      try {
        const server = await fetchServerImages(ticket.id);
        const next = server.filter(u => u !== target);
        ticketImagesRef.current = next;
        setTicketImages(next);
        const { error } = await supabase!.from("sprint_tickets").update({ images: next }).eq("id", ticket.id);
        if (error) console.error("[images] DB delete failed:", error.message);
        else emitMine();
      } finally { removingImageRef.current = false; setRemovingImage(null); }
    } else {
      const next = ticketImagesRef.current.filter((_, j) => j !== idx);
      ticketImagesRef.current = next;
      setTicketImages(next);
    }
  }, [ticket?.id, fetchServerImages, emitMine]);

  // ── チケット本体のファイル添付 ──
  // 画像は sprint_tickets.images（配列列）だが、ファイルは表示名・サイズを持たせたいので
  // ticket_attachments テーブル側で管理する。追加も削除も即時にDBへ反映する。
  const addTicketFiles = useCallback(async (files: File[]) => {
    if (!ticket || files.length === 0) return;
    if (!isSupabaseEnabled) { showAlert("ファイル添付にはログインが必要です", "添付できません"); return; }
    // BUG-05: 連打・多重ドロップでの二重登録を ref で防ぐ
    if (uploadingAttachmentRef.current) return;
    uploadingAttachmentRef.current = true;
    attachmentsBusyRef.current = true;
    setUploadingAttachment(true);
    try {
      for (const f of files) {
        try {
          const created = await uploadTicketAttachment(ticket.id, f, userName);
          setAttachments(prev => prev.some(a => a.id === created.id) ? prev : [...prev, created]);
        } catch (e) {
          console.error("[attachments] アップロードに失敗:", e);
          showAlert(e instanceof Error ? e.message : "ファイルの添付に失敗しました", "添付できません");
        }
      }
      emitMine();
    } finally {
      uploadingAttachmentRef.current = false;
      attachmentsBusyRef.current = false;
      setUploadingAttachment(false);
    }
  }, [ticket?.id, userName, showAlert, emitMine]);

  const removeTicketFile = useCallback(async (id: string) => {
    const target = attachments.find(a => a.id === id);
    if (!target) return;
    attachmentsBusyRef.current = true;
    setAttachments(prev => prev.filter(a => a.id !== id));
    try {
      await deleteTicketAttachment(target);
      emitMine();
    } catch (e) {
      console.error("[attachments] 削除に失敗:", e);
      // 消せていないので一覧へ戻す（並びは created_at 昇順を保つ）
      setAttachments(prev => [...prev, target].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
      showAlert(e instanceof Error ? e.message : "ファイルの削除に失敗しました", "削除できません");
    } finally {
      attachmentsBusyRef.current = false;
    }
  }, [attachments, showAlert, emitMine]);

  const downloadTicketFile = useCallback((id: string) => {
    const target = attachments.find(a => a.id === id);
    if (target) void downloadTicketAttachment(target);
  }, [attachments]);

  // チケットのステータス変更／保留／取下のたびに、所属スプリントの完了判定を
  // DBへ同期する（表示は computeSprintStatus のライブ計算が担保するので fire-and-forget）。
  const syncSprint = useCallback(() => {
    void syncSprintStatusInDb(sprintId);
    // 所属プロジェクトの進行状況（計画中／進行中／完了）も併せて同期する
    void syncProjectStatusBySprintId(sprintId);
  }, [sprintId]);

  const handleStatusAction = async (btn: { label: string; next: TicketStatus }) => {
    if (!ticket) return;
    const validErr = validateParentStatusChange(btn.next, childTickets);
    if (validErr) { showAlert(validErr, "変更できません"); return; }
    const newStatus = btn.next;
    const p = STATUS_PROGRESS[newStatus];
    setStatus(newStatus);
    setProgress(p);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: p }).eq("id", ticket.id);
    }
    if (ticket) recordMilestoneFromTicketStatus(ticket.id, newStatus);
    const newLabel = TICKET_STATUSES.find(s => s.value === newStatus)?.label ?? newStatus;
    await addComment(`<p>${btn.label}：ステータスを「${newLabel}」に変更しました</p>`, "status_change", [], newStatus as TicketStatus);
    onUpdated?.();
    syncSprint();
  };

  /**
   * 受入待ち(環境名)にする（KAIZEN202612-094）。受入待ちのときは、環境だけを変える。
   * マイルストーンは動かさない（受入待ちは確認が済んだことにはしない。useProject の STATUS_TO_MILESTONE に入れていない）
   */
  const handleSetAccept = async (env: string) => {
    if (!ticket || ticket.parentId || !isSupabaseEnabled) return;
    if (acceptBusyRef.current) return;
    if (status === "verifying" && env === (acceptEnv ?? "")) return;
    const validErr = status === "verifying" ? null : validateParentStatusChange("verifying", childTickets);
    if (validErr) { showAlert(validErr, "変更できません"); return; }
    acceptBusyRef.current = true;
    try {
      const fromLabel = status === "verifying" ? acceptStatusLabel(acceptEnv) : (TICKET_STATUSES.find(s => s.value === status)?.label ?? status);
      const toLabel = acceptStatusLabel(env);
      if (status !== "verifying") {
        const p = STATUS_PROGRESS["verifying"];
        const { error } = await supabase!.from("sprint_tickets").update({ status: "verifying", progress: p }).eq("id", ticket.id);
        if (error) { showAlert(error.message, "変更できません"); return; }
        setStatus("verifying");
        setProgress(p);
      }
      // 環境の名前はステータスとは別に書く（ステータスを変えると DB のトリガーが消すため、変えたあとに書く）
      const { error: envError } = await supabase!.from("sprint_tickets").update({ accept_env: env }).eq("id", ticket.id).eq("status", "verifying");
      if (envError) showAlert(`受入待ちの環境を記録できませんでした（${envError.message}）`, "記録できません");
      else setAcceptEnv(env);
      await addComment(`<p>ステータスを「${fromLabel}」から「${envError ? acceptStatusLabel(null) : toLabel}」に変更しました</p>`, "status_change", [], "verifying");
      onUpdated?.();
      syncSprint();
    } finally {
      acceptBusyRef.current = false;
    }
  };

  /**
   * クローズの条件を保存する（KAIZEN202612-095）。欄から離れたときに、変わっていれば書く
   */
  const saveCloseCondition = async (raw: string) => {
    if (!ticket || ticket.parentId || !isSupabaseEnabled || !canEdit) return;
    const next = raw.trim();
    if (next === savedCloseConditionRef.current.trim()) return;
    const { error } = await supabase!.from("sprint_tickets").update({ close_condition: next || null }).eq("id", ticket.id);
    if (error) { showAlert(`クローズの条件を保存できませんでした（${error.message}）`, "保存できません"); return; }
    savedCloseConditionRef.current = next;
    closeConditionDraftRef.current = next;
    setCloseCondition(next);
    onUpdated?.();
    emitMine();
  };

  /**
   * 受入待ちの OK ボタン（KAIZEN202612-095）。
   * KAIZEN202612-113 本番（最後のブランチ）にマージ済み（last_merged_at あり）ならクローズ、まだならリリース待ちにする。
   * 処理は一覧の一括の受入OKと同じ（releaseAutoClose.ts の acceptOkTicket）。
   * リリース日は、最後のブランチにマージしたときに入った日のまま変えない。空のときだけ今日（日本時間）を入れる（今までのクローズと同じ）。
   * 二重に押しても、ref と「受入待ちのときだけ更新する」条件で、進めるのは1回だけになる
   */
  const handleAcceptOk = async () => {
    if (!ticket || ticket.parentId || !isSupabaseEnabled) return;
    if (acceptOkBusyRef.current) return;
    acceptOkBusyRef.current = true;
    setAcceptOkBusy(true);
    try {
      const r = await acceptOkTicket(ticket.id);
      if (!r.ok) {
        showAlert(`${r.reason}。画面を読み直してください`, "変更できません");
        return;
      }
      setStatus(r.status);
      setProgress(100);
      if (r.releaseDate) { setReleaseDate(r.releaseDate); setIsReleaseDateUndecided(false); }
      await addComment(r.html, "status_change", [], r.status);
      onUpdated?.();
      syncSprint();
    } finally {
      acceptOkBusyRef.current = false;
      setAcceptOkBusy(false);
    }
  };

  // 🌟 追加(BRU9-042): 子チケットではマイルストーン記録を呼ばない。
  //   recordMilestoneFromTicketStatus は closed → releasedAt にマップされ、未記録の工程を
  //   一括で現在時刻スタンプするため、レビューもSTGも通っていない子の実績列が壊れる。
  //   子チケットは実績モニター非対応で started_at しか使わず、それは着手時に記録済み。
  const recordMilestoneIfParent = (nextStatus: string) => {
    if (!ticket || ticket.parentId) return;
    recordMilestoneFromTicketStatus(ticket.id, nextStatus as any);
  };

  const handleToggleHold = async () => {
    if (!ticket || !isSupabaseEnabled) return;

    const isCurrentlyPending = status === "on-hold";

    if (!isCurrentlyPending) {
      const newStatus: TicketStatus = "on-hold";
      setStatus(newStatus);
      // 🌟 progress はリセットせずそのままDBに保持
      await supabase!.from("sprint_tickets").update({ status: newStatus }).eq("id", ticket.id);
      recordMilestoneIfParent(newStatus);
      await addComment(`<p>${HOLD_START_MARKER}</p>`, "status_change", [], newStatus);
      onUpdated?.();
      syncSprint();
    } else {
      // 🌟 保留解除: 保持していた progress (10, 30等) から保留前のステータスを正確に復元
      const restoredStatus = getStatusFromProgress(progress);
      const restoredProgress = STATUS_PROGRESS[restoredStatus] ?? progress;
      setStatus(restoredStatus);
      setProgress(restoredProgress);
      await supabase!.from("sprint_tickets").update({ status: restoredStatus, progress: restoredProgress }).eq("id", ticket.id);
      recordMilestoneIfParent(restoredStatus);
      const newLabel = statusLabelOf(restoredStatus);
      await addComment(`<p>${HOLD_END_MARKER}（ステータスを「${newLabel}」に戻しました）</p>`, "status_change", [], restoredStatus);
      onUpdated?.();
      syncSprint();
    }
  };

  // 🌟 モーダルで「OK（取下する）」が押されたときの実処理
  const executeWithdraw = async () => {
    if (!ticket || !isSupabaseEnabled) return;
    setIsWithdrawLoading(true);
    try {
      const newStatus: TicketStatus = "withdrawn";
      setStatus(newStatus);
      // 🌟 progress はリセットせずそのままDBに保持
      await supabase!.from("sprint_tickets").update({ status: newStatus }).eq("id", ticket.id);
      recordMilestoneIfParent(newStatus);
      await addComment(`<p>チケットを取下げました</p>`, "status_change", [], newStatus);
      onUpdated?.();
      syncSprint();
      setShowWithdrawConfirm(false);
    } finally {
      setIsWithdrawLoading(false);
    }
  };

  const handleToggleWithdraw = async () => {
    if (!ticket || !isSupabaseEnabled) return;

    const isCurrentlyWithdrawn = status === "withdrawn";

    if (!isCurrentlyWithdrawn) {
      setShowWithdrawConfirm(true);
    } else {
      setIsWithdrawLoading(true);
      try {
        // 🌟 取下解除: 保持していた progress から取下前のステータスを正確に復元
        const restoredStatus = getStatusFromProgress(progress);
        const restoredProgress = STATUS_PROGRESS[restoredStatus] ?? progress;
        setStatus(restoredStatus);
        setProgress(restoredProgress);
        await supabase!.from("sprint_tickets").update({ status: restoredStatus, progress: restoredProgress }).eq("id", ticket.id);
        recordMilestoneIfParent(restoredStatus);
        const newLabel = statusLabelOf(restoredStatus);
        await addComment(`<p>取下げを解除し、ステータスを「${newLabel}」に戻しました</p>`, "status_change", [], restoredStatus);
        onUpdated?.();
        syncSprint();
      } finally {
        setIsWithdrawLoading(false);
      }
    }
  };

  // ── 未着手に戻す（BRU25-003） ──────────────────────────────
  // ステータスを未着手に戻し、着手してから記録された実績（各工程の日時・実績工数・内訳・動作確認・
  // 担当ごとの実績の修正値）を消す。コメント・PR・添付・担当者・レビュアー・予定は残す。
  // 保留時間（holdHours.ts）は着手日時より後の記録だけを数えるので、再着手すれば古い保留の記録は混ざらない。
  const [resetConfirm, setResetConfirm] = useState<null | { childIds: string[] }>(null);
  const resettingRef = useRef(false);

  /** 押したとき。子に戻せないもの（対応完了・保留中・取下）があれば理由を出して終わる */
  const handleResetToTodo = () => {
    if (!ticket) return;
    // 子の読み込み前に押されると、子を残して親だけ戻してしまうので待ってもらう
    if (!ticket.parentId && !childTicketsLoaded) { showAlert("子チケットを読み込み中です。少し待ってからもう一度押してください", "お待ちください"); return; }
    const blocked = childTickets.filter(c => ["closed", "done", "released", "on-hold", "withdrawn"].includes(c.status));
    if (blocked.length > 0) {
      const label = (s: string) => (s === "on-hold" ? "保留中" : s === "withdrawn" ? "取下" : "対応完了");
      showAlert(`子チケット ${blocked.map(c => `${c.wbs}（${label(c.status)}）`).join("・")} があるため、未着手に戻せません`, "戻せません");
      return;
    }
    setResetConfirm({ childIds: childTickets.map(c => c.id) });
  };

  /**
   * 列が無い（SQL 未適用の）環境でも更新全体を落とさないよう、
   * 「列が無い」と返された列だけを外して送り直す（closed_at などは環境によって無い。BRU21-002 の前例）
   */
  const updateTicketDroppingMissing = async (id: string, patch: Record<string, unknown>) => {
    let body = { ...patch };
    for (let i = 0; i < 5; i++) {
      const { error } = await supabase!.from("sprint_tickets").update(body).eq("id", id);
      if (!error) return null;
      if (!/column/i.test(error.message)) return error.message;
      const missing = Object.keys(body).find(k => k !== "status" && k !== "progress" && error.message.includes(k));
      if (!missing) return error.message;
      const { [missing]: _drop, ...rest } = body;
      body = rest;
    }
    return "更新に失敗しました";
  };

  const executeResetToTodo = async (childIds: string[]) => {
    if (!ticket || !isSupabaseEnabled) return;
    if (resettingRef.current) return; // BUG-05
    resettingRef.current = true;
    try {
      const patch: Record<string, unknown> = {
        status: "todo", progress: 0,
        started_at: null, review_requested_at: null, review_approved_at: null,
        stg_completed_at: null, uat_completed_at: null, released_at: null, closed_at: null,
        actual_work_hours: null, actual_work_hours_breakdown: null, is_operation_verified: false,
      };
      const marker = "<p>未着手に戻しました（実績をクリアしました）</p>";

      // 子を先に戻し、親は最後に戻す。途中で失敗しても親はそのままなので、もう一度押せば残りを戻せる
      const done: string[] = [];
      for (const id of [...childIds, ticket.id]) {
        const err = await updateTicketDroppingMissing(id, patch);
        if (err) {
          const doneWbs = childTickets.filter(c => done.includes(c.id)).map(c => c.wbs);
          showAlert(
            `未着手に戻せませんでした: ${err}`
            + (doneWbs.length > 0 ? `\n子チケット ${doneWbs.join("・")} は戻しました。もう一度「未着手に戻す」を押すと、残りを戻せます。` : ""),
            "エラー",
          );
          void loadChildTickets(ticket.id);
          onUpdated?.();
          return;
        }
        done.push(id);
      }

      // 担当ごとの実績の修正値。列・テーブルが無い環境では何もしない
      const { error: asgError } = await supabase!.from("ticket_assignments")
        .update({ hours_override: null }).in("ticket_id", done);
      if (asgError) console.warn("[reset-to-todo] ticket_assignments:", asgError.message);

      // コメント欄の記録（子をまとめて戻したときは子それぞれにも残す）
      if (childIds.length > 0) {
        const base = Date.now();
        const { error: cErr } = await supabase!.from("ticket_comments").insert(childIds.map((id, i) => ({
          id: `CMT-${base}-${i}-${Math.random().toString(36).slice(2, 6)}`, ticket_id: id, user_name: userName,
          content: marker, ticket_status: "todo", comment_type: "status_change", images: [],
        })));
        if (cErr) console.error("[reset-to-todo] child comments:", cErr.message);
      }
      await addComment(marker, "status_change", [], "todo");

      setStatus("todo");
      setProgress(0);
      setActualWorkHours(null);
      setIsOperationVerified(false);
      await reloadTicketFields(ticket.id);
      await loadChildTickets(ticket.id);
      onUpdated?.();
      syncSprint();
    } finally {
      resettingRef.current = false;
    }
  };

  // 子チケット本体を「対応中」に開始する実処理
  const startChildSelf = async () => {
    if (!ticket) return;
    const newStatus: TicketStatus = "in-progress";
    const p = STATUS_PROGRESS[newStatus];
    setStatus(newStatus);
    setProgress(p);
    if (isSupabaseEnabled) {
      // 子チケットの着手時刻を記録（対応完了時に稼働時間を算出するため・BRU5-028）
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: p, started_at: new Date().toISOString() }).eq("id", ticket.id);
    }
    await addComment(`<p>着手開始しました</p>`, "status_change", [], newStatus);
    onUpdated?.();
    syncSprint();
  };

  // 🌟 追加(BRU4-059): 子チケット着手に伴い、裏で親チケットも「対応中」に開始する実処理
  const startParentTicket = async () => {
    const parent = breadcrumbParentTicket;
    if (!parent) return;
    const newStatus: TicketStatus = "in-progress";
    const p = STATUS_PROGRESS[newStatus];
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: p }).eq("id", parent.id);
      // 親チケット側にもステータス変更コメントを残し、履歴を子チケットと一致させる
      await supabase!.from("ticket_comments").insert({
        id: `CMT-${Date.now()}`, ticket_id: parent.id, user_name: userName,
        content: `<p>子チケット着手に伴い、ステータスを「対応中」に変更しました</p>`,
        ticket_status: newStatus, comment_type: "status_change", images: [],
      });
    }
    recordMilestoneFromTicketStatus(parent.id, newStatus);
    // ローカルの親情報も開始済みへ更新（同一セッションで再度ダイアログが出ないように）
    setBreadcrumbParentTicket({ ...parent, status: newStatus, progress: p });
    onUpdated?.();
    syncSprint();
  };

  // 🌟 修正(BRU4-059): 親が未開始(todo)なら「親も開始しますか？」の確認を挟む
  const handleChildStart = async () => {
    if (!ticket) return;
    const parent = breadcrumbParentTicket;
    if (parent && parent.status === "todo") {
      setShowParentStartConfirm(true);
      return;
    }
    // 親が既に開始済み（またはparent情報未取得）の場合は従来通りそのまま着手
    await startChildSelf();
  };

  // 🌟 追加(BRU4-059): 確認ダイアログで「親も開始する」を選んだ時の処理
  const handleConfirmParentStart = async () => {
    // 子チケットの画面に戻った状態で子を開始済みにし、裏で親も開始する
    await startChildSelf();
    await startParentTicket();
  };

  const handleChildComplete = async () => {
    if (!ticket) return;
    const newStatus: TicketStatus = "closed";
    const p = STATUS_PROGRESS[newStatus];
    setStatus(newStatus);
    setProgress(p);
    if (isSupabaseEnabled) {
      // 着手時刻を取得し、着手→完了の稼働時間(営業時間ベース)を実績工数として保存（BRU5-028）。
      // すでに実績が手入力されている場合は上書きしない。
      const { data: row } = await supabase!.from("sprint_tickets").select("started_at, actual_work_hours").eq("id", ticket.id).single();
      // 🌟 追加(BRU11-020): 子チケットの完了日時を記録する。
      //   recordMilestoneFromTicketStatus は呼ばない（closed → released_at にマップされ、
      //   通っていないレビュー・STG等の工程まで一括スタンプして実績列を壊すため。BRU9-042 参照）。
      //   ここで書くのは released_at 1本だけなので、その副作用は起きない。
      const patch: Record<string, unknown> = { status: newStatus, progress: p, released_at: new Date().toISOString() };
      if (row?.actual_work_hours == null && row?.started_at) {
        const startedMs = new Date(row.started_at).getTime();
        const nowMs = Date.now();
        // 着手から1分以上経過した場合のみ計測（誤操作・即完了は計測しない）
        if (nowMs - startedMs >= 60_000) {
          // 🌟 追加(BRU9-042): 保留していた間は稼働していないため実績工数から差し引く。
          //   画面上の comments ステートは他ユーザーの操作を取りこぼす可能性があるためDBから取り直す。
          const { data: holdComments } = await supabase!
            .from("ticket_comments")
            .select("content, created_at, comment_type")
            .eq("ticket_id", ticket.id)
            .order("created_at");
          const holdHours = calcHoldHours(holdComments ?? [], startedMs, nowMs);
          const workedHours = calcWorkingHours(startedMs, nowMs) - holdHours;
          patch.actual_work_hours = Math.max(0, Math.round(workedHours * 10) / 10);
        }
      }
      await supabase!.from("sprint_tickets").update(patch).eq("id", ticket.id);
    }
    await addComment(`<p>対応完了しました</p>`, "status_change", [], newStatus);
    onUpdated?.();
    syncSprint();
  };

  const handleSaveActualWorkHours = async (hours: number, segmentHours?: string[], assigneeHours?: AssigneeHoursState | null) => {
    if (!ticket || !isSupabaseEnabled) return;
    // 工程別の内訳を専用カラムへ保存し、実績モニタ／修正モーダルで入力値を100%再現できるようにする
    const patch: Record<string, unknown> = { actual_work_hours: hours };
    if (segmentHours) patch.actual_work_hours_breakdown = segmentHours.map(v => v === "" ? "0" : v);
    await supabase!.from("sprint_tickets").update(patch).eq("id", ticket.id);
    // 担当者別の取り分は担当区間（ticket_assignments）側に書く。
    // ここを書かないと、入力した実績が現担当のものとしてだけ集計されてしまう。
    if (assigneeHours) {
      await saveAssigneeHours(ticket.id, assigneeHours.hours, assigneeHours.segments, assigneeHours.ticket, comments);
    }
    setActualWorkHours(hours);
    setShowHoursInputMode(false);
    setIsEditingActualHours(false); // 🌟 追加：保存が完了したら自動的に修正モードを終了してロックする
    onUpdated?.();
  };

  const handleAddToReleaseNotes = () => {
    if (!ticket) return;
    const newStatus: TicketStatus = "waiting-release";
    const p = STATUS_PROGRESS[newStatus];
    const now = new Date().toISOString();

    // UIを即座に更新してアニメーションを表示
    setStatus(newStatus);
    setProgress(p);
    setCompletionSegmentHours(withChildHours(computeRawSegments({ ...ticket, releasedAt: now })));
    setShowCompletionOverlay(true);
    // ここから先はPRの紐付けが必須。関連PRを強調し、未紐付けのまま閉じさせない
    setPrGuide(true);

    // DB操作をバックグラウンドで実行
    void (async () => {
      if (isSupabaseEnabled) {
        await supabase!.from("sprint_tickets").update({
          status: newStatus,
          progress: p,
          release_date: isReleaseDateUndecided ? null : (releaseDate || null),
          is_release_date_undecided: isReleaseDateUndecided,
        }).eq("id", ticket.id);
      }
      await recordMilestoneFromTicketStatus(ticket.id, newStatus);
      // マイルストーン記録後にDB実データを取得して工数表示を正確に補正する。
      // 高速クリック時は ticket プロップのタイムスタンプが古い（null のまま）ことがあるため、
      // ここで最新値を読み直して CompletionOverlay の入力欄を正しく初期化する。
      const milestones = await fetchMilestones(ticket.id);
      if (milestones) {
        const releasedAt = milestones.releasedAt || now;
        setCompletionSegmentHours(withChildHours(computeRawSegments({ ...milestones, releasedAt })));
      }
      const dateStr = isReleaseDateUndecided ? "（リリース日未定）" : releaseDate ? `（リリース予定日: ${releaseDate.replace(/-/g, "/")}）` : "";
      await addComment(`<p>対応完了してリリースノートに追加しました${dateStr}</p>`, "status_change", [], newStatus as TicketStatus);
      // PR不要でリリース日が今日以前なら、その場でクローズにする（KAIZEN2611-006）
      await closeWaivedIfDueHere({
        status: newStatus, prLinkWaived, releaseDate: isReleaseDateUndecided ? null : (releaseDate || null),
        isReleaseDateUndecided,
      });
      syncSprint();
    })();
  };

  /**
   * PR不要・リリース待ち・リリース日が日本時間の今日以前なら、その場でクローズにする（KAIZEN2611-006）。
   * リリース日の保存・リリースノートへの追加・PR不要のチェックのあとに呼ぶ。判定は releaseAutoClose.ts と共通。
   * 渡すのは保存した直後の値（state はまだ前の値のことがあるため）
   */
  const closeWaivedIfDueHere = async (next: WaivedReleaseTarget) => {
    if (!ticket || ticket.parentId) return;
    if (!isWaivedReleaseDue(next)) return;
    const r = await closeAsReleased(ticket.id, { expectStatus: "waiting-release" });
    if (!r.ok) return;
    setStatus("released");
    setProgress(100);
    await addComment(waivedReleaseHistoryHtml(next.releaseDate as string), "status_change", [], "released");
    onUpdated?.();
    syncSprint();
  };

  const handleSaveReleaseDate = async (newDate: string) => {
    if (!ticket) return;
    setReleaseDate(newDate);
    setIsReleaseDateUndecided(false);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({
        release_date: newDate || null,
        is_release_date_undecided: false,
      }).eq("id", ticket.id);
    }
    onUpdated?.();
    await closeWaivedIfDueHere({ status, prLinkWaived, releaseDate: newDate || null, isReleaseDateUndecided: false });
  };

  /**
   * 「リリース不要（作業のみ）」のチェック（KAIZEN2611-006）。
   * 付けるとその場で親チケットをクローズにする（段階に関係なく。確認は呼ぶ前に済ませる）。
   * 外してもステータスはクローズのまま戻さない（チェックの記録だけ外す）。
   */
  const handleSetReleaseNotRequired = async (checked: boolean) => {
    if (!ticket || ticket.parentId || !isSupabaseEnabled) return;
    if (releaseNotRequiredBusyRef.current) return;
    releaseNotRequiredBusyRef.current = true;
    setReleaseNotRequiredSaving(true);
    try {
      if (!checked) {
        const { error } = await supabase!.from("sprint_tickets").update({ release_not_required: false }).eq("id", ticket.id);
        // 列が無い（マイグレーション未適用）ときに黙って効かないと原因が分からない
        if (error) { showAlert("設定を保存できませんでした"); return; }
        setReleaseNotRequired(false);
        await addComment("<p>リリース不要（作業のみ）のチェックを外しました（ステータスはクローズのままです）</p>", "status_change", [], status as TicketStatus);
        onUpdated?.();
        return;
      }
      // 子チケットが終わっていなければ、画面からクローズにするときと同じ確認で止める。
      // 段階を飛ばしてクローズにするので、一番厳しい「対応完了」の条件で確かめる
      const validErr = validateParentStatusChange("done", childTickets);
      if (validErr) { showAlert(validErr, "変更できません"); return; }
      const r = await closeAsReleased(ticket.id, { expectStatus: status, extra: { release_not_required: true } });
      if (!r.ok) {
        showAlert(r.error ? "設定を保存できませんでした" : "ステータスが直前に変更されたため、クローズにしませんでした。開き直してからもう一度お試しください");
        return;
      }
      setReleaseNotRequired(true);
      setStatus("released");
      setProgress(100);
      await addComment("<p>リリース不要（作業のみ）のため、ステータスを「クローズ」に変更しました</p>", "status_change", [], "released");
      onUpdated?.();
      syncSprint();
    } finally {
      releaseNotRequiredBusyRef.current = false;
      setReleaseNotRequiredSaving(false);
    }
  };

  const handleSetReleaseDateUndecided = async () => {
    if (!ticket) return;
    setReleaseDate("");
    setIsReleaseDateUndecided(true);
    setShowChangeDatePicker(false);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({
        release_date: null,
        is_release_date_undecided: true,
      }).eq("id", ticket.id);
    }
    await addComment(`<p>リリース日を未定に変更しました</p>`, "status_change", []);
    onUpdated?.();
  };

  // ENHA2-034: 組織のスキルマスタを読む（自動アサインのモーダルで使う）
  useEffect(() => {
    if (!userOrgId) return;
    fetchSkills(userOrgId).then(setSkills).catch(() => setSkills([]));
  }, [userOrgId]);

  // ENHA2-034: モーダルで選んだ必要スキル・開発規模をこのチケットに保存する
  //（②レコメンドの学習材料としてDBに残す）
  const persistTicketSkills = async (req: RequiredSkill[], scale: string | null) => {
    if (!ticket?.id || !isSupabaseEnabled) return;
    await save({ dev_scale: scale });
    // ★ 自動付与行(source='auto')ごと消さない ★
    //   夜間バッチがキーワードから付けた行まで消すと、次の実行でまた生えて
    //   「消したのに戻る」ように見える。人が設定した行だけを入れ替える。
    //   なお手動行が1件でもあるチケットは、バッチ側が対象外にする。
    await supabase!.from("ticket_required_skills")
      .delete().eq("ticket_id", ticket.id).eq("source", "manual");
    if (req.length > 0) {
      // 同じスキルが自動付与済みのことがあるので upsert（insert だと主キー衝突する）
      await supabase!.from("ticket_required_skills").upsert(
        req.map(r => ({ ticket_id: ticket.id, skill_id: r.skillId, importance: r.importance, source: "manual" })),
        { onConflict: "ticket_id,skill_id" },
      );
    }
  };

  /** 担当を実際に書き換えて通知を飛ばす。引継ぎダイアログを通る／通らないの両方から呼ぶ */
  const applyAssignee = async (name: string, prevAssignee: string) => {
    setAssignee(name);
    await save({ assignees: name ? [name] : [], assignee: name });
    if (name && name !== prevAssignee && isSupabaseEnabled && projectSlug && ticket) {
      supabase!.from("notifications").insert({
        user_name: name,
        type: "assign",
        title: "チケットが割り当てられました",
        body: `${ticket.wbs}: ${ticket.title}（担当: ${prevAssignee || "未割り当て"} → ${name}）`,
        ticket_id: ticket.id,
        ticket_wbs: ticket.wbs,
        ticket_title: ticket.title,
        project_slug: projectSlug,
        is_read: false,
      }).then(({ error }) => {
        if (error) console.error("[notifications] assign insert failed:", error.message, error);
      });
      fireSlackNotify({
        recipientUserNames: [name],
        projectSlug,
        title: "チケットが割り当てられました",
        body: slackTicketLink(projectSlug, ticket.wbs, ticket.title),
      });
    }
  };

  // 引継ぎダイアログを出すかどうかを決めてから担当を書き換える。
  //
  // 出すのは「すでに担当がいて、別の人に変わる」とき。未割り当てからの初アサインと
  // 同じ人の選び直しは引き継ぐものが無いので、今までどおり即時に切り替える。
  //
  // ★ 着手前（started_at が無い）でも必ず出す ★
  //   一度「実績がゼロなら出さない」条件を入れたが、それだと着手前に担当を替えたときに
  //   履歴コメントまで丸ごと残らなくなる。引継ぎの申し送りは、むしろ着手前・作業途中でこそ要る。
  const saveAssignee = async (name: string) => {
    const prevAssignee = assignee;
    if (!prevAssignee || name === prevAssignee || !ticket || !isSupabaseEnabled) {
      await applyAssignee(name, prevAssignee);
      return;
    }
    // 引き継ぎのダイアログを出すまで読み込む間、担当者の欄にぐるぐるを出す（KAIZEN202612-069）
    await withPending("assignee", () => prepareHandover(name, prevAssignee));
  };
  const prepareHandover = async (name: string, prevAssignee: string) => {
    if (!ticket) return;
    // ★ マイルストーンはDBから読み直す ★
    //   ticket プロップは開いたときのスナップショットで、パネル内でステータスを進めても
    //   更新されない（reloadTicketFields はフィールドの state しか直さない）。
    //   古い日時のまま按分すると、元担当の取り分がまるごと 0 になる。
    const [segments, milestones] = await Promise.all([
      fetchAssignmentSegments(ticket.id),
      fetchMilestones(ticket.id),
    ]);
    const fresh = { ...ticket, ...(milestones ?? {}), actualWorkHours };
    const totalHours = calcTicketActualHours(fresh);
    const suggested = previewCurrentShare(totalHours, segments, fresh, comments, prevAssignee);
    setPendingHandover({ prev: prevAssignee, next: name, totalHours, suggested });
  };

  /**
   * 引継ぎの確定。順番に意味がある:
   *   ① チケットの assignee を更新 → DBトリガが前の区間を締めて新しい区間を開く
   *   ② 締まった区間へ実績の確定値と理由を書き足す（①より先に書くと対象行がまだ無い）
   *   ③ タイムラインに handover コメントを残す
   */
  const confirmHandover = async (result: HandoverResult) => {
    const pending = pendingHandover;
    if (!pending || !ticket) return;
    await applyAssignee(pending.next, pending.prev);
    await applyHandoverDetails(ticket.id, pending.prev, {
      hoursOverride: result.hoursOverride,
      note: result.note,
      handedOverBy: userName,
    });
    const confirmedHours = result.hoursOverride ?? pending.suggested;
    const toLabel = pending.next ? `<strong>@${pending.next}</strong>` : "未割り当て";
    const noteHtml = result.note
      ? `<p>理由・申し送り: ${result.note.replace(/[<>&]/g, ch => ({ "<": "&lt;", ">": "&gt;", "&": "&amp;" }[ch]!))}</p>`
      : "";
    // まだ実績が付いていないチケットで「0時間」と書くと誤解を招くので、その行ごと省く
    const hoursHtml = pending.totalHours > 0
      ? `<p>${pending.prev} さんの実績: ${Math.round(confirmedHours * 100) / 100}時間（${formatPersonDays(confirmedHours)}）</p>`
      : "";
    await addComment(
      `<p>🔁 担当を <strong>${pending.prev}</strong> から ${toLabel} に引き継ぎました</p>`
      + hoursHtml
      + noteHtml,
      "handover",
    );
    setPendingHandover(null);
    onUpdated?.();
  };

  const insertNotification = async (recipientName: string, type: string, title: string, body: string) => {
    if (!isSupabaseEnabled || !projectSlug || !ticket || !recipientName) return;
    const { error } = await supabase!.from("notifications").insert({
      user_name: recipientName,
      type,
      title,
      body,
      ticket_id: ticket.id,
      ticket_wbs: ticket.wbs,
      ticket_title: ticket.title,
      project_slug: projectSlug,
      is_read: false,
    });
    if (error) console.error("[notifications] insert failed:", error.message);
  };

  const notifyMentions = async (content: string, currentTicket: SprintTicket, context: string) => {
    if (!isSupabaseEnabled || !projectSlug) return;
    const stripped = content.replace(/<[^>]*>/g, " ");
    if (!notifiedMentionsRef.current.has(context)) notifiedMentionsRef.current.set(context, new Set());
    const alreadyNotified = notifiedMentionsRef.current.get(context)!;
    const newlyMentioned = memberNamesRef.current.filter(name =>
      name !== userName && stripped.includes(`@${name}`) && !alreadyNotified.has(name)
    );
    for (const name of newlyMentioned) {
      alreadyNotified.add(name);
      const { error } = await supabase!.from("notifications").insert({
        user_name: name,
        type: "mention",
        title: `${userName}さんにメンションされました`,
        body: `${currentTicket.wbs}: ${currentTicket.title}`,
        ticket_id: currentTicket.id,
        ticket_wbs: currentTicket.wbs,
        ticket_title: currentTicket.title,
        project_slug: projectSlug,
        is_read: false,
      });
      if (error) console.error("[notifications] mention insert failed:", error.message);
    }
    if (newlyMentioned.length > 0) {
      const mentionMessageText = content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
      const mentionTicketUrl = `${window.location.origin}/${projectSlug}/${currentTicket.wbs}`;
      fireSlackNotify({
        recipientUserNames: newlyMentioned,
        projectSlug,
        title: `${userName}さんにメンションされました`,
        body: `<${mentionTicketUrl}|${currentTicket.wbs}: ${currentTicket.title}>\n${mentionMessageText}`,
      });
    }
  };

  const addComment = async (content: string, type: CommentType = "comment", images: string[] = [], explicitStatus?: TicketStatus) => {
    if (!ticket) return;
    // ユーザー投稿コメントのみ件数制限チェック（status_change等の自動コメントは除外）
    if (type === "comment" && plan.maxCommentsPerTicket !== null) {
      const userCommentCount = comments.filter(c => c.commentType === "comment").length;
      if (userCommentCount >= plan.maxCommentsPerTicket) return;
    }
    const ts = explicitStatus ?? (status as TicketStatus);
    const row = { id: `CMT-${Date.now()}`, ticket_id: ticket.id, user_name: userName, content, ticket_status: ts, comment_type: type, images };
    if (isSupabaseEnabled) {
      const { error } = await supabase!.from("ticket_comments").insert(row);
      if (error) { console.error("comment insert failed:", error); return; }
      await loadCommentFiles(ticket.id);
      emitMine(); // 他タブの同一チケットへコメント追加/ステータス変更を即時反映
      if (type === "comment") emitCommentAckChanged(); // 一覧の「💬 未確認」を増やす（BRU25-002）
      await notifyMentions(content, ticket, buildCommentAnchor(row.id));
    } else {
      setComments(prev => [...prev, { ...row, ticketId: ticket.id, userName, ticketStatus: ts, commentType: type, createdAt: new Date().toISOString() }]);
    }
  };

  const addReply = async (parentComment: TicketComment, content: string, images: string[]) => {
    if (!ticket || !content.trim()) return;
    // 返信も1投稿としてカウント
    if (plan.maxCommentsPerTicket !== null) {
      const userCommentCount = comments.filter(c => c.commentType === "comment").length;
      if (userCommentCount >= plan.maxCommentsPerTicket) return;
    }
    const id = `CMT-${Date.now()}`;
    const row = { id, ticket_id: ticket.id, user_name: userName, content, ticket_status: (status as TicketStatus), comment_type: "comment" as CommentType, images, reply_to: parentComment.id };
    // 返信したら、返信元が未確認なら確認済みにする（BRU25-008）。返信の投稿が成功した後にだけ呼ぶ。
    // 失敗しても返信は成功として扱う（コンソールに出すだけ）
    const ackParentOnReply = async () => {
      if (!isUnackedComment(parentComment)) return;
      const r = await setCommentAck(parentComment.id, true, userName);
      if ("error" in r) { console.error("reply ack failed:", r.error); return; }
      setComments(prev => prev.map(x => x.id === parentComment.id ? { ...x, resolvedAt: r.resolvedAt, resolvedBy: r.resolvedBy } : x));
    };
    if (isSupabaseEnabled) {
      const { error } = await supabase!.from("ticket_comments").insert(row);
      if (error) { console.error("reply insert failed:", error); return; }
      await ackParentOnReply();
      await loadCommentFiles(ticket.id);
      emitMine(); // 他タブの同一チケットへ返信を即時反映
      emitCommentAckChanged(); // 一覧の「💬 未確認」を増やす（BRU25-002）
      await notifyMentions(content, ticket, buildCommentAnchor(id));
      if (parentComment.userName !== userName && projectSlug) {
        supabase!.from("notifications").insert({
          user_name: parentComment.userName, type: "comment",
          title: `${userName}さんがコメントに返信しました`,
          body: `${ticket.wbs}: ${ticket.title}`,
          ticket_id: ticket.id, ticket_wbs: ticket.wbs, ticket_title: ticket.title,
          project_slug: projectSlug, is_read: false,
        }).then(({ error: e }) => { if (e) console.error("[notifications] reply insert failed:", e.message); });
      }
    } else {
      setComments(prev => [...prev, { id, ticketId: ticket.id, userName, content, ticketStatus: (status as TicketStatus), commentType: "comment", images, createdAt: new Date().toISOString(), replyTo: parentComment.id }]);
      await ackParentOnReply();
    }
  };

  const uploadSourceFile = async (file: File, round: number): Promise<string> => {
    if (!ticket || !isSupabaseEnabled) return "";
    const path = `${ticket.id}/${round}/${Date.now()}_${file.name}`;
    const { data } = await supabase!.storage.from("ticket-files").upload(path, file, { upsert: true });
    if (!data) return "";
    const { data: urlData } = supabase!.storage.from("ticket-files").getPublicUrl(path);
    const row = { id: `SF-${Date.now()}-${Math.random().toString(36).slice(2, 5)}`, ticket_id: ticket.id, file_name: file.name, file_size: file.size, file_type: file.type, uploaded_by: userName, review_round: round, file_url: urlData.publicUrl };
    await supabase!.from("ticket_source_files").insert(row);
    return urlData.publicUrl;
  };

  const handleDate = (field: "start_date" | "due_date", v: string) => {
    const s = field === "start_date" ? v : startDate;
    const d = field === "due_date" ? v : dueDate;
    if (field === "start_date") setStartDate(v); else setDueDate(v);

    // ▼ ここから修正: 日付が存在する場合、差分日数に「+1」して8hを掛ける
    const days = s && d ? Math.max(0, Math.round((new Date(d).getTime() - new Date(s).getTime()) / 86400000) + 1) : 0;
    const h = days * 8;
    // ▲ ここまで

    setEstimatedH(h);
    save({ [field]: v || null, estimated_hours: h });
  };

  const handleReviewRequest = async () => {
    if (!reviewerName || (status !== "in-progress" && status !== "implemented" && status !== "review-done" && status !== "stg-test" && status !== "uat") || !ticket) {
      return;
    }
    const validErr = validateParentStatusChange("in-review", childTickets);
    if (validErr) { showAlert(validErr, "変更できません"); return; }
    const round = reviewRound + 1;
    const newStatus: TicketStatus = "in-review";
    const newProgress = STATUS_PROGRESS[newStatus];
    setReviewRound(round);
    setStatus(newStatus);
    setProgress(newProgress);
    if (isSupabaseEnabled) {
      const { error } = await supabase!.from("sprint_tickets").update({
        status: newStatus, progress: newProgress,
        reviewer_name: reviewerName, review_round: round,
      }).eq("id", ticket.id);
      if (error) {
        console.error("handleReviewRequest save failed:", error);
        setStatus("in-progress"); setProgress(STATUS_PROGRESS["in-progress"]); setReviewRound(round - 1);
        return;
      }
      if (ticket) recordMilestoneFromTicketStatus(ticket.id, newStatus);
    }
    for (const rf of reviewFiles) await uploadSourceFile(rf.file, round);
    setReviewFiles([]);
    const content = !isBlankRichText(reviewContent)
      ? reviewContent
      : `<p><strong>@${reviewerName}</strong> にレビュー依頼を送信しました（第${round}回）</p>`;
    await addComment(content, "review_request", reviewImages, newStatus);
    setReviewImages([]);
    await insertNotification(
      reviewerName,
      "review_request",
      `${userName}さんからレビュー依頼が届きました`,
      `${ticket.wbs}: ${ticket.title}（第${round}回）`
    );
    if (projectSlug) {
      const reviewTicketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
      fireSlackNotify({
        recipientUserNames: [reviewerName],
        projectSlug,
        title: `${userName}さんからレビュー依頼が届きました`,
        body: `${ticket.wbs}: ${ticket.title}（第${round}回）\n${reviewTicketUrl}`,
      });
    }
    setReviewContent("");
    setShowReReviewForm(false);
    onUpdated?.();
    syncSprint();
  };

  const handleRevisionRequest = async (revisionText: string = "") => {
    if (!ticket) return;
    if (userName !== reviewerName) {
      showAlert("権限エラー: 修正依頼（差戻し）は、指定されたレビュアーのみが実行できます。", "エラー");
      return;
    }
    const newStatus: TicketStatus = "in-progress";
    const newProgress = STATUS_PROGRESS[newStatus];
    setStatus(newStatus); setProgress(newProgress);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: newProgress }).eq("id", ticket.id);
    }
    const mentions = assignee ? `<strong>@${assignee}</strong>` : "";
    const content = revisionText.trim()
      ? revisionText
      : `<p>${mentions} に修正依頼を送信しました</p>`;
    await addComment(content, "revision_request", revisionImages, newStatus);
    await insertNotification(
      assignee,
      "revision_request",
      `${userName}さんから修正依頼が届きました`,
      `${ticket.wbs}: ${ticket.title}`
    );
    if (assignee && projectSlug) {
      const revisionTicketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
      fireSlackNotify({
        recipientUserNames: [assignee],
        projectSlug,
        title: `${userName}さんから修正依頼が届きました`,
        body: `${ticket.wbs}: ${ticket.title}\n${revisionTicketUrl}`,
      });
    }
    setRevisionInput("");
    setRevisionImages([]);
    onUpdated?.();
    syncSprint();
  };

  const handleReviewApproval = async (approvalText: string = "") => {
    if (!ticket) return;
    if (userName !== reviewerName) {
      showAlert("権限エラー: レビューの承認は、指定されたレビュアーのみが実行できます。", "エラー");
      return;
    }
    const newStatus: TicketStatus = "review-done";
    const newProgress = STATUS_PROGRESS[newStatus];
    setStatus(newStatus); setProgress(newProgress);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: newProgress }).eq("id", ticket.id);
    }
    if (ticket) recordMilestoneFromTicketStatus(ticket.id, newStatus);
    const defaultApproval = assignee
      ? `<p>✅ レビューを承認しました <strong>@${assignee}</strong></p>`
      : "<p>✅ レビューを承認しました</p>";
    const content = approvalText.trim() ? approvalText : defaultApproval;
    await addComment(content, "review_approved", revisionImages, newStatus);
    await insertNotification(
      assignee,
      "review_approved",
      `${userName}さんがレビューを承認しました`,
      `${ticket.wbs}: ${ticket.title}`
    );
    if (assignee && projectSlug) {
      const approvalTicketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
      fireSlackNotify({
        recipientUserNames: [assignee],
        projectSlug,
        title: `${userName}さんがレビューを承認しました`,
        body: `${ticket.wbs}: ${ticket.title}\n${approvalTicketUrl}`,
      });
    }
    setRevisionInput("");
    setRevisionImages([]);
    onUpdated?.();
    syncSprint();
  };

  const handleSkipReview = async () => {
    if (!ticket || !hasSkipReviewPermission) return;
    const newStatus: TicketStatus = "review-done";
    const p = STATUS_PROGRESS[newStatus];
    setStatus(newStatus);
    setProgress(p);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: p }).eq("id", ticket.id);
    }
    if (ticket) recordMilestoneFromTicketStatus(ticket.id, newStatus);
    const newLabel = TICKET_STATUSES.find(s => s.value === newStatus)?.label ?? newStatus;
    await addComment(`<p>レビュースキップ：ステータスを「${newLabel}」に変更しました</p>`, "status_change", [], newStatus);
    onUpdated?.();
    syncSprint();
  };

  const handleWithdrawReview = async () => {
    if (!ticket) return;
    const newStatus: TicketStatus = "in-progress";
    const newProgress = STATUS_PROGRESS[newStatus];
    setStatus(newStatus);
    setProgress(newProgress);
    if (isSupabaseEnabled) {
      await supabase!.from("sprint_tickets").update({ status: newStatus, progress: newProgress }).eq("id", ticket.id);
    }
    await addComment(
      `<p>レビュー依頼（第${reviewRound}回）を取り下げました</p>`,
      "review_withdrawn",
      [],
      newStatus
    );
    await insertNotification(
      reviewerName,
      "review_withdrawn",
      `${userName}さんがレビュー依頼を取り下げました`,
      `${ticket.wbs}: ${ticket.title}（第${reviewRound}回）`
    );
    if (reviewerName && projectSlug) {
      const ticketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
      fireSlackNotify({
        recipientUserNames: [reviewerName],
        projectSlug,
        title: `${userName}さんがレビュー依頼を取り下げました`,
        body: `${ticket.wbs}: ${ticket.title}（第${reviewRound}回）\n${ticketUrl}`,
      });
    }
    onUpdated?.();
    syncSprint();
  };

  const handleDeleteTicket = async () => {
    if (!ticket || !isSupabaseEnabled) return;
    for (const child of childTickets) {
      await supabase!.from("ticket_comments").delete().eq("ticket_id", child.id);
      await supabase!.from("ticket_source_files").delete().eq("ticket_id", child.id);
    }
    await supabase!.from("ticket_comments").delete().eq("ticket_id", ticket.id);
    await supabase!.from("ticket_source_files").delete().eq("ticket_id", ticket.id);
    // 添付ファイルはDB行がカスケードで消えても実体が残るので、先に実体ごと片付ける
    await purgeTicketAttachments([ticket.id, ...childTickets.map(c => c.id)]);
    await supabase!.from("sprint_tickets").delete().eq("id", ticket.id);
    onDeleted?.();
    onClose();
  };

  // 移動候補の取得。ダイアログを開くときと、ダイアログ内でスプリントを作成したあとに呼ぶ（BRU20-003）
  const loadMoveCandidates = async () => {
    if (!ticket || !isSupabaseEnabled || !projectId) return;

    // 🌟 修正: sprints を先に取得し、その sprint_id のリストを使って sprint_tickets を取得する
    // （sprint_tickets テーブルには project_id カラムが存在しないため）
    // 並び順はスプリント一覧と同じ（個人 > 共通 > 開始日順）。開始日が同じ／未設定でも順番が揺れないよう id を重ねる（BUG-01）
    const [{ data: ticketRow }, { data: sprintsRaw }, sprintOrder] = await Promise.all([
      supabase!.from("sprint_tickets").select("sprint_id").eq("id", ticket.id).single(),
      supabase!.from("sprints").select("*").eq("project_id", projectId).order("start_date").order("id"),
      fetchSprintOrder(projectId, userId || null),
    ]);
    const sprintsData = applySprintOrder(sprintsRaw ?? [], sprintOrder);
    setProjectSprintCount(sprintsData.length);

    const sprintIds = sprintsData.map(s => s.id);

    const { data: allTicketsData } = sprintIds.length > 0
      ? await supabase!.from("sprint_tickets").select("*").in("sprint_id", sprintIds)
      : { data: [] };

    const currentSprintId = ticketRow?.sprint_id ?? null;

    setAvailableSprints(
      sprintsData
        .filter(s => s.id !== currentSprintId)
        .map(s => {
          // 生のチケットデータをスプリントオブジェクトに結合（mappers.ts の mapSprint が要求する形）
          const rawTickets = (allTicketsData ?? []).filter(t => t.sprint_id === s.id);
          const rawSprint = { ...s, sprint_tickets: rawTickets };

          // 🌟 一覧画面と全く同じデータ変換を適用
          const mappedSprint = mapSprint(rawSprint);

          // 🌟 共通ロジックでステータスを再計算
          const computedStatus = computeSprintStatus(mappedSprint);

          return {
            id: mappedSprint.id,
            name: mappedSprint.name,
            status: computedStatus, // 計算済みのステータスをセット
            startDate: mappedSprint.startDate ?? "",
            endDate: mappedSprint.endDate ?? "",
            identifier: mappedSprint.identifier ?? null
          };
        })
    );
  };

  // 移動先の候補を読む間は、押したボタンにぐるぐるを出す（KAIZEN202612-069）
  const openMoveModal = () => withPending("move", async () => {
    if (!ticket || !isSupabaseEnabled || !projectId) return;
    await loadMoveCandidates();
    setMoveTargetSprintId(null);
    setShowMoveModal(true);
  });

  const handleMoveTicket = async () => {
    if (!ticket || !isSupabaseEnabled || !moveTargetSprintId || !projectId) return;
    setIsMoveLoading(true);
    try {
      const targetSprint = availableSprints.find(s => s.id === moveTargetSprintId);

      const [{ data: sprintRows }, { data: projectRow }] = await Promise.all([
        supabase!.from("sprints").select("id").eq("project_id", projectId),
        supabase!.from("projects").select("wbs_prefix").eq("id", projectId).single(),
      ]);

      const sprintIds = sprintRows?.map(s => s.id) ?? [];
      const wbsProjectPrefix = projectRow?.wbs_prefix ?? "T";
      const prefix = targetSprint?.identifier || wbsProjectPrefix;

      let nextNum = 1;
      if (sprintIds.length > 0) {
        const { data: maxRow } = await supabase!
          .from("sprint_tickets")
          .select("wbs")
          .in("sprint_id", sprintIds)
          .like("wbs", `${prefix}-%`)
          .not("wbs", "like", `${prefix}-%-_%`)
          .order("wbs", { ascending: false })
          .limit(1)
          .maybeSingle();
        nextNum = (parseInt(maxRow?.wbs?.slice(prefix.length + 1) ?? "0", 10) || 0) + 1;
      }
      const newWbs = `${prefix}-${String(nextNum).padStart(3, "0")}`;
      const oldWbs = ticket.wbs;

      await supabase!
        .from("sprint_tickets")
        .update({ sprint_id: moveTargetSprintId, wbs: newWbs })
        .eq("id", ticket.id);

      if (!ticket.parentId) {
        const { data: children } = await supabase!
          .from("sprint_tickets")
          .select("id, wbs")
          .eq("parent_id", ticket.id);
        if (children && children.length > 0) {
          await Promise.all(
            children.map(child => {
              const childSuffix = child.wbs.slice(oldWbs.length);
              return supabase!
                .from("sprint_tickets")
                .update({ sprint_id: moveTargetSprintId, wbs: `${newWbs}${childSuffix}` })
                .eq("id", child.id);
            })
          );
        }
      }

      // 🌟 BRU10-077: 移動先で強調表示するには一覧の再読み込み完了を待つ必要があるため await する
      await onUpdated?.();
      setShowMoveModal(false);
      onMoved?.(newWbs, moveTargetSprintId);
      onClose();
    } finally {
      setIsMoveLoading(false);
    }
  };

  // BRU25-005 親を変更したあと。元・移した先のスプリントの完了判定を更新し、
  // 一覧を読み直してから、スプリント移動と同じく移した先の行を強調表示してパネルを閉じる
  const handleReparented = async (r: { newWbs: string; targetSprintId: string; oldSprintId: string }) => {
    setShowReparent(false);
    for (const sid of Array.from(new Set([r.oldSprintId, r.targetSprintId]))) {
      void syncSprintStatusInDb(sid);
      void syncProjectStatusBySprintId(sid);
    }
    await onUpdated?.();
    onMoved?.(r.newWbs, r.targetSprintId);
    onClose();
  };

  const handleAddComment = async () => {
    if (postingCommentRef.current) return; // 連打ガード：送信が終わるまで2回目以降は捨てる
    if (isBlankRichText(commentText) || !ticket) return;
    postingCommentRef.current = true;
    setIsPostingComment(true);
    try {
      await addComment(commentText, "comment", commentImages);
      setCommentText("");
      setCommentImages([]);
    } finally {
      postingCommentRef.current = false;
      setIsPostingComment(false);
    }
  };

  // 押して待っている操作（"del:コメントのID" など）。押したボタンにぐるぐるを出す（KAIZEN202612-069）。
  // BUG-05: 同じ操作は ref でガードし、待つ間はもう一度送らない
  const [pendingKeys, setPendingKeys] = useState<ReadonlySet<string>>(new Set());
  const pendingKeysRef = useRef<Set<string>>(new Set());
  const isPending = (key: string) => pendingKeys.has(key);
  const withPending = async (key: string, fn: () => Promise<void>) => {
    if (pendingKeysRef.current.has(key)) return;
    pendingKeysRef.current.add(key);
    setPendingKeys(new Set(pendingKeysRef.current));
    try { await fn(); } finally {
      pendingKeysRef.current.delete(key);
      setPendingKeys(new Set(pendingKeysRef.current));
    }
  };

  // コメント・返信・レビューの欄で、アップロードしている画像の数（欄ごと）。画像の欄の横に「アップロードしています」を出す（KAIZEN202612-069）
  const [commentUploads, setCommentUploads] = useState<Record<string, number>>({});
  const bumpCommentUpload = (slot: string, d: number) => setCommentUploads(m => ({ ...m, [slot]: Math.max(0, (m[slot] ?? 0) + d) }));
  const uploadCommentImage = async (f: Blob, slot: string) => {
    if (!ticket) return "";
    bumpCommentUpload(slot, 1);
    try { return await uploadImageToStorage(f, `tickets/${ticket.id}/comments`); } finally { bumpCommentUpload(slot, -1); }
  };
  const commentUploadNote = (slot: string) => (commentUploads[slot] ?? 0) > 0 ? <UploadingNote count={commentUploads[slot]} /> : null;

  const handleDeleteComment = (id: string) => withPending(`del:${id}`, async () => {
    if (isSupabaseEnabled) await supabase!.from("ticket_comments").delete().eq("id", id);
    setComments(prev => prev.filter(c => c.id !== id));
    emitCommentAckChanged(); // 未確認のコメントを消したら、一覧の件数も減らす（BRU25-002）
  });

  // コメントの「確認済み」チェックの切り替え（BRU25-002）。誰でも付け外しできる。
  // BUG-05: コメントごとに ref でガードする（同じレンダーで2回押されても1回だけ送る）
  const ackBusyRef = useRef<Set<string>>(new Set());
  const toggleCommentAck = async (c: TicketComment) => {
    if (ackBusyRef.current.has(c.id)) return;
    ackBusyRef.current.add(c.id);
    setPendingKeys(prev => new Set(prev).add(`ack:${c.id}`));
    try {
      const r = await setCommentAck(c.id, c.resolvedAt === null, userName);
      if ("error" in r) { showAlert(`確認済みの切り替えに失敗しました: ${r.error}`, "エラー"); return; }
      setComments(prev => prev.map(x => x.id === c.id ? { ...x, resolvedAt: r.resolvedAt, resolvedBy: r.resolvedBy } : x));
      emitMine(); // 他タブの同一チケットへ反映
    } finally {
      ackBusyRef.current.delete(c.id);
      setPendingKeys(prev => { const n = new Set(prev); n.delete(`ack:${c.id}`); return n; });
    }
  };

  const handleEditComment = (c: TicketComment) => { setEditingId(c.id); setEditContent(c.content); setEditImages(c.images ?? []); };
  const handleSaveEdit = (id: string) => withPending(`edit:${id}`, async () => {
    if (isSupabaseEnabled) await supabase!.from("ticket_comments").update({ content: editContent, images: editImages }).eq("id", id);
    setComments(prev => prev.map(c => c.id === id ? { ...c, content: editContent, images: editImages } : c));
    setEditingId(null);
    setEditImages([]);
  });

  // 返信の確定（⌘/Ctrl + Enter と「返信」ボタンの共通経路）。
  // 返信欄は通常フロー／レビューフローの2箇所で描画されるので共通化する
  const submitReply = (parent: TicketComment) => {
    if (postingReplyRef.current) return; // 連打ガード
    if (isBlankRichText(replyText)) return;
    postingReplyRef.current = true;
    setIsPostingReply(true);
    void (async () => {
      try {
        await addReply(parent, replyText, replyImages);
        setReplyingToId(null); setReplyText(""); setReplyImages([]);
      } finally {
        postingReplyRef.current = false;
        setIsPostingReply(false);
      }
    })();
  };

  const handleDeleteSourceFile = (id: string) => withPending(`src:${id}`, async () => {
    if (isSupabaseEnabled) await supabase!.from("ticket_source_files").delete().eq("id", id);
    setSourceFiles(prev => prev.filter(f => f.id !== id));
  });

  // バックログへ戻すダイアログ。移したあとの一覧の読み直しでチケットが消え（ticket が null になっ）ても、
  // 「移動しました」を出し続けるため、パネルの中身とは別に出す（BRU24-004）
  const moveToBacklogDialog = moveToBacklogIds && projectId ? (
    <MoveToBacklogDialog
      ticketIds={moveToBacklogIds}
      projectId={projectId}
      projectSlug={projectSlug}
      onMoved={() => { movedToBacklogRef.current = true; return onUpdated?.(); }}
      onClose={() => {
        setMoveToBacklogIds(null);
        // 移動したチケットはもう無いので、パネルも閉じる
        if (movedToBacklogRef.current) { onDeleted?.(); onClose(); }
      }}
    />
  ) : null;

  if (!ticket) return moveToBacklogDialog;

  const todayStr = new Date().toISOString().split("T")[0];
  const isOverdue = status !== "done" && status !== "closed" && status !== "waiting-release" && status !== "released" && !!dueDate && dueDate < todayStr;
  const pm = priorityMeta[priority];
  const smeta = detailStatusMeta(status);

  const filesByRound = sourceFiles.reduce<Record<number, TicketSourceFile[]>>((acc, f) => {
    (acc[f.reviewRound] = acc[f.reviewRound] || []).push(f); return acc;
  }, {});
  const actionBtn = ACTION_BUTTONS[status as TicketStatus] ?? null;

  const isAssignee = !assignee || assignee === userName;
  // 🌟 追加(BRU9-042): 保留・取下を子チケットにも開放する。
  //   終端ステータスは親が released（リリース済み）、子は closed（対応完了）と異なるため切り替える。
  //   すでに保留/取下中(progress < 0)のときは、解除できるよう終端でも必ずボタンを出す。
  const isChildTicket = !!ticket.parentId;
  const isTerminalForHold = isChildTicket ? status === "closed" : status === "released";
  const canToggleHold = canEdit && isAssignee && (status === "on-hold" || status === "withdrawn" || !isTerminalForHold);
  const reviewRequestComments = comments.filter(c => c.commentType === "review_request");
  const hasBeenApproved = comments.some(c => c.commentType === "review_approved");
  const isSelfReview = !!reviewerName && userName === reviewerName && isAssignee;
  const canSendReview = !!reviewerName && isAssignee && (
    status === "in-progress" || status === "implemented" ||
    (showReReviewForm && (status === "review-done" || status === "stg-test" || status === "uat"))
  );
  const canWithdrawReview = status === "in-review" && isAssignee;

  const canReview = !!reviewerName && userName === reviewerName;

  const latestReviewReqId = [...comments].reverse().find(c => c.commentType === "review_request")?.id ?? null;
  const roundOutcomes = reviewRequestComments.map((reqComment, idx) => {
    const reqIdx = comments.findIndex(c => c.id === reqComment.id);
    const nextReqIdx = idx + 1 < reviewRequestComments.length
      ? comments.findIndex(c => c.id === reviewRequestComments[idx + 1].id)
      : comments.length;
    const between = comments.slice(reqIdx + 1, nextReqIdx);
    if (between.some(c => c.commentType === "review_approved")) return "approved" as const;
    if (between.some(c => c.commentType === "revision_request")) return "revision" as const;
    if (between.some(c => c.commentType === "review_withdrawn")) return "withdrawn" as const;
    return "pending" as const;
  });

  const assigneeLabel = assignee || "未割り当て";

  const repliesByParent = new Map<string, TicketComment[]>();
  const topLevelComments: TicketComment[] = [];
  const commentIdSet = new Set(comments.map(c => c.id));
  for (const c of comments) {
    if (c.replyTo && commentIdSet.has(c.replyTo)) {
      repliesByParent.set(c.replyTo, [...(repliesByParent.get(c.replyTo) ?? []), c]);
    } else {
      topLevelComments.push(c);
    }
  }

  // ── コメントの「確認済み」チェック（BRU25-002） ──
  // 表示順（親 → その返信）で並べ、最初の未確認のコメントへ移動できるようにする
  // 件数・オレンジの枠・「☐ 確認済みにする」は、ログイン中の人宛ての未確認のコメントだけに出す（BRU25-010）
  const unackedInOrder = topLevelComments
    .flatMap(c => [c, ...(repliesByParent.get(c.id) ?? [])])
    .filter(c => isUnackedForMe(c, userName));
  const jumpToFirstUnacked = () => {
    const first = unackedInOrder[0];
    const el = first ? document.getElementById(`panel-comment-${first.id}`) : null;
    if (el) pointToComment(el);
  };
  /** 自分宛ての未確認はオレンジの枠 */
  const ackBorder = (c: TicketComment, normal: string) => (isUnackedForMe(c, userName) ? "1.5px solid #F97316" : normal);
  const renderAckToggle = (c: TicketComment) => {
    if (!isAckTarget(c)) return null;
    if (isUnackedComment(c)) {
      // 自分宛てではない未確認のコメントには何も出さない（BRU25-010）
      if (!isUnackedForMe(c, userName)) return null;
      return (
        <button onClick={() => void toggleCommentAck(c)} title="このコメントを確認済みにする" disabled={isPending(`ack:${c.id}`)}
          style={{ padding: "2px 8px", borderRadius: 6, border: "1px solid rgba(249,115,22,0.45)", background: "#FFF7ED", color: "#C2410C", fontSize: 10, fontWeight: 700, cursor: isPending(`ack:${c.id}`) ? "progress" : "pointer", whiteSpace: "nowrap" as const }}>
          ☐ 確認済みにする{isPending(`ack:${c.id}`) && <BtnSpinner size={10} />}
        </button>
      );
    }
    const who = c.resolvedBy === LEGACY_RESOLVED_BY
      ? "既存のコメント"
      : [c.resolvedBy, c.resolvedAt ? formatTs(c.resolvedAt) : ""].filter(Boolean).join("・");
    return (
      <button onClick={() => void toggleCommentAck(c)} title="チェックを外して未確認に戻す" disabled={isPending(`ack:${c.id}`)}
        style={{ padding: "2px 6px", borderRadius: 6, border: "none", background: "transparent", color: "#059669", fontSize: 10, fontWeight: 600, cursor: isPending(`ack:${c.id}`) ? "progress" : "pointer", whiteSpace: "nowrap" as const }}>
        ✓ 確認済み{who ? `（${who}）` : ""}{isPending(`ack:${c.id}`) && <BtnSpinner size={10} />}
      </button>
    );
  };

  return (
    <>
      {showMonitor && ticket && (
        <ProjectMonitor
          ticketId={ticket.id}
          subtitle={title}
          onClose={() => setShowMonitor(false)}
        />
      )}
      {pendingHandover && (
        <HandoverDialog
          prevAssignee={pendingHandover.prev}
          nextAssignee={pendingHandover.next}
          totalHours={pendingHandover.totalHours}
          suggestedHours={pendingHandover.suggested}
          onConfirm={confirmHandover}
          onClose={() => setPendingHandover(null)}
        />
      )}
      {showDeleteConfirm && (
        <ConfirmDialog
          message={childTickets.length > 0
            ? `「${title}」を削除しますか？\n子チケットが${childTickets.length}件あります。子チケットも全て削除されます。`
            : `「${title}」を削除しますか？`}
          zIndex={320}
          onConfirm={handleDeleteTicket}
          onClose={() => setShowDeleteConfirm(false)}
        />
      )}
      {/* 🌟 追加: 取下確認用のオリジナルUIモーダル */}
      {showWithdrawConfirm && (
        <ConfirmDialog
          title="取下の確認"
          message={`このチケットを取下げますか？\nこれまでの実績は維持されたまま、以降の集計はストップします`}
          confirmLabel="取下する"
          confirmColor="#059669"
          hasWarningText={false}
          zIndex={320}
          onConfirm={executeWithdraw}
          onClose={() => setShowWithdrawConfirm(false)}
        />
      )}
      {/* 未着手に戻すの確認（BRU25-003）。子を持つ親は「子チケットも同時に戻しますか？」 */}
      {resetConfirm && (
        <ConfirmDialog
          title="未着手に戻す"
          message={resetConfirm.childIds.length > 0
            ? `子チケットも同時に戻しますか？（${resetConfirm.childIds.length}件）\n親と子のステータスを未着手に戻し、実績（着手日・各工程の日時・実績工数）を消します。元に戻せません`
            : "ステータスを未着手に戻し、実績（着手日・各工程の日時・実績工数）を消します。元に戻せません"}
          confirmLabel={resetConfirm.childIds.length > 0 ? "はい" : "戻す"}
          cancelLabel={resetConfirm.childIds.length > 0 ? "いいえ" : "キャンセル"}
          confirmColor="#D97706"
          hasWarningText={false}
          zIndex={320}
          onConfirm={() => executeResetToTodo(resetConfirm.childIds)}
          onClose={() => setResetConfirm(null)}
        />
      )}
      {/* 🌟 追加(BRU4-059): 親未開始の子チケット着手時に、親も開始するか確認するモーダル */}
      {showParentStartConfirm && (
        <ConfirmDialog
          title="親チケットの開始確認"
          message={breadcrumbParentTicket
            ? `親チケット「${breadcrumbParentTicket.wbs} ${breadcrumbParentTicket.title}」がまだ開始されていません。\n親チケットのステータスも「対応中」に開始しますか？`
            : `親チケットのステータスも「対応中」に開始しますか？`}
          confirmLabel="親も開始して着手する"
          confirmColor="#D97706"
          hasWarningText={false}
          zIndex={320}
          onConfirm={handleConfirmParentStart}
          onClose={() => setShowParentStartConfirm(false)}
        />
      )}
      {/* リリースノート追加後、PRを紐付けないまま閉じようとしたときの離脱確認 */}
      {showPrLeaveConfirm && ticket && (
        <PrLinkLeaveDialog
          wbs={ticket.wbs}
          title={title}
          onCancel={() => setShowPrLeaveConfirm(false)}
          onLink={() => {
            setShowPrLeaveConfirm(false);
            prSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
          }}
          onWaive={async () => {
            if (isSupabaseEnabled) {
              const { error } = await supabase!.from("sprint_tickets").update({ pr_link_waived: true }).eq("id", ticket.id);
              // 列が無い（マイグレーション未適用）ときに黙って閉じると、次に開いてもまた案内が出る
              if (error) { showAlert("設定を保存できませんでした"); return; }
            }
            setPrLinkWaived(true);
            onUpdated?.();
            // リリース待ちでリリース日が今日以前なら、PR不要にした時点でクローズにする（KAIZEN2611-006）
            await closeWaivedIfDueHere({ status, prLinkWaived: true, releaseDate: releaseDate || null, isReleaseDateUndecided });
            leaveWithoutPrLink();
          }}
          onLeave={leaveWithoutPrLink}
        />
      )}
      {pendingReleaseDate !== null && (
        <ConfirmDialog
          title="リリース日変更の確認"
          message={`${pendingReleaseDate.replace(/-/g, "/")} にリリース日を変更しますか？`}
          confirmLabel="変更する"
          confirmColor="#7C3AED"
          hasWarningText={false}
          zIndex={320}
          onConfirm={async () => { await handleSaveReleaseDate(pendingReleaseDate); setPendingReleaseDate(null); }}
          onClose={() => setPendingReleaseDate(null)}
        />
      )}
      {showReleaseNotRequiredConfirm && (
        <ConfirmDialog
          title="リリース不要にする"
          message="クローズにします。よろしいですか？（リリースノートには表示されません）"
          confirmLabel="クローズにする"
          confirmColor="#059669"
          hasWarningText={false}
          zIndex={320}
          onConfirm={async () => { setShowReleaseNotRequiredConfirm(false); await handleSetReleaseNotRequired(true); }}
          onClose={() => setShowReleaseNotRequiredConfirm(false)}
        />
      )}
      {showUndecidedConfirm && (
        <ConfirmDialog
          title="リリース日未定にする"
          message="リリース日を未定に戻しますか？リリースノートの日程指定が解除されます。"
          confirmLabel="未定にする"
          confirmColor="#6B7280"
          hasWarningText={false}
          zIndex={320}
          onConfirm={async () => { await handleSetReleaseDateUndecided(); setShowUndecidedConfirm(false); }}
          onClose={() => setShowUndecidedConfirm(false)}
        />
      )}
      {moveToBacklogDialog}

      {showReparent && ticket.parentId && projectId && (
        <ReparentTicketDialog
          ticketId={ticket.id}
          ticketWbs={ticket.wbs}
          currentParentId={ticket.parentId}
          currentParentWbs={breadcrumbParentTicket?.wbs ?? ticket.wbs.replace(/-\d+$/, "")}
          projectId={projectId}
          userName={userName}
          onClose={() => setShowReparent(false)}
          onMoved={handleReparented}
        />
      )}

      {showMoveModal && (
        <DialogShell
          title="スプリントへ移動"
          zIndex={320}
          onClose={isMoveLoading ? () => { } : () => setShowMoveModal(false)}
          footer={<>
            <BtnSecondary onClick={() => setShowMoveModal(false)} disabled={isMoveLoading}>キャンセル</BtnSecondary>
            <button type="button" onClick={handleMoveTicket} disabled={isMoveLoading || !moveTargetSprintId}
              style={{ padding: "9px 20px", background: isMoveLoading || !moveTargetSprintId ? "#9CA3AF" : "#059669", color: "#fff", fontSize: 13, fontWeight: 700, borderRadius: 10, border: "none", cursor: isMoveLoading || !moveTargetSprintId ? "not-allowed" : "pointer", boxShadow: isMoveLoading || !moveTargetSprintId ? "none" : "0 2px 8px rgba(5,150,105,0.30)", display: "flex", alignItems: "center", gap: 6 }}>
              移動する{isMoveLoading && <BtnSpinner inFlex />}
            </button>
          </>}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <p style={{ fontSize: 13, color: "#6B7280", margin: 0 }}>移動先のスプリントを選択してください</p>
            {effectivePermissions.canCreateSprint && (
              <button
                type="button"
                onClick={() => setShowNewSprintFromMove(true)}
                disabled={isMoveLoading}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, padding: "5px 10px", fontSize: 11, fontWeight: 600, color: "#059669", background: "#ECFDF5", border: "1px solid #A7F3D0", borderRadius: 7, cursor: isMoveLoading ? "not-allowed" : "pointer" }}>
                <Plus style={{ width: 11, height: 11 }} />新規スプリント
              </button>
            )}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {availableSprints.length === 0 ? (
              <p style={{ fontSize: 13, color: "#A09790", textAlign: "center", padding: "24px 0" }}>移動先のスプリントがありません</p>
            ) : availableSprints.map(s => {
              // 🌟 修正: 個別の色定義を削除し、一覧画面と共通の getSprintStatusMeta を利用してデザインを統一
              const sm = getSprintStatusMeta(s.status as any) ?? { label: s.status, color: "#6B7280", bg: "#F3F4F6" };
              const isSelected = moveTargetSprintId === s.id;
              return (
                <label key={s.id}
                  style={{ display: "flex", alignItems: "center", gap: 12, padding: "12px 16px", borderRadius: 12, border: `2px solid ${isSelected ? "#059669" : "rgba(26,23,20,0.10)"}`, background: isSelected ? "#ECFDF5" : "#FAFAF8", cursor: "pointer", transition: "all 0.15s" }}>
                  <input type="radio" name="targetSprint" value={s.id} checked={isSelected} onChange={() => setMoveTargetSprintId(s.id)}
                    style={{ accentColor: "#059669", width: 16, height: 16, flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <span style={{ fontSize: 14, fontWeight: 700, color: "#1A1714", fontFamily: "var(--font-heading)" }}>{s.name}</span>
                      <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: sm.bg, color: sm.color }}>{sm.label}</span>
                    </div>
                    {(s.startDate || s.endDate) && (
                      <span style={{ fontSize: 11, color: "#A09790", marginTop: 2, display: "block" }}>
                        {s.startDate || "—"} 〜 {s.endDate || "—"}
                      </span>
                    )}
                  </div>
                </label>
              );
            })}
          </div>
        </DialogShell>
      )}
      {showMoveModal && showNewSprintFromMove && projectId && (
        // 移動ダイアログ（zIndex 320）の手前に出す。作成したら候補を取り直し、そのスプリントを移動先として選ぶ（BRU20-003）
        <NewSprintDialog
          projectId={projectId}
          zIndex={330}
          currentSprintCount={projectSprintCount}
          onClose={() => setShowNewSprintFromMove(false)}
          onCreated={async (sid) => { await loadMoveCandidates(); if (sid) setMoveTargetSprintId(sid); }}
        />
      )}
      {showCreateChild && ticket && !ticket.parentId && (
        <NewTicketDialog
          sprintId={sprintId}
          projectId={projectId}
          projectSlug={projectSlug}
          parentTicketId={ticket.id}
          parentWbs={ticket.wbs}
          zIndexBase={310}
          onClose={() => setShowCreateChild(false)}
          onCreated={() => { setShowCreateChild(false); loadChildTickets(ticket.id); onUpdated?.(); }}
        />
      )}
      {showMdChildImport && ticket && !ticket.parentId && (
        <MdBulkCreateDialog
          sprintId={sprintId}
          projectId={projectId}
          projectSlug={projectSlug}
          parentTicket={{ id: ticket.id, wbs: ticket.wbs, title: ticket.title }}
          zIndexBase={310}
          onClose={() => setShowMdChildImport(false)}
          onCreated={() => { setShowMdChildImport(false); loadChildTickets(ticket.id); onUpdated?.(); }}
        />
      )}
      {showApiIntegration && ticket && projectId && (
        <ApiIntegrationDialog
          sprintId={sprintId ?? ""}
          sprintName={breadcrumbSprintName}
          projectId={projectId}
          projectName={breadcrumbProjName}
          implementTicket={{ id: ticket.id, wbs: ticket.wbs, title: ticket.title, parentId: ticket.parentId, childCount: childTickets.length }}
          // 子チケットの登録は、管理者・親チケット・一括作成が使えるプランのときだけ（渡さないとタブが出ない）
          parentTicket={canRegisterChildrenByApi ? { wbs: ticket.wbs, title: ticket.title } : undefined}
          zIndexBase={310}
          onClose={() => setShowApiIntegration(false)}
        />
      )}
      {continueFrom && projectId && (
        <ContinueImplementDialog
          ticket={{ id: ticket.id, wbs: ticket.wbs, title: ticket.title, parentId: ticket.parentId }}
          childCount={childTickets.length}
          projectId={projectId}
          projectName={breadcrumbProjName}
          projectSlug={projectSlug ?? ""}
          comment={continueFrom}
          zIndex={330}
          onClose={() => setContinueFrom(null)}
          onOpenAiImplement={() => { setContinueFrom(null); setShowApiIntegration(true); }}
        />
      )}
      <style>{`@keyframes slideInPanel{from{transform:translateX(102%)}to{transform:translateX(0)}}@keyframes slideInPanel2{from{transform:translateX(102%)}to{transform:translateX(0)}}@keyframes slideInPanelChild{from{transform:translateX(102%)}to{transform:translateX(0)}}@keyframes slideInPanelChild2{from{transform:translateX(102%)}to{transform:translateX(0)}}@keyframes slideOutPanel{from{transform:translateX(0)}to{transform:translateX(102%)}}@keyframes commentRingPulse{0%{box-shadow:0 0 0 0 rgba(249,115,22,0)}22%{box-shadow:0 0 0 4px rgba(249,115,22,0.55),0 0 18px 3px rgba(249,115,22,0.35)}50%{box-shadow:0 0 0 2px rgba(249,115,22,0.28),0 0 9px 2px rgba(249,115,22,0.18)}74%{box-shadow:0 0 0 4px rgba(249,115,22,0.50),0 0 18px 3px rgba(249,115,22,0.32)}100%{box-shadow:0 0 0 0 rgba(249,115,22,0)}}.comment-ring-pulse{animation:commentRingPulse 2s ease-out; border-radius:8px;}.reply-comment-wrapper blockquote{cursor:pointer !important; transition:background-color 0.15s, border-color 0.15s;}.reply-comment-wrapper blockquote:hover{background-color:#FFFBEB !important; border-color:#FDE68A !important;}`}</style>

      {/* Image preview modal — ←→キー / 左右の矢印で同じ並びの画像を送れる */}
      {lightbox && (
        <ImageLightbox images={lightbox.images} index={lightbox.index}
          onIndexChange={setLightboxIndex} onClose={closeLightbox} zIndex={400} />
      )}

      <div {...modalLayerAttrs()} onClick={stableEscHandler} style={{ ...MODAL_LAYER_POSITION, zIndex: 300, background: "rgba(10,14,12,0.30)", backdropFilter: "blur(3px)" }} />

      {/* 背景親チケットパネル — 子チケット表示中に親を裏に見せる */}
      {showParentBackground && breadcrumbParentTicket && (
        <div style={{ position: "fixed", top: TAB_MODAL_TOP, right: 0, bottom: 0, width: "56%", minWidth: 520, background: "#FAFAF8", zIndex: 301, boxShadow: "-16px 0 60px rgba(0,0,0,0.18)", display: "flex", flexDirection: "column" }}>
          <div style={{ padding: "16px 24px 14px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFF", flexShrink: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#A09690", letterSpacing: "0.05em", marginBottom: 10 }}>{breadcrumbParentTicket.wbs}</div>
            <div style={{ fontSize: 17, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", lineHeight: 1.2 }}>{breadcrumbParentTicket.title}</div>
          </div>
          <div style={{ flex: 1, background: "#FAFAF8" }} />
        </div>
      )}

      <div style={{ position: "fixed", top: TAB_MODAL_TOP, right: 0, bottom: 0, width: "56%", minWidth: 520, background: "#FAFAF8", zIndex: showParentBackground ? 302 : 301, boxShadow: "-16px 0 60px rgba(0,0,0,0.18)", display: "flex", flexDirection: "column", animation: isClosing ? "slideOutPanel 0.26s cubic-bezier(0.4,0,1,1) forwards" : (forceNoAnim || isParentNavigationActive) ? "none" : panelAnim, overflow: "hidden" }}>

        {/* 初回ロード中はパネル全面を覆う。ヘッダーも覆うことで、
            フィールドの後追い書き換えと、子チケット未読込のままのステータス変更操作を防ぐ。 */}
        {showLoadOverlay && (
          <TicketDetailLoadingOverlay wbs={ticket.wbs} title={ticket.title} onClose={stableEscHandler} />
        )}

        {/* 親チケット peek strip */}
        {breadcrumbParentTicket && (
          <div
            onClick={e => { e.stopPropagation(); if (breadcrumbParentTicket) handleNavigateToParent(breadcrumbParentTicket); }}
            style={{ position: "absolute", top: 0, left: -48, bottom: 0, width: 48, background: "#EDE9E3", borderRadius: "12px 0 0 12px", borderLeft: "1px solid rgba(26,23,20,0.10)", cursor: "pointer", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 10, transition: "background 0.15s, width 0.15s", overflow: "hidden", zIndex: 202 }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#E2DDD6"; }}
            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#EDE9E3"; }}
            title={`${breadcrumbParentTicket.wbs} ${breadcrumbParentTicket.title}`}
          >
            <ChevronLeft size={14} color="#A09690" strokeWidth={2.5} />
            <span style={{
              writingMode: "vertical-rl",
              textOrientation: "upright",  // 日本語が横に倒れず、真っ直ぐ正位置で並ぶ設定
              fontSize: 11,
              fontWeight: 700,
              color: "#A09690",
              letterSpacing: "0.15em"      // 縦書きの文字の隙間をきれいにあける
            }}>
              親チケットに戻る
            </span>
          </div>
        )}

        {/* Header */}
        <div style={{ padding: "16px 24px 14px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFF", flexShrink: 0 }}>

          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 600, color: "#9E9690", marginBottom: 12, flexWrap: "wrap" }}>
            <a href="/projects" onClick={(e) => { e.preventDefault(); if (!navigateInActiveTab("/projects")) window.location.href = "/projects"; }} style={{ color: "#9E9690", textDecoration: "none", transition: "color 0.15s" }} onMouseEnter={ev => ev.currentTarget.style.color = "#1A1714"} onMouseLeave={ev => ev.currentTarget.style.color = "#9E9690"}>
              プロジェクト一覧
            </a>
            {breadcrumbProjName && (
              <>
                <span style={{ color: "#D5D0CB", fontSize: 10 }}>/</span>
                <a href={`/${projectSlug}`} onClick={(e) => { e.preventDefault(); if (ticket?.wbs) sessionStorage.setItem('hl_wbs', ticket.wbs); const u = `/${projectSlug}`; if (!navigateInActiveTab(u)) window.location.href = u; }} style={{ color: "#9E9690", textDecoration: "none", transition: "color 0.15s" }} onMouseEnter={ev => ev.currentTarget.style.color = "#1A1714"} onMouseLeave={ev => ev.currentTarget.style.color = "#9E9690"}>
                  {breadcrumbProjName}
                </a>
              </>
            )}
            {breadcrumbSprintName && (
              <>
                <span style={{ color: "#D5D0CB", fontSize: 10 }}>/</span>
                {(projectSlug && (sprintSlug || breadcrumbSprintIdentifier)) ? (
                  <a
                    href={`/${projectSlug}`}
                    onClick={(e) => {
                      e.preventDefault();
                      if (ticket?.wbs) sessionStorage.setItem('hl_wbs', ticket.wbs);
                      // チケット一覧(スプリント詳細)画面は廃止したので、スプリント一覧へ戻す
                      { const u = `/${projectSlug}`; if (!navigateInActiveTab(u)) window.location.href = u; }
                    }}
                    style={{ color: breadcrumbParentTicket ? "#9E9690" : "#6B6458", fontWeight: 700, textDecoration: "none", transition: "color 0.15s" }}
                    onMouseEnter={ev => ev.currentTarget.style.color = "#1A1714"}
                    onMouseLeave={ev => ev.currentTarget.style.color = breadcrumbParentTicket ? "#9E9690" : "#6B6458"}
                  >
                    {breadcrumbSprintName}
                  </a>
                ) : (
                  <span style={{ color: breadcrumbParentTicket ? "#9E9690" : "#6B6458", fontWeight: 700 }}>
                    {breadcrumbSprintName}
                  </span>
                )}
              </>
            )}
            {breadcrumbParentTicket && (
              <>
                <span style={{ color: "#D5D0CB", fontSize: 10 }}>/</span>
                <button
                  onClick={() => { if (breadcrumbParentTicket) handleNavigateToParent(breadcrumbParentTicket); }}
                  style={{ color: "#9E9690", background: "none", border: "none", padding: 0, cursor: onSelectTicket ? "pointer" : "default", fontWeight: 600, fontSize: 11, fontFamily: "inherit", transition: "color 0.15s", maxWidth: 180, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                  onMouseEnter={ev => { if (onSelectTicket) ev.currentTarget.style.color = "#1A1714"; }}
                  onMouseLeave={ev => { ev.currentTarget.style.color = "#9E9690"; }}
                  title={`${breadcrumbParentTicket.wbs} ${breadcrumbParentTicket.title}`}
                >
                  {breadcrumbParentTicket.wbs} {breadcrumbParentTicket.title}
                </button>
              </>
            )}
          </div>

          {/* プレフィックス */}
          {(prefixes.length > 0 || (canEdit && showPrefixInput)) && (() => {
            const PREFIX_COLORS = [
              { color: "#4F46E5", bg: "#EEF2FF" },
              { color: "#059669", bg: "#ECFDF5" },
              { color: "#D97706", bg: "#FFFBEB" },
            ];
            const filteredSuggestions = allProjectPrefixLabels.filter(
              l => l.toLowerCase().includes(prefixInputValue.toLowerCase())
            );
            const addPrefix = (v: string) => {
              const trimmed = v.trim();
              if (!trimmed || prefixes.length >= 3 || prefixes.includes(trimmed)) return;
              const next = [...prefixes, trimmed];
              setPrefixes(next);
              save({ prefixes: next });
              if (!allProjectPrefixLabels.includes(trimmed)) {
                setAllProjectPrefixLabels(prev => [...prev, trimmed].sort());
              }
            };
            return (
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
                {prefixes.map((p, i) => {
                  const { color, bg } = PREFIX_COLORS[i % PREFIX_COLORS.length];
                  return (
                    <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 20, background: bg, color, border: `1px solid ${color}22` }}>
                      {p}
                      {canEdit && (
                        <button
                          onClick={() => {
                            const next = prefixes.filter((_, j) => j !== i);
                            setPrefixes(next);
                            save({ prefixes: next });
                          }}
                          style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 14, height: 14, borderRadius: "50%", border: "none", background: "transparent", cursor: "pointer", color, padding: 0, lineHeight: 1, fontSize: 13, fontWeight: 700 }}
                          title="削除"
                        >×</button>
                      )}
                    </span>
                  );
                })}
                {canEdit && showPrefixInput && (() => {
                  const trimmed = prefixInputValue.trim();
                  // 入力中のみドロップダウン表示
                  const showDropdown = trimmed.length > 0;
                  // 既存ラベルに完全一致しない かつ まだ追加されていない場合のみ追加ボタンを出す
                  // ただし既存サジェストがある場合は下部に追加ボタンを表示、ない場合のみ表示
                  const exactExists = allProjectPrefixLabels.some(l => l.toLowerCase() === trimmed.toLowerCase());
                  const alreadyAdded = prefixes.some(p => p.toLowerCase() === trimmed.toLowerCase());
                  const canCreate = trimmed.length > 0 && !exactExists && !alreadyAdded;
                  return (
                    <div style={{ position: "relative" }}>
                      <input
                        ref={prefixInputRef}
                        autoFocus
                        value={prefixInputValue}
                        onChange={e => setPrefixInputValue(e.target.value)}
                        onKeyDown={e => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                            const addable = filteredSuggestions.find(l => !prefixes.includes(l));
                            if (addable && !trimmed) {
                              addPrefix(addable);
                            } else {
                              addPrefix(prefixInputValue);
                            }
                            setShowPrefixInput(false);
                            setPrefixInputValue("");
                          } else if (e.key === "Escape") {
                            setShowPrefixInput(false);
                            setPrefixInputValue("");
                          }
                        }}
                        onBlur={() => {
                          setTimeout(() => {
                            setShowPrefixInput(false);
                            setPrefixInputValue("");
                          }, 150);
                        }}
                        placeholder="ラベル名"
                        style={{ fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 20, border: "1px solid #4F46E5", outline: "none", background: "#EEF2FF", color: "#4F46E5", width: 96, fontFamily: "inherit" }}
                      />
                      {showDropdown && (() => {
                        const rect = prefixInputRef.current?.getBoundingClientRect();
                        if (filteredSuggestions.length === 0 && !canCreate) return null;
                        return (
                          <div style={{ position: "fixed", top: rect ? rect.bottom + 4 : 0, left: rect ? rect.left : 0, background: "#fff", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.14)", zIndex: 9999, minWidth: 168, maxHeight: 200, overflowY: "auto" }}>
                            {filteredSuggestions.map(label => {
                              const isUsed = prefixes.includes(label);
                              return (
                                <button
                                  key={label}
                                  onMouseDown={e => {
                                    e.preventDefault();
                                    if (!isUsed) {
                                      addPrefix(label);
                                      setShowPrefixInput(false);
                                      setPrefixInputValue("");
                                    }
                                  }}
                                  style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", textAlign: "left", padding: "7px 12px", fontSize: 12, fontWeight: 600, color: isUsed ? "#B0A9A4" : "#1A1714", background: "transparent", border: "none", cursor: isUsed ? "default" : "pointer", fontFamily: "inherit" }}
                                  onMouseEnter={e => { if (!isUsed) (e.currentTarget as HTMLElement).style.background = "#F5F3F0"; }}
                                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                                >
                                  <span>{label}</span>
                                  {isUsed && <Check style={{ width: 12, height: 12, color: "#059669", flexShrink: 0 }} />}
                                </button>
                              );
                            })}
                            {canCreate && (
                              <button
                                onMouseDown={e => {
                                  e.preventDefault();
                                  addPrefix(trimmed);
                                  setShowPrefixInput(false);
                                  setPrefixInputValue("");
                                }}
                                style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", padding: "7px 12px", fontSize: 12, fontWeight: 600, color: "#4F46E5", background: "transparent", border: "none", borderTop: filteredSuggestions.length > 0 ? "1px solid rgba(26,23,20,0.08)" : "none", cursor: "pointer", fontFamily: "inherit" }}
                                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#EEF2FF"; }}
                                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                              >
                                <Plus style={{ width: 11, height: 11, flexShrink: 0 }} />
                                「{trimmed}」を追加
                              </button>
                            )}
                          </div>
                        );
                      })()}
                    </div>
                  );
                })()}
                {/* ラベル追加ボタン（ラベルの右側に配置） */}
                {canEdit && prefixes.length < 3 && !showPrefixInput && (
                  <button
                    onClick={() => setShowPrefixInput(true)}
                    title="プレフィックスを追加（最大3つ）"
                    style={{
                      display: "flex", alignItems: "center", gap: 3,
                      padding: "3px 8px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: "1px dashed rgba(26,23,20,0.20)",
                      background: "transparent", color: "#A09690", transition: "all 0.15s"
                    }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.borderColor = "#4F46E5"; (e.currentTarget as HTMLElement).style.color = "#4F46E5"; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.borderColor = "rgba(26,23,20,0.20)"; (e.currentTarget as HTMLElement).style.color = "#A09690"; }}
                  >
                    <Plus style={{ width: 10, height: 10 }} />
                    ラベル
                  </button>
                )}
              </div>
            );
          })()}

          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 5, flexWrap: "wrap" }}>
                <span style={{ fontSize: 10, color: "#B0A9A4", fontFamily: "var(--font-mono)", background: "#F4F5F6", padding: "2px 8px", borderRadius: 5 }}>{ticket.wbs || ticket.id}</span>

                {/* 🌟 修正: progress が -1 なら保留中、-2 なら取下バッジを表示 */}
                <StatusBadge status={status} />

                <span style={{ fontSize: 10, fontWeight: 700, padding: "3px 10px", borderRadius: 20, background: pm.bg, color: pm.color }}>優先度: {pm.label}</span>
                {isOverdue && <span style={{ fontSize: 10, fontWeight: 700, padding: "3px 10px", borderRadius: 20, background: "#FEF2F2", color: "#DC2626", border: "1px solid rgba(220,38,38,0.3)" }}>期限超過</span>}

                {/* 終端（親: リリース済み / 子: 対応完了）以外のみ保留・取下ボタンを表示 */}
                {canToggleHold && (
                  <button onClick={handleToggleHold}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 10px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: status === "on-hold" ? "1px solid rgba(220,38,38,0.3)" : "1px solid rgba(26,23,20,0.12)",
                      background: status === "on-hold" ? "#FEF2F2" : "#FFF",
                      color: status === "on-hold" ? "#DC2626" : "#6B6458",
                      transition: "all 0.15s"
                    }}>
                    {status === "on-hold" ? <PlayCircle style={{ width: 11, height: 11 }} /> : <PauseCircle style={{ width: 11, height: 11 }} />}
                    {status === "on-hold" ? "保留解除" : "保留する"}
                  </button>
                )}
                {canToggleHold && (
                  <button onClick={handleToggleWithdraw}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 10px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: status === "withdrawn" ? "1px solid rgba(107,114,128,0.3)" : "1px solid rgba(26,23,20,0.12)",
                      background: status === "withdrawn" ? "#F3F4F6" : "#FFF",
                      color: status === "withdrawn" ? "#4B5563" : "#6B6458",
                      transition: "all 0.15s"
                    }}>
                    <Ban style={{ width: 11, height: 11 }} />
                    {status === "withdrawn" ? "取下解除" : "取下する"}
                  </button>
                )}
                {/* 未着手に戻す（BRU25-003）。親は進行中〜リリース待ち、子は進行中のときだけ。担当者以外でも押せる */}
                {canEdit && (isChildTicket
                  ? (status === "in-progress" || status === "paused")
                  : ["in-progress", "implemented", "paused", "in-review", "review-done", "stg-test", "uat", "verifying", "waiting-release"].includes(status)) && (
                  <button onClick={handleResetToTodo}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 10px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: "1px solid rgba(26,23,20,0.12)", background: "#FFF", color: "#6B6458",
                      transition: "all 0.15s"
                    }}>
                    <RotateCcw style={{ width: 11, height: 11 }} />
                    未着手に戻す
                  </button>
                )}
                {/* 親を変更（BRU25-005）。子チケットで、編集できる人のときだけ */}
                {canEdit && isChildTicket && isSupabaseEnabled && !!projectId && (
                  <button onClick={() => setShowReparent(true)}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 10px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: "1px solid rgba(26,23,20,0.12)", background: "#FFF", color: "#6B6458",
                      transition: "all 0.15s"
                    }}>
                    <ArrowLeftRight style={{ width: 11, height: 11 }} />
                    親を変更
                  </button>
                )}
                {/* AI実装中（KAIZEN202612-019）。進行中から変わったら出さない */}
                {isAiImplementing({ status, aiImplementingSince }) && <AiImplementingChip />}
                {/* 動作確認待ち（KAIZEN202612-017）。「動作確認」を押すと消える */}
                {needsOperationCheck({ status, parentId: ticket.parentId ?? null, operationCheckRequired, isOperationVerified }) && <OperationCheckChip />}
                {/* リリース済みのみ動作確認ボタンを表示 */}
                {status === "released" && (
                  <button
                    onClick={async () => {
                      const next = !isOperationVerified;
                      setIsOperationVerified(next);
                      await save({ is_operation_verified: next });
                    }}
                    style={{
                      display: "flex", alignItems: "center", gap: 4,
                      padding: "3px 10px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: isOperationVerified ? "1px solid rgba(5,150,105,0.4)" : "1px solid rgba(26,23,20,0.12)",
                      background: isOperationVerified ? "#ECFDF5" : "#FFF",
                      color: isOperationVerified ? "#059669" : "#6B6458",
                      transition: "all 0.15s"
                    }}>
                    <ClipboardCheck style={{ width: 11, height: 11 }} />
                    {isOperationVerified ? "動作確認済み" : "動作確認"}
                  </button>
                )}
                {/* プレフィックス追加ボタン（ラベル未設定時のみバッジ行に表示） */}
                {canEdit && prefixes.length === 0 && !showPrefixInput && (
                  <button
                    onClick={() => setShowPrefixInput(true)}
                    title="プレフィックスを追加（最大3つ）"
                    style={{
                      display: "flex", alignItems: "center", gap: 3,
                      padding: "3px 8px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                      border: "1px dashed rgba(26,23,20,0.20)",
                      background: "transparent", color: "#A09690", transition: "all 0.15s"
                    }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.borderColor = "#4F46E5"; (e.currentTarget as HTMLElement).style.color = "#4F46E5"; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.borderColor = "rgba(26,23,20,0.20)"; (e.currentTarget as HTMLElement).style.color = "#A09690"; }}
                  >
                    <Plus style={{ width: 10, height: 10 }} />
                    ラベル
                  </button>
                )}
              </div>
              <input
                ref={titleTip.ref}
                value={title}
                disabled={!canEdit}
                onChange={e => setTitle(e.target.value)}
                onMouseEnter={titleTip.onMouseEnter}
                onMouseLeave={titleTip.close}
                onBlur={e => {
                  setTitleFocused(false);
                  (e.currentTarget as HTMLElement).style.borderBottomColor = "transparent";
                  if (canEdit && e.target.value.trim()) save({ title: e.target.value });
                }}
                style={{ fontSize: 16, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.025em", lineHeight: 1.3, background: "transparent", border: "none", outline: "none", width: "100%", padding: 0, borderBottom: "1.5px solid transparent", transition: "border-color 0.15s", cursor: canEdit ? "text" : "default", textOverflow: "ellipsis" }}
                onFocus={e => {
                  setTitleFocused(true);
                  if (canEdit) (e.currentTarget as HTMLElement).style.borderBottomColor = "#059669";
                }}
              />
              {titleTip.tip}
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              <div style={{ position: "relative" }}>
                {copiedContent && (
                  <div style={{
                    position: "absolute", bottom: "calc(100% + 6px)", left: "50%", transform: "translateX(-50%)", background: "#1E293B", color: "#fff", fontSize: 12, padding: "4px 8px", borderRadius: 6, whiteSpace: "nowrap", pointerEvents: "none", zIndex: 9999,
                  }}>
                    コピーしました！
                    <div style={{ position: "absolute", top: "100%", left: "50%", transform: "translateX(-50%)", border: "5px solid transparent", borderTopColor: "#1E293B" }} />
                  </div>
                )}
                <button
                  onClick={handleCopyContent}
                  title="チケット内容をコピー"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: copiedContent ? "#059669" : "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = copiedContent ? "#059669" : "#B0A9A4"; }}
                >
                  <Copy style={{ width: 15, height: 15 }} />
                </button>
              </div>
              {projectSlug && (
                <div style={{ position: "relative" }}>
                  {copiedLink && (
                    <div style={{
                      position: "absolute", bottom: "calc(100% + 6px)", left: "50%", transform: "translateX(-50%)", background: "#1E293B", color: "#fff", fontSize: 12, padding: "4px 8px", borderRadius: 6, whiteSpace: "nowrap", pointerEvents: "none", zIndex: 9999,
                    }}>
                      コピーしました！
                      <div style={{ position: "absolute", top: "100%", left: "50%", transform: "translateX(-50%)", border: "5px solid transparent", borderTopColor: "#1E293B" }} />
                    </div>
                  )}
                  <button
                    onClick={async () => {
                      const ticketUrl = `${window.location.origin}/${projectSlug}/${ticket.wbs}`;
                      if (await copyText(ticketUrl)) { setCopiedLink(true); setTimeout(() => setCopiedLink(false), 2000); } else { console.error("Failed to copy ticket URL"); }
                    }}
                    title="チケットリンクをコピー"
                    style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F0F9FF"; (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}
                  >
                    <Link style={{ width: 15, height: 15 }} />
                  </button>
                </div>
              )}
              {projectId && !ticket.parentId && plan.featureActualMonitor && (
                <button onClick={() => setShowMonitor(true)} title="実績モニタ"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <Activity style={{ width: 15, height: 15 }} />
                </button>
              )}
              {projectId && !ticket.parentId && !plan.featureActualMonitor && (
                <PlanTooltip text="現在のプランではご利用できません" active={true} placement="bottom-left">
                  <button style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "not-allowed", color: "#D1CEC9", opacity: 0.5 }}>
                    <Activity style={{ width: 15, height: 15 }} />
                  </button>
                </PlanTooltip>
              )}
              {/* API連携。「AIで実装」タブは編集権限があれば誰でも（子チケットでも・プランの制限なし）使えるので、
                  ボタンはその条件で出す。子チケット登録のタブは ApiIntegrationDialog 側で出し分ける */}
              {canEdit && projectId && isSupabaseEnabled && (
                <button onClick={() => setShowApiIntegration(true)}
                  title={canRegisterChildrenByApi ? "API連携（AIで実装する手順・子チケットを登録する手順をコピー）" : "API連携（AIで実装する手順をコピー）"}
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F5F3FF"; (e.currentTarget as HTMLElement).style.color = "#7C3AED"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <KeyRound style={{ width: 15, height: 15 }} />
                </button>
              )}
              {canEdit && !ticket.parentId && (
                <button onClick={() => setShowCreateChild(true)} title="子チケットを作成"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <GitBranch style={{ width: 15, height: 15 }} />
                </button>
              )}
              {canEdit && !ticket.parentId && projectId && plan.featureBulkCreate && (
                <button onClick={() => setShowMdChildImport(true)} title="MDファイルから子チケットを一括作成"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <FileText style={{ width: 15, height: 15 }} />
                </button>
              )}
              {canEdit && !ticket.parentId && projectId && !plan.featureBulkCreate && (
                <PlanTooltip text="現在のプランではご利用できません" active={true} placement="bottom-left">
                  <button style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "not-allowed", color: "#D1CEC9", opacity: 0.5 }}>
                    <FileText style={{ width: 15, height: 15 }} />
                  </button>
                </PlanTooltip>
              )}
              {canEdit && !ticket.parentId && (
                <button onClick={() => void openMoveModal()} title="別のスプリントへ移動" disabled={isPending("move")}
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: isPending("move") ? "progress" : "pointer", color: "#B0A9A4", display: "inline-flex" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F0F9FF"; (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  {isPending("move") ? <BtnSpinner size={15} inFlex /> : <ArrowRightLeft style={{ width: 15, height: 15 }} />}
                </button>
              )}
              {canEdit && projectId && isSupabaseEnabled && (
                <button onClick={() => { movedToBacklogRef.current = false; setMoveToBacklogIds([ticket.id]); }} title="バックログへ戻す"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F5F3FF"; (e.currentTarget as HTMLElement).style.color = "#6D28D9"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <ClipboardList style={{ width: 15, height: 15 }} />
                </button>
              )}
              {canEdit && (
                <button onClick={() => setShowDeleteConfirm(true)} title="チケットを削除"
                  style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#FEF2F2"; (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                  <Trash2 style={{ width: 15, height: 15 }} />
                </button>
              )}
              <button onClick={stableEscHandler} style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                <X style={{ width: 16, height: 16 }} />
              </button>
            </div>
          </div>

          {(() => {
            // 🌟 修正: 保留時（-1）や取下時（-2）はバーの表示上は 0% とみなす
            // クローズ、完了、リリース済み等のステータスは無条件で 100% として扱う
            const isCompletedStatus = ["done", "closed", "waiting-release", "released"].includes(status);
            const displayProgress = (status === "on-hold" || status === "withdrawn") ? 0 : isCompletedStatus ? 100 : progress;
            return (
              <div style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 10 }}>
                <div style={{ flex: 1, height: 6, background: "#EDE9E0", borderRadius: 99, overflow: "hidden" }}>
                  <div style={{ height: "100%", width: `${displayProgress}%`, background: "#059669", borderRadius: 99, transition: "width 0.6s ease" }} />
                </div>
                <span style={{ fontSize: 12, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", flexShrink: 0 }}>{displayProgress}%</span>
              </div>
            );
          })()}

          {/* 子チケット: 着手開始 / 対応完了 / 未着手に戻す ボタン */}
          {ticket.parentId && isAssignee && status === "todo" && (
            <button onClick={handleChildStart}
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(217,119,6,0.33)", cursor: "pointer", background: "#FFF7ED", color: "#D97706", marginTop: 10 }}>
              着手開始 →
            </button>
          )}
          {ticket.parentId && isAssignee && status === "paused" && (
            <button onClick={() => handleStatusAction({ label: "再開", next: "in-progress" })}
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(217,119,6,0.33)", cursor: "pointer", background: "#FFF7ED", color: "#D97706", marginTop: 10 }}>
              再開 →
            </button>
          )}
          {ticket.parentId && isAssignee && status === "in-progress" && (
            <button onClick={handleChildComplete}
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(5,150,105,0.33)", cursor: "pointer", background: "#ECFDF5", color: "#059669", marginTop: 10 }}>
              対応完了 →
            </button>
          )}
          {/* 親チケット専用のアクションボタン群 */}
          {!ticket.parentId && status === "in-review" && isAssignee && (
            <button disabled
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(13,148,136,0.20)", cursor: "not-allowed", background: "#F0FDFA", color: "#94A3B8", marginTop: 10 }}>
              UAT完了 →
            </button>
          )}
          {!ticket.parentId && actionBtn && isAssignee && status !== "on-hold" && status !== "withdrawn" && (
            <button onClick={() => { if (!showReReviewForm) handleStatusAction(actionBtn); }}
              disabled={showReReviewForm}
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: `1.5px solid ${showReReviewForm ? "rgba(107,114,128,0.20)" : actionBtn.color + "33"}`, cursor: showReReviewForm ? "not-allowed" : "pointer", background: showReReviewForm ? "#F4F5F6" : actionBtn.bg, color: showReReviewForm ? "#B0A9A4" : actionBtn.color, marginTop: 10 }}>
              {actionBtn.label} →
            </button>
          )}
          {/* KAIZEN202612-095 受入待ちは、クローズの条件の確認が済んだら OK ボタンでクローズにする。
              名前はクローズの条件に書いた確認の種類に合わせる（受入OK・テストOK など）。リリース日はマージした日のまま */}
          {!ticket.parentId && status === "verifying" && (isAssignee || canEdit) && (
            <div data-accept-ok="" style={{ marginTop: 10 }}>
              <button onClick={() => { void handleAcceptOk(); }} disabled={acceptOkBusy}
                style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(5,150,105,0.33)", cursor: acceptOkBusy ? "wait" : "pointer", background: acceptOkBusy ? "#F4F5F6" : "#ECFDF5", color: acceptOkBusy ? "#B0A9A4" : "#059669" }}>
                {acceptOkBusy
                  ? <InlineLoading label={ticket.lastMergedAt ? "クローズにしています" : "リリース待ちにしています"} size={12} />
                  : `${acceptOkLabel(closeCondition)}（${ticket.lastMergedAt ? "クローズにする" : "リリース待ちにする"}） →`}
              </button>
              {/* KAIZEN202612-113 本番（最後のブランチ）にまだマージしていないときは、クローズではなくリリース待ちにする */}
              {!ticket.lastMergedAt && (
                <p style={{ fontSize: 11, color: "#B45309", marginTop: 6, lineHeight: 1.6 }}>本番に入っていないため、リリース待ちにします</p>
              )}
              <p style={{ fontSize: 11, color: "#6B7280", marginTop: 6, lineHeight: 1.6, whiteSpace: "pre-wrap" as const }}>
                {closeCondition.trim() ? `クローズの条件：${closeCondition.trim()}` : "クローズの条件は書かれていません（下の「クローズの条件」の欄に書けます）"}
              </p>
            </div>
          )}
          {!ticket.parentId && status === "uat" && isAssignee && !showReReviewForm && (
            <div style={{ marginTop: 10 }}>
              {/* 日付入力 + ボタン 横並び */}
              <div style={{ display: "flex", alignItems: "stretch", gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <DatePicker
                    value={isReleaseDateUndecided ? "" : releaseDate}
                    onChange={v => { if (!isReleaseDateUndecided) setReleaseDate(v); }}
                    placeholder="リリース日を選択"
                    disabled={isReleaseDateUndecided}
                  />
                </div>
                <button
                  onClick={handleAddToReleaseNotes}
                  disabled={!isReleaseDateUndecided && !releaseDate}
                  style={{
                    flexShrink: 0, padding: "0 14px", fontSize: 12, fontWeight: 700, borderRadius: 9,
                    border: `1.5px solid ${(!isReleaseDateUndecided && !releaseDate) ? "rgba(107,114,128,0.20)" : "rgba(124,58,237,0.33)"}`,
                    cursor: (!isReleaseDateUndecided && !releaseDate) ? "not-allowed" : "pointer",
                    background: (!isReleaseDateUndecided && !releaseDate) ? "#F4F5F6" : "#F5F3FF",
                    color: (!isReleaseDateUndecided && !releaseDate) ? "#B0A9A4" : "#7C3AED",
                    whiteSpace: "nowrap" as const,
                  }}>
                  対応完了してリリースノートに追加 →
                </button>
              </div>
              {/* リリース日未定チェックボックス（日付テキストボックスの下） */}
              <label style={{ display: "inline-flex", alignItems: "center", gap: 5, marginTop: 6, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={isReleaseDateUndecided}
                  onChange={e => {
                    setIsReleaseDateUndecided(e.target.checked);
                    if (e.target.checked) setReleaseDate("");
                  }}
                  style={{ accentColor: "#7C3AED", width: 13, height: 13, cursor: "pointer" }}
                />
                <span style={{ fontSize: 11, color: "#6B7280" }}>リリース日未定</span>
              </label>
            </div>
          )}
          {!ticket.parentId && hasSkipReviewPermission && (status === "in-progress" || status === "implemented") && (
            <button onClick={handleSkipReview}
              style={{ width: "100%", padding: "8px 0", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "1.5px solid rgba(245,158,11,0.33)", cursor: "pointer", background: "#FFFBEB", color: "#F59E0B", marginTop: 8 }}>
              レビュースキップ →
            </button>
          )}
        </div>

        {/* Body */}
        <div style={{ flex: 1, overflowY: "auto", padding: "16px 24px 32px", display: "flex", flexDirection: "column", gap: 16 }} onClick={() => assigneeOpen && setAssigneeOpen(false)}>

          <>

            {/* Metadata */}
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              {/* ステータス | 優先度 */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10, padding: "10px 12px" }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>ステータス</p>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <div style={{ width: 7, height: 7, borderRadius: "50%", background: smeta?.color }} />
                    <span style={{ fontSize: 12, fontWeight: 600, color: smeta?.color }}>{smeta ? (status === "implemented" || status === "verifying" ? ticketStatusLabel(status, ticket.implementedBranch, acceptEnv) : smeta.label) : null}</span>
                  </div>
                  {/* KAIZEN202612-094 受入待ち(環境名)にする・環境を選び直す。親チケットだけ。
                      選べる環境は、ブランチ管理の環境と main・production（受入待ちのための設定画面は作らない） */}
                  {!ticket.parentId && canEdit && isSupabaseEnabled && acceptEnvChoices.length > 0
                    && !["todo", "on-hold", "withdrawn"].includes(status) && (
                    <div data-accept-env-select="" style={{ marginTop: 8 }}>
                      <p style={{ fontSize: 10, color: "#9E9690", marginBottom: 4 }}>{status === "verifying" ? "受入待ちの環境" : "受入待ちにする"}</p>
                      <CustomSelect value={status === "verifying" ? (acceptEnv ?? "") : ""} placeholder="環境を選ぶ"
                        options={acceptEnvChoices.map(e => ({ value: e, label: acceptStatusLabel(e) }))}
                        onChange={v => { void handleSetAccept(v); }} />
                    </div>
                  )}
                  {status === "released" && (
                    <span style={{ fontSize: 10, fontWeight: 700, color: "#059669", marginTop: 5, display: "inline-block", background: "#DCFCE7", borderRadius: 4, padding: "1px 6px" }}>リリース済み{releaseDate ? ` ${releaseDate.replace(/-/g, "/")}` : ""}</span>
                  )}
                  {status === "waiting-release" && actualWorkHours != null && (
                    <div style={{ marginTop: 5 }}>
                      <span style={{ fontSize: 10, fontWeight: 700, color: "#059669", background: "#ECFDF5", borderRadius: 4, padding: "1px 7px", display: "inline-block" }}>
                        実績 {actualWorkHours}h
                      </span>
                    </div>
                  )}
                  {status === "waiting-release" && actualWorkHours == null && (
                    <div style={{ marginTop: 6 }}>
                      <p style={{ fontSize: 10, fontWeight: 700, color: "#EF4444", margin: "0 0 6px" }}>⚠ 対応工数が未入力です</p>
                      <button
                        onClick={() => setShowHoursInputMode(true)}
                        style={{ padding: "4px 10px", fontSize: 11, fontWeight: 700, borderRadius: 6, border: "none", cursor: "pointer", background: "#059669", color: "#FFF" }}>
                        工数を入力する
                      </button>
                    </div>
                  )}
                  {status === "waiting-release" && (
                    <div style={{ marginTop: 6 }}>
                      {isReleaseDateUndecided ? (
                        <span style={{ fontSize: 11, color: "#9E9690" }}>リリース日未定</span>
                      ) : releaseDate ? (
                        <span style={{ fontSize: 11, color: "#6B7280" }}>予定: {releaseDate.replace(/-/g, "/")}</span>
                      ) : null}
                      <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8, flexWrap: "wrap" }}>
                        <button
                          onClick={() => setShowChangeDatePicker(v => !v)}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, fontWeight: 600, lineHeight: 1, color: showChangeDatePicker ? "#FFF" : "#7C3AED", background: showChangeDatePicker ? "#7C3AED" : "rgba(124,58,237,0.08)", border: `1px solid ${showChangeDatePicker ? "#7C3AED" : "rgba(124,58,237,0.22)"}`, borderRadius: 999, padding: "5px 11px", cursor: "pointer", transition: "background 0.15s, color 0.15s, border-color 0.15s" }}>
                          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="4" width="18" height="18" rx="2" /><line x1="16" y1="2" x2="16" y2="6" /><line x1="8" y1="2" x2="8" y2="6" /><line x1="3" y1="10" x2="21" y2="10" /></svg>
                          日付を変更
                        </button>
                        {!isReleaseDateUndecided && (
                          <button
                            onClick={() => setShowUndecidedConfirm(true)}
                            style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10.5, fontWeight: 600, lineHeight: 1, color: "#8A827C", background: "rgba(26,23,20,0.04)", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 999, padding: "5px 11px", cursor: "pointer", transition: "background 0.15s, color 0.15s, border-color 0.15s" }}
                            onMouseEnter={e => { e.currentTarget.style.background = "rgba(26,23,20,0.07)"; e.currentTarget.style.color = "#57504A"; }}
                            onMouseLeave={e => { e.currentTarget.style.background = "rgba(26,23,20,0.04)"; e.currentTarget.style.color = "#8A827C"; }}>
                            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="9" /><line x1="5.6" y1="5.6" x2="18.4" y2="18.4" /></svg>
                            未定にする
                          </button>
                        )}
                      </div>
                      {showChangeDatePicker && (
                        <div style={{ marginTop: 8 }}>
                          <DatePicker
                            value={releaseDate}
                            onChange={v => { if (v) { setPendingReleaseDate(v); setShowChangeDatePicker(false); } }}
                            placeholder="新しいリリース日"
                          />
                        </div>
                      )}
                    </div>
                  )}
                  {/* リリース不要（作業のみ）。親チケットだけ。保留中・取下・クローズのときは出さない。
                      付けてクローズになったあとは、チェックを外せるよう付いている間だけ出す（KAIZEN2611-006） */}
                  {!ticket.parentId && canEdit && isSupabaseEnabled
                    && (releaseNotRequired || !["on-hold", "withdrawn", "released"].includes(status)) && (
                    <label style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 8, cursor: "pointer" }}
                      title="資料の更新・調査など、リリースするものが無いチケットに付けます。付けるとクローズになり、リリースノートには出ません">
                      <input
                        type="checkbox"
                        checked={releaseNotRequired}
                        disabled={releaseNotRequiredSaving}
                        onChange={e => {
                          if (e.target.checked) setShowReleaseNotRequiredConfirm(true);
                          else void handleSetReleaseNotRequired(false);
                        }}
                        style={{ accentColor: "#059669", width: 13, height: 13, cursor: "pointer" }}
                      />
                      <span style={{ fontSize: 11, color: "#6B7280" }}>このチケットはリリース不要（作業のみ）</span>
                      {releaseNotRequiredSaving && <span data-saving="release-not-required" style={{ fontSize: 11, color: "#6B6458" }}><InlineLoading label="保存しています" size={11} /></span>}
                    </label>
                  )}
                </div>
                <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10, padding: "10px 12px", opacity: canEdit ? 1 : 0.65, pointerEvents: canEdit ? "auto" : "none" }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>優先度</p>
                  <CustomSelect
                    value={priority}
                    options={PRIORITY_OPTIONS}
                    onChange={v => { if (canEdit) { setPriority(v as Priority); save({ priority: v }); } }}
                    disabled={!canEdit}
                  />
                </div>
              </div>

              {/* クローズの条件（KAIZEN202612-095）。親チケットだけ。受入待ちの OK ボタンの名前は、ここに書いた確認の種類で決まる */}
              {!ticket.parentId && (
                <div data-close-condition="" style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10, padding: "10px 12px" }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>クローズの条件</p>
                  <textarea
                    value={closeCondition}
                    disabled={!canEdit || !isSupabaseEnabled}
                    rows={2}
                    placeholder={canEdit ? "何をしたらクローズか（例：検証環境で動作確認する／本番でテストする）" : "なし"}
                    onChange={e => { setCloseCondition(e.target.value); closeConditionDraftRef.current = e.target.value; }}
                    onBlur={e => { void saveCloseCondition(e.target.value); }}
                    className={inputCls}
                    style={{ width: "100%", resize: "vertical" as const, fontSize: 12, lineHeight: 1.6, minHeight: 44 }}
                  />
                </div>
              )}

              {/* 分類 */}
              <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10, padding: "10px 12px", opacity: canEdit ? 1 : 0.65, pointerEvents: canEdit ? "auto" : "none" }}>
                <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>分類</p>
                <CustomSelect
                  value={categoryId ?? ""}
                  options={[
                    { value: "", label: "分類なし" },
                    ...categories.map(c => ({ value: c.id, label: c.name })),
                  ]}
                  onChange={v => { if (canEdit) { const val = v || null; setCategoryId(val); save({ category_id: val }); } }}
                  placeholder="分類なし"
                  disabled={!canEdit}
                  // 🌟 修正: プロジェクト画面(CategorySettingsModal)と完全に同一のIDフォーマットを生成
                  onAddOption={async (newLabel) => {
                    if (!isSupabaseEnabled || !projectId) return null;

                    // 💡 プロジェクト画面の「CAT-タイムスタンプ」という正解の命名規則をそのまま再現します
                    const correctIdFormat = `CAT-${Date.now()}`;

                    const { error } = await supabase!
                      .from("ticket_categories")
                      .insert({
                        id: correctIdFormat, // 🌟 これでプロジェクト画面と全く同じ形式になり、制約を突破できます
                        project_id: projectId,
                        name: newLabel.trim()
                      });

                    if (error) {
                      console.error("カテゴリーの追加に失敗しました:", error.message);
                      return null;
                    }

                    // 親のステート（categories）を再取得してプルダウンの選択肢を更新
                    await refreshCategories();

                    // 生成したIDをプルダウンに返して、自動的にその項目を選択状態にする
                    return correctIdFormat;
                  }}
                />
              </div>

              {/* 担当者 */}
              <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10, padding: "10px 12px", position: "relative", opacity: canEdit ? 1 : 0.65 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em" }}>担当者</p>
                  {canEdit && userOrgId && skills.length > 0 && (
                    <button onClick={e => { e.stopPropagation(); setShowRecommend(true); }}
                      title="AIにおすすめ担当者を提案してもらう"
                      style={{ display: "flex", alignItems: "center", gap: 4, padding: "3px 9px", fontSize: 10.5, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(5,150,105,0.35)", background: "#ECFDF5", color: "#059669", cursor: "pointer", whiteSpace: "nowrap" }}
                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#D1FAE5"; }}
                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}>
                      <Sparkles style={{ width: 11, height: 11 }} />自動アサイン
                    </button>
                  )}
                </div>
                <button onClick={e => { e.stopPropagation(); if (canEdit) setAssigneeOpen(o => !o); }}
                  disabled={!canEdit || isPending("assignee")}
                  style={{ width: "100%", background: "transparent", border: "none", outline: "none", fontSize: 13, fontWeight: 600, color: !assignee ? "#C9C4BB" : "#1A1714", cursor: canEdit ? "pointer" : "not-allowed", display: "flex", alignItems: "center", justifyContent: "space-between", padding: 0 }}>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, textAlign: "left" }}>{assigneeLabel}</span>
                  {isPending("assignee") && <span data-saving="assignee" style={{ fontSize: 11, fontWeight: 400, color: "#6B6458", marginRight: 6 }}><InlineLoading label="読み込んでいます" size={11} /></span>}
                  {canEdit && <CaretDown style={{ width: 12, height: 12, color: "#B0A9A4", flexShrink: 0, transform: assigneeOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />}
                </button>
                {canEdit && assigneeOpen && (
                  <div onClick={e => e.stopPropagation()} style={{ position: "absolute", top: "100%", left: 0, right: 0, zIndex: 10, background: "#FFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.12)", overflow: "hidden", marginTop: 4 }}>
                    {projectMemberNames.length === 0
                      ? <p style={{ padding: "10px 12px", fontSize: 12, color: "#B0A9A4" }}>メンバーがいません</p>
                      : projectMemberNames.map(n => (
                        <button key={n} onClick={() => { void saveAssignee(n); setAssigneeOpen(false); }}
                          style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", cursor: "pointer", background: assignee === n ? "#ECFDF5" : "transparent", border: "none", transition: "background 0.10s", textAlign: "left" }}
                          onMouseEnter={e => { const target = e.currentTarget as HTMLElement; if (assignee !== n) target.style.background = "#F4F5F6"; }}
                          onMouseLeave={e => { const target = e.currentTarget as HTMLElement; target.style.background = assignee === n ? "#ECFDF5" : "transparent"; }}>
                          <Avatar name={n} size="xs" />
                          <span style={{ fontSize: 12, fontWeight: 500, color: "#1A1714", flex: 1 }}>{n}</span>
                          {assignee === n && <Check style={{ width: 12, height: 12, color: "#059669", marginLeft: "auto" }} />}
                        </button>
                      ))}
                    <div style={{ padding: "6px 12px", borderTop: "1px solid rgba(26,23,20,0.06)" }}>
                      <button onClick={() => { void saveAssignee(""); setAssigneeOpen(false); }}
                        style={{ fontSize: 11, color: "#B0A9A4", background: "none", border: "none", cursor: "pointer", padding: 0 }}>
                        割り当て解除
                      </button>
                    </div>
                  </div>
                )}
              </div>

              {/* ENHA2-034: 自動アサインのレコメンドモーダル */}
              {showRecommend && userOrgId && (
                <AssigneeRecommendModal
                  orgId={userOrgId}
                  skills={skills}
                  estimatedHours={estimatedH}
                  priority={priority}
                  candidateNames={projectMemberNames.length > 0 ? projectMemberNames : undefined}
                  initialRequired={[]}
                  initialScale={ticket?.devScale ?? null}
                  ticketTitle={ticket?.title}
                  ticketDescription={ticket?.description}
                  ticketPrefixes={ticket?.prefixes}
                  ticketId={ticket?.id}
                  ticketStartDate={startDate}
                  ticketDueDate={dueDate}
                  onClose={() => setShowRecommend(false)}
                  onPick={(name, req, scale) => {
                    void saveAssignee(name);
                    void persistTicketSkills(req, scale);
                  }}
                />
              )}

              {/* 開始日 | 期限日 */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <DatePicker label="開始日" value={startDate} onChange={v => handleDate("start_date", v)} placeholder="年/月/日" disabled={!canEdit} />
                <DatePicker label="期限日" value={dueDate} onChange={v => handleDate("due_date", v)} placeholder="年/月/日" disabled={!canEdit} />
              </div>

              {/* 見積工数 (全幅) */}
              <div>
                <label className={labelCls}>見積工数（開始・終了日から自動計算）</label>
                <div style={{ background: "#F4F5F6", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "#6B6458" }}>
                  <span style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)" }}>{estimatedH}</span>
                  <span style={{ marginLeft: 2 }}> h</span>
                  {estimatedH === 0 && <span style={{ fontSize: 11, color: "#C9C4BB", marginLeft: 8 }}>（開始日・終了日を入力すると自動計算されます）</span>}
                </div>
              </div>

              {/* 実績工数（子チケット）。完了時の自動計測（着手→完了の稼働時間・BRU5-028）を手で直せるようにする。
                  着手を押し忘れた／別作業を挟んだ等で実測が実態と合わないことがあるため。
                  手入力を消すと自動計測の値に戻る（actual_work_hours = null）。 */}
              {ticket.parentId && (() => {
                const autoH = Math.round(calcTicketActualHours({ ...ticket, actualWorkHours: null }) * 10) / 10;
                const shownH = actualWorkHours ?? autoH;
                const isManual = actualWorkHours != null;
                // 空欄で保存 → null（自動計測へ戻す）。数値以外は無視する。
                const commit = () => {
                  const raw = childHoursInput.trim();
                  const n = raw === "" ? null : Math.max(0, Math.round(Number(raw) * 10) / 10);
                  if (n != null && !Number.isFinite(n)) return;
                  setActualWorkHours(n);
                  setEditChildHours(false);
                  void save({ actual_work_hours: n });
                };
                return (
                  <div>
                    <label className={labelCls}>実績工数（かかった時間）</label>
                    <div style={{ background: "#F4F5F6", borderRadius: 10, padding: "10px 14px", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {editChildHours ? (
                        <>
                          <input
                            type="number" min={0} step={0.1} autoFocus
                            value={childHoursInput}
                            onChange={e => setChildHoursInput(e.target.value)}
                            onKeyDown={submitOnEnter(commit, { onCancel: () => setEditChildHours(false) })}
                            style={{ width: 90, padding: "6px 8px", fontSize: 14, fontWeight: 700, color: "#1A1714", background: "#FFF", border: "1px solid rgba(26,23,20,0.14)", borderRadius: 8, fontFamily: "var(--font-mono)" }}
                          />
                          <button onClick={commit}
                            style={{ padding: "6px 14px", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: "pointer", background: "#059669", color: "#FFF" }}>
                            保存
                          </button>
                          <button onClick={() => setEditChildHours(false)}
                            style={{ padding: "6px 12px", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(26,23,20,0.12)", cursor: "pointer", background: "#FFF", color: "#6B6458" }}>
                            キャンセル
                          </button>
                          <span style={{ fontSize: 11, color: "#B0A9A4" }}>空欄で保存すると自動計測に戻ります</span>
                        </>
                      ) : (
                        <>
                          <span style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)" }}>{shownH}</span>
                          <span style={{ fontSize: 13, color: "#6B6458", marginLeft: -4 }}>h</span>
                          <span style={{ fontSize: 11, color: "#B0A9A4" }}>
                            {isManual ? "手入力" : shownH > 0 ? "着手→完了から自動計測" : "着手開始から1分未満の場合は計測されません"}
                          </span>
                          {canEdit && (
                            <button
                              onClick={() => { setChildHoursInput(String(shownH)); setEditChildHours(true); }}
                              style={{ marginLeft: "auto", padding: "5px 12px", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "1px solid rgba(5,150,105,0.30)", cursor: "pointer", background: "#ECFDF5", color: "#059669" }}>
                              修正
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                );
              })()}

              {/* 起票者 | 起票日 */}
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
                <div style={{ background: "#F4F5F6", borderRadius: 10, padding: "10px 12px" }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.07em", marginBottom: 4 }}>起票者</p>
                  <p style={{ fontSize: 13, fontWeight: 600, color: "#1A1714" }}>{createdBy || "—"}</p>
                </div>
                <div style={{ background: "#F4F5F6", borderRadius: 10, padding: "10px 12px" }}>
                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.07em", marginBottom: 4 }}>起票日</p>
                  <p style={{ fontSize: 13, fontWeight: 600, color: "#1A1714" }}>{formatTs(createdAt) || "—"}</p>
                </div>
              </div>
            </div>

            {/* 子チケット一覧 */}
            {!ticket.parentId && (
              <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 12, padding: "14px 16px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
                  <p style={{ fontSize: 11, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 6 }}>
                    <GitBranch style={{ width: 12, height: 12, color: "#059669" }} />
                    子チケット
                    {/* 取下げた子は残作業ではないため、件数の内訳を出して誤読を防ぐ（BRU9-042） */}
                    <span style={{ fontSize: 10, color: "#B0A9A4", fontWeight: 400 }}>
                      ({childTickets.length}件{(() => {
                        const withdrawn = childTickets.filter(c => c.status === "withdrawn").length;
                        return withdrawn > 0 ? ` / 取下${withdrawn}` : "";
                      })()})
                    </span>
                    {/* 🌟 追加(BRU11-046): 子チケットの実績工数の合計。親の完了時はこの値が
                        「開始 → レビュー依頼」の工数の初期値として入る。 */}
                    {childTickets.length > 0 && (
                      <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: "#ECFDF5", color: "#059669", fontFamily: "var(--font-mono)", flexShrink: 0 }}
                        title="子チケットの実績工数の合計">
                        実績合計 {childActualHoursTotal}H
                      </span>
                    )}
                    {/* KAIZEN2611-020 子チケットの未確認の合計 */}
                    <UnackedCommentChip count={childUnackedTotal} compact />
                  </p>
                  {canEdit && (
                    plan.featureChildTickets ? (
                      <button onClick={() => setShowCreateChild(true)}
                        style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 10px", background: "#ECFDF5", color: "#059669", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(5,150,105,0.20)", cursor: "pointer" }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#D1FAE5"; }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}>
                        <Plus style={{ width: 11, height: 11 }} />子チケット作成
                      </button>
                    ) : (
                      <PlanTooltip text="現在のプランではご利用できません" active={true} placement="bottom-left">
                        <button style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 10px", background: "#F4F5F6", color: "#C9C4BB", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(26,23,20,0.08)", cursor: "not-allowed", opacity: 0.6 }}>
                          <Plus style={{ width: 11, height: 11 }} />子チケット作成
                        </button>
                      </PlanTooltip>
                    )
                  )}
                </div>
                {childTickets.length === 0 ? (
                  <div style={{ padding: "12px 0", textAlign: "center" as const, color: "#C9C4BB", fontSize: 12, border: "1.5px dashed rgba(26,23,20,0.10)", borderRadius: 8 }}>
                    子チケットはありません
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {childTickets.map(child => {
                      const ctsm = getTicketStatusMeta(child.status, child.progress);
                      const cPriBg = child.priority === "high" ? "#FEF2F2" : child.priority === "medium" ? "#FFFBEB" : "#F0F9FF";
                      const cPriColor = child.priority === "high" ? "#DC2626" : child.priority === "medium" ? "#D97706" : "#0284C7";
                      const cPriLabel = child.priority === "high" ? "高" : child.priority === "medium" ? "中" : "低";
                      // 子チケットの実績工数（モニター用・BRU5-028）。集計はしないが各子の所要時間を帯に表示する。
                      const childHours = Math.round(calcTicketActualHours(child) * 10) / 10;
                      // 保留/取下の子は一覧画面と同じくグレーアウトして「止まっている」ことを一目で分かるようにする（BRU9-042）
                      const isChildPaused = child.status === "on-hold" || child.status === "withdrawn";
                      const childBg = isChildPaused ? "#F5F5F4" : "#FAFAF8";
                      return (
                        <div key={child.id}
                          onClick={() => onSelectTicket?.(child)}
                          style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", borderRadius: 8, border: "1px solid rgba(26,23,20,0.07)", background: childBg, opacity: isChildPaused ? 0.65 : 1, cursor: onSelectTicket ? "pointer" : "default", transition: "background 0.1s" }}
                          onMouseEnter={e => { if (onSelectTicket) (e.currentTarget as HTMLElement).style.background = isChildPaused ? "#ECECEB" : "#F0F9F5"; }}
                          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = childBg; }}>
                          <span style={{ fontSize: 10, fontFamily: "var(--font-mono)", color: "#059669", fontWeight: 700, flexShrink: 0 }}>{child.wbs}</span>
                          <span style={{ fontSize: 12, fontWeight: 500, color: "#1A1714", flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{child.title}</span>
                          {/* KAIZEN2611-020 自分宛ての未確認のコメント。タイトルが … で切れても切れない（flexShrink: 0） */}
                          <UnackedCommentChip count={childUnackedCounts.get(child.id) ?? 0} compact />
                          <ChildHoursBadge hours={childHours} />
                          <span style={{ fontSize: 9, fontWeight: 700, padding: "2px 7px", borderRadius: 20, background: ctsm.bg, color: ctsm.color, flexShrink: 0 }}>{ctsm.label}</span>
                          <span style={{ fontSize: 9, fontWeight: 700, padding: "2px 7px", borderRadius: 20, background: cPriBg, color: cPriColor, flexShrink: 0 }}>{cPriLabel}</span>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* 詳細 + 画像 + ファイル */}
            <div
              onPaste={e => {
                // 🌟 BRU9-044: Excel等の表コピーは表HTMLと画像が同時にクリップボードに載るため、
                //   表として貼り付けたいケースで画像添付が増えてしまう。表があれば画像は拾わない。
                if (clipboardHasTable(e.clipboardData)) return;
                const items = Array.from(e.clipboardData?.items ?? []);
                const imgFiles = items.filter(i => i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean) as File[];
                if (imgFiles.length === 0) return;
                e.preventDefault();
                addTicketImages(imgFiles);
              }}
              onDragOver={e => { e.preventDefault(); setImageDragOver(true); }}
              onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setImageDragOver(false); }}
              onDrop={e => {
                e.preventDefault();
                setImageDragOver(false);
                if (!canEdit) return;
                // 画像は画像添付へ、それ以外はファイル添付へ振り分ける
                const dropped = Array.from(e.dataTransfer.files);
                const imgs = dropped.filter(f => f.type.startsWith("image/"));
                const others = dropped.filter(f => !f.type.startsWith("image/"));
                if (imgs.length > 0) addTicketImages(imgs);
                if (others.length > 0) void addTicketFiles(others);
              }}
            >
              <div style={{ marginBottom: 7 }}>
                <p style={{ fontSize: 9, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase", letterSpacing: "0.07em" }}>詳細</p>
              </div>
              <div id="panel-description-section">
                <RichEditor value={description} readOnly={!canEdit} onChange={v => { if (canEdit) { setDescription(v); saveDescriptionDebounced(v); } }} onSubmit={() => { if (canEdit) saveDescriptionImmediate(description); }} placeholder="チケットの詳細説明、要件、受け入れ条件" minHeight={300} maxHeight={300} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
              </div>
              {canEdit && (
                <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", border: `1.5px dashed ${imageDragOver ? "rgba(5,150,105,0.5)" : "rgba(26,23,20,0.10)"}`, borderRadius: 9, cursor: "pointer", background: imageDragOver ? "rgba(5,150,105,0.04)" : "#FAFAF8", marginTop: 8, transition: "border-color 0.15s, background 0.15s" }}>
                  <ImageIcon style={{ width: 13, height: 13, color: imageDragOver ? "#059669" : "#B0A9A4" }} />
                  <span style={{ fontSize: 12, color: imageDragOver ? "#059669" : "#B0A9A4" }}>
                    {imageDragOver ? "ドロップして追加" : "クリックして画像を追加、または Ctrl+V / ドラッグ&ドロップ"}
                  </span>
                  <input type="file" accept="image/*" multiple style={{ display: "none" }}
                    onChange={e => { addTicketImages(e.target.files || []); e.target.value = ""; }} />
                </label>
              )}
              {imagesUploading > 0 && <div style={{ marginTop: 6 }}><UploadingNote count={imagesUploading} /></div>}
              {ticketImages.length > 0 && (
                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                  {ticketImages.map((img, i) => (
                    <div key={i} style={{ position: "relative" }}>
                      <img src={img} alt="" onClick={() => openLightbox(ticketImages, i)}
                        style={{ width: 80, height: 80, objectFit: "cover", borderRadius: 7, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                      <button onClick={() => copyImageToClipboard(img)}
                        style={{ position: "absolute", top: -5, right: 15, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                        title="画像をコピー">
                        {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                      </button>
                      {canEdit && (
                        <button onClick={() => removeTicketImage(i)} disabled={!!removingImage} aria-busy={removingImage === img || undefined} title="画像を外す"
                          style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: removingImage === img ? "progress" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", color: "#FFF" }}>
                          {removingImage === img ? <BtnSpinner size={9} inFlex /> : <X style={{ width: 9, height: 9, color: "#FFF" }} />}
                        </button>
                      )}
                    </div>
                  ))}
                </div>
              )}

              {/* 添付ファイル（画像以外）。閲覧のみの人にも一覧とDLは見せる */}
              {(canEdit || attachments.length > 0) && (
                <div style={{ marginTop: 12 }}>
                  <p style={{ fontSize: 9, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>添付ファイル</p>
                  <FileAttachments
                    items={attachments.map(a => ({ id: a.id, fileName: a.fileName, fileSize: a.fileSize, url: a.fileUrl }))}
                    onAdd={files => { void addTicketFiles(files); }}
                    onRemove={id => { void removeTicketFile(id); }}
                    onDownload={downloadTicketFile}
                    readOnly={!canEdit}
                    uploading={uploadingAttachment}
                  />
                </div>
              )}
            </div>

            {/* ── ブランチ（どの親のブランチまで入ったか。関連PRと同じ条件で出す） ── */}
            {projectId && ticket.id && (
              <TicketBranchSection projectId={projectId} projectSlug={projectSlug} ticketId={ticket.id} parentId={ticket.parentId} status={status} />
            )}

            {/* ── 手で流す SQL（GitHub の自動処理が動かなかったときに AI が送ったもの。無ければ自前で消える。KAIZEN202612-105） ── */}
            {ticket.id && <TicketManualSqlSection ticketId={ticket.id} />}

            {/* ── 関連PR（GitHub連携。権限とリポジトリ紐付けが無ければ自前で消える） ── */}
            {projectId && ticket.id && (
              <div ref={prSectionRef}>
                <TicketPrSection
                  projectId={projectId}
                  projectSlug={projectSlug}
                  ticketId={ticket.id}
                  wbs={ticket.wbs}
                  ticketStatus={status}
                  prLinkWaived={prLinkWaived}
                  guide={prGuide}
                  onStateChange={handlePrStateChange}
                  onWaiveChange={w => {
                    setPrLinkWaived(w);
                    onUpdated?.();
                    // リリース待ちでリリース日が今日以前なら、PR不要にした時点でクローズにする（KAIZEN2611-006）
                    if (w) void closeWaivedIfDueHere({ status, prLinkWaived: true, releaseDate: releaseDate || null, isReleaseDateUndecided });
                  }}
                  onLinked={() => onUpdated?.()}
                />
              </div>
            )}

            {/* ── Review flow + Source files ── */}
            {(reviewRequestComments.length > 0 || isAssignee || userName === reviewerName) && (
              <div style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 12, padding: "14px 16px" }}>
                <p style={{ fontSize: 11, fontWeight: 700, color: "#1A1714", marginBottom: 12 }}>
                  レビューフロー
                  {status === "in-review" && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: "#F5F3FF", color: "#7C3AED", marginLeft: 8 }}>審査中</span>}
                  {hasBeenApproved && status !== "in-review" && <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: "#ECFDF5", color: "#059669", marginLeft: 8 }}>承認済み</span>}
                </p>

                {reviewRequestComments.length > 0 && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, marginBottom: 14 }}>
                    {reviewRequestComments.map((reqComment, idx) => {
                      const round = idx + 1;
                      const outcome = roundOutcomes[idx];
                      const roundFiles = filesByRound[round] ?? [];
                      const color = outcome === "approved" ? "#059669" : outcome === "revision" ? "#D97706" : outcome === "withdrawn" ? "#6B7280" : "#7C3AED";
                      const bg = outcome === "approved" ? "#ECFDF5" : outcome === "revision" ? "#FFF7ED" : outcome === "withdrawn" ? "#F4F5F6" : "#F5F3FF";
                      const border = outcome === "approved" ? "rgba(5,150,105,0.15)" : outcome === "revision" ? "rgba(217,119,6,0.15)" : outcome === "withdrawn" ? "rgba(107,114,128,0.15)" : "rgba(124,58,237,0.15)";
                      const label = outcome === "approved" ? "✅ レビュー承認" : outcome === "revision" ? "⚠️ 修正依頼" : outcome === "withdrawn" ? "↩ 取り下げ" : "🔄 審査中";

                      const isExpanded = expandedRounds.has(idx);
                      const reqIdx = comments.findIndex(c => c.id === reqComment.id);
                      const nextReqIdx = idx + 1 < reviewRequestComments.length
                        ? comments.findIndex(c => c.id === reviewRequestComments[idx + 1].id)
                        : comments.length;
                      const roundReviewComments = comments.slice(reqIdx + 1, nextReqIdx).filter(
                        c => c.commentType === "revision_request" || c.commentType === "review_approved" || c.commentType === "review_withdrawn"
                      );
                      const roundImages = [
                        ...(reqComment.images ?? []),
                        ...roundReviewComments.flatMap(c => c.images ?? []),
                      ];
                      const fileCount = roundFiles.length;
                      const imgCount = roundImages.length;

                      return (
                        <div key={idx} style={{ borderRadius: 8, border: `1px solid ${border}`, overflow: "hidden" }}>
                          <button
                            onClick={() => setExpandedRounds(prev => {
                              const next = new Set(prev);
                              if (next.has(idx)) next.delete(idx); else next.add(idx);
                              return next;
                            })}
                            style={{ width: "100%", display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", background: bg, border: "none", cursor: "pointer", textAlign: "left" as const }}
                          >
                            <span style={{ fontSize: 11, fontWeight: 700, color }}>第{round}回</span>
                            {reviewerName && (
                              <span style={{ fontSize: 10, color: color, opacity: 0.7 }}>→ {reviewerName}</span>
                            )}
                            <span style={{ fontSize: 10, color }}>{label}</span>
                            <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 6 }}>
                              {(fileCount > 0 || imgCount > 0) && (
                                <span style={{ fontSize: 9, color, opacity: 0.75 }}>
                                  {[fileCount > 0 && `${fileCount}ファイル`, imgCount > 0 && `${imgCount}画像`].filter(Boolean).join(" · ")}
                                </span>
                              )}
                              <ChevronDown style={{ width: 13, height: 13, color, transform: isExpanded ? "rotate(180deg)" : "none", transition: "transform 0.2s" }} />
                            </div>
                          </button>

                          {isExpanded && (
                            <div style={{ padding: "10px 12px", background: "#FAFAF8", borderTop: `1px solid ${border}`, display: "flex", flexDirection: "column", gap: 10 }}>
                              {roundFiles.length > 0 && (
                                <div>
                                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.07em", marginBottom: 5 }}>ソースファイル</p>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                                    {roundFiles.map(f => (
                                      <div key={f.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                        <FileCode2 style={{ width: 11, height: 11, color: "#059669", flexShrink: 0 }} />
                                        {f.fileUrl
                                          ? <a href={f.fileUrl} target="_blank" rel="noreferrer" style={{ flex: 1, fontSize: 11, color: "#059669", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f.fileName}</a>
                                          : <span style={{ flex: 1, fontSize: 11, color: "#1A1714", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{f.fileName}</span>}
                                        {isAssignee && (
                                          <button onClick={() => void handleDeleteSourceFile(f.id)} disabled={isPending(`src:${f.id}`)} title="削除" style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: isPending(`src:${f.id}`) ? "progress" : "pointer", color: "#D5D0CB", flexShrink: 0 }}
                                            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                                            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                            {isPending(`src:${f.id}`) ? <BtnSpinner size={11} inFlex /> : <Trash2 style={{ width: 11, height: 11 }} />}
                                          </button>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {roundImages.length > 0 && (
                                <div>
                                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.07em", marginBottom: 5 }}>添付画像</p>
                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                                    {roundImages.map((img, i) => (
                                      <div key={i} style={{ position: "relative" }}>
                                        <img src={img} alt="" onClick={() => openLightbox(roundImages, i)}
                                          style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                        <button onClick={() => copyImageToClipboard(img)}
                                          style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                          title="画像をコピー">
                                          {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                </div>
                              )}

                              {roundReviewComments.length > 0 && (
                                <div>
                                  <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase" as const, letterSpacing: "0.07em", marginBottom: 5 }}>レビューコメント</p>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                                    {roundReviewComments.map(c => {
                                      const isRevision = c.commentType === "revision_request";
                                      const cColor = isRevision ? "#D97706" : "#059669";
                                      const cBg = isRevision ? "#FFF7ED" : "#ECFDF5";
                                      const cBorder = isRevision ? "rgba(217,119,6,0.15)" : "rgba(5,150,105,0.15)";
                                      const cLabel = isRevision ? "⚠️ 修正依頼" : "✅ 承認";
                                      return (
                                        <div key={c.id} style={{ display: "flex", gap: 7 }}>
                                          <Avatar name={c.userName} size="xs" />
                                          <div style={{ flex: 1, minWidth: 0 }}>
                                            <div style={{ display: "flex", alignItems: "center", gap: 5, marginBottom: 4, flexWrap: "wrap" as const }}>
                                              <span style={{ fontSize: 11, fontWeight: 700, color: "#1A1714" }}>{c.userName}</span>
                                              <span style={{ fontSize: 9, fontWeight: 700, color: cColor, background: cBg, padding: "1px 6px", borderRadius: 20, border: `1px solid ${cBorder}` }}>{cLabel}</span>
                                              <span style={{ fontSize: 9, color: "#C9C4BB" }}>{formatTs(c.createdAt)}</span>
                                            </div>
                                            {(c.content || (c.images?.length ?? 0) > 0) && (
                                              <div style={{ background: cBg, border: `1px solid ${cBorder}`, borderRadius: 7, padding: "8px 10px" }}>
                                                {c.content && <RichEditor value={c.content} readOnly minHeight={20} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />}
                                                {(c.images?.length ?? 0) > 0 && (
                                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginTop: c.content ? 5 : 0 }}>
                                                    {(c.images ?? []).map((img, i) => (
                                                      <div key={i} style={{ position: "relative" }}>
                                                        <img src={img} alt="" onClick={() => openLightbox((c.images ?? []), i)}
                                                          style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                                        <button onClick={() => copyImageToClipboard(img)}
                                                          style={{ position: "absolute", top: -5, right: -5, width: 16, height: 16, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                                          title="画像をコピー">
                                                          {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                                        </button>
                                                      </div>
                                                    ))}
                                                  </div>
                                                )}
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })}
                                  </div>
                                </div>
                              )}

                              {roundFiles.length === 0 && roundImages.length === 0 && roundReviewComments.length === 0 && (
                                <p style={{ fontSize: 11, color: "#C9C4BB", textAlign: "center" as const }}>添付ファイル・コメントなし</p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

                {isAssignee && (
                  status === "todo" ? (
                    <div style={{ padding: "16px", background: "#FFF7ED", borderRadius: 9, border: "1px solid rgba(217,119,6,0.20)", textAlign: "center" as const }}>
                      <p style={{ fontSize: 13, fontWeight: 700, color: "#D97706", marginBottom: 4 }}>まず着手を開始してください</p>
                      <p style={{ fontSize: 12, color: "#9E9690" }}>「着手開始」ボタンを押してから<br />レビュー依頼を送信できます</p>
                    </div>
                  ) : (hasBeenApproved && !showReReviewForm && (status === "review-done" || status === "stg-test" || status === "uat")) ? (
                    <div style={{ padding: "12px 14px", background: "#ECFDF5", borderRadius: 9, border: "1px solid rgba(5,150,105,0.20)" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <div>
                          <p style={{ fontSize: 12, fontWeight: 700, color: "#059669" }}>✅ レビューが承認されています</p>
                          <p style={{ fontSize: 11, color: "#9E9690", marginTop: 3 }}>再度レビューを依頼できます</p>
                        </div>
                        <button
                          onClick={() => setShowReReviewForm(true)}
                          style={{ flexShrink: 0, padding: "6px 14px", background: "#7C3AED", color: "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 8, border: "none", cursor: "pointer", whiteSpace: "nowrap" as const }}
                          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#6D28D9"; }}
                          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#7C3AED"; }}
                        >
                          再レビュー依頼
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div
                      onPaste={e => pasteImage(e, setReviewImages, `tickets/${ticket.id}/comments`, "review")}
                      onDragOver={e => { e.preventDefault(); setFileDragOver(true); }}
                      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setFileDragOver(false); }}
                      onDrop={async e => {
                        e.preventDefault();
                        setFileDragOver(false);
                        if (!e.dataTransfer.files.length) return;
                        Array.from(e.dataTransfer.files).forEach(f => {
                          if (f.type.startsWith("image/")) {
                            uploadCommentImage(f, "review").then(url => { if (url) setReviewImages(prev => [...prev, url]); });
                          } else {
                            setReviewFiles(prev => [...prev, { name: f.name, file: f }]);
                          }
                        });
                      }}
                    >
                      <div style={{ marginBottom: 10 }}>
                        <label className={labelCls}>レビュアー</label>
                        <div ref={reviewerDropRef} style={{ position: "relative" }}>
                          <button onClick={() => { if (status !== "in-review") setReviewerOpen(o => !o); }}
                            style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "space-between", background: status === "in-review" ? "#F4F5F6" : reviewerOpen ? "#FFF" : "#F7F8F9", border: `1px solid ${reviewerOpen ? "#059669" : "rgba(26,23,20,0.12)"}`, borderRadius: 10, padding: "9px 12px", fontSize: 13, color: reviewerName ? "#1A1714" : "#B0A9A4", cursor: status === "in-review" ? "default" : "pointer", outline: "none", opacity: status === "in-review" ? 0.7 : 1, boxShadow: reviewerOpen ? "0 0 0 3px rgba(5,150,105,0.08)" : "none", transition: "all 0.15s", textAlign: "left" as const }}>
                            <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{reviewerName || "レビュアーを選択"}</span>
                            <CaretDown style={{ width: 12, height: 12, color: "#B0A9A4", flexShrink: 0, transform: reviewerOpen ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />
                          </button>
                          {reviewerOpen && (
                            <div style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, zIndex: 20, background: "#FFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.12)", overflow: "hidden" }}>
                              <button onClick={() => { setReviewerName(""); setReviewerOpen(false); }}
                                style={{ width: "100%", padding: "8px 12px", textAlign: "left" as const, background: !reviewerName ? "#ECFDF5" : "transparent", border: "none", cursor: "pointer", fontSize: 12, color: "#B0A9A4" }}
                                onMouseEnter={e => { if (reviewerName) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = !reviewerName ? "#ECFDF5" : "transparent"; }}>
                                レビュアーを選択
                              </button>
                              {[...new Set([
                                ...(isAssignee && userName ? [userName] : []),
                                ...reviewerEligibleNames.filter(n => projectMemberNames.length === 0 || projectMemberNames.includes(n)),
                              ])].map(n => (
                                <button key={n} onClick={() => { setReviewerName(n); setReviewerOpen(false); }}
                                  style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: reviewerName === n ? "#ECFDF5" : "transparent", border: "none", cursor: "pointer", fontSize: 12, color: reviewerName === n ? "#059669" : "#1A1714", textAlign: "left" as const, transition: "background 0.1s" }}
                                  onMouseEnter={e => { if (reviewerName !== n) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = reviewerName === n ? "#ECFDF5" : "transparent"; }}>
                                  <Avatar name={n} size="xs" />
                                  <span style={{ flex: 1 }}>{n}</span>
                                  {reviewerName === n && <Check style={{ width: 11, height: 11, color: "#059669", marginLeft: "auto" }} />}
                                </button>
                              ))}
                            </div>
                          )}
                        </div>
                      </div>
                      <div style={{ marginBottom: 10 }}>
                        <p style={{ fontSize: 9, color: "#B0A9A4", fontWeight: 700, textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 5 }}>レビュー依頼内容</p>
                        <div style={{ opacity: status === "in-review" ? 0.6 : 1, pointerEvents: status === "in-review" ? "none" : "auto" }}>
                          <RichEditor value={reviewContent} onChange={setReviewContent} onSubmit={() => { if (canSendReview) void handleReviewRequest(); }} placeholder="レビューしてほしい内容・確認ポイントを入力" minHeight={80} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                        </div>
                      </div>
                      {fileDragOver && (
                        <div style={{ border: "2px dashed rgba(5,150,105,0.5)", borderRadius: 8, padding: "10px", textAlign: "center", color: "#059669", fontSize: 11, fontWeight: 600, background: "rgba(5,150,105,0.04)", marginBottom: 8 }}>
                          ドロップしてファイルを追加
                        </div>
                      )}
                      {reviewFiles.length > 0 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 10 }}>
                          {reviewFiles.map((rf, i) => (
                            <div key={i} style={{ display: "flex", alignItems: "center", gap: 5, background: "#F4F5F6", borderRadius: 6, padding: "4px 8px", fontSize: 11, color: "#6B6458" }}>
                              <FileCode2 style={{ width: 11, height: 11, color: "#059669" }} />{rf.name}
                              <button onClick={() => setReviewFiles(prev => prev.filter((_, j) => j !== i))} style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 0 }}>×</button>
                            </div>
                          ))}
                        </div>
                      )}
                      {reviewImages.length > 0 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 10 }}>
                          {reviewImages.map((img, i) => (
                            <div key={i} style={{ position: "relative" }}>
                              <img src={img} alt="" onClick={() => openLightbox(reviewImages, i)}
                                style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                              <button onClick={() => copyImageToClipboard(img)}
                                style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                title="画像をコピー">
                                {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                              </button>
                              <button onClick={() => setReviewImages(prev => prev.filter((_, j) => j !== i))}
                                style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                <X style={{ width: 8, height: 8, color: "#FFF" }} />
                              </button>
                            </div>
                          ))}
                        </div>
                      )}
                      <div style={{ display: "flex", gap: 8 }}>
                        <label style={{ display: "flex", alignItems: "center", gap: 5, padding: "7px 12px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, fontWeight: 600, borderRadius: 8, cursor: "pointer", border: "1px solid rgba(26,23,20,0.10)", flexShrink: 0, opacity: status === "in-review" ? 0.5 : 1, pointerEvents: status === "in-review" ? "none" : "auto" }}>
                          <ImageIcon style={{ width: 12, height: 12 }} />画像添付（Ctrl+V 可）
                          <input type="file" accept="image/*" multiple style={{ display: "none" }}
                            onChange={async e => {
                              for (const f of Array.from(e.target.files || [])) {
                                if (!f.type.startsWith("image/")) continue;
                                const url = await uploadCommentImage(f, "review");
                                if (url) setReviewImages(prev => [...prev, url]);
                              }
                              e.target.value = "";
                            }} />
                        </label>
                        {commentUploadNote("review")}
                        <label style={{ display: "flex", alignItems: "center", gap: 5, padding: "7px 12px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, fontWeight: 600, borderRadius: 8, cursor: "pointer", border: "1px solid rgba(26,23,20,0.10)", flexShrink: 0, opacity: status === "in-review" ? 0.5 : 1, pointerEvents: status === "in-review" ? "none" : "auto" }}>
                          <Paperclip style={{ width: 12, height: 12 }} />ファイル添付
                          <input type="file" multiple style={{ display: "none" }} onChange={e => { Array.from(e.target.files || []).forEach(f => setReviewFiles(prev => [...prev, { name: f.name, file: f }])); e.target.value = ""; }} />
                        </label>
                        {showReReviewForm && (
                          <button
                            onClick={() => { setShowReReviewForm(false); setReviewContent(""); setReviewFiles([]); setReviewImages([]); }}
                            style={{ padding: "7px 12px", background: "#F4F5F6", color: "#6B7280", fontSize: 11, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(107,114,128,0.25)", cursor: "pointer", flexShrink: 0 }}
                            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#E9EAEB"; }}
                            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                          >
                            キャンセル
                          </button>
                        )}
                        <button onClick={handleReviewRequest} disabled={!canSendReview}
                          style={{ flex: 1, padding: "7px 14px", background: canSendReview ? "#7C3AED" : "#F4F5F6", color: canSendReview ? "#FFF" : "#B0A9A4", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: canSendReview ? "pointer" : "not-allowed" }}>
                          {status === "in-review" ? "レビュー依頼中" : "レビュー依頼を送信"}
                        </button>
                      </div>
                      {status === "in-review" && (
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
                          <p style={{ fontSize: 10, color: "#7C3AED" }}>修正依頼を受けてから再度送信できます</p>
                          {canWithdrawReview && (
                            <button
                              onClick={handleWithdrawReview}
                              style={{ padding: "5px 12px", background: "#F4F5F6", color: "#6B7280", fontSize: 11, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(107,114,128,0.25)", cursor: "pointer" }}
                              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#E9EAEB"; }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                            >
                              ↩ レビュー取り下げ
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  )
                )}
              </div>
            )}

            {/* Comments */}
            <div>
              <p style={{ fontSize: 9, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 10 }}>コメント ({comments.length})</p>
              {unackedInOrder.length > 0 && (
                <button onClick={jumpToFirstUnacked} title="最初の未確認のコメントへ移動"
                  style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", marginBottom: 12, padding: "7px 12px", borderRadius: 8, border: "1px solid rgba(249,115,22,0.40)", background: "#FFF7ED", color: "#C2410C", fontSize: 11, fontWeight: 700, cursor: "pointer", textAlign: "left" as const }}>
                  💬 未確認のコメントが{unackedInOrder.length}件あります
                </button>
              )}

              {topLevelComments.map(c => {
                const isOwn = c.userName === userName;
                const isReviewReq = c.commentType === "review_request";
                const isRevisionReq = c.commentType === "revision_request";
                const isApproved = c.commentType === "review_approved";
                const isWithdrawn = c.commentType === "review_withdrawn";
                const isStatusChange = c.commentType === "status_change";
                // 引継ぎは status_change のような1行の区切り表示ではなく、
                // 本文（実績・理由）まで読めるシステムコメントとして出す
                const isHandover = c.commentType === "handover";
                const isSystem = isReviewReq || isRevisionReq || isApproved || isWithdrawn || isStatusChange || isHandover;

                const sysColor = isReviewReq ? "#7C3AED" : isRevisionReq ? "#D97706" : isApproved ? "#059669" : isHandover ? "#0284C7" : isWithdrawn ? "#6B7280" : "#6B7280";
                const sysBg = isReviewReq ? "#F5F3FF" : isRevisionReq ? "#FFF7ED" : isApproved ? "#ECFDF5" : isHandover ? "#F0F9FF" : isWithdrawn ? "#F4F5F6" : "#F4F5F6";
                const sysBorder = isReviewReq ? "rgba(124,58,237,0.15)" : isRevisionReq ? "rgba(217,119,6,0.15)" : isApproved ? "rgba(5,150,105,0.15)" : isHandover ? "rgba(2,132,199,0.18)" : isWithdrawn ? "rgba(107,114,128,0.15)" : "rgba(26,23,20,0.08)";
                const sysLabel = isReviewReq ? `レビュー依頼${reviewerName ? ` → ${reviewerName}` : ""}` : isRevisionReq ? "修正依頼（差戻し）" : isApproved ? "✅ レビュー承認" : isHandover ? "🔁 担当の引継ぎ" : isWithdrawn ? "↩ 取り下げ" : "";

                if (isStatusChange) {
                  return (
                    <div key={c.id} style={{ margin: "6px 0" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <div style={{ flex: 1, height: 1, background: "rgba(26,23,20,0.06)" }} />
                        <Avatar name={c.userName} size="xs" />
                        <span style={{ fontSize: 10, fontWeight: 600, color: "#9E9690", whiteSpace: "nowrap" as const }}>{c.userName}</span>
                        <span style={{ fontSize: 10, color: "#C9C4BB", whiteSpace: "nowrap" as const }}>{formatTs(c.createdAt)}</span>
                        <span style={{ fontSize: 10, color: "#9E9690", whiteSpace: "nowrap" as const }}>{c.content.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim()}</span>
                        <div style={{ flex: 1, height: 1, background: "rgba(26,23,20,0.06)" }} />
                      </div>
                    </div>
                  );
                }

                if (isSystem) {
                  const isLatestReviewReq = isReviewReq && c.id === latestReviewReqId;
                  const showReviewForm = isLatestReviewReq && canReview && status === "in-review" && editingId !== c.id;
                  return (
                    <div key={c.id} style={{ display: "flex", gap: 10, marginBottom: 14 }}>
                      <Avatar name={c.userName} size="xs" />
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div id={`panel-comment-${c.id}`} style={{ borderRadius: 8 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, flexWrap: "wrap" as const }}>
                            <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{c.userName}</span>
                            <span style={{ fontSize: 10, fontWeight: 700, color: sysColor, background: sysBg, padding: "2px 8px", borderRadius: 20, border: `1px solid ${sysBorder}`, flexShrink: 0 }}>{sysLabel}</span>
                            <span style={{ fontSize: 10, color: "#C9C4BB" }}>{formatTs(c.createdAt)}</span>
                            <div style={{ marginLeft: "auto", display: "flex", gap: 4 }}>
                              {isOwn && editingId !== c.id && (
                                <button onClick={() => handleEditComment(c)} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: "#D5D0CB" }}
                                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                  <Pencil style={{ width: 11, height: 11 }} />
                                </button>
                              )}
                              {isOwn && (
                                <button onClick={() => void handleDeleteComment(c.id)} disabled={isPending(`del:${c.id}`)} title="削除" style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: isPending(`del:${c.id}`) ? "progress" : "pointer", color: "#D5D0CB" }}
                                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                  {isPending(`del:${c.id}`) ? <BtnSpinner size={11} inFlex /> : <Trash2 style={{ width: 11, height: 11 }} />}
                                </button>
                              )}
                              <button onClick={() => { setReplyingToId(replyingToId === c.id ? null : c.id); setReplyText(""); setReplyImages([]); }} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: replyingToId === c.id ? "#0284C7" : "#D5D0CB" }}
                                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
                                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = replyingToId === c.id ? "#0284C7" : "#D5D0CB"; }}
                                title="返信">
                                <CornerDownRight style={{ width: 11, height: 11 }} />
                              </button>
                              {projectSlug && ticket.wbs && (
                                <CommentLinkMenu projectSlug={projectSlug} wbs={ticket.wbs} commentId={c.id} content={c.content} onError={showAlert}
                                onContinue={canContinueImplement ? () => setContinueFrom({ id: c.id, authorName: c.authorName, content: c.content }) : undefined} />
                              )}
                            </div>
                          </div>
                          {editingId === c.id ? (
                            <div onPaste={e => pasteImage(e, setEditImages, `tickets/${ticket.id}/comments`, "edit")}>
                              <RichEditor value={editContent} onChange={setEditContent} onSubmit={() => void handleSaveEdit(c.id)} minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                              {editImages.length > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                  {editImages.map((img, i) => (
                                    <div key={i} style={{ position: "relative" }}>
                                      <img src={img} alt="" onClick={() => openLightbox(editImages, i)}
                                        style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                      <button onClick={() => copyImageToClipboard(img)}
                                        style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                        title="画像をコピー">
                                        {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                      </button>
                                      <button onClick={() => setEditImages(prev => prev.filter((_, j) => j !== i))}
                                        style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                        <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
                                <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                  <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                  <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                    onChange={async e => {
                                      for (const f of Array.from(e.target.files || [])) {
                                        if (!f.type.startsWith("image/")) continue;
                                        const url = await uploadCommentImage(f, "edit");
                                        if (url) setEditImages(prev => [...prev, url]);
                                      }
                                      e.target.value = "";
                                    }} />
                                </label>
                                {commentUploadNote("edit")}
                                <div style={{ display: "flex", gap: 6 }}>
                                  <button onClick={() => void handleSaveEdit(c.id)} disabled={isPending(`edit:${c.id}`)} style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#059669", color: "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: isPending(`edit:${c.id}`) ? "progress" : "pointer" }}>
                                    <Check style={{ width: 11, height: 11 }} />保存{isPending(`edit:${c.id}`) && <BtnSpinner size={11} inFlex />}
                                  </button>
                                  <button onClick={() => { setEditingId(null); setEditImages([]); }} style={{ padding: "5px 10px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                                </div>
                              </div>
                            </div>
                          ) : (
                            (c.content || c.images?.length > 0) && (
                              <div data-comment-box style={{ background: sysBg, border: `1px solid ${sysBorder}`, borderRadius: 8, padding: "10px 12px", marginBottom: showReviewForm ? 10 : 0 }}>
                                {c.content && <RichEditor value={c.content} readOnly minHeight={20} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />}
                                {c.images?.length > 0 && (
                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: c.content ? 6 : 0 }}>
                                    {c.images.map((img, i) => (
                                      <div key={i} style={{ position: "relative" }}>
                                        <img src={img} alt="" onClick={() => openLightbox(c.images, i)}
                                          style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                        <button onClick={() => copyImageToClipboard(img)}
                                          style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                          title="画像をコピー">
                                          {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                                        </button>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                            )
                          )}
                        </div>
                        {/* Replies */}
                        {(repliesByParent.get(c.id) ?? []).map(reply => {
                          const isOwnReply = reply.userName === userName;
                          return (
                            <div key={reply.id} id={`panel-comment-${reply.id}`} style={{ display: "flex", gap: 8, marginTop: 10, paddingLeft: 12, borderLeft: "2px solid rgba(26,23,20,0.07)" }}>
                              <Avatar name={reply.userName} size="xs" />
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                                  <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{reply.userName}</span>
                                  <span style={{ fontSize: 10, color: "#C9C4BB" }}>{formatTs(reply.createdAt)}</span>
                                  <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
                                    {renderAckToggle(reply)}
                                    {isOwnReply && editingId !== reply.id && (
                                      <button onClick={() => handleEditComment(reply)} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: "#D5D0CB" }}
                                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                        <Pencil style={{ width: 11, height: 11 }} />
                                      </button>
                                    )}
                                    {isOwnReply && (
                                      <button onClick={() => void handleDeleteComment(reply.id)} disabled={isPending(`del:${reply.id}`)} title="削除" style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: isPending(`del:${reply.id}`) ? "progress" : "pointer", color: "#D5D0CB" }}
                                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                        {isPending(`del:${reply.id}`) ? <BtnSpinner size={11} inFlex /> : <Trash2 style={{ width: 11, height: 11 }} />}
                                      </button>
                                    )}
                                    {projectSlug && ticket.wbs && (
                                      <CommentLinkMenu projectSlug={projectSlug} wbs={ticket.wbs} commentId={reply.id} content={reply.content} onError={showAlert}
                                onContinue={canContinueImplement ? () => setContinueFrom({ id: reply.id, authorName: reply.authorName, content: reply.content }) : undefined} />
                                    )}
                                  </div>
                                </div>
                                {editingId === reply.id ? (
                                  <div onPaste={e => pasteImage(e, setEditImages, `tickets/${ticket.id}/comments`, "edit")}>
                                    <RichEditor value={editContent} onChange={setEditContent} onSubmit={() => void handleSaveEdit(reply.id)} minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                                    {editImages.length > 0 && (
                                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                        {editImages.map((img, i) => (
                                          <div key={i} style={{ position: "relative" }}>
                                            <img src={img} alt="" onClick={() => openLightbox(editImages, i)} style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                            <button onClick={() => copyImageToClipboard(img)} style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }} title="画像をコピー">
                                              {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                            </button>
                                            <button onClick={() => setEditImages(prev => prev.filter((_, j) => j !== i))} style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                              <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                            </button>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
                                      <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                        <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                        <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                          onChange={async e => {
                                            for (const f of Array.from(e.target.files || [])) {
                                              if (!f.type.startsWith("image/")) continue;
                                              const url = await uploadCommentImage(f, "edit");
                                              if (url) setEditImages(prev => [...prev, url]);
                                            }
                                            e.target.value = "";
                                          }} />
                                      </label>
                                      {commentUploadNote("edit")}
                                      <div style={{ display: "flex", gap: 6 }}>
                                        <button onClick={() => void handleSaveEdit(reply.id)} disabled={isPending(`edit:${reply.id}`)} style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#059669", color: "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: isPending(`edit:${reply.id}`) ? "progress" : "pointer" }}>
                                          <Check style={{ width: 11, height: 11 }} />保存{isPending(`edit:${reply.id}`) && <BtnSpinner size={11} inFlex />}
                                        </button>
                                        <button onClick={() => { setEditingId(null); setEditImages([]); }} style={{ padding: "5px 10px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                                      </div>
                                    </div>
                                  </div>
                                ) : (
                                  <div
                                    className="reply-comment-wrapper"
                                    onClick={(e) => {
                                      const target = e.target as HTMLElement;
                                      const bq = target.closest("blockquote");
                                      if (bq) {
                                        e.preventDefault();
                                        let quoteId = bq.getAttribute("data-quote-id");
                                        if (!quoteId) {
                                          const match = bq.textContent?.match(/\[(CMT-[\w-]+)\]/);
                                          if (match) quoteId = match[1];
                                        }
                                        if (!quoteId) {
                                          // 過去のコメント用：自身より過去のコメントからテキスト一致で検索（同名コメント対策）
                                          const bqText = (bq.textContent || "").replace(/\s+/g, "");
                                          const currentIndex = comments.findIndex(x => x.id === reply.id);
                                          const searchPool = currentIndex >= 0 ? comments.slice(0, currentIndex) : comments.slice();
                                          const matched = searchPool.reverse().find(tc => {
                                            const tempDiv = document.createElement("div");
                                            tempDiv.innerHTML = tc.content.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '');
                                            const cleanTc = (tempDiv.textContent || "").replace(/\s+/g, "");
                                            if (!cleanTc) return false;
                                            return bqText.includes(cleanTc.slice(0, 20)) && bqText.includes(tc.userName.replace(/\s+/g, ""));
                                          });
                                          if (matched) quoteId = matched.id;
                                        }
                                        const fallbackId = reply.replyTo || c.id;
                                        const targetId = quoteId ? `panel-comment-${quoteId}` : `panel-comment-${fallbackId}`;
                                        const targetEl = document.getElementById(targetId);
                                        if (targetEl) {
                                          pointToComment(targetEl);
                                        }
                                      }
                                    }}
                                    data-comment-box
                                    style={{ background: "#FFF", border: ackBorder(reply, "1px solid rgba(26,23,20,0.07)"), borderRadius: 8, padding: "10px 12px" }}
                                  >
                                    <RichEditor value={reply.content} readOnly minHeight={20} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                                    {reply.images.length > 0 && (
                                      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                                        {reply.images.map((img, i) => (
                                          <div key={i} style={{ position: "relative" }}>
                                            <img src={img} alt="" onClick={() => openLightbox(reply.images, i)} style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                            <button onClick={() => copyImageToClipboard(img)} style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }} title="画像をコピー">
                                              {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                                            </button>
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                  </div>
                                )}
                              </div>
                            </div>
                          );
                        })}
                        {/* Reply form */}
                        {replyingToId === c.id && (
                          <div id={`reply-form-${c.id}`} onPaste={e => pasteImage(e, setReplyImages, `tickets/${ticket.id}/comments`, "reply")} style={{ display: "flex", gap: 8, marginTop: 10, paddingLeft: 12, borderLeft: "2px solid rgba(26,23,20,0.07)" }}>
                            <Avatar name={userName} size="xs" />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <RichEditor value={replyText} onChange={setReplyText} onSubmit={() => submitReply(c)} autoFocus placeholder="返信を入力" minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                              {replyImages.length > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                  {replyImages.map((img, i) => (
                                    <div key={i} style={{ position: "relative" }}>
                                      <img src={img} alt="" style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6 }} />
                                      <button onClick={() => setReplyImages(prev => prev.filter((_, j) => j !== i))} style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                        <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
                                <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                  <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                  <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                    onChange={async e => {
                                      for (const f of Array.from(e.target.files || [])) {
                                        if (!f.type.startsWith("image/")) continue;
                                        const url = await uploadCommentImage(f, "reply");
                                        if (url) setReplyImages(prev => [...prev, url]);
                                      }
                                      e.target.value = "";
                                    }} />
                                </label>
                                {commentUploadNote("reply")}
                                <div style={{ display: "flex", gap: 6 }}>
                                  <button onClick={() => submitReply(c)} disabled={isBlankRichText(replyText) || isPostingReply}
                                    style={{ padding: "6px 12px", background: (isBlankRichText(replyText) || isPostingReply) ? "#F4F5F6" : "#0284C7", color: (isBlankRichText(replyText) || isPostingReply) ? "#B0A9A4" : "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: (isBlankRichText(replyText) || isPostingReply) ? "not-allowed" : "pointer" }}>
                                    返信{isPostingReply && <BtnSpinner />}
                                  </button>
                                  <button onClick={() => { setReplyingToId(null); setReplyText(""); setReplyImages([]); }} style={{ padding: "6px 12px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                                </div>
                              </div>
                            </div>
                          </div>
                        )}
                        {showReviewForm && (
                          <div onPaste={e => pasteImage(e, setRevisionImages, `tickets/${ticket.id}/comments`, "revision")} style={{ padding: "14px 16px", background: "#F9F8F6", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10 }}>
                            <p style={{ fontSize: 10, fontWeight: 700, color: "#6B6458", marginBottom: 8 }}>レビューコメント（任意）</p>
                            <RichEditor value={revisionInput} onChange={setRevisionInput} placeholder="指摘内容・承認コメントを入力（Ctrl+V で画像貼り付け可）" minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                            {revisionImages.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 8 }}>
                                {revisionImages.map((img, i) => (
                                  <div key={i} style={{ position: "relative" }}>
                                    <img src={img} alt="" onClick={() => openLightbox(revisionImages, i)}
                                      style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                    <button onClick={() => copyImageToClipboard(img)}
                                      style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                      title="画像をコピー">
                                      {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                    </button>
                                    <button onClick={() => setRevisionImages(prev => prev.filter((_, j) => j !== i))}
                                      style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                      <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                            <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4", marginTop: 8 }}>
                              <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                              <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                onChange={async e => {
                                  for (const f of Array.from(e.target.files || [])) {
                                    if (!f.type.startsWith("image/")) continue;
                                    const url = await uploadCommentImage(f, "revision");
                                    if (url) setRevisionImages(prev => [...prev, url]);
                                  }
                                  e.target.value = "";
                                }} />
                            </label>
                            {commentUploadNote("revision")}
                            <div style={{ display: "flex", gap: 8, marginTop: 8 }}>
                              <button onClick={() => handleRevisionRequest(revisionInput)}
                                style={{ flex: 1, padding: "8px 0", background: "#FFF7ED", color: "#D97706", fontSize: 11, fontWeight: 700, borderRadius: 8, border: "1px solid rgba(217,119,6,0.25)", cursor: "pointer" }}>
                                修正依頼（差戻し）
                              </button>
                              <button onClick={() => handleReviewApproval(revisionInput)}
                                style={{ flex: 1, padding: "8px 0", background: "#ECFDF5", color: "#059669", fontSize: 11, fontWeight: 700, borderRadius: 8, border: "1px solid rgba(5,150,105,0.25)", cursor: "pointer" }}>
                                ✅ レビュー承認
                              </button>
                            </div>
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                // normal comment
                return (
                  <div key={c.id} style={{ display: "flex", gap: 10, marginBottom: 14 }}>
                    <Avatar name={c.userName} size="xs" />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div id={`panel-comment-${c.id}`} style={{ borderRadius: 8 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                          <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{c.userName}</span>
                          <StatusBadge status={c.ticketStatus} />
                          <span style={{ fontSize: 10, color: "#C9C4BB" }}>{formatTs(c.createdAt)}</span>
                          <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
                            {renderAckToggle(c)}
                            {isOwn && editingId !== c.id && (
                              <button onClick={() => handleEditComment(c)} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: "#D5D0CB" }}
                                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                <Pencil style={{ width: 11, height: 11 }} />
                              </button>
                            )}
                            {isOwn && (
                              <button onClick={() => void handleDeleteComment(c.id)} disabled={isPending(`del:${c.id}`)} title="削除" style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: isPending(`del:${c.id}`) ? "progress" : "pointer", color: "#D5D0CB" }}
                                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                {isPending(`del:${c.id}`) ? <BtnSpinner size={11} inFlex /> : <Trash2 style={{ width: 11, height: 11 }} />}
                              </button>
                            )}
                            <button onClick={() => {
                              setReplyingToId(replyingToId === c.id ? null : c.id);
                              // 過去の引用ブロック（blockquote）を除去し、純粋な本文だけを抽出
                              const cleanContent = truncateQuoteHtml(c.content.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '').trim());
                              // 左線ではなく全体を囲うボーダースタイルに変更
                              setReplyText(replyingToId === c.id ? "" : `<blockquote data-quote-id="${c.id}" style="border: 1px solid #E5E7EB; margin: 0 0 10px 0; background: #F9FAFB; padding: 10px 14px; border-radius: 8px;"><div style="font-size: 10px; font-weight: bold; margin-bottom: 4px; color: #9E9690;">${c.userName} さんのコメント</div>${cleanContent}</blockquote><p><br></p>`);
                              setReplyImages([]);
                            }} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: replyingToId === c.id ? "#0284C7" : "#D5D0CB" }}
                              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = replyingToId === c.id ? "#0284C7" : "#D5D0CB"; }}
                              title="返信">
                              <CornerDownRight style={{ width: 11, height: 11 }} />
                            </button>
                            {projectSlug && ticket.wbs && (
                              <CommentLinkMenu projectSlug={projectSlug} wbs={ticket.wbs} commentId={c.id} content={c.content} onError={showAlert}
                                onContinue={canContinueImplement ? () => setContinueFrom({ id: c.id, authorName: c.authorName, content: c.content }) : undefined} />
                            )}
                          </div>
                        </div>

                        {editingId === c.id ? (
                          <div onPaste={e => pasteImage(e, setEditImages, `tickets/${ticket.id}/comments`, "edit")}>
                            <RichEditor value={editContent} onChange={setEditContent} onSubmit={() => void handleSaveEdit(c.id)} minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                            {editImages.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                {editImages.map((img, i) => (
                                  <div key={i} style={{ position: "relative" }}>
                                    <img src={img} alt="" onClick={() => openLightbox(editImages, i)}
                                      style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                    <button onClick={() => copyImageToClipboard(img)}
                                      style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                      title="画像をコピー">
                                      {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                    </button>
                                    <button onClick={() => setEditImages(prev => prev.filter((_, j) => j !== i))}
                                      style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                      <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
                              <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                  onChange={async e => {
                                    for (const f of Array.from(e.target.files || [])) {
                                      if (!f.type.startsWith("image/")) continue;
                                      const url = await uploadCommentImage(f, "edit");
                                      if (url) setEditImages(prev => [...prev, url]);
                                    }
                                    e.target.value = "";
                                  }} />
                              </label>
                              {commentUploadNote("edit")}
                              <div style={{ display: "flex", gap: 6 }}>
                                <button onClick={() => void handleSaveEdit(c.id)} disabled={isPending(`edit:${c.id}`)} style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#059669", color: "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: isPending(`edit:${c.id}`) ? "progress" : "pointer" }}>
                                  <Check style={{ width: 11, height: 11 }} />保存{isPending(`edit:${c.id}`) && <BtnSpinner size={11} inFlex />}
                                </button>
                                <button onClick={() => { setEditingId(null); setEditImages([]); }} style={{ padding: "5px 10px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                              </div>
                            </div>
                          </div>
                        ) : (
                          (c.content || c.images?.length > 0) && (
                            <div data-comment-box style={{ background: sysBg, border: ackBorder(c, `1px solid ${sysBorder}`), borderRadius: 8, padding: "10px 12px", marginBottom: 0 }}>
                              {c.content && <RichEditor value={c.content} readOnly minHeight={20} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />}
                              {c.images?.length > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: c.content ? 6 : 0 }}>
                                  {c.images.map((img, i) => (
                                    <div key={i} style={{ position: "relative" }}>
                                      <img src={img} alt="" onClick={() => openLightbox(c.images, i)}
                                        style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                      <button onClick={() => copyImageToClipboard(img)}
                                        style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}
                                        title="画像をコピー">
                                        {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                                      </button>
                                    </div>
                                  ))}
                                </div>
                              )}
                            </div>
                          )
                        )}
                      </div>
                      {/* Replies */}
                      {(repliesByParent.get(c.id) ?? []).map(reply => {
                        const isOwnReply = reply.userName === userName;
                        return (
                          <div key={reply.id} id={`panel-comment-${reply.id}`} style={{ display: "flex", gap: 8, marginTop: 10, paddingLeft: 12, borderLeft: "2px solid rgba(26,23,20,0.07)" }}>
                            <Avatar name={reply.userName} size="xs" />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
                                <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{reply.userName}</span>
                                <span style={{ fontSize: 10, color: "#C9C4BB" }}>{formatTs(reply.createdAt)}</span>
                                <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
                                  {renderAckToggle(reply)}
                                  {/* 1. 編集ボタン */}
                                  {isOwnReply && editingId !== reply.id && (
                                    <button onClick={() => handleEditComment(reply)} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: "#D5D0CB" }}
                                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#059669"; }}
                                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                      <Pencil style={{ width: 11, height: 11 }} />
                                    </button>
                                  )}
                                  {/* 2. 削除ボタン */}
                                  {isOwnReply && (
                                    <button onClick={() => void handleDeleteComment(reply.id)} disabled={isPending(`del:${reply.id}`)} title="削除" style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: isPending(`del:${reply.id}`) ? "progress" : "pointer", color: "#D5D0CB" }}
                                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#D5D0CB"; }}>
                                      {isPending(`del:${reply.id}`) ? <BtnSpinner size={11} inFlex /> : <Trash2 style={{ width: 11, height: 11 }} />}
                                    </button>
                                  )}
                                  {/* 3. 返信ボタン（直前のコメントのみを枠で囲って引用） */}
                                  <button onClick={() => {
                                    setReplyingToId(replyingToId === c.id ? null : c.id);
                                    // 過去の引用ブロック（blockquote）を除去し、純粋な本文だけを抽出
                                    const cleanContent = truncateQuoteHtml(reply.content.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '').trim());
                                    // 左線ではなく全体を囲うボーダースタイルに変更
                                    setReplyText(replyingToId === c.id ? "" : `<blockquote data-quote-id="${reply.id}" style="border: 1px solid #E5E7EB; margin: 0 0 10px 0; background: #F9FAFB; padding: 10px 14px; border-radius: 8px;"><div style="font-size: 10px; font-weight: bold; margin-bottom: 4px; color: #9E9690;">${reply.userName} さんのコメント</div>${cleanContent}</blockquote><p><br></p>`);
                                    setReplyImages([]);
                                  }} style={{ padding: 3, borderRadius: 4, border: "none", background: "transparent", cursor: "pointer", color: replyingToId === c.id ? "#0284C7" : "#D5D0CB" }}
                                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#0284C7"; }}
                                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = replyingToId === c.id ? "#0284C7" : "#D5D0CB"; }}
                                    title="返信">
                                    <CornerDownRight style={{ width: 11, height: 11 }} />
                                  </button>
                                  {projectSlug && ticket.wbs && (
                                    <CommentLinkMenu projectSlug={projectSlug} wbs={ticket.wbs} commentId={reply.id} content={reply.content} onError={showAlert}
                                onContinue={canContinueImplement ? () => setContinueFrom({ id: reply.id, authorName: reply.authorName, content: reply.content }) : undefined} />
                                  )}
                                </div>
                              </div>
                              {editingId === reply.id ? (
                                <div onPaste={e => pasteImage(e, setEditImages, `tickets/${ticket.id}/comments`, "edit")}>
                                  <RichEditor value={editContent} onChange={setEditContent} onSubmit={() => void handleSaveEdit(reply.id)} minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                                  {editImages.length > 0 && (
                                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                      {editImages.map((img, i) => (
                                        <div key={i} style={{ position: "relative" }}>
                                          <img src={img} alt="" onClick={() => openLightbox(editImages, i)} style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                          <button onClick={() => copyImageToClipboard(img)} style={{ position: "absolute", top: -5, right: 12, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }} title="画像をコピー">
                                            {copiedImageUrl === img ? <CheckCheck style={{ width: 7, height: 7, color: "#4ADE80" }} /> : <Copy style={{ width: 7, height: 7, color: "#FFF" }} />}
                                          </button>
                                          <button onClick={() => setEditImages(prev => prev.filter((_, j) => j !== i))} style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                            <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 6 }}>
                                    <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                      <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                      <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                        onChange={async e => {
                                          for (const f of Array.from(e.target.files || [])) {
                                            if (!f.type.startsWith("image/")) continue;
                                            const url = await uploadCommentImage(f, "edit");
                                            if (url) setEditImages(prev => [...prev, url]);
                                          }
                                          e.target.value = "";
                                        }} />
                                    </label>
                                    {commentUploadNote("edit")}
                                    <div style={{ display: "flex", gap: 6 }}>
                                      <button onClick={() => void handleSaveEdit(reply.id)} disabled={isPending(`edit:${reply.id}`)} style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#059669", color: "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: isPending(`edit:${reply.id}`) ? "progress" : "pointer" }}>
                                        <Check style={{ width: 11, height: 11 }} />保存{isPending(`edit:${reply.id}`) && <BtnSpinner size={11} inFlex />}
                                      </button>
                                      <button onClick={() => { setEditingId(null); setEditImages([]); }} style={{ padding: "5px 10px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                                    </div>
                                  </div>
                                </div>
                              ) : (
                                <div
                                  className="reply-comment-wrapper"
                                  onClick={(e) => {
                                    const target = e.target as HTMLElement;
                                    const bq = target.closest("blockquote");
                                    if (bq) {
                                      e.preventDefault();
                                      let quoteId = null;
                                      const match = bq.textContent?.match(/\[(CMT-[\w-]+)\]/);
                                      if (match) quoteId = match[1];

                                      if (!quoteId) {
                                        // 過去のコメント用：自身より過去のコメントからテキスト一致で検索（同名コメント対策）
                                        const bqText = (bq.textContent || "").replace(/\s+/g, "");
                                        const currentIndex = comments.findIndex(x => x.id === reply.id);
                                        const searchPool = currentIndex >= 0 ? comments.slice(0, currentIndex) : comments.slice();
                                        const matched = searchPool.reverse().find(tc => {
                                          const tempDiv = document.createElement("div");
                                          tempDiv.innerHTML = tc.content.replace(/<blockquote\b[^>]*>[\s\S]*?<\/blockquote>/gi, '');
                                          const cleanTc = (tempDiv.textContent || "").replace(/\s+/g, "");
                                          if (!cleanTc) return false;
                                          return bqText.includes(cleanTc.slice(0, 20)) && bqText.includes(tc.userName.replace(/\s+/g, ""));
                                        });
                                        if (matched) quoteId = matched.id;
                                      }
                                      const fallbackId = reply.replyTo || c.id;
                                      const targetId = quoteId ? `panel-comment-${quoteId}` : `panel-comment-${fallbackId}`;
                                      const targetEl = document.getElementById(targetId);
                                      if (targetEl) {
                                        pointToComment(targetEl);
                                      }
                                    }
                                  }}
                                  data-comment-box
                                  style={{ background: "#FFF", border: ackBorder(reply, "1px solid rgba(26,23,20,0.07)"), borderRadius: 8, padding: "10px 12px" }}
                                >
                                  <RichEditor value={reply.content} readOnly minHeight={20} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                                  {reply.images.length > 0 && (
                                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
                                      {reply.images.map((img, i) => (
                                        <div key={i} style={{ position: "relative" }}>
                                          <img src={img} alt="" onClick={() => openLightbox(reply.images, i)} style={{ width: 72, height: 72, objectFit: "cover", borderRadius: 6, border: "1px solid rgba(26,23,20,0.08)", cursor: "zoom-in" }} />
                                          <button onClick={() => copyImageToClipboard(img)} style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }} title="画像をコピー">
                                            {copiedImageUrl === img ? <CheckCheck style={{ width: 8, height: 8, color: "#4ADE80" }} /> : <Copy style={{ width: 8, height: 8, color: "#FFF" }} />}
                                          </button>
                                        </div>
                                      ))}
                                    </div>
                                  )}
                                </div>
                              )}
                            </div>
                          </div>
                        );
                      })}
                      {/* Reply form */}
                      {replyingToId === c.id && (
                        <div id={`reply-form-${c.id}`} onPaste={e => pasteImage(e, setReplyImages, `tickets/${ticket.id}/comments`, "reply")} style={{ display: "flex", gap: 8, marginTop: 10, paddingLeft: 12, borderLeft: "2px solid rgba(26,23,20,0.07)" }}>
                          <Avatar name={userName} size="xs" />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <RichEditor value={replyText} onChange={setReplyText} onSubmit={() => submitReply(c)} autoFocus placeholder="返信を入力" minHeight={60} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                            {replyImages.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                                {replyImages.map((img, i) => (
                                  <div key={i} style={{ position: "relative" }}>
                                    <img src={img} alt="" style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6 }} />
                                    <button onClick={() => setReplyImages(prev => prev.filter((_, j) => j !== i))} style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                      <X style={{ width: 8, height: 8, color: "#FFF" }} />
                                    </button>
                                  </div>
                                ))}
                              </div>
                            )}
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
                              <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                                <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                                <input type="file" accept="image/*" multiple style={{ display: "none" }}
                                  onChange={async e => {
                                    for (const f of Array.from(e.target.files || [])) {
                                      if (!f.type.startsWith("image/")) continue;
                                      const url = await uploadCommentImage(f, "reply");
                                      if (url) setReplyImages(prev => [...prev, url]);
                                    }
                                    e.target.value = "";
                                  }} />
                              </label>
                              {commentUploadNote("reply")}
                              <div style={{ display: "flex", gap: 6 }}>
                                <button onClick={() => submitReply(c)} disabled={isBlankRichText(replyText) || isPostingReply}
                                  style={{ padding: "6px 12px", background: (isBlankRichText(replyText) || isPostingReply) ? "#F4F5F6" : "#0284C7", color: (isBlankRichText(replyText) || isPostingReply) ? "#B0A9A4" : "#FFF", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", cursor: (isBlankRichText(replyText) || isPostingReply) ? "not-allowed" : "pointer" }}>
                                  返信{isPostingReply && <BtnSpinner />}
                                </button>
                                <button onClick={() => { setReplyingToId(null); setReplyText(""); setReplyImages([]); }} style={{ padding: "6px 12px", background: "#F4F5F6", color: "#6B6458", fontSize: 11, borderRadius: 7, border: "none", cursor: "pointer" }}>キャンセル</button>
                              </div>
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}

              {/* Add comment */}
              <div onPaste={e => pasteImage(e, setCommentImages, `tickets/${ticket.id}/comments`, "comment")} style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 12, padding: "12px 14px" }}>
                <div style={{ display: "flex", gap: 8, marginBottom: 8 }}>
                  <Avatar name={userName} size="xs" />
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontSize: 12, fontWeight: 600, color: "#1A1714" }}>{userName}</span>
                    <StatusBadge status={status} />
                  </div>
                </div>
                <RichEditor value={commentText} onChange={setCommentText} onSubmit={() => void handleAddComment()} placeholder="コメントを入力" minHeight={72} members={projectMemberNames.length > 0 ? [...new Set([...projectMemberNames, ...adminMemberNames])] : memberNames} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onTicketClick={handleTicketMentionClick} onBacklogClick={handleBacklogMentionClick} onWikiClick={handleWikiMentionClick} onMinuteClick={handleMinuteMentionClick} onFileClick={handleFileMentionClick} />
                {commentImages.length > 0 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, margin: "8px 0" }}>
                    {commentImages.map((img, i) => (
                      <div key={i} style={{ position: "relative" }}>
                        <img src={img} alt="" style={{ width: 60, height: 60, objectFit: "cover", borderRadius: 6 }} />
                        <button onClick={() => setCommentImages(prev => prev.filter((_, j) => j !== i))}
                          style={{ position: "absolute", top: -5, right: -5, width: 15, height: 15, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                          <X style={{ width: 8, height: 8, color: "#FFF" }} />
                        </button>
                      </div>
                    ))}
                  </div>
                )}
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 8 }}>
                  <label style={{ display: "flex", alignItems: "center", gap: 5, cursor: "pointer", fontSize: 11, color: "#B0A9A4" }}>
                    <ImageIcon style={{ width: 13, height: 13 }} />画像（Ctrl+V 貼り付け可）
                    <input type="file" accept="image/*" multiple style={{ display: "none" }}
                      onChange={async e => {
                        for (const f of Array.from(e.target.files || [])) {
                          if (!f.type.startsWith("image/")) continue;
                          const url = await uploadCommentImage(f, "comment");
                          if (url) setCommentImages(prev => [...prev, url]);
                        }
                        e.target.value = "";
                      }} />
                  </label>
                  {commentUploadNote("comment")}
                  <button onClick={handleAddComment} disabled={isBlankRichText(commentText) || isPostingComment}
                    style={{ display: "flex", alignItems: "center", gap: 5, padding: "7px 14px", background: (isBlankRichText(commentText) || isPostingComment) ? "#F4F5F6" : "#059669", color: (isBlankRichText(commentText) || isPostingComment) ? "#B0A9A4" : "#FFF", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: (isBlankRichText(commentText) || isPostingComment) ? "not-allowed" : "pointer" }}>
                    投稿{isPostingComment && <BtnSpinner inFlex />}
                  </button>
                </div>
              </div>
            </div>
          </>
        </div>
        {showCompletionOverlay && ticket && (
          <CompletionOverlay
            ticketTitle={title}
            initialSegmentHours={completionSegmentHours}
            ticketId={ticket.id}
            comments={comments}
            currentAssignee={assignee}
            onSave={handleSaveActualWorkHours}
            onClose={() => { setShowCompletionOverlay(false); onUpdated?.(); }}
          />
        )}
        {/* 子チケットの実績合計を初期値に入れるため、子の取得完了まで入力欄は出さない（BRU11-046） */}
        {showHoursInputMode && !showCompletionOverlay && ticket && childTicketsLoaded && (
          <CompletionOverlay
            ticketTitle={title}
            initialSegmentHours={withChildHours(computeRawSegments(ticket))}
            skipAnimation
            ticketId={ticket.id}
            comments={comments}
            currentAssignee={assignee}
            onSave={handleSaveActualWorkHours}
            onClose={() => setShowHoursInputMode(false)}
          />
        )}
      </div>
    </>
  );
}