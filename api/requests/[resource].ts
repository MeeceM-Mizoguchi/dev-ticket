// ENHA2-060-3 依頼リストの API。
//
//   GET  /api/requests/options                                   … 登録・編集で選べるプロジェクトと人
//   POST /api/requests/create  {id?, title, projectId, assigneeIds, relatedIds, priority, dueDate, body}
//                                                                  projectId は「その他」なら null（キーを省くと 400）
//   POST /api/requests/update  {id, title?, body?, priority?, dueDate?}   … 依頼者だけ
//   POST /api/requests/members {id, assigneeIds, relatedIds}              … 依頼者だけ。変えたあとの全員を送る
//   POST /api/requests/status  {id, action, status?}  … action = set / hold / unhold / withdraw / unwithdraw
//   POST /api/requests/status  {id, action: "reopen", body, dueDate}      … 依頼者だけ。完了の依頼を未対応に戻す（KAIZEN202612-032）
//   POST /api/requests/log     {id, logId?, body}                         … 依頼者・依頼先・関連の全員
//   POST /api/requests/log-update {id, logId, body}                       … 自分が書いたログだけ（KAIZEN202612-038）
//   POST /api/requests/log-delete {id, logId}                             … 自分が書いたログだけ（KAIZEN202612-038）
//   POST /api/requests/delete  {id}                                       … 依頼者だけ
//   POST /api/requests/bulk    {ids, action}          … action = hold / withdraw / delete
//   POST /api/requests/schedule {kind, action, id, logId?, scheduledAt?, body?, dueDate?}
//                                                     … 予約の操作。予約した本人だけ（KAIZEN202612-039）
//                                                       kind = request / log / reopen、action = reschedule / send-now / cancel / update（update は reopen だけ）
//   GET  /api/requests/cron-send                       … 定期実行（5分おき）。送信の日時を過ぎた予約を送る（CRON_SECRET）
//
// KAIZEN202612-039 create・log・status(reopen) は scheduledAt（送信の日時。5分刻み・未来）を受け付ける。
// 渡されたときは保存だけして、ベル・Slack・自動の記録は出さない。送るまでは予約した本人にしか見えない（RLS）。
//
// 一覧・詳細の読み取りは、画面が Supabase から直接読む（RLS で、依頼者・依頼先・関連の人だけが読める）。
// 書き込みはここからだけ。service_role で動くので RLS は効かない。「誰か」はログインのトークンで決め、
// 送られてきた値は信用しない。ロール（オーナー・管理者）による例外は付けない。
import type { SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";
import { serviceClient, authenticateCaller } from "../_lib/projectAuth.js";
import { appHosts, findForbiddenLink, mentionedPeople, type LinkProject } from "../_lib/requestLinks.js";
import { postRequestToSlack, sendBells, type BellItem } from "../_lib/requestNotify.js";

type Status = "todo" | "in-progress" | "done" | "on-hold" | "withdrawn";
type Priority = "high" | "medium" | "low";
type Kind = "assignee" | "related";

const STATUS_LABEL: Record<Status, string> = {
  "todo": "未対応", "in-progress": "対応中", "done": "完了", "on-hold": "保留", "withdrawn": "取り下げ",
};
const PRIORITY_LABEL: Record<Priority, string> = { high: "高", medium: "中", low: "低" };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 100_000;
const MAX_BULK = 500;
/** 一括の操作で、同時に更新する件数 */
const BULK_CONCURRENCY = 10;

class Failure extends Error {
  readonly status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}
const badRequest = (message: string) => new Failure(400, message);
const forbidden = (message: string) => new Failure(403, message);
/** 依頼が無いのか、見られないだけなのかは伝えない */
const notVisible = () => forbidden("この依頼は見られません");
const conflict = () => new Failure(409, "ほかの人が先に変更しました。最新の内容を確かめてから、もう一度操作してください");

function must<T>(r: { data: T; error: { message: string } | null }): T {
  if (r.error) throw new Error(r.error.message);
  return r.data;
}

interface Me { id: string; name: string; orgId: string }
interface Person { id: string; name: string; email: string }
interface ProjectRow { id: string; name: string; slug: string; members: string[]; archived: boolean }
interface RequestRow {
  id: string; project_id: string | null; title: string; body: string; priority: Priority; due_date: string | null;
  status: Status; hold_from_status: Status | null; withdrawn_from_status: Status | null;
  requester_id: string | null; requester_name: string;
  /** KAIZEN202612-039 送信の日時（予約中だけ）。列が無い DB では undefined */
  scheduled_at?: string | null;
}
interface MemberRow { request_id: string; profile_id: string; name: string; kind: Kind }
interface Ctx { sb: SupabaseClient; req: any; me: Me; body: any }

// ── 候補（選べるプロジェクトと人） ────────────────────────────

async function loadMe(sb: SupabaseClient, userId: string): Promise<Me> {
  const p = must(await sb.from("profiles").select("id, name, organization_id, status").eq("id", userId).maybeSingle());
  if (!p || !p.organization_id || p.status === "inactive") throw forbidden("依頼リストを使えるアカウントではありません");
  return { id: String(p.id), name: String(p.name ?? ""), orgId: String(p.organization_id) };
}

/** 自分の組織の在籍している人（自分を含む） */
async function loadOrgPeople(sb: SupabaseClient, orgId: string): Promise<Person[]> {
  const rows = must(await sb.from("profiles").select("id, name, email, status").eq("organization_id", orgId)
    .order("name", { ascending: true }).order("id", { ascending: true })) ?? [];
  return rows.filter(r => r.name && r.status !== "inactive")
    .map(r => ({ id: String(r.id), name: String(r.name), email: String(r.email ?? "") }));
}

// archived_at の列が無い環境でも動くよう、projects の列は名指しせずに読む（src/app/lib/projectArchive.ts と同じ）
const toProjectRow = (r: any): ProjectRow => ({
  id: String(r.id), name: String(r.name ?? ""), slug: String(r.slug || r.id),
  members: Array.isArray(r.members) ? r.members.map(String) : [], archived: !!r.archived_at,
});

async function loadOrgProjects(sb: SupabaseClient, orgId: string): Promise<ProjectRow[]> {
  return (must(await sb.from("projects").select("*").eq("organization_id", orgId)
    .order("name", { ascending: true }).order("id", { ascending: true })) ?? []).map(toProjectRow);
}

/** 依頼の対象プロジェクト。登録のあとでアーカイブされた・参加を外れた場合も、登録済みの依頼では使う */
async function projectOfRequest(sb: SupabaseClient, projectId: string | null): Promise<ProjectRow | null> {
  if (!projectId) return null;
  const r = must(await sb.from("projects").select("*").eq("id", projectId).maybeSingle());
  return r ? toProjectRow(r) : null;
}

/** 依頼の対象に選べるプロジェクト。参加していて、アーカイブされていないもの。オーナーも同じ */
const selectable = (projects: ProjectRow[], me: Me) => projects.filter(p => !p.archived && p.members.includes(me.name));

/** 依頼先・関連に選べる人。プロジェクトがあればそのメンバーのうち自分の組織の人、無ければ自分の組織の人。自分は除く */
const candidates = (people: Person[], project: ProjectRow | null, me: Me) =>
  people.filter(p => p.id !== me.id && (!project || project.members.includes(p.name)));

/**
 * プロジェクトごとの、URL の先頭に来てよい文字（ID・識別子・前の識別子）。
 * プロジェクトの数に関係なく、問い合わせは2回まで（KAIZEN202612-018。以前はプロジェクトごとに問い合わせていた）
 */
async function linkKeysOf(sb: SupabaseClient, me: Me, projects: ProjectRow[]): Promise<Map<string, string[]>> {
  const result = new Map(projects.map(p => [p.id, [p.id, p.slug]]));
  if (projects.length === 0) return result;
  // 前の識別子のままの URL も開ける。ほかのプロジェクトがその識別子を使い始めていたら、そちらを指すので外す
  const aliases = (must(await sb.from("project_slug_aliases").select("project_id, old_slug")
    .in("project_id", projects.map(p => p.id))) ?? [])
    .map(a => ({ projectId: String(a.project_id), slug: String(a.old_slug ?? "") }))
    .filter(a => a.slug);
  if (aliases.length === 0) return result;
  const reused = must(await sb.from("projects").select("id, slug").eq("organization_id", me.orgId)
    .in("slug", Array.from(new Set(aliases.map(a => a.slug))))) ?? [];
  for (const a of aliases) {
    if (reused.some(r => r.slug === a.slug && String(r.id) !== a.projectId)) continue;
    result.get(a.projectId)?.push(a.slug);
  }
  return result;
}

async function linkProjectOf(sb: SupabaseClient, me: Me, project: ProjectRow | null): Promise<LinkProject | null> {
  if (!project) return null;
  return { id: project.id, keys: (await linkKeysOf(sb, me, [project])).get(project.id) ?? [project.id, project.slug] };
}

async function getOptions({ sb, me }: Ctx) {
  // 互いに関係のない読み込みは、順に待たずに同時に行う（KAIZEN202612-018）
  const [people, projects, asRequester, asMember] = await Promise.all([
    loadOrgPeople(sb, me.orgId),
    loadOrgProjects(sb, me.orgId),
    // 登録済みの依頼の対象プロジェクト。参加を外れると画面からは名前も読めなくなるので、ここで返す
    sb.from("work_requests").select("project_id").eq("requester_id", me.id).not("project_id", "is", null),
    sb.from("work_request_members").select("work_requests!inner(project_id)").eq("profile_id", me.id),
  ]);
  const mine = selectable(projects, me);
  const requested = new Set((must(asRequester) ?? []).map(r => String(r.project_id)));
  const used = new Set(requested);
  for (const m of (must(asMember) ?? []) as any[]) {
    if (m.work_requests?.project_id) used.add(String(m.work_requests.project_id));
  }

  // 組織のプロジェクトは読み終えているので、そこに無いもの（ほかの組織へ移ったものなど）だけを読み足す
  const rest = Array.from(used).filter(id => !mine.some(p => p.id === id));
  const known = new Map(projects.map(p => [p.id, p]));
  const missing = rest.filter(id => !known.has(id));
  const extra = missing.length === 0 ? [] : (must(await sb.from("projects").select("*").in("id", missing)) ?? []).map(toProjectRow);
  for (const p of extra) known.set(p.id, p);
  const others = rest.map(id => known.get(id)).filter((p): p is ProjectRow => !!p);

  // 画面でも同じ決まりでリンクを止められるよう、URL の先頭に来てよい文字（前の識別子を含む）も返す
  const linkKeys = await linkKeysOf(sb, me, [...mine, ...others]);
  const toOption = (p: ProjectRow, withPeople: boolean) => ({
    id: p.id, name: p.name, slug: p.slug, linkKeys: linkKeys.get(p.id) ?? [],
    personIds: withPeople ? candidates(people, p, me).map(x => x.id) : [],
  });
  return {
    people: candidates(people, null, me),
    projects: mine.map(p => toOption(p, true)),
    // 新しい依頼には選べないもの（アーカイブ済み・参加を外れた）。人の一覧は、自分が依頼者のときだけ要る
    otherProjects: others.map(p => toOption(p, requested.has(p.id))),
  };
}

// ── 送られてきた値の確認 ──────────────────────────────────────

function readTitle(v: unknown): string {
  const title = typeof v === "string" ? v.replace(/\s+/g, " ").trim() : "";
  if (!title) throw badRequest("依頼名を入力してください");
  if (title.length > MAX_TITLE_LENGTH) throw badRequest(`依頼名は${MAX_TITLE_LENGTH}文字までです`);
  return title;
}

function readPriority(v: unknown): Priority {
  if (v === "high" || v === "medium" || v === "low") return v;
  throw badRequest("優先度は high / medium / low のどれかです");
}

function readDueDate(v: unknown): string | null {
  if (v === null || v === undefined || v === "") return null;
  if (typeof v === "string" && /^\d{4}-\d{2}-\d{2}$/.test(v)) {
    const d = new Date(`${v}T00:00:00Z`);
    if (!Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === v) return v;
  }
  throw badRequest("期限は YYYY-MM-DD の形で指定してください");
}

/** 見た目が空の本文か（src/app/lib/helpers.ts の isBlankRichText と同じ見方） */
function isBlankHtml(html: string): boolean {
  if (/<(img|hr|iframe|video|audio|table)\b/i.test(html)) return false;
  if (/data-internal-link|data-type=["'](mention|mermaid)["']/i.test(html)) return false;
  return html.replace(/<[^>]*>/g, "").replace(/&nbsp;|​/gi, " ").trim().length === 0;
}

function readHtml(v: unknown, label: string): string {
  if (v === undefined || v === null) return "";
  if (typeof v !== "string") throw badRequest(`${label}の形が正しくありません`);
  if (v.length > MAX_BODY_LENGTH) throw badRequest(`${label}が長すぎます（${MAX_BODY_LENGTH.toLocaleString()}文字まで）`);
  return isBlankHtml(v) ? "" : v;
}

function readIds(v: unknown, label: string): string[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.some(x => typeof x !== "string")) throw badRequest(`${label}の形が正しくありません`);
  return Array.from(new Set(v as string[]));
}

// ── 予約送信（KAIZEN202612-039） ────────────────────────────

/** 送信の時刻の刻み（分） */
const SCHEDULE_STEP_MINUTES = 5;
/** 時刻は日本時間で扱う */
const JST_OFFSET_MS = 9 * 60 * 60 * 1000;

/** 日本時間の日付（YYYY-MM-DD） */
const jstDate = (ms: number) => new Date(ms + JST_OFFSET_MS).toISOString().slice(0, 10);

/** ログ・ベルに出す日時（日本時間。例 12/20 9:00） */
function jstLabel(iso: string): string {
  const d = new Date(new Date(iso).getTime() + JST_OFFSET_MS);
  return `${d.getUTCMonth() + 1}/${d.getUTCDate()} ${d.getUTCHours()}:${String(d.getUTCMinutes()).padStart(2, "0")}`;
}

/** 送信の日が期限より後なら止める（期限は日付だけ。日本時間の日付で比べる） */
function checkDueAgainst(sendMs: number, dueDate: string | null): void {
  if (dueDate && jstDate(sendMs) > dueDate) {
    throw badRequest(`期限（${dueDate.replace(/-/g, "/")}）より後の日には予約できません`);
  }
}

/** 送信の日時。無ければ null（すぐに送る）。5分刻み・未来・期限の日より後でないこと */
function readScheduledAt(v: unknown, dueDate: string | null): string | null {
  if (v === undefined || v === null || v === "") return null;
  const t = typeof v === "string" ? Date.parse(v) : NaN;
  if (!Number.isFinite(t)) throw badRequest("送信の日時の形が正しくありません");
  const d = new Date(t);
  // 日本時間は UTC から9時間ずれているだけなので、分の刻みは UTC で見ても同じ
  if (d.getUTCSeconds() !== 0 || d.getUTCMilliseconds() !== 0 || d.getUTCMinutes() % SCHEDULE_STEP_MINUTES !== 0) {
    throw badRequest(`送信の時刻は${SCHEDULE_STEP_MINUTES}分刻みで指定してください`);
  }
  if (t <= Date.now()) throw badRequest("過去の日時には予約できません");
  checkDueAgainst(t, dueDate);
  return d.toISOString();
}

/** 予約の列・テーブルがまだ無い DB（SQL を流す前）のエラーか */
function isScheduleSchemaMissing(error: { message?: string; code?: string } | null | undefined): boolean {
  if (!error) return false;
  return ["42P01", "42703", "PGRST204", "PGRST205"].includes(String(error.code ?? ""))
    || /scheduled_at|send_error|work_request_reopen_schedules/.test(String(error.message ?? ""));
}
const scheduleUnavailable = () => badRequest("予約送信の準備（DB の更新）がまだのため、予約できません。すぐに送ってください");

/** 画面が決めた ID。同じ送信が2回届いたときに、2件にならないようにする */
function readNewId(v: unknown): string | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "string" || !UUID_RE.test(v)) throw badRequest("ID の形が正しくありません");
  return v.toLowerCase();
}

