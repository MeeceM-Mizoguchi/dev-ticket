// ============================================================
// マージ先の環境が今見ている DB と、そこにまだ流していない SQL を調べる（KAIZEN202612-054）。
//
// ・実行先は、呼ばれるたびに環境の設定から読み直す。本番のブランチは、Dev Ticket が DB を決めないので「SQLを流す本番DB」を使う
// ・Vercel に接続していなくても、インフラの「データベース」で環境ごとに選んだ DB に流す（KAIZEN202612-060。dbSettings.ts）。
//   Vercel で「つなぐ DB」を選んでいる環境は、今見ている DB と流す先がずれないよう、そちらを優先する
// ・環境の「マージのときに SQL を自動で流す」がオフなら流さない（設定の行が無い環境は、今までどおり）
// ・流すものは、マージ先に今あるファイルと、これから入るファイルのうち、その DB にまだ流していないもの全部
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { loadEnvPlaces, placeOf } from "./envPlaces.js";
import { flowReady, prodBranchFor, readTopo, type FlowGh, type FlowTopo } from "./githubFlow.js";
import type { VercelLink } from "./vercel.js";
import { loadDbHome, type DbHome } from "./dbSettings.js";
import { findTarget, loadEnvDbs, refreshEnvDb, relayUnfinished, sqlReady, type EnvDb } from "./vercelDb.js";
import { addedInfo, inAddedOrder, listSqlFiles, readSqlTexts, type AddedInfo, type Gql, type SqlTree } from "./sqlFiles.js";
import { isDone, loadRuns, type SqlRun } from "./sqlRuns.js";
import { scanSql } from "./sqlScan.js";

/**
 * keep … Vercel の設定のまま／switching … 切り替えている途中・失敗・値が古い／noProd … 本番DBを選んでいない／noUrl … 接続文字列が無い／
 * unconfirmed … 実行済みを確かめていない／off … 環境の「自動で流す」がオフ（KAIZEN202612-060）
 */
export type SqlNoTarget = "keep" | "switching" | "noProd" | "noUrl" | "unconfirmed" | "off";

export interface SqlEnv {
  base: string; isProd: boolean;
  /** SQL を先に流し、全部成功したらマージする（本番の環境・本番の DB を見ている環境） */
  sqlFirst: boolean;
  /** 接続先の行。接続文字列（暗号化したもの）を含むので、応答に入れないこと */
  target: any | null;
  reason: { code: SqlNoTarget; text: string } | null;
  /** 環境の「マージのときに SQL を自動で流す」。設定の行が無い環境（前からの設定のまま）は null */
  auto: boolean | null;
}

/** リポジトリごとの、共通の準備 */
export interface SqlRepo {
  sb: SupabaseClient; f: FlowGh; gql: Gql; repo: string; topo: FlowTopo;
  /** 接続先・SQL のフォルダ・環境ごとの設定の置き場所 */
  home: DbHome;
  /** Vercel の結びつけ。無ければ null（KAIZEN202612-060） */
  link: VercelLink | null;
  prod: { branch: string | null; live: string | null };
  dbs: Record<string, EnvDb>;
  /** Vercel で動いていて、Vercel に接続している環境か */
  onVercel: (branch: string) => boolean;
}

/** SQL を流す準備ができているリポジトリか。できていなければ（DB の更新がまだ・Vercel にも接続していない など）null */
export async function loadSqlRepo(
  sb: SupabaseClient, p: { f: FlowGh; gql: Gql; projectId: string; organizationId: string | null; repo: string; defaultBranch: () => Promise<string> },
): Promise<SqlRepo | null> {
  if (!await sqlReady(sb) || !await flowReady(sb)) return null;
  const home = await loadDbHome(sb, p.organizationId, p.repo);
  if (!home) return null;
  const { link } = home;
  const defaultBranch = await p.defaultBranch();
  const [topo, dbs, places] = await Promise.all([
    readTopo(sb, p.f, p.projectId, p.repo, defaultBranch), link ? loadEnvDbs(sb, link) : null, loadEnvPlaces(sb, p.projectId, p.repo),
  ]);
  const prod = await prodBranchFor(sb, p.f, p.projectId, p.repo, defaultBranch, { parents: topo.heads });
  return {
    sb, f: p.f, gql: p.gql, repo: p.repo, home, link, topo, prod: { branch: prod.branch ?? (topo.parents.includes(defaultBranch) ? defaultBranch : null), live: prod.live },
    dbs: dbs ?? {}, onVercel: b => !!link && (!places || placeOf(places, link, b).place === "vercel"),
  };
}

