// dev・stg・main・production のブランチの流れ（ENHA2-061）のフロント側クライアント。
// 計算はすべてサーバー（api/_lib/githubFlow.ts）で行い、ここは型と呼び出しだけを持つ。
import { callGithub, type MergeSqlOpts } from "@/app/lib/github";
import { trackDeploy, type GithubDeployTrack } from "@/app/lib/deployTracker";
import type { Place } from "@/app/lib/infra";
import type { VercelState } from "@/app/lib/vercel";

export type FlowKind = "dev" | "bundle" | "hotfix";

/** 本番のブランチが、GitHub のデプロイの記録から分からない理由 */
export type FlowProdHelp =
  | { kind: "workflow"; path: string; job: string; runsOn: string }
  | { kind: "not-deployed"; path: string; job: string }
  | { kind: "no-job"; paths: string[] }
  | { kind: "no-workflow" }
  | { kind: "other-branch"; refs: string[] }
  | { kind: "permission" };

/** 木の中の枝 */
export interface FlowBranchNode {
  type: "branch"; name: string; kind: FlowKind; at: string | null; pr: number | null; url: string | null;
  ticketIds: string[]; children: FlowBranchNode[];
}
export type FlowNode =
  | FlowBranchNode
  /** 親を丸ごと入れたもの（main → production など） */
  | { type: "whole"; name: string; at: string; pr: number; url: string; ticketIds: string[] }
  /** main・production に直接入れたもの */
  | { type: "direct"; name: string; at: string | null; pr: number | null; url: string | null; ticketIds: string[] };

export interface FlowTicketState {
  branch: string; kind: FlowKind; bundles: string[];
  /** 入っている親のブランチ（進む順） */
  in: string[];
  implemented: boolean;
  direct: { into: string; number: number; url: string; branch: string; deleted: boolean } | null;
}

/** 開いたまま・コンフリクトで止まっているPR */
export interface FlowStopped {
  number: number; url: string; source: string; target: string; head: string;
  state: "open" | "conflict"; pullDown: boolean; ticketIds: string[]; message: string | null;
}

/** 環境のブランチと、次に進む先（ほかの環境か main） */
export interface FlowEnv { name: string; next: string }