// ── 依頼の読み込み ────────────────────────────────────────────

interface Loaded { row: RequestRow; members: MemberRow[]; isRequester: boolean; isAssignee: boolean }

async function loadMembers(sb: SupabaseClient, ids: string[]): Promise<MemberRow[]> {
  return (must(await sb.from("work_request_members").select("request_id, profile_id, name, kind").in("request_id", ids)
    .order("created_at", { ascending: true }).order("profile_id", { ascending: true })) ?? []) as MemberRow[];
}

/** 自分の立場を求める。依頼者・依頼先・関連のどれでもなければ null */
function relate(row: RequestRow, all: MemberRow[], me: Me): Loaded | null {
  const members = all.filter(m => m.request_id === row.id);
  const isRequester = row.requester_id === me.id;
  const mine = members.find(m => m.profile_id === me.id);
  return isRequester || mine ? { row, members, isRequester, isAssignee: mine?.kind === "assignee" } : null;
}

async function loadRequest({ sb, me, body }: Ctx): Promise<Loaded> {
  const id = body.id;
  if (typeof id !== "string" || !UUID_RE.test(id)) throw notVisible();
  // 依頼と人は、順に待たずに同時に読む（KAIZEN202612-018）
  const [found, members] = await Promise.all([
    sb.from("work_requests").select("*").eq("id", id).maybeSingle(),
    loadMembers(sb, [id]),
  ]);
  const row = must(found) as RequestRow | null;
  if (!row) throw notVisible();
  const loaded = relate(row, members, me);
  if (!loaded) throw notVisible();
  // KAIZEN202612-039 予約中の依頼は、送るまで依頼者のほかには無いものとして扱う
  if (row.scheduled_at && !loaded.isRequester) throw notVisible();
  return loaded;
}

const idsOf = (members: MemberRow[], kind: Kind) => members.filter(m => m.kind === kind).map(m => m.profile_id);

