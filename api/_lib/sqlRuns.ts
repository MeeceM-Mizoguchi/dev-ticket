// ============================================================
// どの DB（接続先）に、どの SQL のファイルを流したかの記録（KAIZEN202612-054）。
//
// 表は supabase/add_db_sql_runs_KAIZEN202612-054.sql。接続先とファイルの組ごとに1行。
// 接続文字列を登録したら、まず「どの SQL まで実行済みか」を人が確かめて保存する（sql_checked_at）。それまでは自動で流さない。
// 記録は Dev Ticket の DB にあり、SQL を流す DB とは別なので、DB の中身を見て確かめているわけではない。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import type { VercelLink } from "./vercel.js";
import { saveFolderOf, type DbHome } from "./dbSettings.js";
import { at, check, DbError, findTarget, needSql, SQL_RUN_STALE_MS, type Place } from "./vercelDb.js";

export type SqlRunState = "running" | "success" | "failed" | "unknown" | "manual";
export interface SqlRun {
  path: string; hash: string; state: SqlRunState; error: string | null; branch: string | null; pulls: number[]; by: string | null; at: string;
}
/** 流し終わっている（もう流さない）記録か */
export const isDone = (r: Pick<SqlRun, "state"> | undefined) => r?.state === "success" || r?.state === "manual";

const STOPPED = "途中で応答が無くなり、最後まで流れたかが分かりません。DB を見て、流れていれば「実行済み」の印を付けてください。流れていなければ、「まだ流していない」に戻してください。";
const PAGE = 1000;

/** 接続先の記録（パス → 記録）。前の DB のときの記録は除く。止まったままの「実行中」は「結果が分からない」に書き換える */
export async function loadRuns(sb: SupabaseClient, target: { id: string; sql_since: string | null }): Promise<Map<string, SqlRun>> {
  const rows: any[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await sb.from("vercel_db_sql_runs").select("id, path, content_hash, state, error, branch, pull_numbers, run_by_name, run_at")
      .eq("target_id", target.id).order("run_at", { ascending: true }).order("id", { ascending: true }).range(from, from + PAGE - 1);
    check(error);
    rows.push(...((data ?? []) as any[]));
    if ((data ?? []).length < PAGE) break;
  }
  const since = target.sql_since ? new Date(target.sql_since).getTime() : 0;
  const out = new Map<string, SqlRun>();
  for (const r of rows) {
    if (new Date(r.run_at).getTime() < since) continue;
    if (r.state === "running" && Date.now() - new Date(r.run_at).getTime() > SQL_RUN_STALE_MS) {
      Object.assign(r, { state: "unknown", error: STOPPED });
      const { error } = await sb.from("vercel_db_sql_runs").update({ state: "unknown", error: STOPPED, finished_at: new Date().toISOString() })
        .eq("id", r.id).eq("state", "running");
      check(error);
    }
    out.set(String(r.path), {
      path: String(r.path), hash: String(r.content_hash), state: r.state, error: r.error ?? null, branch: r.branch ?? null,
      pulls: r.pull_numbers ?? [], by: r.run_by_name ?? null, at: r.run_at,
    });
  }
  return out;
}

const BUSY = "同じ DB に、ほかの人が SQL を流している途中です。終わってから、もう一度お試しください。";

/**
 * これから流すファイルを「実行中」にする。同じ DB に流せるのは同時に1つで、流し終わったものはもう流せない（DB の一意の決まりで守る）。
 * 返り値は、結果を書く関数
 */
export async function claimRun(
  sb: SupabaseClient, target: { id: string; sql_since: string | null }, by: { id: string; name: string },
  file: { path: string; hash: string }, from: { branch: string; pulls: number[] },
): Promise<(result: { state: "success" | "failed" | "unknown"; error?: string } | null) => Promise<void>> {
  const row = {
    target_id: target.id, path: file.path, content_hash: file.hash, state: "running", error: null, branch: from.branch, pull_numbers: from.pulls,
    run_by: by.id, run_by_name: by.name, run_at: new Date().toISOString(), finished_at: null,
  };
  const { data: old, error: e0 } = await sb.from("vercel_db_sql_runs").select("id").eq("target_id", target.id).eq("path", file.path).eq("state", "failed").maybeSingle();
  check(e0);
  const r = old
    ? await sb.from("vercel_db_sql_runs").update(row).eq("id", (old as any).id).eq("state", "failed").select("id")
    : await sb.from("vercel_db_sql_runs").insert(row).select("id");
  if (r.error?.code === "23505") throw new DbError(409, BUSY);
  check(r.error);
  const id = (r.data as any[])?.[0]?.id;
  if (!id) throw new DbError(409, BUSY);

  const finish = async (result: { state: "success" | "failed" | "unknown"; error?: string } | null) => {
    for (let i = 0; ; i++) {
      // null … 流さなかった。記録を残さない
      const { error } = result
        ? await sb.from("vercel_db_sql_runs").update({ state: result.state, error: result.error ?? null, finished_at: new Date().toISOString() }).eq("id", id)
        : await sb.from("vercel_db_sql_runs").delete().eq("id", id);
      if (!error) return;
      if (i >= 3) throw new DbError(500, result?.state === "success" ? "SQL は流れましたが、記録を書けませんでした。1分半ほどたつと「結果が分からない」になるので、「実行済み」の印を付けてください。" : "SQL の結果を記録できませんでした。");
      await new Promise(ok => setTimeout(ok, 400 * (i + 1)));
    }
  };
  // 「実行中」にするまでの間に、接続文字列が別の DB に変わっていたら流さない（このあとは、実行中なので変えられない）
  const { data: now, error } = await sb.from("vercel_db_targets").select("sql_since").eq("id", target.id).maybeSingle();
  if (error || (now as any)?.sql_since !== target.sql_since) {
    await finish(null);
    throw new DbError(409, "接続先の設定が変わったので、SQL を流していません。画面を読み直してください。");
  }
  return finish;
}

