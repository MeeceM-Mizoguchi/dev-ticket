// ============================================================
// Vercel 連携（ENHA2-063）。Vercel の API の呼び出しと、保存した接続の読み書き。
//
// ★ キーを外に出さない ★
//   応答・ログ・エラー文に、キーと、Vercel から返った文をそのまま入れない。
//   画面に出す文は、ここで原因の種類（VercelFailure）から組み立てる。
//
// 表は supabase/add_vercel_integration_ENHA2-063.sql。SQL を当てる前は vercelReady が false を返し、
// 呼び出し側は「連携していない」として今までどおりに動く。
// 接続は組織で複数持てる（add_infra_places_KAIZEN202612-050.sql）。当てる前は組織に1つだけで、id の列が無い。
// どちらの形でも読めるように、列を名指しせずに読む。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptSecret } from "./secretBox.js";

/**
 * 失敗の種類。
 *   format … キーの形が違う（貼り間違い）   token … 間違い・期限切れ・消されたキー（Vercel の応答では区別できない）
 *   scope  … 権限か範囲が足りない           missing … プロジェクト・ブランチなどが無い
 *   changed … 画面で見ていた値と、Vercel の今の値が違う
 *   input  … 送った内容が断られた           down … Vercel につながらない・混み合っている
 */
export type VercelFailure = "format" | "token" | "scope" | "missing" | "changed" | "input" | "down";

const MESSAGES: Record<VercelFailure, string> = {
  format: "キーの形が違います。コピーし残しや、余分な文字が無いかを確かめて、貼り直してください。",
  token: "このキーは Vercel で使えません。もう一度コピーして、貼り直してください。同じ結果になるときは、期限が切れているか、消されたキーです。Vercel で新しいキーを作ってください。",
  scope: "このキーでは、権限か範囲が足りません。キーの範囲（Scope）に、対象のチームを選んで作り直してください。作る人にも、そのチームのプロジェクトを変えられる権限が要ります。",
  missing: "Vercel に見つかりませんでした。プロジェクトが消されたか、キーの範囲に入っていません。",
  changed: "Vercel の設定が先に変わっていました。画面を読み直してください。",
  input: "Vercel に断られました。",
  down: "Vercel につながりませんでした。時間をおいて、もう一度お試しください。",
};

export class VercelError extends Error {
  constructor(readonly kind: VercelFailure, message?: string, readonly code = "") {
    super(message ?? MESSAGES[kind]);
  }
  /** 画面に返す HTTP の番号。401 はログイン切れと紛らわしいので使わない */
  get status(): number {
    return { format: 400, token: 409, scope: 409, missing: 404, changed: 409, input: 400, down: 502 }[this.kind];
  }
}

const API = "https://api.vercel.com";

/** Vercel の API を1回呼ぶ。失敗は VercelError */
export async function callVercel(
  token: string, teamId: string | null, path: string, init?: { method?: string; body?: unknown; timeoutMs?: number },
): Promise<any> {
  const url = new URL(API + path);
  if (teamId) url.searchParams.set("teamId", teamId);
  let res: Response;
  try {
    res = await fetch(url.toString(), {
      method: init?.method ?? "GET",
      headers: { Authorization: `Bearer ${token}`, ...(init?.body !== undefined ? { "Content-Type": "application/json" } : {}) },
      body: init?.body !== undefined ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(init?.timeoutMs ?? 10_000),
    });
  } catch {
    throw new VercelError("down");
  }
  const json: any = await res.json().catch(() => null);
  if (res.ok) return json;
  const code = String(json?.error?.code ?? "");
  // 値が混ざらないよう、番号と種類だけを残す
  console.error("[vercel]", init?.method ?? "GET", url.pathname, res.status, code);
  if (res.status === 401 || json?.error?.invalidToken === true) throw new VercelError("token", undefined, code);
  if (res.status === 403) throw new VercelError("scope", undefined, code);
  if (res.status === 404) throw new VercelError("missing", undefined, code);
  if (res.status === 429 || res.status >= 500) throw new VercelError("down", undefined, code);
  throw new VercelError("input", undefined, code);
}