/**
 * マージ先の環境が今見ている DB。環境ではないブランチ・SQL を流す DB を選んでいない環境なら null。決め方は、上から順に
 *   ① Vercel で「つなぐ DB」を選んでいる環境（本番以外）… その DB（今見ている DB と流す先をずらさない）
 *   ② インフラの「データベース」で選んだ DB（db_sql_envs。行があって選んでいなければ null）
 *   ③ 行が無い本番の環境 … 前からの「SQLを流す本番DB」
 *   ④ 行が無い、Vercel に接続している環境 … 今までどおり、流す先が決まらない理由を返す
 */
export async function sqlEnvOf(r: SqlRepo, base: string): Promise<SqlEnv | null> {
  if (!r.topo.parents.includes(base)) return null;
  const isProd = base === r.prod.branch || base === r.prod.live;
  const setting = r.home.envs[base];
  const auto = setting ? setting.auto : null;
  const no = (code: SqlNoTarget, text: string, target: any = null): SqlEnv => ({ base, isProd, sqlFirst: isProd || !!target?.is_production, target, reason: { code, text }, auto });
  const where = r.home.ready ? "プロジェクトの「設定」の「インフラ」の、この環境の「データベース」" : "プロジェクトの「設定」の「インフラ」";
  let id: string | null = null;
  let vercelDb: EnvDb | null = !isProd && r.onVercel(base) ? r.dbs[base] ?? null : null;
  if (vercelDb && r.link && (vercelDb.targetId || vercelDb.state !== "ready")) {
    if (vercelDb.state === "deploying") vercelDb = await refreshEnvDb(r.sb, r.link, base).catch(() => vercelDb);
    const db = vercelDb!;
    if (db.state === "applying" || db.state === "deploying") return no("switching", `${base} がつなぐ DB を、切り替えている途中です。終わってから使えます。`);
    if (db.state === "failed") return no("switching", `${base} がつなぐ DB の切り替えに失敗したままなので、どの DB を見ているかが決まりません。「DB を選ぶ」で、切り替え直してください。`);
    if (db.stale) return no("switching", `「${db.name}」の登録した値が、切り替えたあとに変わりました。${base} が今どの DB を見ているかが決まらないので、「DB を選ぶ」で、切り替え直してください。`);
    if (!db.targetId) return no("keep", `${base} がつなぐ DB は「Vercel の設定のまま」なので、どの DB を見ているかが Dev Ticket では分かりません。${where}で選ぶと、使えます。`);
    id = db.targetId;
  } else if (setting) {
    if (!setting.targetId) return null;
    id = setting.targetId;
  } else if (isProd && r.home.legacyProdId) {
    id = r.home.legacyProdId;
  } else if (r.onVercel(base)) {
    if (isProd) return no("noProd", `「SQLを流す本番DB」を選んでいないので、流す先が決まりません。${where}で選べます。`);
    return no("keep", `${base} がつなぐ DB は「Vercel の設定のまま」なので、どの DB を見ているかが Dev Ticket では分かりません。${where}で選ぶと、使えます。`);
  } else {
    return null;
  }
  const t = await findTarget(r.sb, r.home.place, id);
  if (!t.sql_cipher) return no("noUrl", `「${t.name}」に、SQLを流すための接続文字列がありません。${where}で、接続先を編集して登録すると、使えます。`, t);
  // 中継役の設定が途中（KAIZEN202612-061）
  const unfinished = relayUnfinished(t);
  if (unfinished) return no("noUrl", unfinished, t);
  if (!t.sql_checked_at) return no("unconfirmed", `「${t.name}」は、どの SQL まで実行済みかを、まだ確かめていません。${where}の「確かめる」から確かめると、使えます。`, t);
  if (auto === false) return no("off", `${base} は「マージのときに SQL を自動で流す」がオフなので、SQL は流しません。${where}で、オンにできます。`, t);
  return { base, isProd, sqlFirst: isProd || !!t.is_production, target: t, reason: null, auto };
}

/** これから入るもの。sha … PR（ブランチ）の先頭 */
export interface SqlHead { sha: string; number?: number; name: string }

