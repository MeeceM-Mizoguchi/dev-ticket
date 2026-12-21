// ============================================================
// 環境ごとにつなぐ DB（ENHA2-063-5）。接続先の登録と、Vercel の環境変数の切り替え。
//
// ★ 登録した値を外に出さない ★
//   応答・ログ・エラー文に入れない。画面に返すのは、名前と環境変数の名前だけ。
// ★ 本番には触らない ★
//   設定するのは「preview（確認用）」で、かつ「そのブランチだけ」の環境変数に限る。
//
// 表は supabase/add_vercel_db_targets_ENHA2-063.sql。SQL を当てる前は loadEnvDbs が null を返し、画面は入口を出さない。
// 失敗は DbError（HTTP の番号つき）か VercelError。
//
// 接続先には、SQL を流すための接続文字列も登録できる（KAIZEN202612-054。supabase/add_db_sql_runs_KAIZEN202612-054.sql）。
// 環境変数とは別に暗号化して持ち、Vercel には設定しない。実行の記録は sqlRuns.ts。
//
// Vercel の環境変数を持たない、SQL を流すためだけの接続先も登録できる（KAIZEN202612-060。環境変数は空の組を暗号化して持つ）。
// そうした接続先は、Vercel の「つなぐ DB」には選べない。DB の種類（kind）と、環境ごとの設定は dbSettings.ts。
//
// 外からつなげない AWS の DB には、AWS の中の中継役を通してつなげる（KAIZEN202612-061。supabase/add_db_relay_KAIZEN202612-061.sql）。
// relay_setup に、入力した値（パスワードは入れない）・手順の進み具合・中継役の URL を、relay_cipher に、署名の秘密の値（暗号化）を持つ。
// relay_setup が null なら直接つなぐ。中継役は sqlRelay.ts。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptSecret, encryptSecret } from "./secretBox.js";
import { dbKeyOf, kindOfHost, kindProblem, parseDbKind, parseSqlUrl, SqlConnError, supabaseRefsIn, type DbKind } from "./sqlConn.js";
import { newRelaySecret, normalizeRelayUrl, parseRelayInput, relayNameOf, relaySqlUrl, relayTemplate, relayUrlProblem, type RelayInput, type RelayRef, type RelaySetup } from "./sqlRelay.js";
import { callSaved, isMissingTable, projectPath, readProjectNow, VercelError, type VercelLink } from "./vercel.js";

export class DbError extends Error {
  constructor(readonly status: number, message: string, readonly payload?: Record<string, unknown>) { super(message); }
}
const NOT_READY = "つなぐ DB を選ぶ準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。";

const NAME_MAX = 50, VARS_MAX = 30, VAR_NAME_MAX = 100, VALUE_MAX = 10_000;
/** 切り替えの途中で止まったままになったとき、次の切り替えを受け付けるまでの時間 */
const STUCK_MS = 2 * 60_000;
/** これより長く「実行中」のままの SQL は、途中で止まったものとする（関数の時間の上限 60 秒より長くする） */
export const SQL_RUN_STALE_MS = 90_000;

type Vars = Record<string, string>;
const names = (v: Vars) => Object.keys(v);
export type Place = { organizationId: string; repo: string };
export const at = (q: any, p: Place) => q.eq("organization_id", p.organizationId).eq("repo", p.repo);
export const check = (error: { code?: string; message: string } | null) => {
  if (!error) return;
  if (isMissingTable(error)) throw new DbError(409, NOT_READY);
  throw new Error(error.message);
};

export type EnvDbState = "applying" | "deploying" | "ready" | "failed";
/** 画面に返す、環境ごとのつなぎ先。値は入れない */
export interface EnvDb {
  targetId: string | null; name: string | null; isProduction: boolean; state: EnvDbState; message: string | null;
  /** 切り替えたあとに、登録した値が変わった（切り替え直すまで反映されない） */
  stale: boolean;
  by: string | null; at: string;
}

function toEnvDb(row: any, t: any): EnvDb {
  // 処理が途中で落ちて「設定中」のまま残ったものは、失敗として出す（もう一度切り替えられる）
  const stuck = row.state === "applying" && Date.now() - new Date(row.changed_at).getTime() > STUCK_MS;
  return {
    targetId: row.target_id ?? null, name: t?.name ?? null, isProduction: !!t?.is_production,
    state: stuck ? "failed" : row.state,
    message: stuck ? "切り替えが途中で止まりました。どこまで変わったかを確かめられないので、もう一度切り替えてください。" : row.message ?? null,
    stale: !!t && row.state !== "applying" && Number(row.target_version) !== Number(t.version), by: row.changed_by_name ?? null, at: row.changed_at,
  };
}