export interface FlowState {
  ready: true;
  repo: string;
  /** リポジトリにある親のブランチ（進む順。環境 → main → production） */
  parents: string[];
  /** 親のうちの環境（dev・stg や、追加したもの）。ここに無い親には、一時的なブランチで直接入れる */
  envs: string[];
  /** 親 → 次に進む親。マージできる組み合わせはこれで決まる */
  next: Record<string, string>;
  /** まだどこにも入っていない開発ブランチを、最初に入れられる親 */
  entry: string[];
  /** 環境の先にある親（ふつうは main） */
  base: string;
  /** 環境の設定を保存してあるか。false なら、GitHub にある dev・stg を環境として扱っている */
  configured: boolean;
  /** 環境の設定。null なら DB の準備がまだなので、環境を追加・編集する入口を出さない */
  envSettings: FlowEnv[] | null;
  defaultBranch: string;
  /** 親が1本だけ（main だけ など）。今までと同じ流れで扱う */
  simple: boolean;
  /** live … 今公開しているブランチ（Vercel 連携のときだけ）。pending … branch に変えたあと、まだ公開されていない */
  prod: { branch: string | null; help: FlowProdHelp | null; live?: string | null; pending?: boolean };
  /** リリースの判定に使うブランチ（本番のブランチ。分からなければ既定ブランチ） */
  releaseBranch: string;
  /** 親のブランチ → 環境のURL。登録したもの・Vercel から読み取ったもの・GitHub のデプロイの記録のもの、の順に優先する */
  urls: Record<string, string>;
  /** 登録したURLだけ。無ければ（null）DB の準備がまだなので、登録の入口を出さない */
  envUrls?: Record<string, string> | null;
  /** Vercel 連携（ENHA2-063）。このリポジトリを Vercel のプロジェクトに結びつけていなければ null */
  vercel?: {
    state: VercelState;
    /** Vercel から読み取った URL（親のブランチ → URL） */
    urls: Record<string, string>;
    /** Vercel の設定を読めていて、本番のブランチを変えられる */
    canChangeProd: boolean;
    /** 環境（親のブランチ）ごとに選んだ DB の接続先。無ければ（null）DB の準備がまだなので、入口を出さない */
    dbs?: Record<string, FlowEnvDb> | null;
    /** Vercel のログインを求める保護（Vercel Authentication）がかかっているか。分からなければ null。古いサーバーの応答には無い（KAIZEN202612-087） */
    protected?: boolean | null;
  } | null;
  /** 環境（親のブランチ）ごとに動いている場所。未設定は null。places そのものが null なら DB の準備がまだ（KAIZEN202612-050） */
  places?: Record<string, Place | null> | null;
  /**
   * 環境（親のブランチ）ごとのインフラのメモと、GitHub Actions から自動でセットした環境のワークフロー名（KAIZEN202612-082）。
   * 「AIで実装」「AIで手直し」の手順書のデプロイの手順に使う。DB の準備がまだなら null。古いサーバーの応答には無い
   */
  deploys?: Record<string, { memo: string; workflow: string | null }> | null;
  layerB: boolean;
  /**
   * ブランチの名前を変えるボタンを出すか（KAIZEN202612-112）。branches … 開発ブランチ・まとめのブランチ／envs … 環境のブランチ。
   * locked … 次の環境にマージしたあとで、名前を変えられない開発ブランチ・まとめのブランチ。ボタンを押せない形で出す（KAIZEN202612-116）。
   * 古いサーバーの応答には無い（ボタンを出さない）
   */
  rename?: { branches: boolean; envs: boolean; locked?: string[] };
  /** キーはチケットの id */
  tickets: Record<string, FlowTicketState>;
  trees: Record<string, FlowNode[]>;
  pending: { name: string; ticketIds: string[] }[];
  bundles: { name: string; ticketIds: string[] }[];
  /** GitHub に今ある開発ブランチ */
  live: { name: string; ticketIds: string[] }[];
  pullDown: { name: string; into: string; number: number; url: string; ticketIds: string[]; missing: string[] }[];
  /**
   * 開発ブランチ → main（base）にマージ済み・マージ中か（KAIZEN202612-074）。どちらでもないブランチは入らない。
   * 「AIで実装」の「既にあるブランチに入れる」の候補から外す。古いサーバーの応答には無い
   */
  baseMerge?: Record<string, { state: "merged" | "merging"; number: number; via: string }>;
  stopped: FlowStopped[];
  /** 件数が多く、まだ読み切れていない（続けて読むと残りが埋まる） */
  partial: boolean;
  changedAt: string | null;
}

/** その親のブランチに入ったら本番に入ったことになるか。本番が分からないときは既定ブランチを本番として扱う */
export function reachesProd(flow: Pick<FlowState, "next" | "releaseBranch">, branch: string): boolean {
  const seen = new Set<string>();
  for (let p: string | undefined = flow.releaseBranch; p && !seen.has(p); p = flow.next[p]) {
    if (p === branch) return true;
    seen.add(p);
  }
  return false;
}

/** 動いている場所が Vercel の環境か。場所を保存できるようになる前は、どの環境も今までどおり Vercel として扱う */
export const isOnVercel = (flow: Pick<FlowState, "places">, branch: string) => !flow.places || flow.places[branch] === "vercel";

/** 次に進む先が branch の親 */
export const prevParents = (flow: Pick<FlowState, "parents" | "next">, branch: string) => flow.parents.filter(p => flow.next[p] === branch);

/**
 * 親のブランチの流れを、1行ずつの文字にする。並んだ環境は「・」でつなぐ。
 * 例：dev・dev2 → stg → main → production ／ 合流する所が違うものは「qa → main」のように分ける
 */
export function flowLines(flow: Pick<FlowState, "parents" | "next">): string[] {
  const groups = new Map<string, string[]>();
  for (const p of flow.parents.filter(x => !prevParents(flow, x).length)) groups.set(flow.next[p] ?? "", [...(groups.get(flow.next[p] ?? "") ?? []), p]);
  const shown = new Set<string>();
  // 長いものを先に出し、あとの行は、もう出した所に合流したら止める
  const path = (from: string) => { const out: string[] = []; for (let p = from; p && !out.includes(p); p = flow.next[p]) out.push(p); return out; };
  return [...groups].map(([to, names]) => ({ names, rest: path(to) })).sort((a, b) => b.rest.length - a.rest.length).map(({ names, rest }) => {
    const stop = rest.findIndex(p => shown.has(p));
    const tail = stop < 0 ? rest : rest.slice(0, stop + 1);
    tail.forEach(p => shown.add(p));
    return [names.join("・"), ...tail].join(" → ");
  });
}

