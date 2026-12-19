// 依頼リストのデータの読み込みと、API（api/requests/[resource].ts）の呼び出し（ENHA2-060）。
//
// 読み取りは Supabase から直接行う。見られるのは依頼者・依頼先・関連の人だけで、DB の権限（RLS）が決める。
// 書き込みはすべて API を通す（画面からテーブルへは書けない）。
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { appOrigin } from "@/app/lib/appOrigin";

export type RequestStatus = "todo" | "in-progress" | "done" | "on-hold" | "withdrawn";
export type RequestPriority = "high" | "medium" | "low";
export type MemberKind = "assignee" | "related";

export interface RequestPerson { id: string; name: string; email?: string }

export interface WorkRequest {
  id: string;
  /** null は「その他（プロジェクトなし）」 */
  projectId: string | null;
  title: string;
  body: string;
  priority: RequestPriority;
  dueDate: string | null;
  status: RequestStatus;
  /** 保留を解除したときに戻るステータス（保留中のときだけ） */
  holdFromStatus: RequestStatus | null;
  requesterId: string | null;
  requesterName: string;
  createdAt: string;
  updatedAt: string;
  assignees: RequestPerson[];
  related: RequestPerson[];
  logCount: number;
  /** KAIZEN202612-039 送信の日時（予約中の依頼だけ。見えるのは依頼者だけ） */
  scheduledAt: string | null;
  /** 予約を送れなかった理由 */
  sendError: string | null;
  /** 自分が予約しているログ（送信の日時の順） */
  scheduledLogs: ScheduledItem[];
  /** 自分が予約している再依頼 */
  reopenSchedule: ReopenSchedule | null;
}

/** 予約中のもの（KAIZEN202612-039）。予約した本人にだけ見える */
export interface ScheduledItem { id: string; scheduledAt: string; sendError: string | null }
export interface ReopenSchedule extends ScheduledItem { body: string; dueDate: string | null }

export interface RequestProject {
  id: string; name: string; slug: string;
  /** Dev Ticket の URL の先頭に来てよい文字（ID・識別子・前の識別子） */
  linkKeys: string[];
  /** 依頼先・関連に選べる人 */
  personIds: string[];
}

export interface RequestOptions {
  /** 自分の組織の人（自分を除く） */
  people: RequestPerson[];
  /** 新しい依頼に選べるプロジェクト */
  projects: RequestProject[];
  /** 登録済みの依頼の対象だが、新しい依頼には選べないもの（アーカイブ済み・参加を外れた） */
  otherProjects: RequestProject[];
}

export const REQUEST_STATUS: Record<RequestStatus, { label: string; color: string; bg: string; border: string }> = {
  "todo":        { label: "未対応",   color: "#6B6458", bg: "#F4F5F6", border: "rgba(26,23,20,0.12)" },
  "in-progress": { label: "対応中",   color: "#2563EB", bg: "#EFF6FF", border: "#BFDBFE" },
  "done":        { label: "完了",     color: "#059669", bg: "#ECFDF5", border: "#A7F3D0" },
  "on-hold":     { label: "保留",     color: "#D97706", bg: "#FFFBEB", border: "#FDE68A" },
  "withdrawn":   { label: "取り下げ", color: "#64748B", bg: "#F1F5F9", border: "#CBD5E1" },
};

export const REQUEST_PRIORITY: Record<RequestPriority, { label: string; color: string; bg: string; border: string }> = {
  high:   { label: "高", color: "#DC2626", bg: "#FEF2F2", border: "#FECACA" },
  medium: { label: "中", color: "#D97706", bg: "#FFFBEB", border: "#FDE68A" },
  low:    { label: "低", color: "#0284C7", bg: "#F0F9FF", border: "#BAE6FD" },
};

export const PRIORITY_OPTIONS = (["high", "medium", "low"] as const)
  .map(value => ({ value, label: REQUEST_PRIORITY[value].label, color: REQUEST_PRIORITY[value].color }));

export const OTHER_PROJECT_LABEL = "その他（プロジェクトなし）";

// ── 立場と、できること ────────────────────────────────────────
// サーバーも同じ決まりで確かめている。ここは、使えないボタンを出さないためのもの