/** 環境（ブランチ）→ つなぎ先。表がまだ無ければ null。ブランチ管理を開くたびに読むので、読めなくても止めない */
export async function loadEnvDbs(sb: SupabaseClient, link: VercelLink): Promise<Record<string, EnvDb> | null> {
  const [rows, targets] = await Promise.all([
    at(sb.from("vercel_env_dbs").select("branch, vercel_project_id, target_id, target_version, state, message, changed_by_name, changed_at"), link),
    at(sb.from("vercel_db_targets").select("id, name, is_production, version"), link),
  ]);
  const error = rows.error ?? targets.error;
  if (error) {
    if (!isMissingTable(error)) console.error("[vercel db] load", error.message);
    return null;
  }
  const byId = new Map(((targets.data ?? []) as any[]).map(t => [String(t.id), t]));
  return Object.fromEntries(((rows.data ?? []) as any[]).filter(r => r.vercel_project_id === link.projectId)
    .map(r => [String(r.branch), toEnvDb(r, byId.get(String(r.target_id)))]));
}

// ── 接続先の登録 ──────────────────────────────────────────────

const SQL_NOT_READY = "SQL を自動で流す準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。";
const READY_TTL_MS = 60_000;
let sqlReadyCache: { at: number; ok: boolean } | null = null;

/** SQL を流すための列と表があるか（SQL を当てる前は false）。当てたあと、この時間のうちに切り替わる */
export async function sqlReady(sb: SupabaseClient): Promise<boolean> {
  if (sqlReadyCache && Date.now() - sqlReadyCache.at < READY_TTL_MS) return sqlReadyCache.ok;
  const { error } = await sb.from("vercel_db_sql_runs").select("id").limit(1);
  if (error && !isMissingTable(error)) return sqlReadyCache?.ok ?? false;
  sqlReadyCache = { at: Date.now(), ok: !error };
  return !error;
}
export async function needSql(sb: SupabaseClient) {
  if (!await sqlReady(sb)) throw new DbError(409, SQL_NOT_READY);
}

let settingsCache: { at: number; ok: boolean } | null = null;
/** 環境ごとの設定の表（db_sql_envs）と、接続先の種類の列があるか（KAIZEN202612-060。SQL を当てる前は false） */
export async function dbSettingsReady(sb: SupabaseClient): Promise<boolean> {
  if (settingsCache && Date.now() - settingsCache.at < READY_TTL_MS) return settingsCache.ok;
  const { error } = await sb.from("db_sql_envs").select("branch").limit(1);
  if (error && !isMissingTable(error)) return settingsCache?.ok ?? false;
  settingsCache = { at: Date.now(), ok: !error };
  return !error;
}

/** その接続先を、SQL を流す先に選んでいる環境（db_sql_envs） */
const RELAY_NOT_READY = "中継役を通す準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。";
let relayCache: { at: number; ok: boolean } | null = null;
/** 列が無い（SQL を当てる前） */
const isMissingColumn = (e: { code?: string } | null) => !!e && (e.code === "42703" || e.code === "PGRST204" || isMissingTable(e));
/** 中継役の列があるか（KAIZEN202612-061。SQL を当てる前は false） */
export async function relayReady(sb: SupabaseClient): Promise<boolean> {
  if (relayCache && Date.now() - relayCache.at < READY_TTL_MS) return relayCache.ok;
  const { error } = await sb.from("vercel_db_targets").select("relay_setup").limit(1);
  if (error && !isMissingColumn(error)) return relayCache?.ok ?? false;
  relayCache = { at: Date.now(), ok: !error };
  return !error;
}

export async function sqlEnvsUsing(sb: SupabaseClient, p: Place, id: string): Promise<string[]> {
  if (!await dbSettingsReady(sb)) return [];
  const { data, error } = await at(sb.from("db_sql_envs").select("branch"), p).eq("target_id", id).order("branch", { ascending: true });
  check(error);
  return ((data ?? []) as any[]).map(r => String(r.branch));
}

export interface DbTarget {
  id: string; name: string; isProduction: boolean; varNames: string[]; updatedBy: string | null; updatedAt: string;
  /** この接続先を選んでいる環境（Vercel の「つなぐ DB」） */
  usedBy: string[];
  /** この接続先を、SQL を流す先に選んでいる環境（インフラの「データベース」。KAIZEN202612-060） */
  sqlUsedBy: string[];
  /** DB の種類。この列を足す前に登録したものは null */
  kind: DbKind | null;
  /** SQL を流すための接続文字列（値は返さない）。準備がまだなら無い */
  sql?: { registered: boolean; checkedAt: string | null; checkedBy: string | null };
  /** 中継役の設定（KAIZEN202612-061。パスワードと秘密の値は返さない）。直接つなぐなら null、準備がまだなら無い。name … AWS の関数とスタックの名前 */
  relay?: (RelaySetup & { name: string }) | null;
}