/** 読んだときのステータスのままなら更新する。ほかの人が先に変えていたら false */
async function updateIfUnchanged(sb: SupabaseClient, row: RequestRow, patch: Record<string, unknown>): Promise<boolean> {
  const updated = must(await sb.from("work_requests").update({ ...patch, updated_at: new Date().toISOString() })
    .eq("id", row.id).eq("status", row.status).select("id"));
  return (updated ?? []).length > 0;
}

async function touch(sb: SupabaseClient, id: string): Promise<void> {
  must(await sb.from("work_requests").update({ updated_at: new Date().toISOString() }).eq("id", id));
}

async function addEvents(sb: SupabaseClient, me: Me, rows: { requestId: string; body: string }[]): Promise<void> {
  if (rows.length === 0) return;
  // 1回の操作で複数行になるときも書いた順に並ぶよう、時刻を少しずつずらす
  const now = Date.now();
  must(await sb.from("work_request_logs").insert(rows.map((r, i) => ({
    request_id: r.requestId, kind: "event", author_id: me.id, author_name: me.name, body: r.body,
    created_at: new Date(now + i).toISOString(),
  }))));
}

function requestUrl(req: any, id: string): string {
  const base = process.env.PUBLIC_URL || process.env.VITE_PUBLIC_APP_ORIGIN || `https://${req.headers?.host}`;
  return `${base.replace(/\/+$/, "")}/requests?id=${id}`;
}

/**
 * 定期実行から送るときの req の代わり。定期実行は利用者の画面から呼ばれないので、ホスト名は本番のものにする
 * （requestUrl・appHosts は PUBLIC_URL / VITE_PUBLIC_APP_ORIGIN があればそちらを先に使う）
 */
const CRON_REQ = { headers: { host: "dv-ticket.com" } };

// ── 人の追加 ──────────────────────────────────────────────────

function memberRows(requestId: string, people: Person[], kindOf: (id: string) => Kind) {
  // 一覧に出す「1人目」が選んだ順になるよう、時刻を少しずつずらす
  const now = Date.now();
  return people.map((p, i) => ({
    request_id: requestId, profile_id: p.id, name: p.name, kind: kindOf(p.id), created_at: new Date(now + i).toISOString(),
  }));
}

const joinedBell = (me: Me, requestId: string, title: string, projectSlug: string) => (id: string, kind: Kind): BellItem => ({
  recipientId: id, type: "assign", body: title, requestId, projectSlug,
  title: kind === "assignee" ? `${me.name}さんから依頼が届きました` : `${me.name}さんの依頼の関連に入りました`,
});

/** 依頼内容で新しく @ された人。候補にいない人（他組織・不参加の人）が入っていたら保存しない */
function newlyMentioned(html: string, pool: Person[], known: Set<string | null>): Person[] {
  return mentionedPeople(html).filter(id => !known.has(id)).map(id => {
    const person = pool.find(p => p.id === id);
    if (!person) throw badRequest("依頼内容で @ した人の中に、選べない人がいます");
    return person;
  });
}

// ── 操作 ──────────────────────────────────────────────────────

async function createRequest({ sb, req, me, body }: Ctx) {
  const title = readTitle(body.title);
  if (body.projectId === undefined || body.projectId === "") throw badRequest("対象プロジェクトを選んでください");
  const assigneeIds = readIds(body.assigneeIds, "依頼先");
  if (assigneeIds.length === 0) throw badRequest("依頼先を1人以上選んでください");
  const explicitRelated = readIds(body.relatedIds, "関連").filter(id => !assigneeIds.includes(id));
  const priority = body.priority === undefined ? "medium" : readPriority(body.priority);
  const dueDate = readDueDate(body.dueDate);
  const html = readHtml(body.body, "依頼内容");
  const newId = readNewId(body.id);
  const scheduledAt = readScheduledAt(body.scheduledAt, dueDate);

  const [people, projects] = await Promise.all([loadOrgPeople(sb, me.orgId), loadOrgProjects(sb, me.orgId)]);
  const project = body.projectId === null ? null : selectable(projects, me).find(p => p.id === body.projectId) ?? null;
  if (body.projectId !== null && !project) throw badRequest("選べないプロジェクトです");

  const pool = candidates(people, project, me);
  const explicit = [...assigneeIds, ...explicitRelated].map(id => {
    const person = pool.find(p => p.id === id);
    if (!person) throw badRequest("依頼先・関連に選べない人がいます");
    return person;
  });
  // 依頼内容で @ した人が、依頼先にも関連にもいなければ関連に入れる
  const chosen = [...explicit, ...newlyMentioned(html, pool, new Set([me.id, ...explicit.map(p => p.id)]))];
  const kindOf = (id: string): Kind => assigneeIds.includes(id) ? "assignee" : "related";
  const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req));
  if (bad) throw badRequest(bad);

  const inserted = await sb.from("work_requests").insert({
    ...(newId ? { id: newId } : {}),
    organization_id: me.orgId, project_id: project?.id ?? null, title, body: html, priority, due_date: dueDate,
    requester_id: me.id, requester_name: me.name,
    // 予約しないときは列そのものを送らない（列が無い DB でも、今までどおり登録できるように）
    ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
  }).select("id").single();
  if (inserted.error?.code === "23505" && newId) {
    // 同じ送信が2回届いた。1件目が自分の依頼なら、そのまま成功として返す（通知も送り直さない）
    const same = must(await sb.from("work_requests").select("requester_id").eq("id", newId).maybeSingle());
    if (same?.requester_id === me.id) return { id: newId };
    throw badRequest("ID の形が正しくありません");
  }
  if (scheduledAt && isScheduleSchemaMissing(inserted.error)) throw scheduleUnavailable();
  const id = String(must(inserted)!.id);

  const added = await sb.from("work_request_members").insert(memberRows(id, chosen, kindOf));
  if (added.error) {
    // 依頼先の無い依頼を残さない
    await sb.from("work_requests").delete().eq("id", id);
    throw new Error(added.error.message);
  }

  // KAIZEN202612-039 予約したときは、送るまで誰にも知らせない
  if (scheduledAt) return { id, scheduledAt };
  await notifyNewRequest(sb, req, me, { id, title, project_id: project?.id ?? null }, project?.slug ?? "",
    chosen.map(p => ({ profile_id: p.id, kind: kindOf(p.id) })));
  return { id };
}

/** 新しい依頼が届いたことを、依頼先・関連の人へ知らせる（登録したときと、予約した依頼を送ったとき） */
async function notifyNewRequest(
  sb: SupabaseClient, req: any, me: Me, row: { id: string; title: string; project_id: string | null }, projectSlug: string,
  members: { profile_id: string; kind: Kind }[],
): Promise<void> {
  const bell = joinedBell(me, row.id, row.title, projectSlug);
  await Promise.all([
    sendBells(sb, me.id, members.map(m => bell(m.profile_id, m.kind))),
    postRequestToSlack(sb, {
      projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
      assigneeIds: members.filter(m => m.kind === "assignee").map(m => m.profile_id),
      relatedIds: members.filter(m => m.kind === "related").map(m => m.profile_id),
    }),
  ]);
}

async function updateRequest(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  const { row, members, isRequester } = await loadRequest(ctx);
  if (!isRequester) throw forbidden("依頼を編集できるのは依頼者だけです");
  if (row.status === "done" || row.status === "withdrawn") throw forbidden("完了・取り下げの依頼は編集できません");
  if ("projectId" in body) throw badRequest("対象プロジェクトは、登録したあとに変えられません");

  const patch: Record<string, unknown> = {};
  const events: string[] = [];
  if (body.title !== undefined) {
    const title = readTitle(body.title);
    if (title !== row.title) { patch.title = title; events.push(`依頼名：${row.title} → ${title}`); }
  }
  if (body.dueDate !== undefined) {
    const due = readDueDate(body.dueDate);
    // KAIZEN202612-039 予約中は、送信の日より前の期限にはできない
    if (row.scheduled_at && due !== row.due_date) checkDueAgainst(new Date(row.scheduled_at).getTime(), due);
    const text = (d: string | null) => d ? d.replace(/-/g, "/") : "なし";
    if (due !== row.due_date) { patch.due_date = due; events.push(`期限：${text(row.due_date)} → ${text(due)}`); }
  }
  if (body.priority !== undefined) {
    const priority = readPriority(body.priority);
    if (priority !== row.priority) {
      patch.priority = priority;
      events.push(`優先度：${PRIORITY_LABEL[row.priority]} → ${PRIORITY_LABEL[priority]}`);
    }
  }
  const project = await projectOfRequest(sb, row.project_id);
  let newPeople: Person[] = [];
  const html = body.body === undefined ? row.body : readHtml(body.body, "依頼内容");
  if (html !== row.body) {
    // 前の本文からいた @ は数えない。関連から外した人が、編集のたびに戻ってしまうため
    const known = new Set([me.id, ...members.map(m => m.profile_id), ...mentionedPeople(row.body)]);
    newPeople = newlyMentioned(html, candidates(await loadOrgPeople(sb, me.orgId), project, me), known);
    const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req), row.body);
    if (bad) throw badRequest(bad);
    patch.body = html;
    events.push("依頼内容を変更しました");
  }
  if (events.length === 0) return { changed: false };

  if (!(await updateIfUnchanged(sb, row, patch))) throw conflict();
  // KAIZEN202612-039 予約中の依頼は、まだ誰にも届いていない。自動の記録もベル・Slack も出さない（送るときに1回だけ知らせる）
  const scheduled = !!row.scheduled_at;
  await Promise.all([
    newPeople.length > 0
      ? sb.from("work_request_members").upsert(memberRows(row.id, newPeople, () => "related"),
        { onConflict: "request_id,profile_id", ignoreDuplicates: true }).then(must)
      : null,
    scheduled ? null : addEvents(sb, me, events.map(e => ({ requestId: row.id, body: e }))),
  ]);
  if (scheduled) return { changed: true };

  const title = String(patch.title ?? row.title);
  const projectSlug = project?.slug ?? "";
  const bell = joinedBell(me, row.id, title, projectSlug);
  await Promise.all([
    sendBells(sb, me.id, [
      ...newPeople.map(p => bell(p.id, "related")),
      ...members.map((m): BellItem => ({
        recipientId: m.profile_id, type: "status", title: `${me.name}さんが依頼を編集しました`, body: title,
        requestId: row.id, projectSlug,
      })),
    ]),
    postRequestToSlack(sb, {
      projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
      assigneeIds: [], relatedIds: newPeople.map(p => p.id),
    }),
  ]);
  return { changed: true };
}

