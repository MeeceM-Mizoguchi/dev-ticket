// ============================================================
// GitHub連携：dev・stg・main・production のブランチの流れ（ENHA2-061）
//
// ここには「DBの記録の読み書き」と「どのチケットがどのブランチに入っているかの計算」を置く。
// 権限の確認・PRの作成・マージの実行は api/github/[resource].ts が行う。
//
// ★ 済／未はDBの記録ではなく GitHub の実際の状態から求める ★
//   1. GitHub のPRの一覧（マージ済み）を古い順にたどり、開発ブランチからどこまで入ったかを求める
//   2. PRを使わずにマージされたものは、コミットが親のブランチに含まれているか（compare）で拾う
//   DBに持つのは「ブランチの中のチケット」と、1・2の控えだけ。
//
// 表は supabase/add_github_branch_flow.sql。SQL を当てる前は flowReady が false を返し、
// 呼び出し側は今までどおりの動き（番号での紐づけ・既定ブランチへの squash）に落とす。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { isElsewhere, loadEnvPlaces } from "./envPlaces.js";
import { loadLink, prodPending, vercelProd, vercelReady, type VercelProd } from "./vercel.js";

/** 環境の設定が無いリポジトリの、親のブランチ（進む順）。開発ブランチ・まとめのブランチの名前には使わせない */
export const FLOW_PARENTS = ["dev", "stg", "main", "production"] as const;

export type FlowKind = "dev" | "bundle" | "hotfix";
/** token とリポジトリを済ませた GitHub の呼び出し。失敗は status を持つ例外 */
export type FlowGh = (path: string, init?: { method?: string; body?: unknown }) => Promise<any>;

export interface FlowBranchRow {
  id: number; name: string; kind: FlowKind; parent_branch: string;
  base_sha: string | null; head_sha: string | null;
  /** コミット → 親 → "yes"（入っている）／入っていなかったときの親の先頭 */
  contained: Record<string, Record<string, string>>;
  created_at: string; deleted_at: string | null;
}
export interface FlowTicketRow { branch_id: number; ticket_id: string; implemented_at: string | null; implemented_sha: string | null }
export interface FlowMergeRow {
  pr_number: number; source_branch: string; target_branch: string; head_branch: string; head_sha: string | null;
  state: "open" | "conflict" | "merged" | "closed"; direct: boolean; pull_down: boolean; ticket_ids: string[];
  merge_sha: string | null; message: string | null; merged_at: string | null; created_at: string;
}
export interface FlowRows {
  branches: FlowBranchRow[]; tickets: FlowTicketRow[];
  members: { bundle_id: number; branch_id: number }[]; merges: FlowMergeRow[];
}

/** 本番のブランチが分からないときに画面へ出す材料 */
export type ProdHelp =
  | { kind: "workflow"; path: string; job: string; runsOn: string }
  | { kind: "not-deployed"; path: string; job: string }
  | { kind: "no-job"; paths: string[] }
  | { kind: "no-workflow" }
  | { kind: "other-branch"; refs: string[] }
  | { kind: "permission" };

const statusOf = (e: unknown) => Number((e as any)?.status ?? 0);

// ── DB ───────────────────────────────────────────────────────

const READY_TTL_MS = 60_000;
let readyCache: { at: number; ok: boolean } | null = null;

/** 表があるか（SQL を当てる前は false）。当てたあと、この時間のうちに切り替わる */
export async function flowReady(sb: SupabaseClient): Promise<boolean> {
  const now = Date.now();
  if (readyCache && now - readyCache.at < READY_TTL_MS) return readyCache.ok;
  const { error } = await sb.from("github_flow_branch_tickets").select("implemented_sha").limit(1);
  if (!error) { readyCache = { at: now, ok: true }; return true; }
  const msg = String(error.message ?? "");
  // 表が無いと分かったときだけ覚える。一時的な失敗は覚えない
  if (error.code === "42P01" || error.code === "PGRST205" || error.code === "42703" || msg.includes("github_flow")) {
    readyCache = { at: now, ok: false };
    return false;
  }
  return readyCache?.ok ?? false;
}

const PAGE = 1000;
/** 1回で返る上限（1000件）を超えても取りこぼさない。並びは呼び出し側で2つ重ねる（BUG-01） */
async function allRows(make: () => any): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await make().range(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...((data ?? []) as any[]));
    if ((data ?? []).length < PAGE) return out;
  }
}

const BRANCH_COLS = "id, name, kind, parent_branch, base_sha, head_sha, contained, created_at, deleted_at";
const MERGE_COLS = "pr_number, source_branch, target_branch, head_branch, head_sha, state, direct, pull_down, "
  + "ticket_ids, merge_sha, message, merged_at, created_at";

export async function loadFlowRows(sb: SupabaseClient, projectId: string, repo: string): Promise<FlowRows> {
  const [branches, tickets, members, merges] = await Promise.all([
    allRows(() => sb.from("github_flow_branches").select(BRANCH_COLS)
      .eq("project_id", projectId).eq("repo", repo)
      .order("created_at", { ascending: true }).order("id", { ascending: true })),
    allRows(() => sb.from("github_flow_branch_tickets")
      .select("branch_id, ticket_id, implemented_at, implemented_sha").eq("project_id", projectId)
      .order("branch_id", { ascending: true }).order("ticket_id", { ascending: true })),
    allRows(() => sb.from("github_flow_branch_members")
      .select("bundle_id, branch_id").eq("project_id", projectId)
      .order("bundle_id", { ascending: true }).order("branch_id", { ascending: true })),
    allRows(() => sb.from("github_flow_merges").select(MERGE_COLS)
      .eq("project_id", projectId).eq("repo", repo)
      .order("pr_number", { ascending: true }).order("id", { ascending: true })),
  ]);
  const ids = new Set(branches.map(b => Number(b.id)));
  const inBundle = members.filter(m => ids.has(Number(m.bundle_id)))
    .map(m => ({ bundle_id: Number(m.bundle_id), branch_id: Number(m.branch_id) }));
  // まとめのブランチの中身は、そこへマージした記録からも分かる
  const byName = new Map(branches.map(b => [String(b.name), b]));
  for (const m of merges as FlowMergeRow[]) {
    const s = byName.get(m.source_branch), t = byName.get(m.target_branch);
    if (m.state !== "merged" || !s || t?.kind !== "bundle") continue;
    const pair = { bundle_id: Number(t.id), branch_id: Number(s.id) };
    if (!inBundle.some(x => x.bundle_id === pair.bundle_id && x.branch_id === pair.branch_id)) inBundle.push(pair);
  }
  return {
    branches: branches.map(b => ({ ...b, id: Number(b.id), contained: b.contained ?? {} })),
    tickets: tickets.filter(t => ids.has(Number(t.branch_id))).map(t => ({ ...t, branch_id: Number(t.branch_id) })),
    members: inBundle,
    merges: merges as FlowMergeRow[],
  };
}

/** 名前の一致するブランチの記録を1件 */
export async function findFlowBranch(sb: SupabaseClient, projectId: string, repo: string, name: string): Promise<FlowBranchRow | null> {
  const { data } = await sb.from("github_flow_branches").select(BRANCH_COLS)
    .eq("project_id", projectId).eq("repo", repo).eq("name", name).maybeSingle();
  return data ? ({ ...(data as any), id: Number((data as any).id) }) : null;
}

export async function saveFlowBranch(sb: SupabaseClient, projectId: string, repo: string, b: {
  name: string; kind: FlowKind; parent?: string; baseSha?: string | null; headSha?: string | null;
  by?: { id: string; name: string } | null;
}): Promise<number> {
  const { data, error } = await sb.from("github_flow_branches").upsert({
    project_id: projectId, repo, name: b.name, kind: b.kind,
    ...(b.parent !== undefined ? { parent_branch: b.parent } : {}),
    ...(b.baseSha !== undefined ? { base_sha: b.baseSha } : {}),
    ...(b.headSha !== undefined ? { head_sha: b.headSha } : {}),
    ...(b.by ? { created_by: b.by.id, created_by_name: b.by.name } : {}),
    deleted_at: null, updated_at: new Date().toISOString(),
  }, { onConflict: "project_id,repo,name" }).select("id").single();
  if (error) throw new Error(error.message);
  return Number((data as any).id);
}

export async function patchFlowBranch(sb: SupabaseClient, id: number, patch: Record<string, unknown>) {
  const { error } = await sb.from("github_flow_branches")
    .update({ ...patch, updated_at: new Date().toISOString() }).eq("id", id);
  if (error) console.error("[github flow] branch", error.message);
}

/** ブランチにチケットを入れる。もう入っているものの「実装し終えた日時」は変えない */
export async function addFlowTickets(sb: SupabaseClient, projectId: string, branchId: number, ticketIds: string[]) {
  if (!ticketIds.length) return;
  const { error } = await sb.from("github_flow_branch_tickets").upsert(
    ticketIds.map(id => ({ branch_id: branchId, ticket_id: id, project_id: projectId })),
    { onConflict: "branch_id,ticket_id", ignoreDuplicates: true });
  if (error) throw new Error(error.message);
}

