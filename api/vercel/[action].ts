// ============================================================
// Vercel 連携の設定（ENHA2-063-2）。外部連携の「Vercel連携」のタブから呼ばれる。
//
//   GET  /api/vercel/status?orgId=          → 接続の状態・リポジトリごとの紐づけ
//   GET  /api/vercel/projects?orgId=        → 保存したキーで読める Vercel のプロジェクト
//   POST /api/vercel/connect    { orgId?, token, teamId?, expiresInDays } → キーを確かめて保存する。チームが決まらなければ { teams }
//   POST /api/vercel/link       { orgId?, repo, vercelProjectId }         → 紐づける（vercelProjectId が空なら外す）
//   POST /api/vercel/disconnect { orgId? }                                → キーと紐づけを消す
//
// 使えるのは、オーナー・管理者だけ（roles の権限では配らない。キーには Vercel の設定を変えられる権限があるため）。
// orgId が効くのはオーナーだけ。管理者は自分の組織だけを扱える。
// 保存したキーは、どの応答にも入れない。
// ============================================================
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { encryptSecret } from "../_lib/secretBox.js";
import {
  callSaved, callVercel, isMissingTable, listProjects, loadConnection, reconnectMessage, teamsOf, tokenExpiry, vercelReady, VercelError,
} from "../_lib/vercel.js";

// @vercel/node の型チェックが auth.getUser を解決できないケースがあるため型だけ緩める
type AuthLike = { getUser: (jwt?: string) => Promise<{ data: { user: any }; error: any }> };

class HttpError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}

interface Caller { id: string; name: string; role: string; organizationId: string | null }