export async function listTargets(sb: SupabaseClient, p: Place): Promise<DbTarget[]> {
  const [sql, settings, relay] = await Promise.all([sqlReady(sb), dbSettingsReady(sb), relayReady(sb)]);
  const [targets, envs, sqlEnvs] = await Promise.all([
    at(sb.from("vercel_db_targets").select(`id, name, is_production, var_names, updated_by_name, updated_at${sql ? ", sql_cipher, sql_checked_at, sql_checked_by_name" : ""}${settings ? ", kind" : ""}${relay ? ", relay_setup" : ""}`), p)
      .order("created_at", { ascending: true }).order("id", { ascending: true }),
    at(sb.from("vercel_env_dbs").select("branch, target_id"), p).order("branch", { ascending: true }),
    settings ? at(sb.from("db_sql_envs").select("branch, target_id"), p).order("branch", { ascending: true }) : Promise.resolve({ data: [] as any[], error: null }),
  ]);
  check(targets.error); check(envs.error); check(sqlEnvs.error);
  return ((targets.data ?? []) as any[]).map(t => ({
    id: String(t.id), name: t.name, isProduction: !!t.is_production, varNames: t.var_names ?? [],
    updatedBy: t.updated_by_name ?? null, updatedAt: t.updated_at,
    usedBy: ((envs.data ?? []) as any[]).filter(e => e.target_id === t.id).map(e => String(e.branch)),
    sqlUsedBy: ((sqlEnvs.data ?? []) as any[]).filter(e => e.target_id === t.id).map(e => String(e.branch)),
    kind: parseDbKind(t.kind),
    ...(sql ? { sql: { registered: !!t.sql_cipher, checkedAt: t.sql_checked_at ?? null, checkedBy: t.sql_checked_by_name ?? null } } : {}),
    ...(relay ? { relay: t.relay_setup ? { ...(t.relay_setup as RelaySetup), name: relayNameOf(String(t.id)) } : null } : {}),
  }));
}

export async function findTarget(sb: SupabaseClient, p: Place, id: string): Promise<any> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) throw new DbError(400, "接続先の指定が不正です。");
  const [sqlOk, relay] = await Promise.all([sqlReady(sb), relayReady(sb)]);
  const sql = sqlOk ? ", sql_cipher, sql_db_key, sql_since, sql_checked_at" : "";
  const { data, error } = await at(sb.from("vercel_db_targets").select(`id, name, is_production, vars_cipher, version${sql}${relay ? ", relay_setup, relay_cipher" : ""}`), p).eq("id", id).maybeSingle();
  check(error);
  if (!data) throw new DbError(404, "接続先が見つかりません。ほかの人が削除した可能性があります。画面を読み直してください。");
  return data;
}

function varsOf(target: any): Vars | null {
  const text = decryptSecret(target.vars_cipher, "vercel-db");
  try { return text ? JSON.parse(text) as Vars : null; } catch { return null; }
}

/** 登録してある、SQL 用の接続文字列。無ければ空、復号できなければ止める。応答・ログに入れないこと */
export function sqlUrlOf(target: any): string {
  if (!target.sql_cipher) return "";
  const url = decryptSecret(target.sql_cipher, "db-sql");
  if (!url) throw new DbError(409, `「${target.name}」の接続文字列を読めなくなっています。接続先を編集して、接続文字列を入れ直してください。`);
  return url;
}

/** 中継役の設定が途中（中継役の URL がまだ無い）なら、その理由。直接つなぐ接続先・設定が済んだものは null（KAIZEN202612-061） */
export const relayUnfinished = (t: any): string | null => (t?.relay_setup && !t.relay_setup.url
  ? `「${t.name}」は、中継役の設定がまだ終わっていません（中継役の URL が登録されていません）。接続先を編集して、続きから進めてください。` : null);

/** 中継役を通す接続先なら、呼ぶときに要るもの（秘密の値を含む。応答・ログに入れないこと）。直接つなぐなら null */
export function relayOf(target: any): RelayRef | null {
  const s = target?.relay_setup as RelaySetup | null | undefined;
  if (!s) return null;
  const unfinished = relayUnfinished(target);
  if (unfinished) throw new DbError(409, unfinished);
  const secret = decryptSecret(target.relay_cipher ?? null, "db-relay");
  if (!secret) throw new DbError(409, `「${target.name}」の中継役の秘密の値を読めなくなっています。接続先を編集して、設定ファイルを作り直し、AWS でスタックを更新してください。`);
  return { url: s.url!, secret };
}

/** 中継役の設定ファイル（CloudFormation）。DB のパスワードは入れない */
export function relayTemplateOf(target: any): { fileName: string; name: string; text: string } {
  const s = target?.relay_setup as RelaySetup | null | undefined;
  if (!s) throw new DbError(409, "この接続先は、中継役を通す設定ではありません。画面を読み直してください。");
  const secret = decryptSecret(target.relay_cipher ?? null, "db-relay");
  if (!secret) throw new DbError(409, `「${target.name}」の中継役の秘密の値を読めなくなっています。接続先を編集して、保存し直してください。`);
  const name = relayNameOf(String(target.id));
  return { fileName: `${name}.json`, name, text: relayTemplate(s, secret, String(target.id)) };
}

/** 設定ファイルに書く値（変わったら、AWS のスタックを更新し直す） */
const stackValues = (s: RelayInput) => JSON.stringify([s.region, s.vpcId, [...s.subnetIds].sort(), s.securityGroupId, s.host, s.port]);

