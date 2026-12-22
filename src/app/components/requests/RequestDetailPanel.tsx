// 依頼の詳細（右側に開くパネル。ENHA2-060-6）。
//
// 見た目（幅・背景・見出し・枠・アイコン・開くときの動き）は、チケット詳細（TicketDetailPanel）に合わせる。
//   ・アイコンは使える人にだけ出す（編集・取り下げ・削除は依頼者、保留は依頼者と依頼先、コピー2つは全員）
//   ・未対応・対応中・完了のボタンは、依頼先だけ押せる（ほかの人には今の状態の表示だけ）
//   ・ログは古い順。自動の記録（ステータス・編集）と、人が書いたログを見分けて出す
//   ・チケットのリンクは、依頼の詳細の上にチケット詳細を重ねて開く（閉じると依頼の詳細に戻る）
//   ・ファイル・バックログ・Wiki・議事録は右側のプレビュー、そのほかの Dev Ticket の URL は新しいタブで開く
//   ・Esc は、いちばん手前に開いているものから1つずつ閉じる（escStack）
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState,
  type ComponentProps, type CSSProperties, type ReactNode,
} from "react";
import { Ban, Clock, Copy, Link as LinkIcon, PauseCircle, Pencil, PlayCircle, Repeat2, RotateCcw, Send, Trash2, X } from "lucide-react";
import { RichEditor, type MentionPerson } from "@/app/components/shared/RichEditor";
import type { InternalLinkClick } from "@/app/components/shared/InternalLinkChip";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { Avatar } from "@/app/components/shared/Avatar";
import { TicketDetailPanel } from "@/app/components/tickets/TicketDetailPanel";
import { usePreviewPanel, type PreviewType } from "@/app/contexts/PreviewPanelContext";
import { useToast } from "@/app/contexts/ToastContext";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { isSupabaseEnabled, supabase } from "@/lib/supabase";
import { copyText } from "@/lib/clipboard";
import { escStack } from "@/app/lib/escStack";
import { isBlankRichText, labelCls } from "@/app/lib/helpers";
import { mapSprintTicket } from "@/app/lib/mappers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { parseWhiteboardLink } from "@/app/lib/whiteboardLink";
import { LINK_BLOCKED_MESSAGE, hasBlockedLink } from "@/app/lib/requestLinkScope";
import {
  PRIORITY_OPTIONS, REQUEST_PRIORITY, REQUEST_STATUS, SCHEDULE_KIND_LABEL, addRequestLog, cancelSchedule, changeRequestMembers,
  changeRequestStatus, deleteRequest, deleteRequestLog, isAssignee, isFinished, isLogEdited, isOverdue, isRequester,
  loadRequestLogs, newRequestId, reopenRequest, requestUrl, rescheduleSend, richTextToLines, scheduleLabel, sendScheduleNow,
  slashDate, jstParts, updateReopenSchedule, updateRequest, updateRequestLog,
  type ReopenSchedule, type RequestLog, type RequestPatch, type RequestPerson, type RequestPriority, type RequestProject,
  type RequestStatus, type ScheduleKind, type StatusAction, type WorkRequest,
} from "@/app/lib/requests";
import type { SprintTicket } from "@/app/types";
import { PeopleBoxes, type PeopleValue } from "./PeopleBoxes";
import { ScheduleChip, ScheduleDialog, SendSplitButton } from "./ScheduleSend";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";
import { MODAL_LAYER_POSITION, modalLayerAttrs, TAB_MODAL_TOP } from "@/app/components/shared/ModalLayer";

const MAX_TITLE_LENGTH = 200;
const NO_ITEMS: never[] = [];
/** 依頼先が押せる3つのステータス */
const SET_STATUSES = ["todo", "in-progress", "done"] as const;
type SetStatus = typeof SET_STATUSES[number];

/** @ # の候補の枠が開いているか。開いている間の Esc は、候補を閉じるだけにする（候補は escStack を使っていない） */
const suggestionOpen = () => !!document.querySelector("[data-mention-suggestion]");

/** 書きかけのログ。パネルを閉じて開き直しても・画面を読み直しても残す（同じタブの中。人と依頼ごと） */
const draftKey = (userId: string, requestId: string) => `request-log-draft:${userId}:${requestId}`;
const logDrafts = {
  get(key: string): string { try { return sessionStorage.getItem(key) ?? ""; } catch { return ""; } },
  set(key: string, html: string) { try { sessionStorage.setItem(key, html); } catch { /* 保存できない環境では、開いている間だけ残る */ } },
  delete(key: string) { try { sessionStorage.removeItem(key); } catch { /* 同上 */ } },
};

const PREVIEW_OF: Partial<Record<InternalLinkClick["kind"], PreviewType>> = {
  backlog: "backlog", wiki: "wiki", minute: "minute", file: "file",
};

type LinkHandlers = Pick<ComponentProps<typeof RichEditor>,
  "linkScope" | "onTicketClick" | "onBacklogClick" | "onWikiClick" | "onMinuteClick" | "onFileClick" | "onInternalLinkClick">;

