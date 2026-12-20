// ============================================================
// レンタルサーバーの環境へ、GitHub のファイルを送る（KAIZEN202612-052）。api/github/[resource].ts の server-* から使う。
//
// 送り方：
//   1. server-plan … 環境のブランチの先頭のコミットと、前回送ったコミットのファイルを比べ、送るものの一覧を出す
//   2. server-send … 一覧を server_sends に残す（まだ送らない）
//   3. server-step … 一覧の続きを、決まった時間だけ送って、どこまで送ったかを残す。画面が、終わるまでくり返し呼ぶ
// 関数の時間の上限を超えず、途中で止まっても、残りから続けられるようにするため。
//
// 同じ環境への送信は、DB の一意の条件（server_sends_one_running）で1つだけにする。
// サーバーのファイルは消さない。GitHub には何も書き込まない。パスワードは、応答にもログにも入れない。
// ============================================================
import crypto from "crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FlowGh } from "./githubFlow.js";
import { decryptSecret, encryptSecret } from "./secretBox.js";
import { ConnError, hostError, parseRemoteDir, RemoteDir, safePath, type ConnInfo, type Protocol } from "./serverConn.js";

export class ServerError extends Error {
  constructor(readonly status: number, message: string, readonly payload?: Record<string, unknown>) { super(message); }
}

/** 操作する環境（1つのプロジェクトの、1つのリポジトリの、1つのブランチ） */
export interface ServerEnv { projectId: string; repo: string; branch: string }
export interface Actor { id: string; name: string }

const NOT_READY = "サーバーへ送る機能の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。";
const missing = (e: { code?: string } | null | undefined) => ["42P01", "PGRST205"].includes(String(e?.code ?? ""));
const of = (q: any, e: ServerEnv) => q.eq("project_id", e.projectId).eq("repo", e.repo).eq("branch", e.branch);

/** 1回の呼び出しで、新しいファイルを送り始めてよい時間 */
const STEP_MS = 10_000;
/** 1つのファイルにかけてよい時間（関数の上限 60 秒に収める） */
const FILE_MS = 40_000;
/** これより長く動きが無い送信は、止まったものとして扱う（関数の上限より長くする） */
const STALE_MS = 90_000;
const MAX_FILE = 20 * 1024 * 1024;
const MAX_FILES = 20_000;
const HISTORY = 20;
/** 送れないファイルがこの数になったら、続けずに止める（容量がいっぱい など） */
const MAX_FAILED = 100;

// ── 接続先 ────────────────────────────────────────────────────

interface TargetRow {
  id: string; protocol: Protocol; host: string; port: number; username: string; password_cipher: string; remote_dir: string; source_dir: string;
  host_key: string | null; checked_at: string | null; updated_by_name: string | null; updated_at: string;
}

async function loadTarget(sb: SupabaseClient, env: ServerEnv): Promise<TargetRow | null> {
  const { data, error } = await of(sb.from("server_targets").select("*"), env).maybeSingle();
  if (error) throw missing(error) ? new ServerError(409, NOT_READY) : new Error(error.message);
  return data as TargetRow | null;
}
async function needTarget(sb: SupabaseClient, env: ServerEnv): Promise<TargetRow> {
  const t = await loadTarget(sb, env);
  if (!t) throw new ServerError(409, "接続先が登録されていません。先に、接続先を保存してください。");
  return t;
}

/** 送った先。同じ値のときだけ、前回との違いを送る */
const placeKey = (t: Pick<TargetRow, "protocol" | "username" | "host" | "port" | "remote_dir" | "source_dir">) =>
  JSON.stringify([t.protocol, t.username, t.host.toLowerCase(), t.port, t.remote_dir, t.source_dir]);

const shownTarget = (t: TargetRow) => ({
  protocol: t.protocol, host: t.host, port: t.port, username: t.username, remoteDir: t.remote_dir, sourceDir: t.source_dir,
  hostKey: t.host_key, checkedAt: t.checked_at, updatedByName: t.updated_by_name, updatedAt: t.updated_at,
});

