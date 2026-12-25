// ============================================================
// Vercel 連携の設定（ENHA2-063-2）。プロジェクトの設定の「インフラ」から呼ばれる。
//
//   GET  /api/vercel/status?orgId=                  → 接続の一覧と使っている所・リポジトリごとの紐づけ
//   GET  /api/vercel/projects?orgId=&connectionId=  → 保存したキーで読める Vercel のプロジェクト
//   POST /api/vercel/connect    { orgId?, connectionId?, name?, token, teamId?, expiresInDays }
//                                 → キーを確かめて保存する（connectionId があれば、その接続のキーを入れ替える）。チームが決まらなければ { teams }
//   POST /api/vercel/rename     { orgId?, connectionId, name }
//   POST /api/vercel/link       { orgId?, repo, vercelProjectId, connectionId? } → 紐づける（vercelProjectId が空なら外す）
//   POST /api/vercel/disconnect { orgId?, connectionId? }                        → 接続を消す。使っている所があれば消さずに止める
//   GET  /api/vercel/protection?orgId=&repo=          → 結びつけた Vercel のプロジェクトの、ログインを求める保護の今の状態（KAIZEN202612-087）
//   POST /api/vercel/protect    { orgId?, repo, open } → open が true なら保護を外す。false なら Standard Protection に戻す
//                                                        （状態は DB に保存せず、毎回 Vercel から読む）
//
// 接続は組織で複数持てる（KAIZEN202612-050）。SQL（add_infra_places_KAIZEN202612-050.sql）を当てる前は今までどおり1つだけで、
// connectionId・name は使わず、disconnect は紐づけも一緒に消す。
// 使えるのは、オーナー・管理者だけ（roles の権限では配らない。キーには Vercel の設定を変えられる権限があるため）。
// orgId が効くのはオーナーだけ。管理者は自分の組織だけを扱える。
// 保存したキーは、どの応答にも入れない。
// ============================================================
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { encryptSecret } from "../_lib/secretBox.js";
import {
  atConnection, callSaved, callVercel, changeProtection, connectionFor, forgetProd, isMissingTable, listProjects, loadConnections, loadLink, multiReady, readProtection,
  reconnectMessage, teamsOf, tokenExpiry, vercelReady, VercelError, type VercelConnection, type VercelLink,
} from "../_lib/vercel.js";
import { rememberUnlink } from "../_lib/vercelAutoLink.js";

const NAME_MAX = 50;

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

/** 組織の結びつけ。connection は、使っている接続（決められなければ null） */
async function orgLinks(sb: SupabaseClient, orgId: string, list: VercelConnection[]) {
  const { data, error } = await sb.from("vercel_links").select("*").eq("organization_id", orgId).order("repo", { ascending: true });
  if (error) throw new Error(error.message);
  return ((data ?? []) as any[]).map(l => ({
    repo: String(l.repo), projectId: String(l.vercel_project_id), projectName: String(l.vercel_project_name), connection: connectionFor(list, l.connection_id),
  }));
}

/** 接続を使っている所 */
export interface Usage { repo: string; projects: string[]; vercelProjectName: string }
async function usagesOf(sb: SupabaseClient, orgId: string, list: VercelConnection[], conn: VercelConnection): Promise<Usage[]> {
  const [links, repos] = await Promise.all([orgLinks(sb, orgId, list), orgRepos(sb, orgId)]);
  return links.filter(l => l.connection?.id === conn.id)
    .map(l => ({ repo: l.repo, projects: repos.find(r => r.repo === l.repo)?.projects ?? [], vercelProjectName: l.projectName }));
}