/**
 * 中継役の分の、書き換える列と、中継役に渡す接続文字列（KAIZEN202612-061）。conn が無ければ何も変えない。
 * パスワードが空なら、登録してある接続文字列のパスワードを使う（画面には返さないため）。
 * 設定ファイルに書く値が変わったら、手順を「設定ファイルを作った」に戻す（AWS のスタックを更新し直すため）
 */
async function relayColumns(sb: SupabaseClient, old: any, body: any): Promise<{ row: Record<string, unknown>; sqlUrl: string | null }> {
  const conn = body?.conn;
  if (conn !== "relay" && conn !== "direct") return { row: {}, sqlUrl: null };
  const ready = await relayReady(sb);
  if (conn === "direct") return { row: ready && old?.relay_setup ? { relay_setup: null, relay_cipher: null } : {}, sqlUrl: null };
  if (!ready) throw new DbError(409, RELAY_NOT_READY);
  let input: RelayInput;
  try {
    input = parseRelayInput(body?.relay);
  } catch (e) {
    throw e instanceof SqlConnError ? new DbError(400, e.message) : e;
  }
  let password = String(body?.sqlPassword ?? "");
  if (!password && old?.sql_cipher) {
    const url = decryptSecret(old.sql_cipher, "db-sql");
    try { password = url ? parseSqlUrl(url).password : ""; } catch { password = ""; }
    if (!password) throw new DbError(400, "保存してあるパスワードを読めなくなっています。パスワードを入れ直してください。");
  }
  if (!password) throw new DbError(400, "DB のパスワードを入力してください。");
  if (password.length > 500) throw new DbError(400, "パスワードが長すぎます。");
  const prev = (old?.relay_setup ?? null) as RelaySetup | null;
  const same = !!prev && stackValues(prev) === stackValues(input);
  const setup: RelaySetup = { ...input, step: same ? prev!.step : 3, url: prev && prev.region === input.region ? prev.url : null };
  // 秘密の値は、一度作ったら変えない（変えると、作成した中継役が依頼を断るようになる）
  const keep = !!old?.relay_cipher && !!decryptSecret(old.relay_cipher, "db-relay");
  return { row: { relay_setup: setup, ...(keep ? {} : { relay_cipher: encryptSecret(newRelaySecret(), "db-relay") }) }, sqlUrl: relaySqlUrl(input, password) };
}

/**
 * 中継役の手順を進める（戻さない。KAIZEN202612-061）。url を渡したら、中継役の URL を保存する。
 * URL が変わったら、つながるかを確かめ直すまで「AWS で作成した」にする
 */
export async function saveRelayStep(sb: SupabaseClient, p: Place, id: string, patch: { step?: 4 | 5; url?: string }): Promise<RelaySetup> {
  const t = await findTarget(sb, p, id);
  const s = t.relay_setup as RelaySetup | null | undefined;
  if (!s) throw new DbError(409, "この接続先は、中継役を通す設定ではありません。画面を読み直してください。");
  let url = s.url;
  if (patch.url !== undefined) {
    const problem = relayUrlProblem(patch.url, s.region);
    if (problem) throw new DbError(400, problem);
    url = normalizeRelayUrl(patch.url);
  }
  const step = (url !== s.url ? 4 : Math.max(s.step, patch.step ?? (url ? 4 : s.step))) as RelaySetup["step"];
  const next: RelaySetup = { ...s, url, step };
  const { error } = await at(sb.from("vercel_db_targets").update({ relay_setup: next }), p).eq("id", id);
  check(error);
  return next;
}

/** 本番の環境で SQL を流す先に選ばれている接続先か */
async function isSqlProd(sb: SupabaseClient, p: Place, id: string): Promise<boolean> {
  const { data, error } = await at(sb.from("vercel_links").select("sql_prod_target_id"), p).maybeSingle();
  check(error);
  return (data as any)?.sql_prod_target_id === id;
}

/**
 * SQL 用の接続文字列の分の、書き換える列。接続文字列が空なら登録してあるものを使う（sqlRemove なら登録を消す）。
 * reset … 別の DB になったので、前の DB の実行の記録を引き継がない
 */