// ── 保存した接続 ──────────────────────────────────────────────

const READY_TTL_MS = 60_000;
let readyCache: { at: number; ok: boolean } | null = null;

/** 表が無いというエラーか */
export const isMissingTable = (e: { code?: string } | null | undefined) =>
  !!e && (e.code === "42P01" || e.code === "PGRST205");

/** 表があるか（SQL を当てる前は false）。当てたあと、この時間のうちに切り替わる */
export async function vercelReady(sb: SupabaseClient): Promise<boolean> {
  const now = Date.now();
  if (readyCache && now - readyCache.at < READY_TTL_MS) return readyCache.ok;
  const { error } = await sb.from("vercel_links").select("repo").limit(1);
  if (!error) { readyCache = { at: now, ok: true }; return true; }
  if (isMissingTable(error)) { readyCache = { at: now, ok: false }; return false; }
  return readyCache?.ok ?? false;
}

/** expired … 期限が切れた／invalid … Vercel に断られた・復号できない */
export type ConnectionState = "ok" | "expired" | "invalid";

export interface VercelConnection {
  /** 接続の ID。接続を複数持てるようにする SQL を当てる前は空 */
  id: string;
  /** 利用者が付けた名前。当てる前は null */
  name: string | null;
  organizationId: string;
  teamId: string | null;
  teamName: string | null;
  expiresAt: string | null;
  connectedByName: string | null;
  connectedAt: string;
  state: ConnectionState;
  /** 復号したキー。state が ok のときだけ入る。応答に入れないこと */
  token: string | null;
}

function toConnection(d: any): VercelConnection {
  const token = decryptSecret(d.token_cipher, "vercel-token");
  const state: ConnectionState = d.expires_at && new Date(d.expires_at).getTime() <= Date.now() ? "expired"
    : d.invalid_at || !token ? "invalid" : "ok";
  return {
    id: d.id ? String(d.id) : "", name: d.name ?? null, organizationId: String(d.organization_id),
    teamId: d.team_id ?? null, teamName: d.team_name ?? null, expiresAt: d.expires_at ?? null,
    connectedByName: d.connected_by_name ?? null, connectedAt: d.connected_at, state, token: state === "ok" ? token : null,
  };
}

/** 組織の接続をすべて（名前の順） */
export async function loadConnections(sb: SupabaseClient, organizationId: string | null): Promise<VercelConnection[]> {
  if (!organizationId || !await vercelReady(sb)) return [];
  const { data, error } = await sb.from("vercel_connections").select("*").eq("organization_id", organizationId)
    .order("connected_at", { ascending: true }).order("organization_id", { ascending: true });
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map(toConnection).sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "", "ja") || a.id.localeCompare(b.id));
}

/**
 * 結びつけに書いてある接続。接続の ID が無いもの（接続を複数持てるようにする前に結びつけたもの）は、組織に接続が1つだけならそれ。
 * 2つ以上あって決められないときは null（別のお客様の接続を使わない）
 */
export function connectionFor(list: VercelConnection[], connectionId: string | null | undefined): VercelConnection | null {
  if (connectionId) return list.find(c => c.id === connectionId) ?? null;
  return list.length === 1 ? list[0] : null;
}

/** 接続を複数持てるか（id の列があるか） */
let multiCache: { at: number; ok: boolean } | null = null;
export async function multiReady(sb: SupabaseClient): Promise<boolean> {
  if (multiCache && Date.now() - multiCache.at < READY_TTL_MS) return multiCache.ok;
  const { error } = await sb.from("vercel_connections").select("id").limit(1);
  if (error && error.code !== "42703") return multiCache?.ok ?? false;
  multiCache = { at: Date.now(), ok: !error };
  return !error;
}

/** 接続の1行に絞る */
export const atConnection = (q: any, c: Pick<VercelConnection, "id" | "organizationId">) =>
  (c.id ? q.eq("organization_id", c.organizationId).eq("id", c.id) : q.eq("organization_id", c.organizationId));