async function changeMembers(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  const { row, members, isRequester } = await loadRequest(ctx);
  if (!isRequester) throw forbidden("依頼先・関連を変えられるのは依頼者だけです");
  const assigneeIds = readIds(body.assigneeIds, "依頼先");
  if (assigneeIds.length === 0) throw badRequest("依頼先は1人以上必要です");
  const wanted = [...assigneeIds, ...readIds(body.relatedIds, "関連").filter(id => !assigneeIds.includes(id))];
  const kindOf = (id: string): Kind => assigneeIds.includes(id) ? "assignee" : "related";

  const [project, orgPeople] = await Promise.all([projectOfRequest(sb, row.project_id), loadOrgPeople(sb, me.orgId)]);
  const pool = candidates(orgPeople, project, me);
  const current = new Map(members.map(m => [m.profile_id, m]));
  const people = wanted.map((id): Person => {
    // すでに入っている人は、登録のあとでプロジェクトを外れていても残せる
    const person = pool.find(p => p.id === id) ?? (current.has(id) ? { id, name: current.get(id)!.name, email: "" } : null);
    if (!person) throw badRequest("依頼先・関連に選べない人がいます");
    return person;
  });

  const changed = people.filter(p => current.get(p.id)?.kind !== kindOf(p.id));
  const removed = members.map(m => m.profile_id).filter(id => !wanted.includes(id));
  if (changed.length === 0 && removed.length === 0) return { changed: false };

  // 足すほうを先にする。途中で失敗しても、依頼先が0人にはならない
  if (changed.length > 0) {
    must(await sb.from("work_request_members").upsert(memberRows(row.id, changed, kindOf), { onConflict: "request_id,profile_id" }));
  }
  if (removed.length > 0) {
    must(await sb.from("work_request_members").delete().eq("request_id", row.id).in("profile_id", removed));
  }
  await touch(sb, row.id);
  // KAIZEN202612-039 予約中の依頼は、送るときに、そのときの依頼先・関連へ1回だけ知らせる
  if (row.scheduled_at) return { changed: true };

  const bell = joinedBell(me, row.id, row.title, project?.slug ?? "");
  const changedIds = changed.map(p => p.id);
  await Promise.all([
    sendBells(sb, me.id, changedIds.map(id => bell(id, kindOf(id)))),
    postRequestToSlack(sb, {
      projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
      assigneeIds: changedIds.filter(id => kindOf(id) === "assignee"),
      // 依頼先から関連へ移しただけの人は、Slack には出さない
      relatedIds: changedIds.filter(id => kindOf(id) === "related" && !current.has(id)),
    }),
  ]);
  return { changed: true };
}

type StatusAction = "set" | "hold" | "unhold" | "withdraw" | "unwithdraw";

/** 操作したあとの値。できない操作なら Failure を投げる */
function planStatus(loaded: Loaded, action: StatusAction, to?: Status): Record<string, unknown> & { status: Status } {
  const { row, isRequester, isAssignee } = loaded;
  switch (action) {
    case "set":
      if (!isAssignee) throw forbidden("未対応・対応中・完了に変えられるのは依頼先だけです");
      if (row.status === "withdrawn") throw forbidden("取り下げられた依頼のステータスは変えられません");
      return { status: to!, hold_from_status: null };
    case "hold":
      if (!isRequester && !isAssignee) throw forbidden("保留にできるのは依頼者と依頼先だけです");
      if (row.status !== "todo" && row.status !== "in-progress") throw forbidden(`「${STATUS_LABEL[row.status]}」の依頼は保留にできません`);
      return { status: "on-hold", hold_from_status: row.status };
    case "unhold":
      if (!isRequester && !isAssignee) throw forbidden("保留を解除できるのは依頼者と依頼先だけです");
      if (row.status !== "on-hold") throw forbidden("保留中の依頼ではありません");
      return { status: row.hold_from_status ?? "todo", hold_from_status: null };
    case "withdraw":
      if (!isRequester) throw forbidden("取り下げられるのは依頼者だけです");
      if (row.status === "done" || row.status === "withdrawn") throw forbidden(`「${STATUS_LABEL[row.status]}」の依頼は取り下げられません`);
      // 保留中に取り下げたときは hold_from_status を残す。取り消して保留に戻したあとも、保留を解除できるようにするため
      return { status: "withdrawn", withdrawn_from_status: row.status };
    case "unwithdraw":
      if (!isRequester) throw forbidden("取り下げを取り消せるのは依頼者だけです");
      if (row.status !== "withdrawn") throw forbidden("取り下げ中の依頼ではありません");
      return { status: row.withdrawn_from_status ?? "todo", withdrawn_from_status: null };
  }
}

/** ステータスを変えたことを知らせる相手 */
function statusRecipients({ row, members, isRequester }: Loaded, action: StatusAction): string[] {
  if (action === "withdraw" || action === "unwithdraw") return members.map(m => m.profile_id);
  if (isRequester) return idsOf(members, "assignee");
  return row.requester_id ? [row.requester_id] : [];
}

/** KAIZEN202612-034 依頼先が完了にしたときの、依頼者への知らせ（ベルと Slack の1行目） */
const doneTitle = (me: Me) => `${me.name}さんが依頼を完了にしました。内容を確認してください`;

function statusTitle(me: Me, action: StatusAction, to: Status, count = 1): string {
  const target = count > 1 ? `依頼${count}件` : "依頼";
  switch (action) {
    case "set": return to === "done" ? doneTitle(me) : `${me.name}さんが${target}を「${STATUS_LABEL[to]}」にしました`;
    case "hold": return `${me.name}さんが${target}を保留にしました`;
    case "unhold": return `${me.name}さんが${target}の保留を解除しました`;
    case "withdraw": return `${me.name}さんが${target}を取り下げました`;
    case "unwithdraw": return `${me.name}さんが${target}の取り下げを取り消しました`;
  }
}

const eventText = (from: Status, to: Status) => `${STATUS_LABEL[from]} → ${STATUS_LABEL[to]}`;

/**
 * KAIZEN202612-032 再依頼。依頼者が、完了の依頼に FB を書いて未対応に戻す。
 * 依頼は同じ行のまま（ID・URL は変わらない）。知らせるのは依頼先だけ（ベルと Slack）
 */
async function reopenRequest(ctx: Ctx, loaded: Loaded) {
  const { sb, req, me, body } = ctx;
  const { row, members, isRequester } = loaded;
  if (!isRequester) throw forbidden("再依頼できるのは依頼者だけです");
  if (row.status !== "done") throw forbidden(`「${STATUS_LABEL[row.status]}」の依頼は再依頼できません`);
  const html = readHtml(body.body, "FB の内容");
  if (!html) throw badRequest("FB の内容を入力してください");
  const dueDate = body.dueDate === undefined ? row.due_date : readDueDate(body.dueDate);
  const scheduledAt = readScheduledAt(body.scheduledAt, dueDate);
  const project = await projectOfRequest(sb, row.project_id);
  await checkReopenContent(sb, req, me, row, members, project, html);

  // KAIZEN202612-039 再依頼の予約は1つの依頼に1件まで。予約が残っている間は、すぐの再依頼もしない
  const pending = await reopenScheduleOf(sb, row.id, !!scheduledAt);
  if (pending) throw forbidden("再依頼を予約中です。予約を今すぐ送るか、取り消してから再依頼してください");
  if (scheduledAt) {
    // 送るまでは依頼は「完了」のまま。誰にも知らせない
    const inserted = await sb.from("work_request_reopen_schedules").insert({
      request_id: row.id, author_id: me.id, author_name: me.name, body: html, due_date: dueDate, scheduled_at: scheduledAt,
    });
    if (isScheduleSchemaMissing(inserted.error)) throw scheduleUnavailable();
    if (inserted.error?.code === "23505") throw forbidden("再依頼を予約中です。予約を今すぐ送るか、取り消してから再依頼してください");
    must(inserted);
    return { status: row.status, changed: false, scheduledAt };
  }

  if (!(await applyReopen(sb, req, me, { row, members }, project, html, dueDate))) throw conflict();
  return { status: "todo" as Status, changed: true };
}

