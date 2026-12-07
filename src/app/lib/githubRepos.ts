import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import type { GithubDeployCheckMode, ProjectGithubRepo } from "@/app/types";

// KAIZEN202612-013 プロジェクトに登録した GitHub のリポジトリ（project_github_repos）。
//
// projects.github_repo_full_name などの今の列は、メインのリポジトリの写しとして残している。
//   - 表が無い環境（add_project_github_repos.sql 未適用）・まだ行が無いプロジェクトでは、
//     projects の列からメインの1本だけを組み立てて返す（今までと同じ動き）。
//   - 保存するときは、表に書いたあとメインを projects の列へ写す（更新前の画面・サーバーもそのまま動く）。

const TABLE = "project_github_repos";

const COLUMNS =
  "id, project_id, repo_full_name, default_branch, display_name, sort_order, is_main, " +
  "deploy_check_url, deploy_check_key, deploy_check_mode, links_backfilled_at";

/** projects の行から、メインの1本を組み立てるための値（Project 型の一部） */
export interface ProjectRepoFallback {
  id: string;
  githubRepoFullName?: string | null;
  githubDefaultBranch?: string | null;
  deployCheckUrl?: string | null;
  deployCheckKey?: string | null;
  deployCheckMode?: GithubDeployCheckMode | null;
}

/** 設定画面で編集する1行（並び順は配列の順） */
export interface ProjectRepoDraft {
  repoFullName: string;
  defaultBranch: string | null;
  displayName: string | null;
  isMain: boolean;
}

/** 表が無い（SQL 未適用）ときのエラーか */
export function isMissingRepoTableError(e: { code?: string; message?: string } | null | undefined): boolean {
  if (!e) return false;
  if (e.code === "42P01" || e.code === "PGRST205") return true;
  const msg = e.message ?? "";
  return msg.includes(TABLE) && (msg.includes("does not exist") || msg.includes("schema cache"));
}

/** 表示名。空ならリポジトリ名（owner を除いた部分） */
export function repoLabel(r: Pick<ProjectGithubRepo, "repoFullName" | "displayName">): string {
  const name = r.displayName?.trim();
  if (name) return name;
  const i = r.repoFullName.indexOf("/");
  return i >= 0 ? r.repoFullName.slice(i + 1) : r.repoFullName;
}

/** 一覧の中のメイン。印が無ければ先頭 */
export function mainRepoOf<T extends Pick<ProjectGithubRepo, "isMain">>(repos: T[]): T | null {
  return repos.find(r => r.isMain) ?? repos[0] ?? null;
}

function fromRow(r: any): ProjectGithubRepo {
  return {
    id: r.id ?? null,
    projectId: r.project_id,
    repoFullName: r.repo_full_name,
    defaultBranch: r.default_branch ?? null,
    displayName: r.display_name ?? null,
    sortOrder: r.sort_order ?? 0,
    isMain: !!r.is_main,
    deployCheckUrl: r.deploy_check_url ?? null,
    deployCheckKey: r.deploy_check_key ?? null,
    deployCheckMode: (r.deploy_check_mode ?? "off") as GithubDeployCheckMode,
    linksBackfilledAt: r.links_backfilled_at ?? null,
  };
}

/** projects の列から作ったメインの1本（リポジトリが無ければ空） */
export function fallbackRepos(p: ProjectRepoFallback): ProjectGithubRepo[] {
  if (!p.githubRepoFullName) return [];
  return [{
    id: null,
    projectId: p.id,
    repoFullName: p.githubRepoFullName,
    defaultBranch: p.githubDefaultBranch ?? null,
    displayName: null,
    sortOrder: 0,
    isMain: true,
    deployCheckUrl: p.deployCheckUrl ?? null,
    deployCheckKey: p.deployCheckKey ?? null,
    deployCheckMode: (p.deployCheckMode ?? "off") as GithubDeployCheckMode,
    linksBackfilledAt: null,
  }];
}

/**
 * 複数のプロジェクトのリポジトリをまとめて読む。
 * tableReady … 表があるか（false なら SQL 未適用。2本以上は保存できない）
 */
export async function fetchReposForProjects(projects: ProjectRepoFallback[]): Promise<{
  byProject: Map<string, ProjectGithubRepo[]>; tableReady: boolean;
}> {
  const byProject = new Map<string, ProjectGithubRepo[]>();
  const useFallback = () => { for (const p of projects) byProject.set(p.id, fallbackRepos(p)); };
  if (!isSupabaseEnabled || projects.length === 0) { useFallback(); return { byProject, tableReady: true }; }

  const { data, error } = await supabase!
    .from(TABLE)
    .select(COLUMNS)
    .in("project_id", projects.map(p => p.id))
    // 並びが毎回変わらないよう2つ重ねる（BUG-01）
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) {
    if (!isMissingRepoTableError(error)) console.error("[githubRepos] リポジトリの一覧を取得できませんでした:", error.message);
    useFallback();
    return { byProject, tableReady: !isMissingRepoTableError(error) };
  }
  for (const r of (data ?? []) as any[]) {
    const list = byProject.get(r.project_id) ?? [];
    list.push(fromRow(r));
    byProject.set(r.project_id, list);
  }
  // 行が無いプロジェクト（SQL を当てたあとに projects だけ書かれたもの）は projects の列から作る
  for (const p of projects) if (!byProject.has(p.id)) byProject.set(p.id, fallbackRepos(p));
  return { byProject, tableReady: true };
}