/** 登録できない URL なら、その理由。空は「登録を消す」なので通す（サーバーの parseEnvUrl と同じ判定） */
export function envUrlError(raw: string): string | null {
  const url = raw.trim();
  if (!url) return null;
  const bad = "URL は http:// か https:// で始まる形で入力してください。";
  if (!/^https?:\/\//i.test(url) || /\s/.test(url)) return bad;
  if (url.length > 2000) return "URL は 2000 文字までです。";
  try { return new URL(url).hostname ? null : bad; } catch { return bad; }
}

/** 親のブランチの環境の URL を登録する。url が空なら登録を消す */
export function saveFlowUrl(p: { projectId: string; repo: string; branch: string; url: string }) {
  return callGithub<{ ok: true } & FlowUrls>("flow-url", { body: p });
}
export type FlowUrls = { urls: Record<string, string>; envUrls: Record<string, string>; changedAt: string | null };

/**
 * 環境を1つ追加する（オーナー・管理者だけ）。GitHub にブランチを作って、環境として登録する。
 * 同じ名前のブランチが既にあれば exists が返る（何も変えない）。adopt を付けると、作らずにそのブランチを登録する
 */
export function addFlowEnv(p: FlowAt & { name: string; from: string; next: string; adopt?: boolean }) {
  return callGithub<{ ok: true; exists?: boolean; name?: string; created?: boolean; deploy?: EnvDeploy | null; deployError?: string | null }>("flow-env-add", { body: p });
}

/**
 * Vercel に作らせた環境の画面（KAIZEN202612-119）。building … 作っている／ready … できた／failed … 失敗した／canceled … 取り消された。
 * message … 失敗・取り消しの理由（Vercel の応答から）
 */
export interface EnvDeploy { id: string; state: "building" | "ready" | "failed" | "canceled"; message: string | null }
/** 環境を追加したとき、Vercel に画面を作らせた結果。deploy … 作り始めた／deployError … 作らせられなかった理由 */
export type EnvDeployStart = { branch: string; deploy: EnvDeploy | null; deployError: string | null };

/** ［URL を作る］。Vercel にその環境の画面を作らせる（オーナー・管理者だけ） */
export function startEnvDeploy(p: FlowAt & { branch: string }) {
  return callGithub<{ deploy: EnvDeploy }>("flow-env-deploy", { body: p });
}
/** 作らせた画面の状態と、その環境の URL（できたときだけ。控えを使わずに読み直す） */
export function readEnvDeploy(p: FlowAt & { branch: string; id: string }) {
  return callGithub<{ deploy: EnvDeploy; url: string | null }>("flow-env-deploy-status", { body: p });
}

/** 本番のブランチを変える前に出す、今の設定と中身の差。ahead … 新しく入るコミット／behind … 無くなるコミット */
export interface FlowProdPreview {
  current: string; live: string | null; pending: boolean; projectName: string;
  ahead: number | null; behind: number | null;
  last: { by: string; detail: string; at: string } | null;
}
export function previewFlowProd(p: FlowAt & { branch: string }) {
  return callGithub<FlowProdPreview>("flow-prod-preview", { body: p });
}
/** 本番のブランチを変える（オーナー・管理者だけ）。before … 画面で見ていた値。Vercel の今の設定と違えば止まる */
export function changeFlowProd(p: FlowAt & { branch: string; before: string }) {
  return callGithub<{ ok: true; branch: string; live: string | null; pending: boolean }>("flow-prod", { body: p });
}

/** 環境ごとに選んだ DB の接続先（ENHA2-063-5）。値は画面に返らない */
export interface FlowEnvDb {
  /** null は Vercel の設定のまま */
  targetId: string | null; name: string | null; isProduction: boolean;
  /** applying … 環境変数を設定している／deploying … デプロイし直している */
  state: "applying" | "deploying" | "ready" | "failed";
  message: string | null;
  /** 切り替えたあとに、登録した値が変わった（切り替え直すまで反映されない） */
  stale: boolean;
  by: string | null; at: string;
}
/** DB に流す SQL のファイルと、その DB での実行の記録（KAIZEN202612-054） */
export interface SqlFileRow {
  path: string; hash: string; addedAt: string | null; pull: number | null;
  /** 今あるブランチ */
  branches: string[];
  /** この接続先を使っている環境のブランチにあるか */
  inScope: boolean;
  /** changed … 流した（実行済みにした）ときから、ファイルの中身が変わっている */
  run: { state: "running" | "success" | "failed" | "unknown" | "manual"; error: string | null; branch: string | null; pulls: number[]; by: string | null; at: string; changed: boolean } | null;
}
export interface SqlFileList {
  target: { id: string; name: string; isProduction: boolean; since: string; confirmed: boolean };
  folder: string;
  /** used … この接続先を使っている環境がある。無ければ scope は全部の環境 */
  scope: string[]; used: boolean;
  /** リポジトリに追加された順 */
  files: SqlFileRow[];
}
export function fetchSqlFiles(p: FlowAt & { id: string }) {
  return callGithub<SqlFileList>("flow-sql-files", { body: p });
}
/** confirm … 接続文字列を登録したあとの、最初の確かめ */
export function markSqlDone(p: FlowAt & { id: string; since: string; confirm: boolean; marks: { path: string; hash: string; done: boolean }[] }) {
  return callGithub<{ targets: FlowDbTarget[] }>("flow-sql-mark", { body: p });
}
/** 接続文字列で DB につながるかを確かめる。sqlUrl が空なら、登録してあるもの */
/** kind … 選んだ DB の種類。接続文字列のホスト名と合わなければ、つながずに止める（KAIZEN202612-060） */
export function checkDbSql(p: FlowAt & { id?: string; sqlUrl: string; kind?: DbKind }) {
  /** relayStep … 中継役を通す接続先なら、確かめたあとの手順（KAIZEN202612-061） */
  return callGithub<{ ok: true; notOwned: number; relayStep?: number }>("flow-sql-check", { body: p });
}
export function saveSqlFolder(p: FlowAt & { folder: string }) {
  return callGithub<{ sqlFolder: string; targets: FlowDbTarget[] }>("flow-sql-settings", { body: p });
}
/** 本番の環境で SQL を流す接続先。空なら外す */
export function saveSqlProdTarget(p: FlowAt & { prodTargetId: string }) {
  return callGithub<{ prodTargetId: string | null }>("flow-sql-settings", { body: p });
}
/** 環境の、SQL を流す接続先（空なら選んでいない）と「マージのときに SQL を自動で流す」（KAIZEN202612-060） */
export function saveSqlEnv(p: FlowAt & { branch: string; targetId: string; auto: boolean }) {
  return callGithub<{ ok: true }>("flow-sql-settings", { body: p });
}

/** DB の種類（KAIZEN202612-060） */
export type DbKind = "supabase" | "aws" | "other";
export const DB_KIND_LABEL: Record<DbKind, string> = { supabase: "Supabase", aws: "AWS（RDS・Aurora）", other: "その他の PostgreSQL" };

/** マージすると流れる SQL の1本 */
export interface SqlPlanFile {
  path: string; hash: string; sha: string;
  /** まだマージ先に無い（今回のマージで入る） */
  incoming: boolean;
  pull: number | null; tickets: { wbs: string; title: string }[];
  /** データや列を消す・書き換える文（文字の検索なので、漏れることがある） */
  danger: string[];
  /** 自動では流せない理由。この手前で止まる */
  stop: string | null;
  /** トランザクションで包まずに、1文ずつ流す理由（途中で失敗すると、それより前の文は DB に残る。KAIZEN202612-086） */
  raw?: string | null;
  /** 前に失敗したときの理由 */
  failed: string | null;
}
/** マージ先の環境1つ分の、SQL の予定（KAIZEN202612-054）。sqlFirst … SQL を全部流してからマージする（本番の環境・本番の DB） */
export interface SqlPlan {
  base: string; isProd: boolean; sqlFirst: boolean;
  target: { id: string; name: string; isProduction: boolean } | null;
  /** 流す先が決まらない理由。あるときは自動で流せない */
  reason: { code: string; text: string } | null;
  /** 環境の「マージのときに SQL を自動で流す」。前からの設定のままの環境は null（KAIZEN202612-060）。true なら、チェックを入れた状態から始める */
  auto?: boolean | null;
  /** 一覧を作ったときの、PR の先頭のコミット */
  heads: Record<string, string>;
  files: SqlPlanFile[];
  /** 流したあとに中身が変わったもの／もう流し終わっているもの */
  changed: string[]; done: string[];
}
/** numbers … これからマージする PR／sources … まだ PR の無い、これから入れるブランチ */
export interface SqlPlanItem { base: string; numbers?: number[]; sources?: string[] }
/** 環境ではないブランチ・SQL を流す準備をしていないリポジトリの分は、返らない */
export function fetchSqlPlans(p: FlowAt & { items: SqlPlanItem[] }) {
  return callGithub<{ plans: SqlPlan[] }>("flow-sql-plan", { body: p });
}
export function fetchSqlText(p: FlowAt & { path: string; hash: string; sha: string }) {
  return callGithub<{ text: string; marks: { start: number; end: number; word: string }[] }>("flow-sql-text", { body: p });
}
/** already … ほかの人が先に流していた */
export function runSqlFile(p: FlowAt & { base: string; targetId: string; sqlFirst: boolean; path: string; hash: string; numbers?: number[]; heads?: Record<string, string>; reason?: string }) {
  return callGithub<{ state: "success" | "failed" | "unknown" | "already"; error: string | null }>("flow-sql-run", { body: p });
}

/** つなぐ DB を変えるときの、変える前の DB には入っていて、変えた先には入っていない SQL（KAIZEN202612-054-4） */
export interface SqlDiff {
  branch: string;
  /** 変える前の接続先。「Vercel の設定のまま」などで分からなければ null（環境のブランチにあるファイルと比べている） */
  before: { id: string; name: string; isProduction: boolean } | null;
  after: { id: string; name: string; isProduction: boolean } | null;
  /** 差を確かめられない理由 */
  reason: string | null;
  files: SqlPlanFile[];
  /** 環境のブランチに無いので、流せないもの */
  outside: { path: string; pull: number | null; tickets: { wbs: string; title: string }[] }[];
}
/** オーナー・管理者だけ。比べる準備ができていない・同じ DB のままなら null */
export function fetchSqlDiff(p: FlowAt & { branch: string; targetId: string }) {
  return callGithub<{ diff: SqlDiff | null }>("flow-sql-diff", { body: p });
}
export function runSqlDiffFile(p: FlowAt & { branch: string; targetId: string; fromId: string; path: string; hash: string; confirmProduction?: boolean }) {
  return callGithub<{ state: "success" | "failed" | "unknown" | "already"; error: string | null }>("flow-sql-diff-run", { body: p });
}

export interface FlowDbTarget {
  /** SQL を流すための接続文字列。準備（データベースの更新）がまだなら無い（KAIZEN202612-054） */
  sql?: { registered: boolean; checkedAt: string | null; checkedBy: string | null };
  id: string; name: string; isProduction: boolean; varNames: string[]; updatedBy: string | null; updatedAt: string; usedBy: string[];
  /** インフラの「データベース」で、SQL を流す先に選んでいる環境／DB の種類（KAIZEN202612-060。準備がまだなら無い） */
  sqlUsedBy?: string[]; kind?: DbKind | null;
  /** 中継役の設定（KAIZEN202612-061）。直接つなぐなら null、準備がまだなら無い */
  relay?: FlowRelay | null;
}

/** 中継役を通すときに入力する値（パスワードは別に送る） */
export interface FlowRelayInput {
  host: string; port: string; database: string; user: string;
  region: string; vpcId: string; subnetIds: string; securityGroupId: string;
}
/**
 * 中継役の設定（KAIZEN202612-061）。パスワードと秘密の値は返らない。
 * step … 3 設定ファイルを作った／4 AWS で作成した／5 つながった。name … AWS の関数とスタックの名前
 */
export interface FlowRelay {
  step: 3 | 4 | 5; name: string; url: string | null;
  host: string; port: number; database: string; user: string;
  region: string; vpcId: string; subnetIds: string[]; securityGroupId: string;
}

/** 登録した接続先の一覧・登録と編集・削除（オーナー・管理者だけ）。編集で value が空の変数は、登録してある値のまま */
export function fetchDbTargets(p: FlowAt) {
  /** relayReady … 中継役を通す準備（データベースの更新）が済んでいるか（KAIZEN202612-061） */
  return callGithub<{ targets: FlowDbTarget[]; sqlFolder?: string; relayReady?: boolean }>("flow-dbs", { body: p });
}
/** conn … つなぎ方（KAIZEN202612-061）。relay のときは relay と sqlPassword（空なら登録してあるもの）を送る */
export function saveDbTarget(p: FlowAt & {
  id?: string; name: string; isProduction: boolean; vars: { name: string; value: string }[]; sqlUrl?: string; sqlRemove?: boolean; kind?: DbKind;
  conn?: "relay" | "direct"; relay?: FlowRelayInput; sqlPassword?: string;
}) {
  return callGithub<{ id: string; targets: FlowDbTarget[] }>("flow-db-save", { body: p });
}
/** 中継役の手順（KAIZEN202612-061）。template … 設定ファイルを返す／created … AWS で作成した／url … 中継役の URL を保存する */
export function relayStep(p: FlowAt & { id: string; action: "template"; }): Promise<{ fileName: string; name: string; text: string; relay: FlowRelay }>;
export function relayStep(p: FlowAt & { id: string; action: "created" | "url"; url?: string }): Promise<{ relay: FlowRelay }>;
export function relayStep(p: FlowAt & { id: string; action: string; url?: string }) {
  return callGithub<any>("flow-db-relay", { body: p });
}
export function deleteDbTarget(p: FlowAt & { id: string }) {
  return callGithub<{ targets: FlowDbTarget[] }>("flow-db-delete", { body: p });
}
/**
 * 環境のつなぎ先を変える（オーナー・管理者だけ）。targetId が空なら Vercel の設定のままに戻す。デプロイの終わりは待たない。
 * overwrite が返ったら、まだ何も変わっていない（Vercel の画面で設定した変数がある。上書きしてよければ overwrite: true で送り直す）。
 * release … 一覧から外した環境・本番になったブランチに残っている設定を外す
 */
export function changeFlowEnvDb(p: FlowAt & { branch: string; targetId?: string; confirmProduction?: boolean; overwrite?: boolean; release?: boolean; /** 切り替えられるかを確かめるだけ */ checkOnly?: boolean }) {
  return callGithub<{ db: FlowEnvDb | null; overwrite?: string[] }>("flow-env-db", { body: p });
}
export function fetchFlowEnvDb(p: FlowAt & { branch: string }) {
  return callGithub<{ db: FlowEnvDb | null }>("flow-env-db-status", { body: p });
}

/** 最後のブランチ（本番に出るブランチ）を決める（KAIZEN202612-095。オーナー・管理者だけ）。branch が空なら未設定に戻す */
export function saveLastBranch(p: FlowAt & { branch: string | null }) {
  return callGithub<{ ok: true; branch: string | null }>("flow-last-branch", { body: p });
}

/** 環境の設定をまとめて書き換える（オーナー・管理者だけ）。before … 画面で見ていた設定（ほかの人の変更を消さないため） */
export function saveFlowEnvs(p: FlowAt & { envs: FlowEnv[]; before: FlowEnv[] }) {
  return callGithub<{ ok: true; envs: FlowEnv[] }>("flow-envs", { body: p });
}

/**
 * AIで実装中のチケット（KAIZEN202612-074）。main へのマージを止めたときに、サーバーが返す。
 * reserved … 「AIで実装」で手順をコピーしただけで、PR がまだ無い（「予定を外す」で外せる）。
 * false なら、そのブランチから環境（dev など）への PR が開いたまま
 */
export interface AiBusyTicket { id: string; wbs: string; title: string; branch: string; reserved: boolean }

/** 「AIで実装」で手順をコピーしただけの予定（PR がまだ無いもの）を外す（KAIZEN202612-074） */
export function releaseFlowReserve(p: { projectId: string; repo: string; items: { branch: string; ticketId: string }[] }) {
  return callGithub<{ ok: true; removed: number }>("flow-unreserve", { body: p });
}

/** AIで実装で選んだブランチと、そこで実装するチケットを記録する（GitHub には何も作らない） */
export function reserveFlowBranch(p: {
  projectId: string; repo: string; target: string; mode: "new" | "existing" | "hotfix"; name?: string; wbs: string[];
}) {
  return callGithub<{ ready: boolean }>("flow-reserve", { body: p });
}

/** 本番に入って進んだチケット */
export interface FlowAdvanced { id: string; wbs: string; title: string; status: "released" | "waiting-release" | "closed" }
/** コンフリクトを直すPR。head を直して push すると、同じ番号をもう一度マージできる */
export interface FlowConflict { number: number; url: string; head: string; source: string; target: string; message: string }

type FlowAt = { projectId: string; repo: string };

/** まとめのブランチを作る（既定ブランチから） */
export function createFlowBundle(p: FlowAt & { name: string; target: string }) {
  return callGithub<{ ok: true; name: string }>("flow-bundle", { body: p });
}

/** source を target へ入れるPRを用意する。none … 入れるものが無い／conflict … 直している途中のPRがまたコンフリクトした */
export function prepareFlowPull(p: FlowAt & { source: string; target: string; pullDown?: boolean; finish?: boolean }) {
  return callGithub<{ ok: true; none?: boolean; number?: number; url?: string; conflict?: boolean; message?: string }>("flow-pull", { body: p });
}

/** 用意したPR・止まっていたPRをマージする。コンフリクトなら ok: false で、直すPRが返る */
export function mergeFlowPull(p: FlowAt & { number: number; reason?: string } & MergeSqlOpts) {
  return callGithub<{ ok: true; number: number; checked?: boolean; already?: boolean; tickets?: FlowAdvanced[]; deploy?: GithubDeployTrack } | ({ ok: false; conflict: true } & FlowConflict)>("flow-merge", { body: p })
    .then(r => {
      // 本番のブランチへのマージだけ、サーバーが deploy を添える（KAIZEN202612-058）
      if (r.ok && r.deploy) trackDeploy({ projectId: p.projectId, ...r.deploy, label: `${r.deploy.branch} へのマージ（PR #${p.number}）` });
      return r;
    });
}

/** 止まっているPRを AI で直すための準備をする。もう直っていれば conflict: false */
export function prepareFlowFix(p: FlowAt & { number: number }) {
  return callGithub<{ ok: true; conflict: false; number: number } | ({ ok: true; conflict: true } & FlowConflict)>("flow-fix", { body: p });
}

/**
 * 「AI で直す」で渡す手順書（AIで実装と同じく、コピーして AI に貼る）。
 * マージは画面の［もう一度マージ］で人が行うので、APIキーは要らない。
 */
export function buildConflictPrompt(repo: string, c: FlowConflict): string {
  const own = c.head === c.source;
  return `# コンフリクトを直す手順書

ブランチ \`${c.source}\` を \`${c.target}\` に入れるプルリクエストが、コンフリクトで止まっています。
コンフリクトを直して push してください。**マージは Dev Ticket の画面で人が行うので、あなたはマージしません。**

- リポジトリ: ${repo}
- プルリクエスト: ${c.url}（#${c.number}）
- 直すブランチ: \`${c.head}\`${own ? "" : `（このプルリクエストのための一時的なブランチ。\`${c.source}\` には \`${c.target}\` を混ぜません）`}
- 取り込むブランチ: \`${c.target}\`

## 進め方

1. \`git remote get-url origin\` が ${repo} を指していることと、\`git status --porcelain\` が空であることを確かめる。違うときは、何も変えずに利用者に伝えて止まる。
2. 直すブランチを最新にする。
   \`\`\`
   git fetch origin
   git switch ${c.head}
   git pull --ff-only
   \`\`\`
3. 取り込む。${own ? "" : `先に \`${c.source}\` の新しい変更を入れ、そのあと \`${c.target}\` を入れる（「Already up to date.」ならそのまま次へ進む）。`}
   \`\`\`
${own ? "" : `   git merge origin/${c.source}\n`}   git merge origin/${c.target}
   \`\`\`
4. コンフリクトしたファイルを1つずつ直す。
   - 両方の変更の目的を、\`git log\` と変更の前後のコードで確かめてから直す。**片方の変更を消さない。**
   - どちらを残すべきか、コードから決められないときは、推測で進めず利用者に聞く。
   - コンフリクトと関係の無い修正は混ぜない。
5. 印（\`<<<<<<<\`・\`=======\`・\`>>>>>>>\`）が残っていないことを確かめ、リポジトリの検証（ビルド・テスト・型チェック。README や package.json にあるもの）を通す。
6. コミットして push する。
   \`\`\`
   git add <直したファイル>
   git commit --no-edit
   git push origin ${c.head}
   \`\`\`

## やらないこと

- プルリクエストのマージ・クローズ・作り直し
- 強制 push（\`--force\`）・rebase・ほかのブランチへの push
- ${own ? `\`${c.target}\` への push` : `\`${c.source}\`・\`${c.target}\` への push`}