export interface SqlPlanFile {
  path: string; hash: string;
  /** 中身を読むコミット */
  sha: string;
  /** まだマージ先に無い（これから入る） */
  incoming: boolean;
  /** 最初に追加した PR */
  pull: number | null;
  /** データや列を消す・書き換える文 */
  danger: string[];
  /** 自動では流せない理由。この手前で止まる */
  stop: string | null;
  /** 正しい SQL ではない理由（psql の命令がある・ファイルを読めない・大きすぎる）。stop にも入る（KAIZEN202612-086） */
  invalid: string | null;
  /** トランザクションで包まずに、1文ずつ流す理由。包んで流すなら null（KAIZEN202612-086） */
  raw: string | null;
  /** 前に失敗したときの理由 */
  failed: string | null;
}
export interface SqlPlanBody {
  files: SqlPlanFile[];
  /** 流したあとに、中身が変わっているもの（もう一度は流さない） */
  changed: string[];
  /** もう流し終わっているもの */
  done: string[];
}

/** つなぐ DB を変えるときの、変える前の DB には入っていて、変えた先には入っていない SQL */
export interface SqlDiff {
  /** 変える前の接続先。「Vercel の設定のまま」などで分からなければ null */
  before: any | null;
  after: any | null;
  /** 差を確かめられない理由 */
  reason: string | null;
  /** 環境のブランチにあり、流せるもの。流す順 */
  files: SqlPlanFile[];
  /** 変える前の DB には入っているが、環境のブランチに無いもの。流さない */
  outside: { path: string; pull: number | null }[];
  /** 変えた先に、もう入っているもの */
  done: string[];
}

const unready = (t: any): string | null => (!t.sql_cipher ? `「${t.name}」に、SQLを流すための接続文字列が登録されていません。`
  : relayUnfinished(t) ?? (!t.sql_checked_at ? `「${t.name}」は、どの SQL まで実行済みかを、まだ確かめていません。` : null));

/**
 * 環境 base がつなぐ DB を targetId（空なら Vercel の設定のまま）に変えるときの差。同じ DB のままなら null。
 * 変える前の DB が分からないときは、環境のブランチにあるファイルのうち、変えた先に入っていないもの。
 * 比べるのは Dev Ticket の記録で、DB の中身ではない
 */
export async function sqlDiffOf(r: SqlRepo, base: string, targetId: string): Promise<SqlDiff | null> {
  if (!r.link || !r.topo.parents.includes(base) || !r.onVercel(base) || base === r.prod.branch || base === r.prod.live) return null;
  const db = r.dbs[base] ?? null;
  // 切り替えに失敗したまま・登録した値が変わったままの環境は、今どの DB を見ているかが決まらない（sqlEnvOf と同じ）
  const beforeId = db?.state === "failed" || db?.stale ? null : db?.targetId ?? null;
  if (beforeId === (targetId || null)) return null;
  const [before, after] = await Promise.all([beforeId, targetId || null].map(id => (id ? findTarget(r.sb, r.home.place, id) : null)));
  const out: SqlDiff = { before, after, reason: null, files: [], outside: [], done: [] };
  out.reason = !after ? "「Vercel の設定のまま」では、どの DB につながるかが Dev Ticket では分かりません。" : unready(after) ?? (before && unready(before));
  if (out.reason) return out;
  const [plan, had] = await Promise.all([
    sqlPlanOf(r, { base, isProd: false, sqlFirst: !!after.is_production, target: after, reason: null, auto: null }, []),
    before ? loadRuns(r.sb, before) : Promise.resolve(null),
  ]);
  out.done = plan.done;
  out.files = had ? plan.files.filter(f => isDone(had.get(f.path))) : plan.files;
  if (!had) return out;
  const here = new Set([...plan.files.map(f => f.path), ...plan.done]);
  const now = await loadRuns(r.sb, after);
  const gone = Array.from(had.values()).filter(x => isDone(x) && !here.has(x.path) && !isDone(now.get(x.path))).sort((a, b) => (a.path < b.path ? -1 : 1));
  if (!gone.length) return out;
  // ほかの環境のブランチにあれば、追加した PR が分かる
  const trees = await listSqlFiles(r.gql, r.repo, r.home.folder, Array.from(r.topo.heads.values()));
  const pulls = new Map<string, number | null>();
  for (const [sha, tree] of trees) {
    const mine = gone.map(x => x.path).filter(p => !pulls.has(p) && tree.has(p));
    for (const p of mine) pulls.set(p, null);
    for (const [p, i] of await addedInfo(r.gql, r.repo, sha, mine)) pulls.set(p, i.pr);
  }
  out.outside = gone.map(x => ({ path: x.path, pull: pulls.get(x.path) ?? x.pulls[0] ?? null }));
  return out;
}