function connInfo(t: TargetRow): ConnInfo {
  const password = decryptSecret(t.password_cipher, "server-password");
  if (password === null) throw new ServerError(409, "保存したパスワードを読めませんでした。「接続先を変える」で、パスワードを入れ直してください。");
  return { protocol: t.protocol, host: t.host, port: t.port, username: t.username, password, hostKey: t.host_key };
}

// ── 送った記録 ────────────────────────────────────────────────

interface FileItem { p: string; s: string; b: number }
interface FailedItem { p: string; why: string }
type SendState = "running" | "done" | "failed" | "stopped";
interface SendRow {
  id: string; project_id: string; repo: string; branch: string; place: string; commit_sha: string; commit_message: string; base_sha: string | null; state: SendState;
  files: FileItem[]; total: number; processed: number; failed: FailedItem[]; message: string | null;
  started_by_name: string | null; started_at: string; finished_at: string | null; step_token: string | null; beat_at: string;
}
const SUMMARY = "id, project_id, repo, branch, place, commit_sha, commit_message, base_sha, state, total, processed, failed, message, started_by_name, started_at, finished_at, step_token, beat_at";

const isStale = (r: Pick<SendRow, "beat_at">) => Date.now() - new Date(r.beat_at).getTime() > STALE_MS;
/** 実際の状態。画面を閉じたなどで動きが無くなった送信は、止まったものとする */
const stateOf = (r: SendRow): SendState => (r.state === "running" && isStale(r) ? "stopped" : r.state);

const shownSend = (r: SendRow) => ({
  id: r.id, state: stateOf(r), commit: r.commit_sha, commitMessage: r.commit_message, base: r.base_sha,
  total: r.total, processed: r.processed, sent: r.processed - r.failed.length, failed: r.failed,
  message: r.message, by: r.started_by_name, startedAt: r.started_at, finishedAt: r.finished_at,
});

async function recentSends(sb: SupabaseClient, env: ServerEnv, limit: number): Promise<SendRow[]> {
  const { data, error } = await of(sb.from("server_sends").select(SUMMARY), env)
    .order("started_at", { ascending: false }).order("id", { ascending: true }).limit(limit);
  if (error) throw missing(error) ? new ServerError(409, NOT_READY) : new Error(error.message);
  return (data ?? []) as SendRow[];
}

async function loadSend(sb: SupabaseClient, env: ServerEnv, id: unknown): Promise<SendRow> {
  if (!/^[0-9a-f-]{36}$/i.test(String(id ?? ""))) throw new ServerError(400, "送信の指定が不正です。");
  const { data, error } = await of(sb.from("server_sends").select("*"), env).eq("id", String(id)).maybeSingle();
  if (error) throw missing(error) ? new ServerError(409, NOT_READY) : new Error(error.message);
  if (!data) throw new ServerError(404, "送信の記録が見つかりません。画面を読み直してください。");
  return data as SendRow;
}

/** この環境に、今まさに送っているものがあれば止める。止まったままのものは「途中で止まった」にする */
async function assertIdle(sb: SupabaseClient, env: ServerEnv) {
  for (const r of await recentSends(sb, env, HISTORY)) {
    if (r.state !== "running" && !r.step_token) continue;
    if (!isStale(r)) {
      throw new ServerError(409, r.state === "running" ? `${r.started_by_name || "ほかの人"}さんが、この環境へ送っています。終わってから、もう一度お試しください。`
        : "止めた送信の後片付けをしています。1分ほど待ってから、もう一度お試しください。");
    }
    const { error } = await sb.from("server_sends").update({
      step_token: null, ...(r.state === "running" ? { state: "stopped", finished_at: r.beat_at, message: r.message ?? "途中で止まりました（画面を閉じた・通信が切れたなど）。" } : {}),
    }).eq("id", r.id).eq("beat_at", r.beat_at);
    if (error) throw new Error(error.message);
  }
}

// ── 画面に出す状態・接続先の保存 ──────────────────────────────