/** つなぎ直してもらうときの文 */
export function reconnectMessage(state: ConnectionState): string {
  return `${state === "expired" ? "Vercel のキーの期限が切れています。" : "保存してある Vercel のキーが使えなくなっています。"}プロジェクトの「設定」の「インフラ」で、つなぎ直してください。`;
}

/** 結びつけを変えたあと、本番のブランチを決め直させる（github_flow_repos の控えを古いものとして扱わせる） */
export async function forgetProd(sb: SupabaseClient, orgId: string, repo?: string) {
  const { data } = await sb.from("projects").select("id").eq("organization_id", orgId).order("id", { ascending: true });
  const ids = ((data ?? []) as any[]).map(p => String(p.id));
  if (!ids.length) return;
  let q = sb.from("github_flow_repos").update({ prod_checked_at: null }).in("project_id", ids);
  if (repo) q = q.eq("repo", repo);
  const { error } = await q;
  if (error && !isMissingTable(error)) console.error("[vercel] forget prod", error.message);
}

/** 保存した接続で Vercel を呼ぶ。キーが使えなくなっていたら、そう記録して画面に「つなぎ直してください」を出す */
export async function callSaved(
  sb: SupabaseClient, conn: VercelConnection, path: string, init?: { method?: string; body?: unknown; timeoutMs?: number },
): Promise<any> {
  if (!conn.token) throw new VercelError("token", reconnectMessage(conn.state));
  try {
    return await callVercel(conn.token, conn.teamId, path, init);
  } catch (e) {
    if (e instanceof VercelError && e.kind === "token") {
      // つなぎ直した直後の接続に印を付けないよう、読んだときの接続だけを対象にする
      await atConnection(sb.from("vercel_connections").update({ invalid_at: new Date().toISOString() }), conn)
        .eq("connected_at", conn.connectedAt);
      conn.state = "invalid";
      conn.token = null;
      throw new VercelError("token", reconnectMessage("invalid"), e.code);
    }
    throw e;
  }
}

/**
 * 本番のブランチの控え。branch … 設定してあるもの／live … 今公開しているもの（分からなければ null）。
 * sso … Vercel のログインを求める保護（Vercel Authentication）がかかっているか。同じプロジェクトの応答から読むので、控えの読み直しの間隔も同じ。
 *       Vercel の応答に無いとき・この項目を足す前の控えでは undefined（KAIZEN202612-087）
 */
export interface VercelProd { at: string; branch: string | null; live: string | null; sso?: boolean }
/** 環境の URL の控え。branches … 読み取ったときに調べたブランチ */
interface UrlInfo { at: string; urls: Record<string, string>; branches: string[] }

export interface VercelLink {
  organizationId: string; repo: string; projectId: string; projectName: string; conn: VercelConnection;
  prodInfo: VercelProd | null; urlInfo: UrlInfo | null;
  /** 環境ごとの場所を選べるようになる前からある結びつけ（場所をまだ選んでいない環境を「Vercel」として扱う） */
  beforePlaces: boolean;
  /** SQL のファイルを置くフォルダと、本番の環境で SQL を流す接続先。列がまだ無ければ undefined（KAIZEN202612-054） */
  sqlFolder?: string;
  sqlProdTargetId?: string | null;
}

/**
 * リポジトリに結びつけた Vercel のプロジェクトと、その接続。無ければ null。
 * ブランチ管理を開くたびに読むので、読めないときも止めずに null（連携していないときと同じ動き）にする
 */
export async function loadLink(sb: SupabaseClient, organizationId: string | null, repo: string): Promise<VercelLink | null> {
  try {
    const list = await loadConnections(sb, organizationId);
    if (!list.length) return null;
    const { data, error } = await sb.from("vercel_links").select("*")
      .eq("organization_id", list[0].organizationId).eq("repo", repo).maybeSingle();
    if (error) throw new Error(error.message);
    const d = data as any;
    const conn = d && connectionFor(list, d.connection_id);
    return conn ? {
      organizationId: conn.organizationId, repo, projectId: d.vercel_project_id, projectName: d.vercel_project_name, conn,
      prodInfo: d.prod_info ?? null, urlInfo: d.url_info ?? null, beforePlaces: d.before_places === true,
      ...(d.sql_folder !== undefined ? { sqlFolder: String(d.sql_folder), sqlProdTargetId: d.sql_prod_target_id ?? null } : {}),
    } : null;
  } catch (e) {
    console.error("[vercel] link", (e as Error)?.message);
    return null;
  }
}