/** FB の内容は、手で書いたログと同じ決まりで確かめる（@ できる相手・書けないリンク） */
async function checkReopenContent(
  sb: SupabaseClient, req: any, me: Me, row: RequestRow, members: MemberRow[], project: ProjectRow | null, html: string, savedHtml = "",
): Promise<void> {
  const participants = new Set([row.requester_id, ...members.map(m => m.profile_id)]);
  if (mentionedPeople(html).some(id => !participants.has(id))) throw badRequest("FB の内容で @ できるのは、依頼者・依頼先・関連の人だけです");
  const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req), savedHtml);
  if (bad) throw badRequest(bad);
}

/**
 * 完了の依頼を未対応に戻し、FB をログに入れて、依頼先へ知らせる（すぐの再依頼と、予約した再依頼を送るとき）。
 * ほかの人が先にステータスを変えていたら、何もせず false
 */
async function applyReopen(
  sb: SupabaseClient, req: any, me: Me, { row, members }: Pick<Loaded, "row" | "members">, project: ProjectRow | null,
  html: string, dueDate: string | null, scheduledFrom?: string,
): Promise<boolean> {
  // ステータスと期限は1回の更新で変える。完了のままのときだけ通す
  if (!(await updateIfUnchanged(sb, row, { status: "todo", due_date: dueDate, hold_from_status: null }))) return false;
  // ログは更新が通ったあとに足す。記録が先、FB の内容がその下に並ぶよう、時刻をずらす
  const now = Date.now();
  const log = (i: number, kind: "event" | "comment", text: string) => ({
    request_id: row.id, kind, author_id: me.id, author_name: me.name, body: text, created_at: new Date(now + i).toISOString(),
  });
  must(await sb.from("work_request_logs").insert([
    ...(scheduledFrom ? [log(0, "event", scheduledText(scheduledFrom))] : []),
    log(1, "event", `${eventText(row.status, "todo")}（再依頼）`),
    log(2, "comment", html),
  ]));

  const assigneeIds = idsOf(members, "assignee");
  await Promise.all([
    sendBells(sb, me.id, assigneeIds.map((id): BellItem => ({
      recipientId: id, type: "status", title: `${me.name}さんが再依頼しました`, body: row.title,
      requestId: row.id, projectSlug: project?.slug ?? "",
    }))),
    postRequestToSlack(sb, {
      projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
      assigneeIds, relatedIds: [], headline: `${me.name}さんから再依頼が届きました`,
    }),
  ]);
  return true;
}

/** KAIZEN202612-039 予約中の依頼は、送るまでステータスを変えさせない */
const scheduledStatusLocked = () => forbidden("予約中の依頼は、送るまでステータスを変えられません");

async function changeStatus(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  if (body.action === "reopen") {
    const loaded = await loadRequest(ctx);
    if (loaded.row.scheduled_at) throw scheduledStatusLocked();
    return reopenRequest(ctx, loaded);
  }
  const action = body.action as StatusAction;
  if (!["set", "hold", "unhold", "withdraw", "unwithdraw"].includes(action)) throw badRequest("action が正しくありません");
  if (action === "set" && !["todo", "in-progress", "done"].includes(body.status)) {
    throw badRequest("status は todo / in-progress / done のどれかです");
  }
  const loaded = await loadRequest(ctx);
  const { row } = loaded;
  if (row.scheduled_at) throw scheduledStatusLocked();
  const patch = planStatus(loaded, action, body.status);
  if (patch.status === row.status) return { status: row.status, changed: false };
  if (!(await updateIfUnchanged(sb, row, patch))) throw conflict();
  const [, project] = await Promise.all([
    addEvents(sb, me, [{ requestId: row.id, body: eventText(row.status, patch.status) }]),
    projectOfRequest(sb, row.project_id),
  ]);
  await Promise.all([
    sendBells(sb, me.id, statusRecipients(loaded, action).map((id): BellItem => ({
      recipientId: id, type: "status", title: statusTitle(me, action, patch.status), body: row.title,
      requestId: row.id, projectSlug: project?.slug ?? "",
    }))),
    // KAIZEN202612-034 依頼先が完了にしたら、Slack でも依頼者に確かめてもらう。
    // 完了にできるのは依頼先だけなので、宛先は依頼者1人。依頼者がいない（メンバーから外れた）ときは投稿しない
    action === "set" && patch.status === "done" && row.requester_id
      ? postRequestToSlack(sb, {
        projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
        assigneeIds: [row.requester_id], relatedIds: [], headline: doneTitle(me), assigneeLabel: "依頼者",
      })
      : null,
  ]);
  return { status: patch.status, changed: true };
}

async function addLog(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  const { row, members } = await loadRequest(ctx);
  const html = readHtml(body.body, "ログ");
  if (!html) throw badRequest("ログを入力してください");
  const logId = readNewId(body.logId);
  const scheduledAt = readScheduledAt(body.scheduledAt, null);
  // 予約中の依頼は、まだ誰にも届いていない。ログの予約は、依頼を送ってからにしてもらう
  if (scheduledAt && row.scheduled_at) throw forbidden("予約中の依頼には、ログを予約できません。依頼を送ったあとに予約してください");
  const mentioned = mentionedPeople(html);
  const participants = new Set([row.requester_id, ...members.map(m => m.profile_id)]);
  if (mentioned.some(id => !participants.has(id))) throw badRequest("ログで @ できるのは、依頼者・依頼先・関連の人だけです");
  const project = await projectOfRequest(sb, row.project_id);
  const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req));
  if (bad) throw badRequest(bad);

  const inserted = await sb.from("work_request_logs").insert({
    ...(logId ? { id: logId } : {}),
    request_id: row.id, kind: "comment", author_id: me.id, author_name: me.name, body: html,
    // 予約しないときは列そのものを送らない（列が無い DB でも、今までどおり登録できるように）
    ...(scheduledAt ? { scheduled_at: scheduledAt } : {}),
  }).select("id").single();
  if (inserted.error?.code === "23505" && logId) {
    // 同じ送信が2回届いた
    const same = must(await sb.from("work_request_logs").select("author_id, request_id").eq("id", logId).maybeSingle());
    if (same?.author_id === me.id && same.request_id === row.id) return { id: logId };
    throw badRequest("ID の形が正しくありません");
  }
  if (scheduledAt && isScheduleSchemaMissing(inserted.error)) throw scheduleUnavailable();
  const id = String(must(inserted)!.id);
  // KAIZEN202612-039 予約したログ（送るときに知らせる）と、予約中の依頼へのログは、知らせない
  if (scheduledAt) return { id, scheduledAt };
  if (row.scheduled_at) {
    await touch(sb, row.id);
    return { id };
  }
  await Promise.all([touch(sb, row.id), notifyLogMentions(sb, req, me, row, project, mentioned)]);
  return { id };
}

/** ログで @ した人へ知らせる（ログを投稿したとき・直したとき・予約したログを送ったとき） */
async function notifyLogMentions(
  sb: SupabaseClient, req: any, me: Me, row: RequestRow, project: ProjectRow | null, mentioned: string[],
): Promise<void> {
  await Promise.all([
    sendBells(sb, me.id, mentioned.map((pid): BellItem => ({
      recipientId: pid, type: "mention", title: `${me.name}さんが依頼のログであなたをメンションしました`, body: row.title,
      requestId: row.id, projectSlug: project?.slug ?? "",
    }))),
    // KAIZEN202612-033 Slack でも気づけるよう、@ された人をメンションして1件だけ投稿する。
    // 自分は宛先に入れない（宛先が1人もいなければ投稿しない）。ログの本文・依頼名は載せない
    postRequestToSlack(sb, {
      projectId: row.project_id, fromName: me.name, url: requestUrl(req, row.id),
      assigneeIds: mentioned.filter(pid => pid !== me.id), relatedIds: [],
      headline: `${me.name}さんが依頼のログでメンションしました`, assigneeLabel: "宛先",
    }),
  ]);
}

interface OwnLog { id: string; body: string; scheduledAt: string | null }

/**
 * KAIZEN202612-038 編集・削除できるログ。その依頼の、人が書いたログ（comment）で、書いたのが自分のものだけ。
 * 自動の記録・ほかの人のログ・書いた人がいなくなったログ（author_id が null）は、ロールに関係なく 403
 */