async function sqlColumns(sb: SupabaseClient, p: Place, old: any, body: any, vars: Vars): Promise<{ row: Record<string, unknown>; reset: boolean; has: boolean }> {
  const raw = String(body?.sqlUrl ?? "").trim(), remove = body?.sqlRemove === true;
  if (!await sqlReady(sb)) {
    if (raw || remove) throw new DbError(409, SQL_NOT_READY);
    return { row: {}, reset: false, has: false };
  }
  // 種類（KAIZEN202612-060）。選んでいなければ、接続文字列のホスト名から決める
  const settings = await dbSettingsReady(sb);
  const chosen = settings ? parseDbKind(body?.kind) : null;
  if (settings && body?.kind !== undefined && body?.kind !== null && body?.kind !== "" && !chosen) throw new DbError(400, "DB の種類の指定が不正です。");
  if (old && !body?.isProduction && old.is_production && await isSqlProd(sb, p, String(old.id))) {
    throw new DbError(409, "この接続先は「SQLを流す本番DB」に選ばれているので、「本番の DB」の印を外せません。先に、インフラの本番の環境で、別の接続先を選んでください。");
  }
  if (remove && !raw) {
    return old?.sql_cipher
      ? { row: { sql_cipher: null, sql_db_key: null, sql_since: null, sql_checked_at: null, sql_checked_by_name: null, ...(settings ? { kind: chosen } : {}) }, reset: true, has: false }
      : { row: {}, reset: false, has: false };
  }
  const url = raw || (old?.sql_cipher ? decryptSecret(old.sql_cipher, "db-sql") ?? "" : "");
  if (!url) return { row: settings && chosen ? { kind: chosen } : {}, reset: false, has: false };

  let key: string, ref: string | null, kind: DbKind;
  try {
    const t = parseSqlUrl(url);
    key = dbKeyOf(t); ref = t.supabaseRef;
    const bad = chosen && kindProblem(chosen, t);
    if (bad) throw new SqlConnError("format", bad);
    kind = chosen ?? kindOfHost(t.host);
  } catch (e) {
    throw e instanceof SqlConnError ? new DbError(400, e.message) : e;
  }
  const kindRow = settings ? { kind } : {};
  const refs = supabaseRefsIn(Object.values(vars));
  if (ref && refs.length && !refs.includes(ref)) {
    throw new DbError(409, "接続文字列の Supabase のプロジェクトが、環境変数の Supabase の URL のプロジェクトと違います。画面が見ている DB と違う DB に SQL を流してしまうので、保存していません。同じプロジェクトの接続文字列を貼ってください。");
  }
  if (!raw) return { row: kindRow, reset: false, has: true };
  const { data: same, error } = await at(sb.from("vercel_db_targets").select("id, name"), p).eq("sql_db_key", key)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  check(error);
  const other = ((same ?? []) as any[]).find(t => t.id !== old?.id);
  if (other) throw new DbError(409, `この接続文字列は、登録してある「${other.name}」と同じ DB です。同じ DB は、1つのリポジトリに1つだけ登録できます。`);
  const cipher = encryptSecret(raw, "db-sql");
  // パスワードやつなぎ方だけが変わったときは、同じ DB なので記録をそのまま使う
  if (old?.sql_db_key === key) return { row: { sql_cipher: cipher, ...kindRow }, reset: false, has: true };
  return { row: { sql_cipher: cipher, sql_db_key: key, sql_since: new Date().toISOString(), sql_checked_at: null, sql_checked_by_name: null, ...kindRow }, reset: !!old?.sql_db_key, has: true };
}

/**
 * 接続先を登録・編集する。id が無ければ新しく登録する。
 * 編集で値が空の変数・接続文字列は、登録してある値をそのまま使う（画面には値を返さないため）
 */