// ── 本番のブランチと環境の URL の読み取り ─────────────────────

/** 控えを使い続ける時間 */
const INFO_TTL_MS = 10 * 60_000;
const STRICT_TTL_MS = 30_000;
/** Vercel が遅いときに画面を待たせる上限（1回の呼び出し） */
const READ_TIMEOUT_MS = 4_000;
/** 読めなかったあと、次に試すまで空ける時間。この間は控えだけで表示する */
const RETRY_MS = 60_000;
const failedAt = new Map<string, number>();

const fresherThan = (at: string | undefined, ttl: number) => !!at && Date.now() - new Date(at).getTime() < ttl;

async function saveInfo(sb: SupabaseClient, link: VercelLink, patch: Record<string, unknown>) {
  const { error } = await sb.from("vercel_links").update(patch)
    .eq("organization_id", link.organizationId).eq("repo", link.repo).eq("vercel_project_id", link.projectId);
  if (error) console.error("[vercel] save", error.message);
}

/** 控えを使ってよければ控え、古ければ Vercel から読み直す。読めないときは止めずに控え（無ければ null） */
async function readInfo<T>(link: VercelLink, kind: string, saved: T | null, usable: boolean, read: () => Promise<T>): Promise<T | null> {
  if (link.conn.state !== "ok") return null;
  if (usable) return saved;
  const key = `${link.conn.id}#${link.projectId}#${kind}`;
  if (Date.now() - (failedAt.get(key) ?? 0) < RETRY_MS) return saved;
  try {
    const v = await read();
    failedAt.delete(key);
    return v;
  } catch (e) {
    failedAt.set(key, Date.now());
    console.error("[vercel] read", kind, e instanceof VercelError ? `${e.kind} ${e.code}` : (e as Error)?.message);
    return saved;
  }
}

export const projectPath = (link: VercelLink) => `/v9/projects/${encodeURIComponent(link.projectId)}`;

export const toProd = (project: any): VercelProd => ({
  at: new Date().toISOString(),
  branch: project?.link?.productionBranch || null,
  live: project?.targets?.production?.meta?.githubCommitRef || null,
  ...(project && typeof project === "object" && "ssoProtection" in project ? { sso: project.ssoProtection != null } : {}),
});

/** 設定したブランチの内容が、まだ公開されていないか（変えたあと、そのブランチに次の変更が入るまで） */
export const prodPending = (p: VercelProd | null | undefined) => !!p?.branch && !!p.live && p.live !== p.branch;

/**
 * Vercel に設定してある本番のブランチと、今公開しているブランチ。
 * strict … チケットを進める判定のとき。Vercel の画面で設定が変わっていても取り違えないよう、控えを短い時間しか使わない
 */
export async function vercelProd(sb: SupabaseClient, link: VercelLink, opts?: { fresh?: boolean; strict?: boolean }): Promise<VercelProd | null> {
  const ttl = opts?.strict || prodPending(link.prodInfo) ? STRICT_TTL_MS : INFO_TTL_MS;
  return readInfo(link, "prod", link.prodInfo, !opts?.fresh && fresherThan(link.prodInfo?.at, ttl), async () => {
    const prod = toProd(await callSaved(sb, link.conn, projectPath(link), { timeoutMs: READ_TIMEOUT_MS }));
    link.prodInfo = prod;
    await saveInfo(sb, link, { prod_info: prod });
    return prod;
  });
}

/**
 * 設定を変える直前に、プロジェクトの今の設定を必ず読む（控えは使わない。読めなければ例外）。
 * 結びつけたあとに、Vercel 側で別のリポジトリにつなぎ替えられていたら止める
 */
