// ============================================================
// Vercel 連携（ENHA2-063）。Vercel の API の呼び出しと、保存した接続の読み書き。
//
// ★ キーを外に出さない ★
//   応答・ログ・エラー文に、キーと、Vercel から返った文をそのまま入れない。
//   画面に出す文は、ここで原因の種類（VercelFailure）から組み立てる。
//
// 表は supabase/add_vercel_integration_ENHA2-063.sql。SQL を当てる前は vercelReady が false を返し、
// 呼び出し側は「連携していない」として今までどおりに動く。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { decryptSecret } from "./secretBox.js";

/**
 * 失敗の種類。
 *   format … キーの形が違う（貼り間違い）   token … 間違い・期限切れ・消されたキー（Vercel の応答では区別できない）
 *   scope  … 権限か範囲が足りない           missing … プロジェクト・ブランチなどが無い
 *   input  … 送った内容が断られた           down … Vercel につながらない・混み合っている
 */
export type VercelFailure = "format" | "token" | "scope" | "missing" | "input" | "down";

const MESSAGES: Record<VercelFailure, string> = {
  format: "キーの形が違います。コピーし残しや、余分な文字が無いかを確かめて、貼り直してください。",
  token: "このキーは Vercel で使えません。もう一度コピーして、貼り直してください。同じ結果になるときは、期限が切れているか、消されたキーです。Vercel で新しいキーを作ってください。",
  scope: "このキーでは、権限か範囲が足りません。キーの範囲（Scope）に、対象のチームを選んで作り直してください。作る人にも、そのチームのプロジェクトを変えられる権限が要ります。",
  missing: "Vercel に見つかりませんでした。プロジェクトが消されたか、キーの範囲に入っていません。",
  input: "Vercel に断られました。",
  down: "Vercel につながりませんでした。時間をおいて、もう一度お試しください。",
};

export class VercelError extends Error {
  constructor(readonly kind: VercelFailure, message?: string, readonly code = "") {
    super(message ?? MESSAGES[kind]);
  }
  /** 画面に返す HTTP の番号。401 はログイン切れと紛らわしいので使わない */
  get status(): number {
    return { format: 400, token: 409, scope: 409, missing: 404, input: 400, down: 502 }[this.kind];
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

export async function loadConnection(sb: SupabaseClient, organizationId: string | null): Promise<VercelConnection | null> {
  if (!organizationId || !await vercelReady(sb)) return null;
  const { data, error } = await sb.from("vercel_connections")
    .select("organization_id, token_cipher, team_id, team_name, expires_at, invalid_at, connected_by_name, connected_at")
    .eq("organization_id", organizationId).maybeSingle();
  if (error) throw new Error(error.message);
  const d = data as any;
  if (!d) return null;
  const token = decryptSecret(d.token_cipher, "vercel-token");
  const state: ConnectionState = d.expires_at && new Date(d.expires_at).getTime() <= Date.now() ? "expired"
    : d.invalid_at || !token ? "invalid" : "ok";
  return {
    organizationId, teamId: d.team_id ?? null, teamName: d.team_name ?? null, expiresAt: d.expires_at ?? null,
    connectedByName: d.connected_by_name ?? null, connectedAt: d.connected_at, state, token: state === "ok" ? token : null,
  };
}

/** つなぎ直してもらうときの文 */
export function reconnectMessage(state: ConnectionState): string {
  return `${state === "expired" ? "Vercel のキーの期限が切れています。" : "保存してある Vercel のキーが使えなくなっています。"}外部連携の「Vercel連携」で、つなぎ直してください。`;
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
      await sb.from("vercel_connections").update({ invalid_at: new Date().toISOString() })
        .eq("organization_id", conn.organizationId).eq("connected_at", conn.connectedAt);
      conn.state = "invalid";
      conn.token = null;
      throw new VercelError("token", reconnectMessage("invalid"), e.code);
    }
    throw e;
  }
}

export interface VercelLink { organizationId: string; repo: string; projectId: string; projectName: string; info: any; conn: VercelConnection }

/**
 * リポジトリに結びつけた Vercel のプロジェクトと、その接続。無ければ null。
 * ブランチ管理を開くたびに読むので、読めないときも止めずに null（連携していないときと同じ動き）にする
 */
export async function loadLink(sb: SupabaseClient, organizationId: string | null, repo: string): Promise<VercelLink | null> {
  try {
    const conn = await loadConnection(sb, organizationId);
    if (!conn) return null;
    const { data, error } = await sb.from("vercel_links").select("vercel_project_id, vercel_project_name, info")
      .eq("organization_id", conn.organizationId).eq("repo", repo).maybeSingle();
    if (error) throw new Error(error.message);
    const d = data as any;
    return d ? { organizationId: conn.organizationId, repo, projectId: d.vercel_project_id, projectName: d.vercel_project_name, info: d.info ?? {}, conn } : null;
  } catch (e) {
    console.error("[vercel] link", (e as Error)?.message);
    return null;
  }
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