async function loadOwnLog({ sb, me, body }: Ctx, row: RequestRow): Promise<OwnLog> {
  const denied = () => forbidden("編集・削除できるのは、自分が書いたログだけです");
  const logId = body.logId;
  if (typeof logId !== "string" || !UUID_RE.test(logId)) throw denied();
  // 列は名指しせずに読む（scheduled_at の列が無い DB でも読めるように。KAIZEN202612-039）
  const log = must(await sb.from("work_request_logs").select("*").eq("id", logId).maybeSingle());
  if (!log || log.request_id !== row.id || log.kind !== "comment" || !log.author_id || log.author_id !== me.id) throw denied();
  return { id: String(log.id), body: String(log.body ?? ""), scheduledAt: log.scheduled_at ?? null };
}

async function updateLog(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  const { row, members } = await loadRequest(ctx);
  const log = await loadOwnLog(ctx, row);
  const html = readHtml(body.body, "ログ");
  if (!html) throw badRequest("ログを入力してください");
  if (html === log.body) return { changed: false };
  // 前の本文は DB から読む（画面から送られた値は信用しない）。前から @ していた人は数えない
  const before = new Set(mentionedPeople(log.body));
  const added = mentionedPeople(html).filter(id => !before.has(id));
  const participants = new Set([row.requester_id, ...members.map(m => m.profile_id)]);
  if (added.some(id => !participants.has(id))) throw badRequest("ログで @ できるのは、依頼者・依頼先・関連の人だけです");
  const project = await projectOfRequest(sb, row.project_id);
  const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req), log.body);
  if (bad) throw badRequest(bad);

  // 読んだあとに消されていたら、何もしない
  const updated = must(await sb.from("work_request_logs").update({ body: html })
    .eq("id", log.id).eq("request_id", row.id).eq("kind", "comment").eq("author_id", me.id).select("id"));
  if ((updated ?? []).length === 0) throw forbidden("このログは削除されています");

  // 新しく @ した人にだけ、登録のときと同じ知らせを送る。自動の記録（event）は足さない。
  // KAIZEN202612-039 予約中のログ・予約中の依頼のログは、まだ誰にも届いていないので知らせない（送るときに知らせる）
  const quiet = !!log.scheduledAt || !!row.scheduled_at;
  await Promise.all([touch(sb, row.id), quiet ? null : notifyLogMentions(sb, req, me, row, project, added)]);
  return { changed: true };
}

async function deleteLog(ctx: Ctx) {
  const { sb, me } = ctx;
  const { row } = await loadRequest(ctx);
  const log = await loadOwnLog(ctx, row);
  // 通知は送らない（すでに送ったベルは残る）。自動の記録（event）も足さない
  must(await sb.from("work_request_logs").delete()
    .eq("id", log.id).eq("request_id", row.id).eq("kind", "comment").eq("author_id", me.id));
  await touch(sb, row.id);
  return { deleted: true };
}

async function deleteRequest(ctx: Ctx) {
  const { row, isRequester } = await loadRequest(ctx);
  if (!isRequester) throw forbidden("削除できるのは依頼者だけです");
  // 人とログは、外部キーの設定で一緒に消える
  must(await ctx.sb.from("work_requests").delete().eq("id", row.id).eq("requester_id", ctx.me.id));
  return { deleted: true };
}

async function bulk({ sb, me, body }: Ctx) {
  const action = body.action as "hold" | "withdraw" | "delete";
  if (action !== "hold" && action !== "withdraw" && action !== "delete") {
    throw badRequest("action は hold / withdraw / delete のどれかです");
  }
  const ids = readIds(body.ids, "ids");
  if (ids.length === 0) throw badRequest("依頼を選んでください");
  if (ids.length > MAX_BULK) throw badRequest(`一度に操作できるのは${MAX_BULK}件までです`);

  const valid = ids.filter(id => UUID_RE.test(id));
  const rows: RequestRow[] = [];
  const members: MemberRow[] = [];
  // ID を並べた URL が長くなりすぎないよう、分けて読む
  for (let i = 0; i < valid.length; i += 100) {
    const found = (must(await sb.from("work_requests").select("*").in("id", valid.slice(i, i + 100))
      .order("created_at", { ascending: true }).order("id", { ascending: true })) ?? []) as RequestRow[];
    rows.push(...found);
    if (found.length > 0) members.push(...await loadMembers(sb, found.map(r => r.id)));
  }
  // KAIZEN202612-039 予約中の依頼は、一括の操作では扱わない（依頼者以外には無いものとして扱う）
  const mine = rows.filter(r => !r.scheduled_at).map(r => relate(r, members, me)).filter((l): l is Loaded => l !== null);

  if (action === "delete") {
    let done = 0;
    const targets = mine.filter(l => l.isRequester).map(l => l.row.id);
    for (let i = 0; i < targets.length; i += 100) {
      done += (must(await sb.from("work_requests").delete().in("id", targets.slice(i, i + 100))
        .eq("requester_id", me.id).select("id")) ?? []).length;
    }
    return { done, skipped: ids.length - done };
  }

  const planned: { loaded: Loaded; patch: ReturnType<typeof planStatus> }[] = [];
  for (const loaded of mine) {
    try {
      planned.push({ loaded, patch: planStatus(loaded, action) });
    } catch (e) {
      if (e instanceof Failure) continue;   // 権限が無いもの・対象外のものは飛ばす
      throw e;
    }
  }
  // 1件ずつ順に待つと件数に比例して遅くなるので、少しずつまとめて同時に更新する（KAIZEN202612-018）
  const changed: { loaded: Loaded; from: Status; to: Status }[] = [];
  for (let i = 0; i < planned.length; i += BULK_CONCURRENCY) {
    const chunk = planned.slice(i, i + BULK_CONCURRENCY);
    const results = await Promise.all(chunk.map(p => updateIfUnchanged(sb, p.loaded.row, p.patch)));
    chunk.forEach((p, j) => { if (results[j]) changed.push({ loaded: p.loaded, from: p.loaded.row.status, to: p.patch.status }); });
  }
  await addEvents(sb, me, changed.map(c => ({ requestId: c.loaded.row.id, body: eventText(c.from, c.to) })));

  // 1回の操作で同じ人に送るのは1件だけ。複数の依頼が当たる人には、件数にまとめて知らせる
  const perPerson = new Map<string, Loaded[]>();
  for (const { loaded } of changed) {
    for (const id of new Set(statusRecipients(loaded, action))) perPerson.set(id, [...(perPerson.get(id) ?? []), loaded]);
  }
  const to: Status = action === "hold" ? "on-hold" : "withdrawn";
  await sendBells(sb, me.id, Array.from(perPerson, ([id, list]): BellItem => ({
    recipientId: id, type: "status", title: statusTitle(me, action, to, list.length),
    body: list.map(l => l.row.title).join("、"), requestId: list[0].row.id, projectSlug: "",
  })));
  return { done: changed.length, skipped: ids.length - changed.length };
}

// ── 予約の送信（KAIZEN202612-039） ─────────────────────────────
//
// 送る処理は1か所にまとめ、「今すぐ送る」と定期実行の両方から呼ぶ。
//   ・送る前に、依頼先・@ した人・リンク・（再依頼なら）依頼のステータスを確かめ直す
//   ・送る前に、予約の行を条件つきで取る（予約した日時が読んだときのままの行だけ）。
//     定期実行が2回動いても、取れたほうだけが送る（ベル・Slack・ログが2回出ない）
//   ・送れないときは送らず、予約は残したまま理由（send_error）を残す

type ScheduleKind = "request" | "log" | "reopen";
const SCHEDULE_TABLE: Record<ScheduleKind, string> = {
  request: "work_requests", log: "work_request_logs", reopen: "work_request_reopen_schedules",
};
const SCHEDULE_LABEL: Record<ScheduleKind, string> = { request: "依頼", log: "ログ", reopen: "再依頼" };

/** 送れなかったときの中身。owner は予約した本人（ベルの宛先） */
interface SendFailure { kind: ScheduleKind; id: string; at: string; reason: string; ownerId: string | null; requestId: string; title: string }
/** sent = 送った、gone = 予約がもう無い（ほかで送った・取り消した）、failed = 送れなかった */
type SendResult = { state: "sent" } | { state: "gone" } | { state: "failed"; failure: SendFailure };

const scheduledText = (at: string) => `予約送信しました（予約した日時：${jstLabel(at)}）`;

/** 予約した人。退会した・止められた人は null */
async function scheduleOwner(sb: SupabaseClient, id: string | null): Promise<Me | null> {
  if (!id) return null;
  try { return await loadMe(sb, id); } catch (e) { if (e instanceof Failure) return null; throw e; }
}

/** 再依頼の予約。列・テーブルが無い DB では、strict なら「準備がまだ」、そうでなければ null */
async function reopenScheduleOf(sb: SupabaseClient, requestId: string, strict = false): Promise<any | null> {
  const r = await sb.from("work_request_reopen_schedules").select("*").eq("request_id", requestId).maybeSingle();
  if (isScheduleSchemaMissing(r.error)) {
    if (strict) throw scheduleUnavailable();
    return null;
  }
  return must(r);
}