// ── 見た目（チケット詳細と同じ値） ──
const LABEL: CSSProperties = { fontSize: 9, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase", letterSpacing: "0.07em", margin: "0 0 10px" };
const CARD: CSSProperties = { background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 12, padding: "14px 16px" };
const ROW_LABEL: CSSProperties = { fontSize: 12, fontWeight: 700, color: "#A09790", width: 52, flexShrink: 0 };
const CHIP: CSSProperties = { fontSize: 11, fontWeight: 700, borderRadius: 20, padding: "3px 10px", display: "inline-flex", alignItems: "center" };
const ICON: CSSProperties = { width: 15, height: 15 };

function formatTs(ts: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

interface TicketPanelState { ticket: SprintTicket; projectId: string; sprintId: string; projectSlug: string }
interface EditDraft { title: string; body: string; dueDate: string; priority: RequestPriority }

export function RequestDetailPanel({
  request, project, projectName, people, emails, userId, onClose, onChanged, onDeleted,
}: {
  request: WorkRequest;
  /** 対象プロジェクト。その他（プロジェクトなし）と、候補に無いプロジェクトは null */
  project: RequestProject | null;
  projectName: string;
  /** 自分の組織の人（自分を除く） */
  people: RequestPerson[];
  emails: Map<string, string>;
  userId: string;
  onClose: () => void;
  /** 一覧を読み直す（変更のあと） */
  onChanged: () => Promise<unknown>;
  onDeleted: () => void;
}) {
  const { toast } = useToast();
  const { target: previewTarget, open: openPreview, close: closePreview } = usePreviewPanel();
  const id = request.id;
  const status = request.status;

  // ── 立場と、できること（サーバーも同じ決まりで確かめている） ──
  const mineRequester = isRequester(request, userId);
  const mineAssignee = isAssignee(request, userId);
  // KAIZEN202612-039 予約中の依頼（見えるのは依頼者だけ）は、送るまでステータスを変えられない
  const scheduled = !!request.scheduledAt;
  const canEdit = mineRequester && !isFinished(request);
  const showHold = !scheduled && (mineRequester || mineAssignee) && (status === "todo" || status === "in-progress" || status === "on-hold");
  const showWithdraw = !scheduled && mineRequester && status !== "done";
  const canSetStatus = !scheduled && mineAssignee && status !== "withdrawn";
  // KAIZEN202612-032 完了の依頼を、依頼者が FB を書いて頼み直す。再依頼を予約しているあいだは出さない（1件まで）
  const showReopen = mineRequester && status === "done" && !request.reopenSchedule;

  // ── Esc：プレビュー → 依頼の詳細 の順に閉じる ──
  useEffect(() => {
    const h = () => { if (!suggestionOpen()) onClose(); };
    escStack.push(h);
    return () => escStack.pop(h);
  }, [onClose]);
  // 右側のプレビューは escStack を使っていないため、開いている間はここで上に積み、依頼の詳細まで閉じないようにする。
  // ホワイトボードは自分で積んでいる（パネル内の Esc は選択解除に使う）
  useEffect(() => {
    if (!previewTarget || previewTarget.type === "whiteboard") return;
    const h = () => closePreview();
    escStack.push(h);
    return () => escStack.pop(h);
  }, [previewTarget, closePreview]);

  // ── 選べる人 ──
  const pool = useMemo(() => {
    if (!request.projectId) return people;
    if (!project) return [];
    const ids = new Set(project.personIds);
    return people.filter(p => ids.has(p.id));
  }, [request.projectId, project, people]);
  const peopleValue: PeopleValue = useMemo(() => ({ assignees: request.assignees, related: request.related }), [request.assignees, request.related]);
  const [pendingPeople, setPendingPeople] = useState<PeopleValue | null>(null);
  const shownPeople = pendingPeople ?? peopleValue;
  // 登録のあとでプロジェクトを外れた人も、入っている間は残せる
  const peopleCandidates = useMemo(() => {
    const seen = new Set(pool.map(p => p.id));
    return [...pool, ...[...request.assignees, ...request.related].filter(p => !seen.has(p.id))];
  }, [pool, request.assignees, request.related]);

  const toMention = useCallback((list: RequestPerson[]): MentionPerson[] =>
    list.map(p => ({ id: p.id, name: p.name, sub: emails.get(p.id) })), [emails]);
  const editMentions = useMemo(() => toMention(pool), [toMention, pool]);
  // ログの @ は、依頼者・依頼先・関連のうち自分以外
  const logMentions = useMemo(() => {
    const all: RequestPerson[] = [
      ...(request.requesterId ? [{ id: request.requesterId, name: request.requesterName }] : []),
      ...request.assignees, ...request.related,
    ];
    const seen = new Set<string>([userId]);
    return toMention(all.filter(p => {
      if (seen.has(p.id)) return false;
      seen.add(p.id);
      return true;
    }));
  }, [request.requesterId, request.requesterName, request.assignees, request.related, userId, toMention]);

  // ── リンク ──
  const linkKeys = project?.linkKeys ?? null;
  const linkScope = useMemo(() => ({ keys: linkKeys }), [linkKeys]);
  const suggest = useLinkSuggestions(request.projectId);
  const ready = !!request.projectId && suggest.loadedProjectId === request.projectId;

  const [ticketPanel, setTicketPanel] = useState<TicketPanelState | null>(null);
  const ticketRunRef = useRef(0);
  /** #WBS のリンクを押して、チケットを読み込んでいる間（KAIZEN202612-069）。上の帯にぐるぐるを出す */
  const [openingTicket, setOpeningTicket] = useState<string | null>(null);
  const openTicket = useCallback(async (wbs: string) => {
    const r = ++ticketRunRef.current;
    const fail = () => toast("このチケットは開けません", "error");
    // リンクは対象プロジェクトのものだけ貼れる。ほかのプロジェクトの同じ WBS を開かないよう、対象プロジェクトの中で探す
    if (!wbs || !request.projectId || !isSupabaseEnabled) { fail(); return; }
    setOpeningTicket(wbs);
    const { data } = await supabase!.from("sprint_tickets").select("*, sprints!inner(project_id)")
      .eq("wbs", wbs).eq("sprints.project_id", request.projectId)
      .order("created_at", { ascending: true }).order("id", { ascending: true }).limit(1).maybeSingle()
      .then(res => res, () => ({ data: null }))
      .finally(() => { if (r === ticketRunRef.current) setOpeningTicket(null); });
    if (r !== ticketRunRef.current) return;
    if (!data) { fail(); return; }
    setTicketPanel({ ticket: mapSprintTicket(data), projectId: request.projectId, sprintId: data.sprint_id ?? "", projectSlug: project?.slug ?? "" });
  }, [request.projectId, project?.slug, toast]);

  const onInternalLink = useCallback((link: InternalLinkClick) => {
    if (link.kind === "ticket") { void openTicket(link.id); return; }
    if (link.missing) { toast("リンク先が見つかりません", "error"); return; }
    const type = PREVIEW_OF[link.kind];
    if (type) { openPreview(type, link.id, { projectSlug: link.projectSlug }); return; }
    if (link.kind === "whiteboard") {
      const wb = parseWhiteboardLink(link.href);
      if (wb) {
        openPreview("whiteboard", wb.boardId, { elementId: wb.elementId, commentId: wb.commentId, replyId: wb.replyId, projectSlug: wb.projectSlug });
        return;
      }
    }
    // スプリント・プロジェクトなど、右側で開く部品が無いもの
    window.open(link.href, "_blank", "noopener,noreferrer");
  }, [openTicket, openPreview, toast]);
  const linkHandlers: LinkHandlers = useMemo(() => ({
    linkScope,
    onTicketClick: (wbs: string) => { void openTicket(wbs); },
    onBacklogClick: (x: string) => openPreview("backlog", x),
    onWikiClick: (x: string) => openPreview("wiki", x),
    onMinuteClick: (x: string) => openPreview("minute", x),
    onFileClick: (x: string) => openPreview("file", x),
    onInternalLinkClick: onInternalLink,
  }), [linkScope, openTicket, openPreview, onInternalLink]);
  const suggestions = {
    tickets: ready ? suggest.tickets : NO_ITEMS, backlogItems: ready ? suggest.backlogItems : NO_ITEMS,
    wikiItems: ready ? suggest.wikiItems : NO_ITEMS, minuteItems: ready ? suggest.minuteItems : NO_ITEMS,
    fileItems: ready ? suggest.fileItems : NO_ITEMS,
  };

  // ── 操作（連打は ref で止める） ──
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);
  /** 押して待っている操作（"hold"・"send:request:" など）。押したボタンにぐるぐるを出す（KAIZEN202612-069） */
  const [busyWhat, setBusyWhat] = useState<string | null>(null);
  const run = async (fn: () => Promise<unknown>, done?: string, what?: string): Promise<boolean> => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setBusyWhat(what ?? null);
    try {
      await fn();
      if (done) toast(done);
      await onChanged();
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : "処理に失敗しました", "error");
      // ほかの人が先に変えていたときなどに、今の状態へそろえる
      await onChanged();
      return false;
    } finally {
      busyRef.current = false;
      setBusy(false);
      setBusyWhat(null);
    }
  };

  // 押したステータスは、保存と一覧の読み直しを待たずに先に出す（失敗したら、読み直した今の状態に戻る）。KAIZEN202612-018
  const [pendingStatus, setPendingStatus] = useState<SetStatus | null>(null);
  const setStatus = (to: SetStatus) => {
    if (!canSetStatus || to === status || busyRef.current) return;
    setPendingStatus(to);
    void run(() => changeRequestStatus(id, "set", to), `「${REQUEST_STATUS[to].label}」にしました`)
      .finally(() => setPendingStatus(null));
  };
  const toggleHold = () => {
    const action: StatusAction = status === "on-hold" ? "unhold" : "hold";
    void run(() => changeRequestStatus(id, action), action === "hold" ? "保留にしました" : "保留を解除しました", action);
  };
  const [confirm, setConfirm] = useState<"withdraw" | "delete" | null>(null);
  const onWithdrawClick = () => {
    if (status === "withdrawn") void run(() => changeRequestStatus(id, "unwithdraw"), "取り下げを取り消しました", "unwithdraw");
    else setConfirm("withdraw");
  };
  const doWithdraw = async () => { await run(() => changeRequestStatus(id, "withdraw"), "取り下げました"); };
  const [reopenOpen, setReopenOpen] = useState(false);
  // ほかの人が先に変えて完了でなくなったら、再依頼のダイアログを閉じる
  useEffect(() => { if (!showReopen) setReopenOpen(false); }, [showReopen]);
  const doReopen = async (fb: string, dueDate: string) => {
    // 連打は run の busyRef で止める（BUG-05）
    if (await run(() => reopenRequest(id, fb, dueDate || null), "再依頼しました")) {
      setReopenOpen(false);
      scrollToEndRef.current = true;
      await reloadLogs();
    }
  };

  // ── 予約（KAIZEN202612-039） ──
  /** 再依頼の予約の日時を選んでいる間の、FB と期限 */
  const [reopenDraft, setReopenDraft] = useState<{ fb: string; dueDate: string } | null>(null);
  /** 予約中の再依頼の FB・期限を直している */
  const [reopenEditing, setReopenEditing] = useState(false);
  /** 送信の日時を変えている予約 */
  const [rescheduling, setRescheduling] = useState<{ kind: ScheduleKind; logId?: string; at: string; due: string | null } | null>(null);
  /** 取り消しを確かめている予約 */
  const [cancelling, setCancelling] = useState<{ kind: ScheduleKind; logId?: string } | null>(null);
  /** 失敗したら投げる（日時のダイアログを開いたままにするため。トーストは run が出す） */
  const runOrThrow = async (fn: () => Promise<unknown>, done: string) => {
    if (!(await run(fn, done))) throw new Error("failed");
  };
  const scheduleReopen = async (iso: string) => {
    if (!reopenDraft) return;
    const { fb, dueDate } = reopenDraft;
    await runOrThrow(() => reopenRequest(id, fb, dueDate || null, iso), `再依頼を予約しました（${scheduleLabel(iso)} に送ります）`);
    setReopenDraft(null);
    setReopenOpen(false);
    scrollToEndRef.current = true;
    await reloadLogs();
  };
  const saveReopenEdit = async (fb: string, dueDate: string) => {
    if (await run(() => updateReopenSchedule(id, fb, dueDate || null), "予約中の再依頼を保存しました")) setReopenEditing(false);
  };
  const reschedule = async (iso: string) => {
    if (!rescheduling) return;
    const { kind, logId } = rescheduling;
    await runOrThrow(() => rescheduleSend(kind, id, iso, logId), `送信日時を ${scheduleLabel(iso)} に変更しました`);
    setRescheduling(null);
    await reloadLogs();
  };
  const sendNow = async (kind: ScheduleKind, logId?: string) => {
    // 送れなかったときは、理由がトーストに出る（予約は残り、「送信できませんでした」になる）
    if (await run(() => sendScheduleNow(kind, id, logId), `${SCHEDULE_KIND_LABEL[kind]}を送りました`, `send:${kind}:${logId ?? ""}`)) {
      scrollToEndRef.current = true;
    }
    await reloadLogs();
  };
  const doCancel = async () => {
    if (!cancelling) return;
    const { kind, logId } = cancelling;
    if (kind === "request") {
      // 予約中の依頼の取り消しは、依頼の削除
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      try {
        await cancelSchedule("request", id);
        logDrafts.delete(draftKey(userId, id));
        toast("予約を取り消し、依頼を削除しました");
        onDeleted();
      } catch (e) {
        toast(e instanceof Error ? e.message : "取り消せませんでした", "error");
      } finally {
        busyRef.current = false;
        setBusy(false);
      }
      return;
    }
    await run(() => cancelSchedule(kind, id, logId), `${SCHEDULE_KIND_LABEL[kind]}の予約を取り消しました`);
    await reloadLogs();
  };
  const doDelete = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await deleteRequest(id);
      logDrafts.delete(draftKey(userId, id));
      toast("依頼を削除しました");
      onDeleted();
    } catch (e) {
      toast(e instanceof Error ? e.message : "削除に失敗しました", "error");
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const onPeopleChange = (next: PeopleValue) => {
    setPendingPeople(next);
    void run(() => changeRequestMembers(id, next.assignees.map(p => p.id), next.related.map(p => p.id)), "依頼先・関連を変更しました")
      .finally(() => setPendingPeople(null));
  };

  // ── コピー ──
  const [copied, setCopied] = useState<"content" | "link" | null>(null);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(copiedTimer.current), []);
  const showCopied = (what: "content" | "link") => {
    setCopied(what);
    window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopied(null), 2000);
  };
  const copyContent = async () => {
    const names = (list: RequestPerson[]) => (list.length > 0 ? list.map(p => p.name).join("、") : "なし");
    const text = [
      `【依頼】${request.title}`,
      `状態：${REQUEST_STATUS[status].label}`,
      `優先度：${REQUEST_PRIORITY[request.priority].label}`,
      `期限：${request.dueDate ? slashDate(request.dueDate) : "なし"}`,
      `プロジェクト：${projectName}`,
      `依頼者：${request.requesterName || "（削除された人）"}`,
      `依頼先：${names(request.assignees)}`,
      `関連：${names(request.related)}`,
      "",
      "【依頼内容】",
      richTextToLines(request.body) || "なし",
    ].join("\n");
    if (await copyText(text)) showCopied("content"); else toast("コピーできませんでした", "error");
  };
  const copyLink = async () => {
    if (await copyText(requestUrl(id))) showCopied("link"); else toast("コピーできませんでした", "error");
  };

  // ── 編集 ──
  const [draft, setDraft] = useState<EditDraft | null>(null);
  const editing = draft !== null;
  const startEdit = () => setDraft({ title: request.title, body: request.body, dueDate: request.dueDate ?? "", priority: request.priority });
  const cancelEdit = useCallback(() => setDraft(null), []);
  // ほかの人が完了・取り下げにしたら、編集をやめる
  useEffect(() => { if (!canEdit) setDraft(null); }, [canEdit]);
  // 編集中の Esc は、編集をやめるだけにする
  useEffect(() => {
    if (!editing) return;
    const h = () => { if (!suggestionOpen()) cancelEdit(); };
    escStack.push(h);
    return () => escStack.pop(h);
  }, [editing, cancelEdit]);
  const saveEdit = async () => {
    if (!draft || busyRef.current) return;
    const title = draft.title.trim();
    if (!title) { toast("依頼名を入れてください", "error"); return; }
    const body = isBlankRichText(draft.body) ? "" : draft.body;
    if (body && hasBlockedLink(body, linkKeys)) { toast(`${LINK_BLOCKED_MESSAGE}。依頼内容から取り除いてください`, "error"); return; }
    const patch: RequestPatch = {};
    if (title !== request.title) patch.title = title;
    if (body !== request.body) patch.body = body;
    if ((draft.dueDate || null) !== request.dueDate) patch.dueDate = draft.dueDate || null;
    if (draft.priority !== request.priority) patch.priority = draft.priority;
    if (Object.keys(patch).length === 0) { setDraft(null); return; }
    if (await run(() => updateRequest(id, patch), "保存しました")) setDraft(null);
  };

  // ── ログ ──
  const [logs, setLogs] = useState<RequestLog[] | null>(null);
  const [logError, setLogError] = useState(false);
  const logRunRef = useRef(0);
  const reloadLogs = useCallback(async () => {
    const r = ++logRunRef.current;
    try {
      const list = await loadRequestLogs(id);
      if (r === logRunRef.current) { setLogs(list); setLogError(false); }
    } catch {
      if (r === logRunRef.current) setLogError(true);
    }
  }, [id]);
  // 一覧の読み直しで、ほかの人の変更（ステータス・ログ）が届いたときも読み直す
  useEffect(() => { void reloadLogs(); }, [reloadLogs, request.updatedAt, request.logCount, status]);

  const draftId = draftKey(userId, id);
  const [logText, setLogText] = useState(() => logDrafts.get(draftId));
  const onLogChange = useCallback((html: string) => {
    setLogText(html);
    if (isBlankRichText(html)) logDrafts.delete(draftId); else logDrafts.set(draftId, html);
  }, [draftId]);
  const logPostingRef = useRef(false);
  const [logPosting, setLogPosting] = useState(false);
  /** 同じ内容を送り直したときは同じ ID にする（返事が届かなかった送信が、実は保存されていた場合に2件にしない） */
  const logSentRef = useRef<{ key: string; id: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollToEndRef = useRef(false);
  /** 送る前に止める理由があれば出して false。投稿と予約で同じ決まり */
  const canPostLog = () => {
    if (isBlankRichText(logText)) return false;
    if (hasBlockedLink(logText, linkKeys)) { toast(`${LINK_BLOCKED_MESSAGE}。ログから取り除いてください`, "error"); return false; }
    return true;
  };
  /** scheduledAt を渡すと予約（KAIZEN202612-039）。予約は失敗を投げる（日時のダイアログを開いたままにするため） */
  const postLog = async (scheduledAt?: string) => {
    if (logPostingRef.current || !canPostLog()) return;
    logPostingRef.current = true;
    setLogPosting(true);
    try {
      const key = `${scheduledAt ?? ""}|${logText}`;
      if (logSentRef.current?.key !== key) logSentRef.current = { key, id: newRequestId() };
      await addRequestLog(id, logSentRef.current.id, logText, scheduledAt);
      logSentRef.current = null;
      setLogText("");
      logDrafts.delete(draftId);
      setLogScheduling(false);
      if (scheduledAt) toast(`ログを予約しました（${scheduleLabel(scheduledAt)} に送ります）`);
      scrollToEndRef.current = true;
      await reloadLogs();
      void onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : "ログを登録できませんでした", "error");
      if (scheduledAt) throw e;
    } finally {
      logPostingRef.current = false;
      setLogPosting(false);
    }
  };
  const [logScheduling, setLogScheduling] = useState(false);
  // ── 自分が書いたログの編集・削除（KAIZEN202612-038。WBS の行のログと同じ動き） ──
  const [editingLogId, setEditingLogId] = useState<string | null>(null);
  const [editLogText, setEditLogText] = useState("");
  const [confirmLogId, setConfirmLogId] = useState<string | null>(null);
  // BUG-05 保存・削除は await を含むので ref で二重送信を止める。state はボタンの表示用
  const logEditRef = useRef(false);
  const [logEditBusy, setLogEditBusy] = useState(false);
  const isMyLog = (l: RequestLog) => l.kind === "comment" && !!userId && !!l.authorId && l.authorId === userId;
  const startLogEdit = (l: RequestLog) => { setConfirmLogId(null); setEditingLogId(l.id); setEditLogText(l.body); };
  const cancelLogEdit = useCallback(() => { setEditingLogId(null); setConfirmLogId(null); }, []);
  // ほかの画面で消されたログは、編集・削除の確認をやめる
  useEffect(() => {
    if (!logs) return;
    if (editingLogId && !logs.some(l => l.id === editingLogId)) setEditingLogId(null);
    if (confirmLogId && !logs.some(l => l.id === confirmLogId)) setConfirmLogId(null);
  }, [logs, editingLogId, confirmLogId]);
  // ログの編集中・削除の確認中の Esc は、それをやめるだけにする
  const logEditing = editingLogId !== null || confirmLogId !== null;
  useEffect(() => {
    if (!logEditing) return;
    const h = () => { if (!suggestionOpen()) cancelLogEdit(); };
    escStack.push(h);
    return () => escStack.pop(h);
  }, [logEditing, cancelLogEdit]);
  const saveLogEdit = async (l: RequestLog) => {
    if (logEditRef.current || isBlankRichText(editLogText)) return;
    if (editLogText === l.body) { setEditingLogId(null); return; }
    if (hasBlockedLink(editLogText, linkKeys)) { toast(`${LINK_BLOCKED_MESSAGE}。ログから取り除いてください`, "error"); return; }
    logEditRef.current = true;
    setLogEditBusy(true);
    try {
      await updateRequestLog(id, l.id, editLogText);
      setEditingLogId(null);
      await reloadLogs();
      void onChanged();
    } catch (e) {
      // 入力していた内容は残す
      toast(e instanceof Error ? e.message : "ログを保存できませんでした", "error");
    } finally {
      logEditRef.current = false;
      setLogEditBusy(false);
    }
  };
  const removeLog = async (l: RequestLog) => {
    if (logEditRef.current) return;
    logEditRef.current = true;
    setLogEditBusy(true);
    try {
      await deleteRequestLog(id, l.id);
      setConfirmLogId(null);
      if (editingLogId === l.id) setEditingLogId(null);
      toast("ログを削除しました");
      await reloadLogs();
      void onChanged();
    } catch (e) {
      toast(e instanceof Error ? e.message : "ログを削除できませんでした", "error");
    } finally {
      logEditRef.current = false;
      setLogEditBusy(false);
    }
  };

  // 自分で登録したら、いちばん下まで送る
  useLayoutEffect(() => {
    if (!scrollToEndRef.current || !scrollRef.current) return;
    scrollToEndRef.current = false;
    scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
  }, [logs]);

  const st = REQUEST_STATUS[pendingStatus ?? status];
  const pr = REQUEST_PRIORITY[request.priority];
  const overdue = isOverdue(request);
  const saveDisabled = busy || !draft?.title.trim();

  return (
    <>
      <style>{"@keyframes requestPanelIn{from{transform:translateX(102%)}to{transform:translateX(0)}}"}</style>
      <div {...modalLayerAttrs()} onClick={onClose} style={{ ...MODAL_LAYER_POSITION, zIndex: 300, background: "rgba(10,14,12,0.30)", backdropFilter: "blur(3px)" }} />
      <div data-request-detail={id}
        style={{ position: "fixed", top: TAB_MODAL_TOP, right: 0, bottom: 0, width: "56%", minWidth: 520, background: "#FAFAF8", zIndex: 301, boxShadow: "-16px 0 60px rgba(0,0,0,0.18)", display: "flex", flexDirection: "column", overflow: "hidden", animation: "requestPanelIn 0.28s cubic-bezier(0.16,1,0.3,1)" }}>

        {/* 見出し */}
        <div style={{ padding: "16px 24px 14px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFF", flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 600, color: "#9E9690", minWidth: 0, flex: 1 }}>
              <button type="button" onClick={onClose} title="依頼リストに戻る"
                style={{ border: "none", background: "transparent", padding: 0, font: "inherit", color: "#9E9690", cursor: "pointer", flexShrink: 0 }}
                onMouseEnter={e => { e.currentTarget.style.color = "#1A1714"; }} onMouseLeave={e => { e.currentTarget.style.color = "#9E9690"; }}>
                依頼リスト
              </button>
              <span style={{ color: "#D5D0CB", fontSize: 10 }}>/</span>
              <span data-request-project="" style={{ color: "#6B6458", fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{projectName}</span>
            </div>
            <div data-request-actions="" style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
              {openingTicket && <span data-opening-ticket={openingTicket} style={{ fontSize: 12, color: "#6B6458", marginRight: 6 }}><InlineLoading label={`${openingTicket} を開いています`} size={12} /></span>}
              {showReopen && (
                <IconButton action="reopen" title="FB を書いて再依頼する" label="再依頼" hover={["#ECFDF5", "#059669"]} onClick={() => setReopenOpen(true)} disabled={busy}><Repeat2 style={ICON} /></IconButton>
              )}
              {canEdit && !editing && (
                <IconButton action="edit" title="依頼を編集" hover={["#ECFDF5", "#059669"]} onClick={startEdit} disabled={busy}><Pencil style={ICON} /></IconButton>
              )}
              {showHold && (status === "on-hold"
                ? <IconButton action="unhold" title="保留を解除する" hover={["#FFFBEB", "#D97706"]} onClick={toggleHold} disabled={busy} loading={busyWhat === "unhold"}><PlayCircle style={ICON} /></IconButton>
                : <IconButton action="hold" title="保留にする" hover={["#FFFBEB", "#D97706"]} onClick={toggleHold} disabled={busy} loading={busyWhat === "hold"}><PauseCircle style={ICON} /></IconButton>)}
              {showWithdraw && (status === "withdrawn"
                ? <IconButton action="unwithdraw" title="取り下げを取り消す" hover={["#F1F5F9", "#475569"]} onClick={onWithdrawClick} disabled={busy} loading={busyWhat === "unwithdraw"}><RotateCcw style={ICON} /></IconButton>
                : <IconButton action="withdraw" title="依頼を取り下げる" hover={["#F1F5F9", "#475569"]} onClick={onWithdrawClick} disabled={busy}><Ban style={ICON} /></IconButton>)}
              <IconButton action="copy" title="依頼の内容をコピー" hover={["#ECFDF5", "#059669"]} onClick={copyContent} bubble={copied === "content"}><Copy style={ICON} /></IconButton>
              <IconButton action="link" title="依頼のリンクをコピー" hover={["#F0F9FF", "#0284C7"]} onClick={copyLink} bubble={copied === "link"}><LinkIcon style={ICON} /></IconButton>
              {mineRequester && (
                <IconButton action="delete" title="依頼を削除" hover={["#FEF2F2", "#DC2626"]} onClick={() => setConfirm("delete")} disabled={busy}><Trash2 style={ICON} /></IconButton>
              )}
              <IconButton action="close" title="閉じる" hover={["#F4F5F6", "#B0A9A4"]} onClick={onClose}><X style={{ width: 16, height: 16 }} /></IconButton>
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginBottom: 8 }}>
            <span data-chip="status" style={{ ...CHIP, color: st.color, background: st.bg, border: `1px solid ${st.border}` }}>{st.label}</span>
            <span data-chip="priority" style={{ ...CHIP, color: pr.color, background: pr.bg, border: `1px solid ${pr.border}` }}>優先度 {pr.label}</span>
            {overdue && <span data-chip="overdue" style={{ ...CHIP, color: "#DC2626", background: "#FEF2F2", border: "1px solid #FECACA" }}>期限切れ</span>}
          </div>

          {draft ? (
            <input value={draft.title} maxLength={MAX_TITLE_LENGTH} autoFocus data-edit="title" aria-label="依頼名"
              onChange={e => setDraft(d => d && { ...d, title: e.target.value })}
              onKeyDown={submitOnEnter(() => void saveEdit())}
              style={{ fontSize: 16, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.025em", lineHeight: 1.3, background: "transparent", border: "none", outline: "none", width: "100%", padding: 0, borderBottom: "1.5px solid #059669" }} />
          ) : (
            <h2 data-request-title="" style={{ fontSize: 16, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.025em", lineHeight: 1.3, margin: 0, overflowWrap: "anywhere", borderBottom: "1.5px solid transparent" }}>
              {request.title}
            </h2>
          )}

          <StatusSegments status={pendingStatus ?? status} enabled={canSetStatus && !busy && !editing} onSet={setStatus} />
        </div>

        {scheduled && request.scheduledAt && (
          <div data-request-banner="scheduled"
            style={{ flexShrink: 0, padding: "9px 24px", fontSize: 12, lineHeight: 1.6, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap",
              color: request.sendError ? "#B91C1C" : "#6D28D9", background: request.sendError ? "#FEF2F2" : "#F5F3FF",
              borderBottom: `1px solid ${request.sendError ? "#FECACA" : "#DDD6FE"}` }}>
            <ScheduleChip failed={!!request.sendError} tip={`送信の日時：${scheduleLabel(request.scheduledAt)}`} />
            <span style={{ flex: 1, minWidth: 200 }}>
              {request.sendError
                ? <><b>送信できませんでした：{request.sendError}</b> 直してから「今すぐ送る」か、取り消してください。</>
                : <><b>{scheduleLabel(request.scheduledAt)} に送ります。</b>それまでは、あなたのほかには見えず、ベル・Slack も届きません。</>}
            </span>
            <ScheduleActions busy={busy} sending={busyWhat === "send:request:"}
              onReschedule={() => setRescheduling({ kind: "request", at: request.scheduledAt!, due: request.dueDate })}
              onSendNow={() => void sendNow("request")} onCancel={() => setCancelling({ kind: "request" })} />
          </div>
        )}

        {(status === "on-hold" || status === "withdrawn") && (
          <div data-request-banner={status}
            style={{ flexShrink: 0, padding: "9px 24px", fontSize: 12, fontWeight: 700, lineHeight: 1.6,
              color: status === "on-hold" ? "#B45309" : "#475569", background: status === "on-hold" ? "#FFFBEB" : "#F1F5F9",
              borderBottom: `1px solid ${status === "on-hold" ? "#FDE68A" : "#CBD5E1"}` }}>
            {status === "on-hold"
              ? <>保留中です。<span style={{ fontWeight: 500 }}>解除すると「{REQUEST_STATUS[request.holdFromStatus ?? "todo"].label}」に戻ります。</span></>
              : <>取り下げられました。<span style={{ fontWeight: 500 }}>依頼者が取り消すと、取り下げる前のステータスに戻ります。</span></>}
          </div>
        )}

        {/* 中身 */}
        <div ref={scrollRef} data-request-body="" style={{ flex: 1, overflowY: "auto", padding: "18px 24px 24px", display: "flex", flexDirection: "column", gap: 14 }}>
          <section style={CARD} data-section="info">
            <p style={LABEL}>基本情報</p>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div style={{ display: "flex", gap: 16, flexWrap: "wrap" }}>
                <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 200 }} data-field="requester">
                  <span style={ROW_LABEL}>依頼者</span>
                  {request.requesterName ? (
                    <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12.5, fontWeight: 600, color: "#1A1714", minWidth: 0 }}>
                      <Avatar name={request.requesterName} size="xs" />
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{request.requesterName}</span>
                    </span>
                  ) : <span style={{ fontSize: 12, color: "#A09790" }}>（削除された人）</span>}
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 12, flex: 1, minWidth: 200 }} data-field="due">
                  <span style={ROW_LABEL}>期限</span>
                  {draft ? (
                    <div style={{ flex: 1 }}><DatePicker value={draft.dueDate} onChange={v => setDraft(d => d && { ...d, dueDate: v })} placeholder="期限なし" /></div>
                  ) : (
                    <span style={{ fontSize: 12.5, fontWeight: 600, color: overdue ? "#DC2626" : request.dueDate ? "#1A1714" : "#A09790" }}>
                      {request.dueDate ? slashDate(request.dueDate) : "なし"}
                    </span>
                  )}
                </div>
              </div>
              {draft && (
                <div style={{ display: "flex", alignItems: "center", gap: 12 }} data-field="priority">
                  <span style={ROW_LABEL}>優先度</span>
                  <div style={{ width: 160 }}>
                    <CustomSelect value={draft.priority} onChange={v => setDraft(d => d && { ...d, priority: v as RequestPriority })} options={PRIORITY_OPTIONS} />
                  </div>
                </div>
              )}
              <div data-field="people">
                <PeopleBoxes layout="rows" value={shownPeople} candidates={peopleCandidates} emails={emails}
                  editable={canEdit && !busy} commit="confirm" requireAssignee
                  onChange={onPeopleChange} onBlocked={m => toast(m, "error")} />
              </div>
            </div>
          </section>

          <section style={CARD} data-section="body">
            <p style={LABEL}>依頼内容</p>
            {draft ? (
              <div data-edit="body">
                <RichEditor value={draft.body} onChange={html => setDraft(d => d && { ...d, body: html })} minHeight={140} maxHeight={360}
                  placeholder="依頼したいことを書いてください。@ で人を、# でチケットを入れられます"
                  mentionPeople={editMentions} {...suggestions} {...linkHandlers} onSubmit={() => void saveEdit()} />
                <p style={{ fontSize: 11, color: "#A09790", margin: "6px 0 0 2px" }}>
                  新しく @ した人が依頼先にも関連にもいなければ、保存したときに関連へ入ります。対象プロジェクトは変えられません。
                </p>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 10 }}>
                  <button type="button" onClick={cancelEdit} disabled={busy} data-edit="cancel"
                    style={{ padding: "7px 14px", background: "#F4F5F6", color: "#6B6458", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: busy ? "not-allowed" : "pointer", fontFamily: "inherit" }}>
                    キャンセル
                  </button>
                  <button type="button" onClick={() => void saveEdit()} disabled={saveDisabled} data-edit="save"
                    style={{ padding: "7px 16px", background: saveDisabled ? "#F4F5F6" : "#059669", color: saveDisabled ? "#B0A9A4" : "#FFF", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: saveDisabled ? "not-allowed" : "pointer", fontFamily: "inherit" }}>
                    保存{busy && <BtnSpinner />}
                  </button>
                </div>
              </div>
            ) : isBlankRichText(request.body) ? (
              <p style={{ fontSize: 12.5, color: "#A09790", margin: 0 }}>依頼内容はありません</p>
            ) : (
              <RichEditor key={request.updatedAt} value={request.body} readOnly toolbar={false} minHeight={20} {...linkHandlers} />
            )}
          </section>

          <section style={CARD} data-section="logs">
            <p style={LABEL}>ログ{logs ? ` ${logs.length}件` : ""}</p>
            {logError && !logs ? (
              <p style={{ fontSize: 12, color: "#DC2626", margin: 0 }}>
                ログを読み込めませんでした。
                <button type="button" onClick={() => void reloadLogs()} style={{ border: "none", background: "transparent", color: "#059669", fontWeight: 700, cursor: "pointer", fontFamily: "inherit", fontSize: 12 }}>もう一度読み込む</button>
              </p>
            ) : !logs ? (
              <p style={{ fontSize: 12, color: "#A09790", margin: 0 }}><InlineLoading /></p>
            ) : logs.length === 0 && !request.reopenSchedule ? (
              <p style={{ fontSize: 12, color: "#A09790", margin: 0 }}>まだログはありません</p>
            ) : (
              <div data-log-list="" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {logs.map(l => (l.kind === "event"
                  ? <EventLog key={l.id} log={l} />
                  : <CommentLog key={l.id} log={l} linkHandlers={linkHandlers}
                    mine={isMyLog(l)} editing={editingLogId === l.id} confirming={confirmLogId === l.id} busy={logEditBusy || busy}
                    editText={editLogText} onEditText={setEditLogText}
                    mentionPeople={logMentions} suggestions={suggestions}
                    onStartEdit={() => startLogEdit(l)} onCancel={cancelLogEdit} onSave={() => void saveLogEdit(l)}
                    onAskDelete={() => { setEditingLogId(null); setConfirmLogId(l.id); }} onDelete={() => void removeLog(l)}
                    onReschedule={() => l.scheduledAt && setRescheduling({ kind: "log", logId: l.id, at: l.scheduledAt, due: null })}
                    onSendNow={() => void sendNow("log", l.id)} sending={busyWhat === `send:log:${l.id}`} />))}
                {request.reopenSchedule && (
                  <ReopenScheduleLog schedule={request.reopenSchedule} authorName={request.requesterName} busy={busy} sending={busyWhat === "send:reopen:"} linkHandlers={linkHandlers}
                    onEdit={() => setReopenEditing(true)}
                    onReschedule={() => setRescheduling({ kind: "reopen", at: request.reopenSchedule!.scheduledAt, due: request.reopenSchedule!.dueDate })}
                    onSendNow={() => void sendNow("reopen")} onCancel={() => setCancelling({ kind: "reopen" })} />
                )}
              </div>
            )}
          </section>
        </div>

        {/* ログの入力 */}
        <div data-log-input="" style={{ flexShrink: 0, borderTop: "1px solid rgba(26,23,20,0.07)", background: "#FFF", padding: "12px 24px 14px" }}>
          <div style={{ display: "flex", gap: 10, alignItems: "flex-end" }}>
            <div style={{ flex: 1, minWidth: 0 }}>
              <RichEditor value={logText} onChange={onLogChange} onSubmit={() => void postLog()} minHeight={44} maxHeight={180} toolbar={false}
                placeholder="ログを入力（@ で人を、# でチケットを入れられます。Ctrl+Enter で登録）"
                mentionPeople={logMentions} {...suggestions} {...linkHandlers} />
            </div>
            <span data-log-submit="">
              <SendSplitButton size="sm" label="登録" loading={logPosting} disabled={isBlankRichText(logText)}
                onClick={() => void postLog()} onSchedule={() => { if (!logPostingRef.current && canPostLog()) setLogScheduling(true); }}
                scheduleDisabledReason={scheduled ? "予約中の依頼には、ログを予約できません（依頼を送ったあとに予約できます）" : undefined} />
            </span>
          </div>
        </div>
      </div>

      {/* チケット詳細は、依頼の詳細の上に重ねる（同じ重なり順で、後ろに置いたものが上に出る） */}
      {ticketPanel && (
        <TicketDetailPanel
          ticket={ticketPanel.ticket}
          projectId={ticketPanel.projectId}
          sprintId={ticketPanel.sprintId}
          projectSlug={ticketPanel.projectSlug}
          onClose={() => setTicketPanel(null)}
          onDeleted={() => setTicketPanel(null)}
          onSelectTicket={child => setTicketPanel(prev => (prev ? { ...prev, ticket: child } : prev))}
        />
      )}

      {reopenOpen && (
        <ReopenDialog initialDueDate={request.dueDate ?? ""} busy={busy} linkKeys={linkKeys}
          mentionPeople={logMentions} suggestions={suggestions} linkScope={linkScope}
          onSubmit={doReopen} onSchedule={(fb, dueDate) => setReopenDraft({ fb, dueDate })} onClose={() => setReopenOpen(false)} />
      )}
      {reopenEditing && request.reopenSchedule && (
        <ReopenDialog initialDueDate={request.reopenSchedule.dueDate ?? ""} initialBody={request.reopenSchedule.body} busy={busy} linkKeys={linkKeys}
          mentionPeople={logMentions} suggestions={suggestions} linkScope={linkScope} editingSchedule={request.reopenSchedule}
          onSubmit={saveReopenEdit} onClose={() => setReopenEditing(false)} />
      )}
      {reopenDraft && (
        <ScheduleDialog title="再依頼を予約して送信" submitLabel="予約する" dueDate={reopenDraft.dueDate || null}
          note="選んだ日時に再依頼を送ります。それまで依頼は「完了」のままで、依頼先には見えず、ベル・Slack も届きません。"
          onSubmit={scheduleReopen} onClose={() => setReopenDraft(null)} />
      )}
      {logScheduling && (
        <ScheduleDialog title="ログを予約して送信" submitLabel="予約する"
          note="選んだ日時にログを送ります。それまでは、あなたのほかには見えず、@ した人へのベル・Slack も届きません。"
          onSubmit={iso => postLog(iso)} onClose={() => setLogScheduling(false)} />
      )}
      {rescheduling && (
        <ScheduleDialog title="送信日時を変更" submitLabel="変更する" initial={rescheduling.at} dueDate={rescheduling.due}
          note={`予約中の${SCHEDULE_KIND_LABEL[rescheduling.kind]}を送る日時を変えます。`}
          onSubmit={reschedule} onClose={() => setRescheduling(null)} />
      )}
      {cancelling && (
        <ConfirmDialog zIndex={340} title="予約の取り消し" confirmLabel="取り消す" hasWarningText={false}
          message={cancelling.kind === "request"
            ? "予約を取り消し、この依頼を削除します。\n依頼先・関連の人には、何も届いていません。元に戻せません。"
            : `予約中の${SCHEDULE_KIND_LABEL[cancelling.kind]}を削除します。\n誰にも届いていません。元に戻せません。`}
          onConfirm={doCancel} onClose={() => setCancelling(null)} />
      )}
      {confirm === "withdraw" && (
        <ConfirmDialog zIndex={320} title="依頼の取り下げ" confirmLabel="取り下げる" confirmColor="#475569" hasWarningText={false}
          message={"この依頼を取り下げます。\n依頼先・関連の人に知らせます。あとから依頼者が取り消せます。"}
          onConfirm={doWithdraw} onClose={() => setConfirm(null)} />
      )}
      {confirm === "delete" && (
        <ConfirmDialog zIndex={320} title="依頼の削除" confirmLabel="削除する" hasWarningText={false}
          message={"この依頼を削除します。\n全員のリストから消え、元に戻せません。ログも消えます。"}
          onConfirm={doDelete} onClose={() => setConfirm(null)} />
      )}
    </>
  );
}