const MIXED = "このファイルは、マージ先と、入れるブランチの両方で変わっているので、マージしたあとの中身が決まりません。自動では流せません。";
const HAND = "手で実行して、「実行済み」の印を付けてください。";

/** マージしたあとに、SQL のフォルダに並ぶファイル */
async function mergedFiles(r: SqlRepo, base: string, heads: SqlHead[]): Promise<Map<string, { hash: string; sha: string; incoming: boolean; mixed: boolean }>> {
  const baseSha = r.topo.heads.get(base)!;
  const folder = r.home.folder;
  const froms = await Promise.all(heads.map(async h => String((await r.f(`/compare/${baseSha}...${h.sha}?per_page=1`))?.merge_base_commit?.sha ?? "")));
  const trees = await listSqlFiles(r.gql, r.repo, folder, [baseSha, ...heads.map(h => h.sha), ...froms]);
  const empty: SqlTree = new Map();
  const tree = (sha: string) => trees.get(sha) ?? empty;
  const out = new Map(Array.from(tree(baseSha)).map(([p, hash]) => [p, { hash, sha: baseSha, incoming: false, mixed: false }]));
  heads.forEach((h, i) => {
    const was = tree(froms[i]), now = tree(h.sha);
    for (const p of new Set([...was.keys(), ...now.keys()])) {
      const before = was.get(p), after = now.get(p), here = out.get(p);
      if (before === after || here?.hash === after) continue;
      if (!after) { if (here?.hash === before) out.delete(p); continue; }
      out.set(p, { hash: after, sha: h.sha, incoming: !here || here.incoming, mixed: !!here && here.hash !== before });
    }
  });
  return out;
}

/** まだ流していない SQL。流す順に並べる（マージ先にあるものが先、これから入るものがあと。それぞれ、追加された順） */
export async function sqlPlanOf(r: SqlRepo, env: SqlEnv, heads: SqlHead[]): Promise<SqlPlanBody> {
  const [all, runs] = await Promise.all([mergedFiles(r, env.base, heads), loadRuns(r.sb, env.target)]);
  const todo = Array.from(all).filter(([p]) => !isDone(runs.get(p)));
  const info = new Map<string, AddedInfo>();
  await Promise.all(Array.from(new Set(todo.map(([, x]) => x.sha))).map(async sha => {
    const mine = todo.filter(([, x]) => x.sha === sha).map(([p]) => p);
    for (const [p, i] of await addedInfo(r.gql, r.repo, sha, mine, sha === r.topo.heads.get(env.base))) info.set(p, i);
  }));
  const texts = await readSqlTexts(r.gql, r.f, r.repo, todo.map(([, x]) => x.hash));
  const order = [false, true].flatMap(incoming => inAddedOrder(todo.filter(([, x]) => x.incoming === incoming).map(([p]) => p), info));
  return {
    done: Array.from(all.keys()).filter(p => isDone(runs.get(p))),
    changed: Array.from(all).filter(([p, x]) => isDone(runs.get(p)) && runs.get(p)!.hash !== x.hash).map(([p]) => p).sort(),
    files: order.map(path => {
      const x = all.get(path)!, text = texts.get(x.hash) ?? null, run = runs.get(path);
      const scan = text === null ? null : scanSql(text);
      const invalid = scan ? scan.stop : UNREADABLE;
      return {
        path, hash: x.hash, sha: x.sha, incoming: x.incoming, pull: info.get(path)?.pr ?? null,
        danger: Array.from(new Set(scan?.marks.map(m => m.word) ?? [])),
        stop: stopOf(run, x.mixed, invalid), invalid, raw: scan?.raw ?? null,
        failed: run?.state === "failed" ? run.error : null,
      };
    }),
  };
}

/** ファイルを読めない・大きすぎる（正しい SQL ではないとして扱う。KAIZEN202612-086） */
export const UNREADABLE = "ファイルを読めないか、大きすぎる（1MB まで）ので、流せません。ファイルを分けるか、手で実行して「実行済み」の印を付けてください。";

function stopOf(run: SqlRun | undefined, mixed: boolean, invalid: string | null): string | null {
  if (run?.state === "running") return "今、ほかの人が流しています。終わってから、画面を読み直してください。";
  if (run?.state === "unknown") return `前に流したときの結果が分かりません。${run.error ?? ""}`;
  return mixed ? `${MIXED}${HAND}` : invalid;
}