/** 1つのプロジェクトのリポジトリを読む（projects の列も読み、表が無いときに使う） */
export async function fetchProjectRepos(projectId: string): Promise<ProjectGithubRepo[]> {
  if (!isSupabaseEnabled || !projectId) return [];
  const { data: p } = await supabase!
    .from("projects")
    .select("id, github_repo_full_name, github_default_branch, deploy_check_url, deploy_check_key, deploy_check_mode")
    .eq("id", projectId)
    .maybeSingle();
  const fallback: ProjectRepoFallback = {
    id: projectId,
    githubRepoFullName: (p as any)?.github_repo_full_name ?? null,
    githubDefaultBranch: (p as any)?.github_default_branch ?? null,
    deployCheckUrl: (p as any)?.deploy_check_url ?? null,
    deployCheckKey: (p as any)?.deploy_check_key ?? null,
    deployCheckMode: (p as any)?.deploy_check_mode ?? "off",
  };
  const { byProject } = await fetchReposForProjects([fallback]);
  return byProject.get(projectId) ?? [];
}

/** 保存の前の確認。問題があれば理由の文を返す */
export function validateRepoDrafts(drafts: ProjectRepoDraft[]): string | null {
  const seen = new Set<string>();
  for (const d of drafts) {
    const name = d.repoFullName.trim();
    if (!name) return "リポジトリが選ばれていない行があります。リポジトリを選ぶか、その行を削除してください";
    const key = name.toLowerCase();
    if (seen.has(key)) return `${name} が2回登録されています。同じプロジェクトに同じリポジトリは1回しか登録できません`;
    seen.add(key);
  }
  return null;
}

/**
 * 1つのプロジェクトのリポジトリを保存する（並び順は配列の順）。
 * 戻り値の added … 新しく登録したリポジトリ（過去の PR の穴埋めに使う）。
 * 失敗したら throw する。
 */
export async function saveProjectRepos(
  projectId: string,
  drafts: ProjectRepoDraft[],
  tableReady: boolean,
): Promise<{ added: string[] }> {
  if (!isSupabaseEnabled) return { added: [] };
  const invalid = validateRepoDrafts(drafts);
  if (invalid) throw new Error(invalid);

  const list = drafts.map(d => ({ ...d, repoFullName: d.repoFullName.trim() }));
  // メインは1本だけ。印が無ければ先頭をメインにする
  const mainIdx = Math.max(0, list.findIndex(d => d.isMain));
  const main = list[mainIdx] ?? null;

  // 表が無い環境では、今までどおり projects の1列だけに書く
  if (!tableReady) {
    if (list.length > 1) {
      throw new Error("2本以上のリポジトリを登録するには、DB の更新（add_project_github_repos.sql）が必要です。管理者にお問い合わせください");
    }
    const { data: before } = await supabase!.from("projects").select("github_repo_full_name").eq("id", projectId).maybeSingle();
    await writeProjectMirror(projectId, main, null);
    const prev = (before as any)?.github_repo_full_name ?? null;
    return { added: main && main.repoFullName !== prev ? [main.repoFullName] : [] };
  }

  const { data: existing, error: readErr } = await supabase!
    .from(TABLE).select("id, repo_full_name").eq("project_id", projectId);
  if (readErr) throw new Error(readErr.message);
  const before = new Set(((existing ?? []) as any[]).map(r => r.repo_full_name as string));
  const keep = new Set(list.map(d => d.repoFullName));

  // 1) 外したリポジトリの行を消す
  const removed = [...before].filter(r => !keep.has(r));
  if (removed.length) {
    const { error } = await supabase!.from(TABLE).delete().eq("project_id", projectId).in("repo_full_name", removed);
    if (error) throw new Error(error.message);
  }

  if (list.length) {
    // 2) メインの印を外してから付け直す（メインは1本だけの一意の条件にぶつからないように）
    const { error: resetErr } = await supabase!.from(TABLE)
      .update({ is_main: false }).eq("project_id", projectId).eq("is_main", true);
    if (resetErr) throw new Error(resetErr.message);

    // 3) 登録・更新。本番反映の確認の設定（deploy_check_*）は送らない（今の値を残す）
    const now = new Date().toISOString();
    const { error: upErr } = await supabase!.from(TABLE).upsert(
      list.map((d, i) => ({
        project_id: projectId,
        repo_full_name: d.repoFullName,
        default_branch: d.defaultBranch?.trim() || null,
        display_name: d.displayName?.trim() || null,
        sort_order: i,
        is_main: i === mainIdx,
        updated_at: now,
      })),
      { onConflict: "project_id,repo_full_name" },
    );
    if (upErr) throw new Error(upErr.message);
  }

  // 4) メインを projects の列へ写す（本番反映の確認の設定も、メインの行の値にそろえる）
  let mainRow: ProjectGithubRepo | null = null;
  if (main) {
    const { data } = await supabase!.from(TABLE).select(COLUMNS)
      .eq("project_id", projectId).eq("repo_full_name", main.repoFullName).maybeSingle();
    mainRow = data ? fromRow(data) : null;
  }
  await writeProjectMirror(projectId, main, mainRow);

  return { added: list.map(d => d.repoFullName).filter(r => !before.has(r)) };
}

/** メインのリポジトリを projects の列へ写す。main が null なら連携を外す（紐付けのデータは残す） */
async function writeProjectMirror(projectId: string, main: ProjectRepoDraft | null, mainRow: ProjectGithubRepo | null): Promise<void> {
  const patch: Record<string, unknown> = {
    github_repo_full_name: main?.repoFullName ?? null,
    github_default_branch: main ? (main.defaultBranch?.trim() || null) : null,
    github_enabled: !!main,
  };
  if (mainRow) {
    patch.deploy_check_url = mainRow.deployCheckUrl;
    patch.deploy_check_key = mainRow.deployCheckKey;
    patch.deploy_check_mode = mainRow.deployCheckMode;
  }
  const { error } = await supabase!.from("projects").update(patch).eq("id", projectId);
  if (error) throw new Error(error.message);
}