/** 見出しのアイコン（チケット詳細と同じ形と色）。説明はマウスを乗せると出る */
function IconButton({ action, title, hover, onClick, disabled, loading = false, bubble, label, children }: {
  action: string; title: string; hover: [string, string]; onClick: () => void; disabled?: boolean; bubble?: boolean;
  /** 押したあと待っている間。アイコンの代わりにぐるぐるを出す（KAIZEN202612-069） */
  loading?: boolean;
  /** アイコンの横に出す文字（再依頼のように、押すと何が起きるかを見て分かるようにしたいとき） */
  label?: string;
  children: ReactNode;
}) {
  const rest = bubble ? "#059669" : "#B0A9A4";
  return (
    <div style={{ position: "relative" }}>
      {bubble && (
        <div style={{ position: "absolute", top: "calc(100% + 6px)", left: "50%", transform: "translateX(-50%)", background: "#1E293B", color: "#fff", fontSize: 12, padding: "4px 8px", borderRadius: 6, whiteSpace: "nowrap", pointerEvents: "none", zIndex: 9999 }}>
          コピーしました！
          <div style={{ position: "absolute", bottom: "100%", left: "50%", transform: "translateX(-50%)", border: "5px solid transparent", borderBottomColor: "#1E293B" }} />
        </div>
      )}
      <button type="button" onClick={onClick} disabled={disabled || loading} title={title} aria-label={title} aria-busy={loading || undefined} data-action={action}
        style={{ display: "flex", alignItems: "center", gap: 4, padding: label ? "7px 10px 7px 8px" : 7, borderRadius: 9, border: "none", background: "transparent", cursor: loading ? "progress" : disabled ? "not-allowed" : "pointer", color: rest, opacity: disabled && !loading ? 0.5 : 1, fontSize: 12, fontWeight: 700, fontFamily: "inherit" }}
        onMouseEnter={e => { if (disabled) return; e.currentTarget.style.background = hover[0]; e.currentTarget.style.color = hover[1]; }}
        onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = rest; }}>
        {loading ? <BtnSpinner size={15} inFlex /> : children}{label}
      </button>
    </div>
  );
}