## 終わったら

利用者に、直したファイルと直し方、検証の結果を伝える。最後に「Dev Ticket の『ブランチ管理』で［もう一度マージ］を押してください」と書く。
`;
}

/**
 * ブランチの流れの今の状態を、GitHub から読む。DB の準備（add_github_branch_flow.sql）がまだなら null。
 * light … コミットの比較をしない速い読み方／reload … 本番のブランチも決め直す
 */
export async function fetchFlowState(
  projectId: string, repo?: string | null, opts?: { light?: boolean; reload?: boolean },
): Promise<FlowState | null> {
  const r = await callGithub<FlowState | { ready: false }>("flow-state", {
    query: { projectId, repo: repo ?? undefined, light: opts?.light ? "1" : undefined, reload: opts?.reload ? "1" : undefined },
  });
  return r.ready ? r : null;
}

// ── ブランチの名前を変える（KAIZEN202612-112） ─────────────────────────

/** 名前を変えられない理由。ボタンを押したときに、ダイアログを開かずにポップアップで出す */
export type FlowRenameBlock =
  | { kind: "kind" | "prod" | "permission" | "merged"; message: string }
  | { kind: "pulls"; message: string; pulls: { number: number; url: string; title: string }[] }
  | { kind: "tickets"; message: string; tickets: string[] };

/** 名前を変えると閉じられるので、新しい名前で作り直す、まだマージしていないプルリクエスト（KAIZEN202612-116） */
export interface FlowRenamePull { number: number; url: string; title: string }

/** 名前を変えられるかを確かめる（何も変えない）。recreate … 作り直すプルリクエスト（古いサーバーの応答には無い） */
export function checkFlowRename(p: FlowAt & { branch: string }) {
  return callGithub<{ ok: true; kind: "dev" | "bundle" | "env"; recreate?: FlowRenamePull[] } | { ok: false; blocked: FlowRenameBlock }>("flow-rename", { body: { ...p, check: true } });
}

/**
 * GitHub のブランチの名前を変え、Dev Ticket の記録の古い名前も書き換える。warnings … 変えたあとに人がすること。
 * recreated … 作り直したプルリクエスト（前の番号 → 新しい番号）
 */
export function renameFlowBranch(p: FlowAt & { branch: string; name: string }) {
  return callGithub<{ ok: true; from: string; name: string; kind: "dev" | "bundle" | "env"; warnings: string[]; recreated?: { from: number; to: number; url: string }[] }>("flow-rename", { body: p });
}

/**
 * 名前を変えたあと、読み直さずに出せるよう、flow の中の古い名前を新しい名前に置き換える。
 * 値がちょうど古い名前の文字と、キーがちょうど古い名前のものだけを置き換える（URL などの一部に含まれるものは変えない）。
 * 種類・状態を表す項目（kind: "dev" など）は、ブランチ名と同じ文字でも置き換えない（環境「dev」の名前を変えたとき）
 */
const NOT_BRANCH_KEYS = new Set(["kind", "type", "state", "message", "help", "title", "url"]);
export function renameInFlow(flow: FlowState, from: string, to: string): FlowState {
  const walk = (v: unknown): unknown => {
    if (v === from) return to;
    if (Array.isArray(v)) return v.map(walk);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [k === from ? to : k, NOT_BRANCH_KEYS.has(k) ? x : walk(x)]));
    }
    return v;
  };
  return walk(flow) as FlowState;
}