/** チケットの変更がブランチに入り終えた（PRを作った） */
export async function markImplemented(sb: SupabaseClient, branchId: number, ticketIds: string[], at: string, sha: string | null) {
  if (!ticketIds.length) return;
  const { error } = await sb.from("github_flow_branch_tickets")
    .update({ implemented_at: at, implemented_sha: sha }).eq("branch_id", branchId).in("ticket_id", ticketIds);
  if (error) throw new Error(error.message);
}

/**
 * まだ実装していないチケットを、keep 以外のブランチから外す（1つのチケットの作業中のブランチは1本）。
 * 外したあと空になり、まだ push もされていないブランチの記録は消す（選び直しただけのものを残さない）。
 */
export async function releaseFlowTickets(sb: SupabaseClient, rows: FlowRows, keep: number, ticketIds: string[]) {
  const drop = rows.tickets.filter(t => t.branch_id !== keep && !t.implemented_at && ticketIds.includes(t.ticket_id));
  for (const id of new Set(drop.map(t => t.branch_id))) {
    const gone = drop.filter(t => t.branch_id === id).map(t => t.ticket_id);
    const { error } = await sb.from("github_flow_branch_tickets").delete()
      .eq("branch_id", id).in("ticket_id", gone).is("implemented_at", null);
    if (error) throw new Error(error.message);
    const b = rows.branches.find(x => x.id === id);
    const left = rows.tickets.some(t => t.branch_id === id && !gone.includes(t.ticket_id));
    if (b && b.kind !== "bundle" && !b.head_sha && !left) await sb.from("github_flow_branches").delete().eq("id", id);
  }
}

export async function addFlowMember(sb: SupabaseClient, projectId: string, bundleId: number, branchId: number) {
  const { error } = await sb.from("github_flow_branch_members").upsert(
    { bundle_id: bundleId, branch_id: branchId, project_id: projectId },
    { onConflict: "bundle_id,branch_id", ignoreDuplicates: true });
  if (error) throw new Error(error.message);
}

export async function saveFlowMerge(
  sb: SupabaseClient, projectId: string, repo: string, number: number,
  row: Pick<FlowMergeRow, "source_branch" | "target_branch" | "head_branch"> & Partial<FlowMergeRow> & { actor_name?: string },
) {
  const { error } = await sb.from("github_flow_merges").upsert(
    { project_id: projectId, repo, pr_number: number, ...row, updated_at: new Date().toISOString() },
    { onConflict: "project_id,repo,pr_number" });
  if (error) throw new Error(error.message);
}

export async function findFlowMerge(sb: SupabaseClient, projectId: string, repo: string, number: number): Promise<FlowMergeRow | null> {
  const { data } = await sb.from("github_flow_merges").select(MERGE_COLS)
    .eq("project_id", projectId).eq("repo", repo).eq("pr_number", number).maybeSingle();
  return (data as any) ?? null;
}

/** 開いている画面に「読み直して」と知らせる目印を進める。画面はこの日時を見ている */
export async function touchFlow(sb: SupabaseClient, projectId: string, repo: string) {
  const { error } = await sb.from("github_flow_repos").upsert(
    { project_id: projectId, repo, changed_at: new Date().toISOString() }, { onConflict: "project_id,repo" });
  if (error) console.error("[github flow] changed_at", error.message);
}

// ── 環境の URL（KAIZEN202612-045）─────────────────────────────

const ENV_URL_MAX = 2000;

/**
 * 登録する URL の形を確かめる。空なら登録を消す（url が空）。
 * 画面でも同じことを確かめる（src/app/lib/githubFlow.ts の envUrlError）
 */