/** 再依頼のダイアログ（KAIZEN202612-032）。FB の内容（必須）と期限（今の値から変えてよい・消してもよい） */
function ReopenDialog({ initialDueDate, initialBody = "", busy, linkKeys, mentionPeople, suggestions, linkScope, onSubmit, onSchedule, editingSchedule, onClose }: {
  initialDueDate: string;
  /** KAIZEN202612-039 予約中の再依頼を直すときの、今の FB */
  initialBody?: string;
  /** 予約中の再依頼を直すとき。期限は送信の日より前にできない */
  editingSchedule?: ReopenSchedule;
  /** 「予約して送信…」を選んだとき（予約の日時は呼び出し側で選ぶ） */
  onSchedule?: (fb: string, dueDate: string) => void;
  busy: boolean;
  linkKeys: string[] | null;
  mentionPeople: MentionPerson[];
  suggestions: Pick<ComponentProps<typeof RichEditor>, "tickets" | "backlogItems" | "wikiItems" | "minuteItems" | "fileItems">;
  linkScope: LinkHandlers["linkScope"];
  onSubmit: (fb: string, dueDate: string) => Promise<void>;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [fb, setFb] = useState(initialBody);
  const [dueDate, setDueDate] = useState(initialDueDate);
  const blank = isBlankRichText(fb);
  const checked = () => {
    if (busy || blank) return false;
    if (hasBlockedLink(fb, linkKeys)) { toast(`${LINK_BLOCKED_MESSAGE}。FB の内容から取り除いてください`, "error"); return false; }
    return true;
  };
  const submit = () => { if (checked()) void onSubmit(fb, dueDate); };
  const schedule = () => { if (checked()) onSchedule?.(fb, dueDate); };
  return (
    <DialogShell title={editingSchedule ? "予約中の再依頼を編集" : "再依頼"} size="md" zIndex={320} busy={busy} onClose={onClose}
      footer={<>
        {blank && <span style={{ fontSize: 11.5, color: "#A09790", marginRight: "auto", alignSelf: "center" }}>FB の内容を入れると再依頼できます</span>}
        <BtnSecondary onClick={onClose} disabled={busy}>キャンセル</BtnSecondary>
        {editingSchedule || !onSchedule
          ? <BtnPrimary onClick={submit} disabled={blank} loading={busy}>{editingSchedule ? "保存する" : "再依頼する"}</BtnPrimary>
          : <SendSplitButton label="再依頼する" onClick={submit} onSchedule={schedule} disabled={blank} loading={busy} />}
      </>}>
      <p style={{ fontSize: 12, color: "#6B6458", margin: "0 0 12px", lineHeight: 1.7 }}>
        {editingSchedule
          ? `${scheduleLabel(editingSchedule.scheduledAt)} に送る再依頼の内容を直します。送るまでは、依頼先には見えません。`
          : "ステータスを「完了」から「未対応」に戻し、依頼先に知らせます。依頼番号・URL は変わりません。"}
      </p>
      <div data-reopen="fb">
        <label className={labelCls}>FB の内容 *</label>
        <RichEditor value={fb} onChange={setFb} minHeight={120} maxHeight={300}
          placeholder="追加でお願いしたいことや、できていない部分を書いてください。@ で人を、# でチケットを入れられます"
          mentionPeople={mentionPeople} {...suggestions} linkScope={linkScope}
          // 書いている途中で別の画面へ移らないよう、リンクを押しても何もしない
          onTicketClick={noop} onBacklogClick={noop} onWikiClick={noop} onMinuteClick={noop} onFileClick={noop} onInternalLinkClick={noop}
          onSubmit={submit} />
      </div>
      <div data-reopen="due" style={{ marginTop: 14, maxWidth: 240 }}>
        <DatePicker label="期限" value={dueDate} onChange={setDueDate} placeholder="期限なし"
          min={editingSchedule ? jstDateOf(editingSchedule.scheduledAt) : undefined} />
      </div>
    </DialogShell>
  );
}

const noop = () => {};

/** 未対応・対応中・完了。押せるのは依頼先だけで、ほかの人には今の状態の表示だけを出す */
function StatusSegments({ status, enabled, onSet }: { status: RequestStatus; enabled: boolean; onSet: (s: SetStatus) => void }) {
  return (
    <div data-status-segments={enabled ? "enabled" : "readonly"}
      title={enabled ? undefined : "未対応・対応中・完了に変えられるのは依頼先だけです"}
      style={{ display: "flex", marginTop: 12, border: "1px solid rgba(26,23,20,0.10)", borderRadius: 9, overflow: "hidden", background: "#FFF" }}>
      {SET_STATUSES.map((s, i) => {
        const on = s === status;
        const meta = REQUEST_STATUS[s];
        const style: CSSProperties = {
          flex: 1, padding: "7px 0", fontSize: 12, fontWeight: 700, textAlign: "center", fontFamily: "inherit",
          border: "none", borderLeft: i > 0 ? "1px solid rgba(26,23,20,0.10)" : "none",
          background: on ? meta.bg : "#FFF", color: on ? meta.color : enabled ? "#6B6458" : "#C9C4BB",
        };
        return enabled
          ? <button key={s} type="button" onClick={() => onSet(s)} data-set-status={s} aria-pressed={on} style={{ ...style, cursor: on ? "default" : "pointer" }}>{meta.label}</button>
          : <span key={s} data-current={on ? "" : undefined} style={{ ...style, cursor: "default" }}>{meta.label}</span>;
      })}
    </div>
  );
}

/** 自動の記録（ステータス・編集）。1行で、人が書いたログより目立たなくする */
function EventLog({ log }: { log: RequestLog }) {
  return (
    <div data-log-kind="event" style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "#9E9690", padding: "2px 0" }}>
      <span style={{ width: 7, height: 7, borderRadius: 99, background: "#C9C4BB", flexShrink: 0 }} />
      <span style={{ fontWeight: 600, color: "#6B6458", overflowWrap: "anywhere", minWidth: 0 }}>{log.body}</span>
      <span style={{ whiteSpace: "nowrap" }}>{log.authorName}</span>
      <span style={{ whiteSpace: "nowrap", color: "#C9C4BB", marginLeft: "auto" }}>{formatTs(log.createdAt)}</span>
    </div>
  );
}