export async function serverState(sb: SupabaseClient, env: ServerEnv) {
  try {
    const [t, sends] = await Promise.all([loadTarget(sb, env), recentSends(sb, env, HISTORY)]);
    return { ready: true, target: t && shownTarget(t), sends: sends.map(shownSend) };
  } catch (e) {
    if (e instanceof ServerError && e.message === NOT_READY) return { ready: false };
    throw e;
  }
}

export async function saveTarget(sb: SupabaseClient, env: ServerEnv, body: any, by: Actor) {
  const protocol = body.protocol as Protocol;
  if (protocol !== "sftp" && protocol !== "ftps") throw new ServerError(400, "方式は、SFTP か FTPS を選んでください。暗号化されない FTP は使えません。");
  const host = String(body.host ?? "").trim().toLowerCase();
  if (!host) throw new ServerError(400, "サーバー名を入れてください。");
  const bad = hostError(host);
  if (bad) throw new ServerError(400, bad);
  const port = Number(body.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ServerError(400, "ポートは、1〜65535 の数字で入れてください。");
  const username = String(body.username ?? "").trim();
  if (!username || username.length > 200 || /[\u0000-\u001f\u007f]/.test(username)) throw new ServerError(400, "ユーザー名を入れてください。");
  const remote = parseRemoteDir(body.remoteDir);
  if ("error" in remote) throw new ServerError(400, remote.error);
  const source = String(body.sourceDir ?? "").trim().replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
  if (source && (!safePath(source) || source.length > 500)) throw new ServerError(400, "送る元のフォルダに、「..」や使えない文字が入っています。");
  if (isExcluded(source)) throw new ServerError(400, "送る元のフォルダに、.git・.github・.env で始まるもの・node_modules は選べません。");
  const password = String(body.password ?? "");
  if (password.length > 500 || /[\r\n\u0000]/.test(password)) throw new ServerError(400, "パスワードに、使えない文字が入っています。");

  const old = await loadTarget(sb, env);
  if (String(body.before ?? "") !== (old?.updated_at ?? "")) throw new ServerError(409, "ほかの人が接続先を変えました。画面を読み直してから、もう一度お試しください。");
  const sameLogin = !!old && old.protocol === protocol && old.host === host && old.port === port && old.username === username;
  // 保存したパスワードを、別のサーバーへ送らせない
  if (!password && !sameLogin) throw new ServerError(400, old ? "方式・サーバー名・ポート・ユーザー名を変えるときは、パスワードも入れ直してください。" : "パスワードを入れてください。");
  await assertIdle(sb, env);
  const sameServer = !!old && old.protocol === protocol && old.host === host && old.port === port;
  const row = {
    project_id: env.projectId, repo: env.repo, branch: env.branch, protocol, host, port, username, remote_dir: remote.dir, source_dir: source,
    password_cipher: password ? encryptSecret(password, "server-password") : old!.password_cipher,
    host_key: sameServer ? old!.host_key : null,
    checked_at: sameLogin && !password && old!.remote_dir === remote.dir ? old!.checked_at : null,
    updated_by: by.id, updated_by_name: by.name, updated_at: new Date().toISOString(),
  };
  const { error } = await sb.from("server_targets").upsert(row, { onConflict: "project_id,repo,branch" });
  if (error) throw new Error(error.message);
  return serverState(sb, env);
}

export async function deleteTarget(sb: SupabaseClient, env: ServerEnv) {
  await needTarget(sb, env);
  await assertIdle(sb, env);
  const { error } = await of(sb.from("server_targets").delete(), env);
  if (error) throw new Error(error.message);
  return serverState(sb, env);
}

/**
 * 接続を確かめる。SFTP で、鍵をまだ確かめていない・前と変わっているときは、ログインせずに指紋を返す。
 * acceptKey … 画面で人が確かめた指紋
 */
export async function checkTarget(sb: SupabaseClient, env: ServerEnv, acceptKey: unknown) {
  const t = await needTarget(sb, env);
  const accepted = t.protocol === "sftp" && /^SHA256:[A-Za-z0-9+/]{43}$/.test(String(acceptKey ?? "")) ? String(acceptKey) : null;
  // 送っている途中に、確かめた鍵を変えさせない
  if (accepted && accepted !== t.host_key) await assertIdle(sb, env);
  try {
    const dir = await RemoteDir.open({ ...connInfo(t), hostKey: accepted ?? t.host_key }, t.remote_dir);
    dir.close();
  } catch (e) {
    if (e instanceof ConnError && e.kind === "key") return { ok: false, key: e.fingerprint, savedKey: t.host_key };
    if (e instanceof ConnError) return { ok: false, kind: e.kind, error: e.message };
    throw e;
  }
  const { data, error } = await of(sb.from("server_targets").update({ checked_at: new Date().toISOString(), ...(accepted ? { host_key: accepted } : {}) }), env)
    .eq("updated_at", t.updated_at).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new ServerError(409, "確かめているあいだに、接続先が変わりました。画面を読み直してください。");
  return { ok: true, ...await serverState(sb, env) };
}

// ── 送るファイルの一覧 ────────────────────────────────────────

/** 送らないもの（.git・.github・.env で始まるもの・node_modules）。途中のフォルダの名前も見る */
export const isExcluded = (path: string) =>
  path.split("/").some(s => { const n = s.toLowerCase(); return n === ".git" || n === ".github" || n === "node_modules" || n.startsWith(".env"); });

interface Listing { files: Map<string, FileItem>; excluded: number; unsendable: FailedItem[]; needsBuild: boolean }

/** コミットの中の、送る元のフォルダのファイル。コミットがもう無ければ null */
async function listCommit(gh: FlowGh, commit: string, source: string): Promise<Listing | null> {
  let tree: any;
  try {
    tree = await gh(`/git/trees/${commit}?recursive=1`);
  } catch (e) {
    if ([404, 409, 422].includes(Number((e as any)?.status))) return null;
    throw e;
  }
  if (tree?.truncated) throw new ServerError(409, "リポジトリのファイルが多すぎて、一覧を読めませんでした。この機能では送れません。");
  const out: Listing = { files: new Map(), excluded: 0, unsendable: [], needsBuild: false };
  const head = source ? `${source}/` : "";
  for (const n of (tree?.tree ?? []) as any[]) {
    const full = String(n.path);
    if (n.type === "tree" || !full.startsWith(head)) continue;
    const p = full.slice(head.length);
    if (isExcluded(p)) { out.excluded++; continue; }
    if (p === "package.json") out.needsBuild = true;
    const size = Number(n.size ?? 0);
    const why = n.type === "commit" ? "別のリポジトリ（サブモジュール）です" : n.mode === "120000" ? "リンクです" : !safePath(p) ? "ファイル名に、使えない文字が入っています"
      : size > MAX_FILE ? `大きすぎます（1つ ${MAX_FILE / 1024 / 1024}MB まで）` : null;
    if (why) out.unsendable.push({ p, why }); else out.files.set(p, { p, s: String(n.sha), b: size });
  }
  return out;
}

/** 前回までに、今と同じ場所へ送ったもの。最後に送り切ったコミットと、そのあとに途中まで送ったファイル */
async function sentBefore(sb: SupabaseClient, env: ServerEnv, place: string) {
  const { data: last, error } = await of(sb.from("server_sends").select("commit_sha, started_at, finished_at"), env)
    .eq("place", place).eq("state", "done").order("started_at", { ascending: false }).order("id", { ascending: true }).limit(1);
  if (error) throw missing(error) ? new ServerError(409, NOT_READY) : new Error(error.message);
  const done = (last?.[0] ?? null) as { commit_sha: string; started_at: string; finished_at: string } | null;
  if (!done) return { done, touched: new Set<string>() };
  const { data: after, error: e2 } = await of(sb.from("server_sends").select("files"), env).eq("place", place).neq("state", "done")
    .gt("started_at", done.started_at).order("started_at", { ascending: true }).order("id", { ascending: true });
  if (e2) throw new Error(e2.message);
  return { done, touched: new Set(((after ?? []) as { files: FileItem[] }[]).flatMap(r => r.files.map(f => f.p))) };
}

interface Plan {
  commit: string; message: string; committedAt: string | null;
  /** 前回送ったコミット。null なら全部を送る */
  base: string | null; baseAt: string | null;
  /** 前回との違いだけを送れるか（1度も送り切っていない・場所を変えた・前のコミットが読めないときは false） */
  canDiff: boolean; baseLost: boolean;
  files: (FileItem & { added: boolean })[];
  /** GitHub では消えたが、サーバーに残るもの */
  left: string[];
  unsendable: FailedItem[]; excluded: number; needsBuild: boolean;
}

async function makePlan(sb: SupabaseClient, gh: FlowGh, env: ServerEnv, t: TargetRow, head: string, all: boolean): Promise<Plan> {
  const [now, info, before] = await Promise.all([listCommit(gh, head, t.source_dir), gh(`/git/commits/${head}`), sentBefore(sb, env, placeKey(t))]);
  if (!now) throw new ServerError(409, "GitHub から、このブランチのファイルを読めませんでした。時間をおいて、もう一度お試しください。");
  const old = before.done && await listCommit(gh, before.done.commit_sha, t.source_dir);
  const known = [...(old ? [...old.files.keys()] : []), ...before.touched];
  const present = new Set([...now.files.keys(), ...now.unsendable.map(f => f.p)]);
  const diff = !!old && !all;
  const files = [...now.files.values()].filter(f => !diff || old!.files.get(f.p)?.s !== f.s || before.touched.has(f.p))
    .map(f => ({ ...f, added: !!old && !old.files.has(f.p) })).sort((a, b) => (a.p < b.p ? -1 : 1));
  return {
    commit: head, message: String(info?.message ?? "").split("\n")[0].slice(0, 200), committedAt: info?.committer?.date ?? null,
    base: diff ? before.done!.commit_sha : null, baseAt: diff ? before.done!.finished_at : null, canDiff: !!old, baseLost: !!before.done && !old,
    files, left: [...new Set(known)].filter(p => !present.has(p)).sort(), unsendable: now.unsendable, excluded: now.excluded, needsBuild: now.needsBuild,
  };
}

export async function planSend(sb: SupabaseClient, gh: FlowGh, env: ServerEnv, head: string, all: boolean) {
  const t = await needTarget(sb, env);
  const plan = await makePlan(sb, gh, env, t, head, all);
  return { ...plan, files: plan.files.map(f => ({ path: f.p, size: f.b, added: f.added })), to: `${t.host}：${t.remote_dir}` };
}

// ── 送信 ──────────────────────────────────────────────────────

const PROD = "本番のサーバーへ送るには、「本番のサーバーの内容が変わります」にチェックを入れてください。";
const RUNNING = (e: { code?: string } | null) => {
  if (e?.code === "23505") throw new ServerError(409, "この環境へは、ほかの送信が始まっています。終わってから、もう一度お試しください。");
};

/** 送信を始める（ファイルは server-step で送る）。commit … 画面で一覧を見たコミット */
export async function startSend(sb: SupabaseClient, gh: FlowGh, env: ServerEnv, head: string, isProd: boolean, body: any, by: Actor) {
  if (isProd && body.confirmProd !== true) throw new ServerError(400, PROD);
  const t = await needTarget(sb, env);
  if (!t.checked_at || (t.protocol === "sftp" && !t.host_key)) throw new ServerError(409, "先に［接続を確かめる］で、つながることを確かめてください。");
  if (String(body.commit ?? "") !== head) throw new ServerError(409, `一覧を出したあとに、${env.branch} に新しいコミットが入りました。一覧を出し直してください。`);
  await assertIdle(sb, env);
  const plan = await makePlan(sb, gh, env, t, head, body.all === true);
  // 一覧に出したものと違うものを送らない
  if (String(body.base ?? "") !== (plan.base ?? "") || Number(body.count) !== plan.files.length) throw new ServerError(409, "一覧を出したあとに、送る内容が変わりました。一覧を出し直してください。");
  if (!plan.files.length) throw new ServerError(400, "送るファイルがありません。");
  if (plan.files.length > MAX_FILES) throw new ServerError(409, `送るファイルが多すぎます（${MAX_FILES.toLocaleString()} 件まで）。`);
  const { data, error } = await sb.from("server_sends").insert({
    project_id: env.projectId, repo: env.repo, branch: env.branch, place: placeKey(t), commit_sha: head, commit_message: plan.message, base_sha: plan.base,
    files: plan.files.map(({ p, s, b }) => ({ p, s, b })), total: plan.files.length, started_by: by.id, started_by_name: by.name,
  }).select(SUMMARY);
  RUNNING(error);
  if (error) throw new Error(error.message);
  return { send: shownSend((data as SendRow[])[0]) };
}

/** 途中で止まった送信を、残り（送れなかったものと、まだのもの）から続ける */
export async function resumeSend(sb: SupabaseClient, env: ServerEnv, isProd: boolean, body: any) {
  if (isProd && body.confirmProd !== true) throw new ServerError(400, PROD);
  const t = await needTarget(sb, env);
  await assertIdle(sb, env);
  const r = await loadSend(sb, env, body.sendId);
  if (r.state === "done") throw new ServerError(409, "この送信は、もう終わっています。");
  if ((await recentSends(sb, env, 1))[0]?.id !== r.id) throw new ServerError(409, "このあとに、別の送信があります。続きからは送れないので、新しく送り直してください。");
  if (r.place !== placeKey(t)) throw new ServerError(409, "接続先が変わっているので、続きからは送れません。新しく送り直してください。");
  const ng = new Set(r.failed.map(f => f.p));
  const past = r.files.slice(0, r.processed);
  const sent = past.filter(f => !ng.has(f.p));
  const files = [...sent, ...past.filter(f => ng.has(f.p)), ...r.files.slice(r.processed)];
  const { data, error } = await sb.from("server_sends").update({
    state: "running", files, processed: sent.length, failed: [], message: null, finished_at: null, step_token: null, beat_at: new Date().toISOString(),
  }).eq("id", r.id).eq("beat_at", r.beat_at).select(SUMMARY);
  RUNNING(error);
  if (error) throw new Error(error.message);
  if (!data?.length) throw new ServerError(409, "ほかの人が、この送信を続けています。画面を読み直してください。");
  return { send: shownSend((data as SendRow[])[0]) };
}

export async function stopSend(sb: SupabaseClient, env: ServerEnv, id: unknown, by: Actor) {
  const r = await loadSend(sb, env, id);
  const { error } = await sb.from("server_sends").update({ state: "stopped", finished_at: new Date().toISOString(), message: `${by.name || "利用者"}さんが止めました。` })
    .eq("id", r.id).eq("state", "running");
  if (error) throw new Error(error.message);
  return { send: shownSend(await loadSend(sb, env, id)) };
}

const within = <T>(p: Promise<T>, ms: number): Promise<T> => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<never>((_, no) => { timer = setTimeout(() => no(new ConnError("file", "時間内に送れませんでした")), ms); })]).finally(() => clearTimeout(timer));
};