export const isFinished = (r: WorkRequest) => r.status === "done" || r.status === "withdrawn";
export const isRequester = (r: WorkRequest, userId: string) => !!userId && r.requesterId === userId;
export const isAssignee = (r: WorkRequest, userId: string) => r.assignees.some(p => p.id === userId);

// KAIZEN202612-039 予約中の依頼は、送るまでステータスを変えられず、一括の操作の対象にもならない
export const canHold = (r: WorkRequest, userId: string) =>
  !r.scheduledAt && (isRequester(r, userId) || isAssignee(r, userId)) && (r.status === "todo" || r.status === "in-progress");
export const canWithdraw = (r: WorkRequest, userId: string) => !r.scheduledAt && isRequester(r, userId) && !isFinished(r);
export const canDelete = (r: WorkRequest, userId: string) => !r.scheduledAt && isRequester(r, userId);

/** 今日の日付（端末の時刻。YYYY-MM-DD） */
function today(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}
/** 期限を過ぎた未完了の依頼。完了・取り下げは過ぎていても数えない */
export const isOverdue = (r: WorkRequest) => !!r.dueDate && !isFinished(r) && r.dueDate < today();

// ── 予約送信の日時（KAIZEN202612-039。時刻は日本時間。サーバーも同じ決まりで確かめている） ──

/** 送信の時刻の刻み（分） */
export const SCHEDULE_STEP_MINUTES = 5;
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;
const pad2 = (n: number) => String(n).padStart(2, "0");

/** 日時を日本時間の日付（YYYY-MM-DD）と時刻（H:MM）に分ける */
export function jstParts(iso: string): { date: string; time: string } {
  const d = new Date(new Date(iso).getTime() + JST_OFFSET_MS);
  return {
    date: `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`,
    time: `${d.getUTCHours()}:${pad2(d.getUTCMinutes())}`,
  };
}

/** 予約の日時の表示（日本時間。例 12/20 9:00） */
export function scheduleLabel(iso: string): string {
  const { date, time } = jstParts(iso);
  const [, m, d] = date.split("-").map(Number);
  return `${m}/${d} ${time}`;
}

/** 手で入れた時刻を H:MM にする（例 9:05・09:05・905・0905・9時5分）。読めなければ null */
export function parseTimeInput(text: string): { hour: number; minute: number } | null {
  const s = text.normalize("NFKC").replace(/\s/g, "").replace(/時/, ":").replace(/分$/, "");
  const m = /^(\d{1,2}):(\d{1,2})$/.exec(s) ?? /^(\d{1,2})(\d{2})$/.exec(s);
  if (!m) return /^\d{1,2}$/.test(s) && Number(s) < 24 ? { hour: Number(s), minute: 0 } : null;
  const hour = Number(m[1]), minute = Number(m[2]);
  return hour < 24 && minute < 60 ? { hour, minute } : null;
}
export const formatTime = (hour: number, minute: number) => `${hour}:${pad2(minute)}`;

/** 5分刻みの時刻の候補（0:00〜23:55） */
export const TIME_OPTIONS: string[] = Array.from({ length: (24 * 60) / SCHEDULE_STEP_MINUTES }, (_, i) =>
  formatTime(Math.floor((i * SCHEDULE_STEP_MINUTES) / 60), (i * SCHEDULE_STEP_MINUTES) % 60));

/**
 * 日付と時刻（日本時間）から送信の日時を作る。予約できないときは error に理由を入れる。
 * dueDate を渡すと、送信の日が期限より後なら止める（依頼・再依頼）
 */
export function buildSchedule(date: string, time: string, dueDate: string | null): { iso: string | null; error: string | null } {
  if (!date) return { iso: null, error: "日付を選んでください" };
  const t = parseTimeInput(time);
  if (!t) return { iso: null, error: "時刻を 9:05 のように入れてください" };
  if (t.minute % SCHEDULE_STEP_MINUTES !== 0) return { iso: null, error: `時刻は${SCHEDULE_STEP_MINUTES}分刻みで選んでください（例 9:05）` };
  const iso = new Date(`${date}T${pad2(t.hour)}:${pad2(t.minute)}:00+09:00`).toISOString();
  if (new Date(iso).getTime() <= Date.now()) return { iso: null, error: "過去の日時には予約できません" };
  if (dueDate && date > dueDate) return { iso: null, error: `期限（${dueDate.replace(/-/g, "/")}）より後の日には予約できません` };
  return { iso, error: null };
}

