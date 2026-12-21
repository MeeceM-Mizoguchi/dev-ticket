// ============================================================
// Vercel のつなぎ先を、GitHub のデプロイの記録から自動で結びつける（KAIZEN202612-068）。
//
// 結びつけが無く、人が外していないリポジトリで、「インフラ」を開いたときに動く。
//   ① GitHub のデプロイの記録から、vercel[bot] が作った本番（Production）のデプロイを1件探し、その環境の URL を読む
//   ② 組織の接続のキーを1つずつ使い、Vercel の API（GET /v13/deployments/{URL のホスト名}）でそのデプロイを読む
//   ③ 読める接続が1つだけで、Vercel のプロジェクトの GitHub のリポジトリが同じなら、結びつけて保存する
//      2つ以上なら候補を返すだけ、0なら（記録にある）Vercel のチーム名・プロジェクト名を返すだけで、保存しない
// URL の文字（プロジェクト名-ハッシュ-チーム）は切り分けない。どちらにも「-」が入るため、Vercel の API で調べる。
// 人が外したリポジトリは vercel_link_optouts（supabase/add_vercel_link_optouts_KAIZEN202612-068.sql）に残し、自動では結びつけ直さない。
// その表が無いあいだは、人が外したかを確かめられないので、自動の結びつけは動かさない。
// Vercel の設定は変えない。デプロイもしない。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import type { FlowGh } from "./githubFlow.js";
import { callSaved, forgetProd, isMissingTable, loadConnections, multiReady, vercelReady, VercelError, type VercelConnection } from "./vercel.js";

/**
 * linked   … 自動で結びつけて保存した
 * many     … 読める接続が2つ以上。candidates から人が選ぶ
 * none     … どの接続でも読めない。teamName・projectName は GitHub の記録から分かったもの（分からなければ null）
 * mismatch … 読めたが、その Vercel のプロジェクトはこのリポジトリにつながっていない
 */
export interface VercelAuto {
  state: "linked" | "many" | "none" | "mismatch";
  /** 根拠の文（画面にそのまま出す） */
  basis: string;
  teamName: string | null;
  projectName: string | null;
  candidates: { connectionId: string; projectName: string }[];
}

const day = (iso: unknown) => new Date(String(iso)).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric" });
/** 1回の呼び出しで画面を待たせる上限 */
const READ_TIMEOUT_MS = 4_000;
/** 保存しなかった結果を使い続ける時間（インフラを開くたびに Vercel を呼ばないため） */
const KEEP_MS = 10 * 60_000;
const kept = new Map<string, { at: number; result: VercelAuto | null }>();

/** 人が結びつけを外したか。表が無いあいだは null（確かめられない） */
async function optedOut(sb: SupabaseClient, orgId: string, repo: string): Promise<boolean | null> {
  const { data, error } = await sb.from("vercel_link_optouts").select("repo").eq("organization_id", orgId).eq("repo", repo).maybeSingle();
  if (error) {
    if (!isMissingTable(error)) console.error("[vercel auto] optout", error.message);
    return null;
  }
  return !!data;
}

/** 人が結びつけを外した・結びつけ直したことを残す。表が無いあいだは何もしない */
export async function rememberUnlink(sb: SupabaseClient, orgId: string, repo: string, by: string | null, unlinked: boolean) {
  const q = unlinked
    ? sb.from("vercel_link_optouts").upsert({ organization_id: orgId, repo, unlinked_by_name: by, unlinked_at: new Date().toISOString() }, { onConflict: "organization_id,repo" })
    : sb.from("vercel_link_optouts").delete().eq("organization_id", orgId).eq("repo", repo);
  const { error } = await q;
  if (error && !isMissingTable(error)) console.error("[vercel auto] remember", error.message);
}

/** GitHub の記録にある Vercel のログの URL（https://vercel.com/{チーム}/{プロジェクト}/…）から、チームとプロジェクトの名前 */
function namesOf(url: unknown): { teamName: string | null; projectName: string | null } {
  try {
    const u = new URL(String(url ?? ""));
    if (u.hostname !== "vercel.com") return { teamName: null, projectName: null };
    const [team, project] = u.pathname.split("/").filter(Boolean).map(decodeURIComponent);
    return { teamName: team ?? null, projectName: project ?? null };
  } catch {
    return { teamName: null, projectName: null };
  }
}