/** SQL 用の接続文字列を登録してある接続先。無ければ止める */
export async function findSqlTarget(sb: SupabaseClient, p: Place, id: string): Promise<any> {
  await needSql(sb);
  const target = await findTarget(sb, p, id);
  if (!target.sql_cipher) throw new DbError(409, `「${target.name}」には、SQLを流すための接続文字列が登録されていません。`);
  return target;
}

const MARKS_MAX = 3000;

/**
 * 「実行済み」の印を付け外しする。
 * confirm … 接続文字列を登録したあとの、最初の確かめ。marks に無いファイルは「まだ流していない」とする
 * since … 画面で見ていた DB の印。ほかの人が接続文字列を別の DB に変えていたら止める
 */
export async function markRuns(
  sb: SupabaseClient, home: Pick<DbHome, "place" | "folder">, by: { id: string; name: string }, p: { id: string; since: string; confirm: boolean; marks: unknown },
): Promise<{ name: string; done: string[]; undone: string[] }> {
  const link = home.place;
  const folder = home.folder;
  const target = await findSqlTarget(sb, link, p.id);
  const same = !!target.sql_since && new Date(target.sql_since).getTime() === new Date(p.since).getTime();
  if (!same || p.confirm === !!target.sql_checked_at) {
    throw new DbError(409, "ほかの人が、この接続先の設定を変えました。画面を読み直してから、もう一度お試しください。");
  }
  const marks = new Map<string, { hash: string; done: boolean }>();
  if (!Array.isArray(p.marks) || p.marks.length > MARKS_MAX) throw new DbError(400, "印の指定が不正です。");
  for (const m of p.marks as any[]) {
    const path = String(m?.path ?? ""), hash = String(m?.hash ?? "");
    if (!path.startsWith(`${folder}/`) || !/^[^/]+\.sql$/i.test(path.slice(folder.length + 1)) || !/^[0-9a-f]{40}$/i.test(hash)) {
      throw new DbError(400, "印の指定が不正です。画面を読み直してください。");
    }
    marks.set(path, { hash, done: m.done === true });
  }
  const runs = await loadRuns(sb, target);
  if (Array.from(runs.values()).some(r => r.state === "running")) {
    throw new DbError(409, "今、この DB に SQL を流している途中です。終わってから、もう一度お試しください。");
  }
  const done = Array.from(marks).filter(([, m]) => m.done).map(([path]) => path);
  const undone = Array.from(marks).filter(([path, m]) => !m.done && runs.has(path)).map(([path]) => path);
  const now = new Date().toISOString();
  if (p.confirm) {
    // 前に途中まで保存したもの・前の DB のものを残さない
    const { error } = await sb.from("vercel_db_sql_runs").delete().eq("target_id", target.id);
    check(error);
  }
  for (let i = 0; i < undone.length; i += 50) {
    const { error } = await sb.from("vercel_db_sql_runs").delete().eq("target_id", target.id).in("path", undone.slice(i, i + 50)).neq("state", "running");
    check(error);
  }
  if (done.length) {
    const { error } = await sb.from("vercel_db_sql_runs").upsert(done.map(path => ({
      target_id: target.id, path, content_hash: marks.get(path)!.hash, state: "manual", error: null, branch: null, pull_numbers: [],
      run_by: by.id, run_by_name: by.name, run_at: now, finished_at: now,
    })), { onConflict: "target_id,path" });
    check(error);
  }
  if (p.confirm) {
    // 印を全部書き終えてから「確かめた」にする（途中で落ちても、印の足りないまま流れ始めない）
    const { data, error } = await at(sb.from("vercel_db_targets").update({ sql_checked_at: now, sql_checked_by_name: by.name }), link)
      .eq("id", target.id).eq("sql_since", target.sql_since).select("id");
    check(error);
    if (!data?.length) throw new DbError(409, "ほかの人が、この接続先の設定を変えました。画面を読み直してから、もう一度お試しください。");
  }
  return { name: String(target.name), done, undone };
}

/** SQL のフォルダを変える。並ぶファイルが変わるので、どの接続先も、実行済みかを確かめ直してもらう */
export async function saveSqlFolder(sb: SupabaseClient, home: DbHome, folder: string, by: string) {
  await needSql(sb);
  if (folder === home.folder) return;
  const { error } = await at(sb.from("vercel_db_targets").update({ sql_checked_at: null, sql_checked_by_name: null }), home.place).not("sql_cipher", "is", null);
  check(error);
  await saveFolderOf(sb, home, folder, by);
}

/** 本番の環境で SQL を流す接続先を決める（空なら外す）。Vercel の環境変数もデプロイも変えない */
export async function saveSqlProdTarget(sb: SupabaseClient, link: VercelLink, id: string): Promise<string | null> {
  await needSql(sb);
  const target = id ? await findTarget(sb, link, id) : null;
  if (target && !target.is_production) throw new DbError(400, `「${target.name}」には「本番の DB」の印が付いていないので、選べません。`);
  const { error } = await at(sb.from("vercel_links").update({ sql_prod_target_id: target?.id ?? null }), link);
  check(error);
  return target?.name ?? null;
}