/** 今の日本時間の日付（YYYY-MM-DD）。日付を選ぶ欄の下限に使う */
export const jstToday = () => jstParts(new Date().toISOString()).date;

// ── 表示の文字 ────────────────────────────────────────────────

export const requestUrl = (id: string) => `${appOrigin()}/requests?id=${id}`;

export const slashDate = (d: string | null) => (d ? d.replace(/-/g, "/") : "");

const REQUEST_CONTEXT = "request:";
/** お知らせの飛び先（mention_context = "request:{依頼のid}"）。依頼のお知らせでなければ null */
export function parseRequestMentionContext(ctx: string | null | undefined): string | null {
  return ctx?.startsWith(REQUEST_CONTEXT) ? ctx.slice(REQUEST_CONTEXT.length) || null : null;
}

/** 同じ名前の人がほかにもいるときだけ、見分けるためのメールアドレスを返す */
export function duplicateEmails(people: RequestPerson[], selfName: string): Map<string, string> {
  const count = new Map<string, number>([[selfName, 1]]);
  for (const p of people) count.set(p.name, (count.get(p.name) ?? 0) + 1);
  return new Map(people.filter(p => p.email && (count.get(p.name) ?? 0) > 1).map(p => [p.id, p.email!]));
}

const BLOCK_TAGS = new Set(["P", "DIV", "LI", "H1", "H2", "H3", "H4", "H5", "H6", "PRE", "BLOCKQUOTE", "TR", "UL", "OL", "TABLE"]);
/** 本文の HTML を、段落ごとに改行した文字にする（一覧の表示・コピー用） */
export function richTextToLines(html: string): string {
  if (!html) return "";
  const out: string[] = [""];
  const newline = () => { if (out[out.length - 1] !== "") out.push(""); };
  const walk = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) { out[out.length - 1] += node.textContent ?? ""; return; }
    if (!(node instanceof HTMLElement)) return;
    if (node.tagName === "BR") { out.push(""); return; }
    if (node.tagName === "IMG") { out[out.length - 1] += "［画像］"; return; }
    const block = BLOCK_TAGS.has(node.tagName);
    if (block) newline();
    if (node.tagName === "LI") out[out.length - 1] += "・";
    node.childNodes.forEach(walk);
    if (node.tagName === "TD" || node.tagName === "TH") out[out.length - 1] += " ";
    // 空の段落は、空の行として残す
    if (block && (out[out.length - 1] !== "" || (node.tagName === "P" && !node.textContent))) out.push("");
  };
  // 別の文書として読む（画像の読み込みなどを起こさない）。instanceof は今の窓の型で見るため、要素だけ取り込む
  const doc = new DOMParser().parseFromString(html, "text/html");
  Array.from(doc.body.childNodes).forEach(n => walk(n));
  return out.map(l => l.trimEnd()).join("\n").trim();
}

// ── 読み込み ──────────────────────────────────────────────────

/** 1回に読む件数（Supabase の上限） */
const PAGE_SIZE = 1000;

interface MemberRow { profile_id: string; name: string; kind: MemberKind; created_at: string }

export async function loadRequests(): Promise<WorkRequest[]> {
  if (!isSupabaseEnabled) return [];
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase!.from("work_requests")
      .select("*, work_request_members(profile_id, name, kind, created_at), work_request_logs(count)")
      .order("created_at", { ascending: false }).order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE_SIZE) break;
  }
  const { logs, reopens } = await loadMySchedules();
  return rows.map(r => toRequest(r, logs.get(r.id) ?? [], reopens.get(r.id) ?? null));
}

/**
 * KAIZEN202612-039 自分が予約しているログ・再依頼。ほかの人の予約は、DB の権限（RLS）で読めない。
 * 予約の列・テーブルが無い DB（SQL を流す前）では読まずに続ける。一度失敗したら、画面を読み直すまでは読まない
 */