/** vercel[bot] が作った、いちばん新しい本番のデプロイと、その環境の URL。見つからなければ null */
async function lastProdDeploy(gh: FlowGh) {
  const list = ((await gh(`/deployments?environment=Production&per_page=30`)) ?? []) as any[];
  const d = (Array.isArray(list) ? list : []).find(x => String(x?.creator?.login ?? "") === "vercel[bot]");
  if (!d) return null;
  const statuses = ((await gh(`/deployments/${encodeURIComponent(String(d.id))}/statuses?per_page=10`)) ?? []) as any[];
  const s = (Array.isArray(statuses) ? statuses : []).find(x => x?.environment_url);
  if (!s) return null;
  let host: string;
  try { host = new URL(String(s.environment_url)).host; } catch { return null; }
  if (!host) return null;
  return { host, createdAt: String(d.created_at ?? ""), ...namesOf(s.log_url ?? s.target_url) };
}

/** そのデプロイの Vercel のプロジェクトを読める接続 */
async function readersOf(sb: SupabaseClient, conns: VercelConnection[], host: string) {
  const found = await Promise.all(conns.map(async conn => {
    try {
      const d = await callSaved(sb, conn, `/v13/deployments/${encodeURIComponent(host)}`, { timeoutMs: READ_TIMEOUT_MS });
      return d?.projectId ? [{ conn, projectId: String(d.projectId), projectName: String(d.name ?? "") }] : [];
    } catch (e) {
      if (!(e instanceof VercelError)) console.error("[vercel auto] read", (e as Error)?.message);
      return [];
    }
  }));
  return found.flat();
}

/**
 * 結びつけの無いリポジトリで、GitHub のデプロイの記録から Vercel のプロジェクトを探し、1つに決まれば結びつけて保存する。
 * 調べられないとき（表が無い・人が外した・記録が無い・GitHub を読めない）は null
 */
export async function autoLinkVercel(
  sb: SupabaseClient, gh: FlowGh, orgId: string | null, repo: string, linkedBy: string,
): Promise<VercelAuto | null> {
  if (!orgId || !await vercelReady(sb)) return null;
  const out = await optedOut(sb, orgId, repo);
  if (out !== false) return null;
  // 接続を足した・つなぎ直したら、覚えておいた結果を使わない
  const conns = (await loadConnections(sb, orgId)).filter(c => c.state === "ok");
  const key = `${orgId}|${repo}|${conns.map(c => `${c.id}:${c.connectedAt}`).join(",")}`;
  const k = kept.get(key);
  if (k && Date.now() - k.at < KEEP_MS) return k.result;
  const keep = (result: VercelAuto | null) => { kept.set(key, { at: Date.now(), result }); return result; };

  const deploy = await lastProdDeploy(gh).catch(() => null);
  if (!deploy) return keep(null);
  const basis = `GitHub のデプロイの記録から自動でセットしました（${day(deploy.createdAt)}）`;
  const base = { basis, teamName: deploy.teamName, projectName: deploy.projectName, candidates: [] as VercelAuto["candidates"] };
  const readers = conns.length ? await readersOf(sb, conns, deploy.host) : [];
  if (readers.length > 1) {
    return keep({ ...base, state: "many", candidates: readers.map(r => ({ connectionId: r.conn.id, projectName: r.projectName })) });
  }
  if (!readers.length) return keep({ ...base, state: "none" });

  const { conn, projectId } = readers[0];
  const p = await callSaved(sb, conn, `/v9/projects/${encodeURIComponent(projectId)}`, { timeoutMs: READ_TIMEOUT_MS }).catch(() => null);
  const linked = p?.link?.type === "github" ? `${p.link.org}/${p.link.repo}` : "";
  const projectName = String(p?.name ?? readers[0].projectName);
  // 別のリポジトリのプロジェクトをつなぐと、関係の無い本番の設定を変えてしまう（handleLink と同じ確かめ）
  if (!p || linked.toLowerCase() !== repo.toLowerCase()) return keep({ ...base, projectName, state: "mismatch" });

  // 保存の中身は、人が結びつけるとき（api/vercel/[action].ts の handleLink）と同じ。
  // 読んでいるあいだに人が結びつけていたら、上書きしない
  const multi = await multiReady(sb);
  const { error } = await sb.from("vercel_links").upsert({
    organization_id: orgId, repo, vercel_project_id: String(p.id), vercel_project_name: projectName,
    prod_info: null, url_info: null, linked_by_name: linkedBy, linked_at: new Date().toISOString(),
    ...(multi ? { connection_id: conn.id } : {}),
  }, { onConflict: "organization_id,repo", ignoreDuplicates: true });
  if (error) { console.error("[vercel auto] link", error.message); return null; }
  await forgetProd(sb, orgId, repo);
  kept.delete(key);
  return { ...base, projectName, state: "linked" };
}
