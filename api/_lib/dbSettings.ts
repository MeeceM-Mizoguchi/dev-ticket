// ============================================================
// SQL を流す DB の、Vercel に頼らない設定（KAIZEN202612-060）。
//
//   ・接続先（vercel_db_targets）は、組織とリポジトリごと。Vercel の結びつけが無くても登録できる
//   ・リポジトリごとの SQL のフォルダ（db_sql_repos）と、環境（ブランチ）ごとの SQL を流す接続先・「自動で流す」（db_sql_envs）
//
// 表は supabase/add_db_settings_KAIZEN202612-060.sql。SQL を当てる前は ready が false になり、
// 今までどおり Vercel の結びつけ（vercel_links の sql_folder・sql_prod_target_id）だけを使う。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadLink, type VercelLink } from "./vercel.js";
import { at, check, dbSettingsReady, DbError, type Place } from "./vercelDb.js";

export { dbSettingsReady };

/** 環境ごとの設定。targetId が null なら「選んでいない」（行があるので、前からの設定には戻らない） */
export interface SqlEnvSetting { targetId: string | null; auto: boolean; by: string | null; at: string }

/** リポジトリの、SQL を流す DB の設定の置き場所 */
export interface DbHome {
  place: Place;
  /** Vercel の結びつけ。無くても SQL は流せる（新しい表があるとき） */
  link: VercelLink | null;
  /** 新しい表があるか */
  ready: boolean;
  folder: string;
  envs: Record<string, SqlEnvSetting>;
  /** 本番の環境で、db_sql_envs に行が無いときに使う、前からの「SQLを流す本番DB」 */
  legacyProdId: string | null;
}

/**
 * リポジトリの設定を読む。SQL を流す準備ができていなければ null
 * （新しい表が無く、Vercel の結びつけに SQL の列も無い／組織が分からない）
 */
export async function loadDbHome(sb: SupabaseClient, organizationId: string | null, repo: string, known?: VercelLink | null): Promise<DbHome | null> {
  const [link, ready] = await Promise.all([known === undefined ? loadLink(sb, organizationId, repo) : Promise.resolve(known), dbSettingsReady(sb)]);
  const orgId = link?.organizationId ?? organizationId;
  if (!orgId) return null;
  if (!ready) {
    if (!link || link.sqlFolder === undefined) return null;
    return { place: { organizationId: orgId, repo }, link, ready, folder: link.sqlFolder, envs: {}, legacyProdId: link.sqlProdTargetId ?? null };
  }
  const place = { organizationId: orgId, repo };
  const [folderRow, envRows] = await Promise.all([
    at(sb.from("db_sql_repos").select("sql_folder"), place).maybeSingle(),
    at(sb.from("db_sql_envs").select("branch, target_id, auto_run, changed_by_name, changed_at"), place).order("branch", { ascending: true }),
  ]);
  check(folderRow.error); check(envRows.error);
  const envs: Record<string, SqlEnvSetting> = {};
  for (const r of (envRows.data ?? []) as any[]) {
    envs[String(r.branch)] = { targetId: r.target_id ?? null, auto: r.auto_run === true, by: r.changed_by_name ?? null, at: r.changed_at };
  }
  return {
    place, link, ready, envs, legacyProdId: link?.sqlProdTargetId ?? null,
    folder: (folderRow.data as any)?.sql_folder ?? link?.sqlFolder ?? "supabase",
  };
}

const NOT_READY = "データベースの欄を使う準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。";

/** 環境の、SQL を流す接続先と「自動で流す」を保存する。呼ぶ側で、接続先が使えるか（確かめたか）を見ておくこと */
export async function saveSqlEnv(sb: SupabaseClient, home: DbHome, branch: string, v: { targetId: string | null; auto: boolean }, by: string) {
  if (!home.ready) throw new DbError(409, NOT_READY);
  const { error } = await sb.from("db_sql_envs").upsert({
    organization_id: home.place.organizationId, repo: home.place.repo, branch, target_id: v.targetId, auto_run: v.auto,
    changed_by_name: by, changed_at: new Date().toISOString(),
  }, { onConflict: "organization_id,repo,branch" });
  if (error?.code === "23503") throw new DbError(409, "接続先が見つかりません。ほかの人が削除した可能性があります。画面を読み直してください。");
  check(error);
}

/** SQL のフォルダを保存する。新しい表が無いときは、今までどおり Vercel の結びつけに書く */
export async function saveFolderOf(sb: SupabaseClient, home: DbHome, folder: string, by: string) {
  if (home.ready) {
    const { error } = await sb.from("db_sql_repos").upsert({
      organization_id: home.place.organizationId, repo: home.place.repo, sql_folder: folder, updated_by_name: by, updated_at: new Date().toISOString(),
    }, { onConflict: "organization_id,repo" });
    check(error);
    return;
  }
  if (!home.link) throw new DbError(409, NOT_READY);
  const { error } = await at(sb.from("vercel_links").update({ sql_folder: folder }), home.link);
  check(error);
}