export async function readProjectNow(sb: SupabaseClient, link: VercelLink): Promise<{ project: any; prod: VercelProd }> {
  const project = await callSaved(sb, link.conn, projectPath(link));
  const repo = project?.link?.type === "github" ? `${project.link.org}/${project.link.repo}` : "";
  if (repo.toLowerCase() !== link.repo.toLowerCase()) {
    throw new VercelError("input", `Vercel の「${link.projectName}」は、リポジトリ「${link.repo}」につながっていません。プロジェクトの「設定」の「インフラ」で、結びつけを確かめてください。`);
  }
  const prod = toProd(project);
  link.prodInfo = prod;
  await saveInfo(sb, link, { prod_info: prod });
  return { project, prod };
}

/**
 * 本番のブランチを変える（ENHA2-063-4）。before は画面で見ていた値で、今の設定と違えば変えずに止める。
 *
 * ⚠️ Vercel の公式の説明に無い呼び出し方（PATCH /v9/projects/:id/branch）を使う。
 *    予告なく使えなくなるおそれがあるので、変わったことを必ず読み直して確かめ、だめなときは Vercel の画面での変え方を案内する。
 */
export async function changeProdBranch(sb: SupabaseClient, link: VercelLink, before: string, branch: string): Promise<VercelProd> {
  const now = await readProjectNow(sb, link);
  if (now.prod.branch !== before) {
    throw new VercelError("changed", `Vercel の設定が、先に「${now.prod.branch ?? "未設定"}」に変わっていました。上書きせずに止めました。画面を読み直してから、もう一度お試しください。`);
  }
  if (branch === before) throw new VercelError("input", `本番のブランチは、もう「${branch}」です。`);

  const byHand = `Vercel の画面（プロジェクト「${link.projectName}」の Settings ＞ Environments ＞ Production ＞ Branch Tracking）で変えられます。`;
  let failure: unknown = null;
  try {
    await callSaved(sb, link.conn, `${projectPath(link)}/branch`, { method: "PATCH", body: { branch } });
  } catch (e) {
    failure = e;
  }
  // 応答が途中で切れても、変わっていることがある。結果は必ず読み直して決める
  let after: VercelProd;
  try {
    after = (await readProjectNow(sb, link)).prod;
  } catch (e) {
    throw new VercelError("down", `変わったかどうかを確かめられませんでした。「読み直す」を押して、本番のブランチを確かめてください。（${(e as Error).message}）`);
  }
  if (after.branch === branch) {
    // 本番のドメインが付くブランチが変わったので、URL は読み直す
    link.urlInfo = null;
    await saveInfo(sb, link, { url_info: null });
    return after;
  }
  const v = failure instanceof VercelError ? failure : null;
  if (v?.code === "git_branch_not_found") throw new VercelError("input", `Vercel から、ブランチ「${branch}」が見つかりませんでした。本番のブランチは変わっていません。`);
  if (v && (v.kind === "scope" || v.kind === "token" || v.kind === "down")) throw new VercelError(v.kind, `${v.message}本番のブランチは変わっていません。`);
  throw new VercelError("input", `Dev Ticket から変える方法が、Vercel で使えなくなっているおそれがあります。本番のブランチは変わっていません。${byHand}`);
}

// ── プレビューの保護（Vercel Authentication）の切り替え（KAIZEN202612-087） ──

/** Vercel の保護の今の状態 */
export interface VercelProtection {
  /** Vercel のログインを求める保護（ssoProtection）がかかっているか */
  sso: boolean;
  /** かかっている範囲（Vercel の deploymentType）。かかっていなければ null */
  deploymentType: string | null;
  /** パスワードでの保護（passwordProtection）がかかっているか。このチェックでは触らない */
  password: boolean;
}

/** チェックを外したときに戻す範囲。Standard Protection（本番のドメイン以外を保護） */
export const STANDARD_PROTECTION = "all_except_custom_domains";

const protectionByHand = (link: VercelLink) =>
  `Vercel の画面（プロジェクト「${link.projectName}」の Settings ＞ Deployment Protection ＞ Vercel Authentication）で変えられます。`;