function admin(): SupabaseClient {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase not configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

async function getCaller(sb: SupabaseClient, req: any): Promise<Caller | null> {
  const header: string = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;
  const { data, error } = await (sb.auth as unknown as AuthLike).getUser(token);
  if (error || !data?.user) return null;
  const { data: p } = await sb.from("profiles").select("name, role, organization_id").eq("id", data.user.id).maybeSingle();
  if (!p) return null;
  return {
    id: data.user.id, name: (p as any).name ?? "", role: (p as any).role ?? "",
    organizationId: (p as any).organization_id ? String((p as any).organization_id) : null,
  };
}

/** 組織のプロジェクトに登録してあるリポジトリ（同じリポジトリは1行にまとめる） */
async function orgRepos(sb: SupabaseClient, orgId: string): Promise<{ repo: string; projects: string[] }[]> {
  const { data: projects, error } = await sb.from("projects").select("id, name, github_repo_full_name")
    .eq("organization_id", orgId).is("archived_at", null).order("name", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  const list = (projects ?? []) as any[];
  if (!list.length) return [];
  // この表が無い環境では、projects の列だけを見る（今までと同じ）
  const { data: extra } = await sb.from("project_github_repos").select("project_id, repo_full_name")
    .in("project_id", list.map(p => p.id)).order("sort_order", { ascending: true }).order("id", { ascending: true });
  const out = new Map<string, Set<string>>();
  for (const p of list) {
    const repos = ((extra ?? []) as any[]).filter(r => r.project_id === p.id).map(r => String(r.repo_full_name));
    for (const repo of repos.length ? repos : [String(p.github_repo_full_name ?? "")]) {
      if (repo) out.set(repo, (out.get(repo) ?? new Set()).add(String(p.name)));
    }
  }
  return [...out].map(([repo, names]) => ({ repo, projects: [...names] }));
}

/** 結びつけを変えたあと、本番のブランチを決め直させる（github_flow_repos の控えを古いものとして扱わせる） */
async function forgetProd(sb: SupabaseClient, orgId: string, repo?: string) {
  const { data } = await sb.from("projects").select("id").eq("organization_id", orgId).order("id", { ascending: true });
  const ids = ((data ?? []) as any[]).map(p => String(p.id));
  if (!ids.length) return;
  let q = sb.from("github_flow_repos").update({ prod_checked_at: null }).in("project_id", ids);
  if (repo) q = q.eq("repo", repo);
  const { error } = await q;
  if (error && !isMissingTable(error)) console.error("[vercel] forget prod", error.message);
}

async function handleStatus(sb: SupabaseClient, orgId: string, res: any) {
  if (!await vercelReady(sb)) return res.status(200).json({ ready: false });
  const [conn, repos, { data: links, error }] = await Promise.all([
    loadConnection(sb, orgId), orgRepos(sb, orgId),
    sb.from("vercel_links").select("repo, vercel_project_id, vercel_project_name").eq("organization_id", orgId)
      .order("repo", { ascending: true }),
  ]);
  if (error) throw new Error(error.message);
  return res.status(200).json({
    ready: true,
    connection: conn && {
      state: conn.state, teamName: conn.teamName, expiresAt: conn.expiresAt,
      connectedByName: conn.connectedByName, connectedAt: conn.connectedAt,
    },
    repos: repos.map(r => {
      const l = ((links ?? []) as any[]).find(x => x.repo === r.repo);
      return { ...r, vercelProjectId: l?.vercel_project_id ?? null, vercelProjectName: l?.vercel_project_name ?? null };
    }),
  });
}

/** 使える接続。無ければ理由を付けて止める */
async function requireConnection(sb: SupabaseClient, orgId: string) {
  const conn = await loadConnection(sb, orgId);
  if (!conn) throw new HttpError(409, "Vercel に接続していません。先にキーを貼って接続してください。");
  if (conn.state !== "ok") throw new HttpError(409, reconnectMessage(conn.state));
  return conn;
}

async function handleConnect(sb: SupabaseClient, caller: Caller, orgId: string, body: any, res: any) {
  const token = String(body.token ?? "").trim();
  if (!token) throw new HttpError(400, "Vercel で作ったキーを貼ってください。");
  const days = body.expiresInDays === null ? null : Number(body.expiresInDays);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new HttpError(400, "キーの期限を選んでください。");

  const teams = await teamsOf(token);
  const wanted = String(body.teamId ?? "");
  const team = teams.length === 1 ? teams[0] : teams.find(t => t.id === wanted);
  if (!team) return res.status(200).json({ ok: true, teams });
  const projects = await listProjects(p => callVercel(token, team.id, p));
  if (!projects.length) {
    throw new VercelError("scope", "このチームには、読めるプロジェクトが1つもありません。チームか、キーの範囲（Scope）を確かめてください。");
  }
  const actual = await tokenExpiry(token);
  const expiresAt = actual !== undefined ? actual : days === null ? null : new Date(Date.now() + days * 86_400_000).toISOString();
  const { error } = await sb.from("vercel_connections").upsert({
    organization_id: orgId, token_cipher: encryptSecret(token, "vercel-token"), team_id: team.id, team_name: team.name,
    expires_at: expiresAt, invalid_at: null, connected_by: caller.id, connected_by_name: caller.name, connected_at: new Date().toISOString(),
  }, { onConflict: "organization_id" });
  if (error) throw new Error(error.message);
  return res.status(200).json({ ok: true, connected: true, projects: projects.length });
}

async function handleLink(sb: SupabaseClient, caller: Caller, orgId: string, body: any, res: any) {
  const repo = String(body.repo ?? "").trim();
  const projectId = String(body.vercelProjectId ?? "").trim();
  if (!(await orgRepos(sb, orgId)).some(r => r.repo === repo)) {
    throw new HttpError(400, `リポジトリ「${repo}」は、この組織のプロジェクトに登録されていません。`);
  }
  if (!projectId) {
    const { error } = await sb.from("vercel_links").delete().eq("organization_id", orgId).eq("repo", repo);
    if (error) throw new Error(error.message);
    await forgetProd(sb, orgId, repo);
    return res.status(200).json({ ok: true, vercelProjectId: null });
  }
  if (!/^[\w-]{1,100}$/.test(projectId)) throw new HttpError(400, "Vercel のプロジェクトの指定が不正です。");
  const conn = await requireConnection(sb, orgId);
  const p = await callSaved(sb, conn, `/v9/projects/${encodeURIComponent(projectId)}`);
  const linked = p?.link?.type === "github" ? `${p.link.org}/${p.link.repo}` : "";
  // 別のリポジトリのプロジェクトをつなぐと、関係の無い本番の設定を変えてしまう
  if (linked.toLowerCase() !== repo.toLowerCase()) {
    throw new HttpError(400, `Vercel の「${p?.name ?? projectId}」は、リポジトリ「${repo}」につながっていません。`);
  }
  const { error } = await sb.from("vercel_links").upsert({
    organization_id: orgId, repo, vercel_project_id: String(p.id), vercel_project_name: String(p.name),
    prod_info: null, url_info: null, linked_by_name: caller.name, linked_at: new Date().toISOString(),
  }, { onConflict: "organization_id,repo" });
  if (error) throw new Error(error.message);
  await forgetProd(sb, orgId, repo);
  return res.status(200).json({ ok: true, vercelProjectId: String(p.id), vercelProjectName: String(p.name) });
}

async function handleDisconnect(sb: SupabaseClient, orgId: string, res: any) {
  // キーを先に消す。紐づけの削除に失敗しても、キーは残らない
  for (const table of ["vercel_connections", "vercel_links"]) {
    const { error } = await sb.from(table).delete().eq("organization_id", orgId);
    if (error) throw new Error(error.message);
  }
  await forgetProd(sb, orgId);
  return res.status(200).json({ ok: true });
}

const METHODS: Record<string, "GET" | "POST"> = { status: "GET", projects: "GET", connect: "POST", link: "POST", disconnect: "POST" };

export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "no-store");
  const action = String(req.query?.action ?? "");
  if (!METHODS[action]) return res.status(404).json({ error: "Not Found" });
  if (req.method !== METHODS[action]) return res.status(405).json({ error: "Method Not Allowed" });

  try {
    const sb = admin();
    const caller = await getCaller(sb, req);
    if (!caller) throw new HttpError(401, "ログインが必要です。");
    if (caller.role !== "owner" && caller.role !== "admin") throw new HttpError(403, "Vercel 連携を設定できるのは、オーナーと管理者だけです。");
    let body: any = {};
    if (req.method === "POST") {
      try { body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : req.body ?? {}; }
      catch { throw new HttpError(400, "リクエストを読めませんでした。"); }
    }
    const asked = String((req.method === "GET" ? req.query?.orgId : body.orgId) ?? "");
    const orgId = (caller.role === "owner" && asked) || caller.organizationId || "";
    if (!orgId) throw new HttpError(400, "組織が特定できません。");

    if (action === "status") return await handleStatus(sb, orgId, res);
    if (!await vercelReady(sb)) throw new HttpError(409, "Vercel 連携の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
    if (action === "connect") return await handleConnect(sb, caller, orgId, body, res);
    if (action === "link") return await handleLink(sb, caller, orgId, body, res);
    if (action === "disconnect") return await handleDisconnect(sb, orgId, res);
    const conn = await requireConnection(sb, orgId);
    return res.status(200).json({ projects: await listProjects(p => callSaved(sb, conn, p)) });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e instanceof VercelError) return res.status(e.status).json({ error: e.message, reason: e.kind });
    console.error("[vercel]", action, (e as Error)?.message);
    return res.status(500).json({ error: "処理に失敗しました。時間をおいて、もう一度お試しください。" });
  }
}