const LOG_LINK_BTN: CSSProperties = { padding: 0, fontSize: 11, fontWeight: 600, color: "#9E9690", background: "transparent", border: "none", cursor: "pointer", fontFamily: "inherit" };
const LOG_SMALL_BTN: CSSProperties = {
  height: 26, padding: "0 12px", fontSize: 11.5, fontWeight: 700, borderRadius: 7, cursor: "pointer", fontFamily: "inherit",
  border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: "#3F3A33",
};

/**
 * 人が書いたログ（チケット詳細のコメントと同じ形）。
 * KAIZEN202612-038 自分が書いたログ（mine）にだけ「編集」「削除」を出す。編集はその場で入力欄に変わる（Ctrl+Enter で保存）
 */
function CommentLog({
  log, linkHandlers, mine, editing, confirming, busy, editText, onEditText, mentionPeople, suggestions,
  onStartEdit, onCancel, onSave, onAskDelete, onDelete, onReschedule, onSendNow, sending = false,
}: {
  /** KAIZEN202612-039 予約中のログ（自分のものだけ見える）の、送信日時の変更・今すぐ送る */
  onReschedule: () => void;
  onSendNow: () => void;
  /** ［今すぐ送る］を押して待っている（KAIZEN202612-069） */
  sending?: boolean;
  log: RequestLog;
  linkHandlers: LinkHandlers;
  mine: boolean;
  editing: boolean;
  confirming: boolean;
  busy: boolean;
  editText: string;
  onEditText: (html: string) => void;
  mentionPeople: MentionPerson[];
  suggestions: Pick<ComponentProps<typeof RichEditor>, "tickets" | "backlogItems" | "wikiItems" | "minuteItems" | "fileItems">;
  onStartEdit: () => void;
  onCancel: () => void;
  onSave: () => void;
  onAskDelete: () => void;
  onDelete: () => void;
}) {
  const saveDisabled = busy || isBlankRichText(editText);
  const scheduledAt = log.scheduledAt;
  return (
    <div data-log-kind="comment" data-log-id={log.id} data-log-scheduled={scheduledAt ? "" : undefined}
      style={{ display: "flex", gap: 10, ...(scheduledAt ? SCHEDULED_LOG_BOX : {}) }}>
      <Avatar name={log.authorName || "?"} size="xs" />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{log.authorName || "（削除された人）"}</span>
          {scheduledAt ? (
            <>
              <ScheduleChip failed={!!log.sendError} tip={`送信の日時：${scheduleLabel(scheduledAt)}`} />
              <span style={{ fontSize: 10.5, color: "#7C3AED", fontWeight: 600 }}>{scheduleLabel(scheduledAt)} に送ります</span>
            </>
          ) : (
            <>
              <span style={{ fontSize: 10, color: "#C9C4BB" }}>{formatTs(log.createdAt)}</span>
              {isLogEdited(log) && <span data-log-edited="" style={{ fontSize: 10, color: "#C9C4BB" }}>（編集済み）</span>}
            </>
          )}
          <div style={{ flex: 1 }} />
          {mine && !editing && (
            <>
              <button type="button" onClick={onStartEdit} disabled={busy} data-log-action="edit" style={LOG_LINK_BTN}>編集</button>
              {scheduledAt && (
                <>
                  <button type="button" onClick={onReschedule} disabled={busy} data-log-action="reschedule" style={LOG_LINK_BTN}>日時を変更</button>
                  <button type="button" onClick={onSendNow} disabled={busy} aria-busy={sending || undefined} data-log-action="send-now" style={{ ...LOG_LINK_BTN, color: "#059669", ...(sending ? { opacity: 1, cursor: "progress" } : {}) }}>今すぐ送る{sending && <BtnSpinner size={11} />}</button>
                </>
              )}
              <button type="button" onClick={onAskDelete} disabled={busy} data-log-action="delete" style={{ ...LOG_LINK_BTN, color: "#DC2626" }}>
                {scheduledAt ? "取り消し" : "削除"}
              </button>
            </>
          )}
        </div>
        {scheduledAt && log.sendError && (
          <p data-log-send-error="" style={{ fontSize: 11.5, fontWeight: 700, color: "#DC2626", margin: "0 0 5px" }}>
            送信できませんでした：{log.sendError}
          </p>
        )}
        {editing ? (
          <div data-log-edit="">
            <RichEditor value={editText} onChange={onEditText} onSubmit={onSave} autoFocus toolbar={false} minHeight={44} maxHeight={180}
              mentionPeople={mentionPeople} {...suggestions} {...linkHandlers} />
            <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 6, marginTop: 6 }}>
              <span style={{ fontSize: 10.5, color: "#A09790", marginRight: "auto" }}>Ctrl / ⌘ + Enter で保存、Esc でキャンセル</span>
              <button type="button" onClick={onCancel} disabled={busy} data-log-edit="cancel" style={LOG_SMALL_BTN}>キャンセル</button>
              <button type="button" onClick={onSave} disabled={saveDisabled} data-log-edit="save"
                style={{ ...LOG_SMALL_BTN, color: "#FFF", borderColor: "transparent", background: saveDisabled ? "#C9C4BB" : "#059669", cursor: saveDisabled ? "not-allowed" : "pointer" }}>
                保存{busy && <BtnSpinner />}
              </button>
            </div>
          </div>
        ) : (
          <RichEditor value={log.body} readOnly toolbar={false} minHeight={20} {...linkHandlers} />
        )}
        {confirming && (
          <div data-log-confirm="" style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, padding: "6px 8px", background: "#FEF2F2", borderRadius: 7 }}>
            <span style={{ flex: 1, fontSize: 12, color: "#991B1B" }}>{scheduledAt ? "予約を取り消して、このログを削除しますか？" : "このログを削除しますか？"}</span>
            <button type="button" onClick={onCancel} disabled={busy} style={LOG_SMALL_BTN}>キャンセル</button>
            <button type="button" onClick={onDelete} disabled={busy} data-log-confirm="delete"
              style={{ ...LOG_SMALL_BTN, color: "#FFF", background: "#DC2626", borderColor: "transparent" }}>
              削除する{busy && <BtnSpinner />}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