/** プロジェクトの応答から保護の状態を読む。ssoProtection が応答に無ければ読めないとして止める */
export function toProtection(project: any, link: VercelLink): VercelProtection {
  if (!project || typeof project !== "object" || !("ssoProtection" in project)) {
    throw new VercelError("input", `Vercel の応答から、保護の設定を読み取れませんでした。${protectionByHand(link)}`);
  }
  const sso = project.ssoProtection != null;
  return {
    sso,
    deploymentType: sso && project.ssoProtection?.deploymentType ? String(project.ssoProtection.deploymentType) : null,
    password: project.passwordProtection != null,
  };
}

/** 保護の今の状態（控えは使わず、Vercel から読む） */
export async function readProtection(sb: SupabaseClient, link: VercelLink): Promise<VercelProtection> {
  return toProtection((await readProjectNow(sb, link)).project, link);
}

/**
 * 保護を外す（open: true … ssoProtection を null にする）／Standard Protection に戻す（open: false）。
 * 送る前に今の設定とリポジトリのつながりを確かめ、送ったあとは必ず読み直して、変わったことを確かめる
 */
export async function changeProtection(sb: SupabaseClient, link: VercelLink, open: boolean): Promise<VercelProtection> {
  const before = await readProtection(sb, link);
  if (before.sso !== open) return before;
  let failure: unknown = null;
  try {
    await callSaved(sb, link.conn, projectPath(link), { method: "PATCH", body: { ssoProtection: open ? null : { deploymentType: STANDARD_PROTECTION } } });
  } catch (e) {
    failure = e;
  }
  // 応答が途中で切れても、変わっていることがある。結果は必ず読み直して決める
  let after: VercelProtection;
  try {
    after = await readProtection(sb, link);
  } catch (e) {
    throw new VercelError("down", `変わったかどうかを確かめられませんでした。画面を読み直して、保護の設定を確かめてください。（${(e as Error).message}）`);
  }
  if (after.sso !== open) return after;
  const v = failure instanceof VercelError ? failure : null;
  if (v && (v.kind === "scope" || v.kind === "token" || v.kind === "down")) {
    throw new VercelError(v.kind, `${v.message}保護の設定は変わっていません。${protectionByHand(link)}`);
  }
  throw new VercelError("input", `Vercel の保護の設定を変えられませんでした。保護の設定は変わっていません。${protectionByHand(link)}`);
}

/** ふだん使うドメインを1つ選ぶ。独自のドメインを .vercel.app より優先し、短いもの（サブドメインの少ないもの）を先にする */
export function pickDomain(domains: any[], branch: string | null): string | null {
  const rank = (n: string) => (n.endsWith(".vercel.app") ? 100 : 0) + n.split(".").length;
  const names = domains
    .filter(d => d?.verified !== false && !d?.redirect && !d?.customEnvironmentId && (d?.gitBranch ?? null) === branch)
    .map(d => String(d?.name ?? "")).filter(n => n && !n.includes("*"));
  return names.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b))[0] ?? null;
}

/**
 * ブランチ名 → ふだん使う URL。
 * 本番のブランチは本番のドメイン。ほかは、そのブランチに付けたドメインか、いつも新しい画面が開く「-git-」の URL。
 * 読み取れなかったブランチは入らない（呼び出し側は、GitHub のデプロイの記録の URL を出す）
 */