async function readBlob(gh: FlowGh, f: FileItem): Promise<Buffer> {
  let blob: any;
  try { blob = await gh(`/git/blobs/${f.s}`); } catch { throw new ConnError("file", "GitHub から、ファイルの中身を読めませんでした"); }
  const data = Buffer.from(String(blob?.content ?? ""), "base64");
  if (data.length !== f.b) throw new ConnError("file", "GitHub から、ファイルの中身を読めませんでした");
  if (f.b < 1024 && data.toString("latin1").startsWith("version https://git-lfs.github.com/")) throw new ConnError("file", "Git LFS で管理しているファイルなので、中身を読めません");
  return data;
}

/** 続きを、決まった時間だけ送る。終わっていなければ、画面がもう一度呼ぶ */
export async function stepSend(sb: SupabaseClient, gh: FlowGh, env: ServerEnv, id: unknown, peek: boolean) {
  const r = await loadSend(sb, env, id);
  // peek … 送らずに、今の件数だけを返す
  if (r.state !== "running" || peek) return { send: shownSend(r) };
  // ほかの呼び出しが送っている最中（別のタブなど）。進み具合だけを返す
  if (r.step_token && !isStale(r)) return { send: shownSend(r), busy: true };

  const token = crypto.randomUUID();
  const claim = sb.from("server_sends").update({ step_token: token, beat_at: new Date().toISOString() }).eq("id", r.id).eq("state", "running").eq("beat_at", r.beat_at);
  const { data: mine, error } = await (r.step_token ? claim.eq("step_token", r.step_token) : claim.is("step_token", null)).select("id");
  if (error) throw new Error(error.message);
  if (!mine?.length) return { send: shownSend(await loadSend(sb, env, id)), busy: true };

  let processed = r.processed;
  const failed = [...r.failed];
  /** 進み具合を残す。止められていたら false */
  const save = async (patch: Record<string, unknown> = {}) => {
    const { data, error: e } = await sb.from("server_sends").update({ processed, failed, beat_at: new Date().toISOString(), ...patch })
      .eq("id", r.id).eq("step_token", token).eq("state", "running").select("id");
    if (e) throw new Error(e.message);
    return !!data?.length;
  };

  const until = Date.now() + STEP_MS;
  let dir: RemoteDir | null = null;
  let patch: Record<string, unknown> = {};
  try {
    const t = await loadTarget(sb, env);
    if (!t || placeKey(t) !== r.place) throw new ServerError(409, "送っている途中に接続先が変わったので、止めました。");
    dir = await RemoteDir.open(connInfo(t), t.remote_dir);
    while (processed < r.files.length && Date.now() < until) {
      const batch = r.files.slice(processed, processed + dir.parallel);
      const results = await Promise.allSettled(batch.map(f => within((async () => dir!.put(f.p, await readBlob(gh, f)))(), FILE_MS)));
      // 切れたときは、このまとまりは送れていないものとして、次に送り直す
      if (!dir.alive) throw new ConnError("connect", "送っている途中で、サーバーとの接続が切れました。");
      const late = results.some(x => x.status === "rejected" && x.reason instanceof ConnError && x.reason.message === "時間内に送れませんでした");
      results.forEach((x, i) => {
        if (x.status === "rejected") failed.push({ p: batch[i].p, why: x.reason instanceof ConnError ? x.reason.message : "送れませんでした" });
      });
      processed += batch.length;
      if (failed.length >= MAX_FAILED && processed < r.files.length) throw new ServerError(409, `送れないファイルが ${failed.length}件になったので、止めました。書き込む権限と、容量の空きを確かめてください。`);
      if (!await save()) break;
      if (late) break;
    }
    if (processed >= r.files.length) {
      patch = { state: failed.length ? "failed" : "done", finished_at: new Date().toISOString(), message: failed.length ? `${failed.length}件のファイルを送れませんでした。` : null };
    }
  } catch (e) {
    const known = e instanceof ConnError || e instanceof ServerError;
    if (!known) console.error("[server deploy]", (e as Error)?.name);
    const message = e instanceof ConnError && e.kind === "key" ? "サーバーの鍵が、前に確かめたものと変わっています。送らずに止めました。［接続を確かめる］で、新しい鍵を確かめてください。"
      : known ? (e as Error).message : "送っている途中でエラーになりました。残りから続けてください。";
    patch = { state: "failed", finished_at: new Date().toISOString(), message };
  } finally {
    dir?.close();
  }
  await save(patch);
  // 画面で止められていても、後片付けが終わったことを残す
  const { error: e3 } = await sb.from("server_sends").update({ step_token: null, processed, failed }).eq("id", r.id).eq("step_token", token);
  if (e3) throw new Error(e3.message);
  return { send: shownSend(await loadSend(sb, env, id)) };
}