// ── 予約（KAIZEN202612-039） ──

/** 予約中のログ・再依頼の枠（送ったログと見分けられるよう、薄い紫で囲む） */
const SCHEDULED_LOG_BOX: CSSProperties = { background: "#FAF8FF", border: "1px dashed #DDD6FE", borderRadius: 10, padding: "8px 10px" };

/** 送信の日時の、日本時間の日付（期限の下限に使う） */
const jstDateOf = (iso: string) => jstParts(iso).date;

/** 予約中の依頼の帯の、送信日時の変更・今すぐ送る・取り消し */
function ScheduleActions({ busy, sending = false, onReschedule, onSendNow, onCancel }: {
  busy: boolean; onReschedule: () => void; onSendNow: () => void; onCancel: () => void;
  /** ［今すぐ送る］を押して待っている */
  sending?: boolean;
}) {
  const btn = (color: string): CSSProperties => ({
    display: "inline-flex", alignItems: "center", gap: 4, height: 26, padding: "0 10px", fontSize: 11.5, fontWeight: 700,
    borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color, cursor: busy ? "not-allowed" : "pointer",
    fontFamily: "inherit", opacity: busy ? 0.6 : 1,
  });
  return (
    <span data-schedule-actions="" style={{ display: "inline-flex", gap: 6, flexShrink: 0 }}>
      <button type="button" onClick={onReschedule} disabled={busy} data-schedule-action="reschedule" style={btn("#3F3A33")}>
        <Clock style={{ width: 12, height: 12 }} />日時を変更
      </button>
      <button type="button" onClick={onSendNow} disabled={busy} aria-busy={sending || undefined} data-schedule-action="send-now" style={{ ...btn("#059669"), ...(sending ? { opacity: 1, cursor: "progress" } : {}) }}>
        <Send style={{ width: 12, height: 12 }} />今すぐ送る{sending && <BtnSpinner size={12} inFlex />}
      </button>
      <button type="button" onClick={onCancel} disabled={busy} data-schedule-action="cancel" style={btn("#DC2626")}>取り消し</button>
    </span>
  );
}