let schedulesUnavailable = false;
async function loadMySchedules(): Promise<{ logs: Map<string, ScheduledItem[]>; reopens: Map<string, ReopenSchedule> }> {
  const logs = new Map<string, ScheduledItem[]>();
  const reopens = new Map<string, ReopenSchedule>();
  if (schedulesUnavailable) return { logs, reopens };
  const [l, r] = await Promise.all([
    supabase!.from("work_request_logs").select("id, request_id, scheduled_at, send_error")
      .not("scheduled_at", "is", null)
      .order("scheduled_at", { ascending: true }).order("id", { ascending: true }),
    supabase!.from("work_request_reopen_schedules").select("id, request_id, body, due_date, scheduled_at, send_error")
      .order("scheduled_at", { ascending: true }).order("id", { ascending: true }),
  ]);
  if (l.error || r.error) {
    schedulesUnavailable = true;
    return { logs, reopens };
  }
  for (const x of l.data ?? []) {
    const list = logs.get(x.request_id) ?? [];
    list.push({ id: x.id, scheduledAt: x.scheduled_at, sendError: x.send_error ?? null });
    logs.set(x.request_id, list);
  }
  for (const x of r.data ?? []) {
    reopens.set(x.request_id, { id: x.id, scheduledAt: x.scheduled_at, sendError: x.send_error ?? null, body: x.body ?? "", dueDate: x.due_date ?? null });
  }
  return { logs, reopens };
}

function toRequest(r: any, scheduledLogs: ScheduledItem[], reopenSchedule: ReopenSchedule | null): WorkRequest {
  const members = ([...(r.work_request_members ?? [])] as MemberRow[])
    .sort((a, b) => a.created_at.localeCompare(b.created_at) || a.profile_id.localeCompare(b.profile_id));
  const of = (kind: MemberKind) => members.filter(m => m.kind === kind).map(m => ({ id: m.profile_id, name: m.name }));
  return {
    id: r.id, projectId: r.project_id ?? null, title: r.title ?? "", body: r.body ?? "",
    priority: r.priority, dueDate: r.due_date ?? null, status: r.status, holdFromStatus: r.hold_from_status ?? null,
    requesterId: r.requester_id ?? null, requesterName: r.requester_name ?? "",
    createdAt: r.created_at, updatedAt: r.updated_at,
    assignees: of("assignee"), related: of("related"),
    logCount: r.work_request_logs?.[0]?.count ?? 0,
    scheduledAt: r.scheduled_at ?? null, sendError: r.send_error ?? null,
    scheduledLogs, reopenSchedule,
  };
}

/** 予約中のもの（依頼・ログ・再依頼）があるか。一覧の「予約中」のラベルに使う */
export const hasSchedule = (r: WorkRequest) => !!r.scheduledAt || r.scheduledLogs.length > 0 || !!r.reopenSchedule;
/** 予約中のもののうち、送れなかったものがあるか */
export const hasSendError = (r: WorkRequest) =>
  (!!r.scheduledAt && !!r.sendError) || r.scheduledLogs.some(l => !!l.sendError) || !!r.reopenSchedule?.sendError;

// ── API ───────────────────────────────────────────────────────

/** status は HTTP の番号。0 は、サーバーから返事が無かった（保存されたかどうか分からない） */
export class RequestApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