export async function vercelUrls(sb: SupabaseClient, link: VercelLink, branches: string[], opts?: { fresh?: boolean }): Promise<Record<string, string>> {
  const saved = link.urlInfo;
  const usable = !opts?.fresh && fresherThan(saved?.at, INFO_TTL_MS) && branches.every(b => saved!.branches.includes(b));
  const info = await readInfo(link, "urls", saved, usable, async (): Promise<UrlInfo> => {
    const call = (path: string) => callSaved(sb, link.conn, path, { timeoutMs: READ_TIMEOUT_MS });
    const [prod, list] = await Promise.all([vercelProd(sb, link, opts), call(`${projectPath(link)}/domains?limit=100`)]);
    const domains = (list?.domains ?? []) as any[];
    const urls: Record<string, string> = {};
    // 同じリポジトリを別のプロジェクトでも使っていると、調べるブランチが違う。互いの控えを消し合わない
    const names = Array.from(new Set([...branches, ...(saved?.branches ?? [])])).slice(0, 40);
    await Promise.all(names.map(async b => {
      let host = pickDomain(domains, b) ?? (b === prod?.branch ? pickDomain(domains, null) : null);
      if (!host) {
        try {
          const d = (await call(`/v6/deployments?projectId=${encodeURIComponent(link.projectId)}&branch=${encodeURIComponent(b)}&state=READY&limit=1`))?.deployments?.[0];
          const aliases = d?.uid ? ((await call(`/v2/deployments/${encodeURIComponent(String(d.uid))}/aliases`))?.aliases ?? []) as any[] : [];
          host = aliases.map(a => String(a?.alias ?? "")).find(a => a.includes("-git-")) ?? null;
        } catch {
          // 1つ読めなくても、ほかの環境の URL は出す
          if (saved?.urls[b]) urls[b] = saved.urls[b];
        }
      }
      if (host) urls[b] = `https://${host}`;
    }));
    const next = { at: new Date().toISOString(), urls, branches: names };
    link.urlInfo = next;
    await saveInfo(sb, link, { url_info: next });
    return next;
  });
  return Object.fromEntries(Object.entries(info?.urls ?? {}).filter(([b]) => branches.includes(b)));
}

// ── 環境の画面を作らせる（KAIZEN202612-119） ───────────────────
//
// 環境（dev など）を追加しても、Vercel がその環境の画面を作らないと URL ができない。
// Vercel の「デプロイを作る」API（POST /v13/deployments。GitHub のブランチを gitSource で指定する形）で作らせる。
// GitHub にコミットは足さない。作らせるのは、Dev Ticket に結びつけたプロジェクトだけ。

/** 作らせた画面の状態。building … 作っている／ready … できた／failed … 失敗した／canceled … 取り消された */
export interface VercelDeploy { id: string; state: "building" | "ready" | "failed" | "canceled"; message: string | null }

const BUSY_STATES = new Set(["QUEUED", "INITIALIZING", "BUILDING"]);
/** Vercel が返した文を、画面に出せる長さにする */
const short = (s: unknown) => { const t = String(s ?? "").replace(/\s+/g, " ").trim(); return t ? t.slice(0, 300) : ""; };

export function toDeploy(d: any): VercelDeploy {
  const raw = String(d?.readyState ?? d?.state ?? d?.status ?? "").toUpperCase();
  const state = raw === "READY" ? "ready" : raw === "ERROR" ? "failed" : raw === "CANCELED" ? "canceled" : "building";
  const reason = short(d?.errorMessage) || short(d?.readyStateReason) || short(d?.errorCode);
  const message = state === "failed"
    ? `Vercel で画面を作るのに失敗しました${reason ? `（Vercel の応答：${reason}）` : ""}。`
    : state === "canceled" ? `Vercel が画面を作りませんでした（取り消されました${reason ? `。Vercel の応答：${reason}` : ""}）。` : null;
  return { id: String(d?.id ?? d?.uid ?? ""), state, message };
}

/**
 * branch の画面を Vercel に作らせる。同じブランチの画面をもう作っている最中なら、新しく作らずにそれを返す（二重に頼まない）。
 * 失敗は VercelError（理由の文は画面に出せる形）
 */