export async function saveTarget(sb: SupabaseClient, p: Place, by: string, body: any): Promise<string> {
  const name = String(body?.name ?? "").trim();
  if (!name) throw new DbError(400, "接続先の名前を入力してください。");
  if (name.length > NAME_MAX) throw new DbError(400, `接続先の名前は ${NAME_MAX} 文字までです。`);
  const id = String(body?.id ?? "");
  const old = id ? await findTarget(sb, p, id) : null;
  // 中継役を通すときは、入力した値から接続文字列を作る（KAIZEN202612-061）
  const relay = await relayColumns(sb, old, body);
  if (relay.sqlUrl) body = { ...body, sqlUrl: relay.sqlUrl, kind: "aws", sqlRemove: false };
  const oldVars = old ? varsOf(old) : {};

  // 名前も値も空の行は、無いものとする（SQL を流すためだけの接続先では、環境変数は要らない。KAIZEN202612-060）
  const raw = (Array.isArray(body?.vars) ? body.vars as any[] : []).filter(v => String(v?.name ?? "").trim() || String(v?.value ?? "").trim());
  if (raw.length > VARS_MAX) throw new DbError(400, `環境変数は ${VARS_MAX} 個までです。`);
  const vars: Vars = {};
  for (const v of raw) {
    const key = String(v?.name ?? "").trim();
    if (!/^[A-Za-z][A-Za-z0-9_]*$/.test(key) || key.length > VAR_NAME_MAX) {
      throw new DbError(400, `環境変数の名前「${key.slice(0, VAR_NAME_MAX)}」は使えません。英字で始め、英数字と _ だけで入力してください。`);
    }
    if (/^(VERCEL|NOW)_/i.test(key)) throw new DbError(400, `「${key}」は、Vercel が使う名前なので登録できません。`);
    if (key in vars) throw new DbError(400, `環境変数の名前「${key}」が2つあります。`);
    const value = String(v?.value ?? "").trim() || (oldVars ?? {})[key];
    if (!value) {
      throw new DbError(400, oldVars ? `「${key}」の値を入力してください。` : "保存してある値を読めなくなっています。すべての値を入れ直してください。");
    }
    if (value.length > VALUE_MAX) throw new DbError(400, `「${key}」の値が長すぎます。`);
    vars[key] = value;
  }

  const sql = await sqlColumns(sb, p, old, body, vars);
  if (!names(vars).length) {
    if (!sql.has) throw new DbError(400, "環境変数か、SQL を流すための接続文字列の、どちらかを入力してください。");
    const used = old ? (await at(sb.from("vercel_env_dbs").select("branch"), p).eq("target_id", id)).data ?? [] : [];
    if (used.length) throw new DbError(409, `この接続先は ${(used as any[]).map(u => u.branch).join("・")} の「つなぐ DB」で使っているので、環境変数を空にはできません。`);
  }
  if (sql.reset) {
    const { data: running, error } = await sb.from("vercel_db_sql_runs").select("run_at").eq("target_id", id).eq("state", "running").limit(1);
    check(error);
    if ((running as any[])?.some(r => Date.now() - new Date(r.run_at).getTime() < SQL_RUN_STALE_MS)) {
      throw new DbError(409, "今、この接続先に SQL を流している途中です。終わってから、もう一度お試しください。");
    }
  }
  const same = !!oldVars && !!old && JSON.stringify(Object.entries(vars).sort()) === JSON.stringify(Object.entries(oldVars).sort());
  const row = {
    name, is_production: body?.isProduction === true, var_names: Object.keys(vars), updated_by_name: by, updated_at: new Date().toISOString(),
    ...(same ? {} : { vars_cipher: encryptSecret(JSON.stringify(vars), "vercel-db"), version: Number(old?.version ?? 0) + 1 }),
    ...sql.row,
    ...relay.row,
  };
  const { data, error } = old
    ? await at(sb.from("vercel_db_targets").update(row), p).eq("id", id).select("id")
    : await sb.from("vercel_db_targets").insert({ ...row, organization_id: p.organizationId, repo: p.repo }).select("id");
  if (error?.code === "23505") {
    throw new DbError(409, /sql_db_key/.test(error.message) ? "同じ DB の接続文字列が、別の接続先にもう登録されています。画面を読み直してください。" : `「${name}」という名前の接続先は、もう登録されています。`);
  }
  check(error);
  if (!data?.length) throw new DbError(404, "接続先が見つかりません。画面を読み直してください。");
  // 前の DB の記録を消す。消せなくても、sql_since より前の記録は使わない
  if (sql.reset) {
    const { error: e } = await sb.from("vercel_db_sql_runs").delete().eq("target_id", id);
    if (e) console.error("[vercel db] sql runs", e.message);
  }
  return String((data as any[])[0].id);
}

export async function deleteTarget(sb: SupabaseClient, p: Place, id: string): Promise<string> {
  const target = await findTarget(sb, p, id);
  const listed = (await listTargets(sb, p)).find(t => t.id === String(target.id));
  const used = Array.from(new Set([...listed?.usedBy ?? [], ...listed?.sqlUsedBy ?? []]));
  const inUse = (names: string[]) => new DbError(409, `この接続先は ${names.join("・") || "環境"} で使っています。先に、その環境のつなぎ先を変えてください。`);
  if (used.length) throw inUse(used);
  if (await sqlReady(sb) && await isSqlProd(sb, p, id)) {
    throw new DbError(409, "この接続先は「SQLを流す本番DB」に選ばれています。先に、インフラの本番の環境で、別の接続先を選んでください。");
  }
  const { error } = await at(sb.from("vercel_db_targets").delete(), p).eq("id", id);
  if (error?.code === "23503") throw inUse([]);
  check(error);
  return String(target.name);
}

// ── 切り替え ──────────────────────────────────────────────────

interface Applied { id: string; key: string }
const listOf = (v: unknown): any[] => (Array.isArray(v) ? v : v ? [v] : []);

/**
 * 環境（本番ではないブランチ）のつなぎ先を変える。
 *   ① そのブランチだけの環境変数を Vercel に設定する ② 前の接続先だけにあった変数を消す ③ デプロイし直す
 * targetId が空なら、設定した変数を消して Vercel の設定のままに戻す。
 * デプロイが終わるのは待たない（進み具合は refreshEnvDb で読む）。
 * 途中で失敗したら、どこまで変わったかを message に残して state を failed にする。
 * checkOnly … 切り替えられるかを確かめるだけで、何も変えない（null を返す）。先に SQL を流すとき
 */