/** 送れなかった理由を残す。notify なら予約した本人へベルで知らせる（「今すぐ送る」は画面に出すので送らない） */
async function recordSendFailure(sb: SupabaseClient, f: SendFailure, notify: boolean): Promise<void> {
  must(await sb.from(SCHEDULE_TABLE[f.kind]).update({ send_error: f.reason }).eq("id", f.id).eq("scheduled_at", f.at));
  if (!notify || !f.ownerId) return;
  // 本人へのベルなので、操作した人（actorId）は空にする
  await sendBells(sb, "", [{
    recipientId: f.ownerId, type: "status", body: f.title, requestId: f.requestId, projectSlug: "",
    title: `予約した${SCHEDULE_LABEL[f.kind]}を送信できませんでした：${f.reason}`,
  }]);
}

/** 送る前の確かめ直しで投げられた Failure を、送れなかった理由にする */
async function reasonOf(check: () => Promise<void>): Promise<string | null> {
  try { await check(); return null; } catch (e) { if (e instanceof Failure) return e.message; throw e; }
}

/** 依頼先・関連の全員が、今も選べる人か（組織にいて、プロジェクトのメンバー） */
async function checkMembersSelectable(sb: SupabaseClient, me: Me, project: ProjectRow | null, members: MemberRow[]): Promise<void> {
  if (idsOf(members, "assignee").length === 0) throw badRequest("依頼先が1人もいないため送れません。依頼先を選んでから送ってください");
  const pool = new Set(candidates(await loadOrgPeople(sb, me.orgId), project, me).map(p => p.id));
  const out = members.filter(m => !pool.has(m.profile_id));
  if (out.length > 0) {
    throw badRequest(`依頼先・関連に、選べない人（${out.map(m => m.name).join("、")}）がいるため送れません。外してから送ってください`);
  }
}

async function sendScheduledRequest(sb: SupabaseClient, req: any, id: string): Promise<SendResult> {
  const row = must(await sb.from("work_requests").select("*").eq("id", id).maybeSingle()) as RequestRow | null;
  if (!row?.scheduled_at) return { state: "gone" };
  const at = row.scheduled_at;
  const fail = (reason: string): SendResult => ({
    state: "failed", failure: { kind: "request", id: row.id, at, reason, ownerId: row.requester_id, requestId: row.id, title: row.title },
  });
  const me = await scheduleOwner(sb, row.requester_id);
  if (!me) return fail("依頼者のアカウントが使えないため送れません");
  const [members, project] = await Promise.all([loadMembers(sb, [row.id]), projectOfRequest(sb, row.project_id)]);
  const reason = await reasonOf(async () => {
    await checkMembersSelectable(sb, me, project, members);
    const bad = await findForbiddenLink(sb, row.body, await linkProjectOf(sb, me, project), appHosts(req));
    if (bad) throw badRequest(`依頼内容に、書けないリンクがあるため送れません（${bad}）`);
  });
  if (reason) return fail(reason);

  // 予約を外せた行だけを送る。日時は、実際に送った時刻にする
  const now = new Date().toISOString();
  const claimed = must(await sb.from("work_requests").update({ scheduled_at: null, send_error: null, created_at: now, updated_at: now })
    .eq("id", row.id).eq("scheduled_at", at).select("id")) ?? [];
  if (claimed.length === 0) return { state: "gone" };
  must(await sb.from("work_request_logs").insert({
    request_id: row.id, kind: "event", author_id: me.id, author_name: me.name, body: scheduledText(at), created_at: now,
  }));
  await notifyNewRequest(sb, req, me, row, project?.slug ?? "", members);
  return { state: "sent" };
}

async function sendScheduledLog(sb: SupabaseClient, req: any, logId: string): Promise<SendResult> {
  const log = must(await sb.from("work_request_logs").select("*").eq("id", logId).maybeSingle());
  if (!log?.scheduled_at) return { state: "gone" };
  const row = must(await sb.from("work_requests").select("*").eq("id", log.request_id).maybeSingle()) as RequestRow | null;
  if (!row) return { state: "gone" };
  const at = String(log.scheduled_at);
  const fail = (reason: string): SendResult => ({
    state: "failed", failure: { kind: "log", id: String(log.id), at, reason, ownerId: log.author_id ?? null, requestId: row.id, title: row.title },
  });
  const me = await scheduleOwner(sb, log.author_id ?? null);
  if (!me) return fail("書いた人のアカウントが使えないため送れません");
  if (row.scheduled_at) return fail("依頼がまだ予約中のため、ログを送れません");
  const [members, project] = await Promise.all([loadMembers(sb, [row.id]), projectOfRequest(sb, row.project_id)]);
  const participants = new Set([row.requester_id, ...members.map(m => m.profile_id)]);
  const html = String(log.body ?? "");
  const mentioned = mentionedPeople(html);
  const reason = await reasonOf(async () => {
    if (!participants.has(me.id)) throw badRequest("依頼から外れたため、ログを送れません");
    if (mentioned.some(pid => !participants.has(pid))) throw badRequest("@ した人の中に、依頼から外れた人がいるため送れません。@ を外してから送ってください");
    const bad = await findForbiddenLink(sb, html, await linkProjectOf(sb, me, project), appHosts(req));
    if (bad) throw badRequest(`ログに、書けないリンクがあるため送れません（${bad}）`);
  });
  if (reason) return fail(reason);

  // 記録（予約送信しました）が先、ログがその下に並ぶよう、時刻をずらす
  const now = Date.now();
  const claimed = must(await sb.from("work_request_logs").update({ scheduled_at: null, send_error: null, created_at: new Date(now + 1).toISOString() })
    .eq("id", log.id).eq("scheduled_at", at).select("id")) ?? [];
  if (claimed.length === 0) return { state: "gone" };
  must(await sb.from("work_request_logs").insert({
    request_id: row.id, kind: "event", author_id: me.id, author_name: me.name, body: scheduledText(at), created_at: new Date(now).toISOString(),
  }));
  await Promise.all([touch(sb, row.id), notifyLogMentions(sb, req, me, row, project, mentioned)]);
  return { state: "sent" };
}

async function sendScheduledReopen(sb: SupabaseClient, req: any, scheduleId: string): Promise<SendResult> {
  const s = must(await sb.from("work_request_reopen_schedules").select("*").eq("id", scheduleId).maybeSingle());
  if (!s) return { state: "gone" };
  const row = must(await sb.from("work_requests").select("*").eq("id", s.request_id).maybeSingle()) as RequestRow | null;
  if (!row) return { state: "gone" };
  const at = String(s.scheduled_at);
  const fail = (reason: string): SendResult => ({
    state: "failed", failure: { kind: "reopen", id: String(s.id), at, reason, ownerId: s.author_id ?? null, requestId: row.id, title: row.title },
  });
  const me = await scheduleOwner(sb, s.author_id ?? null);
  if (!me) return fail("依頼者のアカウントが使えないため送れません");
  const [members, project] = await Promise.all([loadMembers(sb, [row.id]), projectOfRequest(sb, row.project_id)]);
  const html = String(s.body ?? "");
  const dueDate: string | null = s.due_date ?? null;
  const reason = await reasonOf(async () => {
    if (row.requester_id !== me.id) throw badRequest("依頼者でなくなったため、再依頼を送れません");
    if (row.status !== "done") {
      throw badRequest(`依頼が「${STATUS_LABEL[row.status]}」になったため、再依頼を送れません。完了に戻ってから送るか、取り消してください`);
    }
    if (idsOf(members, "assignee").length === 0) throw badRequest("依頼先が1人もいないため送れません。依頼先を選んでから送ってください");
    await checkReopenContent(sb, req, me, row, members, project, html);
  });
  if (reason) return fail(reason);

  // 予約の行を消せたほうだけが送る
  const claimed = must(await sb.from("work_request_reopen_schedules").delete().eq("id", s.id).eq("scheduled_at", at).select("id")) ?? [];
  if (claimed.length === 0) return { state: "gone" };
  if (await applyReopen(sb, req, me, { row, members }, project, html, dueDate, at)) return { state: "sent" };
  // 確かめたあとに、ほかの人がステータスを変えた。予約を元に戻して、送れなかったことにする
  must(await sb.from("work_request_reopen_schedules").insert({
    id: s.id, request_id: s.request_id, author_id: s.author_id, author_name: s.author_name, body: s.body, due_date: s.due_date,
    scheduled_at: s.scheduled_at, created_at: s.created_at, updated_at: new Date().toISOString(),
  }));
  return fail("送る直前に依頼のステータスが変わったため、再依頼を送れませんでした");
}

const SEND: Record<ScheduleKind, (sb: SupabaseClient, req: any, id: string) => Promise<SendResult>> = {
  request: sendScheduledRequest, log: sendScheduledLog, reopen: sendScheduledReopen,
};