export async function deployBranch(sb: SupabaseClient, link: VercelLink, branch: string): Promise<VercelDeploy> {
  const call = (path: string, init?: { method?: string; body?: unknown; timeoutMs?: number }) => callSaved(sb, link.conn, path, init);
  const recent = await call(`/v6/deployments?projectId=${encodeURIComponent(link.projectId)}&branch=${encodeURIComponent(branch)}&limit=5`).catch(() => null);
  const busy = ((recent?.deployments ?? []) as any[]).find(d => BUSY_STATES.has(String(d?.readyState ?? d?.state ?? "").toUpperCase()));
  if (busy) return { ...toDeploy(busy), state: "building", message: null };
  const project = await call(projectPath(link));
  const git = project?.link;
  if (git?.type !== "github" || !(git.repoId || (git.org && git.repo))) {
    throw new VercelError("input", "Vercel のプロジェクトが GitHub のリポジトリにつながっていないので、画面を作らせられません。");
  }
  const gitSource = git.repoId ? { type: "github", repoId: git.repoId, ref: branch } : { type: "github", org: git.org, repo: git.repo, ref: branch };
  try {
    const d = await call("/v13/deployments", { method: "POST", body: { name: link.projectName, project: link.projectId, gitSource }, timeoutMs: 20_000 });
    return toDeploy(d);
  } catch (e) {
    if (e instanceof VercelError && e.kind === "input") {
      throw new VercelError("input", `Vercel に画面を作るのを断られました${e.code ? `（Vercel の応答：${e.code}）` : ""}。`, e.code);
    }
    throw e;
  }
}

/** 作らせた画面の今の状態（控えは使わない） */
export async function readDeploy(sb: SupabaseClient, link: VercelLink, id: string): Promise<VercelDeploy> {
  return toDeploy(await callSaved(sb, link.conn, `/v13/deployments/${encodeURIComponent(id)}`, { timeoutMs: READ_TIMEOUT_MS }));
}

// ── キーの確認とプロジェクトの一覧 ────────────────────────────

export interface VercelProject { id: string; name: string; repo: string | null; productionBranch: string | null }

const toProject = (p: any): VercelProject => ({
  id: String(p?.id ?? ""), name: String(p?.name ?? ""),
  repo: p?.link?.type === "github" && p.link.org && p.link.repo ? `${p.link.org}/${p.link.repo}` : null,
  productionBranch: p?.link?.productionBranch ?? null,
});

/** 読めるプロジェクトをすべて（多くても 1000件） */
export async function listProjects(call: (path: string) => Promise<any>): Promise<VercelProject[]> {
  const out: VercelProject[] = [];
  let from = "";
  for (let i = 0; i < 10; i++) {
    const r = await call(`/v10/projects?limit=100${from ? `&from=${encodeURIComponent(from)}` : ""}`);
    out.push(...((r?.projects ?? []) as any[]).map(toProject));
    from = r?.pagination?.next ? String(r.pagination.next) : "";
    if (!from) break;
  }
  return out.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

export interface VercelTeam { id: string | null; name: string | null }

/**
 * 貼られたキーを確かめ、届くチームを返す。
 * プロジェクトだけに絞ったキーはチームの一覧を読めないので、プロジェクトの持ち主からチームを決める。
 */
export async function teamsOf(token: string): Promise<VercelTeam[]> {
  if (!/^[\w-]{20,200}$/.test(token)) throw new VercelError("format");
  let teams: VercelTeam[] = [];
  try {
    const r = await callVercel(token, null, "/v2/teams?limit=100");
    teams = ((r?.teams ?? []) as any[]).map(t => ({ id: String(t.id), name: String(t.name || t.slug || t.id) }));
  } catch (e) {
    if (!(e instanceof VercelError) || (e.kind !== "scope" && e.kind !== "missing")) throw e;
  }
  if (teams.length) return teams;
  const r = await callVercel(token, null, "/v10/projects?limit=1");
  const owner = String(r?.projects?.[0]?.accountId ?? "");
  if (!owner) throw new VercelError("scope", "このキーで読めるプロジェクトが1つもありません。キーの範囲（Scope）に、対象のチームを選んで作り直してください。");
  return [{ id: owner.startsWith("team_") ? owner : null, name: null }];
}

/** Vercel に残っているキーの期限。読めないキーでは undefined */
export async function tokenExpiry(token: string): Promise<string | null | undefined> {
  try {
    const t = (await callVercel(token, null, "/v5/user/tokens/current"))?.token;
    return t ? (t.expiresAt ? new Date(t.expiresAt).toISOString() : null) : undefined;
  } catch {
    return undefined;
  }
}
