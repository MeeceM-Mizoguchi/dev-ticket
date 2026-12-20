// ============================================================
// Slack・GitHub の接続から戻す、プロジェクトの設定の場所（KAIZEN202612-049）。
//
// 戻り先は URL で受け取らず、プロジェクトのIDから DB の識別子を引いて組み立てる。
// 外から渡された文字をリダイレクト先に使わないので、ほかのサイトへは移せない。
// ★ 項目の名前は src/app/lib/projectSettingsLink.ts と揃えること
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";

export type ProjectSettingsItem = "basic" | "github" | "infra" | "notify" | "files";

/** どのプロジェクトか分からないときの戻り先（結果はプロジェクト管理の画面に出る） */
export const PROJECTS_PATH = "/projects";

/**
 * そのプロジェクトの設定の項目を開くパス。プロジェクトが見つからなければプロジェクト管理。
 * orgId … 渡したときは、その組織のプロジェクトに限る
 */
export async function projectSettingsPath(
  sb: SupabaseClient, projectId: string | null | undefined, item: ProjectSettingsItem, orgId?: string,
): Promise<string> {
  if (!projectId) return PROJECTS_PATH;
  const { data } = await sb.from("projects").select("id, slug, organization_id").eq("id", projectId).maybeSingle();
  const p = data as { id: string; slug: string | null; organization_id: string | null } | null;
  if (!p || (orgId && p.organization_id && String(p.organization_id) !== orgId)) return PROJECTS_PATH;
  return `/${encodeURIComponent(p.slug || String(p.id))}?settings=${item}`;
}

/** 戻り先に結果を付ける */
export function withResult(path: string, params: Record<string, string>): string {
  return `${path}${path.includes("?") ? "&" : "?"}${new URLSearchParams(params)}`;
}