export function parseEnvUrl(raw: unknown): { url: string } | { error: string } {
  const url = String(raw ?? "").trim();
  if (!url) return { url: "" };
  const bad = { error: "URL は http:// か https:// で始まる形で入力してください。" };
  if (!/^https?:\/\//i.test(url) || /\s/.test(url)) return bad;
  if (url.length > ENV_URL_MAX) return { error: `URL は ${ENV_URL_MAX} 文字までです。` };
  try { return new URL(url).hostname ? { url } : bad; } catch { return bad; }
}

/**
 * 登録した環境の URL（親のブランチ名 → URL）。
 * 列がまだ無い（add_github_flow_env_urls_KAIZEN202612-045.sql の実行前）ときは null
 */
export async function loadEnvUrls(sb: SupabaseClient, projectId: string, repo: string): Promise<Record<string, string> | null> {
  const { data, error } = await sb.from("github_flow_repos").select("env_urls")
    .eq("project_id", projectId).eq("repo", repo).maybeSingle();
  if (error) {
    if (error.code !== "42703") console.error("[github flow] env_urls", error.message);
    return null;
  }
  return Object.fromEntries(Object.entries((data as any)?.env_urls ?? {}).filter(([, u]) => typeof u === "string" && u)) as Record<string, string>;
}

/** 環境の URL を1つ書き換える。url が空なら登録を消す。目印も進めて、開いているほかの画面に知らせる */
export async function saveEnvUrl(
  sb: SupabaseClient, projectId: string, repo: string, current: Record<string, string>, branch: string, url: string,
): Promise<{ envUrls: Record<string, string>; recordUrls: Record<string, string>; changedAt: string | null }> {
  const envUrls = { ...current };
  if (url) envUrls[branch] = url; else delete envUrls[branch];
  const { data, error } = await sb.from("github_flow_repos").upsert(
    { project_id: projectId, repo, env_urls: envUrls, changed_at: new Date().toISOString() }, { onConflict: "project_id,repo" })
    .select("prod_help, changed_at").single();
  if (error) throw new Error(error.message);
  return { envUrls, recordUrls: (data as any)?.prod_help?.urls ?? {}, changedAt: (data as any)?.changed_at ?? null };
}

// ── 環境の設定（ENHA2-062）────────────────────────────────────

/** 環境のブランチと、次に進む先（ほかの環境か main） */
export interface FlowEnv { name: string; next: string }

/** 固定で扱う親のブランチ。環境の設定では、追加・編集・削除しない */
export const FIXED_PARENTS = ["main", "production"] as const;
/** 設定が無いリポジトリで、GitHub にあれば環境として扱うブランチ（進む順） */
const DEFAULT_ENVS = ["dev", "stg"];
export const ENV_MAX = 20;

const sameName = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

/**
 * 保存してある環境の設定。list が null なら設定なし。
 * ready が false … 列がまだ無い（add_github_flow_envs_ENHA2-062.sql の実行前）。
 * 読めなかったときは投げる（設定なしと取り違えると、環境の流れが変わってしまう）
 */
export async function loadFlowEnvs(sb: SupabaseClient, projectId: string, repo: string): Promise<{ ready: boolean; list: FlowEnv[] | null }> {
  const { data, error } = await sb.from("github_flow_repos").select("envs")
    .eq("project_id", projectId).eq("repo", repo).maybeSingle();
  if (error) {
    if (["42703", "42P01", "PGRST205"].includes(String(error.code))) return { ready: false, list: null };
    throw new Error(error.message);
  }
  const raw = (data as any)?.envs;
  return { ready: true, list: Array.isArray(raw) ? raw.map((e: any) => ({ name: String(e?.name ?? ""), next: String(e?.next ?? "") })).filter(e => e.name) : null };
}

/** 環境の設定を書く。目印も進めて、開いている画面に読み直させる */
export async function saveFlowEnvs(sb: SupabaseClient, projectId: string, repo: string, envs: FlowEnv[]) {
  const { error } = await sb.from("github_flow_repos").upsert(
    { project_id: projectId, repo, envs, changed_at: new Date().toISOString() }, { onConflict: "project_id,repo" });
  if (error) throw new Error(error.message);
}

/** 環境の並びと「次に進む先」の誤り。無ければ null。base … 環境の先にある親（ふつうは main） */
export function envListError(list: FlowEnv[], base: string): string | null {
  if (list.length > ENV_MAX) return `環境は ${ENV_MAX} 個までです。`;
  const next = new Map<string, string>();
  for (const e of list) {
    if ([...FIXED_PARENTS, base].some(p => p && sameName(p, e.name))) return `「${e.name}」は、もとからある親のブランチなので、環境として追加・編集できません。`;
    if ([...next.keys()].some(n => sameName(n, e.name))) return `環境「${e.name}」は既にあります。別の名前にしてください。`;
    next.set(e.name, e.next);
  }
  for (const e of list) {
    if (e.next === e.name) return `「${e.name}」の次に進む先に、自分自身は選べません。`;
    if (e.next !== base && !next.has(e.next)) {
      return base ? `「${e.name}」の次に進む先は、ほかの環境か ${base} から選んでください。`
        : "環境の先に進める main がリポジトリにありません。main を作ってから、もう一度お試しください。";
    }
  }
  for (const e of list) {
    const path = [e.name];
    for (let to = e.next; next.has(to); to = next.get(to)!) {
      if (path.includes(to)) return `次に進む先が輪になっています（${[...path.slice(path.indexOf(to)), to].join(" → ")}）。最後は ${base} に進むようにしてください。`;
      path.push(to);
    }
  }
  return null;
}

/**
 * ブランチの中のチケット。まとめのブランチは、中の開発ブランチのチケット全部。
 * PR を作ったもの（implemented_at があるもの）だけ。「AIで実装」で手順をコピーしただけのもの・
 * PR の無い push を取り込んだものは、まだブランチに入っていないものとして数えない（KAIZEN202612-072）
 */
export function ticketIdsOf(rows: FlowRows, name: string): string[] {
  const b = rows.branches.find(x => x.name === name);
  if (!b) return [];
  const own = new Set([b.id, ...(b.kind === "bundle" ? rows.members.filter(m => m.bundle_id === b.id).map(m => m.branch_id) : [])]);
  return Array.from(new Set(rows.tickets.filter(t => own.has(t.branch_id) && t.implemented_at).map(t => t.ticket_id)));
}

// ── 親のブランチとマージの方式 ────────────────────────────────

const refPath = (name: string) => `/git/ref/heads/${name.split("/").map(encodeURIComponent).join("/")}`;

/** ブランチの先頭のコミット。無ければ空。404 以外の失敗はそのまま投げる */
export async function readHead(gh: FlowGh, name: string): Promise<string> {
  try {
    return String((await gh(refPath(name)))?.object?.sha ?? "");
  } catch (e) {
    if (statusOf(e) === 404) return "";
    throw e;
  }
}

/** 親のブランチの並びとつながり */
export interface FlowTopo {
  /** リポジトリにある親のブランチ → 先頭のコミット（進む順。環境 → main → production） */
  heads: Map<string, string>;
  /** heads のキー */
  parents: string[];
  /** 親のうちの環境（main・production・既定ブランチ以外） */
  envs: string[];
  /** 親 → 次に進む親。最後の親には無い */
  next: Record<string, string>;
  /** まだどこにも入っていない開発ブランチを、最初に入れられる親 */
  entry: string[];
  /** 環境の先にある親（main。無ければ production、それも無ければ既定ブランチ）。無ければ空 */
  base: string;
  /** 環境の設定。設定が無ければ、今の dev・stg を設定の形にしたもの */
  settings: FlowEnv[];
  /** 環境の設定を保存してあるか */
  configured: boolean;
  /** 設定を保存できるか（列があるか） */
  ready: boolean;
}

/**
 * 親のブランチの並びとつながりを読む。
 *   設定なし … dev → stg → main → production のうち、GitHub にあるものを並べた一本道（今までと同じ）
 *   設定あり … 保存した環境が、それぞれの「次に進む先」へ進む。GitHub に無い環境は飛ばして、その次へつなぐ
 */
export async function readTopo(sb: SupabaseClient, gh: FlowGh, projectId: string, repo: string, defaultBranch: string): Promise<FlowTopo> {
  const { ready, list } = await loadFlowEnvs(sb, projectId, repo);
  const wanted = list ? list.map(e => e.name) : DEFAULT_ENVS;
  const all = [...wanted, ...FIXED_PARENTS];
  const shas = new Map<string, string>();
  (await Promise.all(all.map(n => readHead(gh, n)))).forEach((sha, i) => { if (sha) shas.set(all[i], sha); });
  const live = wanted.filter(n => shas.has(n));
  let trunk: string[] = FIXED_PARENTS.filter(n => shas.has(n));
  // main も production も無いリポジトリ（master だけ など）は、既定ブランチを環境の先の親として扱う。
  // 設定が無く dev・stg だけがあるときは、今までどおり足さない
  if (!trunk.length && defaultBranch && !wanted.includes(defaultBranch) && (list || !live.length)) {
    const sha = await readHead(gh, defaultBranch);
    if (sha) { shas.set(defaultBranch, sha); trunk = [defaultBranch]; }
  }
  const base = trunk[0] ?? "";

  const next: Record<string, string> = {};
  const envs: string[] = [];
  if (list) {
    const to = new Map(list.map(e => [e.name, e.next]));
    for (const n of live) {
      const seen = new Set([n]);
      let t = to.get(n)!;
      while (to.has(t) && !shas.has(t) && !seen.has(t)) { seen.add(t); t = to.get(t)!; }
      const target = live.includes(t) && !seen.has(t) ? t : base;
      if (target) next[n] = target;
    }
    // 進む順に並べる（同じ段の中は、保存した順）
    const rest = [...live];
    while (rest.length) {
      const i = rest.findIndex(n => !rest.some(x => x !== n && next[x] === n));
      envs.push(...rest.splice(Math.max(i, 0), 1));
    }
  } else {
    envs.push(...live);
    live.forEach((n, i) => { const t = live[i + 1] ?? base; if (t) next[n] = t; });
  }
  if (trunk.length > 1) next[trunk[0]] = trunk[1];

  const parents = [...envs, ...trunk];
  // 設定あり … どこからも進んでこない環境。設定なし … 今までどおり、dev・stg のどれにでも入れられる
  const starts = list ? envs.filter(n => !envs.some(x => next[x] === n)) : envs;
  return {
    heads: new Map(parents.map(n => [n, shas.get(n)!])), parents, envs, next, base,
    entry: starts.length ? starts : parents.slice(0, 1),
    settings: list ?? live.map(n => ({ name: n, next: next[n] ?? base })), configured: !!list, ready,
  };
}

/** 親のブランチの名前か。リポジトリに無いもの（設定だけあるもの・dev などの決まった名前）も含む */
export function isParentName(topo: FlowTopo, name: string): boolean {
  return [...FLOW_PARENTS, ...topo.parents, ...topo.settings.map(e => e.name)].includes(name);
}

/**
 * マージの方式。
 *   環境（dev・stg など）があるリポジトリ・親から親へのマージ … ふつうのマージ（どのブランチが入ったかを履歴で追えるように）
 *   それ以外（親が main だけ など）                         … 今までどおり squash
 */
export function flowMergeMethod(topo: FlowTopo, source: string): "merge" | "squash" {
  if (topo.envs.length) return "merge";
  return topo.parents.length > 1 && topo.parents.includes(source) ? "merge" : "squash";
}

/** 直接入れた直しを取り込む先（上から順に）。main からは、すべての環境へ入れる。production からは main にも戻す */
export function lowerParents(topo: FlowTopo, from: string): string[] {
  const envs = [...topo.envs].reverse();
  if (from === topo.base) return envs;
  return topo.next[topo.base] === from ? [topo.base, ...envs] : [];
}

/**
 * コンフリクトを直すときに、一時的なブランチを使うか。
 * ふつうの直し方は「マージ先をPRのブランチに取り込む」だが、開発ブランチに環境（dev や stg など）を取り込むと、
 * そのブランチを次に main へ入れたときに、ほかの作りかけまで main に入ってしまう。
 * 取り込んでも困らないのは、main・production へ入れる子のブランチだけ。
 */
export function needsFixBranch(topo: FlowTopo, source: string, target: string): boolean {
  if (topo.parents.includes(source)) return true;
  return topo.parents.length > 1 && (topo.envs.includes(target) || !topo.parents.includes(target));
}

/** コンフリクトを直すための一時的なブランチ。開発ブランチとしては扱わない */
export const FIX_BRANCH_RE = /^merge\/.+-to-.+$/;

/** その親に入ったら、本番に入ったことになるか（本番のブランチか、その先の親） */
export function reachesProd(topo: Pick<FlowTopo, "next">, releaseBranch: string, branch: string): boolean {
  const seen = new Set<string>();
  for (let p: string | undefined = releaseBranch; p && !seen.has(p); p = topo.next[p]) {
    if (p === branch) return true;
    seen.add(p);
  }
  return false;
}

// ── 本番のブランチ ────────────────────────────────────────────

export interface ProdResult { branch: string | null; help: ProdHelp | null; urls: Record<string, string> }

const isProdEnv = (name: unknown) => /^production(\b|$)/i.test(String(name ?? "").trim());

/** commit が base（ブランチかコミット）に入っているか（base...commit に、commit 側だけのコミットが無い） */
export async function isInside(gh: FlowGh, base: string, commit: string): Promise<boolean> {
  try {
    const c = await gh(`/compare/${encodeURIComponent(base)}...${encodeURIComponent(commit)}?per_page=1`);
    return Number(c?.ahead_by ?? 1) === 0;
  } catch (e) {
    if (statusOf(e) === 404) return false;
    throw e;
  }
}

/**
 * 本番のブランチを、GitHub のデプロイの記録（environment が production）から決める。
 * 記録の ref がブランチ名ならそれ（GitHub Actions）、コミットならそれを含む親のブランチ（Vercel）。
 * GitHub の一時的な失敗は投げる（呼び出し側は前の結果を使い続ける）。
 */
export async function resolveProd(gh: FlowGh, parents: Map<string, string>): Promise<ProdResult> {
  let all: any[];
  try {
    const [a, b, c] = await Promise.all([
      gh(`/deployments?environment=production&per_page=10`),
      gh(`/deployments?environment=Production&per_page=10`),
      gh(`/deployments?per_page=100`),
    ]);
    const byId = new Map<number, any>();
    for (const d of [...(a ?? []), ...(b ?? []), ...(c ?? [])]) byId.set(Number(d.id), d);
    all = Array.from(byId.values())
      .sort((x, y) => String(y.created_at).localeCompare(String(x.created_at)) || Number(y.id) - Number(x.id));
  } catch (e) {
    if (statusOf(e) === 403) return { branch: null, help: { kind: "permission" }, urls: {} };
    throw e;
  }

  const names = Array.from(parents.keys());
  const bare = (ref: unknown) => String(ref ?? "").replace(/^refs\/heads\//, "");
  const prods = all.filter(d => isProdEnv(d.environment));
  let branch: string | null = null;
  for (const d of prods.slice(0, 5)) {
    if (names.includes(bare(d.ref))) { branch = bare(d.ref); break; }
    const sha = String(d.sha ?? "");
    if (!sha) continue;
    // 本番に近いほうから調べる。main のコミットは、main を取り込んだ dev にも入っているため
    for (const p of [...names].reverse()) {
      if (parents.get(p) === sha || await isInside(gh, p, sha)) { branch = p; break; }
    }
    if (branch) break;
  }

  // 親のブランチごとの確認先のURL（画面の見出しに出す）。取れなくても困らない
  const urls: Record<string, string> = {};
  await Promise.all(names.map(async p => {
    // 先頭が同じコミットの別のブランチの記録（本番の URL など）を拾わない
    const d = all.find(x => bare(x.ref) === p)
      ?? all.find(x => x.sha === parents.get(p) && !names.includes(bare(x.ref)) && (p === branch || !isProdEnv(x.environment)))
      ?? (p === branch ? prods[0] : undefined);
    if (!d) return;
    const st = await gh(`/deployments/${d.id}/statuses?per_page=10`).catch(() => []);
    const url = ((st ?? []) as any[]).map(s => String(s.environment_url || "")).find(u => /^https?:\/\//.test(u));
    if (url) urls[p] = url;
  }));

  if (branch) return { branch, help: null, urls };
  if (prods.length) {
    return { branch: null, urls, help: { kind: "other-branch", refs: Array.from(new Set(prods.slice(0, 5).map(d => bare(d.ref)))) } };
  }
  return { branch: null, urls, help: await explainNoRecord(gh) };
}

/** 載せていそうなジョブか。名前か中身に、載せる操作の言葉があるもの */
const DEPLOY_JOB_RE = /deploy|デプロイ|release|publish|vercel|netlify|firebase|amplify|gcloud|wrangler|rsync|\bscp\b|\bsftp\b|\baws\s|\bflyctl\b|\bcdk\b/i;

interface WorkflowJob { job: string; hasEnv: boolean; runsOn: string; deploys: boolean }

/** GitHub Actions のファイルから、ジョブの名前・environment の有無・runs-on を拾う（字下げだけを見る） */
export function parseJobs(yaml: string): WorkflowJob[] {
  const lines = yaml.replace(/\r\n/g, "\n").split("\n");
  const start = lines.findIndex(l => /^jobs:\s*(#.*)?$/.test(l));
  if (start < 0) return [];
  const found: { job: string; body: string[] }[] = [];
  let indent = -1;
  for (const l of lines.slice(start + 1)) {
    if (!l.trim() || l.trim().startsWith("#")) continue;
    const at = l.search(/\S/);
    if (at === 0) break;
    if (indent < 0) indent = at;
    const m = at === indent ? /^\s*(["']?)([\w-]+)\1:\s*(#.*)?$/.exec(l) : null;
    if (m) found.push({ job: m[2], body: [] });
    else if (found.length) found[found.length - 1].body.push(l);
  }
  return found.map(({ job, body }) => {
    const keyIndent = body.length ? Math.min(...body.map(l => l.search(/\S/))) : 0;
    const top = body.filter(l => l.search(/\S/) === keyIndent).map(l => l.trim());
    const runsOn = (top.find(l => l.startsWith("runs-on:")) ?? "").replace("runs-on:", "").replace(/\s#.*$/, "").trim();
    return {
      job, runsOn: runsOn || "ubuntu-latest",
      hasEnv: top.some(l => /^environment:/.test(l)),
      deploys: DEPLOY_JOB_RE.test(job) || DEPLOY_JOB_RE.test(body.join("\n")),
    };
  });
}

/** デプロイの記録が1件も無い理由。直せるもの（ジョブに environment が無い）かどうかを見分ける */
async function explainNoRecord(gh: FlowGh): Promise<ProdHelp> {
  let files: any[];
  try {
    files = await gh(`/contents/.github/workflows`);
  } catch (e) {
    if (statusOf(e) === 404) return { kind: "no-workflow" };
    if (statusOf(e) === 403) return { kind: "permission" };
    throw e;
  }
  const yamls = (Array.isArray(files) ? files : []).filter(f => /\.ya?ml$/i.test(String(f?.name ?? ""))).slice(0, 20);
  if (!yamls.length) return { kind: "no-workflow" };
  const jobs = (await Promise.all(yamls.map(async f => {
    const c = await gh(`/contents/${String(f.path).split("/").map(encodeURIComponent).join("/")}`);
    const text = Buffer.from(String(c?.content ?? ""), "base64").toString("utf8");
    return parseJobs(text).filter(j => j.deploys).map(j => ({ ...j, path: String(f.path) }));
  }))).flat();
  // 名前が deploy のジョブを先に、次にファイル名が deploy のものを案内する
  const rank = (j: { job: string; path: string }) => (/deploy/i.test(j.job) ? 0 : /deploy/i.test(j.path) ? 1 : 2);
  jobs.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path) || a.job.localeCompare(b.job));
  const missing = jobs.find(j => !j.hasEnv);
  if (missing) return { kind: "workflow", path: missing.path, job: missing.job, runsOn: missing.runsOn };
  if (jobs.length) return { kind: "not-deployed", path: jobs[0].path, job: jobs[0].job };
  return { kind: "no-job", paths: yamls.map(f => String(f.path)) };
}

const PROD_TTL_MS = 10 * 60_000;
const prodMemory = new Map<string, { at: number; value: ProdResult }>();

/**
 * fromVercel … Vercel の設定から決めたか／live … 今公開しているブランチ（Vercel から読めたときだけ）
 * pending … branch の内容が、まだ公開されていない
 */
export type ProdState = ProdResult & { fromVercel: boolean; live: string | null; pending: boolean; fromSetting?: boolean };

/**
 * プロジェクトの設定で決めた「最後のブランチ」（本番に出るブランチ。KAIZEN202612-095）。未設定・列がまだ無いときは null
 */
export async function lastBranchOf(sb: SupabaseClient, projectId: string, repo: string): Promise<string | null> {
  if (!await flowReady(sb)) return null;
  const { data, error } = await sb.from("github_flow_repos").select("last_branch")
    .eq("project_id", projectId).eq("repo", repo).maybeSingle();
  if (error) return null; // SQL（add_ticket_close_condition_last_branch_KAIZEN202612-095.sql）を当てる前
  const v = String((data as any)?.last_branch ?? "").trim();
  return v || null;
}

/**
 * 本番のブランチ。Vercel のプロジェクトに結びつけていれば Vercel の設定から、無ければ GitHub のデプロイの記録から決める。
 * branch が null のときは、呼び出し側が GitHub の既定ブランチを本番として扱う（今までと同じ動き）。
 * strict … チケットを進める判定のとき（vercelProd を参照）
 */
export async function prodBranchFor(
  sb: SupabaseClient, gh: FlowGh, projectId: string, repo: string, defaultBranch: string,
  opts?: { fresh?: boolean; strict?: boolean; parents?: Map<string, string> },
): Promise<ProdState> {
  // KAIZEN202612-095 最後のブランチを設定していれば、それを本番のブランチとして使う（Vercel・デプロイの記録より優先）
  const last = await lastBranchOf(sb, projectId, repo);
  if (last) {
    const rec = await recordedProd(sb, gh, projectId, repo, defaultBranch, opts).catch(() => null);
    return { branch: last, help: null, urls: rec?.urls ?? {}, fromVercel: false, live: null, pending: false, fromSetting: true };
  }
  const set = await vercelProdOf(sb, projectId, repo, opts);
  if (!set?.branch) return { ...await recordedProd(sb, gh, projectId, repo, defaultBranch, opts), fromVercel: false, live: null, pending: false };
  // URL の③（デプロイの記録）のために読む。本番のブランチは分かっているので、読めなくても止めない
  const rec = await recordedProd(sb, gh, projectId, repo, defaultBranch, opts).catch(() => null);
  if (rec?.branch !== set.branch && await flowReady(sb)) {
    // 控えだけを見る所（本番反映の一覧など）でも、同じブランチになるようにする
    const { error } = await sb.from("github_flow_repos").upsert(
      { project_id: projectId, repo, prod_branch: set.branch }, { onConflict: "project_id,repo" });
    if (error) console.error("[github flow] prod save", error.message);
  }
  return { branch: set.branch, help: null, urls: rec?.urls ?? {}, fromVercel: true, live: set.live, pending: prodPending(set) };
}

/**
 * 結びつけた Vercel のプロジェクトの、本番のブランチ。結びつけていない・読めないときは null。
 * そのブランチが Vercel ではない場所（AWS など）で動いていると設定してあるときも null（Vercel は本番ではない。KAIZEN202612-050）
 */
export async function vercelProdOf(
  sb: SupabaseClient, projectId: string, repo: string, opts?: { fresh?: boolean; strict?: boolean },
): Promise<VercelProd | null> {
  if (!await vercelReady(sb)) return null;
  const { data } = await sb.from("projects").select("organization_id").eq("id", projectId).maybeSingle();
  const link = await loadLink(sb, (data as any)?.organization_id ? String((data as any).organization_id) : null, repo);
  const prod = link && await vercelProd(sb, link, opts);
  if (!prod?.branch) return prod;
  return isElsewhere(await loadEnvPlaces(sb, projectId, repo), prod.branch) ? null : prod;
}

/** GitHub のデプロイの記録から決めた、本番のブランチ（控えがあればそれ） */
async function recordedProd(
  sb: SupabaseClient, gh: FlowGh, projectId: string, repo: string, defaultBranch: string,
  opts?: { fresh?: boolean; parents?: Map<string, string> },
): Promise<ProdResult> {
  const key = `${projectId}#${repo.toLowerCase()}`;
  const mem = prodMemory.get(key);
  const ready = await flowReady(sb);
  // DB に控えがあるときは、そちらを見る。Vercel の結びつけを変えたことが、ほかのサーバーにも伝わるようにするため
  if (!ready && !opts?.fresh && mem && Date.now() - mem.at < PROD_TTL_MS) return mem.value;

  let prev: ProdResult | null = null;
  if (ready) {
    const { data } = await sb.from("github_flow_repos").select("prod_branch, prod_help, prod_checked_at")
      .eq("project_id", projectId).eq("repo", repo).maybeSingle();
    const d = data as any;
    if (d?.prod_checked_at) prev = { branch: d.prod_branch ?? null, help: d.prod_help?.help ?? null, urls: d.prod_help?.urls ?? {} };
    if (!opts?.fresh && prev && Date.now() - new Date(d.prod_checked_at).getTime() < PROD_TTL_MS) return prev;
  }
  let value: ProdResult;
  try {
    value = await resolveProd(gh, opts?.parents ?? (await readTopo(sb, gh, projectId, repo, defaultBranch)).heads);
  } catch (e) {
    // 一時的に読めなかっただけなら、前に分かった本番のブランチを使い続ける
    console.error("[github flow] prod", repo, (e as Error)?.message);
    const last = prev ?? mem?.value;
    if (last) return last;
    throw e;
  }
  prodMemory.set(key, { at: Date.now(), value });
  if (ready) {
    const { error } = await sb.from("github_flow_repos").upsert({
      project_id: projectId, repo, prod_branch: value.branch,
      prod_help: { help: value.help, urls: value.urls }, prod_checked_at: new Date().toISOString(),
    }, { onConflict: "project_id,repo" });
    if (error) console.error("[github flow] prod save", error.message);
  }
  return value;
}

// ── どのチケットがどこに入っているか ──────────────────────────

/** マージ1回分 */
export interface FlowEdge { number: number; source: string; target: string; at: string; url: string }
/** あるブランチに入った記録。via が null なら、PRを使わずに入ったもの */
export interface FlowEntry { at: string | null; via: FlowEdge | null }

const ms = (s: string) => new Date(s).getTime();

/** 実装し終えた時刻から、マージを古い順にたどる（edges は古い順） */
export function walkEntries(branch: string, since: string, edges: FlowEdge[]): Map<string, FlowEntry> {
  const out = new Map<string, FlowEntry>([[branch, { at: since, via: null }]]);
  for (const e of edges) {
    const from = out.get(e.source);
    if (!from?.at || out.has(e.target) || ms(from.at) > ms(e.at)) continue;
    out.set(e.target, { at: e.at, via: e });
  }
  return out;
}

/**
 * 親に入っているかを確かめるときに調べるコミット。
 * 開発ブランチの先頭だけでは足りない。Squash でマージすると元のコミットは親に残らず、PRを使わずに次の親へ
 * 反映されたときに「入っていない」ことになる。ほかの親にマージしたときのコミットも合わせて調べる。
 */
export function commitsOf(rows: FlowRows, b: FlowBranchRow, implementedSha: string | null, walked: Map<string, FlowEntry>): { head: string | null; merged: string[] } {
  const head = implementedSha ?? b.head_sha;
  const tracked = new Set(rows.branches.map(x => x.name));
  const merged = new Set<string>();
  for (const [name, { via }] of walked) {
    // まとめのブランチなど、親ではないブランチへのマージは見ない
    if (!via || tracked.has(name)) continue;
    const sha = rows.merges.find(m => m.pr_number === via.number)?.merge_sha;
    if (sha) merged.add(sha);
  }
  // 作ったばかりで何も入れていないブランチは、分岐元と同じなので「入っている」ことになってしまう
  return { head: head && head !== b.base_sha ? head : null, merged: Array.from(merged) };
}

/** 控えで、その親に入っていると分かっているか */
export const knownInside = (b: FlowBranchRow, shas: string[], parent: string) => shas.some(s => b.contained?.[s]?.[parent] === "yes");

/** 記録にあるマージ済みのPR（古い順） */
export function edgesOf(rows: FlowRows, repo: string): FlowEdge[] {
  return rows.merges.filter(m => m.state === "merged" && m.merged_at)
    .map(m => ({
      number: m.pr_number, source: m.source_branch, target: m.target_branch, at: m.merged_at!,
      url: `https://github.com/${repo}/pull/${m.pr_number}`,
    }))
    .sort((a, b) => ms(a.at) - ms(b.at) || a.number - b.number);
}

/**
 * 名前を変えられない開発ブランチ・まとめのブランチ（KAIZEN202612-116）。
 * 最初に入れた親（dev など）の次の親（stg。stg が無ければ main …。環境の設定の「次に進む先」で決まる）にマージしたあとは、名前を変えない。
 * 名前を変えても、GitHub のマージ済みの PR とコミットのメッセージには古い名前が残るため。
 * まとめのブランチに入っている開発ブランチは、まとめのブランチが次の親に入ったあとも変えない。
 * マージの記録（github_flow_merges の merged）だけで決める（GitHub は呼ばない）
 */
export function renameLockedBranches(rows: FlowRows, topo: FlowTopo): string[] {
  const edges = edgesOf(rows, "");
  // 取り込んだブランチは、記録を作った日時より前にマージされていることがあるので、いちばん古いところからたどる
  const since = new Date(0).toISOString();
  const pastNext = (name: string): boolean => {
    const entries = walkEntries(name, since, edges);
    let first: { name: string; at: string } | null = null;
    for (const p of topo.parents) {
      const at = entries.get(p)?.at;
      if (at && (!first || ms(at) < ms(first.at))) first = { name: p, at };
    }
    if (!first) return false;
    const seen = new Set([first.name]);
    for (let n = topo.next[first.name]; n && !seen.has(n); n = topo.next[n]) {
      if (entries.has(n)) return true;
      seen.add(n);
    }
    return false;
  };
  const locked = new Set<string>();
  for (const b of rows.branches) {
    if (b.deleted_at || (b.kind !== "dev" && b.kind !== "bundle") || topo.parents.includes(b.name)) continue;
    if (pastNext(b.name)) locked.add(b.name);
  }
  const byId = new Map(rows.branches.map(b => [b.id, b]));
  for (const m of rows.members) {
    const bundle = byId.get(m.bundle_id), member = byId.get(m.branch_id);
    if (bundle && member && !member.deleted_at && member.kind === "dev" && locked.has(bundle.name)) locked.add(member.name);
  }
  return Array.from(locked).sort();
}

/** そのPRのマージで、はじめて target に入ったチケット（前から入っていたものは含めない） */
export function ticketsEnteredBy(rows: FlowRows, view: FlowView, edges: FlowEdge[], number: number, target: string): string[] {
  const byId = new Map(rows.branches.map(b => [b.id, b]));
  const out = new Set<string>();
  for (const t of rows.tickets) {
    const b = byId.get(t.branch_id);
    if (!b || !t.implemented_at || view.tickets[t.ticket_id]?.branch !== b.name) continue;
    if (walkEntries(b.name, t.implemented_at, edges).get(target)?.via?.number === number) out.add(t.ticket_id);
  }
  return Array.from(out);
}

export interface FlowBranchNode {
  type: "branch"; name: string; kind: FlowKind; at: string | null; pr: number | null; url: string | null;
  ticketIds: string[]; children: FlowBranchNode[];
}
export type FlowNode =
  | FlowBranchNode
  | { type: "whole"; name: string; at: string; pr: number; url: string; ticketIds: string[] }
  | { type: "direct"; name: string; at: string | null; pr: number | null; url: string | null; ticketIds: string[] };

export interface FlowTicketState {
  /** 開発ブランチ（直接入れたものは hotfix のブランチ） */
  branch: string; kind: FlowKind; bundles: string[];
  /** 入っている親のブランチ（進む順） */
  in: string[];
  implemented: boolean;
  direct: { into: string; number: number; url: string; branch: string; deleted: boolean } | null;
}

export interface FlowView {
  tickets: Record<string, FlowTicketState>;
  trees: Record<string, FlowNode[]>;
  /** どの親にもまだ入っていないチケットがある開発ブランチ（チケットは、入っていないものだけ） */
  pending: { name: string; ticketIds: string[] }[];
  bundles: { name: string; ticketIds: string[] }[];
  /** GitHub に今ある開発ブランチ（AIで実装で選べるもの） */
  live: { name: string; ticketIds: string[] }[];
  /** 直接入れた直しのうち、下の親に入っていないもの */
  pullDown: { name: string; into: string; number: number; url: string; ticketIds: string[]; missing: string[] }[];
  /** 開発ブランチ → main（環境の先の親）にマージ済み・マージ中か（KAIZEN202612-074）。どちらでもないブランチは入れない */
  baseMerge: Record<string, BaseMerge>;
}

/**
 * 画面に出す形を作る（GitHub は呼ばない）。
 * extra … PRを使わずに入っていると分かったもの（"ブランチのid#チケット" → 親の名前）
 */
export function buildFlowView(rows: FlowRows, topo: FlowTopo, edges: FlowEdge[], extra: Map<string, Set<string>>): FlowView {
  const { parents } = topo;
  const byId = new Map(rows.branches.map(b => [b.id, b]));
  const kindOf = new Map(rows.branches.map(b => [b.name, b.kind]));
  const latest = (source: string, target: string) =>
    [...edges].reverse().find(e => e.source === source && e.target === target) ?? null;
  // PR を作ったチケットだけを、ブランチに入っているものとして出す。手順をコピーしただけのもの
  // （flow-reserve の記録）は、ブランチの下・件数・チケット詳細に出さない（KAIZEN202612-072）
  const made = rows.tickets.filter(t => t.implemented_at);
  const own = new Map<string, string[]>();
  for (const t of made) {
    const n = byId.get(t.branch_id)?.name;
    if (n) own.set(n, [...(own.get(n) ?? []), t.ticket_id]);
  }

  // 同じチケットが2本のブランチに入っているとき（作り直し）は、後から実装したほうを見る
  const ordered = [...made].sort((a, b) =>
    String(a.implemented_at ?? "").localeCompare(String(b.implemented_at ?? "")) || a.branch_id - b.branch_id);

  const tickets: Record<string, FlowTicketState> = {};
  const entriesOf = new Map<string, { branch: FlowBranchRow; entries: Map<string, FlowEntry> }>();
  for (const t of ordered) {
    const b = byId.get(t.branch_id);
    if (!b) continue;
    const entries = t.implemented_at ? walkEntries(b.name, t.implemented_at, edges) : new Map<string, FlowEntry>();
    if (t.implemented_at) {
      for (const p of extra.get(`${b.id}#${t.ticket_id}`) ?? []) if (!entries.has(p)) entries.set(p, { at: null, via: null });
    }
    entriesOf.set(t.ticket_id, { branch: b, entries });
    const d = b.kind === "hotfix" ? Array.from(entries.values()).map(e => e.via).find(e => e?.source === b.name) ?? null : null;
    tickets[t.ticket_id] = {
      branch: b.name, kind: b.kind,
      bundles: Array.from(entries.keys()).filter(n => kindOf.get(n) === "bundle"),
      in: parents.filter(p => entries.has(p)),
      implemented: !!t.implemented_at,
      direct: d ? { into: d.target, number: d.number, url: d.url, branch: b.name, deleted: !!b.deleted_at } : null,
    };
  }

  // main（環境の先の親）の木には、main に入ったチケットだけを並べ、数える（KAIZEN202612-074）。
  // main にマージしたあとで開発ブランチに積まれたチケットまで、main の下に出さないため
  const enteredBase = (id: string) => !!entriesOf.get(id)?.entries.has(topo.base);

  const branchNode = (name: string, into: string, onlyBase = false): FlowBranchNode => {
    const e = latest(name, into);
    return {
      type: "branch", name, kind: kindOf.get(name) ?? "dev",
      at: e?.at ?? null, pr: e?.number ?? null, url: e?.url ?? null,
      ticketIds: (own.get(name) ?? []).filter(id => !onlyBase || enteredBase(id)), children: [],
    };
  };
  const trees: Record<string, FlowNode[]> = {};
  for (const p of parents) {
    const nodes = new Map<string, FlowNode>();
    const onlyBase = !!topo.base && p === topo.base;
    for (const [ticketId, { branch, entries }] of entriesOf) {
      const en = entries.get(p);
      if (!en) continue;
      const via = en.via;
      if (via && parents.includes(via.source)) {
        // 親を丸ごと入れたもの（main → production、下の親への取り込み）。1回ごとに1つの枝
        const key = `whole#${via.number}`;
        const n = nodes.get(key) ?? { type: "whole" as const, name: via.source, at: via.at, pr: via.number, url: via.url, ticketIds: [] };
        n.ticketIds.push(ticketId);
        nodes.set(key, n);
      } else if (branch.kind === "hotfix") {
        const key = `direct#${branch.name}`;
        const n = nodes.get(key)
          ?? { type: "direct" as const, name: branch.name, at: via?.at ?? null, pr: via?.number ?? null, url: via?.url ?? null, ticketIds: [] };
        n.ticketIds.push(ticketId);
        nodes.set(key, n);
      } else if (via && kindOf.get(via.source) === "bundle") {
        const key = `branch#${via.source}`;
        const n = (nodes.get(key) ?? branchNode(via.source, p, onlyBase)) as FlowBranchNode;
        if (!n.children.some(c => c.name === branch.name)) n.children.push(branchNode(branch.name, via.source, onlyBase));
        n.ticketIds = Array.from(new Set([...n.ticketIds, ...(own.get(branch.name) ?? []).filter(id => !onlyBase || enteredBase(id))]));
        nodes.set(key, n);
      } else if (!nodes.has(`branch#${branch.name}`)) {
        nodes.set(`branch#${branch.name}`, branchNode(branch.name, p, onlyBase));
      }
    }
    trees[p] = Array.from(nodes.values())
      .sort((a, b) => String(b.at ?? "").localeCompare(String(a.at ?? "")) || a.name.localeCompare(b.name));
  }

  const pending = rows.branches
    .filter(b => b.kind === "dev" && !b.deleted_at && !!b.head_sha)
    .map(b => ({ name: b.name, ticketIds: (own.get(b.name) ?? []).filter(id => tickets[id]?.branch === b.name && !tickets[id].in.length) }))
    .filter(b => b.ticketIds.length > 0);

  const pullDown: FlowView["pullDown"] = [];
  for (const b of rows.branches) {
    if (b.kind !== "hotfix") continue;
    const ids = (own.get(b.name) ?? []).filter(id => tickets[id]?.branch === b.name && tickets[id].direct);
    if (!ids.length) continue;
    const d = tickets[ids[0]].direct!;
    const missing = lowerParents(topo, d.into).filter(p => !tickets[ids[0]].in.includes(p));
    if (missing.length) pullDown.push({ name: b.name, into: d.into, number: d.number, url: d.url, ticketIds: ids, missing });
  }

  return {
    tickets, trees, pending, pullDown, baseMerge: baseMergeStates(rows, topo.base),
    live: rows.branches.filter(b => b.kind === "dev" && !b.deleted_at && !!b.head_sha)
      .map(b => ({ name: b.name, ticketIds: own.get(b.name) ?? [] })),
    bundles: rows.branches.filter(b => b.kind === "bundle" && !b.deleted_at)
      .map(b => ({ name: b.name, ticketIds: ticketIdsOf(rows, b.name) })),
  };
}

// ── main にマージ済み・マージ中の開発ブランチ（KAIZEN202612-074）──────

/**
 * merged … 開発ブランチ（またはそれを入れたまとめのブランチ）から main へのマージ済みの PR がある
 * merging … main への PR が開いている（コンフリクトで止まっているものを含む）
 * number … その PR の番号。via … PR を出したブランチ（まとめのブランチ経由なら、まとめのブランチ）
 */
export interface BaseMerge { state: "merged" | "merging"; number: number; via: string }

/** 開発ブランチ name を入れた、まとめのブランチの名前 */
export function bundlesOf(rows: FlowRows, name: string): string[] {
  const b = rows.branches.find(x => x.name === name);
  if (!b) return [];
  const ids = new Set(rows.members.filter(m => m.branch_id === b.id).map(m => m.bundle_id));
  return rows.branches.filter(x => ids.has(x.id)).map(x => x.name);
}

/** 開発ブランチ name の、base（main）へのマージの状態を PR の記録から求める。チケットの記録の有無・数には頼らない */
export function baseMergeOf(rows: FlowRows, base: string, name: string): BaseMerge | null {
  if (!base) return null;
  const names = [name, ...bundlesOf(rows, name)];
  const hits = rows.merges.filter(m => !m.pull_down && m.target_branch === base && names.includes(m.source_branch));
  const merged = hits.filter(m => m.state === "merged");
  if (merged.length) {
    const m = merged[merged.length - 1];
    return { state: "merged", number: m.pr_number, via: m.source_branch };
  }
  const open = hits.find(m => m.state === "open" || m.state === "conflict");
  return open ? { state: "merging", number: open.pr_number, via: open.source_branch } : null;
}

/** 開発ブランチごとの、main へのマージの状態（マージ済み・マージ中のものだけ） */
export function baseMergeStates(rows: FlowRows, base: string): Record<string, BaseMerge> {
  const out: Record<string, BaseMerge> = {};
  for (const b of rows.branches) {
    if (b.kind !== "dev") continue;
    const m = baseMergeOf(rows, base, b.name);
    if (m) out[b.name] = m;
  }
  return out;
}

/**
 * AIで実装中のチケット。source（開発ブランチ、またはまとめのブランチなら中の開発ブランチも）のうち、
 *   reserved: true  … 「AIで実装」で手順をコピーした記録があり、PR がまだ無い（implemented_at が無い）
 *   reserved: false … そのブランチから環境（dev など）への PR が開いたまま
 * チケットのステータス（クローズ・取下を数えない）は、呼び出し側で見る
 */
export interface FlowBusy { ticketId: string; branch: string; reserved: boolean }
export function aiBusyOf(rows: FlowRows, topo: Pick<FlowTopo, "envs">, source: string): FlowBusy[] {
  const src = rows.branches.find(b => b.name === source);
  if (!src || src.kind === "hotfix") return [];
  const ids = new Set([src.id, ...(src.kind === "bundle" ? rows.members.filter(m => m.bundle_id === src.id).map(m => m.branch_id) : [])]);
  const out = new Map<string, FlowBusy>();
  for (const b of rows.branches.filter(x => ids.has(x.id))) {
    for (const t of rows.tickets) {
      if (t.branch_id === b.id && !t.implemented_at && !out.has(t.ticket_id)) out.set(t.ticket_id, { ticketId: t.ticket_id, branch: b.name, reserved: true });
    }
    for (const m of rows.merges) {
      if (m.source_branch !== b.name || !topo.envs.includes(m.target_branch) || (m.state !== "open" && m.state !== "conflict")) continue;
      for (const id of m.ticket_ids ?? []) if (!out.has(id)) out.set(id, { ticketId: id, branch: b.name, reserved: false });
    }
  }
  return Array.from(out.values());
}

// ── GitHub の状態を読む ───────────────────────────────────────

/** PRを遡るページ数（100件／ページ）。それより古いマージは DB の控えを使う */
const PULL_PAGES = 3;
const BRANCH_PAGES = 10;
/** 1回の読み取りで compare を投げる上限と、同時に投げる本数。残りは次の読み取りで続ける */
const COMPARE_MAX = 120;
const COMPARE_CHUNK = 10;

async function paged(gh: FlowGh, path: string, pages: number): Promise<any[]> {
  const out: any[] = [];
  for (let p = 1; p <= pages; p++) {
    const chunk = await gh(`${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${p}`);
    const arr = Array.isArray(chunk) ? chunk : [];
    out.push(...arr);
    if (arr.length < 100) break;
  }
  return out;
}

/** 終わっているチケット。今あるブランチの取り込みの対象にしない。compare は、次の親に入ったかだけを調べる */
const DONE_STATUSES = new Set(["released", "closed", "done", "withdrawn"]);

/** 止まっている・開いたままのPR */
export interface FlowStopped {
  number: number; url: string; source: string; target: string; head: string;
  state: "open" | "conflict"; pullDown: boolean; ticketIds: string[]; message: string | null;
}
export interface FlowRead { view: FlowView; topo: FlowTopo; stopped: FlowStopped[]; partial: boolean; rows: FlowRows }

/**
 * GitHub の今の状態を読み、記録と合わせる。
 *   ・番号の入ったブランチで、まだ記録に無いもの（切り替える前からあるもの・人が作ったもの）を取り込む
 *   ・GitHub で直接作られた／マージされたPRを、マージの控えに足す
 *   ・PRを使わずにマージされたものを compare で拾う
 * light … compare をしない（AIで実装のモーダル用。控えだけで出す）
 */
export async function readFlow(
  sb: SupabaseClient, gh: FlowGh, projectId: string, repo: string, defaultBranch: string,
  opts?: { light?: boolean },
): Promise<FlowRead> {
  const [topo, pulls, refs, first] = await Promise.all([
    readTopo(sb, gh, projectId, repo, defaultBranch),
    paged(gh, `/pulls?state=all&sort=updated&direction=desc`, PULL_PAGES),
    paged(gh, `/branches`, BRANCH_PAGES),
    loadFlowRows(sb, projectId, repo),
  ]);
  const heads = new Map<string, string>(refs.map(r => [String(r.name), String(r.commit?.sha ?? "")]));
  const { heads: parents, parents: names } = topo;
  // fork からのPRは、同じ名前でも別のブランチなので混ぜない。
  // PRのブランチが消えたものは repo が null になる（fork が消えたときも null だが、見分けられないので残す）
  const own = pulls.filter(p => String(p.head?.repo?.full_name ?? repo).toLowerCase() === repo.toLowerCase());

  const adoption = await adoptBranches(sb, projectId, repo, first, own, heads, [...names, ...topo.settings.map(e => e.name), defaultBranch]);
  const rows = adoption.adopted ? await loadFlowRows(sb, projectId, repo) : first;

  // ブランチの先頭と、消えたかどうか
  for (const b of rows.branches) {
    const head = heads.get(b.name);
    let patch: Partial<FlowBranchRow> | null = null;
    if (head && (b.head_sha !== head || b.deleted_at)) patch = { head_sha: head, deleted_at: null };
    // 一覧を読み切れなかったときは、消えたと決めつけない
    else if (!head && b.head_sha && !b.deleted_at && refs.length < BRANCH_PAGES * 100) patch = { deleted_at: new Date().toISOString() };
    if (!patch) continue;
    await patchFlowBranch(sb, b.id, patch);
    Object.assign(b, patch);
  }

  // PRの控えを GitHub に合わせる
  const byName = new Map(rows.branches.map(b => [b.name, b]));
  const known = new Set([...names, ...byName.keys()]);

  // PRが GitHub の画面など Dev Ticket の外で作られたときは「実装し終えた」印が付いていない。
  // まだ1件も印が無いブランチからPRが出ていたら、中のチケットは全部そのPRに入ったものとして扱う
  // （1件でも印があれば、印の無いものは作業中なので変えない）。
  // 下のPRの控えのチケット（ticketIdsOf）は印のあるものだけを数えるので、控えを書く前に付ける（KAIZEN202612-072）
  for (const b of rows.branches) {
    const inside = rows.tickets.filter(t => t.branch_id === b.id);
    if (!inside.length || inside.some(t => t.implemented_at)) continue;
    const pr = own.filter(p => String(p.head?.ref ?? "") === b.name && (p.merged_at || p.state === "open") && known.has(String(p.base?.ref ?? "")))
      .sort((x, y) => String(x.created_at).localeCompare(String(y.created_at)))[0];
    if (!pr) continue;
    const sha = pr.head?.sha ?? null;
    await markImplemented(sb, b.id, inside.map(t => t.ticket_id), pr.created_at, sha);
    for (const t of inside) Object.assign(t, { implemented_at: pr.created_at, implemented_sha: sha });
  }

  const recs = new Map(rows.merges.map(m => [m.pr_number, m]));
  for (const p of own) {
    const number = Number(p.number);
    const rec = recs.get(number);
    const source = rec?.source_branch ?? String(p.head?.ref ?? "");
    const target = String(p.base?.ref ?? "");
    if (!known.has(source) || !known.has(target)) continue;
    const state: FlowMergeRow["state"] = p.merged_at ? "merged" : p.state !== "open" ? "closed"
      : rec?.state === "conflict" && rec.head_sha === (p.head?.sha ?? null) ? "conflict" : "open";
    if (rec && rec.state === state && rec.target_branch === target) continue;
    // マージの直後は、一覧がまだ古いことがある。マージ済みと分かっているものは戻さない
    if (rec?.state === "merged") continue;
    const row: FlowMergeRow = {
      pr_number: number, source_branch: source, target_branch: target, head_branch: String(p.head?.ref ?? ""),
      head_sha: p.head?.sha ?? null, state,
      direct: byName.get(source)?.kind === "hotfix", pull_down: rec?.pull_down ?? false,
      ticket_ids: rec?.ticket_ids?.length ? rec.ticket_ids : ticketIdsOf(rows, source),
      merge_sha: p.merged_at ? (p.merge_commit_sha ?? null) : null,
      message: null, merged_at: p.merged_at ?? null, created_at: p.created_at,
    };
    await saveFlowMerge(sb, projectId, repo, number, row);
    recs.set(number, row);
    // まとめのブランチに入った開発ブランチを、中身として記録する
    const s = byName.get(source), t = byName.get(target);
    if (p.merged_at && s && t?.kind === "bundle" && !rows.members.some(m => m.bundle_id === t.id && m.branch_id === s.id)) {
      await addFlowMember(sb, projectId, t.id, s.id);
      rows.members.push({ bundle_id: t.id, branch_id: s.id });
    }
  }
  rows.merges = Array.from(recs.values()).sort((a, b) => a.pr_number - b.pr_number);

  const url = (n: number) => `https://github.com/${repo}/pull/${n}`;
  const edges = edgesOf(rows, repo);

  // PRのたどり方で入っていると分からなかった親だけを、コミットで確かめる
  const extra = new Map<string, Set<string>>();
  const groups = new Map<string, { b: FlowBranchRow; sha: string; parent: string; key: string }[]>();
  const byId = new Map(rows.branches.map(b => [b.id, b]));
  // 上限を超えたときに後へ回るよう、終わっているチケットは最後に並べる
  const isDone = (t: FlowTicketRow) => adoption.done.has(t.ticket_id);
  for (const t of [...rows.tickets.filter(t => !isDone(t)), ...rows.tickets.filter(isDone)]) {
    const b = byId.get(t.branch_id);
    if (!b || !t.implemented_at) continue;
    const walked = walkEntries(b.name, t.implemented_at, edges);
    const { head, merged } = commitsOf(rows, b, t.implemented_sha, walked);
    const shas = Array.from(new Set([...(head ? [head] : []), ...merged]));
    const key = `${b.id}#${t.ticket_id}`;
    const top = Math.max(...names.map((p, i) => (walked.has(p) ? i : -1)));
    // 直接入れた直し（hotfix）は、終わっていても「直しを入れた親より下の親」に入ったかを確かめる。
    // 下の親への取り込みが「もう入っていた」で終わると、マージの記録が残らないため（KAIZEN202612-117）
    const direct = b.kind === "hotfix"
      ? Array.from(walked.values()).map(e => e.via).find(e => e?.source === b.name) ?? null : null;
    const lower = direct ? lowerParents(topo, direct.target) : [];
    names.forEach((p, i) => {
      if (walked.has(p)) return;
      if (knownInside(b, shas, p)) { extra.set(key, (extra.get(key) ?? new Set()).add(p)); return; }
      for (const sha of !isDone(t) ? shas : i > top ? merged : lower.includes(p) ? shas : []) {
        if (b.contained?.[sha]?.[p] === parents.get(p)) continue;
        const k = `${sha}#${p}`;
        groups.set(k, [...(groups.get(k) ?? []), { b, sha, parent: p, key }]);
      }
    });
  }
  const todo = opts?.light ? [] : Array.from(groups.values()).slice(0, COMPARE_MAX);
  const dirty = new Set<FlowBranchRow>();
  for (let i = 0; i < todo.length; i += COMPARE_CHUNK) {
    await Promise.all(todo.slice(i, i + COMPARE_CHUNK).map(async g => {
      const head = parents.get(g[0].parent)!;
      const inside = await isInside(gh, head, g[0].sha);
      for (const j of g) {
        j.b.contained = { ...j.b.contained, [j.sha]: { ...(j.b.contained?.[j.sha] ?? {}), [j.parent]: inside ? "yes" : head } };
        dirty.add(j.b);
        if (inside) extra.set(j.key, (extra.get(j.key) ?? new Set()).add(j.parent));
      }
    }));
  }
  await Promise.all(Array.from(dirty).map(b => patchFlowBranch(sb, b.id, { contained: b.contained })));

  return {
    view: buildFlowView(rows, topo, edges, extra), topo, rows,
    partial: !opts?.light && groups.size > todo.length,
    stopped: rows.merges.filter(m => m.state === "open" || m.state === "conflict").map(m => ({
      number: m.pr_number, url: url(m.pr_number), source: m.source_branch, target: m.target_branch, head: m.head_branch,
      state: m.state as "open" | "conflict", pullDown: m.pull_down, ticketIds: m.ticket_ids ?? [], message: m.message,
    })),
  };
}

/**
 * 開発ブランチ・まとめのブランチ source を target に入れられない理由。入れられるなら null。
 *   ・最初に入れられる親には、いつでも入れられる
 *   ・ほかの環境・main へは、「次に進む先」が target の環境に、もう入っていること
 *   ・main から先（production）へは、開発ブランチは入れない（main を丸ごと入れる）
 * まとめのブランチは、中の開発ブランチのどれかが入っていればよい（まとめてから次の環境へ入れるため）
 */
export async function enterError(gh: FlowGh, rows: FlowRows, repo: string, topo: FlowTopo, source: FlowBranchRow, target: string): Promise<string | null> {
  if (topo.entry.includes(target)) return null;
  const from = topo.envs.filter(p => topo.next[p] === target);
  if (!from.length) return `「${target}」へは、「${topo.parents.find(p => topo.next[p] === target)}」を丸ごと入れます。開発ブランチは入れられません。`;
  const edges = edgesOf(rows, repo);
  const inside = new Set([source.id, ...rows.members.filter(m => m.bundle_id === source.id).map(m => m.branch_id)]);
  const shas = new Set<string>();
  for (const b of rows.branches.filter(x => inside.has(x.id))) {
    if (edges.some(e => e.source === b.name && from.includes(e.target))) return null;
    for (const t of rows.tickets.filter(x => x.branch_id === b.id && x.implemented_at)) {
      const walked = walkEntries(b.name, t.implemented_at!, edges);
      if (from.some(p => walked.has(p))) return null;
      const { head, merged } = commitsOf(rows, b, t.implemented_sha, walked);
      for (const sha of [...(head ? [head] : []), ...merged]) {
        if (from.some(p => knownInside(b, [sha], p))) return null;
        shas.add(sha);
      }
    }
  }
  // 控えには無くても、GitHub では入っているもの（PRを使わない push など）
  for (const sha of shas) for (const p of from) if (await isInside(gh, p, sha)) return null;
  return `「${source.name}」は、まだ ${from.join("・")} に入っていないため、${target} へは入れられません。先に ${from.join("・")} へ入れてください。`;
}

const WBS_IN_NAME = /[A-Za-z][A-Za-z0-9]*-\d+(?:-\d+)*/g;

/**
 * 番号の入ったブランチのうち、まだ記録に無いものを「チケットが入った開発ブランチ」として記録する。
 * 対象は、まだ終わっていないチケットのものだけ（終わったものまで入れると、木が過去のブランチで埋まる）。
 * ブランチが消えていても、親にマージ済みのPRがあれば取り込む（main には入ったが本番にはまだ、を出すため）。
 */
async function adoptBranches(
  sb: SupabaseClient, projectId: string, repo: string, rows: FlowRows, pulls: any[], heads: Map<string, string>, skip: string[],
): Promise<{ adopted: boolean; done: Set<string> }> {
  const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", projectId);
  const sprintIds = ((sprints ?? []) as any[]).map(s => s.id);
  if (!sprintIds.length) return { adopted: false, done: new Set() };
  const all = await allRows(() => sb.from("sprint_tickets").select("id, wbs, status").in("sprint_id", sprintIds)
    .order("created_at", { ascending: true }).order("id", { ascending: true }));
  const done = new Set<string>(all.filter(t => DONE_STATUSES.has(t.status)).map(t => String(t.id)));
  const byWbs = new Map<string, string>();
  for (const t of all) if (!done.has(String(t.id)) && t.wbs) byWbs.set(String(t.wbs).toUpperCase(), String(t.id));

  // Dev Ticket の「ブランチを作成」で作ったもの。名前に番号が無くてもチケットが分かる
  const { data: made } = await sb.from("ticket_github_branches").select("branch_name, ticket_id")
    .eq("project_id", projectId).eq("repo", repo)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  const madeFor = new Map(((made ?? []) as any[]).map(r => [String(r.branch_name), String(r.ticket_id)]));

  const ticketsFor = (name: string): string[] => {
    const own = madeFor.get(name);
    if (own) return done.has(own) ? [] : [own];
    const out = new Set<string>();
    for (const w of name.match(WBS_IN_NAME) ?? []) {
      // 子チケットの番号（T-012-1）が無ければ、親の番号（T-012）で探す
      const hit = byWbs.get(w.toUpperCase()) ?? byWbs.get((/^[A-Za-z][A-Za-z0-9]*-\d+/.exec(w)?.[0] ?? "").toUpperCase());
      if (hit) out.add(hit);
    }
    return Array.from(out);
  };

  const tracked = new Set(rows.branches.map(b => b.name));
  // コンフリクトを直すための一時的なブランチは、開発ブランチではない
  const helper = new Set(rows.merges.filter(m => m.head_branch !== m.source_branch).map(m => m.head_branch));
  const pullsOf = new Map<string, any[]>();
  for (const p of pulls) {
    if (!p.merged_at && p.state !== "open") continue;
    const h = String(p.head?.ref ?? "");
    pullsOf.set(h, [...(pullsOf.get(h) ?? []), p]);
  }
  const landed = pulls.filter(p => p.merged_at && skip.includes(String(p.base?.ref ?? ""))).map(p => String(p.head?.ref ?? ""));
  let adopted = false;
  for (const name of new Set([...heads.keys(), ...landed])) {
    if (!name || tracked.has(name) || skip.includes(name) || helper.has(name) || FIX_BRANCH_RE.test(name)) continue;
    const ids = ticketsFor(name);
    if (!ids.length) continue;
    const prs = (pullsOf.get(name) ?? []).sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)));
    const sha = heads.get(name) ?? prs[prs.length - 1]?.head?.sha ?? null;
    const id = await saveFlowBranch(sb, projectId, repo, {
      name, kind: name.startsWith("hotfix/") ? "hotfix" : "dev", parent: String(prs[0]?.base?.ref ?? ""), headSha: sha,
    });
    await addFlowTickets(sb, projectId, id, ids);
    // PRのあるものは実装し終えている。無いものは作業中のまま（PRを作ったときに印が付く）
    if (prs[0]) await markImplemented(sb, id, ids, prs[0].created_at, sha);
    adopted = true;
  }
  if (adopted) {
    const { error } = await sb.from("github_flow_repos").upsert(
      { project_id: projectId, repo, adopted_at: new Date().toISOString() }, { onConflict: "project_id,repo" });
    if (error) console.error("[github flow] adopted_at", error.message);
  }
  return { adopted, done };
}