export async function applyEnvDb(
  sb: SupabaseClient, link: VercelLink, by: string,
  p: { branch: string; targetId: string; confirmProduction: boolean; overwrite: boolean; checkOnly?: boolean },
): Promise<EnvDb | null> {
  const { project, prod } = await readProjectNow(sb, link);
  if (!prod.branch) throw new DbError(409, "Vercel から、本番のブランチを読めませんでした。本番を変えてしまわないように止めました。");
  if (p.branch === prod.branch || p.branch === prod.live) {
    throw new DbError(400, `「${p.branch}」は本番のブランチなので、つなぐ DB をここでは変えられません。`);
  }
  const target = p.targetId ? await findTarget(sb, link, p.targetId) : null;
  const vars = target ? varsOf(target) : {};
  if (!vars) throw new DbError(409, "登録してある値を読めなくなっています。接続先を編集して、値をすべて入れ直してください。");
  if (target && !Object.keys(vars).length) {
    throw new DbError(400, `「${target.name}」には環境変数が登録されていないので、つなぐ DB には選べません（SQL を流す DB としてだけ使えます）。`);
  }
  if (target?.is_production && !p.confirmProduction) {
    throw new DbError(409, "本番の DB です。この環境での操作で、本番のデータが変わります。確かめてから、もう一度実行してください。", { needsProductionConfirm: true });
  }

  const { data: before, error } = await at(sb.from("vercel_env_dbs").select("vercel_project_id, target_id, applied, state, changed_at"), link).eq("branch", p.branch).maybeSingle();
  check(error);
  const b = before as any;
  // 別の Vercel のプロジェクトに結びつけ直したあとは、前のプロジェクトに設定したものを引き継がない
  const prev: Applied[] = b?.vercel_project_id === link.projectId ? b.applied ?? [] : [];
  const branchEnvs = async () => listOf((await callSaved(sb, link.conn, `${projectPath(link)}/env`))?.envs)
    .filter(e => e?.gitBranch === p.branch && listOf(e?.target).includes("preview"));
  const existing = await branchEnvs();
  const others = existing.filter(e => e.key in vars && !prev.some(x => x.id === e.id)).map(e => String(e.key));
  if (others.length && !p.overwrite) {
    throw new DbError(409, `${p.branch} には、Vercel の画面で設定した ${others.join("・")} があります。切り替えると上書きされ、元の値には戻せません。`, { needsOverwrite: others });
  }

  // 同時に2人が切り替えないよう、行を取ってから進める（読んだときから変わっていれば、ほかの人が先に始めている）
  const claim = { state: "applying", message: null, vercel_project_id: link.projectId, applied: prev, changed_by_name: by, changed_at: new Date().toISOString() };
  const working = b?.state === "applying" && Date.now() - new Date(b.changed_at).getTime() <= STUCK_MS;
  if (p.checkOnly && !working) return null;
  const { data: got, error: claimError } = working ? { data: null, error: null }
    : b ? await at(sb.from("vercel_env_dbs").update(claim), link).eq("branch", p.branch).eq("changed_at", b.changed_at).select("branch")
    : await sb.from("vercel_env_dbs").insert({ ...claim, organization_id: link.organizationId, repo: link.repo, branch: p.branch }).select("branch");
  if (claimError?.code !== "23505") check(claimError);
  if (!got?.length) throw new DbError(409, "ほかの人が、この環境のつなぎ先を切り替えている途中です。少し待ってから、もう一度お試しください。");

  let applied = prev;
  const save = async (patch: Record<string, unknown>): Promise<EnvDb> => {
    const row = { target_id: target?.id ?? null, target_version: target?.version ?? null, applied, changed_at: new Date().toISOString(), ...patch };
    const { error: e } = await at(sb.from("vercel_env_dbs").update(row), link).eq("branch", p.branch);
    check(e);
    return toEnvDb({ ...row, changed_by_name: by }, target);
  };
  const reason = (e: unknown) => (e instanceof VercelError ? e.message : "処理に失敗しました。");
  const fail = async (message: string) => {
    // 途中まで変わったので、次に切り替えたときに片付けられるよう、設定した分を残しておく
    return save({ state: "failed", message: message.slice(0, 900), deployment_id: null });
  };

  // ① 環境変数の設定
  const names = Object.keys(vars);
  if (names.length) {
    let created: any[] = [], failed: string[] = [], why = "";
    try {
      const res = await callSaved(sb, link.conn, `/v10/projects/${encodeURIComponent(link.projectId)}/env?upsert=true`, {
        method: "POST", timeoutMs: 20_000,
        body: names.map(k => ({ key: k, value: vars[k], type: "sensitive", target: ["preview"], gitBranch: p.branch })),
      });
      created = listOf(res?.created);
      failed = names.filter(k => !created.some(x => x?.key === k));
    } catch (e) {
      why = reason(e);
      // 応答が途中で切れただけのときは、設定できていることがある。増えたものを、自分が設定した分として扱う（全部あれば、そのまま進める）
      created = (await branchEnvs().catch(() => [])).filter(x => x.key in vars && !existing.some(y => y.id === x.id));
      failed = names.filter(k => !created.some(x => x.key === k));
    }
    applied = [...prev.filter(x => !created.some(y => y.key === x.key)), ...created.map(x => ({ id: String(x.id), key: String(x.key) }))];
    if (failed.length) {
      return fail(`${why || "Vercel が、一部の環境変数を受け付けませんでした。"}`
        + (created.length ? `設定できたもの：${created.map(x => x.key).join("・")}。設定できなかったもの：${failed.join("・")}。` : "環境変数は変わっていない見込みです。")
        + `デプロイはしていないので、${p.branch} の画面は今までのつなぎ先のままです。もう一度切り替えるか、「Vercel の設定のまま」に戻してください。`);
    }
  }

  // ② 前の接続先だけにあった変数を消す
  const left: string[] = [];
  for (const x of applied.filter(a => !(a.key in vars))) {
    try {
      await callSaved(sb, link.conn, `${projectPath(link)}/env/${encodeURIComponent(x.id)}`, { method: "DELETE" });
      applied = applied.filter(a => a.id !== x.id);
    } catch (e) {
      if (e instanceof VercelError && e.kind === "missing") applied = applied.filter(a => a.id !== x.id);
      else left.push(x.key);
    }
  }
  if (left.length) {
    return fail(`前の接続先の環境変数（${left.join("・")}）を消せませんでした。${names.length ? "新しい接続先の環境変数は設定できています。" : ""}`
      + `デプロイはしていないので、${p.branch} の画面は今までのつなぎ先のままです。もう一度切り替えてください。`);
  }

  // ③ デプロイし直す（環境変数は、デプロイしたときの値が使われる）
  try {
    const d = await callSaved(sb, link.conn, "/v13/deployments?forceNew=1", {
      method: "POST", timeoutMs: 20_000,
      body: { name: project.name, project: link.projectId, gitSource: { type: "github", repoId: project.link.repoId, ref: p.branch } },
    });
    return await save({ state: "deploying", message: null, deployment_id: String(d?.id ?? d?.uid ?? "") });
  } catch (e) {
    return fail(`環境変数は設定できましたが、デプロイし直せませんでした（${reason(e)}）${p.branch} の画面は、次にデプロイされるまで今までのつなぎ先のままです。もう一度切り替えてください。`);
  }
}