/** 予約の操作。予約した本人だけ。送信の日時の変更・今すぐ送る・取り消し（と、再依頼の中身の編集） */
async function manageSchedule(ctx: Ctx) {
  const { sb, req, me, body } = ctx;
  const kind = body.kind as ScheduleKind;
  const action = body.action as "reschedule" | "send-now" | "cancel" | "update";
  if (kind !== "request" && kind !== "log" && kind !== "reopen") throw badRequest("kind は request / log / reopen のどれかです");
  if (!["reschedule", "send-now", "cancel", "update"].includes(action) || (action === "update" && kind !== "reopen")) {
    throw badRequest("action が正しくありません");
  }
  const { row, members, isRequester } = await loadRequest(ctx);
  const notMine = () => forbidden("予約を変えられるのは、予約した本人だけです");
  const alreadySent = () => forbidden(`この${SCHEDULE_LABEL[kind]}は、もう送信されています`);

  // 対象の予約（id は予約の行の ID）と、期限（送信の日がそれより後なら止める）
  let target: { id: string; at: string; due: string | null };
  if (kind === "request") {
    if (!isRequester) throw notMine();
    if (!row.scheduled_at) throw alreadySent();
    target = { id: row.id, at: row.scheduled_at, due: row.due_date };
  } else if (kind === "log") {
    const logId = body.logId;
    if (typeof logId !== "string" || !UUID_RE.test(logId)) throw notMine();
    const log = must(await sb.from("work_request_logs").select("*").eq("id", logId).maybeSingle());
    if (!log || log.request_id !== row.id || log.kind !== "comment" || !log.author_id || log.author_id !== me.id) throw notMine();
    if (!log.scheduled_at) throw alreadySent();
    target = { id: String(log.id), at: String(log.scheduled_at), due: null };
  } else {
    const s = await reopenScheduleOf(sb, row.id);
    if (!s) throw alreadySent();
    if (s.author_id !== me.id) throw notMine();
    target = { id: String(s.id), at: String(s.scheduled_at), due: s.due_date ?? null };
  }
  const table = SCHEDULE_TABLE[kind];

  if (action === "cancel") {
    // 依頼は削除、ログと再依頼は予約ごと削除。送ってしまっていたら消さない
    must(await sb.from(table).delete().eq("id", target.id).not("scheduled_at", "is", null)
      .eq(kind === "request" ? "requester_id" : "author_id", me.id));
    return { deleted: true };
  }

  if (action === "reschedule") {
    const at = readScheduledAt(body.scheduledAt, target.due);
    if (!at) throw badRequest("送信の日時を指定してください");
    const updated = must(await sb.from(table).update({ scheduled_at: at, send_error: null, ...(kind === "log" ? {} : { updated_at: new Date().toISOString() }) })
      .eq("id", target.id).eq("scheduled_at", target.at).select("id")) ?? [];
    if (updated.length === 0) throw conflict();
    return { scheduledAt: at };
  }

  if (action === "update") {
    const html = readHtml(body.body, "FB の内容");
    if (!html) throw badRequest("FB の内容を入力してください");
    const s = await reopenScheduleOf(sb, row.id);
    const dueDate = body.dueDate === undefined ? (s?.due_date ?? null) : readDueDate(body.dueDate);
    checkDueAgainst(new Date(target.at).getTime(), dueDate);
    await checkReopenContent(sb, req, me, row, members, await projectOfRequest(sb, row.project_id), html, String(s?.body ?? ""));
    const updated = must(await sb.from(table).update({ body: html, due_date: dueDate, send_error: null, updated_at: new Date().toISOString() })
      .eq("id", target.id).eq("scheduled_at", target.at).select("id")) ?? [];
    if (updated.length === 0) throw conflict();
    return { changed: true };
  }

  // 今すぐ送る。送れなかったときは理由を残し、画面へ返す（本人が見ているのでベルは送らない）
  const result = await SEND[kind](sb, req, target.id);
  if (result.state === "failed") {
    await recordSendFailure(sb, result.failure, false);
    throw badRequest(result.failure.reason);
  }
  return { sent: true };
}

/** 定期実行で1回に送る件数（種類ごと）と、使ってよい時間（関数の制限時間 60秒に収める） */
const CRON_BATCH = 50;
const CRON_TIME_BUDGET_MS = 45_000;

/**
 * 定期実行からの呼び出しか（api/github/[resource].ts の isCronRequest と同じ判定）。
 * CRON_SECRET を設定してあれば Bearer で突き合わせる。未設定の環境では Vercel Cron が付けるヘッダで判定し、警告を残す。
 */
function isCronRequest(req: any): boolean {
  const secret = process.env.CRON_SECRET;
  const header: string = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (secret) {
    if (token.length !== secret.length) return false;
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(secret));
  }
  const ua = String(req.headers?.["user-agent"] ?? "").toLowerCase();
  if (req.headers?.["x-vercel-cron"] != null || ua.startsWith("vercel-cron")) {
    console.warn("[requests cron-send] CRON_SECRET が未設定のため、ヘッダだけで定期実行と判定した");
    return true;
  }
  return false;
}

/**
 * 送信の日時を過ぎた予約を送る。前の回が抜けていても、過ぎた予約はまとめて送る。
 * 送れなかった予約（send_error がある）は、本人が直して送り直すまで扱わない（同じベルを5分おきに送らない）
 */
async function runCronSend(sb: SupabaseClient) {
  const started = Date.now();
  const now = new Date().toISOString();
  const due = async (kind: ScheduleKind): Promise<string[]> => {
    const r = await sb.from(SCHEDULE_TABLE[kind]).select("id").lte("scheduled_at", now).is("send_error", null)
      .order("scheduled_at", { ascending: true }).order("id", { ascending: true }).limit(CRON_BATCH);
    // SQL を流す前の DB では、予約は無い
    if (isScheduleSchemaMissing(r.error)) return [];
    return (must(r) ?? []).map(x => String(x.id));
  };
  const counts = { sent: 0, failed: 0, skipped: 0 };
  // 依頼を先に送る（予約中の依頼にはログを予約できないが、念のため依頼が先に届くようにする）
  for (const kind of ["request", "reopen", "log"] as ScheduleKind[]) {
    for (const id of await due(kind)) {
      if (Date.now() - started > CRON_TIME_BUDGET_MS) { counts.skipped++; continue; }
      try {
        const result = await SEND[kind](sb, CRON_REQ, id);
        if (result.state === "sent") counts.sent++;
        if (result.state === "failed") {
          counts.failed++;
          await recordSendFailure(sb, result.failure, true);
        }
      } catch (e: any) {
        // 1件の失敗で残りを止めない。次の回でもう一度試す
        counts.failed++;
        console.error(`[requests cron-send] ${kind} ${id}`, e?.message ?? e);
      }
    }
  }
  return { ok: true, ...counts };
}

const ROUTES: Record<string, { method: "GET" | "POST"; run: (ctx: Ctx) => Promise<unknown> }> = {
  options: { method: "GET", run: getOptions },
  create: { method: "POST", run: createRequest },
  update: { method: "POST", run: updateRequest },
  members: { method: "POST", run: changeMembers },
  status: { method: "POST", run: changeStatus },
  log: { method: "POST", run: addLog },
  "log-update": { method: "POST", run: updateLog },
  "log-delete": { method: "POST", run: deleteLog },
  delete: { method: "POST", run: deleteRequest },
  bulk: { method: "POST", run: bulk },
  schedule: { method: "POST", run: manageSchedule },
};

export default async function handler(req: any, res: any) {
  const resource = String(req.query?.resource ?? "");
  // KAIZEN202612-039 定期実行（vercel.json の crons）。ログインではなく CRON_SECRET で確かめる
  if (resource === "cron-send") {
    res.setHeader?.("Cache-Control", "no-store");
    if (req.method !== "GET") return res.status(405).json({ error: "Method Not Allowed" });
    if (!isCronRequest(req)) return res.status(401).json({ error: "Unauthorized" });
    const sb = serviceClient();
    if (!sb) return res.status(500).json({ error: "Supabase not configured" });
    try {
      return res.status(200).json(await runCronSend(sb));
    } catch (e: any) {
      console.error("[requests/cron-send]", e?.message ?? e);
      return res.status(500).json({ error: "予約の送信に失敗しました" });
    }
  }
  const route = Object.prototype.hasOwnProperty.call(ROUTES, resource) ? ROUTES[resource] : undefined;
  if (!route) return res.status(404).json({ error: "Not Found" });
  if (req.method !== route.method) return res.status(405).json({ error: "Method Not Allowed" });

  const sb = serviceClient();
  if (!sb) return res.status(500).json({ error: "Supabase not configured" });
  try {
    const auth = await authenticateCaller(sb, req);
    if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
    // 依頼は人と人のやり取りなので、APIキーでは扱えない
    if (auth.caller.kind !== "user") return res.status(401).json({ error: "ログインが必要です" });
    const me = await loadMe(sb, auth.caller.userId);
    const body = req.body && typeof req.body === "object" ? req.body : {};
    return res.status(200).json(await route.run({ sb, req, me, body }));
  } catch (e: any) {
    if (e instanceof Failure) return res.status(e.status).json({ error: e.message });
    console.error(`[requests/${resource}]`, e?.message ?? e);
    return res.status(500).json({ error: "処理に失敗しました。時間をおいて、もう一度お試しください" });
  }
}