/** 予約中の再依頼（見えるのは依頼者だけ）。ログの欄のいちばん下に出す */
function ReopenScheduleLog({ schedule, authorName, busy, sending = false, linkHandlers, onEdit, onReschedule, onSendNow, onCancel }: {
  schedule: ReopenSchedule;
  authorName: string;
  busy: boolean;
  /** ［今すぐ送る］を押して待っている（KAIZEN202612-069） */
  sending?: boolean;
  linkHandlers: LinkHandlers;
  onEdit: () => void;
  onReschedule: () => void;
  onSendNow: () => void;
  onCancel: () => void;
}) {
  return (
    <div data-log-kind="reopen-schedule" style={{ display: "flex", gap: 10, ...SCHEDULED_LOG_BOX }}>
      <Avatar name={authorName || "?"} size="xs" />
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>再依頼</span>
          <ScheduleChip failed={!!schedule.sendError} tip={`送信の日時：${scheduleLabel(schedule.scheduledAt)}`} />
          <span style={{ fontSize: 10.5, color: "#7C3AED", fontWeight: 600 }}>{scheduleLabel(schedule.scheduledAt)} に送ります</span>
          <div style={{ flex: 1 }} />
          <button type="button" onClick={onEdit} disabled={busy} data-log-action="edit" style={LOG_LINK_BTN}>編集</button>
          <button type="button" onClick={onReschedule} disabled={busy} data-log-action="reschedule" style={LOG_LINK_BTN}>日時を変更</button>
          <button type="button" onClick={onSendNow} disabled={busy} aria-busy={sending || undefined} data-log-action="send-now" style={{ ...LOG_LINK_BTN, color: "#059669", ...(sending ? { opacity: 1, cursor: "progress" } : {}) }}>今すぐ送る{sending && <BtnSpinner size={11} />}</button>
          <button type="button" onClick={onCancel} disabled={busy} data-log-action="delete" style={{ ...LOG_LINK_BTN, color: "#DC2626" }}>取り消し</button>
        </div>
        {schedule.sendError && (
          <p data-log-send-error="" style={{ fontSize: 11.5, fontWeight: 700, color: "#DC2626", margin: "0 0 5px" }}>
            送信できませんでした：{schedule.sendError}
          </p>
        )}
        <p style={{ fontSize: 11, color: "#6B6458", margin: "0 0 4px" }}>
          送ると「完了」から「未対応」に戻ります。期限：{schedule.dueDate ? slashDate(schedule.dueDate) : "なし"}
        </p>
        <RichEditor key={schedule.body} value={schedule.body} readOnly toolbar={false} minHeight={20} {...linkHandlers} />
      </div>
    </div>
  );
}