/**
 * 一覧から外した環境・本番になったブランチに残っている設定を外す。入れた変数を Vercel から消し、選んだ記録も消す。デプロイはしない。
 * （確認用の変数だけを消すので、本番のつなぎ先は変わらない）
 */
export async function releaseEnvDb(sb: SupabaseClient, link: VercelLink, branch: string): Promise<void> {
  const { data, error } = await at(sb.from("vercel_env_dbs").select("vercel_project_id, applied"), link).eq("branch", branch).maybeSingle();
  check(error);
  const row = data as any;
  if (!row) return;
  for (const x of (row.vercel_project_id === link.projectId ? row.applied ?? [] : []) as Applied[]) {
    try {
      await callSaved(sb, link.conn, `${projectPath(link)}/env/${encodeURIComponent(x.id)}`, { method: "DELETE" });
    } catch (e) {
      if (!(e instanceof VercelError && e.kind === "missing")) throw e;
    }
  }
  const { error: e2 } = await at(sb.from("vercel_env_dbs").delete(), link).eq("branch", branch);
  check(e2);
}

/** デプロイの進み具合を Vercel から読み、終わっていれば控えを書き換える */
export async function refreshEnvDb(sb: SupabaseClient, link: VercelLink, branch: string): Promise<EnvDb | null> {
  const { data, error } = await at(sb.from("vercel_env_dbs").select("*"), link).eq("branch", branch).maybeSingle();
  check(error);
  const row = data as any;
  if (!row || row.vercel_project_id !== link.projectId) return null;
  const { data: t } = row.target_id
    ? await at(sb.from("vercel_db_targets").select("id, name, is_production, version"), link).eq("id", row.target_id).maybeSingle() : { data: null };
  if (row.state !== "deploying" || !row.deployment_id) return toEnvDb(row, t);

  let patch: Record<string, unknown> | null = null;
  try {
    const s = String((await callSaved(sb, link.conn, `/v13/deployments/${encodeURIComponent(row.deployment_id)}`))?.readyState ?? "");
    if (s === "READY") patch = { state: "ready", message: null };
    else if (s === "ERROR" || s === "CANCELED") {
      patch = {
        state: "failed",
        message: `環境変数は設定できましたが、デプロイが${s === "ERROR" ? "失敗しました" : "取り消されました"}。${branch} の画面は、今までのつなぎ先のままです。`
          + (s === "ERROR" ? "Vercel の画面でデプロイの記録を見て、原因を直してから、もう一度切り替えてください。" : "もう一度切り替えてください（あとから別のデプロイが始まっていれば、そちらに反映されます）。"),
      };
    }
  } catch (e) {
    if (!(e instanceof VercelError && e.kind === "missing")) throw e;
    patch = { state: "failed", message: "環境変数は設定できましたが、デプロイの記録が Vercel に見つかりません。もう一度切り替えてください。" };
  }
  if (!patch) return toEnvDb(row, t);
  // 読んでいる間に別の切り替えが始まっていたら、上書きしない
  const { error: e2 } = await at(sb.from("vercel_env_dbs").update(patch), link).eq("branch", branch).eq("deployment_id", row.deployment_id).eq("state", "deploying");
  check(e2);
  return toEnvDb({ ...row, ...patch }, t);
}