async function handleStatus(sb: SupabaseClient, orgId: string, res: any) {
  if (!await vercelReady(sb)) return res.status(200).json({ ready: false });
  const list = await loadConnections(sb, orgId);
  const [repos, links] = await Promise.all([orgRepos(sb, orgId), orgLinks(sb, orgId, list)]);
  const shown = (c: VercelConnection) => ({
    id: c.id, name: c.name, state: c.state, teamName: c.teamName, expiresAt: c.expiresAt,
    connectedByName: c.connectedByName, connectedAt: c.connectedAt,
    usedBy: links.filter(l => l.connection?.id === c.id)
      .map((l): Usage => ({ repo: l.repo, projects: repos.find(r => r.repo === l.repo)?.projects ?? [], vercelProjectName: l.projectName })),
  });
  return res.status(200).json({
    ready: true,
    connections: list.map(shown),
    // 接続が1つだけだったときの画面が読む
    connection: list.length ? shown(list[0]) : null,
    repos: repos.map(r => {
      const l = links.find(x => x.repo === r.repo);
      return { ...r, vercelProjectId: l?.projectId ?? null, vercelProjectName: l?.projectName ?? null, connectionId: l?.connection?.id ?? null };
    }),
  });
}

/** 指定した接続（この組織のもの）。指定が無ければ、1つだけならそれ */
function pickConnection(list: VercelConnection[], id: string): VercelConnection {
  if (!list.length) throw new HttpError(409, "Vercel に接続していません。先にキーを貼って接続してください。");
  const conn = connectionFor(list, id);
  if (!conn) throw new HttpError(id ? 404 : 400, id ? "接続が見つかりません。ほかの人が外した可能性があります。画面を読み直してください。" : "使う接続を選んでください。");
  return conn;
}

/** 使える接続。無ければ理由を付けて止める */
function usable(conn: VercelConnection): VercelConnection {
  if (conn.state !== "ok") throw new HttpError(409, reconnectMessage(conn.state));
  return conn;
}

/** 接続の名前。空なら fallback（使われていれば番号を付ける） */
function connectionName(raw: unknown, list: VercelConnection[], self: string, fallback = ""): string {
  const taken = (n: string) => list.some(c => c.id !== self && c.name === n);
  let name = String(raw ?? "").trim();
  if (name.length > NAME_MAX) throw new HttpError(400, `接続の名前は ${NAME_MAX} 文字までです。`);
  if (!name && fallback) {
    name = fallback.slice(0, NAME_MAX);
    for (let i = 2; taken(name); i++) name = `${fallback.slice(0, NAME_MAX - 5)} ${i}`;
  }
  if (!name) throw new HttpError(400, "接続の名前を入力してください。");
  if (taken(name)) throw new HttpError(409, `「${name}」という名前の接続は、もうあります。別の名前にしてください。`);
  return name;
}
const nameTaken = (e: { code?: string } | null) => {
  if (e?.code === "23505") throw new HttpError(409, "同じ名前の接続が、もうあります。別の名前にしてください。");
};

async function handleConnect(sb: SupabaseClient, caller: Caller, orgId: string, body: any, res: any) {
  const token = String(body.token ?? "").trim();
  if (!token) throw new HttpError(400, "Vercel で作ったキーを貼ってください。");
  const days = body.expiresInDays === null ? null : Number(body.expiresInDays);
  if (days !== null && (!Number.isInteger(days) || days < 1 || days > 3650)) throw new HttpError(400, "キーの期限を選んでください。");

  const [multi, list] = await Promise.all([multiReady(sb), loadConnections(sb, orgId)]);
  const id = String(body.connectionId ?? "");
  // 名前も接続も指定しないのは、接続が1つだけだったときの画面。今ある接続のキーを入れ替える
  const old = id || (body.name === undefined && list.length) ? pickConnection(list, id) : null;
  if (multi && !old) connectionName(body.name, list, "", "Vercel");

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
  const row = {
    token_cipher: encryptSecret(token, "vercel-token"), team_id: team.id, team_name: team.name,
    expires_at: expiresAt, invalid_at: null, connected_by: caller.id, connected_by_name: caller.name, connected_at: new Date().toISOString(),
  };
  if (!multi) {
    const { error } = await sb.from("vercel_connections").upsert({ organization_id: orgId, ...row }, { onConflict: "organization_id" });
    if (error) throw new Error(error.message);
    return res.status(200).json({ ok: true, connected: true, projects: projects.length });
  }
  if (old) {
    // 別のチームのキーに変えると、今の結びつけ先が読めなくなる
    if (old.teamId !== team.id && (await usagesOf(sb, orgId, list, old)).length) {
      throw new HttpError(409, `このキーは、今の接続（${old.teamName ?? "今のチーム"}）とは別のチームのものです。この接続は使っている所があるので、入れ替えられません。新しい接続として登録してください。`);
    }
    const { data, error } = await atConnection(sb.from("vercel_connections").update(row), old).select("id");
    if (error) throw new Error(error.message);
    if (!data?.length) throw new HttpError(404, "接続が見つかりません。画面を読み直してください。");
    return res.status(200).json({ ok: true, connected: true, projects: projects.length, connectionId: old.id });
  }
  const { data, error } = await sb.from("vercel_connections")
    .insert({ organization_id: orgId, name: connectionName(body.name, list, "", team.name ?? "Vercel"), ...row }).select("id");
  nameTaken(error);
  if (error) throw new Error(error.message);
  return res.status(200).json({ ok: true, connected: true, projects: projects.length, connectionId: String((data as any[])[0].id) });
}