async function callApi<T>(resource: string, body?: unknown): Promise<T> {
  if (!isSupabaseEnabled) throw new RequestApiError(401, "ログインが必要です");
  const { data: { session } } = await supabase!.auth.getSession();
  if (!session?.access_token) throw new RequestApiError(401, "ログインが必要です");
  let res: Response;
  try {
    res = await fetch(`/api/requests/${resource}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new RequestApiError(0, "通信できませんでした。接続を確かめて、もう一度お試しください");
  }
  const json = await res.json().catch(() => null);
  if (!res.ok || !json) throw new RequestApiError(res.status, json?.error ?? "処理に失敗しました。もう一度お試しください");
  return json as T;
}

export interface NewRequest {
  /** 画面で決める ID。同じ送信が2回届いても2件にならない */
  id: string;
  title: string; projectId: string | null; assigneeIds: string[]; relatedIds: string[];
  priority: RequestPriority; dueDate: string | null; body: string;
  /** KAIZEN202612-039 送信の日時。渡すと予約になり、その日時まで依頼先・関連の人には見えない */
  scheduledAt?: string | null;
}
export type BulkAction = "hold" | "withdraw" | "delete";

/** 一括の操作で、1回に送れる件数（API の上限） */
const MAX_BULK = 500;

export const loadRequestOptions = () => callApi<RequestOptions>("options");
/** 新しい依頼の ID（API は UUID の形だけを受け付ける） */
export function newRequestId(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = Array.from(b, x => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export const createRequest = (input: NewRequest) => callApi<{ id: string; scheduledAt?: string }>("create", input);

/** 依頼名・依頼内容・期限・優先度の変更。変えた項目だけを送る（依頼者だけ） */
export interface RequestPatch { title?: string; body?: string; dueDate?: string | null; priority?: RequestPriority }
export const updateRequest = (id: string, patch: RequestPatch) => callApi<{ changed: boolean }>("update", { id, ...patch });

/** 依頼先・関連をまるごと置き換える（依頼者だけ） */
export const changeRequestMembers = (id: string, assigneeIds: string[], relatedIds: string[]) =>
  callApi<{ changed: boolean }>("members", { id, assigneeIds, relatedIds });

/** set は依頼先だけ（未対応・対応中・完了）。hold / unhold は依頼者と依頼先、withdraw / unwithdraw は依頼者だけ */
export type StatusAction = "set" | "hold" | "unhold" | "withdraw" | "unwithdraw";
export const changeRequestStatus = (id: string, action: StatusAction, status?: "todo" | "in-progress" | "done") =>
  callApi<{ status: RequestStatus; changed: boolean }>("status", { id, action, status });

/** 再依頼（KAIZEN202612-032）。依頼者だけ。完了の依頼を、FB の内容を添えて未対応に戻す。dueDate は空なら期限なし */
export const reopenRequest = (id: string, body: string, dueDate: string | null, scheduledAt?: string | null) =>
  callApi<{ status: RequestStatus; changed: boolean; scheduledAt?: string }>("status", { id, action: "reopen", body, dueDate, scheduledAt });

/** logId は画面で決める。同じ送信が2回届いても2件にならない。scheduledAt を渡すと予約になる（KAIZEN202612-039） */
export const addRequestLog = (id: string, logId: string, body: string, scheduledAt?: string | null) =>
  callApi<{ id: string; scheduledAt?: string }>("log", { id, logId, body, scheduledAt });

/** KAIZEN202612-039 予約の種類。request = 新しい依頼、log = ログ、reopen = 再依頼 */
export type ScheduleKind = "request" | "log" | "reopen";
export const SCHEDULE_KIND_LABEL: Record<ScheduleKind, string> = { request: "依頼", log: "ログ", reopen: "再依頼" };

/** 予約の送信日時を変える（予約した本人だけ） */
export const rescheduleSend = (kind: ScheduleKind, id: string, scheduledAt: string, logId?: string) =>
  callApi<{ scheduledAt: string }>("schedule", { kind, action: "reschedule", id, logId, scheduledAt });
/** 予約を今すぐ送る。送れないときは理由がエラーで返る */
export const sendScheduleNow = (kind: ScheduleKind, id: string, logId?: string) =>
  callApi<{ sent: boolean }>("schedule", { kind, action: "send-now", id, logId });
/** 予約を取り消す（依頼は削除、ログと再依頼は予約ごと削除） */
export const cancelSchedule = (kind: ScheduleKind, id: string, logId?: string) =>
  callApi<{ deleted: boolean }>("schedule", { kind, action: "cancel", id, logId });
/** 予約中の再依頼の FB・期限を直す */
export const updateReopenSchedule = (id: string, body: string, dueDate: string | null) =>
  callApi<{ changed: boolean }>("schedule", { kind: "reopen", action: "update", id, body, dueDate });

/** KAIZEN202612-038 自分が書いたログの本文を直す。新しく @ した人にだけ知らせる */
export const updateRequestLog = (id: string, logId: string, body: string) =>
  callApi<{ changed: boolean }>("log-update", { id, logId, body });
/** KAIZEN202612-038 自分が書いたログを消す（知らせは送らない） */
export const deleteRequestLog = (id: string, logId: string) => callApi<{ deleted: boolean }>("log-delete", { id, logId });

export const deleteRequest = (id: string) => callApi<{ deleted: boolean }>("delete", { id });

// ── ログ ──────────────────────────────────────────────────────

export interface RequestLog {
  id: string;
  /** event はステータス・編集の自動の記録、comment は人が書いたログ */
  kind: "event" | "comment";
  authorId: string | null;
  authorName: string;
  body: string;
  createdAt: string;
  /** 最後に本文を直した日時（KAIZEN202612-038）。列が無い DB では createdAt と同じ */
  updatedAt: string;
  /** KAIZEN202612-039 送信の日時（予約中のログだけ。見えるのは書いた本人だけ） */
  scheduledAt: string | null;
  /** 予約を送れなかった理由 */
  sendError: string | null;
}

/** 登録したあとに直したか（同じ登録の中でのずれは数えない。WBS のログの isEdited と同じ） */
export function isLogEdited(log: RequestLog): boolean {
  const c = new Date(log.createdAt).getTime();
  const u = new Date(log.updatedAt).getTime();
  return Number.isFinite(c) && Number.isFinite(u) && u - c > 1000;
}

const LOG_COLUMNS = "id, kind, author_id, author_name, body, created_at";
/**
 * updated_at の列が無い DB（KAIZEN202612-038 の SQL を流す前）では、列を読まずに続ける。
 * 一度失敗したら、画面を読み直すまでは列なしで読む
 */
let logsWithoutUpdatedAt = false;

async function readLogRows(requestId: string, columns: string): Promise<any[]> {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase!.from("work_request_logs")
      .select(columns).eq("request_id", requestId)
      .order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []));
    if ((data?.length ?? 0) < PAGE_SIZE) break;
  }
  return rows;
}

/** KAIZEN202612-039 予約の列（scheduled_at・send_error）が無い DB では、列を読まずに続ける */
let logsWithoutSchedule = false;

/** 読めない列があったら、その列を外して読み直す */
async function readLogRowsTolerant(requestId: string): Promise<any[]> {
  for (;;) {
    const columns = [LOG_COLUMNS, logsWithoutUpdatedAt ? "" : "updated_at", logsWithoutSchedule ? "" : "scheduled_at, send_error"]
      .filter(Boolean).join(", ");
    try {
      return await readLogRows(requestId, columns);
    } catch (e) {
      const message = e instanceof Error ? e.message : "";
      if (!logsWithoutSchedule && /scheduled_at|send_error/.test(message)) { logsWithoutSchedule = true; continue; }
      if (!logsWithoutUpdatedAt && message.includes("updated_at")) { logsWithoutUpdatedAt = true; continue; }
      throw e;
    }
  }
}

/** 古い順。予約中のログ（自分のものだけ見える）は、送ったログのあとに、送信の日時の順で並べる */
export async function loadRequestLogs(requestId: string): Promise<RequestLog[]> {
  if (!isSupabaseEnabled) return [];
  const rows = await readLogRowsTolerant(requestId);
  const logs: RequestLog[] = rows.map(r => ({
    id: r.id, kind: r.kind === "event" ? "event" : "comment", authorId: r.author_id ?? null,
    authorName: r.author_name ?? "", body: r.body ?? "", createdAt: r.created_at,
    updatedAt: r.updated_at ?? r.created_at,
    scheduledAt: r.scheduled_at ?? null, sendError: r.send_error ?? null,
  }));
  const sent = logs.filter(l => !l.scheduledAt);
  const scheduled = logs.filter(l => l.scheduledAt).sort((a, b) => a.scheduledAt!.localeCompare(b.scheduledAt!) || a.id.localeCompare(b.id));
  return [...sent, ...scheduled];
}

export async function bulkRequests(ids: string[], action: BulkAction): Promise<{ done: number; skipped: number }> {
  const total = { done: 0, skipped: 0 };
  for (let i = 0; i < ids.length; i += MAX_BULK) {
    const r = await callApi<{ done: number; skipped: number }>("bulk", { ids: ids.slice(i, i + MAX_BULK), action });
    total.done += r.done; total.skipped += r.skipped;
  }
  return total;
}