async function handleRename(sb: SupabaseClient, orgId: string, body: any, res: any) {
  if (!await multiReady(sb)) throw new HttpError(409, "接続に名前を付ける準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  const list = await loadConnections(sb, orgId);
  const conn = pickConnection(list, String(body.connectionId ?? ""));
  const name = connectionName(body.name, list, conn.id);
  const { error } = await atConnection(sb.from("vercel_connections").update({ name }), conn);
  nameTaken(error);
  if (error) throw new Error(error.message);
  return res.status(200).json({ ok: true, name });
}

async function handleLink(sb: SupabaseClient, caller: Caller, orgId: string, body: any, res: any) {
  const repo = String(body.repo ?? "").trim();
  const projectId = String(body.vercelProjectId ?? "").trim();
  // 外すだけなら、どのプロジェクトにも登録されていないリポジトリでもできる（残った結びつけを片付けられるように）
  if (projectId && !(await orgRepos(sb, orgId)).some(r => r.repo === repo)) {
    throw new HttpError(400, `リポジトリ「${repo}」は、この組織のプロジェクトに登録されていません。`);
  }
  if (!projectId) {
    const { error } = await sb.from("vercel_links").delete().eq("organization_id", orgId).eq("repo", repo);
    if (error) throw new Error(error.message);
    await forgetProd(sb, orgId, repo);
    // 人が外したリポジトリは、GitHub のデプロイの記録から自動で結びつけ直さない（KAIZEN202612-068）
    await rememberUnlink(sb, orgId, repo, caller.name, true);
    return res.status(200).json({ ok: true, vercelProjectId: null });
  }
  if (!/^[\w-]{1,100}$/.test(projectId)) throw new HttpError(400, "Vercel のプロジェクトの指定が不正です。");
  const [multi, list] = await Promise.all([multiReady(sb), loadConnections(sb, orgId)]);
  const wanted = String(body.connectionId ?? "") || (await orgLinks(sb, orgId, list)).find(l => l.repo === repo)?.connection?.id || "";
  const conn = usable(pickConnection(list, wanted));
  const p = await callSaved(sb, conn, `/v9/projects/${encodeURIComponent(projectId)}`);
  const linked = p?.link?.type === "github" ? `${p.link.org}/${p.link.repo}` : "";
  // 別のリポジトリのプロジェクトをつなぐと、関係の無い本番の設定を変えてしまう
  if (linked.toLowerCase() !== repo.toLowerCase()) {
    throw new HttpError(400, `Vercel の「${p?.name ?? projectId}」は、リポジトリ「${repo}」につながっていません。`);
  }
  const { error } = await sb.from("vercel_links").upsert({
    organization_id: orgId, repo, vercel_project_id: String(p.id), vercel_project_name: String(p.name),
    prod_info: null, url_info: null, linked_by_name: caller.name, linked_at: new Date().toISOString(),
    ...(multi ? { connection_id: conn.id } : {}),
  }, { onConflict: "organization_id,repo" });
  if (error?.code === "23503") throw new HttpError(409, "選んだ接続を、ほかの人が外しました。画面を読み直してください。");
  if (error) throw new Error(error.message);
  if (multi) {
    // 前の Vercel のプロジェクトで選んだ「つなぐ DB」の状態を残さない（環境変数そのものは、前のプロジェクトに残る）
    const { error: e } = await sb.from("vercel_env_dbs").delete().eq("organization_id", orgId).eq("repo", repo).neq("vercel_project_id", String(p.id));
    if (e && !isMissingTable(e)) throw new Error(e.message);
  }
  await forgetProd(sb, orgId, repo);
  await rememberUnlink(sb, orgId, repo, caller.name, false);
  return res.status(200).json({ ok: true, vercelProjectId: String(p.id), vercelProjectName: String(p.name) });
}

async function handleDisconnect(sb: SupabaseClient, orgId: string, body: any, res: any) {
  if (await multiReady(sb)) {
    const list = await loadConnections(sb, orgId);
    const conn = pickConnection(list, String(body.connectionId ?? ""));
    const usedBy = await usagesOf(sb, orgId, list, conn);
    const inUse = (names: string) => new HttpError(409, `この接続は ${names} で使っているので、外せません。先に、そのリポジトリの結びつけを外すか、別の接続に変えてください。`);
    if (usedBy.length) throw inUse(usedBy.map(u => `${u.projects.length ? `「${u.projects.join("」「")}」の ` : ""}${u.repo}`).join("、"));
    const { error } = await atConnection(sb.from("vercel_connections").delete(), conn);
    // 確かめたあとに、ほかの人が使い始めた
    if (error?.code === "23503") throw inUse("ほかのリポジトリ");
    if (error) throw new Error(error.message);
    return res.status(200).json({ ok: true });
  }
  // キーを先に消す。紐づけの削除に失敗しても、キーは残らない
  for (const table of ["vercel_connections", "vercel_links"]) {
    const { error } = await sb.from(table).delete().eq("organization_id", orgId);
    if (error) throw new Error(error.message);
  }
  await forgetProd(sb, orgId);
  return res.status(200).json({ ok: true });
}

/** リポジトリに結びつけた Vercel のプロジェクト（この組織のもの）。結びつけが無い・キーが使えないときは止める */
async function linkedProject(sb: SupabaseClient, orgId: string, rawRepo: unknown): Promise<VercelLink> {
  const repo = String(rawRepo ?? "").trim();
  if (!repo) throw new HttpError(400, "リポジトリを指定してください。");
  const link = await loadLink(sb, orgId, repo);
  if (!link) throw new HttpError(404, `リポジトリ「${repo}」は、Vercel のプロジェクトに結びつけていません。画面を読み直してください。`);
  if (link.conn.state !== "ok") throw new HttpError(409, reconnectMessage(link.conn.state));
  return link;
}

async function handleProtect(sb: SupabaseClient, orgId: string, body: any, res: any) {
  if (typeof body.open !== "boolean") throw new HttpError(400, "外すか戻すかを指定してください。");
  const link = await linkedProject(sb, orgId, body.repo);
  return res.status(200).json({ ok: true, protection: await changeProtection(sb, link, body.open) });
}

const METHODS: Record<string, "GET" | "POST"> = {
  status: "GET", projects: "GET", connect: "POST", rename: "POST", link: "POST", disconnect: "POST", protection: "GET", protect: "POST",
};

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
    if (action === "rename") return await handleRename(sb, orgId, body, res);
    if (action === "disconnect") return await handleDisconnect(sb, orgId, body, res);
    if (action === "protection") return res.status(200).json({ protection: await readProtection(sb, await linkedProject(sb, orgId, req.query?.repo)) });
    if (action === "protect") return await handleProtect(sb, orgId, body, res);
    const conn = usable(pickConnection(await loadConnections(sb, orgId), String(req.query?.connectionId ?? "")));
    return res.status(200).json({ projects: await listProjects(p => callSaved(sb, conn, p)) });
  } catch (e) {
    if (e instanceof HttpError) return res.status(e.status).json({ error: e.message });
    if (e instanceof VercelError) return res.status(e.status).json({ error: e.message, reason: e.kind });
    console.error("[vercel]", action, (e as Error)?.message);
    return res.status(500).json({ error: "処理に失敗しました。時間をおいて、もう一度お試しください。" });
  }
}
