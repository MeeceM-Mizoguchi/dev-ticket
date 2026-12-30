// ============================================================
// GitHub連携（docs/github-integration-design.md）
//
//   GET  /api/github/install-start?orgId=xxx      … App のインストール画面へ飛ばす
//   GET  /api/github/install-callback             … GitHub から戻ってくる着地点
//   GET  /api/github/status                       … セットアップ状態（画面の分岐に使う）
//   GET  /api/github/repos                        … インストールで許可されたリポジトリ
//   GET  /api/github/pulls?projectId=             … PR一覧
//   GET  /api/github/pull?projectId=&number=      … PR詳細（マージ可否・チェック）
//   GET  /api/github/issues?projectId=
//   GET  /api/github/commits?projectId=&branch=
//   GET  /api/github/branches?projectId=
//   GET  /api/github/links?projectId=&ticketId=   … チケットに紐付いたPR/Issue
//   GET  /api/github/deploy-status?projectId=     … 本番反映の状態（遅れ・未反映PR・理由）
//   POST /api/github/deploy-check   { projectId } … 本番反映を今すぐ確認し直す
//   GET  /api/github/deploy-overview?orgId=       … 組織全体の診断（未保護・未設定・遅延）
//   POST /api/github/merge     { projectId, number, method }
//   POST /api/github/review    { projectId, number, event, body }
//   POST /api/github/comment   { projectId, number, body }
//   POST /api/github/link      { projectId, ticketId, kind, number }
//   POST /api/github/unlink    { projectId, id }
//   POST /api/github/ticket-pull-create { wbs, head, title, body?, base?, repo? } … APIキーで bot 名義のPRを作り、チケットへ紐づける
//   POST /api/github/ticket-merge       { wbs, number, repo? }                   … APIキーで、チケットに紐づいたPRを bot 名義で Squash マージする
//                                                                                  （dev・stg のあるリポジトリのブランチどうしはマージコミット。ENHA2-061-5）
//   POST /api/github/ticket-sql-run     { wbs, number, productionDb, repo? }     … APIキーで、チケットに紐づいたPRのマージ先の環境が今見ている DB に、まだ流していない SQL を流す（KAIZEN202612-054）
//   POST /api/github/ticket-sql-count   { wbs, base, productionDb, sql, repo? }  … APIキーで、入れ先のブランチの環境が今見ている DB の件数（数字）だけを読む（KAIZEN202612-089）
//     repo（"owner/name"）を省略したらメインのリポジトリ。登録していないリポジトリは 400（KAIZEN202612-013）
//
// 認証は「ログイン中ユーザーの Supabase アクセストークン」。
//   Authorization: Bearer <supabase access_token>
// ticket-pull-create / ticket-merge / ticket-sql-run / ticket-sql-count だけは Dev Ticket の APIキー（権限「すべて」）で認証する（BRU21-001）。
//   Authorization: Bearer dvt_live_xxxxx
//   「AIで実装」で AI が gh pr create / gh pr merge を使うと、PRとマージコミットが個人アカウント名義になり、
//   Vercel のプロジェクトに権限の無いアカウントだと本番デプロイが「Deployment was blocked」で止まる。
//   そこで、画面の「PRを作成」「マージ」と同じ処理（GitHub App の bot 名義）をAPIキーからも呼べるようにしている。
//   権限は、キーを発行した人（api_keys.created_by）の GitHub 権限で判定する。
//
// ★ 権限はここで必ずやり直す ★
//   ブラウザ側の githubPermission は表示の出し分け用でしかない。
//   installation token はリポジトリへの書き込み権限を持つため、
//   「読み取り=view以上 / 書き込み=merge」をサーバーで判定してから GitHub を叩く。
//
// ★ このファイルは自己完結させている ★
//   Vercel のサーバー関数は src/ を同梱しないため（api/v1/[resource].ts と同じ事情）。
//   エンドポイントを1ファイルにまとめているのも、認証と権限判定を複製しないため。
// ============================================================
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";
import dns from "dns";
import { authenticateApiKey, SCOPE_LABEL, type ApiKeyRow } from "../_lib/apiKeyAuth.js";
import {
  addFlowTickets, aiBusyOf, baseMergeOf, bundlesOf, commitsOf, edgesOf, enterError, envListError, loadFlowEnvs, FIX_BRANCH_RE, findFlowBranch, findFlowMerge, flowMergeMethod, flowReady, isInside, isParentName, knownInside, loadEnvUrls, loadFlowRows, lowerParents,
  markImplemented, needsFixBranch, parseEnvUrl, patchFlowBranch, prodBranchFor, reachesProd, readFlow, readHead, readTopo, releaseFlowTickets, renameLockedBranches, saveEnvUrl, saveFlowBranch, saveFlowEnvs,
  saveFlowMerge, ticketIdsOf, ticketsEnteredBy, touchFlow, vercelProdOf, lastBranchOf, walkEntries, type BaseMerge, type FlowBranchRow, type FlowEnv, type FlowGh, type FlowMergeRow, type FlowRows, type FlowTopo,
} from "../_lib/githubFlow.js";
import { actionsWorkflowOf, autoSetPlaces, decidedByUser, guessPlaces, isElsewhere, isPlace, loadEnvPlaces, MEMO_MAX, PLACE_LABEL, placeOf, placesBase, withoutElsewhere, type EnvPlaces, type SavedPlaces } from "../_lib/envPlaces.js";
import * as server from "../_lib/serverDeploy.js";
import { applyEnvDb, DbError, deleteTarget, findTarget, listTargets, loadEnvDbs, needSql, refreshEnvDb, relayOf, relayReady, relayTemplateOf, releaseEnvDb, saveRelayStep, saveTarget, sqlReady, sqlUrlOf, type DbTarget, type EnvDb, type Place as DbPlace } from "../_lib/vercelDb.js";
import { relayCheck, relayCount, relayNameOf, relayRun, relayRunRaw } from "../_lib/sqlRelay.js";
import { checkSqlUrl, COUNT_ONLY_SELECT, countSqlOf, countSqlText, kindProblem, parseDbKind, parseSqlUrl, runSqlText, runSqlTextRaw, SQL_COUNT_MAX_MS, SQL_RUN_MAX_MS, SqlConnError, type CountOutcome, type SqlOutcome } from "../_lib/sqlConn.js";
import { escHtml, pauseTicket, postTicketComment } from "../_lib/ticketComment.js";
import { loadDbHome, saveSqlEnv, type DbHome } from "../_lib/dbSettings.js";
import { addedInfo, inAddedOrder, listSqlFiles, parseSqlFolder, readSqlTexts, type AddedInfo, type Gql } from "../_lib/sqlFiles.js";
import { loadSqlRepo, sqlDiffOf, sqlEnvOf, sqlPlanOf, type SqlEnv, type SqlHead, type SqlPlanBody, type SqlRepo } from "../_lib/sqlPlan.js";
import { claimRun, findSqlTarget, loadRuns, markRuns, saveSqlFolder, saveSqlProdTarget } from "../_lib/sqlRuns.js";
import { scanSql } from "../_lib/sqlScan.js";
import { PROJECTS_PATH, projectSettingsPath, withResult } from "../_lib/projectSettingsUrl.js";
import { changeProdBranch, deployBranch, loadLink, prodPending, readDeploy, reconnectMessage, vercelProd, VercelError, vercelUrls, type VercelDeploy, type VercelLink } from "../_lib/vercel.js";
import { autoLinkVercel } from "../_lib/vercelAutoLink.js";

const GITHUB_API = "https://api.github.com";
const UA = "dev-ticket";

// @vercel/node の型チェックが auth.getUser を解決できないケースがあるため型だけ緩める
type AuthLike = { getUser: (jwt?: string) => Promise<{ data: { user: any }; error: any }> };

/** 応答に載せる表示用の段階。3軸の権限を1段階に畳んだもの（BRU13-054） */
type GithubLevel = "none" | "view" | "merge";

/** 操作ごとの権限（BRU13-054）。src/app/lib/githubPerms.ts と同じ判定をここにも置く */
type GithubActionLevel = "none" | "view" | "write";
interface GithubPerms {
  /** プルリクエストの作成 */
  pull: GithubActionLevel;
  /** マージ・レビュー承認・コメント投稿 */
  merge: GithubActionLevel;
  /** ブランチの作成 */
  branch: GithubActionLevel;
}

function admin(): SupabaseClient {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase not configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

function publicUrl(): string {
  return process.env.PUBLIC_URL
    ?? (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : "http://localhost:5173");
}

function appConfigured(): boolean {
  return !!(process.env.GITHUB_APP_ID && process.env.GITHUB_APP_PRIVATE_KEY && process.env.GITHUB_APP_SLUG);
}

function visibility(): "private" | "public" {
  return process.env.GITHUB_APP_VISIBILITY === "private" ? "private" : "public";
}

// ── GitHub App の認証 ────────────────────────────────────────
/**
 * 環境変数に貼られた PEM を整える。
 * ・Vercel に1行で入れると改行が `\n` のままになる
 * ・Windows で開いた .pem をコピーすると CRLF が混ざり、Node の PEM パーサが弾く
 * ・前後に引用符が付いたまま貼られることがある
 */
function privateKeyPem(): string {
  // PEM は改行が意味を持つため、環境変数に貼る過程で壊れやすい。
  // 壊れない入れ方として、PEM 全体を base64 にしたものを
  // GITHUB_APP_PRIVATE_KEY_BASE64 に入れる方法も受け付ける（こちらを優先）。
  const b64 = (process.env.GITHUB_APP_PRIVATE_KEY_BASE64 || "").trim();
  let pem = b64
    ? Buffer.from(b64.replace(/\s+/g, ""), "base64").toString("utf8")
    : (process.env.GITHUB_APP_PRIVATE_KEY || "").trim();

  if ((pem.startsWith('"') && pem.endsWith('"')) || (pem.startsWith("'") && pem.endsWith("'"))) {
    pem = pem.slice(1, -1);
  }

  // GITHUB_APP_PRIVATE_KEY 側に base64 を入れられていた場合も拾う
  if (!pem.includes("-----BEGIN") && pem.length > 100 && /^[A-Za-z0-9+/=\s]+$/.test(pem)) {
    const decoded = Buffer.from(pem.replace(/\s+/g, ""), "base64").toString("utf8");
    if (decoded.includes("-----BEGIN")) pem = decoded;
  }

  pem = pem.replace(/\\n/g, "\n").replace(/\r\n/g, "\n").replace(/\r/g, "\n").trim();

  // 環境変数の入力欄に貼ったときに改行が空白へ潰されることがある。
  // 見出しは残っているのに改行が足りない場合は、64文字ごとに折り返して組み直す。
  const m = pem.match(/-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END ([A-Z0-9 ]+)-----/);
  if (m && (pem.match(/\n/g) ?? []).length < 3) {
    const body = m[2].replace(/\s+/g, "");
    const lines = body.match(/.{1,64}/g) ?? [];
    pem = `-----BEGIN ${m[1]}-----\n${lines.join("\n")}\n-----END ${m[3]}-----\n`;
  } else if (m && !pem.endsWith("\n")) {
    pem += "\n";
  }
  return pem;
}

/**
 * 鍵の「形」だけを説明する。値そのものは絶対に出さない。
 * DECODER エラーは原因が分からないので、どこが壊れているかを管理者に伝えるためのもの。
 */
function privateKeyShape(): string {
  const b64 = (process.env.GITHUB_APP_PRIVATE_KEY_BASE64 || "").trim();
  const raw = (process.env.GITHUB_APP_PRIVATE_KEY || "").trim();
  const source = b64 ? "GITHUB_APP_PRIVATE_KEY_BASE64" : "GITHUB_APP_PRIVATE_KEY";
  const value = b64 || raw;
  if (!value) return `${source} が空です`;

  const pem = privateKeyPem();
  const head = pem.match(/-----BEGIN ([A-Z0-9 ]+)-----/);
  const body = pem.replace(/-----[^-]*-----/g, "").replace(/\s+/g, "");
  const parts = [
    `変数=${source}`,
    `長さ=${value.length}`,
    head ? `見出し=${head[1]}` : "見出し=見つかりません",
    `終端=${/-----END [A-Z0-9 ]+-----/.test(pem) ? "あり" : "なし"}`,
    `改行=${(pem.match(/\n/g) ?? []).length}`,
    `本文=${body.length}文字`,
    `本文がbase64として妥当=${body.length > 0 && /^[A-Za-z0-9+/=]+$/.test(body) ? "はい" : "いいえ"}`,
  ];
  return parts.join(" / ");
}

/**
 * App 自身を名乗る JWT。
 * exp は GitHub 側の上限がちょうど10分なので、境界で弾かれないよう余裕を持たせている
 * （iat を60秒戻したうえで exp は +7分。iat からの幅は8分）。
 */
function appJwt(): string {
  const appId = process.env.GITHUB_APP_ID!;
  const now = Math.floor(Date.now() / 1000);
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const data = `${enc({ alg: "RS256", typ: "JWT" })}.${enc({ iat: now - 60, exp: now + 420, iss: appId })}`;
  try {
    const sig = crypto.sign("RSA-SHA256", Buffer.from(data), privateKeyPem()).toString("base64url");
    return `${data}.${sig}`;
  } catch (e) {
    // 鍵の形式が壊れているとここで落ちる。原因が分かる文言にして上へ投げる
    throw new GithubError(500, `GITHUB_APP_PRIVATE_KEY を秘密鍵として読み込めませんでした（${(e as Error)?.message ?? ""}）`);
  }
}

/**
 * installation token は1時間有効。Vercel のインスタンスが使い回される間だけ効く
 * 軽いキャッシュを持たせる（毎回取り直しても動くが、レート制限に効く）。
 */
const tokenCache = new Map<string, { token: string; expiresAt: number }>();

async function installationToken(installationId: string): Promise<string> {
  const hit = tokenCache.get(installationId);
  // 残り5分を切ったら取り直す
  if (hit && hit.expiresAt - Date.now() > 5 * 60_000) return hit.token;

  // 失敗の理由を種類ごとに分けて投げる（KAIZEN202612-057）。
  // 「接続が解除されている」と記録してよいのは、GitHub が外されている・止められていると答えたときだけ。
  // 鍵が読めない（App の設定の誤り）は、再接続では直らないので別の種類にする
  let jwt: string;
  try {
    jwt = appJwt();
  } catch (e) {
    throw new InstallationTokenError(500, String((e as Error)?.message ?? e), "auth");
  }
  let res: Response;
  try {
    res = await fetch(`${GITHUB_API}/app/installations/${installationId}/access_tokens`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${jwt}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": UA,
      },
    });
  } catch {
    throw new InstallationTokenError(502, "installation token の取得で GitHub につながりませんでした", "transient");
  }
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new InstallationTokenError(res.status, `installation token の取得に失敗しました: ${body.slice(0, 200)}`,
      tokenFailureReason(res.status, body));
  }
  const json = await res.json() as { token: string; expires_at: string };
  tokenCache.set(installationId, { token: json.token, expiresAt: new Date(json.expires_at).getTime() });
  return json.token;
}

class GithubError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

/**
 * 接続（インストール）が使えなかった理由（KAIZEN202612-057）。
 *   gone      … GitHub から App が外されている（404）
 *   suspended … GitHub 側で App が止められている（403 suspended）
 *   auth      … Dev Ticket の App 自身の認証が通らない（401・鍵が読めない）。再接続では直らない
 *   transient … 通信の失敗・GitHub の 5xx・回数制限など。時間をおけば直る
 * revoked_at を書き込むのは gone と suspended のときだけ。
 */
type InstallFailure = "gone" | "suspended" | "auth" | "transient";

class InstallationTokenError extends GithubError {
  reason: InstallFailure;
  constructor(status: number, message: string, reason: InstallFailure) { super(status, message); this.reason = reason; }
}

function tokenFailureReason(status: number, body: string): InstallFailure {
  if (status === 404) return "gone";
  if (status === 401) return "auth";
  if (status === 403 && /suspend/i.test(body)) return "suspended";
  return "transient";
}

/** 接続の確認で起きた失敗の種類。トークン以外の失敗は、止められている場合を除いて一時的とみなす */
function installFailureReason(e: unknown): InstallFailure {
  if (e instanceof InstallationTokenError) return e.reason;
  if (e instanceof GithubError && e.status === 403 && /suspend/i.test(e.message)) return "suspended";
  return "transient";
}

const NOT_CONNECTED = "GitHubとの接続が解除されています。管理者に再接続を依頼してください。";

function installFailureMessage(reason: InstallFailure): string {
  switch (reason) {
    case "gone": return NOT_CONNECTED;
    case "suspended": return "GitHub 側で Dev Ticket の GitHub App が止められています。管理者に再接続を依頼してください。";
    case "auth": return "Dev Ticket の GitHub App の認証が通りませんでした。再接続では直りません。Dev Ticket の GitHub App の設定（App ID と秘密鍵）を、システムの管理者に確かめてもらってください。";
    default: return "GitHub につながりませんでした。時間をおいて、もう一度お試しください。";
  }
}

async function gh(token: string, path: string, init?: { method?: string; body?: unknown }) {
  const res = await fetch(path.startsWith("http") ? path : `${GITHUB_API}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": UA,
      ...(init?.body ? { "Content-Type": "application/json" } : {}),
    },
    body: init?.body ? JSON.stringify(init.body) : undefined,
  });
  if (res.status === 204) return null;
  const json = await res.json().catch(() => null) as any;
  if (!res.ok) throw new GithubError(res.status, json?.message || `GitHub API エラー (${res.status})`);
  return json;
}

/** GitHub の英語メッセージをそのまま出さない（docs/github-integration-design.md 8-7） */
function jaMessage(e: unknown): { status: number; message: string } {
  // 接続のトークンが取れなかったときは、理由の種類ごとに文を分ける（KAIZEN202612-057）。
  // 再接続の案内は、本当に外れている・止められているときだけ
  if (e instanceof InstallationTokenError) {
    return { status: 502, message: installFailureMessage(e.reason) };
  }
  if (e instanceof GithubError) {
    const raw = (e.message || "").toLowerCase();
    if (e.status === 401 || e.status === 404) {
      if (e.status === 404 && raw.includes("installation")) {
        return { status: 502, message: "GitHubとの接続が解除されています。管理者に再接続を依頼してください。" };
      }
      return { status: 502, message: "リポジトリにアクセスできません。GitHub側で Dev Ticket の許可対象から外れた可能性があります。" };
    }
    if (e.status === 403 && raw.includes("rate limit")) {
      return { status: 429, message: "GitHubのリクエスト上限に達しました。しばらく待ってから「更新」を押してください。" };
    }
    if (e.status === 403 && raw.includes("archived")) {
      return { status: 403, message: "リポジトリがアーカイブされているため、書き込み操作はできません。" };
    }
    // 「Resource not accessible by integration」＝ GitHub App の権限不足。
    // 時間をおいても直らないので「再度お試しください」に混ぜず、設定変更へ誘導する。
    //
    // ただし、原因が「App の宣言」なのか「インストールの承認待ち」なのかは
    // ここでは分からない。断定すると直しに行く画面を誤って案内することになるため、
    // 書き込み系のハンドラは explainForbidden() で切り分けた文言に差し替える。
    // ここに残るのは、切り分けられなかったときの控えめな言い方だけ。
    if (e.status === 403) {
      return {
        status: 403,
        message: "GitHub App の権限が足りないため実行できませんでした。管理者に、プロジェクトの「設定」の「GitHub」の確認を依頼してください。",
      };
    }
    // ブランチ保護（必須チェック・必須レビュー）に弾かれた場合も 405 で返る。
    // コンフリクトと同じ文言にすると、直しに行く場所を誤って案内することになるので分ける。
    if (e.status === 405 && /required status check|approving review|review is required|protected branch|changes must be made through a pull request/.test(raw)) {
      return {
        status: 422,
        message: "ブランチ保護の条件を満たしていないためマージできません（必須チェックが未完了か、必須レビューが未承認です）。",
      };
    }
    if (e.status === 405 || raw.includes("not mergeable")) {
      return { status: 409, message: "コンフリクトがあるためマージできません。GitHub上で解消してください。" };
    }
    if (e.status === 409) {
      return { status: 409, message: "ベースブランチが更新されているためマージできません。最新化してから再度お試しください。" };
    }
    if (e.status === 422) {
      return { status: 422, message: "ブランチ保護の条件を満たしていないためマージできません（必須レビューまたは必須チェック）。" };
    }
    return { status: 502, message: "GitHubとの通信に失敗しました。時間をおいて再度お試しください。" };
  }
  return { status: 500, message: "処理に失敗しました。時間をおいて再度お試しください。" };
}

// ── App の権限（インストール単位） ───────────────────────────
/**
 * Dev Ticket が使う GitHub App の権限。
 *
 * マージは「マージ先ブランチに commit を積む」操作なので、Pull requests だけでなく
 * **Contents: Read & write** が要る。ここが Read のままだと GitHub は
 * 403 Resource not accessible by integration を返し、PR の閲覧・作成は通るのに
 * マージだけが必ず失敗する（原因が画面から分からない）。
 *
 * App 側の設定を変えても、インストール側が更新を承認するまで反映されないため、
 * 判定は App の宣言ではなく「インストールに実際に付いている権限」で行う。
 */
const REQUIRED_PERMISSIONS: { key: string; label: string; need: "read" | "write"; why: string }[] = [
  { key: "metadata", label: "Metadata", need: "read", why: "リポジトリ情報の取得" },
  { key: "pull_requests", label: "Pull requests", need: "write", why: "PRの作成・マージ・レビュー" },
  { key: "contents", label: "Contents", need: "write", why: "マージ（マージ先ブランチへの書き込み）" },
  { key: "issues", label: "Issues", need: "read", why: "Issue一覧" },
  { key: "checks", label: "Checks", need: "read", why: "CI状態の表示" },
];

/**
 * 「無くても機能は動くが、あると事故を検知できる」権限。
 *
 * 本番反映の確認（docs/deploy-verification-design.md）で使う。
 * Vercel の「Deployment was blocked」は Checks ではなく commit status 側に出ることがあり、
 * checks だけを見ていると失敗ですらなく「チェックなし」に見える。
 *
 * REQUIRED_PERMISSIONS に混ぜないのは、混ぜると既存のインストール全部に
 * 「その操作は実行しても必ず失敗します」という誤った警告が出るため。
 * こちらは「確認できていない」という別の弱い案内として出す。
 */
const OPTIONAL_PERMISSIONS: { key: string; label: string; need: "read" | "write"; why: string }[] = [
  { key: "statuses", label: "Commit statuses", need: "read", why: "Vercel等のデプロイ結果（blocked）の検知" },
  { key: "deployments", label: "Deployments", need: "read", why: "本番デプロイの成否の検知" },
];

const PERMISSION_RANK: Record<string, number> = { read: 1, write: 2, admin: 3 };

const PERMISSION_META = new Map(
  [...REQUIRED_PERMISSIONS, ...OPTIONAL_PERMISSIONS].map(p => [p.key, p]),
);

export interface MissingPermission { key: string; label: string; need: string; current: string; why: string }

/** 求めるレベルに届いていない権限だけを返す。読めなかったときは「不足」と決めつけない */
function shortage(
  perms: Record<string, string> | null | undefined,
  needs: { key: string; need: "read" | "write" }[],
): MissingPermission[] {
  if (!perms || typeof perms !== "object") return [];
  return needs
    .filter(n => (PERMISSION_RANK[perms[n.key]] ?? 0) < PERMISSION_RANK[n.need])
    .map(n => {
      const meta = PERMISSION_META.get(n.key);
      return {
        key: n.key,
        label: meta?.label ?? n.key,
        need: n.need === "write" ? "Read & write" : "Read",
        current: perms[n.key] === "write" ? "Read & write" : perms[n.key] === "read" ? "Read" : "なし",
        why: meta?.why ?? "",
      };
    });
}

function missingPermissions(perms: Record<string, string> | null | undefined): MissingPermission[] {
  return shortage(perms, REQUIRED_PERMISSIONS);
}

// ── 権限不足の切り分け（再発防止の中心） ─────────────────────
//
// 「Resource not accessible by integration」で失敗する原因は2段ある。
//
//   ① App 自体の宣言が足りない … GitHub の App 設定（所有者しか触れない）。
//      インストール側でいくら承認しても直らない。
//   ② 宣言は足りているが、インストールが更新を承認していない。
//
// ①と②で直しに行く画面が違うのに、以前は失敗後に②だけを案内していたため、
// 案内どおりに操作しても直らず同じ失敗を繰り返していた。
// ここで両方を見て、どちらが原因かと、直す場所のURLまで確定させる。

/** 操作ごとに「これが無いと必ず失敗する」権限 */
type OperationKey = "merge" | "create-pull" | "review" | "create-branch";

const OPERATION_NEEDS: Record<OperationKey, { key: string; need: "read" | "write" }[]> = {
  // マージはマージ先ブランチへ commit を積むため Contents: Read & write が要る
  merge: [{ key: "pull_requests", need: "write" }, { key: "contents", need: "write" }],
  "create-pull": [{ key: "pull_requests", need: "write" }, { key: "contents", need: "read" }],
  review: [{ key: "pull_requests", need: "write" }],
  // ブランチの作成は ref を1本足すだけなので Contents: Read & write で足りる
  "create-branch": [{ key: "contents", need: "write" }],
};

const OPERATION_LABELS: Record<OperationKey, string> = {
  merge: "マージ",
  "create-pull": "プルリクエストの作成",
  review: "レビューの送信",
  "create-branch": "ブランチの作成",
};

export interface PermissionBlock {
  /**
   * "app"     … App の設定そのものが足りない（承認では直らない）
   * "install" … 宣言は足りていて、承認がまだ
   * "repo"    … 権限は足りている。リポジトリ側（ブランチ保護など）で拒否された
   */
  scope: "app" | "install" | "repo";
  operation: OperationKey;
  missing: MissingPermission[];
  /** 直しに行くGitHubの画面 */
  fixUrl: string | null;
  message: string;
}

/** App 設定の権限ページ。App の所有者だけが開ける */
function appPermissionsUrl(): string | null {
  const slug = process.env.GITHUB_APP_SLUG;
  return slug ? `https://github.com/settings/apps/${slug}/permissions` : null;
}

/**
 * 権限は変わることが稀なので短くキャッシュする。
 * 承認した直後に古い判定を返し続けないよう、TTLは1分に留める。
 */
const PERMISSION_TTL = 60_000;
let appPermsCache: { perms: Record<string, string> | null; at: number } | null = null;
const installCache = new Map<string, { perms: Record<string, string> | null; manageUrl: string | null; at: number }>();

/** App が GitHub 上で宣言している権限（インストールとは別物） */
async function appPermissions(force = false): Promise<Record<string, string> | null> {
  if (!force && appPermsCache && Date.now() - appPermsCache.at < PERMISSION_TTL) return appPermsCache.perms;
  let perms: Record<string, string> | null = null;
  try {
    const app = await gh(appJwt(), "/app");
    perms = (app?.permissions as Record<string, string> | undefined) ?? null;
  } catch { /* 読めないときは判定しない（誤警告を出さない） */ }
  appPermsCache = { perms, at: Date.now() };
  return perms;
}

/** インストールに実際に付いている権限と、その設定画面のURL */
async function installationPermissions(installationId: string, force = false) {
  const hit = installCache.get(installationId);
  if (!force && hit && Date.now() - hit.at < PERMISSION_TTL) return hit;
  let entry = { perms: null as Record<string, string> | null, manageUrl: null as string | null, at: Date.now() };
  try {
    const inst = await gh(appJwt(), `/app/installations/${installationId}`);
    entry = {
      perms: (inst?.permissions as Record<string, string> | undefined) ?? null,
      manageUrl: (inst?.html_url as string | undefined) ?? null,
      at: Date.now(),
    };
  } catch { /* 同上 */ }
  installCache.set(installationId, entry);
  return entry;
}

/**
 * 接続しているアカウント全体で足りていない権限。
 *
 * 複数アカウントを接続していると、権限の承認状態はアカウントごとに違う。
 * 1つでも足りないアカウントがあればそのアカウントのリポジトリで取りこぼすので、
 * 不足は全アカウントの合併で出す（同じ権限は最初の1つにまとめる）。
 */
async function shortageAcross(
  installations: InstallationRow[], needs: { key: string; need: "read" | "write" }[], force = false,
): Promise<MissingPermission[]> {
  const seen = new Map<string, MissingPermission>();
  for (const inst of installations) {
    const { perms } = await installationPermissions(inst.installation_id, force);
    for (const m of shortage(perms, needs)) if (!seen.has(m.key)) seen.set(m.key, m);
  }
  return Array.from(seen.values());
}

/**
 * その操作が権限で止まるかを、実行前に判定する。
 * 止まらない（または判定できない）なら null。
 */
async function permissionBlock(installationId: string, operation: OperationKey, force = false): Promise<PermissionBlock | null> {
  const needs = OPERATION_NEEDS[operation];
  const label = OPERATION_LABELS[operation];

  const declared = await appPermissions(force);
  const declaredShort = shortage(declared, needs);
  if (declaredShort.length) {
    const names = declaredShort.map(m => `${m.label}（${m.need}）`).join("・");
    return {
      scope: "app",
      operation,
      missing: declaredShort,
      fixUrl: appPermissionsUrl(),
      message: `${label}に必要な ${names} が GitHub App 側に設定されていません。`
        + "インストール画面での承認では直りません。App の所有者が GitHub の App 設定で権限を追加し、"
        + "そのうえでインストール画面の更新を承認する必要があります。",
    };
  }

  const inst = await installationPermissions(installationId, force);
  const installShort = shortage(inst.perms, needs);
  if (installShort.length) {
    const names = installShort.map(m => `${m.label}（${m.need}）`).join("・");
    return {
      scope: "install",
      operation,
      missing: installShort,
      fixUrl: inst.manageUrl,
      message: `${label}に必要な ${names} の権限更新が、まだ承認されていません。`
        + "管理者が GitHub のインストール画面で権限の更新を承認すると使えるようになります。",
    };
  }
  return null;
}

/** 実行前の関門。ここで止めれば、まとめてマージが全件同じ理由で失敗することがなくなる */
async function assertPermitted(installationId: string, operation: OperationKey) {
  const block = await permissionBlock(installationId, operation);
  if (block) throw new HttpError(403, block.message, { permission: block });
}

/** GitHub が「App の権限が無い」と言っているか */
function isForbiddenByIntegration(e: unknown): boolean {
  return e instanceof GithubError && e.status === 403
    && (e.message || "").toLowerCase().includes("not accessible by integration");
}

/**
 * 書き込みを実行する。
 *
 * installation token は最大1時間キャッシュしているため、権限の承認直後は
 * 「権限は足りているのにトークンだけが古い」状態が起こり得る。
 * その1回だけを救うため、403 のときはトークンを捨てて取り直し、一度だけやり直す。
 * （403 は実行されなかったことを意味するので、やり直しても二重マージにはならない）
 */
async function runWithFreshToken<T>(
  installationId: string,
  state: { refreshed: boolean },
  run: (token: string) => Promise<T>,
): Promise<T> {
  try {
    return await run(await installationToken(installationId));
  } catch (e) {
    if (state.refreshed || !isForbiddenByIntegration(e)) throw e;
    state.refreshed = true;
    tokenCache.delete(installationId);
    return await run(await installationToken(installationId));
  }
}

/**
 * 実行してから 403 になったときの説明。
 * 事前判定を通っているのに弾かれた＝判定が古い可能性があるので、権限を取り直して見る。
 */
async function explainForbidden(installationId: string, operation: OperationKey, e: unknown) {
  if (!isForbiddenByIntegration(e)) return null;
  const block = await permissionBlock(installationId, operation, true);
  if (block) return block;
  // 権限は足りている。ブランチ保護やリポジトリの制限など、権限以外の理由。
  // ここで「承認してください」と言うと、直しようのない案内で時間を使わせてしまう
  return {
    scope: "repo" as const,
    operation,
    missing: [] as MissingPermission[],
    fixUrl: null,
    message: `GitHub 側で${OPERATION_LABELS[operation]}が拒否されました。`
      + "App の権限は足りているため、リポジトリのブランチ保護やルールセットの設定をご確認ください。",
  };
}

// ── 呼び出し元の特定 ─────────────────────────────────────────
interface Caller {
  id: string;
  name: string;
  role: string;
  organizationId: string | null;
  /** APIキー経由の呼び出し（BRU21-001）。ログ・PRの本文・マージコミットに「APIキー経由」と残す */
  viaApiKey?: boolean;
}

/** 実行者の後ろに付ける印。GitHub上は bot 名義になるので、誰がどの経路で動かしたかを残す */
const viaLabel = (caller: Caller) => (caller.viaApiKey ? "（APIキー経由）" : "");

async function getCaller(sb: SupabaseClient, req: any): Promise<Caller | null> {
  const header: string = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;

  const { data, error } = await (sb.auth as unknown as AuthLike).getUser(token);
  if (error || !data?.user) return null;

  const { data: profile } = await sb
    .from("profiles").select("name, role, organization_id").eq("id", data.user.id).maybeSingle();
  if (!profile) return null;

  return {
    id: data.user.id,
    name: (profile.name as string) ?? "",
    role: (profile.role as string) ?? "",
    organizationId: (profile.organization_id as string | null) ?? null,
  };
}

/**
 * APIキーから呼び出し元を組み立てる（BRU21-001）。
 *
 * 権限の判定は、キーを発行した人の GitHub 権限で行う（projectContext にそのまま渡す）。
 * api_keys.created_by は profiles.name（supabase/add_api_keys.sql）なので、
 * キーの組織のメンバーから名前で引く。owner は組織をまたいで発行できるので候補に含める。
 * 1人に決まらないときは、誰の権限で動かすのか分からないので通さない。
 */
async function callerFromApiKey(sb: SupabaseClient, key: ApiKeyRow): Promise<Caller> {
  const name = String(key.created_by ?? "").trim();
  if (!name) {
    throw new HttpError(403, "このAPIキーには発行した人の記録が無いため、PRの作成・マージには使えません。APIキーを発行し直してください。");
  }
  const { data } = await sb
    .from("profiles").select("id, name, role, organization_id").eq("name", name)
    .order("id", { ascending: true });
  const rows = (data ?? []) as any[];
  const inOrg = rows.filter(p => String(p.organization_id ?? "") === String(key.organization_id ?? ""));
  const candidates = inOrg.length ? inOrg : rows.filter(p => p.role === "owner");
  if (candidates.length !== 1) {
    throw new HttpError(403, candidates.length
      ? `APIキーを発行した「${name}」と同じ名前のメンバーが複数いるため、GitHubの権限を判定できません。`
      : `APIキーを発行した「${name}」がメンバーに見つかりません。APIキーを発行し直してください。`);
  }
  const p = candidates[0];
  return {
    id: String(p.id),
    name: (p.name as string) ?? name,
    role: (p.role as string) ?? "",
    organizationId: (p.organization_id as string | null) ?? null,
    viaApiKey: true,
  };
}

const NO_PERMS: GithubPerms = { pull: "none", merge: "none", branch: "none" };
const FULL_PERMS: GithubPerms = { pull: "write", merge: "write", branch: "write" };
const PERM_RANK: Record<GithubActionLevel, number> = { none: 0, view: 1, write: 2 };

function actionLevel(v: unknown): GithubActionLevel | undefined {
  return v === "none" || v === "view" || v === "write" ? v : undefined;
}

/** 旧 githubPermission (none/view/merge) を3軸へ展開する。移行SQLと同じ対応表 */
function fromLegacyLevel(v: unknown): GithubPerms | null {
  if (v === "merge") return { ...FULL_PERMS };
  if (v === "view") return { pull: "view", merge: "view", branch: "view" };
  if (v === "none") return { ...NO_PERMS };
  return null;
}

/**
 * 権限が入った jsonb 1件から3軸を取り出す。この階層に何も書かれていなければ null。
 * 新キーが1つでもあれば新形式とみなし、欠けた軸だけを旧キーで埋める
 * （移行SQLの適用前後で結論が変わらないようにするため）。
 */
function permsFrom(raw: unknown): GithubPerms | null {
  const o = (raw ?? {}) as Record<string, unknown>;
  const pull = actionLevel(o.githubPullPermission);
  const merge = actionLevel(o.githubMergePermission);
  const branch = actionLevel(o.githubBranchPermission);
  const legacy = fromLegacyLevel(o.githubPermission);
  if (pull === undefined && merge === undefined && branch === undefined) return legacy;
  // 3軸とも none なのに旧キーが none でない行は、正規の書き込み経路では作れない食い違い。
  // 旧キーのほうを正として読む（src/app/lib/githubPerms.ts と同じ扱い）
  if (pull === "none" && merge === "none" && branch === "none" && legacy && canView(legacy)) {
    return legacy;
  }
  return {
    pull: pull ?? legacy?.pull ?? "none",
    merge: merge ?? legacy?.merge ?? "none",
    branch: branch ?? legacy?.branch ?? "none",
  };
}

function strongerPerms(a: GithubPerms, b: GithubPerms): GithubPerms {
  const pick = (x: GithubActionLevel, y: GithubActionLevel) => (PERM_RANK[x] >= PERM_RANK[y] ? x : y);
  return { pull: pick(a.pull, b.pull), merge: pick(a.merge, b.merge), branch: pick(a.branch, b.branch) };
}

/**
 * GitHubタブ（＝参照系API）を使えるか。
 * 軸ごとに閲覧ゲートを持たせると「PRは見えるがマージ状況は見えない」という
 * 破綻した組み合わせが設定できてしまうので、閲覧だけは3軸の論理和で判定する。
 */
function canView(p: GithubPerms): boolean {
  return p.pull !== "none" || p.merge !== "none" || p.branch !== "none";
}

/** 3軸を旧形式の1段階へ畳む。応答の level は互換のためこの値を返し続ける */
function toLegacyLevel(p: GithubPerms): GithubLevel {
  if (p.merge === "write") return "merge";
  return canView(p) ? "view" : "none";
}

/**
 * GitHub権限の解決。
 *   ① project_member_permissions（個別）
 *   ② 所属している permission_groups
 *   ③ roles.base_permissions
 *   ④ owner は常に全部 write
 * PermissionsPage / AuthContext / useGithubAccess と同じ優先順位にしてある。
 *
 * どこにも書かれていなければ全部 "none"。role が admin / project-manager でも
 * 例外にしない（BRU13-034）。GitHub権限の付与はアサイン計画の画面だけで行う決まりなので、
 * ロールを根拠に暗黙で配ると、その画面の表示（＝未設定なら「権限なし」）と実際の挙動がずれる。
 * owner だけは自分で自分を締め出せると詰むため常に全権。
 *
 * BRU13-054 で1段階から3軸に分けた。ある階層に「GitHub権限が書かれていた」なら
 * その階層で確定させる（＝下位へ降りない）のは従来と同じ。軸ごとに別々の階層から
 * 拾うと、個別で明示的に外した権限がグループ経由で復活してしまう。
 */
async function resolveGithubPerms(sb: SupabaseClient, caller: Caller, projectId: string): Promise<GithubPerms> {
  if (caller.role === "owner") return { ...FULL_PERMS };

  const { data: individual } = await sb
    .from("project_member_permissions")
    .select("permissions")
    .eq("project_id", projectId)
    .eq("member_id", caller.id)
    .maybeSingle();
  const fromIndividual = permsFrom(individual?.permissions);
  if (fromIndividual) return fromIndividual;

  const { data: memberships } = await sb
    .from("group_members").select("group_id").eq("member_id", caller.id);
  const groupIds = (memberships ?? []).map(m => (m as any).group_id);
  if (groupIds.length) {
    const { data: groups } = await sb
      .from("permission_groups").select("permissions").in("id", groupIds);
    // 複数グループに属している場合は軸ごとに強いほうを採用する（既存の権限も同じ考え方）
    let best: GithubPerms | null = null;
    for (const g of groups ?? []) {
      const p = permsFrom((g as any).permissions);
      if (p) best = best ? strongerPerms(best, p) : p;
    }
    if (best && canView(best)) return best;
  }

  const { data: role } = await sb
    .from("roles").select("base_permissions").eq("name", caller.role).maybeSingle();
  return permsFrom(role?.base_permissions) ?? { ...NO_PERMS };
}

// ── プロジェクトのリポジトリ（KAIZEN202612-013）──────────────────
//
// 1つのプロジェクトに複数のリポジトリを登録できる（表は project_github_repos）。
// projects.github_repo_full_name などの今の列は、メインのリポジトリの写し。
// 表が無い環境（add_project_github_repos.sql 未適用）・行が無いプロジェクトでは、
// projects の列からメインの1本だけを組み立てて、今までと同じに動かす。

interface RepoEntry {
  /** "owner/name" */
  repo: string;
  defaultBranch: string;
  displayName: string | null;
  isMain: boolean;
  /** project_github_repos の行から読んだか（false なら projects の列から作ったもの） */
  fromTable: boolean;
  deployCheckUrl: string | null;
  deployCheckKey: string | null;
  deployCheckMode: DeployCheckMode;
  linksBackfilledAt: string | null;
}

const REPO_COLUMNS =
  "project_id, repo_full_name, default_branch, display_name, sort_order, is_main, "
  + "deploy_check_url, deploy_check_key, deploy_check_mode, links_backfilled_at";

/** projects の行（github_repo_full_name など）から、メインの1本を作る */
function fallbackRepoEntries(project: any): RepoEntry[] {
  const repo = String(project?.github_repo_full_name ?? "");
  if (!repo) return [];
  return [{
    repo,
    defaultBranch: String(project?.github_default_branch ?? ""),
    displayName: null,
    isMain: true,
    fromTable: false,
    deployCheckUrl: project?.deploy_check_url ?? null,
    deployCheckKey: project?.deploy_check_key ?? null,
    deployCheckMode: deployMode(project?.deploy_check_mode),
    linksBackfilledAt: String(project?.github_links_backfilled_repo ?? "") === repo
      ? (project?.github_links_backfilled_at ?? null) : null,
  }];
}

function repoEntryFromRow(r: any): RepoEntry {
  return {
    repo: String(r.repo_full_name),
    defaultBranch: String(r.default_branch ?? ""),
    displayName: r.display_name ?? null,
    isMain: !!r.is_main,
    fromTable: true,
    deployCheckUrl: r.deploy_check_url ?? null,
    deployCheckKey: r.deploy_check_key ?? null,
    deployCheckMode: deployMode(r.deploy_check_mode),
    linksBackfilledAt: r.links_backfilled_at ?? null,
  };
}

/**
 * 複数のプロジェクトの project_github_repos の行。
 * 表が無い・読めなかったときは null（呼び出し側は projects の列に戻る）
 */
async function fetchRepoRows(sb: SupabaseClient, projectIds: string[]): Promise<any[] | null> {
  if (!projectIds.length) return [];
  const { data, error } = await sb.from("project_github_repos").select(REPO_COLUMNS)
    .in("project_id", projectIds)
    // 並びが毎回変わらないよう2つ重ねる（BUG-01）
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) return null;
  return (data ?? []) as any[];
}

/** 行（無ければ projects の列）から、プロジェクトのリポジトリの一覧を作る。メインが先頭とは限らない */
function repoEntriesFor(project: any, rows: any[] | null): RepoEntry[] {
  const mine = (rows ?? []).filter(r => String(r.project_id) === String(project?.id));
  if (!mine.length) return fallbackRepoEntries(project);
  const list = mine.map(repoEntryFromRow);
  // メインの印が無い（ありえないが念のため）ときは先頭をメインとして扱う
  if (!list.some(r => r.isMain)) list[0] = { ...list[0], isMain: true };
  return list;
}

/** 1つのプロジェクトのリポジトリの一覧（project は projects の行。fallback に使う列を含めること） */
async function loadProjectRepos(sb: SupabaseClient, project: any): Promise<RepoEntry[]> {
  return repoEntriesFor(project, await fetchRepoRows(sb, [String(project?.id ?? "")]));
}

function mainRepoEntry(repos: RepoEntry[]): RepoEntry | null {
  return repos.find(r => r.isMain) ?? repos[0] ?? null;
}

/**
 * 指定されたリポジトリ（無ければメイン）を選ぶ。
 * 登録されていないリポジトリは 400 で理由を返す（KAIZEN202612-013-3）。
 * 大文字小文字の違いは同じリポジトリとみなす（GitHub と同じ扱い）
 */
function pickRepoEntry(repos: RepoEntry[], requested: unknown): RepoEntry | null {
  const want = String(requested ?? "").trim();
  if (!want) return mainRepoEntry(repos);
  const hit = repos.find(r => r.repo.toLowerCase() === want.toLowerCase());
  if (!hit) {
    const names = repos.map(r => r.repo).join(", ");
    throw new HttpError(400, `リポジトリ「${want}」はこのプロジェクトに登録されていません。${names ? `登録されているリポジトリ: ${names}` : ""}`);
  }
  return hit;
}

// ── PRの紐付けの repo 列（KAIZEN202612-013）────────────────────
//
// ticket_github_links・ticket_github_link_candidates に repo 列を足し、一意の条件を
// 「プロジェクト・チケット・種類・repo・番号」に張り替えた（add_project_github_repos.sql）。
// SQL を当てる前と後で、書き込むときの onConflict が違う。
// 当てる前のDBに repo を書くと insert ごと失敗し、当てたあとに古い onConflict を使うと
// 「一致する一意の条件が無い」で失敗するため、列があるかを確かめてから書き分ける。

const LINK_CONFLICT_LEGACY = "project_id,ticket_id,kind,number";
const LINK_CONFLICT_REPO = "project_id,ticket_id,kind,repo,number";
/** 列の有無の確認を覚えておく時間。SQL を当てたあと、この時間のうちに切り替わる */
const LINK_REPO_COLUMN_TTL_MS = 60_000;
let linkRepoColumnCache: { at: number; ok: boolean } | null = null;

async function hasLinkRepoColumn(sb: SupabaseClient): Promise<boolean> {
  const now = Date.now();
  if (linkRepoColumnCache && now - linkRepoColumnCache.at < LINK_REPO_COLUMN_TTL_MS) return linkRepoColumnCache.ok;
  const { error } = await sb.from("ticket_github_links").select("repo").limit(1);
  if (!error) {
    linkRepoColumnCache = { at: now, ok: true };
    return true;
  }
  // 列が無いと分かったときだけ覚える。一時的な失敗は覚えず、前回の結果（無ければ「無い」）を使う
  const msg = String(error.message ?? "");
  if (error.code === "42703" || error.code === "PGRST204" || msg.includes("repo")) {
    linkRepoColumnCache = { at: now, ok: false };
    return false;
  }
  return linkRepoColumnCache?.ok ?? false;
}

function linkConflict(hasRepo: boolean): string {
  return hasRepo ? LINK_CONFLICT_REPO : LINK_CONFLICT_LEGACY;
}

/** 紐付けの行を突き合わせるキー。repo 列が無いDBでは repo を見ない */
function linkKey(hasRepo: boolean, ticketId: unknown, repo: unknown, number: unknown): string {
  return `${ticketId}#${hasRepo ? String(repo ?? "").toLowerCase() : ""}#${number}`;
}

/** 書き込む行に repo を足す（列が無いDBでは足さない） */
function withLinkRepo<T extends Record<string, unknown>>(hasRepo: boolean, row: T, repo: string): T {
  return hasRepo ? { ...row, repo } : row;
}

interface ProjectCtx {
  id: string;
  organizationId: string | null;
  /** 今回の操作の対象のリポジトリ（指定が無ければメイン） */
  repo: string;
  defaultBranch: string;
  /** 今回の操作の対象のリポジトリの設定 */
  repoEntry: RepoEntry;
  /** プロジェクトに登録したすべてのリポジトリ */
  repos: RepoEntry[];
  installationId: string;
  /** 表示用の1段階。3軸を畳んだもの（応答の level はこれ） */
  level: GithubLevel;
  /** 操作ごとの権限（BRU13-054） */
  perms: GithubPerms;
  /** 本番反映の確認をどこまで効かせるか（docs/deploy-verification-design.md） */
  deployCheckMode: DeployCheckMode;
  /** マージ前に失敗チェックをどう扱うか（層A） */
  requireChecksMode: RequireChecksMode;
}

/**
 * projectContext が要求する権限。
 *   view        … GitHubタブを開ける（3軸のどれかが none 以外）。参照系すべて
 *   create-pull … PRの作成
 *   merge       … マージ・レビュー承認・コメント投稿・紐付けの手動編集
 *   branch      … ブランチの作成
 */
type GithubNeed = "view" | "create-pull" | "merge" | "branch";

const NEED_MESSAGE: Record<Exclude<GithubNeed, "view">, string> = {
  "create-pull": "GitHubのプルリクエスト作成権限がありません。管理者にご相談ください。",
  merge: "GitHubのマージ権限がありません。管理者にご相談ください。",
  branch: "GitHubのブランチ作成権限がありません。管理者にご相談ください。",
};

const NEED_AXIS: Record<Exclude<GithubNeed, "view">, keyof GithubPerms> = {
  "create-pull": "pull",
  merge: "merge",
  branch: "branch",
};

/**
 * プロジェクト配下のAPIで毎回行う一式:
 *   プロジェクトの実在 → 同一組織か → メンバーか → GitHub権限 → installation。
 * 足りなければ Error を投げ、呼び出し側が 4xx にして返す。
 */
/**
 * opts.installation … GitHub API を叩かない handler（links など）は false を渡す。
 * インストールIDの取得はSupabaseへの往復が1回増えるだけで、使わないなら丸ごと無駄になる。
 * チケット詳細を開くたびに走る handleLinks では、この1往復が体感に効く（BRU13-023）
 */
async function projectContext(
  sb: SupabaseClient, caller: Caller, projectId: string, need: GithubNeed,
  /** repo … 操作するリポジトリ（"owner/name"）。省略したらメイン（KAIZEN202612-013） */
  opts?: { installation?: boolean; repo?: unknown },
): Promise<ProjectCtx> {
  // 権限の解決はプロジェクト行を必要としないので、待たずに並行して走らせる。
  // 直列にすると、チケットを開くたびにSupabaseへの往復がそのぶん積み上がる（BRU13-023）。
  // アクセス不可で弾く場合に権限クエリが1回無駄になるが、判定順は下で従来どおり保つ。
  // 登録したリポジトリの一覧も同じく並行して読む
  const [{ data: project }, perms, repoRows] = await Promise.all([
    sb.from("projects")
      .select("id, organization_id, members, github_repo_full_name, github_default_branch, github_enabled, deploy_check_url, deploy_check_key, deploy_check_mode, require_checks_mode")
      .eq("id", projectId)
      .maybeSingle(),
    resolveGithubPerms(sb, caller, projectId),
    fetchRepoRows(sb, [projectId]),
  ]);
  if (!project) throw new HttpError(404, "プロジェクトが見つかりません。");

  const orgId = (project.organization_id as string | null) ?? null;
  if (caller.role !== "owner" && String(orgId) !== String(caller.organizationId)) {
    throw new HttpError(404, "プロジェクトが見つかりません。");
  }

  // projects.members は「メンバー名(profiles.name)の配列」。can_access_project() と同じ判定。
  const members = (project.members as string[] | null) ?? [];
  const isManager = caller.role === "owner" || caller.role === "admin" || caller.role === "project-manager";
  if (!isManager && !members.includes(caller.name)) {
    throw new HttpError(403, "このプロジェクトにアクセスできません。");
  }

  if (!canView(perms)) {
    throw new HttpError(403, "GitHubの閲覧権限が付与されていません。管理者にご相談ください。");
  }
  if (need !== "view" && perms[NEED_AXIS[need]] !== "write") {
    throw new HttpError(403, NEED_MESSAGE[need]);
  }

  const repos = repoEntriesFor(project, repoRows);
  if (!repos.length || project.github_enabled !== true) {
    throw new HttpError(409, "このプロジェクトにはGitHubリポジトリが紐付いていません。");
  }
  const entry = pickRepoEntry(repos, opts?.repo)!;
  const repo = entry.repo;

  // 紐付いたリポジトリの owner で、どのGitHubアカウントの接続を使うかが決まる
  const installationId = opts?.installation === false ? "" : await getInstallationId(sb, orgId, repo);
  return {
    id: projectId,
    organizationId: orgId,
    repo,
    defaultBranch: entry.defaultBranch,
    repoEntry: entry,
    repos,
    installationId,
    level: toLegacyLevel(perms),
    perms,
    // 本番反映の確認はリポジトリごと。メインは projects の列、2本目以降は登録した行の値（KAIZEN202612-013-4）
    deployCheckMode: entry.isMain ? deployMode((project as any).deploy_check_mode) : entry.deployCheckMode,
    requireChecksMode: requireChecksMode((project as any).require_checks_mode),
  };
}

class HttpError extends Error {
  status: number;
  /** error 以外に画面へ渡したいもの（権限不足の内訳と直し先URLなど） */
  payload?: Record<string, unknown>;
  constructor(status: number, message: string, payload?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.payload = payload;
  }
}

/** github_installations の1行（1組織 × 1 GitHubアカウント） */
interface InstallationRow {
  installation_id: string;
  account_login: string | null;
  account_type: string | null;
  repo_selection: string | null;
  connected_by: string | null;
  connected_at: string | null;
  revoked_at: string | null;
}

/**
 * 組織に接続されている GitHub アカウントの一覧（BRU14-014）。
 *
 * 1組織に複数のアカウント（個人・Organization）を接続できる。
 * 並び順が変わると「既定として使う接続」が入れ替わってしまうので、
 * 必ず2つ重ねた安定ソートで引く（BUG-01）。
 */
async function listInstallations(sb: SupabaseClient, orgId: string | null): Promise<InstallationRow[]> {
  const { data } = await sb
    .from("github_installations")
    .select("installation_id, account_login, account_type, repo_selection, connected_by, connected_at, revoked_at")
    .eq("organization_id", String(orgId ?? ""))
    .order("connected_at", { ascending: true })
    .order("installation_id", { ascending: true });
  return ((data ?? []) as any[]).map(r => ({ ...r, installation_id: String(r.installation_id) }));
}

/** "owner/name" の owner。突き合わせは大文字小文字を無視する */
function repoOwner(repo: string | null | undefined): string {
  return String(repo ?? "").split("/")[0].trim().toLowerCase();
}

/**
 * revoked_at が入った接続を、GitHub に確かめ直す（KAIZEN202612-057）。
 *
 * 一時的な失敗で revoked_at が書かれると、実際はつながっていても全操作が止まっていた。
 * トークンが取れれば revoked_at を消して null（使える）を返し、取れなければ失敗の種類を返す。
 * 同じ接続の確かめ直しは短い間まとめ、失敗を繰り返して GitHub へ何度も送らない。
 */
const RECHECK_TTL_MS = 60_000;
const recheckMemo = new Map<string, { at: number; result: Promise<InstallFailure | null> }>();

async function recheckInstallation(sb: SupabaseClient, orgId: string | null, row: InstallationRow): Promise<InstallFailure | null> {
  const key = `${orgId ?? ""}|${row.installation_id}`;
  const hit = recheckMemo.get(key);
  if (hit && Date.now() - hit.at < RECHECK_TTL_MS) return hit.result;
  const result = (async (): Promise<InstallFailure | null> => {
    try {
      await installationToken(row.installation_id);
    } catch (e) {
      return installFailureReason(e);
    }
    await sb.from("github_installations").update({ revoked_at: null })
      .eq("organization_id", String(orgId ?? "")).eq("installation_id", row.installation_id);
    row.revoked_at = null;
    return null;
  })();
  recheckMemo.set(key, { at: Date.now(), result });
  return result;
}

/** 確かめ直しに失敗したときのエラー。外れている・止められているときだけ再接続を案内する */
function installFailureError(reason: InstallFailure): HttpError {
  return new HttpError(reason === "gone" || reason === "suspended" ? 409 : 502, installFailureMessage(reason));
}

/**
 * 組織の接続のうち、使えるもの（BRU14-014・KAIZEN202612-057）。
 * revoked_at が入った接続は GitHub に確かめ直し、つながっていれば使える側に戻す。
 * 1つも使えないときは、失敗の種類に合ったエラーを投げる。
 */
async function usableInstallations(sb: SupabaseClient, orgId: string | null): Promise<InstallationRow[]> {
  const rows = await listInstallations(sb, orgId);
  if (!rows.length) throw new HttpError(409, NOT_CONNECTED);
  const failures: InstallFailure[] = [];
  const checked = await Promise.all(rows.map(async r => {
    if (!r.revoked_at) return true;
    const failure = await recheckInstallation(sb, orgId, r);
    if (failure) failures.push(failure);
    return !failure;
  }));
  const usable = rows.filter((_, i) => checked[i]);
  if (!usable.length) {
    // 一時的な失敗・App の認証エラーが混ざっていれば、そちらを出す（再接続では直らないため）
    throw installFailureError(failures.find(f => f === "transient") ?? failures.find(f => f === "auth") ?? failures[0] ?? "gone");
  }
  return usable;
}

/**
 * そのリポジトリを扱えるインストールを選ぶ。
 *
 * GitHub App のインストールはアカウント単位で、アクセスできるのは
 * そのアカウントが所有するリポジトリだけ。したがって owner 名で一意に決まる。
 * repo を渡さない呼び出し（組織全体に対する処理）は最初に接続したものを使う。
 *
 * 選んだ接続に revoked_at が入っていれば、その接続だけを GitHub に確かめ直す（KAIZEN202612-057）。
 * 接続が正常なとき（revoked_at が空）は、GitHub へは問い合わせない。
 */
async function getInstallationId(sb: SupabaseClient, orgId: string | null, repo?: string | null): Promise<string> {
  const rows = await listInstallations(sb, orgId);
  const live = rows.filter(r => !r.revoked_at);
  const owner = repoOwner(repo);

  let pick: InstallationRow | undefined;
  if (!owner) {
    pick = live[0] ?? rows[0];
  } else {
    pick = rows.find(r => String(r.account_login ?? "").toLowerCase() === owner);
    // GitHub 側でアカウント名が変わった直後などは owner が一致しない。
    // 接続が1つしか無ければ選びようがないので、従来どおりそれを使う。
    if (!pick && live.length === 1) pick = live[0];
    if (!pick && !live.length && rows.length === 1) pick = rows[0];
  }
  if (!pick) {
    if (!live.length) throw new HttpError(409, NOT_CONNECTED);
    throw new HttpError(409, `${repo} を扱えるGitHubアカウント（${owner}）が接続されていません。プロジェクトの「設定」の「GitHub」から ${owner} を追加してください。`);
  }
  if (!pick.revoked_at) return pick.installation_id;

  const failure = await recheckInstallation(sb, orgId, pick);
  if (failure) throw installFailureError(failure);
  return pick.installation_id;
}

/** 1つのリポジトリに向けた GitHub の呼び出し（api/_lib/githubFlow.ts に渡す形） */
function repoGh(token: string, repo: string): FlowGh {
  return (path, init) => gh(token, `/repos/${repo}${path}`, init);
}

// ── 変換 ─────────────────────────────────────────────────────
// WBS番号の接頭辞はプロジェクトが決めるもので、小文字（demo-071）のこともある。
// 突き合わせは大文字に正規化して行うが、大文字小文字の食い違いを見つけるために
// 原文の綴りも保持する。
const WBS_RE = /[A-Za-z][A-Za-z0-9]*-\d+/g;

interface WbsHit {
  /** 大文字に正規化したWBS番号 */
  list: string[];
  /** 正規化したWBS番号 → ブランチ名／タイトルに実際に書かれていた綴り */
  spellings: Record<string, string>;
  /** 自動検出の根拠。誤検出を人が判断できるようにする */
  reason: string | null;
}

/** ブランチ名とタイトルからWBS番号を拾う */
function detectWbs(head: string, title: string): WbsHit {
  const fromHead = head.match(WBS_RE) ?? [];
  const fromTitle = title.match(WBS_RE) ?? [];
  const spellings: Record<string, string> = {};
  // ブランチ名を先に見る。同じ番号ならブランチ名の綴りを正とする
  for (const w of [...fromHead, ...fromTitle]) {
    const key = w.toUpperCase();
    if (!spellings[key]) spellings[key] = w;
  }
  const list = Object.keys(spellings);
  if (!list.length) return { list, spellings, reason: null };
  const reason = fromHead.length ? `ブランチ名 ${fromHead[0]}` : `タイトル ${fromTitle[0]}`;
  return { list, spellings, reason };
}

function mapUser(u: any) {
  return { login: u?.login ?? "", avatarUrl: u?.avatar_url ?? "" };
}

/** マージ可否の再取得までの待ち時間。GitHub 側の計算が終わるのを少しだけ待つ */
const MERGEABLE_RETRY_MS = 1200;

/**
 * マージ実行の手前で「判定中」を待つときの間隔。
 *
 * 一覧・詳細は1回だけ引き直せば十分だが（待たせるより「判定中」と出した方がよい）、
 * マージの可否判定を諦めると、本当はマージできるものを失敗として記録してしまう。
 * 実行経路だけは決まるまで少しずつ長く待つ（BRU13-042）。
 */
const MERGEABLE_POLL_MS = [700, 1000, 1500, 2200];

const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));

/**
 * マージ可否が「判定中」かどうか。
 * オープンかつ Draft でないのに mergeable が決まっていないものだけを対象にする
 * （Draft や既にマージ済みは計算されないので、待っても変わらない）
 */
function needsMergeableRetry(detail: any): boolean {
  if (!detail) return false;
  if (detail.draft || detail.merged_at || detail.state !== "open") return false;
  return detail.mergeable === null || detail.mergeable === undefined || detail.mergeable_state === "unknown";
}

function mapPull(p: any) {
  const head = p.head?.ref ?? "";
  const det = detectWbs(head, p.title ?? "");
  return {
    number: p.number,
    title: p.title ?? "",
    url: p.html_url ?? "",
    state: p.state,
    draft: !!p.draft,
    merged: !!p.merged_at,
    user: mapUser(p.user),
    base: p.base?.ref ?? "",
    head,
    // check-runs はブランチ名でも引けるが、fork からのPRだと base 側に同名ブランチが
    // 無く 404 になる。SHA なら常に引けるのでこちらを使う。
    headSha: p.head?.sha ?? "",
    createdAt: p.created_at,
    updatedAt: p.updated_at,
    mergeable: p.mergeable ?? null,
    mergeableState: p.mergeable_state ?? null,
    checkState: "none" as const,
    checkSummary: "",
    reviewState: "pending" as const,
    reviewSummary: "",
    detectedWbs: det.list,
    detectedSpellings: det.spellings,
    autoReason: det.reason,
  };
}

function summarizeReviews(reviews: any[]): { state: "approved" | "changes_requested" | "pending"; summary: string } {
  // 同じ人が複数回レビューしている場合は最後のものだけを見る
  const latest = new Map<string, string>();
  for (const r of reviews) {
    if (r.state === "COMMENTED") continue;
    latest.set(r.user?.login ?? "", r.state);
  }
  const states = Array.from(latest.values());
  const changes = states.filter(s => s === "CHANGES_REQUESTED").length;
  const approved = states.filter(s => s === "APPROVED").length;
  if (changes) return { state: "changes_requested", summary: `変更依頼 ${changes}件` };
  if (approved) return { state: "approved", summary: `${approved}件承認` };
  return { state: "pending", summary: "未承認" };
}

// ============================================================
// 本番反映の確認（docs/deploy-verification-design.md）
//
// これまでは「PRが本番のブランチへマージされた＝リリース済み」としていた。
// マージは成功しているのにデプロイが止まっている（Vercel の blocked 等）と、
// 本番に何も届いていないのに Dev Ticket 上は全件「リリース済み」になり、
// 気づく手立てが無くなる。実際に11コミットが滞留した事故が起きている。
//
// 対策は3つ。
//   層A … マージの入口で「失敗しているチェック」を見て止める（checkGateOf）
//   層B … 本番に反映されたことを確認してから「リリース済み」にする（deploy_check_mode=gate）
//   層C … 反映の遅れを定期的に観測して知らせる（runDeployCheck → Slack）
//
// 判定の中心は「本番が公開しているバージョン情報」と「本番のブランチの先頭」の
// 突き合わせにしている。デプロイ先（Vercel / Netlify / 自前）に依存せず、
// ブロックでもビルド失敗でもキャッシュでも、原因を問わず「届いていない」事実を掴めるため。
// ============================================================

type DeployCheckMode = "off" | "warn" | "gate";
type RequireChecksMode = "off" | "warn" | "reason" | "block";

function deployMode(v: unknown): DeployCheckMode {
  return v === "warn" || v === "gate" ? v : "off";
}

/** 本番反映の確認が有効なプロジェクトか。URLが入っていても off なら確認しない */
function deployActive(project: any): boolean {
  return deployMode(project?.deploy_check_mode) !== "off"
    && !!String(project?.deploy_check_url ?? "").trim();
}
function requireChecksMode(v: unknown): RequireChecksMode {
  return v === "off" || v === "reason" || v === "block" ? v : "warn";
}

// ── リポジトリごとの本番反映の確認（KAIZEN202612-013-4）──────────────
//
// 確認先URL・キー・モードは、メインのリポジトリは projects の列（プロジェクト設定が書く所）、
// 2本目以降は project_github_repos の行に持つ。マージ前の確認（require_checks_mode）はプロジェクトで1つのまま。
//
// evaluateDeploy・deployGateFor・mapDeployRow・Slack の文面は projects の行の形を受け取るので、
// リポジトリごとにその形（view）を作って渡す。メインの view は projects の行そのもの（今までと同じ動き）。
//
// 観測結果は、メインは project_deploy_status（今までどおり）、2本目以降は project_repo_deploy_status に残す
// （add_project_repo_deploy_status.sql）。その表が無い環境では2本目以降の結果を残さず、Slack にも流さない
// （同じ状態で何度も流さないための記録を残せないため）。

const REPO_DEPLOY_STATUS_TABLE = "project_repo_deploy_status";

/** 表示名。空ならリポジトリ名（owner を除いた部分） */
function repoDisplayLabel(entry: Pick<RepoEntry, "repo" | "displayName">): string {
  const name = String(entry.displayName ?? "").trim();
  if (name) return name;
  const i = entry.repo.indexOf("/");
  return i >= 0 ? entry.repo.slice(i + 1) : entry.repo;
}

/** リポジトリごとの、本番反映の確認に使う projects の行の形 */
function deployViewFor(project: any, entry: RepoEntry, multi: boolean): any {
  const meta = { __repo: entry.repo, __isMain: entry.isMain, __label: repoDisplayLabel(entry), __multi: multi };
  if (entry.isMain) return { ...project, ...meta };
  return {
    ...project, ...meta,
    github_repo_full_name: entry.repo,
    github_default_branch: entry.defaultBranch || null,
    deploy_check_url: entry.deployCheckUrl,
    deploy_check_key: entry.deployCheckKey,
    deploy_check_mode: entry.deployCheckMode,
  };
}

/** メインのリポジトリの view か（deployViewFor を通していない projects の行もメインとみなす） */
function isMainDeployView(view: any): boolean {
  return view?.__isMain !== false;
}

/** 保存済みの観測結果。stored=false は2本目以降の表が無い（SQL 未適用） */
async function readDeployStatus(sb: SupabaseClient, view: any): Promise<{ row: any; stored: boolean }> {
  if (isMainDeployView(view)) {
    const { data } = await sb.from("project_deploy_status").select("*").eq("project_id", view.id).maybeSingle();
    return { row: data ?? null, stored: true };
  }
  const { data, error } = await sb.from(REPO_DEPLOY_STATUS_TABLE).select("*")
    .eq("project_id", view.id).eq("repo", view.__repo).maybeSingle();
  if (error) return { row: null, stored: false };
  return { row: data ?? null, stored: true };
}

async function writeDeployStatus(sb: SupabaseClient, view: any, row: Record<string, unknown>): Promise<void> {
  const { error } = isMainDeployView(view)
    ? await sb.from("project_deploy_status").upsert(row, { onConflict: "project_id" })
    : await sb.from(REPO_DEPLOY_STATUS_TABLE).upsert({ ...row, repo: view.__repo }, { onConflict: "project_id,repo" });
  if (error) console.error("[github deploy-check] 保存に失敗:", view.__repo ?? view.id, error.message);
}

/** Slack に出すプロジェクトの名前。リポジトリが2本以上なら、どのリポジトリかを添える */
function deployViewName(view: any): string {
  return view?.__multi ? `${view.name}（${view.__label}）` : String(view?.name ?? "");
}

/** 本番への確認の待ち時間。長く待たせると画面が固まるので短くする */
const DEPLOY_PROBE_TIMEOUT_MS = 8000;
/** 応答が巨大でも読み切らない。バージョン情報は先頭にあれば足りる */
const DEPLOY_PROBE_MAX_CHARS = 200_000;

/**
 * 反映の遅れをどこから「異常」とみなすか（分）。
 * ビルドとデプロイには時間がかかるので、マージ直後を異常と呼ばない猶予を置く。
 */
const DEPLOY_GRACE_MIN = 30;
/** Slack に流す閾値 */
const DEPLOY_SLACK_MIN = 120;
/** 赤帯（重大）に切り替える閾値 */
const DEPLOY_CRITICAL_MIN = 1440;

/** deploy_check_key が未設定・的外れだったときに拾いにいくキー名の候補 */
const DEPLOY_REF_KEYS = [
  "buildId", "commit", "commitSha", "commit_sha", "gitCommitSha",
  "sha", "revision", "gitSha", "build", "version",
];

const SHA_RE = /^[0-9a-f]{7,40}$/i;

// ── 確認先URLの安全確認 ──────────────────────────────────────
//
// このURLは組織の管理者が入力し、サーバーが代わりに取りに行く。
// 社内アドレスやクラウドのメタデータ（169.254.169.254）を指されると、
// サーバーからしか見えないものを覗く踏み台になるため、名前解決の結果まで見て弾く。

function isPrivateIp(ip: string): boolean {
  if (ip.includes(":")) {
    const v = ip.toLowerCase();
    if (v === "::" || v === "::1") return true;
    if (v.startsWith("fe80") || v.startsWith("fc") || v.startsWith("fd")) return true;
    // ::ffff:10.0.0.1 のような IPv4 射影アドレス
    const m = v.match(/(\d+\.\d+\.\d+\.\d+)$/);
    return m ? isPrivateIp(m[1]) : false;
  }
  const p = ip.split(".").map(Number);
  // 判別できないものは通さない（安全側）
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;            // リンクローカル（メタデータ）
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;  // CGNAT
  if (a >= 224) return true;                          // マルチキャスト・予約
  return false;
}

async function assertPublicUrl(raw: string): Promise<URL> {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { throw new Error("確認先URLの形式が正しくありません。"); }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("確認先URLは http または https で指定してください。");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.+\.local|.+\.internal|.+\.localdomain)$/i.test(host)) {
    throw new Error("社内・ローカル向けのURLは確認先に指定できません。");
  }
  let addrs: { address: string }[];
  try {
    addrs = await dns.promises.lookup(host, { all: true });
  } catch {
    throw new Error("確認先URLのホスト名を解決できませんでした。");
  }
  if (!addrs.length || addrs.some(a => isPrivateIp(a.address))) {
    throw new Error("社内・ローカル向けのURLは確認先に指定できません。");
  }
  return url;
}

// ── 本番が今どのコミットで動いているか ───────────────────────
interface DeployProbe {
  /** 本番から取れた値そのもの（コミットSHAとは限らない） */
  ref: string | null;
  /** 実際に読めたキー名。設定値と違う場合は画面で直させる */
  usedKey: string | null;
  error: string | null;
}

/** "build.commit" のようなドット区切りにも対応する */
function pickPath(obj: any, path: string): unknown {
  return path.split(".").reduce<any>((o, k) => (o == null ? undefined : o[k]), obj);
}

async function probeDeployedRef(rawUrl: string, key: string): Promise<DeployProbe> {
  let url: URL;
  try {
    url = await assertPublicUrl(rawUrl);
  } catch (e) {
    return { ref: null, usedKey: null, error: (e as Error).message };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), DEPLOY_PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url.toString(), {
      signal: ac.signal,
      redirect: "follow",
      headers: {
        "User-Agent": UA,
        Accept: "application/json,text/plain;q=0.9,*/*;q=0.8",
        // CDN のキャッシュを掴むと「古いまま」に見えるので都度取り直す
        "Cache-Control": "no-cache",
      },
    });
    if (!res.ok) {
      return { ref: null, usedKey: null, error: `確認先URLが ${res.status} を返しました。` };
    }
    const text = (await res.text()).slice(0, DEPLOY_PROBE_MAX_CHARS);
    const parsed = (() => { try { return JSON.parse(text); } catch { return null; } })();

    if (parsed && typeof parsed === "object") {
      // 設定されたキーを最優先し、外れていたら定番のキー名も見る。
      // 「キー名だけ違って永久に未設定扱い」を避けるため
      const keys = Array.from(new Set([key.trim(), ...DEPLOY_REF_KEYS].filter(Boolean)));
      for (const k of keys) {
        const v = pickPath(parsed, k);
        if (typeof v === "string" && v.trim()) return { ref: v.trim(), usedKey: k, error: null };
        if (typeof v === "number" && Number.isFinite(v)) return { ref: String(v), usedKey: k, error: null };
      }
      return {
        ref: null, usedKey: null,
        error: `確認先の応答に「${key || DEPLOY_REF_KEYS[0]}」が見つかりませんでした。キー名をご確認ください。`,
      };
    }

    // JSON でない場合は、本文からコミットSHAらしき文字列を1つだけ拾う
    const m = text.match(/\b[0-9a-f]{7,40}\b/i);
    if (m) return { ref: m[0], usedKey: null, error: null };
    return { ref: null, usedKey: null, error: "確認先の応答からバージョンを読み取れませんでした。" };
  } catch (e) {
    const aborted = (e as Error)?.name === "AbortError";
    return {
      ref: null, usedKey: null,
      error: aborted ? "確認先URLへの接続がタイムアウトしました。" : "確認先URLへ接続できませんでした。",
    };
  } finally {
    clearTimeout(timer);
  }
}

// ── コミット1つ分のチェック状況（Checks / commit status / Deployments） ──
//
// check-runs だけを見ていると、Vercel の「Deployment was blocked」のように
// commit status 側に出るものを取りこぼし、失敗ですらなく「チェックなし」に見える。
// 3系統をまとめて見て、見られなかった系統は unavailable に残す
//（「問題なし」と「確認できていない」を混同しない）。

type ShaCheckState = "success" | "failure" | "pending" | "none";
type CheckSource = "check" | "status" | "deployment";

interface ShaCheck {
  name: string;
  state: ShaCheckState;
  source: CheckSource;
  description: string;
  url: string | null;
  /** GitHub が始めなかったチェック（無料の枠が尽きた・支払いの失敗。KAIZEN202612-104）。失敗に数えない */
  notStarted?: boolean;
}

interface ShaCheckSummary {
  state: ShaCheckState;
  summary: string;
  checks: ShaCheck[];
  /** 見られなかった情報源（権限不足など） */
  unavailable: string[];
  /** 「ビルドされる前に止められている」疑い（Vercel の blocked など） */
  blocked: boolean;
  /** GitHub が始めなかったチェックの件数（無料の枠が尽きた・支払い。画面の案内に使う。KAIZEN202612-106） */
  notStarted: number;
}

const EMPTY_CHECK_SUMMARY: ShaCheckSummary = {
  state: "none", summary: "チェックなし", checks: [], unavailable: [], blocked: false, notStarted: 0,
};

/** blocked / canceled のように「実行されていない」ことを示す言い回し */
const BLOCKED_RE = /(blocked|canceled|cancelled|paused|suspend|not\s*built|skipped due)/i;

function statusState(s: string): ShaCheckState {
  if (s === "success" || s === "neutral" || s === "skipped" || s === "active") return "success";
  if (s === "pending" || s === "queued" || s === "in_progress" || s === "expected" || s === "waiting") return "pending";
  if (s === "failure" || s === "error" || s === "cancelled" || s === "timed_out" || s === "action_required") return "failure";
  return "none";
}

// ── GitHub が始めなかったチェック（KAIZEN202612-104） ──
//
// 非公開のリポジトリで Actions の無料の枠が尽きる（支払いを登録していない）と、job は始まらずに
// conclusion=failure で終わり、annotation に「The job was not started because recent account payments
// have failed or your spending limit needs to be increased…」が入る（MY SHINE の run 52013106225）。
// 動いて落ちたのではないので失敗に数えず、マージ前の確認（層A）で止めない。
// 実際に動いて失敗したチェックの扱いは変えない。
const NOT_STARTED_RE = /^The job was not started because/;
const NOT_STARTED_LABEL = "CI が始まらなかった（GitHub の無料の枠・支払い）";
/** annotations を読む check run の数の上限（GitHub の API の呼び出しを増やしすぎない） */
const NOT_STARTED_PROBE_MAX = 10;

function rollUp(checks: ShaCheck[], unavailable: string[]): ShaCheckSummary {
  // 成功しているものは見ない。名前に "canceled" を含む正常なチェックを
  // 「止められている」と誤判定しないため
  const blocked = checks.some(c => c.state !== "success" && !c.notStarted && BLOCKED_RE.test(`${c.name} ${c.description}`));
  const notStarted = checks.filter(c => c.notStarted).length;
  if (!checks.length) {
    return {
      state: "none",
      summary: unavailable.length ? "チェックを確認できませんでした" : "チェックなし",
      checks, unavailable, blocked: false, notStarted,
    };
  }
  const failure = checks.filter(c => c.state === "failure").length;
  const pending = checks.filter(c => c.state === "pending").length;
  if (failure) {
    // 「blocked」は落ちたのではなく止められている。人がやることが違うので言い分ける
    const label = blocked ? `デプロイが止められています（${failure}件）` : `CI ${failure}件失敗`;
    return { state: "failure", summary: label, checks, unavailable, blocked, notStarted };
  }
  if (pending) return { state: "pending", summary: `CI 実行中(${checks.length - pending}/${checks.length})`, checks, unavailable, blocked, notStarted };
  // 始まらなかったものだけのときは、成功でも失敗でもない（none）。画面で理由が分かる文言にする
  if (notStarted && notStarted === checks.length) {
    return { state: "none", summary: `${NOT_STARTED_LABEL}${notStarted}件`, checks, unavailable, blocked, notStarted };
  }
  if (notStarted) {
    return { state: "success", summary: `CI ${checks.length - notStarted}件成功・${NOT_STARTED_LABEL}${notStarted}件`, checks, unavailable, blocked, notStarted };
  }
  return { state: "success", summary: `CI ${checks.length}件成功`, checks, unavailable, blocked, notStarted };
}

async function summarizeSha(
  token: string, repo: string, sha: string, opts?: { deployments?: boolean },
): Promise<ShaCheckSummary> {
  if (!sha) return EMPTY_CHECK_SUMMARY;

  const [runsRes, statusRes, deploysRes] = await Promise.all([
    gh(token, `/repos/${repo}/commits/${sha}/check-runs?per_page=50`).then(r => ({ ok: true, data: r })).catch(() => ({ ok: false, data: null })),
    gh(token, `/repos/${repo}/commits/${sha}/status?per_page=50`).then(r => ({ ok: true, data: r })).catch(() => ({ ok: false, data: null })),
    opts?.deployments
      ? gh(token, `/repos/${repo}/deployments?sha=${sha}&per_page=10`).then(r => ({ ok: true, data: r })).catch(() => ({ ok: false, data: null }))
      : Promise.resolve({ ok: true, data: null as any }),
  ]);

  const checks: ShaCheck[] = [];
  const unavailable: string[] = [];

  if (runsRes.ok) {
    const runs = ((runsRes.data as any)?.check_runs ?? []) as any[];
    // 失敗で annotation があるものだけ、annotation を読んで「始まらなかった」かを見る（KAIZEN202612-104）
    const probe = runs
      .filter(r => r?.status === "completed" && r?.conclusion === "failure" && Number(r?.output?.annotations_count ?? 0) >= 1 && r?.id != null)
      .slice(0, NOT_STARTED_PROBE_MAX);
    const notStartedIds = new Set<string>();
    await Promise.all(probe.map(async r => {
      const anns = await gh(token, `/repos/${repo}/check-runs/${r.id}/annotations?per_page=10`).catch(() => null);
      if (Array.isArray(anns) && anns.some((a: any) => NOT_STARTED_RE.test(String(a?.message ?? "").trim()))) {
        notStartedIds.add(String(r.id));
      }
    }));
    for (const r of runs) {
      const notStarted = notStartedIds.has(String(r?.id));
      checks.push({
        name: String(r?.name ?? ""),
        state: notStarted ? "none" : r?.status !== "completed" ? "pending" : statusState(String(r?.conclusion ?? "")),
        source: "check",
        description: notStarted ? NOT_STARTED_LABEL : String(r?.output?.title ?? r?.output?.summary ?? "").slice(0, 200),
        url: (r?.html_url as string) ?? null,
        ...(notStarted ? { notStarted: true } : {}),
      });
    }
  } else {
    unavailable.push("Checks");
  }

  if (statusRes.ok) {
    for (const s of ((statusRes.data as any)?.statuses ?? []) as any[]) {
      checks.push({
        name: String(s?.context ?? ""),
        state: statusState(String(s?.state ?? "")),
        source: "status",
        description: String(s?.description ?? "").slice(0, 200),
        url: (s?.target_url as string) ?? null,
      });
    }
  } else {
    // Commit statuses は追加権限。無くても他で判定できるので機能は止めない
    unavailable.push("Commit statuses");
  }

  if (opts?.deployments) {
    if (deploysRes.ok) {
      const list = (Array.isArray(deploysRes.data) ? deploysRes.data : []) as any[];
      const withState = await Promise.all(list.slice(0, 5).map(async d => {
        const st = await gh(token, `/repos/${repo}/deployments/${d?.id}/statuses?per_page=1`).catch(() => null);
        const latest = Array.isArray(st) ? st[0] : null;
        return { d, latest };
      }));
      for (const { d, latest } of withState) {
        if (!latest) continue;
        checks.push({
          name: `デプロイ: ${String(d?.environment ?? "production")}`,
          state: statusState(String(latest?.state ?? "")),
          source: "deployment",
          description: String(latest?.description ?? "").slice(0, 200),
          url: (latest?.target_url as string) ?? (latest?.environment_url as string) ?? null,
        });
      }
    } else {
      unavailable.push("Deployments");
    }
  }

  return rollUp(checks, unavailable);
}

// ── 層A: マージ前の必須チェック ──────────────────────────────
//
// GitHub のブランチ保護（Required status checks）が未設定だと、チェックが失敗していても
// mergeable_state は clean のままで、Dev Ticket からも普通にマージできてしまう。
// 実際、失敗が積み上がったまま11件がマージされ、誰も気づかなかった。
// ブランチ保護の有無に関わらず、Dev Ticket 側で同じ関門を作る。

interface CheckGate {
  /** warn … 注意だけ／reason … 理由を書けば通す／block … 通さない */
  level: "warn" | "reason" | "block";
  summary: string;
  failed: string[];
  /** 「落ちた」ではなく「止められている」場合 */
  blockedDeploy: boolean;
}

function checkGateOf(mode: RequireChecksMode, sum: ShaCheckSummary | null): CheckGate | null {
  if (!sum || mode === "off") return null;
  // 実行中（pending）では止めない。日常の作業が回らなくなるため
  if (sum.state !== "failure") return null;
  const failed = sum.checks
    .filter(c => c.state === "failure")
    .map(c => (c.description ? `${c.name}（${c.description}）` : c.name));
  return {
    level: mode === "warn" ? "warn" : mode,
    summary: sum.summary,
    failed,
    blockedDeploy: sum.blocked,
  };
}

function checkGateMessage(gate: CheckGate, number: number): string {
  const head = gate.blockedDeploy
    ? `#${number} はデプロイが止められています`
    : `#${number} は失敗しているチェックがあります`;
  const tail = gate.level === "block"
    ? "このプロジェクトでは、失敗したままのマージを禁止しています。"
    : "このままマージしても本番に反映されない可能性があります。続ける場合は理由を入力してください。";
  return `${head}（${gate.failed.slice(0, 3).join(" / ") || gate.summary}）。${tail}`;
}

// ── 層B/C: 本番反映の観測 ────────────────────────────────────
interface DeployPendingPull { number: number; title: string; url: string }
interface DeployPendingTicket { wbs: string; title: string; status: string }

interface DeployEval {
  configured: boolean;
  /**
   * not-configured … 確認先URLが未設定（＝確認していない。成功扱いにはしない）
   * in-sync        … 本番に、本番のブランチの先頭まで入っている
   * behind         … 本番が遅れている（＝今回の事故の状態）
   * unreachable    … 確認先URLに届かなかった
   * unknown        … 値は取れたがコミットとして突き合わせられなかった
   * error          … GitHub 側の取得に失敗
   */
  state: "not-configured" | "in-sync" | "behind" | "unreachable" | "unknown" | "error";
  ok: boolean;
  mode: DeployCheckMode;
  /** 突き合わせた本番のブランチ（prodBranchOf） */
  branch: string | null;
  deployedRef: string | null;
  deployedSha: string | null;
  headSha: string | null;
  headMessage: string | null;
  headCommittedAt: string | null;
  behindBy: number;
  /** ずれ始めた時刻＝未反映コミットのうち最も古いもの。前回値に頼らず毎回導出する */
  behindSince: string | null;
  /** 未反映のコミット。リリース反映のゲートで使う */
  pendingShas: string[];
  pendingPulls: DeployPendingPull[];
  pendingTickets: DeployPendingTicket[];
  check: ShaCheckSummary | null;
  message: string;
  error: string | null;
}

function notConfigured(mode: DeployCheckMode): DeployEval {
  return {
    configured: false, state: "not-configured", ok: false, mode, branch: null,
    deployedRef: null, deployedSha: null, headSha: null, headMessage: null, headCommittedAt: null,
    behindBy: 0, behindSince: null, pendingShas: [], pendingPulls: [], pendingTickets: [],
    check: null,
    message: "本番反映の確認が未設定です。マージ＝リリース済みとして扱っています。",
    error: null,
  };
}

/** マージコミットのメッセージからPR番号とタイトルを拾う */
function pullFromCommitMessage(message: string): { number: number; title: string } | null {
  const first = message.split("\n")[0] ?? "";
  const squash = first.match(/\(#(\d+)\)\s*$/);
  if (squash) return { number: Number(squash[1]), title: first.replace(/\s*\(#\d+\)\s*$/, "").trim() };
  const merge = first.match(/^Merge pull request #(\d+)/);
  if (merge) {
    // "Merge pull request #12 from owner/branch" の次行に本来のタイトルが入る
    const title = (message.split("\n").slice(1).find(l => l.trim()) ?? first).trim();
    return { number: Number(merge[1]), title };
  }
  return null;
}

/**
 * 本番に何が乗っているかを観測する。GitHub とプロジェクトの設定だけを使い、
 * 呼び出し側（画面・cron・リリース反映）で結果を使い分ける。
 */
async function evaluateDeploy(sb: SupabaseClient, project: any): Promise<DeployEval> {
  const mode = deployMode(project?.deploy_check_mode);
  const url = String(project?.deploy_check_url ?? "").trim();
  const key = String(project?.deploy_check_key ?? "").trim();
  const repo = String(project?.github_repo_full_name ?? "");
  if (!url || !repo) return notConfigured(mode);

  const base = notConfigured(mode);
  base.configured = true;

  let token: string;
  try {
    token = await installationToken(await getInstallationId(sb, project.organization_id, repo));
  } catch (e) {
    return { ...base, state: "error", message: "GitHubとの接続が確認できませんでした。", error: String((e as Error)?.message ?? e).slice(0, 200) };
  }

  // 本番への確認と GitHub 側の取得は依存していないので同時に投げる
  const [probe, repoInfo] = await Promise.all([
    probeDeployedRef(url, key),
    gh(token, `/repos/${repo}`).catch(() => null),
  ]);

  let prod: { branch: string; pending: boolean };
  try {
    prod = await prodBranchOf(sb, token, project.id, repo, repoInfo?.default_branch || project.github_default_branch || "main");
  } catch (e) {
    return { ...base, state: "error", message: "本番のブランチを確認できませんでした。", error: String((e as Error)?.message ?? e).slice(0, 200) };
  }
  const { branch } = prod;
  base.branch = branch;
  const headCommit = await gh(token, `/repos/${repo}/commits/${encodeURIComponent(branch)}`).catch(() => null);
  const headSha = String(headCommit?.sha ?? "");
  const headMessage = String(headCommit?.commit?.message ?? "").split("\n")[0] || null;
  const headCommittedAt = headCommit?.commit?.committer?.date ?? headCommit?.commit?.author?.date ?? null;

  // 本番のブランチの先頭のチェックは、遅れている理由（blocked など）を出すために必ず取る
  const check = headSha ? await summarizeSha(token, repo, headSha, { deployments: true }) : null;
  const common = { ...base, headSha: headSha || null, headMessage, headCommittedAt, check };

  if (!headSha) {
    return { ...common, state: "error", message: `本番のブランチ（${branch}）の先頭を取得できませんでした。`, error: null };
  }
  if (probe.error || !probe.ref) {
    return {
      ...common, state: "unreachable",
      message: probe.error ?? "本番のバージョンを取得できませんでした。",
      error: probe.error,
    };
  }

  const ref = probe.ref;
  if (!SHA_RE.test(ref)) {
    return {
      ...common, state: "unknown", deployedRef: ref,
      message: `本番から取得した「${ref}」はコミットSHAではないため、${branch} と突き合わせられません。`
        + "確認先のキーにコミットSHA（先頭7桁以上）を出すよう変更してください。",
      error: null,
    };
  }

  let cmp: any = null;
  try {
    cmp = await gh(token, `/repos/${repo}/compare/${encodeURIComponent(ref)}...${encodeURIComponent(headSha)}`);
  } catch (e) {
    if (e instanceof GithubError && e.status === 404) {
      return {
        ...common, state: "unknown", deployedRef: ref,
        message: `本番のコミット ${ref.slice(0, 7)} がリポジトリに見つかりません（別リポジトリの値か、履歴が書き換えられた可能性があります）。`,
        error: null,
      };
    }
    return { ...common, state: "error", deployedRef: ref, message: `本番と ${branch} の比較に失敗しました。`, error: String((e as Error)?.message ?? e).slice(0, 200) };
  }

  const status = String(cmp?.status ?? "");
  const deployedSha = String(cmp?.base_commit?.sha ?? ref);

  // "behind"（本番の方が新しい）は、ホットフィックスや別経路のデプロイで起こり得る。
  // 未反映は無いので警告しない
  if (status === "identical" || status === "behind") {
    return {
      ...common, state: "in-sync", ok: true, deployedRef: ref, deployedSha,
      message: status === "identical"
        ? "本番は最新です。"
        : "本番の方が新しいコミットで動いています（未反映の変更はありません）。",
      error: null,
    };
  }

  const behindBy = Number(cmp?.ahead_by ?? 0);
  const commits = (Array.isArray(cmp?.commits) ? cmp.commits : []) as any[];
  const pendingShas = commits.map(c => String(c?.sha ?? "")).filter(Boolean);

  // ずれ始めた時刻＝未反映のうち最も古いコミットの日時。
  // 前回の観測値を引き継がないので、cron が止まっていた期間があっても正しく出る
  const dates = commits
    .map(c => c?.commit?.committer?.date ?? c?.commit?.author?.date)
    .filter(Boolean)
    .map((d: string) => new Date(d).getTime())
    .filter((t: number) => Number.isFinite(t));
  const behindSince = dates.length ? new Date(Math.min(...dates)).toISOString() : headCommittedAt;

  // 未反映のPR。マージコミットのメッセージから拾う（PR一覧を引き直すより桁違いに軽い）
  const pullMap = new Map<number, DeployPendingPull>();
  const wbsSet = new Set<string>();
  for (const c of commits) {
    const message = String(c?.commit?.message ?? "");
    const hit = pullFromCommitMessage(message);
    if (hit && !pullMap.has(hit.number)) {
      pullMap.set(hit.number, { number: hit.number, title: hit.title, url: `https://github.com/${repo}/pull/${hit.number}` });
    }
    for (const w of detectWbs("", message).list) wbsSet.add(w);
  }

  // 未反映のチケット。「リリース済みと言われているのに本番に無い」ものを名指しできるようにする
  let pendingTickets: DeployPendingTicket[] = [];
  if (wbsSet.size) {
    const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", project.id);
    const sprintIds = (sprints ?? []).map(s => (s as any).id);
    const rows = await ticketsByWbs(sb, sprintIds, Array.from(wbsSet), "wbs, title, status");
    // 並び順を固定する。DBの返す順は一定でないため、放置すると
    // 更新のたびに未反映チケットの並びが入れ替わって見える（BUG-01）
    pendingTickets = rows
      .map(t => ({ wbs: String(t.wbs ?? ""), title: String(t.title ?? ""), status: String(t.status ?? "") }))
      .sort((a, b) => a.wbs.localeCompare(b.wbs));
  }

  const short = ref.slice(0, 7);
  return {
    ...common,
    state: "behind", ok: false, deployedRef: ref, deployedSha,
    // 本番のブランチを変えたあとは、次の変更が入るまで反映されないのが正しい動き。遅れの知らせは出さない
    behindBy, behindSince: prod.pending ? null : behindSince, pendingShas,
    pendingPulls: Array.from(pullMap.values()).sort((a, b) => a.number - b.number),
    pendingTickets,
    message: prod.pending
      ? `本番のブランチを ${branch} に変えたあと、まだ反映されていません（未反映 ${behindBy}コミット）。次に ${branch} へ変更が入ったときに、本番へ反映されます。`
      : `本番は ${short} で動いており、${branch} より ${behindBy}コミット遅れています。`,
    error: null,
  };
}

/** 遅れの深刻度。時間で段階を上げる（マージ直後を異常と呼ばないため） */
function deployAlertLevel(ev: DeployEval): "none" | "notice" | "slack" | "critical" {
  if (ev.state !== "behind" || !ev.behindSince) return "none";
  const minutes = (Date.now() - new Date(ev.behindSince).getTime()) / 60_000;
  if (minutes >= DEPLOY_CRITICAL_MIN) return "critical";
  if (minutes >= DEPLOY_SLACK_MIN) return "slack";
  if (minutes >= DEPLOY_GRACE_MIN) return "notice";
  return "none";
}

/** プロジェクトの Slack チャンネルへ投稿する。設定が無ければ何もしない */
async function postProjectSlack(sb: SupabaseClient, projectId: string, text: string): Promise<boolean> {
  const { data } = await sb.from("projects")
    .select("slack_access_token, slack_channel, slack_notifications_enabled")
    .eq("id", projectId).maybeSingle();
  const token = (data as any)?.slack_access_token;
  const channel = (data as any)?.slack_channel;
  if (!token || !channel || (data as any)?.slack_notifications_enabled === false) return false;
  try {
    const res = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel, text }),
    });
    const json = await res.json() as { ok: boolean; error?: string };
    if (!json.ok) console.error("[github deploy-check] slack:", json.error);
    return json.ok;
  } catch (e) {
    console.error("[github deploy-check] slack:", (e as Error)?.message);
    return false;
  }
}

function slackAlertText(project: any, ev: DeployEval, level: "slack" | "critical"): string {
  const head = level === "critical"
    ? `:rotating_light: *本番に反映されていません（24時間以上）* — ${deployViewName(project)}`
    : `:warning: *本番に反映されていません* — ${deployViewName(project)}`;
  const lines = [
    head,
    `${ev.message}`,
    ev.deployedSha ? `本番: \`${ev.deployedSha.slice(0, 7)}\` / ${ev.branch ?? "main"}: \`${(ev.headSha ?? "").slice(0, 7)}\`` : "",
    ev.pendingPulls.length ? `未反映のPR: ${ev.pendingPulls.map(p => `#${p.number}`).join(" ")}` : "",
    ev.pendingTickets.length ? `未反映のチケット: ${ev.pendingTickets.map(t => t.wbs).filter(Boolean).join(" / ")}` : "",
    ev.check?.state === "failure" ? `${ev.branch ?? "main"} のチェック: ${ev.check.summary}｜${ev.check.checks.filter(c => c.state === "failure").map(c => `${c.name}: ${c.description}`).join(" / ")}` : "",
    `<https://github.com/${project.github_repo_full_name}/commits|GitHubで確認する>`,
  ];
  return lines.filter(Boolean).join("\n");
}

/**
 * 観測して保存し、必要なら知らせる。
 * notify=false（画面からの取得）では通知しない。通知は定期実行に集約して重複を避ける。
 */
async function runDeployCheck(
  sb: SupabaseClient, project: any, opts?: { notify?: boolean },
): Promise<DeployEval> {
  const ev = await evaluateDeploy(sb, project);

  // project は deployViewFor の形（リポジトリごと）。通さずに渡された projects の行はメインとして扱う
  const { row: prev, stored } = await readDeployStatus(sb, project);
  const prevLevel = String((prev as any)?.alerted_level ?? "none");
  const prevSha = String((prev as any)?.alerted_sha ?? "");

  const level = deployAlertLevel(ev);
  let alertedLevel = prevLevel;
  let alertedSha = prevSha;
  let alertedAt: string | null = null;

  // 記録を残せないとき（2本目以降の表が無い）は流さない。流すたびに「初めて」と判断して毎回鳴るため
  if (opts?.notify && stored) {
    if ((level === "slack" || level === "critical")
      && (prevLevel !== level || prevSha !== (ev.headSha ?? ""))) {
      const sent = await postProjectSlack(sb, project.id, slackAlertText(project, ev, level));
      if (sent) { alertedLevel = level; alertedSha = ev.headSha ?? ""; alertedAt = new Date().toISOString(); }
    } else if (ev.state === "in-sync" && (prevLevel === "slack" || prevLevel === "critical")) {
      // 直ったことも必ず言う。言わないと「まだ止まっているのか」を毎回確かめに行くことになる
      await postProjectSlack(sb, project.id,
        `:white_check_mark: *本番へ反映されました* — ${deployViewName(project)}\n本番: \`${(ev.deployedSha ?? "").slice(0, 7)}\``);
      alertedLevel = "none"; alertedSha = ""; alertedAt = new Date().toISOString();
    }
  }

  const row: Record<string, unknown> = {
    project_id: project.id,
    checked_at: new Date().toISOString(),
    state: ev.state,
    ok: ev.ok,
    deployed_ref: ev.deployedRef,
    deployed_sha: ev.deployedSha,
    head_sha: ev.headSha,
    head_message: ev.headMessage,
    head_committed_at: ev.headCommittedAt,
    behind_by: ev.behindBy,
    behind_since: ev.behindSince,
    // 一覧に出すのは先頭だけで足りる。全部入れると行が肥大する
    pending_pulls: ev.pendingPulls.slice(0, 50),
    pending_tickets: ev.pendingTickets.slice(0, 50),
    check_state: ev.check?.state ?? null,
    check_summary: ev.check?.summary ?? null,
    check_detail: (ev.check?.checks ?? []).slice(0, 30),
    check_unavailable: ev.check?.unavailable ?? [],
    message: ev.message,
    error: ev.error,
    alerted_level: alertedLevel,
    alerted_sha: alertedSha || null,
    updated_at: new Date().toISOString(),
    ...(alertedAt ? { alerted_at: alertedAt } : {}),
  };
  if (stored) await writeDeployStatus(sb, project, row);

  return ev;
}

/** 保存済みの観測結果を画面向けの形に整える */
function mapDeployRow(row: any, project: any): Record<string, unknown> {
  const mode = deployMode(project?.deploy_check_mode);
  const level = row?.state === "behind" && row?.behind_since
    ? (() => {
        const m = (Date.now() - new Date(row.behind_since).getTime()) / 60_000;
        return m >= DEPLOY_CRITICAL_MIN ? "critical" : m >= DEPLOY_SLACK_MIN ? "slack" : m >= DEPLOY_GRACE_MIN ? "notice" : "none";
      })()
    : "none";
  return {
    // 「確認が有効か」。URLが入っていても mode=off なら確認していない
    configured: deployActive(project),
    mode,
    requireChecksMode: requireChecksMode(project?.require_checks_mode),
    checkUrl: project?.deploy_check_url ?? null,
    checkKey: project?.deploy_check_key ?? null,
    state: row?.state ?? "not-configured",
    ok: !!row?.ok,
    level,
    checkedAt: row?.checked_at ?? null,
    deployedRef: row?.deployed_ref ?? null,
    deployedSha: row?.deployed_sha ?? null,
    headSha: row?.head_sha ?? null,
    headMessage: row?.head_message ?? null,
    headCommittedAt: row?.head_committed_at ?? null,
    behindBy: row?.behind_by ?? 0,
    behindSince: row?.behind_since ?? null,
    pendingPulls: row?.pending_pulls ?? [],
    pendingTickets: row?.pending_tickets ?? [],
    checkState: row?.check_state ?? null,
    checkSummary: row?.check_summary ?? null,
    checkDetail: row?.check_detail ?? [],
    checkUnavailable: row?.check_unavailable ?? [],
    message: row?.message ?? null,
    error: row?.error ?? null,
    repo: project?.github_repo_full_name ?? null,
    // 画面の見出しに出す「突き合わせる相手」。本番のブランチが分かっていればそれ（ENHA2-061-2）
    defaultBranch: project?.__prodBranch ?? project?.github_default_branch ?? null,
    // どのリポジトリの結果か（KAIZEN202612-013-4）
    repoLabel: project?.__label ?? null,
    isMain: isMainDeployView(project),
  };
}

/**
 * 保存できなかった（2本目以降の表が無い）ときに、観測した結果をそのまま画面へ返すための形。
 * 列名は project_deploy_status の行と同じ
 */
function evalToRow(ev: DeployEval | null): any {
  if (!ev) return null;
  return {
    checked_at: new Date().toISOString(), state: ev.state, ok: ev.ok,
    deployed_ref: ev.deployedRef, deployed_sha: ev.deployedSha, head_sha: ev.headSha,
    head_message: ev.headMessage, head_committed_at: ev.headCommittedAt,
    behind_by: ev.behindBy, behind_since: ev.behindSince,
    pending_pulls: ev.pendingPulls, pending_tickets: ev.pendingTickets,
    check_state: ev.check?.state ?? null, check_summary: ev.check?.summary ?? null,
    check_detail: ev.check?.checks ?? [], check_unavailable: ev.check?.unavailable ?? [],
    message: ev.message, error: ev.error,
  };
}

/** 画面から見て観測が古いか。開くたびに本番へ投げないための線引き */
const DEPLOY_FRESH_MS = 10 * 60_000;

const DEPLOY_PROJECT_COLUMNS =
  "id, name, organization_id, github_repo_full_name, github_default_branch, "
  + "deploy_check_url, deploy_check_key, deploy_check_mode, require_checks_mode";

/** 控えてある本番のブランチ（"プロジェクト|リポジトリ" → 名前）。GitHub は呼ばない */
async function savedProdBranches(sb: SupabaseClient, projectIds: string[]): Promise<Map<string, string>> {
  if (!projectIds.length || !await flowReady(sb)) return new Map();
  // KAIZEN202612-095 最後のブランチを設定していれば、そちらを優先する（列がまだ無いときは本番のブランチだけを読む）
  const first = await sb.from("github_flow_repos").select("project_id, repo, prod_branch, last_branch").in("project_id", projectIds);
  let data: any[] | null = first.data as any[] | null;
  if (first.error) data = (await sb.from("github_flow_repos").select("project_id, repo, prod_branch").in("project_id", projectIds)).data as any[] | null;
  return new Map(((data ?? []) as any[]).filter(r => r.last_branch || r.prod_branch)
    .map(r => [`${r.project_id}|${String(r.repo).toLowerCase()}`, String(r.last_branch || r.prod_branch)]));
}

/** 画面に返す前に、控えてある本番のブランチの名前を view へ添える */
async function withProdBranch(sb: SupabaseClient, view: any): Promise<any> {
  const saved = await savedProdBranches(sb, [String(view.id)]).catch(() => new Map<string, string>());
  return { ...view, __prodBranch: saved.get(`${view.id}|${String(view.github_repo_full_name ?? "").toLowerCase()}`) };
}

async function handleDeployStatus(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { installation: false, repo: req.query?.repo });
  const { data: projectRow } = await sb.from("projects").select(DEPLOY_PROJECT_COLUMNS).eq("id", ctx.id).maybeSingle();
  if (!projectRow) throw new HttpError(404, "プロジェクトが見つかりません。");
  // 選んだリポジトリ（指定が無ければメイン）の確認（KAIZEN202612-013-4）
  const project = deployViewFor(projectRow, ctx.repoEntry, ctx.repos.length > 1);

  const { row } = await readDeployStatus(sb, project);

  const active = deployActive(project);
  const stale = !row?.checked_at || Date.now() - new Date(row.checked_at as string).getTime() > DEPLOY_FRESH_MS;
  const force = req.query?.fresh === "1" || req.query?.fresh === 1;

  if (active && (stale || force)) {
    // 通知は定期実行に任せる。画面を開くたびに Slack が鳴ると誰も見なくなる
    let evaluated: DeployEval | null = null;
    await runDeployCheck(sb, project, { notify: false }).then(ev => { evaluated = ev; }).catch(e => {
      console.error("[github deploy-status]", ctx.id, (e as Error)?.message);
    });
    const { row: fresh, stored } = await readDeployStatus(sb, project);
    return res.status(200).json({ deploy: mapDeployRow(stored ? fresh : evalToRow(evaluated), await withProdBranch(sb, project)), level: ctx.level });
  }

  return res.status(200).json({ deploy: mapDeployRow(row, await withProdBranch(sb, project)), level: ctx.level });
}

/** 画面の「今すぐ確認する」。観測だけを強制的にやり直す */
async function handleDeployCheck(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  const { data: projectRow } = await sb.from("projects").select(DEPLOY_PROJECT_COLUMNS).eq("id", ctx.id).maybeSingle();
  if (!projectRow) throw new HttpError(404, "プロジェクトが見つかりません。");
  const project = deployViewFor(projectRow, ctx.repoEntry, ctx.repos.length > 1);
  if (!deployActive(project)) {
    throw new HttpError(409, ctx.repos.length > 1
      ? `リポジトリ「${ctx.repo}」では本番反映の確認が有効になっていません（設定でURLと確認の強さを指定してください）。`
      : "このプロジェクトでは本番反映の確認が有効になっていません（設定でURLと確認の強さを指定してください）。");
  }
  const ev = await runDeployCheck(sb, project, { notify: false });
  const { row, stored } = await readDeployStatus(sb, project);
  return res.status(200).json({ deploy: mapDeployRow(stored ? row : evalToRow(ev), await withProdBranch(sb, project)), level: ctx.level });
}

// ── 本番へマージしたあとのデプロイの進み具合（KAIZEN202612-058） ─────────────
//
// マージした人の画面にだけ出すモーダルが、出している間だけ5秒おきに呼ぶ。
// 見るのは GitHub に届いたデプロイの記録（Vercel などが書く Deployments）だけで、
// ％は返さない（Vercel からは届かない）。画面は、開始の時刻と目安の秒数から％の目安を作る。

/** 過去の記録が無いときの目安の秒数 */
const DEPLOY_EXPECT_DEFAULT_SEC = 120;
/** 目安の秒数は、同じリポジトリ・環境なら10分使い回す（モーダルを開くたびに GitHub へ何度も聞かない） */
const DEPLOY_EXPECT_TTL_MS = 10 * 60_000;
const deployExpectCache = new Map<string, { sec: number; at: number }>();

/** Dev Ticket 自身のリポジトリ（Vercel が渡すときだけ分かる）。分からなければ null */
function selfRepo(): string | null {
  const owner = (process.env.VERCEL_GIT_REPO_OWNER || "").trim();
  const slug = (process.env.VERCEL_GIT_REPO_SLUG || "").trim();
  return owner && slug ? `${owner}/${slug}`.toLowerCase() : null;
}

/** そのコミットのデプロイの記録のうち、追うもの。本番の環境を優先し、無ければ一番新しいもの */
function pickDeployment(list: any[]): any | null {
  if (!list.length) return null;
  return list.find(d => /prod/i.test(String(d?.environment ?? ""))) ?? list[0];
}

interface DeployProgressView {
  /** running … 開始前・組み立て中／success … 公開完了／failure … 失敗／canceled … 取り消された */
  state: "running" | "success" | "failure" | "canceled";
  environment: string;
  /** デプロイの記録ができた時刻（組み立ての工程の始まり） */
  createdAt: string | null;
  finishedAt: string | null;
  /** デプロイの記録（ログ）を開く URL */
  logUrl: string | null;
  description: string;
}

async function deploymentView(token: string, repo: string, d: any): Promise<DeployProgressView> {
  const sts = await gh(token, `/repos/${repo}/deployments/${d?.id}/statuses?per_page=10`).catch(() => null);
  const list = (Array.isArray(sts) ? sts : []) as any[];
  const latest = list[0] ?? null;
  const raw = String(latest?.state ?? "");
  const description = String(latest?.description ?? "").slice(0, 200);
  let state: DeployProgressView["state"];
  if (!latest || raw === "queued" || raw === "pending" || raw === "in_progress") state = "running";
  else if (raw === "success") state = "success";
  // inactive … あとのデプロイに置き換わった。成功してから置き換わったのか、途中で止められたのかを分ける
  else if (raw === "inactive") state = list.some(s => s?.state === "success") ? "success" : "canceled";
  // 続けてマージしたときは、前のデプロイが途中で取り消される。失敗とは分ける
  else state = /cancel/i.test(description) ? "canceled" : "failure";
  return {
    state,
    environment: String(d?.environment ?? ""),
    createdAt: (d?.created_at as string) ?? null,
    finishedAt: state === "running" ? null : (latest?.created_at as string) ?? null,
    logUrl: (latest?.log_url as string) || (latest?.target_url as string) || null,
    description,
  };
}

/** 直近の成功した本番デプロイの所要時間（秒）の中央値。記録が無ければ 120 秒 */
async function expectedDeploySec(token: string, repo: string, environment: string): Promise<number> {
  const key = `${repo.toLowerCase()}|${environment}`;
  const hit = deployExpectCache.get(key);
  if (hit && Date.now() - hit.at < DEPLOY_EXPECT_TTL_MS) return hit.sec;
  const env = environment ? `&environment=${encodeURIComponent(environment)}` : "";
  const ds = await gh(token, `/repos/${repo}/deployments?per_page=10${env}`).catch(() => null);
  const list = (Array.isArray(ds) ? ds : []) as any[];
  const secs = (await Promise.all(list.slice(0, 8).map(async d => {
    const sts = await gh(token, `/repos/${repo}/deployments/${d?.id}/statuses?per_page=10`).catch(() => null);
    const ok = (Array.isArray(sts) ? sts : []).find((s: any) => s?.state === "success");
    if (!ok?.created_at || !d?.created_at) return null;
    const sec = (new Date(ok.created_at).getTime() - new Date(d.created_at).getTime()) / 1000;
    return sec >= 10 && sec <= 1800 ? sec : null;
  }))).filter((s): s is number => s != null).sort((a, b) => a - b);
  const sec = secs.length ? Math.round(secs[Math.floor(secs.length / 2)]) : DEPLOY_EXPECT_DEFAULT_SEC;
  deployExpectCache.set(key, { sec, at: Date.now() });
  return sec;
}

async function handleDeployProgress(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const sha = String(req.query?.sha ?? "").trim();
  if (!SHA_RE.test(sha)) throw new HttpError(400, "コミットの指定が不正です。");
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const self = selfRepo() ? selfRepo() === ctx.repo.toLowerCase() : null;
  const wantEstimate = req.query?.estimate === "1" || req.query?.estimate === 1;
  const token = await installationToken(ctx.installationId);

  let list: any[];
  try {
    const json = await gh(token, `/repos/${ctx.repo}/deployments?sha=${sha}&per_page=10`);
    list = Array.isArray(json) ? json : [];
  } catch (e) {
    // Deployments: Read の権限が無い。待ち続けずに、その旨を画面へ返す
    if (e instanceof GithubError && e.status === 403 && !/rate limit/i.test(e.message)) {
      return res.status(200).json({ permission: false, found: false, self });
    }
    throw e;
  }

  const pick = pickDeployment(list);
  if (!pick) {
    return res.status(200).json({
      permission: true, found: false, self,
      ...(wantEstimate ? { expectedSec: await expectedDeploySec(token, ctx.repo, "Production") } : {}),
    });
  }

  let view = await deploymentView(token, ctx.repo, pick);
  let followedSha: string | null = null;
  if (view.state === "canceled") {
    // 続けてマージして、このデプロイが取り消された。同じ環境のあとのデプロイを追う
    const env = view.environment ? `&environment=${encodeURIComponent(view.environment)}` : "";
    const later = await gh(token, `/repos/${ctx.repo}/deployments?per_page=5${env}`).catch(() => null);
    const next = ((Array.isArray(later) ? later : []) as any[])
      .find(d => String(d?.sha ?? "") !== sha && String(d?.created_at ?? "") > String(pick?.created_at ?? ""));
    if (next) {
      view = await deploymentView(token, ctx.repo, next);
      followedSha = String(next.sha);
    }
  }

  return res.status(200).json({
    permission: true, found: true, self, ...view,
    ...(followedSha ? { followedSha } : {}),
    ...(wantEstimate ? { expectedSec: await expectedDeploySec(token, ctx.repo, view.environment) } : {}),
  });
}

/**
 * プロジェクトの設定の「GitHub」に出す診断。「未保護」「反映確認 未設定」「遅延中」を見せる。
 * projectId を渡すと、そのプロジェクトだけを見る（渡さなければ組織のプロジェクトを横に並べる）。
 *
 * ブランチ保護の判定はリポジトリ1件につき1リクエストなので、件数に上限を置く。
 * 打ち切った場合は黙って隠さず、件数を返して画面に出す。
 */
const DEPLOY_OVERVIEW_MAX = 40;
/** 同時に GitHub へ投げるプロジェクト数（1件あたり2リクエスト） */
const DEPLOY_OVERVIEW_CHUNK = 5;

async function handleDeployOverview(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  await requireOrgAdmin(sb, caller);
  const orgId = targetOrgId(caller, req);

  let q = sb.from("projects").select(`${DEPLOY_PROJECT_COLUMNS}, github_enabled`).order("name");
  if (orgId) q = q.eq("organization_id", orgId);
  const only = String(req.query?.projectId ?? "");
  if (only) q = q.eq("id", only);
  const { data: all } = await q;
  const projects = ((all ?? []) as any[]).filter(p => p.github_enabled && p.github_repo_full_name);

  const { data: statuses } = await sb.from("project_deploy_status").select("*");
  const byProject = new Map(((statuses ?? []) as any[]).map(s => [String(s.project_id), s]));
  // 2本目以降のリポジトリの観測結果（KAIZEN202612-013-4）。表が無ければ空のまま（未確認として出る）
  const { data: repoStatuses } = await sb.from(REPO_DEPLOY_STATUS_TABLE).select("*");
  const byProjectRepo = new Map(((repoStatuses ?? []) as any[])
    .map(s => [`${s.project_id}|${String(s.repo).toLowerCase()}`, s]));

  // 1行＝1リポジトリ。プロジェクトの中はメインを先頭に、登録の順で並べる
  const repoRows = await fetchRepoRows(sb, projects.map(p => String(p.id)));
  const pairs = projects.flatMap(p => {
    const entries = repoEntriesFor(p, repoRows);
    const ordered = [...entries.filter(e => e.isMain), ...entries.filter(e => !e.isMain)];
    return ordered.map(entry => ({ p, entry, view: deployViewFor(p, entry, entries.length > 1) }));
  });

  // ブランチ保護は GitHub を叩かないと分からない。接続が無ければ判定不能のまま返す。
  // 複数アカウントを接続できるので、リポジトリの owner ごとにトークンを使い分ける
  // revoked_at が入った接続は確かめ直してから使う（KAIZEN202612-057）。1つも使えなければ判定不能のまま返す
  const live = await usableInstallations(sb, orgId).catch(() => [] as InstallationRow[]);
  const tokenByOwner = new Map<string, string>();
  for (const inst of live) {
    try {
      tokenByOwner.set(String(inst.account_login ?? "").toLowerCase(), await installationToken(inst.installation_id));
    } catch { /* そのアカウントだけ判定不能。他のアカウントの診断は続ける */ }
  }
  // アカウント名が変わっていて owner が一致しない場合の逃げ道。1つしか無ければそれを使う
  const soleToken = tokenByOwner.size === 1 ? Array.from(tokenByOwner.values())[0] : "";
  const tokenFor = (repo: string) => tokenByOwner.get(repoOwner(repo)) ?? soleToken;

  const targets = pairs.slice(0, DEPLOY_OVERVIEW_MAX);
  // 見るのは本番のブランチ。まだ分かっていないリポジトリは既定ブランチ（ENHA2-061-2）
  const prodBranches = await savedProdBranches(sb, Array.from(new Set(targets.map(t => String(t.p.id)))))
    .catch(() => new Map<string, string>());
  const rows: any[] = [];
  // 全件を一度に投げると GitHub 側の連続アクセス制限に当たる。少しずつ進める
  for (let i = 0; i < targets.length; i += DEPLOY_OVERVIEW_CHUNK) {
    const chunk = await Promise.all(targets.slice(i, i + DEPLOY_OVERVIEW_CHUNK).map(async ({ p, entry, view }) => {
      const repo = String(view.github_repo_full_name ?? "");
      let branchProtected: boolean | null = null;
      const prod = prodBranches.get(`${p.id}|${repo.toLowerCase()}`);
      let defaultBranch: string = prod ?? view.github_default_branch ?? "";
      const token = tokenFor(repo);
      if (token) {
        if (!prod) {
          const info = await gh(token, `/repos/${repo}`).catch(() => null);
          defaultBranch = info?.default_branch || defaultBranch || "main";
        }
        const branch = await gh(token, `/repos/${repo}/branches/${encodeURIComponent(defaultBranch)}`).catch(() => null);
        if (branch) branchProtected = !!branch.protected;
      }
      const status = entry.isMain
        ? byProject.get(String(p.id))
        : byProjectRepo.get(`${p.id}|${entry.repo.toLowerCase()}`);
      return {
        projectId: p.id,
        projectName: p.name,
        repo,
        repoLabel: view.__multi ? view.__label : null,
        isMain: entry.isMain,
        defaultBranch: defaultBranch || null,
        branchProtected,
        deploy: mapDeployRow(status, { ...view, __prodBranch: prod }),
      };
    }));
    rows.push(...chunk);
  }

  // 追加権限が無いと commit status / Deployments が読めず、Vercel の blocked を取りこぼす。
  // 「不足している」と「確認していない」を分けるため、判定できたときだけ返す
  const optionalMissingPermissions = await shortageAcross(live, OPTIONAL_PERMISSIONS);

  return res.status(200).json({
    rows,
    truncated: Math.max(0, pairs.length - targets.length),
    optionalMissingPermissions,
  });
}

// ── ハンドラ ─────────────────────────────────────────────────
export default async function handler(req: any, res: any) {
  const resource = String(req.query?.resource ?? "");

  // GitHub からの着地だけは Bearer が付けられないので、認証の前に処理する
  if (resource === "install-callback") return installCallback(req, res);

  let sb: SupabaseClient;
  try { sb = admin(); } catch { return res.status(500).json({ error: "サーバー設定エラーが発生しました" }); }

  // GitHub からの Webhook もログイン中のユーザーが居ない。署名で検証する
  if (resource === "webhook") {
    try {
      return await githubWebhook(sb, req, res);
    } catch (e) {
      console.error("[github webhook]", (e as Error)?.message);
      // 500 を返すと GitHub 側で再送が積まれるので、受領だけは返しておく
      return res.status(200).json({ ok: false });
    }
  }

  // 定期実行からの呼び出し。ログイン中のユーザーが居ないので共有シークレットで通す。
  // Vercel Cron は CRON_SECRET を設定しておくと Authorization: Bearer で送ってくるが、
  // 中身はただのHTTPエンドポイントなので、他のスケジューラからでも同じように叩ける。
  if (resource === "sync-released" && isCronRequest(req)) {
    try {
      return await runReleaseSync(sb, null, res);
    } catch (e) {
      console.error("[github sync-released]", (e as Error)?.message);
      return res.status(500).json({ error: "リリース反映に失敗しました" });
    }
  }

  // APIキーで bot 名義のPR作成・マージを行う入口（BRU21-001）。ログインのアクセストークンは受けない
  if (resource === "ticket-pull-create" || resource === "ticket-merge" || resource === "ticket-sql-run" || resource === "ticket-sql-count" || resource === "ticket-branch-state") {
    try {
      return await handleApiKeyAction(sb, resource, req, res);
    } catch (e) {
      return sendError(resource, e, res);
    }
  }

  const caller = await getCaller(sb, req);
  if (!caller) return res.status(401).json({ error: "認証が必要です" });

  try {
    switch (resource) {
      case "install-start": return await installStart(sb, caller, req, res);
      case "sync-released": {
        // 画面からの手動実行。自分の組織だけを対象にする。
        // 押すたびに Slack が鳴ると誰も見なくなるので、通知は定期実行だけに任せる
        await requireOrgAdmin(sb, caller);
        return await runReleaseSync(
          sb, targetOrgId(caller, req) || String(caller.organizationId ?? ""), res, { notify: false });
      }
      case "adopt":    return await handleAdopt(sb, caller, req, res);
      case "disconnect": return await handleDisconnect(sb, caller, req, res);
      case "status":   return await handleStatus(sb, caller, req, res);
      case "repos":    return await handleRepos(sb, caller, req, res);
      case "pulls":    return await handlePulls(sb, caller, req, res);
      case "pull":     return await handlePull(sb, caller, req, res);
      case "issues":   return await handleIssues(sb, caller, req, res);
      case "commits":  return await handleCommits(sb, caller, req, res);
      case "branches": return await handleBranches(sb, caller, req, res);
      case "flow-state": return await handleFlowState(sb, caller, req, res);
      case "flow-url":   return await handleFlowUrl(sb, caller, req, res);
      case "flow-places": return await handleFlowPlaces(sb, caller, req, res);
      case "flow-place":  return await handleFlowPlace(sb, caller, req, res);
      case "server-state":
      case "server-target":
      case "server-delete":
      case "server-check":
      case "server-plan":
      case "server-send":
      case "server-step":
      case "server-resume":
      case "server-stop": return await handleServer(sb, caller, resource, req, res);
      case "flow-envs":  return await handleFlowEnvs(sb, caller, req, res);
      case "flow-last-branch": return await handleFlowLastBranch(sb, caller, req, res);
      case "flow-prod-preview": return await handleFlowProdPreview(sb, caller, req, res);
      case "flow-prod":  return await handleFlowProd(sb, caller, req, res);
      case "flow-dbs":       return await handleFlowDbs(sb, caller, req, res, "list");
      case "flow-db-save":   return await handleFlowDbs(sb, caller, req, res, "save");
      case "flow-db-delete": return await handleFlowDbs(sb, caller, req, res, "delete");
      case "flow-sql-check": return await handleFlowSqlCheck(sb, caller, req, res);
      case "flow-db-relay":  return await handleFlowDbRelay(sb, caller, req, res);
      case "flow-sql-files": return await handleFlowSqlFiles(sb, caller, req, res);
      case "flow-sql-mark":  return await handleFlowSqlMark(sb, caller, req, res);
      case "flow-sql-settings": return await handleFlowSqlSettings(sb, caller, req, res);
      case "flow-sql-plan":  return await handleFlowSqlPlan(sb, caller, req, res);
      case "flow-sql-text":  return await handleFlowSqlText(sb, caller, req, res);
      case "flow-sql-run":   return await handleFlowSqlRun(sb, caller, req, res);
      case "flow-sql-diff":  return await handleFlowSqlDiff(sb, caller, req, res, false);
      case "flow-sql-diff-run": return await handleFlowSqlDiff(sb, caller, req, res, true);
      case "flow-env-db":    return await handleFlowEnvDb(sb, caller, req, res);
      case "flow-env-db-status": return await handleFlowEnvDbStatus(sb, caller, req, res);
      case "flow-env-add": return await handleFlowEnvAdd(sb, caller, req, res);
      case "flow-env-deploy": return await handleFlowEnvDeploy(sb, caller, req, res);
      case "flow-env-deploy-status": return await handleFlowEnvDeployStatus(sb, caller, req, res);
      case "flow-rename": return await handleFlowRename(sb, caller, req, res);
      case "flow-reserve": return await handleFlowReserve(sb, caller, req, res);
      case "flow-unreserve": return await handleFlowUnreserve(sb, caller, req, res);
      case "flow-bundle": return await handleFlowBundle(sb, caller, req, res);
      case "flow-pull":  return await handleFlowPull(sb, caller, req, res);
      case "flow-merge": return await handleFlowMerge(sb, caller, req, res);
      case "flow-fix":   return await handleFlowFix(sb, caller, req, res);
      case "pending-branches": return await handlePendingBranches(sb, caller, req, res);
      // ブランチ作成は数百ミリ秒で終わり、失敗しても作り直せる。
      // 「実行中」を残す3つ（create-pull / merge / merge-bulk）には入れない
      case "create-branch": return await handleCreateBranch(sb, caller, req, res);
      case "ticket-branches": return await handleTicketBranches(sb, caller, req, res);
      case "deploy-status":   return await handleDeployStatus(sb, caller, req, res);
      case "deploy-check":    return await handleDeployCheck(sb, caller, req, res);
      case "deploy-progress": return await handleDeployProgress(sb, caller, req, res);
      case "deploy-overview": return await handleDeployOverview(sb, caller, req, res);
      case "links":    return await handleLinks(sb, caller, req, res);
      // 取り消しの効かない3つだけは「実行中」を残す。閉じて開き直したときに
      // 結果まで見届けられるようにするため（withActionRun のコメント参照）
      case "create-pull":
        return await withActionRun(sb, caller, "create-pull", req, res, r => handleCreatePull(sb, caller, req, r));
      case "merge-precheck": return await handleMergePrecheck(sb, caller, req, res);
      case "merge":
        return await withActionRun(sb, caller, "merge", req, res, r => handleMerge(sb, caller, req, r));
      case "merge-bulk":
        return await withActionRun(sb, caller, "merge-bulk", req, res, r => handleMergeBulk(sb, caller, req, r));
      case "review":   return await handleReview(sb, caller, req, res);
      case "comment":  return await handleComment(sb, caller, req, res);
      case "link":     return await handleLink(sb, caller, req, res);
      case "unlink":   return await handleUnlink(sb, caller, req, res);
      case "backfill-links": return await handleBackfillLinks(sb, caller, req, res);
      case "resolve-candidate": return await handleResolveCandidate(sb, caller, req, res);
      default:         return res.status(404).json({ error: "Not Found" });
    }
  } catch (e) {
    return sendError(resource, e, res);
  }
}

function sendError(resource: string, e: unknown, res: any) {
  if (e instanceof HttpError) return res.status(e.status).json({ error: e.message, ...(e.payload ?? {}) });
  const m = jaMessage(e);
  console.error("[github]", resource, (e as Error)?.message);
  return res.status(m.status).json({ error: m.message });
}

// ── リリースノートへの自動反映 ───────────────────────────────
//
// 「リリース待ち」のチケットのうち、PRが本番のブランチへマージ済みのものを
// 「リリース済み」にする。見ているのは GitHub 上のPRの状態だけなので、
// そのプロジェクトのデプロイ先（Vercel / AWS / オンプレ）に依存しない。
//
// 判定材料を ticket_github_links だけに頼らないこと。紐付けは PR一覧
// （open のみ取得）を開いたときにしか作られないため、GitHub 側でPRを作って
// そのままマージすると紐付けが1件も残らず、いつまでもリリース待ちのまま
// 取り残される。ここでは閉じたPRも遡ってブランチ名／タイトルの WBS 番号で
// 突き合わせ、見つかった紐付けは保存し直す。

/**
 * 走査の深さ。呼ばれる場所によって変える。
 *
 * 画面（PR一覧・チケット詳細の関連PR）からは表示を待たせるので浅く。
 * 「更新の新しい順」に見るのでマージ直後のPRは必ず1ページ目に入る。
 * 取りこぼしは定期実行と手動実行の深い走査で拾う。
 */
interface ReleaseSyncDepth {
  /** PRを遡るページ数（100件／ページ） */
  pages: number;
  /** 走査範囲外だった紐付けを、番号指定で引き直す上限 */
  lookups: number;
}
const SYNC_INTERACTIVE: ReleaseSyncDepth = { pages: 1, lookups: 10 };
const SYNC_FULL: ReleaseSyncDepth = { pages: 10, lookups: 50 };

/** 番号指定の引き直しを同時に投げる本数 */
const LOOKUP_CHUNK = 10;

/** 過去PRの穴埋めで遡るページ数（100件／ページ） */
const LINK_BACKFILL_PAGES = 10;

/** 紐付けの埋め直しを一度に処理するPR数。WBS番号を条件に並べるためURL長の上限に当たらないようにする */
const LINK_BACKFILL_CHUNK = 100;

/** 自動実行なので実行者が居ない。監査ログ用の固定ID */
const SYSTEM_ACTOR_ID = "00000000-0000-0000-0000-000000000000";

/**
 * 定期実行からの呼び出しか。
 *
 * CRON_SECRET を設定してあれば Bearer で突き合わせる（Vercel Cron は設定して
 * おくと自動で付けてくる）。未設定の環境では突き合わせようがないので、
 * Vercel Cron が付けるヘッダで判定したうえで警告を残す。
 * ここで黙って false を返すと定期実行が 401 になり続け、
 * 「マージしたのにリリース待ちのまま」の原因に気づけないため。
 */
function isCronRequest(req: any): boolean {
  const secret = process.env.CRON_SECRET;
  const header: string = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";

  if (secret) {
    if (token.length !== secret.length) return false;
    return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(secret));
  }

  const ua = String(req.headers?.["user-agent"] ?? "").toLowerCase();
  if (req.headers?.["x-vercel-cron"] != null || ua.startsWith("vercel-cron")) {
    console.warn("[github sync-released] CRON_SECRET が未設定のため、ヘッダだけで定期実行と判定した");
    return true;
  }
  return false;
}

/** 判定に使うPRの状態 */
interface PrState {
  number: number;
  merged: boolean;
  base: string;
  open: boolean;
  title: string;
  url: string;
  /** マージ結果のコミット。本番へ反映済みかの判定に使う（docs/deploy-verification-design.md） */
  mergeCommitSha: string;
  /** 自動紐付けの根拠（ブランチ名／タイトルのどちらで WBS を拾ったか） */
  reason: string | null;
}

function toPrState(p: any): PrState {
  const head = p?.head?.ref ?? "";
  const title = p?.title ?? "";
  return {
    number: Number(p?.number ?? 0),
    merged: !!p?.merged_at,
    base: p?.base?.ref ?? "",
    open: p?.state === "open",
    title,
    url: p?.html_url ?? "",
    mergeCommitSha: String(p?.merge_commit_sha ?? ""),
    reason: detectWbs(head, title).reason,
  };
}

interface ReleaseSyncDetail {
  projectId: string;
  projectName: string;
  released: { wbs: string; title: string; pulls: number[] }[];
  /** 本番反映を確認できなかったので前へ進めなかった場合の理由（deploy_check_mode=gate） */
  deployHold?: string;
  /** 本番反映の観測結果。遅れているプロジェクトを一覧で返すために持つ */
  deployState?: string;
  deployMessage?: string;
  error?: string;
}

async function runReleaseSync(sb: SupabaseClient, orgId: string | null, res: any, opts?: { notify?: boolean }) {
  let q = sb.from("projects")
    .select(DEPLOY_PROJECT_COLUMNS)
    .eq("github_enabled", true)
    .not("github_repo_full_name", "is", null);
  if (orgId) q = q.eq("organization_id", orgId);
  const { data: projects, error: projectsError } = await q;
  // 対象0件と「引けなかった」を混同すると、何も起きないのに成功に見えてしまう
  if (projectsError) throw new Error(projectsError.message);

  const details: ReleaseSyncDetail[] = [];
  let released = 0;
  let behind = 0;

  // 登録したリポジトリ（KAIZEN202612-013-4）。表が無ければ projects の列からメインの1本を作る
  const repoRows = await fetchRepoRows(sb, ((projects ?? []) as any[]).map(p => String(p.id)));

  for (const p of (projects ?? []) as any[]) {
    const detail: ReleaseSyncDetail = { projectId: p.id, projectName: p.name, released: [] };
    const entries = repoEntriesFor(p, repoRows);
    const multi = entries.length > 1;

    // ① 先に本番反映を観測する（層C）。リポジトリごとに、モードが off でないものだけ。
    //    リリース待ちのチケットが1件も無くても必ず走らせる。
    //    「リリース済みにしたものが無い＝問題なし」ではないため、ここを条件付きにしない。
    //    ここで得た結果を②へ渡し、同じ確認を二度走らせない。
    const evs = new Map<string, DeployEval>();
    const observed: { entry: RepoEntry; ev: DeployEval }[] = [];
    for (const entry of entries) {
      const view = deployViewFor(p, entry, multi);
      if (deployMode(view.deploy_check_mode) === "off") continue;
      try {
        const ev = await runDeployCheck(sb, view, { notify: opts?.notify !== false });
        evs.set(entry.repo.toLowerCase(), ev);
        observed.push({ entry, ev });
        if (ev.state === "behind") behind++;
      } catch (e) {
        console.error("[github deploy-check]", p.id, entry.repo, (e as Error)?.message);
      }
    }
    if (observed.length) {
      // 遅れているリポジトリがあればそれを代表にする。2本以上なら、どのリポジトリかを添えて並べる
      const lead = observed.find(o => o.ev.state === "behind") ?? observed[0];
      detail.deployState = lead.ev.state;
      detail.deployMessage = multi
        ? observed.map(o => `${repoDisplayLabel(o.entry)}: ${o.ev.message}`).join(" / ")
        : lead.ev.message;
    }

    // ② リリース待ち → リリース済み
    try {
      await syncProjectReleases(sb, p, detail, SYNC_FULL, evs, entries);
      released += detail.released.length;
    } catch (e) {
      // 1プロジェクトの失敗で全体を止めない（接続が切れている組織などがあり得る）
      detail.error = String((e as Error)?.message ?? e).slice(0, 200);
      console.error("[github sync-released]", p.id, detail.error);
    }

    if (detail.released.length || detail.error || detail.deployHold || detail.deployState === "behind") {
      details.push(detail);
    }
  }

  // ③ PR不要のチケットは、リリース日が来たらクローズにする（KAIZEN2611-006）。
  //    GitHub 連携の有無に関係なく回すので、上のプロジェクトの繰り返しとは別に行う。
  //    失敗しても PR のマージによる反映（①②）の結果は返す
  let waivedReleased: { wbs: string; title: string }[] = [];
  try {
    waivedReleased = await closeWaivedReleases(sb, orgId);
  } catch (e) {
    console.error("[github sync-released] waived", (e as Error)?.message);
  }

  return res.status(200).json({ ok: true, released: released + waivedReleased.length, behind, details, waivedReleased });
}

/** 日本時間の今日（"2026-11-18"）。UTC の日付で比べると、日本時間の 0:00〜8:59 に1日ずれるため */
function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

/** 親チケットのマイルストーンの列（useProject.ts の MILESTONE_ORDER と同じ順） */
const WAIVED_MILESTONE_COLUMNS = [
  "started_at", "review_requested_at", "review_approved_at", "stg_completed_at", "uat_completed_at", "released_at",
] as const;

/**
 * PR不要・リリース待ち・リリース日が日本時間の今日以前の親チケットをクローズにする（KAIZEN2611-006）。
 *
 * PR不要のチケットはPRが紐付いていないので、上の syncProjectReleases（マージ済みのPRで進める）では進まない。
 * 本番反映の確認（deploy_check_mode = gate）の対象にもしない（確かめるマージコミットが無いため）。
 * リリース日が「未定」のものは進めない。
 * 更新は画面からクローズにしたときと同じ（status・progress・まだ空のマイルストーンを今の時刻で埋める）にし、
 * コメント欄に理由つきの履歴を残す。
 *
 * @param orgId 画面からの手動実行ではその組織だけ。定期実行（null）は全組織
 */
async function closeWaivedReleases(sb: SupabaseClient, orgId: string | null): Promise<{ wbs: string; title: string }[]> {
  const today = todayJst();

  let sprintIds: string[] | null = null;
  if (orgId) {
    const { data: projects, error: projectsError } = await sb.from("projects").select("id").eq("organization_id", orgId);
    if (projectsError) throw new Error(projectsError.message);
    const projectIds = (projects ?? []).map(p => (p as any).id as string);
    if (!projectIds.length) return [];
    const { data: sprints, error: sprintsError } = await sb.from("sprints").select("id").in("project_id", projectIds);
    if (sprintsError) throw new Error(sprintsError.message);
    sprintIds = (sprints ?? []).map(s => (s as any).id as string);
    if (!sprintIds.length) return [];
  }

  let q = sb.from("sprint_tickets")
    .select(`id, wbs, title, release_date, ${WAIVED_MILESTONE_COLUMNS.join(", ")}`)
    .eq("status", "waiting-release")
    .eq("pr_link_waived", true)
    .is("parent_id", null)
    .eq("is_release_date_undecided", false)
    .not("release_date", "is", null)
    .lte("release_date", today);
  if (sprintIds) q = q.in("sprint_id", sprintIds);
  const { data: tickets, error } = await q.order("id", { ascending: true }).limit(500);
  if (error) throw new Error(error.message);
  if (!tickets?.length) return [];

  const now = new Date().toISOString();
  const closed: { id: string; wbs: string; title: string; releaseDate: string }[] = [];
  for (const t of tickets as any[]) {
    const patch: Record<string, unknown> = { status: "released", progress: 100 };
    for (const c of WAIVED_MILESTONE_COLUMNS) if (!t[c]) patch[c] = now;
    // 条件に status を残す。判定中に人が別のステータスへ動かしていたら上書きしない
    const { data: updated, error: updateError } = await sb.from("sprint_tickets")
      .update(patch).eq("id", t.id).eq("status", "waiting-release").select("id");
    if (updateError) {
      console.error("[github sync-released] waived", t.wbs, updateError.message);
      continue;
    }
    if (updated?.length) closed.push({ id: t.id, wbs: t.wbs ?? "", title: t.title ?? "", releaseDate: String(t.release_date) });
  }
  if (!closed.length) return [];

  // コメント欄の履歴。ステータスは変わっているので、履歴の失敗で全体を落とさない
  const { error: commentError } = await sb.from("ticket_comments").insert(closed.map(c => ({
    id: `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ticket_id: c.id, user_name: "システム",
    content: `<p>PR不要・リリース日（${c.releaseDate.slice(5).replace("-", "/")}）到来のためクローズにしました</p>`,
    ticket_status: "released", comment_type: "status_change", images: [],
  })));
  if (commentError) console.error("[github sync-released] waived history", commentError.message);

  return closed.map(c => ({ wbs: c.wbs, title: c.title }));
}

/**
 * 層B: 「本番に反映されたか」で前へ進めてよいかを決める材料を用意する。
 *
 * mode が gate のときだけ効く。返すのは
 *   hold    … 反映を確認できていない理由（入っていたら1件も進めない）
 *   pending … まだ本番に入っていないマージコミット
 *
 * ★ 保存済みの観測結果で済ませない ★
 *   マージ直後にも呼ばれる経路（syncReleasesNow）があるため、数分前の
 *   「本番は最新」をそのまま使うと、たった今マージしたぶんまで反映済みと判定してしまう。
 *   定期実行からは直前の観測結果を pre で渡して二度手間を避ける。
 */
async function deployGateFor(
  sb: SupabaseClient, project: any, pre?: DeployEval,
): Promise<{ pending: Set<string>; hold: string } | null> {
  if (deployMode(project?.deploy_check_mode) !== "gate") return null;
  if (!String(project?.deploy_check_url ?? "").trim()) {
    return { pending: new Set(), hold: "本番反映の確認先URLが未設定のため、リリース済みにできません。" };
  }

  const ev = pre ?? await runDeployCheck(sb, project, { notify: false });

  if (ev.state === "in-sync") return { pending: new Set(), hold: "" };
  if (ev.state === "behind") {
    // compare が返すコミットは最大250件。それを超えると未反映の一覧が欠け、
    // 「入っていないのに入っている」と誤判定する。数が合わないときは進めない
    if (ev.behindBy > ev.pendingShas.length) {
      return { pending: new Set(), hold: `未反映が${ev.behindBy}コミットあり、内訳を取り切れないため保留しています。` };
    }
    return { pending: new Set(ev.pendingShas), hold: "" };
  }
  // unreachable / unknown / error / not-configured。
  // 確認できないまま「リリース済み」にすると、確認する仕組みを入れた意味が無くなる
  return { pending: new Set(), hold: ev.message || "本番への反映を確認できないため保留しています。" };
}

/** 1つのリポジトリでの、チケットごとの判定（KAIZEN202612-013-4） */
interface RepoReleaseVerdict {
  /** リリース済みにしてはいけない（開いているPR・状態を確認できないPR・本番へ未反映のマージ） */
  block: boolean;
  /** 本番のブランチへマージ済みのPR */
  merged: PrState[];
  /** 走査で見つけた、まだ紐付いていないマージ済みのPR。リリース済みにしたときだけ紐付けとして残す */
  newLinks: Record<string, unknown>[];
}

/**
 * 1つのリポジトリのPRで、リリース待ちのチケットごとの判定を作る。
 * このリポジトリにPRが無いチケット・閉じただけのPRしか無いチケットは、結果に入れない（判定に使わない）。
 *
 * gate … このリポジトリの層B（deployGateFor）。null なら本番反映を確かめない（モードが off / warn）。
 *        hold が入っていたら、このリポジトリにマージ済みのPRがあるチケットはすべて見送る。
 */
async function evaluateRepoReleases(
  sb: SupabaseClient, project: any, entry: RepoEntry, tickets: any[], hasRepo: boolean,
  depth: ReleaseSyncDepth, gate: { pending: Set<string>; hold: string } | null,
): Promise<Map<string, RepoReleaseVerdict>> {
  const repo = entry.repo;
  const installationId = await getInstallationId(sb, project.organization_id, repo);
  const token = await installationToken(installationId);

  const ticketIds = tickets.map(t => (t as any).id);
  // このリポジトリのPRの紐付けだけを見る（別のリポジトリの同じ番号と混ぜない。KAIZEN202612-013）
  let linksQ = sb.from("ticket_github_links").select("ticket_id, number")
    .eq("project_id", project.id).eq("kind", "pull").in("ticket_id", ticketIds);
  if (hasRepo) linksQ = linksQ.eq("repo", repo);
  const { data: links } = ticketIds.length ? await linksQ : { data: [] as any[] };

  // ① 更新の新しい順にPRを遡り、WBS番号で突き合わせる。
  //    紐付けが1件も無いチケットはここで拾う（マージ済みPRは open の一覧に出ないため）。
  //    リリース待ちのチケットが全て見つかった時点で打ち切る
  const prState = new Map<number, PrState>();
  const byWbs = new Map<string, number[]>();
  const unmatched = new Set(
    tickets.map(t => String((t as any).wbs ?? "").toUpperCase()).filter(Boolean),
  );
  let repoInfo: any = null;

  for (let page = 1; page <= depth.pages; page++) {
    // リポジトリの情報の確認（1ページ目のときだけ）は走査と同時に投げて往復を増やさない
    const [info, chunk] = await Promise.all([
      page === 1 ? gh(token, `/repos/${repo}`).catch(() => null) : Promise.resolve(repoInfo),
      gh(token, `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`)
        .catch(() => []),
    ]);
    repoInfo = info;

    const list: any[] = Array.isArray(chunk) ? chunk : [];
    for (const p of list) {
      const st = toPrState(p);
      if (!st.number) continue;
      prState.set(st.number, st);
      for (const w of detectWbs(p?.head?.ref ?? "", p?.title ?? "").list) {
        byWbs.set(w, [...(byWbs.get(w) ?? []), st.number]);
        unmatched.delete(w);
      }
    }
    if (list.length < 100) break;
    if (!unmatched.size) break;
  }

  // 「マージ済み」と数えるのは、本番のブランチに入ったものだけ（ENHA2-061-2）。
  // GitHub のデプロイの記録から決め、分からないリポジトリは今までどおり既定ブランチ。
  // 確かめられなかったときは例外になり、この回はこのプロジェクトのチケットを進めない
  const { branch: releaseBranch, pending } = await prodBranchOf(sb, token, project.id, repo, repoInfo?.default_branch
    || (entry.isMain ? project.github_default_branch : entry.defaultBranch) || "main");

  // ② 明示的に紐付いているのに走査範囲の外だったPRは、番号を指定して引き直す。
  //    存在しない番号（手で紐付けを間違えた等）は判定から外す。ここで「状態不明」の
  //    まま残すと、そのチケットが永久にリリース待ちから動かなくなるため
  const gone = new Set<number>();
  const missing = Array.from(new Set((links ?? []).map(l => Number((l as any).number))))
    .filter(n => Number.isInteger(n) && n > 0 && !prState.has(n))
    .slice(0, depth.lookups);
  for (let i = 0; i < missing.length; i += LOOKUP_CHUNK) {
    await Promise.all(missing.slice(i, i + LOOKUP_CHUNK).map(async n => {
      try {
        prState.set(n, toPrState(await gh(token, `/repos/${repo}/pulls/${n}`)));
      } catch (e) {
        if (e instanceof GithubError && e.status === 404) gone.add(n);
        // それ以外（レート制限・一時的な失敗）は状態不明のまま次回に持ち越す
      }
    }));
  }

  const out = new Map<string, RepoReleaseVerdict>();
  const blocked: RepoReleaseVerdict = { block: true, merged: [], newLinks: [] };

  for (const t of tickets as any[]) {
    const wbs = String(t.wbs ?? "").toUpperCase();
    const linked = (links ?? [])
      .filter(l => (l as any).ticket_id === t.id).map(l => Number((l as any).number));
    const numbers = Array.from(new Set([...linked, ...(wbs ? byWbs.get(wbs) ?? [] : [])]))
      .filter(n => !gone.has(n));
    if (!numbers.length) continue;

    const states = numbers.map(n => prState.get(n));
    // 1つでも状態を確認できなかったら見送る（誤って完了扱いにしない）
    if (states.some(s => !s)) { out.set(t.id, blocked); continue; }
    // まだ開いているPRがあるなら作業の途中とみなして触らない
    if (states.some(s => s!.open)) { out.set(t.id, blocked); continue; }

    // マージされずに閉じただけのPR（取り下げ・作り直し）は判定から外す。
    // 1件でも本番のブランチへ入っていればリリース済みとして良い
    const merged = (states as PrState[]).filter(s => s.merged && s.base === releaseBranch);
    if (!merged.length) continue;
    // 本番のブランチを変えたあと、その内容はまだ公開されていない（ENHA2-063-4）。
    // 層B があれば、実際に公開されているコミットと突き合わせて決める
    if (pending && !gate) { out.set(t.id, blocked); continue; }

    // マージ済みでも、そのマージコミットがまだ本番に入っていなければ進めない（層B）。
    // マージコミットが分からないものも「確認できていない」として見送る。
    // このリポジトリの確認が保留（hold）なら、マージ済みのPRがあるチケットはすべて見送る
    if (gate) {
      const notDeployed = !!gate.hold || merged.some(m => !m.mergeCommitSha || gate.pending.has(m.mergeCommitSha));
      if (notDeployed) { out.set(t.id, blocked); continue; }
    }

    // 走査で見つけた分は紐付けとしても残す（チケットから辿れるようにするため）
    const newLinks = merged.filter(m => !linked.includes(m.number)).map(m => withLinkRepo(hasRepo, {
      project_id: project.id,
      ticket_id: t.id,
      kind: "pull",
      number: m.number,
      title: m.title,
      state: "merged",
      url: m.url,
      auto_linked: true,
      auto_reason: m.reason,
    } as Record<string, unknown>, repo));
    out.set(t.id, { block: false, merged, newLinks });
  }
  return out;
}

async function syncProjectReleases(
  sb: SupabaseClient, project: any, detail: ReleaseSyncDetail, depth: ReleaseSyncDepth,
  /** 直前に観測済みなら渡す（キーは小文字のリポジトリ名）。同じ確認を二度走らせないため */
  preDeploy?: Map<string, DeployEval>,
  /** 読み込み済みなら、プロジェクトのリポジトリの一覧を渡す */
  reposIn?: RepoEntry[],
) {
  const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", project.id);
  const sprintIds = (sprints ?? []).map(s => (s as any).id);
  if (!sprintIds.length) return;

  // 前へ進めるのは「リリース待ち」からだけ。他のステータスには一切触らない
  const { data: tickets } = await sb
    .from("sprint_tickets").select("id, wbs, title")
    .in("sprint_id", sprintIds).eq("status", "waiting-release");
  // 対象が無ければ GitHub は一切叩かない（PR一覧の表示のたびに呼ばれるため）
  if (!tickets?.length) return;

  // 見るのは、プロジェクトに登録したすべてのリポジトリ（KAIZEN202612-013-4）。
  // 紐付けに repo 列が無い環境（SQL 未適用）では、別のリポジトリの同じ番号を見分けられないので
  // メインだけを見る（今までと同じ）
  const hasRepo = await hasLinkRepoColumn(sb);
  const all = reposIn ?? await loadProjectRepos(sb, project);
  const entries = hasRepo ? all : all.filter(e => e.isMain).slice(0, 1);
  if (!entries.length) return;
  const multi = entries.length > 1;

  // 層B: リポジトリごとに、本番へ反映されたことを確認できるまで「リリース済み」にしない。
  // モードが off（と warn）のリポジトリは確かめない（gate は null）
  const gates = new Map<string, { pending: Set<string>; hold: string } | null>();
  for (const e of entries) {
    gates.set(e.repo, await deployGateFor(sb, deployViewFor(project, e, multi), preDeploy?.get(e.repo.toLowerCase())));
  }
  const held = entries.filter(e => gates.get(e.repo)?.hold);
  if (held.length) {
    detail.deployHold = held
      .map(e => multi ? `${repoDisplayLabel(e)}: ${gates.get(e.repo)!.hold}` : gates.get(e.repo)!.hold)
      .join(" / ");
  }
  // すべてのリポジトリが保留なら、この回は1件も進めない（GitHub も叩かない。今までと同じ）。
  // 一部だけなら、保留のリポジトリにマージ済みのPRがあるチケットだけを見送る（evaluateRepoReleases）
  if (held.length === entries.length) return;

  // リポジトリごとの判定を、チケットごとにまとめる
  const verdicts = new Map<string, { block: boolean; merged: { repo: string; st: PrState }[]; newLinks: Record<string, unknown>[] }>();
  for (const e of entries) {
    const byTicket = await evaluateRepoReleases(sb, project, e, tickets as any[], hasRepo, depth, gates.get(e.repo) ?? null);
    for (const [id, v] of byTicket) {
      const cur = verdicts.get(id) ?? { block: false, merged: [], newLinks: [] };
      cur.block = cur.block || v.block;
      cur.merged.push(...v.merged.map(st => ({ repo: e.repo, st })));
      cur.newLinks.push(...v.newLinks);
      verdicts.set(id, cur);
    }
  }

  // マージ済みのPRがあり、そのリポジトリすべてで見送る理由が無いチケットだけを進める
  const targets: { id: string; wbs: string; title: string; pulls: { repo: string; number: number }[] }[] = [];
  const newLinks: Record<string, unknown>[] = [];
  for (const t of tickets as any[]) {
    const v = verdicts.get(t.id);
    if (!v || v.block || !v.merged.length) continue;
    targets.push({
      id: t.id, wbs: t.wbs ?? "", title: t.title ?? "",
      pulls: v.merged
        .map(m => ({ repo: m.repo, number: m.st.number }))
        .sort((a, b) => a.repo.localeCompare(b.repo) || a.number - b.number),
    });
    newLinks.push(...v.newLinks);
  }
  if (!targets.length) return;

  // 更新内容はリリースノートの一括リリースと同じにそろえる。
  // 条件に status を残しているのは、判定中に人が別のステータスへ動かしていた場合に
  // 上書きしないため。
  const { error } = await sb.from("sprint_tickets")
    .update({ status: "released", progress: 100 })
    .in("id", targets.map(t => t.id))
    .eq("status", "waiting-release");
  if (error) throw new Error(error.message);

  if (newLinks.length) {
    await sb.from("ticket_github_links")
      .upsert(newLinks, { onConflict: linkConflict(hasRepo) });
  }

  // 一覧の表示に使う紐付けの状態も合わせておく（リポジトリごと）
  for (const e of entries) {
    const numbers = Array.from(new Set(targets.flatMap(t => t.pulls.filter(p => p.repo === e.repo).map(p => p.number))));
    if (numbers.length) await markLinksMerged(sb, project.id, e.repo, numbers);
  }

  // リポジトリが2本以上なら、どのリポジトリのPRかを添える（例「フロント#12」）
  const labelOf = new Map(entries.map(e => [e.repo, repoDisplayLabel(e)]));
  const pullText = (p: { repo: string; number: number }) => multi ? `${labelOf.get(p.repo) ?? p.repo}#${p.number}` : `#${p.number}`;
  await sb.from("github_action_logs").insert(targets.map(t => ({
    project_id: project.id,
    actor_id: SYSTEM_ACTOR_ID,
    actor_name: "システム（PRマージによる自動反映）",
    action: "auto_release",
    repo: t.pulls[0]?.repo ?? project.github_repo_full_name,
    pr_number: t.pulls[0]?.number ?? null,
    result: "ok",
    detail: `${t.wbs} ${t.title} / PR ${t.pulls.map(pullText).join(", ")}`.slice(0, 500),
  })));

  detail.released = targets.map(t => ({ wbs: t.wbs, title: t.title, pulls: t.pulls.map(p => p.number) }));
}

/**
 * 1プロジェクトだけその場で反映する。マージ直後とPR一覧の表示時に呼ぶ。
 *
 * 定期実行だけに任せると、Cron の設定漏れやプランの実行間隔の制約で
 * 「マージしたのにリリース待ちのまま」になるため、人がGitHubを触った
 * タイミングでも必ず1回は走らせる。表示や操作の本筋は止めない。
 *
 * 表示を待たせる経路なので走査は1ページ（＝直近100PR）まで。
 * リリース待ちのチケットが1件も無ければ GitHub は一切叩かない。
 */
async function syncReleasesNow(sb: SupabaseClient, projectId: string) {
  try {
    const { data: project } = await sb.from("projects")
      .select(DEPLOY_PROJECT_COLUMNS)
      .eq("id", projectId).maybeSingle();
    if (!project || !(project as any).github_repo_full_name) return;
    await syncProjectReleases(sb, project, {
      projectId, projectName: (project as any).name ?? "", released: [],
    }, SYNC_INTERACTIVE);
  } catch (e) {
    console.error("[github sync-released] immediate", projectId, (e as Error)?.message);
  }
}

// ── Webhook ──────────────────────────────────────────────────
//
// PRが作られた／閉じられた瞬間に紐付けとリリース反映を走らせる。
// これが動いていれば、定期実行やGitHubタブを開く操作を待たずに反映される。
//
// GitHub App 側の設定（Webhook URL と Secret、Pull requests の購読）が必要。
// 未設定でも他の経路（定期実行・マージ直後・PR一覧の表示）で反映されるので、
// この受け口が無くても機能は成立する。

/** 反応するイベント。synchronize（push のたび）等は紐付けに影響しないので無視する */
const WEBHOOK_ACTIONS = new Set([
  "opened", "reopened", "edited", "closed", "ready_for_review", "converted_to_draft",
]);

/**
 * 生のリクエストボディを取り出す。
 *
 * 署名は「GitHubが送ってきたバイト列そのもの」に対して計算されているため、
 * 一度 JSON にしたものを stringify し直すと（エスケープの流儀が違って）一致しない。
 * 実行環境が先にボディを読んでしまっている場合は空文字を返し、呼び出し側で
 * 「署名を検証できなかった」として扱う。
 */
async function readRawBody(req: any): Promise<string> {
  // req.body に触れる前にストリームを試す。実装によっては body を参照した時点で
  // 解析が走り、生のバイト列を取り直せなくなるため順番が重要
  try {
    if (!req.readableEnded) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      if (chunks.length) return Buffer.concat(chunks).toString("utf8");
    }
  } catch {
    // 読めなければ下の fallback へ
  }
  if (typeof req.body === "string") return req.body;
  if (Buffer.isBuffer(req.body)) return req.body.toString("utf8");
  return "";
}

type SignatureResult = "ok" | "invalid" | "unverifiable";

function verifyWebhookSignature(raw: string, header: unknown): SignatureResult {
  const secret = process.env.GITHUB_WEBHOOK_SECRET;
  if (!secret) return "unverifiable";
  if (!raw) return "unverifiable";

  const sent = String(header ?? "");
  if (!sent.startsWith("sha256=")) return "invalid";
  const expect = "sha256=" + crypto.createHmac("sha256", secret).update(raw).digest("hex");
  if (sent.length !== expect.length) return "invalid";
  return crypto.timingSafeEqual(Buffer.from(sent), Buffer.from(expect)) ? "ok" : "invalid";
}

async function githubWebhook(sb: SupabaseClient, req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const event = String(req.headers?.["x-github-event"] ?? "");
  if (event === "ping") return res.status(200).json({ ok: true });
  if (event !== "pull_request") return res.status(200).json({ ok: true, skipped: event || "unknown" });

  const raw = await readRawBody(req);
  const payload = raw ? (() => { try { return JSON.parse(raw); } catch { return null; } })() : parseBody(req);
  if (!payload) return res.status(400).json({ error: "payload を解釈できませんでした" });

  const signature = verifyWebhookSignature(raw, req.headers?.["x-hub-signature-256"]);
  if (signature === "invalid") return res.status(401).json({ error: "署名が一致しません" });
  if (signature === "unverifiable") {
    // 署名を確かめられない場合も、payload の中身は一切信用しない。
    // 使うのは「どのリポジトリの何番か」だけで、状態は必ず GitHub から引き直すため、
    // 偽の通知を受けても間違ったステータス更新にはならない
    console.warn("[github webhook] 署名を検証できなかった（GITHUB_WEBHOOK_SECRET 未設定か、生ボディを取得できず）");
  }

  const action = String(payload?.action ?? "");
  if (!WEBHOOK_ACTIONS.has(action)) return res.status(200).json({ ok: true, skipped: action });

  const repo = String(payload?.repository?.full_name ?? "");
  const number = Number(payload?.pull_request?.number ?? 0);
  if (!repo || !Number.isInteger(number) || number <= 0) {
    return res.status(200).json({ ok: true, skipped: "対象を特定できませんでした" });
  }

  const projects = await projectsForRepo(sb, repo);
  if (!projects.length) return res.status(200).json({ ok: true, skipped: "未接続のリポジトリ" });

  for (const { project: p, repo: registered } of projects) {
    try {
      await applyPullRequestEvent(sb, p, registered, number, action);
    } catch (e) {
      // 1プロジェクトの失敗で他を止めない。GitHub には受領を返す
      console.error("[github webhook]", p.id, (e as Error)?.message);
    }
  }
  return res.status(200).json({ ok: true, projects: projects.length });
}

/**
 * そのリポジトリを登録しているプロジェクト（GitHub連携を有効にしているもの）。
 * project_github_repos に登録したもの（2本目以降のリポジトリ）と、メインの写しの
 * projects.github_repo_full_name の両方から探す（KAIZEN202612-013）。
 * repo … プロジェクトに登録されている綴りのリポジトリ名
 */
async function projectsForRepo(sb: SupabaseClient, repo: string): Promise<{ project: any; repo: string }[]> {
  const found = new Map<string, string>();
  const { data: rows, error } = await sb.from("project_github_repos")
    .select("project_id, repo_full_name").eq("repo_full_name", repo);
  if (!error) for (const r of (rows ?? []) as any[]) found.set(String(r.project_id), String(r.repo_full_name));
  const { data: legacy } = await sb.from("projects").select("id, github_repo_full_name")
    .eq("github_repo_full_name", repo);
  for (const p of (legacy ?? []) as any[]) if (!found.has(String(p.id))) found.set(String(p.id), String(p.github_repo_full_name));
  if (!found.size) return [];

  const { data: projects } = await sb.from("projects")
    .select(DEPLOY_PROJECT_COLUMNS)
    .in("id", Array.from(found.keys())).eq("github_enabled", true)
    .order("id", { ascending: true });
  return ((projects ?? []) as any[]).map(p => ({ project: p, repo: found.get(String(p.id))! }));
}

/** 通知されたPRを GitHub から引き直し、紐付けとリリース反映を行う */
async function applyPullRequestEvent(sb: SupabaseClient, project: any, repo: string, number: number, action: string) {
  const installationId = await getInstallationId(sb, project.organization_id, repo);
  const token = await installationToken(installationId);
  // payload を信用せず必ず引き直す。ここが偽の通知に対する歯止めになっている
  const pr = await gh(token, `/repos/${repo}/pulls/${number}`);
  if (!pr?.number) return;

  await autoLink(sb, project.id, repo, [mapPull(pr)]);
  // 開いているブランチ管理の画面に、読み直すよう知らせる（ENHA2-061-7）
  if (await flowReady(sb)) await touchFlow(sb, project.id, repo);
  // マージされた知らせのときだけ進める。前にマージしたPRの題名を直しただけで、戻したチケットがまた進むのを防ぐ
  if (action === "closed" && pr.merged_at) {
    await afterFlowMerges(sb, token, {
      id: project.id, organizationId: project.organization_id ?? null, defaultBranch: project.github_default_branch ?? "",
    }, repo, [number], { actor: "システム" });
  }
  await syncProjectReleases(sb, project, {
    projectId: project.id, projectName: project.name ?? "", released: [],
  }, SYNC_INTERACTIVE);
}

// ── インストール ─────────────────────────────────────────────
/**
 * state は「どのDev Ticket組織の接続か」を GitHub 経由で持ち回るために使う。
 * 改ざんされると別組織に接続情報を書き込めてしまうため HMAC で署名する。
 */
function signState(orgId: string, userId: string, projectId: string): string {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  // p … 接続を始めたプロジェクト。終わったら、そのプロジェクトの設定へ戻す（KAIZEN202612-049）
  const payload = Buffer.from(JSON.stringify({ o: orgId, u: userId, t: Date.now(), ...(projectId ? { p: projectId } : {}) })).toString("base64url");
  const sig = crypto.createHmac("sha256", `dev-ticket:github-state:${secret}`).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

function verifyState(state: string): { orgId: string; userId: string; projectId: string } | null {
  const [payload, sig] = String(state).split(".");
  if (!payload || !sig) return null;
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY || "";
  const expect = crypto.createHmac("sha256", `dev-ticket:github-state:${secret}`).update(payload).digest("base64url");
  if (sig.length !== expect.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expect))) return null;
  try {
    const json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    // 30分で失効させる（放置されたタブからの着地を防ぐ）
    if (Date.now() - Number(json.t) > 30 * 60_000) return null;
    return { orgId: String(json.o ?? ""), userId: String(json.u ?? ""), projectId: String(json.p ?? "") };
  } catch { return null; }
}

/**
 * インストール先URLを組み立てて返す（リダイレクトはブラウザ側で行う）。
 * サーバーが 302 する形にすると、アクセストークンをクエリに載せる必要が出て
 * URL やアクセスログに残ってしまうため、JSON で返している。
 */
/**
 * 対象組織の決定。owner は組織セレクタで他組織も扱えるので、明示された orgId を許す。
 * それ以外は自分の組織に固定する（クエリを差し替えても他組織は触れない）。
 */
function targetOrgId(caller: Caller, req: any): string {
  const requested = String(req.query?.orgId ?? "");
  if (requested && caller.role === "owner") return requested;
  return String(caller.organizationId ?? "");
}

/** 組織の接続の設定を書き換えてよい人か（画面側の canAccessAdminSettings と同じ判定） */
async function requireOrgAdmin(sb: SupabaseClient, caller: Caller) {
  if (caller.role === "owner" || caller.role === "admin") return;
  const { data } = await sb.from("roles").select("base_permissions").eq("name", caller.role).maybeSingle();
  if ((data?.base_permissions as any)?.canAccessAdminSettings === true) return;
  throw new HttpError(403, "接続の設定を変更する権限がありません。");
}

async function installStart(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  await requireOrgAdmin(sb, caller);
  if (!appConfigured()) throw new HttpError(500, "GitHub App がサーバーに設定されていません。");
  const orgId = targetOrgId(caller, req);
  if (!orgId) throw new HttpError(400, "組織が特定できません。");

  const state = signState(orgId, caller.id, String(req.query?.projectId ?? "").slice(0, 100));
  const url = `https://github.com/apps/${encodeURIComponent(process.env.GITHUB_APP_SLUG!)}/installations/new`
    + `?state=${encodeURIComponent(state)}`;
  return res.status(200).json({ url });
}

async function installCallback(req: any, res: any) {
  let path = PROJECTS_PATH;
  const back = (params: Record<string, string>) => res.redirect(302, `${publicUrl()}${withResult(path, params)}`);
  const fail = (message: string) => back({ github: "error", message });

  let sb: SupabaseClient;
  try { sb = admin(); } catch { return fail("サーバー設定エラーが発生しました"); }

  const { installation_id: installationId, state, setup_action: setupAction } = req.query ?? {};
  // 「リポジトリを追加・変更」→ Save で戻ってきた場合（Redirect on update）、
  // この着地は Dev Ticket 側の接続ボタンを経由していないので state が付かない。
  // 接続済みのインストールなら、これは新規接続ではなく更新なので正常系として扱う。
  const parsed = verifyState(String(state ?? ""));
  // 戻り先は、接続を始めたプロジェクトの設定の「GitHub」。分からなければプロジェクト管理（KAIZEN202612-049）
  if (parsed?.projectId) {
    path = await projectSettingsPath(sb, parsed.projectId, "github", parsed.orgId).catch(() => PROJECTS_PATH);
  }

  if (!installationId) return fail("インストールがキャンセルされました");
  if (!appConfigured()) return fail("サーバーに GitHub App が設定されていません（GITHUB_APP_ID / GITHUB_APP_SLUG / GITHUB_APP_PRIVATE_KEY）");

  let orgId = parsed?.orgId ?? "";
  const connectedBy = parsed?.userId ?? null;

  // 同じインストールの行が既にあるかどうかで「新規接続」と「更新」を分ける。
  // state の有無では分けられない。2つ目のアカウントを足すときも、既に接続済みの
  // アカウントで「リポジトリを追加・変更」を押したときも、どちらも state 付きで戻るため。
  const { data: existing } = await sb
    .from("github_installations")
    .select("organization_id, connected_by")
    .eq("installation_id", String(installationId))
    .order("organization_id", { ascending: true })
    .limit(1);
  const hit = (existing ?? [])[0] as any;

  if (!orgId && hit) orgId = String(hit.organization_id);
  const isUpdate = !!hit && String(hit.organization_id) === orgId;

  if (!orgId) {
    return fail("接続情報が確認できませんでした。Dev Ticket の「GitHubに接続する」からやり直してください");
  }

  // 失敗の原因を切り分けられるよう、段階ごとに文言を分ける。
  // まとめて catch すると「保存に失敗」としか出せず、GitHub側の認証エラーなのか
  // DB側のエラーなのかが管理者に分からない。
  const brief = (e: unknown) => String((e as Error)?.message ?? e).slice(0, 300);

  // ① インストール先のアカウント情報（App自身のJWTでしか引けない）
  let account: any;
  try {
    account = await gh(appJwt(), `/app/installations/${installationId}`);
  } catch (e) {
    console.error("[github install-callback] app auth failed:", brief(e));
    return fail(`GitHubの認証に失敗しました。App ID と秘密鍵の設定をご確認ください / ${brief(e)}`);
  }

  // ② installation token（ここが通れば以後のAPI呼び出しも通る）
  let token: string;
  try {
    token = await installationToken(String(installationId));
  } catch (e) {
    console.error("[github install-callback] installation token failed:", brief(e));
    return fail(`インストールのトークンを取得できませんでした / ${brief(e)}`);
  }

  // ③ リポジトリ数は表示用なので、取れなくても接続自体は成立させる
  let repoCount = 0;
  try {
    const info = await gh(token, "/installation/repositories?per_page=1");
    repoCount = info?.total_count ?? 0;
  } catch (e) {
    console.error("[github install-callback] repo count failed (非致命):", brief(e));
  }

  // ④ 保存。supabase-js は例外を投げず error を返すので、必ず中身を見る。
  // 更新（リポジトリの追加・変更）のときは、最初に接続した人と日時を上書きしない。
  const row: Record<string, unknown> = {
    organization_id: orgId,
    installation_id: String(installationId),
    account_login: account?.account?.login ?? "",
    account_type: account?.account?.type ?? "",
    repo_selection: account?.repository_selection ?? "",
    revoked_at: null,
  };
  if (!isUpdate) {
    row.connected_by = connectedBy;
    row.connected_at = new Date().toISOString();
  }

  const { error: dbError } = await sb
    // 1組織に複数アカウントを持てるので、既存行の置き換えではなく
    // (組織 × インストール) 単位の upsert にする（BRU14-014）
    .from("github_installations").upsert(row, { onConflict: "organization_id,installation_id" });

  if (dbError) {
    console.error("[github install-callback] db upsert failed:", dbError.message);
    return fail(`接続情報の保存に失敗しました / ${dbError.message.slice(0, 300)}`);
  }

  const kind = isUpdate ? "updated" : "success";
  return back({ github: kind, repos: String(repoCount), action: String(setupAction ?? "install") });
}

// ── 参照系 ───────────────────────────────────────────────────
async function handleStatus(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const orgId = targetOrgId(caller, req);
  const base = {
    appConfigured: appConfigured(),
    visibility: visibility(),
    // App の資格情報が実際に GitHub に通るか。通らないまま接続に進むと
    // コールバックで初めて失敗して原因が分からなくなるため、ここで先に確かめる。
    appAuthOk: false,
    appAuthError: null as string | null,
    /** 鍵が読めないときの切り分け用。値そのものは含めない */
    appKeyShape: null as string | null,
    appSlugMismatch: null as string | null,
    /**
     * GitHub 側にインストール済みだが、どの組織にも記録されていないもの。
     * コールバックが失敗したときに「GitHubには入っているのにDev Ticketは未接続」で
     * 詰まるため、そこから復旧するための候補。
     */
    unclaimedInstallations: [] as { id: string; accountLogin: string; accountType: string; repoSelection: string }[],
    /**
     * インストールに足りていない権限。空でなければ、その操作は必ず失敗する。
     * 実行して初めて分かる状態にしないため、接続状態と並べてここで出す。
     */
    missingPermissions: [] as MissingPermission[],
    /**
     * 不足がどちら側にあるか。
     *   "app"     … App の設定そのもの（承認では直らない）
     *   "install" … 宣言は足りていて、インストールの承認がまだ
     * 直しに行く画面が違うため、まとめずに分けて持つ。
     */
    permissionScope: null as "app" | "install" | null,
    /**
     * 無くても動くが、あるとデプロイの事故を検知できる権限（Commit statuses / Deployments）。
     * 不足していても操作は失敗しないので、missingPermissions とは分けて弱く案内する。
     */
    optionalMissingPermissions: [] as MissingPermission[],
    /** App の権限設定ページ。所有者だけが開ける */
    appPermissionsUrl: appPermissionsUrl(),
    installed: false,
    revoked: false,
    accountLogin: null as string | null,
    accountType: null as string | null,
    repoSelection: null as string | null,
    connectedAt: null as string | null,
    connectedByName: null as string | null,
    repoCount: null as number | null,
    manageUrl: null as string | null,
  };
  if (!base.appConfigured) return res.status(200).json(base);

  // GET /app は App 自身のJWTでのみ通る。App ID と秘密鍵の組み合わせの検証になる。
  try {
    const app = await gh(appJwt(), "/app");
    base.appAuthOk = true;
    // ここで引いた宣言を権限判定でも使う（同じ画面で /app を二度叩かない）
    appPermsCache = { perms: (app?.permissions as Record<string, string> | undefined) ?? null, at: Date.now() };
    const expected = process.env.GITHUB_APP_SLUG;
    if (app?.slug && expected && app.slug !== expected) {
      base.appSlugMismatch = `GITHUB_APP_SLUG は「${expected}」ですが、この App の実際のスラッグは「${app.slug}」です`;
    }
  } catch (e) {
    base.appAuthError = String((e as Error)?.message ?? e).slice(0, 300);
    try { base.appKeyShape = privateKeyShape(); } catch { /* 形の説明で落ちても本題ではないので握る */ }
  }

  const rows = await listInstallations(sb, orgId);

  // 未取り込みの候補は、接続済みでも出す。
  // 2つ目以降のアカウントを足すときにも同じ復旧経路が要るため（BRU14-014）
  base.unclaimedInstallations = await listUnclaimedInstallations(sb);
  if (!rows.length) return res.status(200).json(base);

  // 接続した人の名前は、アカウントごとに1往復せずまとめて引く
  const byUser = new Map<string, string>();
  const userIds = Array.from(new Set(rows.map(r => r.connected_by).filter(Boolean))) as string[];
  if (userIds.length) {
    const { data: ps } = await sb.from("profiles").select("id, name").in("id", userIds);
    for (const p of (ps ?? []) as any[]) byUser.set(String(p.id), (p.name as string | null) ?? "");
  }

  // トークンが通るかで「GitHub側で消されていないか」をアカウントごとに判定する
  const installations = await Promise.all(rows.map(async row => {
    let repoCount: number | null = null;
    let revoked = !!row.revoked_at;
    /** 一時的な失敗・App の認証エラーで確かめられなかったときの理由（解除とは記録しない） */
    let checkError: string | null = null;
    try {
      const token = await installationToken(row.installation_id);
      const repos = await gh(token, "/installation/repositories?per_page=1");
      repoCount = repos?.total_count ?? 0;
      if (revoked) {
        await sb.from("github_installations").update({ revoked_at: null })
          .eq("organization_id", orgId).eq("installation_id", row.installation_id);
        revoked = false;
      }
    } catch (e) {
      // 「解除」と記録するのは、GitHub が外されている・止められていると答えたときだけ（KAIZEN202612-057）。
      // 通信の失敗・5xx・回数制限・App の認証エラーで書き込むと、つながっていても全操作が止まる
      const reason = installFailureReason(e);
      if (reason === "gone" || reason === "suspended") {
        revoked = true;
        if (!row.revoked_at) {
          await sb.from("github_installations").update({ revoked_at: new Date().toISOString() })
            .eq("organization_id", orgId).eq("installation_id", row.installation_id);
        }
      } else {
        revoked = false;
        checkError = installFailureMessage(reason);
      }
    }
    return {
      installationId: row.installation_id,
      accountLogin: String(row.account_login ?? ""),
      accountType: row.account_type ?? null,
      repoSelection: row.repo_selection ?? null,
      connectedAt: row.connected_at ?? null,
      connectedByName: row.connected_by ? (byUser.get(String(row.connected_by)) ?? null) : null,
      repoCount,
      revoked,
      checkError,
      manageUrl: installationManageUrl(row),
    };
  }));

  const liveRows = rows.filter(r => installations.find(i => i.installationId === r.installation_id && !i.revoked));
  const revoked = liveRows.length === 0;

  // App の宣言とインストール実体の両方を見る。
  //   ・App 側が足りない … 承認しても直らないので、App 設定へ案内する
  //   ・App 側は足りている … 承認待ち。インストール画面へ案内する
  // どちらか一方しか見ないと、案内どおりに操作しても直らない状態が続く。
  // 判定できなくても接続そのものは使えるので、失敗は握って空のままにする
  if (!revoked) {
    const declared = await appPermissions();
    const declaredShort = missingPermissions(declared);
    if (declaredShort.length) {
      base.missingPermissions = declaredShort;
      base.permissionScope = "app";
    } else {
      // 承認状態はアカウントごとに違うので、1つでも足りなければ出す
      const installShort = await shortageAcross(liveRows, REQUIRED_PERMISSIONS, true);
      if (installShort.length) {
        base.missingPermissions = installShort;
        base.permissionScope = "install";
      }
    }
    // 任意の権限は App の宣言とインストールの両方を見て、足りない側を出す。
    // 足りなくても操作は失敗しないので、警告の強さは変える
    base.optionalMissingPermissions = shortage(declared, OPTIONAL_PERMISSIONS).length
      ? shortage(declared, OPTIONAL_PERMISSIONS)
      : await shortageAcross(liveRows, OPTIONAL_PERMISSIONS);
  }

  // 以下の単数の項目は、複数アカウント以前からの互換のために残している。
  // 代表として最初に接続した（生きている）アカウントを入れる。
  const head = installations.find(i => !i.revoked) ?? installations[0];

  return res.status(200).json({
    ...base,
    installed: true,
    revoked,
    installations,
    accountLogin: head.accountLogin,
    accountType: head.accountType,
    repoSelection: head.repoSelection,
    connectedAt: head.connectedAt,
    connectedByName: head.connectedByName,
    repoCount: installations.reduce<number | null>(
      (sum, i) => (i.repoCount == null ? sum : (sum ?? 0) + i.repoCount), null),
    manageUrl: head.manageUrl,
  });
}

/**
 * GitHub 側のインストール設定画面。
 *
 * このURLは「そのアカウントを管理できる人」しか開けない。
 * 個人アカウントなら本人だけ、Organization ならそのオーナーだけで、
 * それ以外の人が開くと GitHub は 404 を返す（BRU14-014 の原因）。
 * 画面ではこれを既定の導線にせず、注意書きを添えた副次リンクとして出す。
 */
function installationManageUrl(row: InstallationRow): string {
  const login = encodeURIComponent(String(row.account_login ?? ""));
  return row.account_type === "Organization"
    ? `https://github.com/organizations/${login}/settings/installations/${row.installation_id}`
    : `https://github.com/settings/installations/${row.installation_id}`;
}

/**
 * App にインストール済みで、まだどの組織にも紐付いていないものを返す。
 *
 * App が public のときは他社の GitHub 組織のインストールが混ざり得るため、
 * 取り込みの候補には出さない（署名付き state を通る通常の接続フローだけを使う）。
 * private なら、インストール先は App の所有アカウント配下に限られる。
 */
async function listUnclaimedInstallations(sb: SupabaseClient) {
  if (visibility() !== "private") return [];
  try {
    const list = await gh(appJwt(), "/app/installations?per_page=100");
    if (!Array.isArray(list) || !list.length) return [];

    const { data: claimed } = await sb.from("github_installations").select("installation_id");
    const taken = new Set((claimed ?? []).map(r => String((r as any).installation_id)));

    return list
      .filter((i: any) => !taken.has(String(i.id)))
      .map((i: any) => ({
        id: String(i.id),
        accountLogin: i.account?.login ?? "",
        accountType: i.account?.type ?? "",
        repoSelection: i.repository_selection ?? "",
      }));
  } catch {
    // 候補が出せなくても通常の接続はできるので、ここでは黙って空にする
    return [];
  }
}

/** GitHub 側に既にあるインストールを、この組織の接続として取り込む */
async function handleAdopt(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  await requireOrgAdmin(sb, caller);

  const body = parseBody(req);
  const installationId = String(body.installationId ?? "");
  if (!installationId) throw new HttpError(400, "取り込む対象が指定されていません。");

  const orgId = targetOrgId(caller, req) || String(caller.organizationId ?? "");
  if (!orgId) throw new HttpError(400, "組織が特定できません。");

  if (visibility() !== "private") {
    throw new HttpError(403, "この App は公開設定のため、既存インストールの取り込みはできません。「GitHubに接続する」からやり直してください。");
  }

  const candidates = await listUnclaimedInstallations(sb);
  const target = candidates.find(c => c.id === installationId);
  if (!target) {
    throw new HttpError(409, "対象のインストールが見つからないか、既に別の組織に接続されています。");
  }

  const { error } = await sb.from("github_installations").upsert({
    organization_id: orgId,
    installation_id: target.id,
    account_login: target.accountLogin,
    account_type: target.accountType,
    repo_selection: target.repoSelection,
    connected_by: caller.id,
    connected_at: new Date().toISOString(),
    revoked_at: null,
  }, { onConflict: "organization_id,installation_id" });
  if (error) throw new HttpError(500, `接続情報の保存に失敗しました / ${error.message.slice(0, 200)}`);

  return res.status(200).json({ ok: true, accountLogin: target.accountLogin });
}

/**
 * 接続を解除する。GitHub 上の App インストールは残し、Dev Ticket 側の記録だけを消す。
 *
 * サーバーで行うのは、github_installations に service_role 以外の書き込みポリシーが
 * 無く、ブラウザから delete しても RLS で1行も消えないため。
 * installationId を省略するとその組織の接続をすべて解除する。
 */
async function handleDisconnect(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  await requireOrgAdmin(sb, caller);

  const orgId = targetOrgId(caller, req) || String(caller.organizationId ?? "");
  if (!orgId) throw new HttpError(400, "組織が特定できません。");

  const body = parseBody(req);
  const installationId = String(body.installationId ?? "");

  const rows = await listInstallations(sb, orgId);
  const removed = installationId ? rows.filter(r => r.installation_id === installationId) : rows;
  if (!removed.length) throw new HttpError(404, "対象の接続が見つかりません。");

  let del = sb.from("github_installations").delete().eq("organization_id", orgId);
  if (installationId) del = del.eq("installation_id", installationId);
  const { error } = await del;
  if (error) throw new HttpError(500, `接続の解除に失敗しました / ${error.message.slice(0, 200)}`);

  // 解除したアカウントのリポジトリを見ているプロジェクトだけ GitHub タブを閉じる。
  // 残っているアカウントで扱えるプロジェクトは、そのまま使えるので触らない。
  const remaining = new Set(
    rows.filter(r => !removed.includes(r)).map(r => String(r.account_login ?? "").toLowerCase()),
  );
  const { data: projects } = await sb.from("projects")
    .select("id, github_repo_full_name")
    .eq("organization_id", orgId).eq("github_enabled", true);
  const disable = ((projects ?? []) as any[])
    .filter(p => !remaining.has(repoOwner(p.github_repo_full_name)))
    .map(p => p.id);
  if (disable.length) await sb.from("projects").update({ github_enabled: false }).in("id", disable);

  return res.status(200).json({
    ok: true,
    removed: removed.map(r => String(r.account_login ?? "")),
    disabledProjects: disable.length,
  });
}

/**
 * 紐付けに使えるリポジトリの一覧。
 *
 * 接続しているGitHubアカウントすべてを合わせて返す（BRU14-014）。
 * 1つのアカウントが切れていても、残りのアカウントのリポジトリは出す。
 * 全部落として空を返すと「リポジトリが1件も無い」と誤読されるため。
 */
async function handleRepos(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  // revoked_at が入った接続は確かめ直してから使う。1つも使えなければ理由に合ったエラーになる（KAIZEN202612-057）
  const live = await usableInstallations(sb, targetOrgId(caller, req));

  const out: { fullName: string; defaultBranch: string; private: boolean; accountLogin: string }[] = [];
  const seen = new Set<string>();
  const unavailableAccounts: string[] = [];

  for (const inst of live) {
    const login = String(inst.account_login ?? "");
    try {
      const token = await installationToken(inst.installation_id);
      for (let page = 1; page <= 5; page++) {
        const json = await gh(token, `/installation/repositories?per_page=100&page=${page}`);
        const items = json?.repositories ?? [];
        for (const r of items) {
          if (seen.has(r.full_name)) continue;
          seen.add(r.full_name);
          out.push({
            fullName: r.full_name,
            defaultBranch: r.default_branch ?? "main",
            private: !!r.private,
            accountLogin: login,
          });
        }
        if (items.length < 100) break;
      }
    } catch {
      unavailableAccounts.push(login);
    }
  }

  out.sort((a, b) => a.fullName.localeCompare(b.fullName));
  return res.status(200).json({ repos: out, unavailableAccounts });
}

async function handlePulls(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const token = await installationToken(ctx.installationId);

  // light=1 … 番号・タイトル・検出WBSだけあればよい呼び出し（チケット詳細の紐付け候補）。
  // チケットを開くたびに走るため、CI・レビューの取得（PR1件あたり3リクエスト）と
  // リリース反映は行わない。GitHub API の呼び出し回数を抑えるためのもの
  const light = req.query?.light === "1" || req.query?.light === 1;

  // マージが権限で止まる状態なら、一覧を出す時点で知らせる（選んで押してから気づかせない）。
  // 一覧の取得と並行して引くので待ち時間は増やさない
  const [list, writeBlock] = await Promise.all([
    gh(token, `/repos/${ctx.repo}/pulls?state=open&per_page=50&sort=updated&direction=desc`),
    !light && ctx.level === "merge"
      ? permissionBlock(ctx.installationId, "merge").catch(() => null)
      : Promise.resolve(null),
  ]);

  // CI・レビュー・マージ可否は一覧APIでは取れないので、上位15件だけ実データを引く。
  // mergeable_state を持たせないと一覧のマージボタンが常に無効になり、
  // 毎回「詳細」を開かせることになるため、ここで一緒に取る。
  const pulls = (list ?? []).map(mapPull);
  const enriched = light ? pulls : await Promise.all(pulls.map(async (p: any, i: number) => {
    if (i >= 15) return p;
    try {
      // チェックは check-runs だけでなく commit status も見る。
      // Vercel の「Deployment was blocked」は status 側に出ることがあり、
      // check-runs しか見ていないと失敗ですらなく「チェックなし」に化ける（BRU13-041）
      const [detail0, c, reviews] = await Promise.all([
        gh(token, `/repos/${ctx.repo}/pulls/${p.number}`).catch(() => null),
        summarizeSha(token, ctx.repo, p.headSha),
        gh(token, `/repos/${ctx.repo}/pulls/${p.number}/reviews?per_page=50`).catch(() => null),
      ]);
      // GitHub のマージ可否は「聞かれてから」計算される。しばらく触られていないPRは
      // 1回目が unknown（mergeable=null）で返り、その要求をきっかけに計算される。
      // ここで諦めると一覧では「判定中＝マージ不可」のまま出てしまい、
      // 詳細を開いた人にだけマージできるように見える（BRU13-036）ので、一度だけ引き直す
      const detail = needsMergeableRetry(detail0)
        ? await sleep(MERGEABLE_RETRY_MS).then(() =>
            gh(token, `/repos/${ctx.repo}/pulls/${p.number}`).catch(() => detail0))
        : detail0;
      const r = summarizeReviews(reviews ?? []);
      return {
        ...p,
        mergeable: detail?.mergeable ?? p.mergeable,
        mergeableState: detail?.mergeable_state ?? p.mergeableState,
        checkState: c.state, checkSummary: c.summary,
        checkBlocked: c.blocked, checkUnavailable: c.unavailable,
        checkNotStarted: c.notStarted,
        reviewState: r.state, reviewSummary: r.summary,
      };
    } catch { return p; }
  }));

  await autoLink(sb, ctx.id, ctx.repo, enriched);
  // 一覧を開いた時点でマージ済みのPRを拾い直す。
  // 「リリース待ち」が無ければ GitHub は叩かないので、通常は追加の負荷にならない
  if (!light) await syncReleasesNow(sb, ctx.id);
  const links = await loadLinksForProject(sb, ctx.id);
  return res.status(200).json({
    pulls: enriched, level: ctx.level, perms: ctx.perms, repo: ctx.repo, links, writeBlock,
    // 画面が「失敗チェックのままマージしようとしている」を先に出せるようにする
    requireChecksMode: ctx.requireChecksMode,
  });
}

async function handlePull(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const number = Number(req.query?.number ?? 0);
  if (!number) throw new HttpError(400, "PR番号が不正です。");

  const token = await installationToken(ctx.installationId);
  const first = await gh(token, `/repos/${ctx.repo}/pulls/${number}`);
  // 一覧と同じく、判定中なら一度だけ引き直す（BRU13-036）
  const p = needsMergeableRetry(first)
    ? await sleep(MERGEABLE_RETRY_MS).then(() => gh(token, `/repos/${ctx.repo}/pulls/${number}`).catch(() => first))
    : first;
  // 詳細では Deployments まで見る。「なぜ本番に出ないのか」を1画面で読ませるため
  const [c, reviews] = await Promise.all([
    summarizeSha(token, ctx.repo, String(p.head?.sha ?? ""), { deployments: true }),
    gh(token, `/repos/${ctx.repo}/pulls/${number}/reviews?per_page=50`).catch(() => null),
  ]);
  const r = summarizeReviews(reviews ?? []);

  return res.status(200).json({
    pull: {
      ...mapPull(p),
      body: p.body ?? "",
      changedFiles: p.changed_files ?? 0,
      additions: p.additions ?? 0,
      deletions: p.deletions ?? 0,
      checkState: c.state, checkSummary: c.summary,
      checks: c.checks.map(x => ({ name: x.name, state: x.state, description: x.description, url: x.url })),
      checkBlocked: c.blocked, checkUnavailable: c.unavailable,
      checkNotStarted: c.notStarted,
      reviewState: r.state, reviewSummary: r.summary,
    },
    level: ctx.level,
  });
}

async function handleIssues(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const token = await installationToken(ctx.installationId);
  const list = await gh(token, `/repos/${ctx.repo}/issues?state=open&per_page=50&sort=updated&direction=desc`);
  // /issues は PR も返すので、pull_request を持つものを外す
  const issues = (list ?? []).filter((i: any) => !i.pull_request).map((i: any) => ({
    number: i.number,
    title: i.title ?? "",
    url: i.html_url ?? "",
    state: i.state,
    user: mapUser(i.user),
    createdAt: i.created_at,
    labels: (i.labels ?? []).map((l: any) => (typeof l === "string" ? l : l.name)),
    comments: i.comments ?? 0,
  }));
  return res.status(200).json({ issues, level: ctx.level, repo: ctx.repo });
}

async function handleCommits(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const token = await installationToken(ctx.installationId);
  const branch = String(req.query?.branch ?? "") || await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  const q = branch ? `&sha=${encodeURIComponent(branch)}` : "";
  const list = await gh(token, `/repos/${ctx.repo}/commits?per_page=30${q}`);
  const commits = (list ?? []).map((c: any) => ({
    sha: c.sha,
    message: (c.commit?.message ?? "").split("\n")[0],
    url: c.html_url ?? "",
    authorName: c.commit?.author?.name ?? "",
    authorLogin: c.author?.login ?? null,
    avatarUrl: c.author?.avatar_url ?? null,
    date: c.commit?.author?.date ?? "",
  }));
  return res.status(200).json({ commits, branch, level: ctx.level, repo: ctx.repo });
}

async function handleBranches(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const token = await installationToken(ctx.installationId);
  // 1ページ（100件）で打ち切ると、ブランチ数が多いリポジトリで新しいブランチが一覧にも
  // PR作成ダイアログの選択肢にも出てこないため、全ページ辿る
  const [list, repo] = await Promise.all([
    ghPaged(token, `/repos/${ctx.repo}/branches`, PENDING_SCAN_PAGES),
    gh(token, `/repos/${ctx.repo}`),
  ]);
  const def = repo?.default_branch ?? ctx.defaultBranch;
  const branches = (list ?? []).map((b: any) => ({
    name: b.name,
    protected: !!b.protected,
    isDefault: b.name === def,
    lastCommitSha: b.commit?.sha ?? "",
  })).sort((a: any, b: any) => (a.isDefault === b.isDefault ? a.name.localeCompare(b.name) : a.isDefault ? -1 : 1));
  return res.status(200).json({ branches, defaultBranch: def, level: ctx.level, perms: ctx.perms, repo: ctx.repo });
}

/**
 * まだプルリクエストが作られていないブランチの一覧。
 *
 * 判定は2段構え。片方だけだと、マージ後もブランチを消さない運用で過去のブランチが全部並ぶ。
 *  1. そのブランチを head にした PR が「一度でも」作られていないこと
 *     （open だけを見ると、マージ済みPRを持つブランチが「未作成」に化ける）
 *  2. 既定ブランチにまだ取り込まれていないこと（ahead_by > 0）
 *
 * ブランチを「最後にコミットした順」で並べたいが、REST のブランチ一覧は日時も PR 有無も返さない。
 * 1本ずつ引くと本数分の呼び出しになるため、GraphQL で全ページ辿って一度に取る。
 * GraphQL が使えない場合は、日時なし・名前順の簡易版にフォールバックする。
 */
async function ghGraphql(token: string, query: string, variables: Record<string, unknown>) {
  const res = await fetch("https://api.github.com/graphql", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "User-Agent": UA,
    },
    body: JSON.stringify({ query, variables }),
  });
  const json = await res.json().catch(() => null) as any;
  if (!res.ok || json?.errors?.length) {
    throw new GithubError(res.status, json?.errors?.[0]?.message || `GraphQL エラー (${res.status})`);
  }
  return json?.data;
}

// orderBy の TAG_COMMIT_DATE は refs/tags/ にしか効かず、refs/heads/ では並び順が保証されない。
// ページングを安定させるために ALPHABETICAL で取り、コミット日時の並べ替えは取得後に自前で行う。
const PENDING_BRANCH_QUERY = `
query($owner:String!,$name:String!,$n:Int!,$after:String){
  repository(owner:$owner,name:$name){
    refs(refPrefix:"refs/heads/",first:$n,after:$after,orderBy:{field:ALPHABETICAL,direction:ASC}){
      pageInfo{ hasNextPage endCursor }
      nodes{
        name
        associatedPullRequests(first:1){ totalCount }
        target{ ... on Commit { oid committedDate messageHeadline author{ name } } }
      }
    }
  }
}`;

/** 100件×このページ数まで走査する。これを超えるリポジトリは実質ない */
const PENDING_SCAN_PAGES = 10;
/** 取り込み済み判定（compare）を掛ける上限。PR有無で絞った後なので通常は数本 */
const PENDING_COMPARE_MAX = 100;
/** compare を同時に投げる本数 */
const PENDING_COMPARE_CHUNK = 10;

/** ページングして全件取る。100件未満が返ったところで打ち切る */
async function ghPaged(token: string, path: string, pages: number): Promise<any[]> {
  const out: any[] = [];
  for (let p = 1; p <= pages; p++) {
    const sep = path.includes("?") ? "&" : "?";
    const chunk = await gh(token, `${path}${sep}per_page=100&page=${p}`).catch(() => []);
    const arr = Array.isArray(chunk) ? chunk : [];
    out.push(...arr);
    if (arr.length < 100) break;
  }
  return out;
}

async function handlePendingBranches(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  const token = await installationToken(ctx.installationId);
  const [owner, name] = ctx.repo.split("/");

  // チケット詳細から呼ぶときだけ渡ってくる。そのチケットのブランチしか使わないので、
  // 重い判定を掛ける前にここまで絞る（GitHub画面からの呼び出しは従来どおり全件）
  const wbsFilter = String(req.query?.wbs ?? "").trim().toUpperCase();
  const ticketFilter = String(req.query?.ticketId ?? "").trim();

  // 既定ブランチの取得はブランチ走査と依存関係が無いので、待たずに同時に投げる
  const repoInfoPromise = gh(token, `/repos/${ctx.repo}`).catch(() => null);

  // 名前で絞る際の逃し道。Dev Ticket から作ったブランチは名前が自由なので、
  // WBS 番号を含まないものがある。そのチケットに紐付いた名前を先に控えておき、
  // 名前一致に加えてこれも残す（BRU13-054）
  const linkedNamesPromise: Promise<Set<string>> = ticketFilter
    ? (async () => {
      const { data } = await sb.from("ticket_github_branches").select("branch_name")
        .eq("project_id", ctx.id).eq("repo", ctx.repo).eq("ticket_id", ticketFilter);
      return new Set((data ?? []).map((r: any) => String(r.branch_name)));
    })()
    : Promise.resolve(new Set<string>());

  type Row = {
    name: string; sha: string; message: string; committedDate: string | null; authorName: string;
    /** そのブランチを head にした PR の数。open/closed/merged すべて数える */
    prCount: number;
  };
  let rows: Row[] = [];

  try {
    let after: string | null = null;
    for (let page = 0; page < PENDING_SCAN_PAGES; page++) {
      const data = await ghGraphql(token, PENDING_BRANCH_QUERY, { owner, name, n: 100, after });
      const refs = data?.repository?.refs;
      rows.push(...((refs?.nodes ?? []) as any[]).map(n => ({
        name: n?.name ?? "",
        sha: n?.target?.oid ?? "",
        message: n?.target?.messageHeadline ?? "",
        committedDate: n?.target?.committedDate ?? null,
        authorName: n?.target?.author?.name ?? "",
        prCount: n?.associatedPullRequests?.totalCount ?? 0,
      })));
      if (!refs?.pageInfo?.hasNextPage) { after = null; break; }
      after = refs.pageInfo.endCursor as string;
    }
    if (after) console.warn(`[github pending-branches] ${ctx.repo}: ブランチが多すぎて全件は走査していない`);
  } catch (e) {
    // GraphQL が使えない環境向けの簡易版。日時が取れないので名前順のまま返す。
    // PR の有無は state=all を全ページ辿って自前で突き合わせる（open だけでは判定できない）
    console.error("[github pending-branches] graphql failed:", (e as Error)?.message);
    const [list, pulls] = await Promise.all([
      ghPaged(token, `/repos/${ctx.repo}/branches`, PENDING_SCAN_PAGES),
      ghPaged(token, `/repos/${ctx.repo}/pulls?state=all`, PENDING_SCAN_PAGES),
    ]);
    const withPr = new Set(pulls.map((p: any) => p.head?.ref).filter(Boolean));
    rows = list.map((b: any) => ({
      name: b.name, sha: b.commit?.sha ?? "", message: "", committedDate: null, authorName: "",
      prCount: withPr.has(b.name) ? 1 : 0,
    }));
  }

  const repoInfo = await repoInfoPromise;
  const defaultBranch = repoInfo?.default_branch ?? ctx.defaultBranch ?? "main";

  // 0段目：チケット詳細からの呼び出しは、その番号を含むブランチしか表示に使わない。
  // ここで先に落としておくと、この後の「取り込み済み判定」(compare は1本につき1リクエスト)が
  // 最大100本から通常0〜数本に減る。チケットを開いたときの待ち時間はここが支配的だった
  if (wbsFilter || ticketFilter) {
    const linkedNames = await linkedNamesPromise;
    rows = rows.filter(r =>
      (wbsFilter && r.name.toUpperCase().includes(wbsFilter)) || linkedNames.has(r.name));
  }

  // 1段目：PR が一度も作られていないブランチだけ残す。
  // 表示は新しい順、新着バナーは先頭を使うので、ここで最終コミット日時の降順に並べ直す
  // （ISO8601 は文字列比較で時系列順になる。日時が取れないフォールバック時は末尾に寄る）
  const noPr = rows
    .filter(r => r.name && r.name !== defaultBranch && r.prCount === 0)
    .sort((a, b) => (b.committedDate ?? "").localeCompare(a.committedDate ?? ""));

  // 2段目：既定ブランチに取り込み済みのものを落とす。
  // 中間ブランチなど、自身にPRが無いまま別経路で main に入っているものがここで消える
  const checked = noPr.slice(0, PENDING_COMPARE_MAX);
  const unmerged: Row[] = [];
  for (let i = 0; i < checked.length; i += PENDING_COMPARE_CHUNK) {
    const chunk = checked.slice(i, i + PENDING_COMPARE_CHUNK);
    const kept = await Promise.all(chunk.map(async r => {
      const cmp = await gh(
        token,
        `/repos/${ctx.repo}/compare/${encodeURIComponent(defaultBranch)}...${encodeURIComponent(r.name)}`,
      ).catch(() => null);
      // 比較できなかったものは伏せずに残す（見落とすより出しすぎるほうがまし）
      return typeof cmp?.ahead_by === "number" && cmp.ahead_by === 0 ? null : r;
    }));
    unmerged.push(...kept.filter((r): r is Row => !!r));
  }
  // 上限を超えた分は判定を掛けられないので、そのまま残す
  const candidates = [...unmerged, ...noPr.slice(PENDING_COMPARE_MAX)];

  // ブランチ名の WBS 番号から、このプロジェクトのチケット名を引いて添える
  const wbsByBranch = new Map<string, string>();
  for (const c of candidates) {
    const m = c.name.toUpperCase().match(/[A-Z][A-Z0-9]*-\d+/);
    if (m) wbsByBranch.set(c.name, m[0]);
  }
  const titleByWbs = new Map<string, string>();
  const wbsList = Array.from(new Set(wbsByBranch.values()));
  if (wbsList.length) {
    const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", ctx.id);
    const sprintIds = (sprints ?? []).map(s => (s as any).id);
    if (sprintIds.length) {
      const tickets = await ticketsByWbs(sb, sprintIds, wbsList, "wbs, title");
      for (const t of tickets) titleByWbs.set(String(t.wbs).toUpperCase(), t.title);
    }
  }

  // Dev Ticket から作ったブランチは、名前に WBS 番号が無くてもチケットが分かる（BRU13-054）。
  // 名前から拾えた WBS より、作成時に残した記録のほうが確かなので、こちらを優先する
  const ticketByBranch = await branchTicketMap(sb, ctx.id, ctx.repo, candidates.map(c => c.name));
  const linkedTickets = new Map<string, { wbs: string | null; title: string | null }>();
  if (ticketByBranch.size) {
    const { data: rows } = await sb.from("sprint_tickets")
      .select("id, wbs, title").in("id", Array.from(new Set(ticketByBranch.values())));
    for (const t of (rows ?? []) as any[]) {
      linkedTickets.set(String(t.id), { wbs: t.wbs ?? null, title: t.title ?? null });
    }
  }

  return res.status(200).json({
    level: ctx.level,
    perms: ctx.perms,
    repo: ctx.repo,
    defaultBranch,
    branches: candidates.map(({ prCount: _prCount, ...c }) => {
      const ticketId = ticketByBranch.get(c.name) ?? null;
      const linked = ticketId ? linkedTickets.get(ticketId) : undefined;
      if (linked) return { ...c, wbs: linked.wbs, ticketTitle: linked.title, ticketId };
      const wbs = wbsByBranch.get(c.name) ?? null;
      return { ...c, wbs, ticketTitle: wbs ? (titleByWbs.get(wbs) ?? null) : null, ticketId: null };
    }),
  });
}

// ── 紐付け ───────────────────────────────────────────────────
/**
 * WBS番号でチケットを引く。
 *
 * ブランチ名／タイトルから拾った WBS は大文字に正規化してある（detectWbs）が、
 * チケット側の wbs はプロジェクトが決めた接頭辞そのままで、小文字のこともある
 * （demo-071 など）。`in("wbs", …)` は完全一致なので、大文字の接頭辞を使って
 * いるプロジェクトだけ紐付き、小文字のプロジェクトは1件も当たらなかった。
 * 大文字小文字を無視して引くために ilike を使う。
 * WBS は英数字とハイフンだけなので、ワイルドカードの混入は起きない。
 */
async function ticketsByWbs(
  sb: SupabaseClient, sprintIds: string[], wbsList: string[], columns: string,
): Promise<any[]> {
  if (!sprintIds.length || !wbsList.length) return [];
  const { data } = await sb
    .from("sprint_tickets").select(columns)
    .in("sprint_id", sprintIds)
    .or(wbsList.map(w => `wbs.ilike.${w}`).join(","));
  return (data ?? []) as any[];
}

/** PostgREST が1リクエストで返す上限。これを超える件数は分割して読む */
const REST_PAGE_SIZE = 1000;

/**
 * このプロジェクトのPR紐付けを全件。件数が上限を超えても取りこぼさないよう分割して読む。
 * hasRepo … repo 列があるDBか（あれば repo も読む。KAIZEN202612-013）
 */
async function allPullLinks(sb: SupabaseClient, projectId: string, hasRepo = false): Promise<any[]> {
  const out: any[] = [];
  const cols = `id, ticket_id, number, auto_linked, state, title, url, wbs_spelling${hasRepo ? ", repo" : ""}`;
  for (let from = 0; ; from += REST_PAGE_SIZE) {
    const { data } = await sb
      .from("ticket_github_links")
      .select(cols)
      .eq("project_id", projectId).eq("kind", "pull")
      .order("id").range(from, from + REST_PAGE_SIZE - 1);
    const page = (data ?? []) as any[];
    out.push(...page);
    if (page.length < REST_PAGE_SIZE) break;
  }
  return out;
}

/**
 * ブランチ名 → チケット の紐付けを引く（supabase/add_ticket_github_branches.sql）。
 *
 * Dev Ticket からブランチを作ったときに残した記録。ブランチ名に WBS 番号が
 * 入っていなくてもチケットが分かる、唯一の手がかりになる。
 * repo も条件に入れるのは、プロジェクトのリポジトリを別のものへ張り替えたときに、
 * 旧リポジトリの同名ブランチへ誤って紐付けないため。
 */
async function branchTicketMap(
  sb: SupabaseClient, projectId: string, repo: string, names: string[],
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const uniq = Array.from(new Set(names.filter(Boolean)));
  if (!repo || !uniq.length) return out;
  const { data } = await sb
    .from("ticket_github_branches")
    .select("branch_name, ticket_id")
    .eq("project_id", projectId).eq("repo", repo)
    .in("branch_name", uniq);
  for (const r of (data ?? []) as any[]) out.set(String(r.branch_name), String(r.ticket_id));
  return out;
}

/**
 * Dev Ticket で作ったブランチから出たPRを、そのブランチのチケットへ紐付ける（BRU13-054）。
 *
 * WBS 番号による紐付けと違い、こちらは作成時に残した事実そのものなので迷う余地がない。
 * 綴り違いの候補出しにも回さず、そのまま紐付ける。
 * 手で外した紐付け（auto_linked = false）は上書きしない、という扱いは WBS 側と揃える。
 */
async function linkByBranch(sb: SupabaseClient, projectId: string, repo: string, pulls: any[]) {
  const byBranch = await branchTicketMap(sb, projectId, repo, pulls.map(p => String(p.head ?? "")));
  if (!byBranch.size) return;
  await linkPairs(sb, projectId, repo, pulls.flatMap(p => {
    const ticketId = byBranch.get(String(p.head ?? ""));
    return ticketId ? [{ pull: p, ticketId, reason: `ブランチ ${p.head}（Dev Ticketで作成）` }] : [];
  }));
}

/**
 * ブランチの流れの記録（supabase/add_github_branch_flow.sql）で、PRを中のチケット全部へ紐付ける（ENHA2-061-1）。
 *
 *   開発ブランチ・hotfix のPR … そのブランチに入っているチケット全部
 *   まとめのブランチのPR     … 中の開発ブランチのチケット全部
 *   親から親へのPR           … PRを作ったときに記録したチケット（main を丸ごと production に入れる など）
 * 直接入れた直しを下の親へ取り込むPRは紐付けない。開いたまま残っていると、
 * 「開いているPRがあるチケットはリリース済みにしない」の決まりで、クローズが止まってしまうため
 */
async function linkByFlow(sb: SupabaseClient, projectId: string, repo: string, pulls: any[]) {
  if (!pulls.length || !await flowReady(sb)) return;
  const rows = await loadFlowRows(sb, projectId, repo);
  if (!rows.branches.length && !rows.merges.length) return;
  const recs = new Map(rows.merges.map(m => [Number(m.pr_number), m]));
  await linkPairs(sb, projectId, repo, pulls.flatMap(p => {
    const rec = recs.get(Number(p.number));
    if (rec?.pull_down) return [];
    const source = rec?.source_branch ?? String(p.head ?? "");
    const ids = Array.from(new Set([...(rec?.ticket_ids ?? []), ...ticketIdsOf(rows, source)]));
    return ids.map(ticketId => ({ pull: p, ticketId, reason: `ブランチ ${source} に入っているチケット` }));
  }));
}

/** PRとチケットの組を、自動の紐付けとして書く。人が手で付けた・外したもの（auto_linked=false）は変えない */
async function linkPairs(
  sb: SupabaseClient, projectId: string, repo: string, pairs: { pull: any; ticketId: string; reason: string }[],
) {
  if (!pairs.length) return;
  // 別のリポジトリの同じ番号のPRを区別する（KAIZEN202612-013）
  const hasRepo = await hasLinkRepoColumn(sb);
  const existing = await allPullLinks(sb, projectId, hasRepo);
  const before = new Map(existing.map(e => [linkKey(hasRepo, e.ticket_id, e.repo, e.number), e]));

  const toUpsert: Record<string, unknown>[] = [];
  for (const { pull: p, ticketId, reason } of pairs) {
    const row = withLinkRepo(hasRepo, {
      project_id: projectId,
      ticket_id: ticketId,
      kind: "pull",
      number: p.number,
      title: p.title,
      state: p.merged ? "merged" : p.state,
      url: p.url,
      auto_linked: true,
      auto_reason: reason,
    } as Record<string, unknown>, repo);
    const prev = before.get(linkKey(hasRepo, ticketId, repo, p.number));
    const next = prev?.auto_linked === false ? { ...row, auto_linked: false, auto_reason: null } : row;
    // 中身が変わっていない行は書かない（全PRを渡して呼ばれることがあるため）
    if (prev && prev.state === next.state && prev.title === next.title && prev.url === next.url) continue;
    toUpsert.push(next);
  }
  if (!toUpsert.length) return;
  await sb.from("ticket_github_links").upsert(toUpsert, { onConflict: linkConflict(hasRepo) });
}

/**
 * ブランチ名／タイトルの WBS からチケットへ自動で紐付ける。
 * 表示のためだけの紐付けで、チケットのステータスには一切触らない
 * （既存のチケット更新経路に手を入れると、順番が入れ替わる等の既知不具合を踏むため）。
 *
 * チケットのステータスは問わない。クローズ済みでもリリース済みでも、
 * WBS が一致すれば紐付ける（履歴として「このチケットのPRはどれか」を残すため）。
 *
 * ただし、同じWBS番号に対して大文字小文字だけが違う綴りが混ざっている場合
 * （SEIBUN/demo-071 と SEIBUN/DEMO-071 の両方にPRがある等）は、どちらが正しいか
 * 機械では決められない。自動では紐付けず、候補として残して人に選ばせる。
 * 同じ綴り同士で複数PRがあるのは正常なので、そちらは今まで通り全件紐付ける。
 *
 * 全PRを渡して呼ばれることがあるので、中身が変わっていない行は書かない。
 * 毎回全件を upsert すると、実質は同じ内容の書き込みが延々と走ることになる。
 */
async function autoLink(sb: SupabaseClient, projectId: string, repo: string, pulls: any[]) {
  // ブランチ経由の紐付けを先に済ませる。WBS が1件も拾えないPR（＝命名を外したブランチ）でも
  // ここまでは必ず通す必要があるため、下の早期 return より前に置く
  await linkByBranch(sb, projectId, repo, pulls).catch(() => {});
  // 1本のブランチに複数のチケットが入っているもの・まとめのブランチも、同じくここで済ませる（ENHA2-061-1）
  await linkByFlow(sb, projectId, repo, pulls).catch(e => console.error("[github flow link]", (e as Error)?.message));

  const wbsList = Array.from(new Set(pulls.flatMap(p => p.detectedWbs as string[])));
  if (!wbsList.length) return;

  const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", projectId);
  const sprintIds = (sprints ?? []).map(s => (s as any).id);
  if (!sprintIds.length) return;

  const tickets = await ticketsByWbs(sb, sprintIds, wbsList, "id, wbs");
  if (!tickets.length) return;

  // WBS番号（大文字）ごとに当たったチケットを集める。
  // 接頭辞の大小を途中で変えた等で、同じ番号のチケットが2件当たることもある
  const ticketsByKey = new Map<string, any[]>();
  for (const t of tickets) {
    const k = String(t.wbs).toUpperCase();
    ticketsByKey.set(k, [...(ticketsByKey.get(k) ?? []), t]);
  }

  const pullsByKey = new Map<string, any[]>();
  for (const p of pulls) {
    for (const w of p.detectedWbs as string[]) {
      if (ticketsByKey.has(w)) pullsByKey.set(w, [...(pullsByKey.get(w) ?? []), p]);
    }
  }
  if (!pullsByKey.size) return;

  // 紐付けは「どのリポジトリの何番か」で見分ける。別のリポジトリの同じ番号のPRを
  // 同じものとして扱わないため（KAIZEN202612-013）。repo 列が無いDBでは今までどおり番号だけで見る
  const hasRepo = await hasLinkRepoColumn(sb);
  const existing = await allPullLinks(sb, projectId, hasRepo);
  const before = new Map(existing.map(e => [linkKey(hasRepo, e.ticket_id, e.repo, e.number), e]));
  const sameRepo = (e: any) => !hasRepo || String(e.repo ?? "").toLowerCase() === repo.toLowerCase();

  // WBS番号ごとに、綴りが何通りあるかを数える。
  // 既に紐付いている行の綴りも見る。前回のWebhookで入った demo-071 と、
  // 今回来た DEMO-071 の食い違いは、今回のPRだけを見ていても分からないため。
  // 同じPR番号の行は今回のデータのほうが新しいので数えない（ブランチ名の改名を誤検出しないため）
  const spellingsByKey = new Map<string, Set<string>>();
  const add = (k: string, s: string | null | undefined) => {
    if (!s) return;
    if (!spellingsByKey.has(k)) spellingsByKey.set(k, new Set());
    spellingsByKey.get(k)!.add(s);
  };
  for (const [k, ps] of pullsByKey) {
    const incoming = new Set(ps.map(p => p.number));
    for (const p of ps) add(k, (p.detectedSpellings ?? {})[k]);
    const ticketIds = new Set((ticketsByKey.get(k) ?? []).map(t => t.id));
    for (const e of existing) {
      if (ticketIds.has(e.ticket_id) && !(sameRepo(e) && incoming.has(e.number))) add(k, e.wbs_spelling);
    }
  }

  const rows: Record<string, unknown>[] = [];
  const candidates: Record<string, unknown>[] = [];
  const withdrawIds: number[] = [];

  for (const [k, ps] of pullsByKey) {
    const ts = ticketsByKey.get(k) ?? [];
    const ambiguous = (spellingsByKey.get(k)?.size ?? 0) > 1 || ts.length > 1;

    for (const t of ts) {
      for (const p of ps) {
        const row = withLinkRepo(hasRepo, {
          project_id: projectId,
          ticket_id: t.id,
          kind: "pull",
          number: p.number,
          title: p.title,
          state: p.merged ? "merged" : p.state,
          url: p.url,
        } as Record<string, unknown>, repo);
        if (!ambiguous) {
          rows.push({ ...row, auto_linked: true, auto_reason: p.autoReason ?? null, wbs_spelling: (p.detectedSpellings ?? {})[k] ?? null });
          continue;
        }
        candidates.push({ ...row, wbs_key: k, spelling: (p.detectedSpellings ?? {})[k] ?? null, auto_reason: p.autoReason ?? null });
        // 綴りが割れる前に自動で付けてしまった紐付けは引っ込める。
        // 人が選んだもの・手で付けたもの（auto_linked=false）はそのまま残す
        const prev = before.get(linkKey(hasRepo, t.id, repo, p.number));
        if (prev?.auto_linked === true) withdrawIds.push(prev.id);
      }
    }
  }

  if (candidates.length) {
    // 既にある候補は上書きしない。人が選び終えた印（resolved_at）を消さないため
    await sb.from("ticket_github_link_candidates")
      .upsert(candidates, { onConflict: linkConflict(hasRepo), ignoreDuplicates: true });
  }
  if (withdrawIds.length) {
    await sb.from("ticket_github_links").delete().in("id", withdrawIds);
  }

  const toUpsert: Record<string, unknown>[] = [];
  for (const r of rows) {
    const prev = before.get(linkKey(hasRepo, r.ticket_id, repo, r.number));
    // 手動で付けた紐付け（auto_linked=false）を自動で上書きしない
    const row = prev?.auto_linked === false ? { ...r, auto_linked: false, auto_reason: null } : r;
    if (prev && prev.state === row.state && prev.title === row.title && prev.url === row.url
      && prev.wbs_spelling === row.wbs_spelling) continue;
    toUpsert.push(row);
  }
  if (!toUpsert.length) return;

  await sb.from("ticket_github_links").upsert(toUpsert, { onConflict: linkConflict(hasRepo) });
}

/**
 * 過去PRの穴埋め。全PRを遡ってWBS番号で紐付け直す。
 *
 * PR一覧（openのみ）と Webhook だけでは、リポジトリを紐付ける前にマージ・クローズ
 * されたPRが永久に紐付かない。リポジトリを紐付けた直後に1回だけ走らせて過去分を埋める。
 * 全PRの走査を伴うので、定期実行では行わない。
 */
async function backfillProjectLinks(sb: SupabaseClient, project: any, repo: string): Promise<number> {
  const installationId = await getInstallationId(sb, (project.organization_id as string | null) ?? null, repo);
  const token = await installationToken(installationId);

  const scanned: any[] = [];
  for (let page = 1; page <= LINK_BACKFILL_PAGES; page++) {
    const chunk = await gh(
      token, `/repos/${repo}/pulls?state=all&sort=updated&direction=desc&per_page=100&page=${page}`,
    ).catch(() => []);
    const list: any[] = Array.isArray(chunk) ? chunk : [];
    for (const p of list) scanned.push(mapPull(p));
    if (list.length < 100) break;
  }
  // WBS番号を条件に並べて引くので、URLが長くなりすぎないよう小分けにする
  for (let i = 0; i < scanned.length; i += LINK_BACKFILL_CHUNK) {
    await autoLink(sb, project.id, repo, scanned.slice(i, i + LINK_BACKFILL_CHUNK));
  }
  return scanned.length;
}

/**
 * リポジトリを紐付けた直後の穴埋め。画面から保存のたびに呼ばれるので、
 * 同じリポジトリでは1回しか走らせない。別のリポジトリへ付け替えたとき・追加したときは
 * 対象のPRが変わるので、そのリポジトリだけもう一度走らせる。
 *
 * body.repo … 穴埋めするリポジトリ。省略したら、まだ穴埋めしていない登録済みのリポジトリすべて
 * （KAIZEN202612-013。実行した日時はリポジトリごとに project_github_repos.links_backfilled_at へ残す）
 */
async function handleBackfillLinks(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { installation: false, repo: body.repo });

  const { data: project } = await sb.from("projects")
    .select("id, organization_id, github_repo_full_name, github_default_branch, github_links_backfilled_repo, github_links_backfilled_at")
    .eq("id", ctx.id).maybeSingle();
  if (!project) throw new HttpError(404, "プロジェクトが見つかりません。");

  const targets = (String(body.repo ?? "").trim() ? [ctx.repoEntry] : ctx.repos).filter(r => !r.linksBackfilledAt);
  if (!targets.length) return res.status(200).json({ ok: true, skipped: true, scanned: 0 });

  let scanned = 0;
  for (const t of targets) {
    scanned += await backfillProjectLinks(sb, project, t.repo);
    const now = new Date().toISOString();
    if (t.fromTable) {
      await sb.from("project_github_repos").update({ links_backfilled_at: now })
        .eq("project_id", ctx.id).eq("repo_full_name", t.repo);
    }
    // メインは今までの列にも残す（更新前のコード・表が無い環境は、こちらで判定している）
    if (t.isMain) {
      await sb.from("projects").update({
        github_links_backfilled_repo: t.repo,
        github_links_backfilled_at: now,
      }).eq("id", ctx.id);
    }
  }

  return res.status(200).json({ ok: true, skipped: false, scanned });
}

async function loadLinksForProject(sb: SupabaseClient, projectId: string) {
  const { data } = await sb
    .from("ticket_github_links").select("*").eq("project_id", projectId);
  return withWbs(sb, data ?? []);
}

/**
 * 画面に出すのは内部IDではなくWBS番号。
 * ticket_github_links は ticket_id しか持たないので、ここで引き直して添える。
 */
async function withWbs(sb: SupabaseClient, rows: any[]) {
  const mapped = rows.map(mapLink);
  const ids = Array.from(new Set(mapped.map(l => l.ticketId)));
  if (!ids.length) return mapped;
  const { data: tickets } = await sb.from("sprint_tickets").select("id, wbs, title").in("id", ids);
  const byId = new Map((tickets ?? []).map(t => [(t as any).id, t as any]));
  return mapped.map(l => ({
    ...l,
    ticketWbs: byId.get(l.ticketId)?.wbs ?? null,
    ticketTitle: byId.get(l.ticketId)?.title ?? null,
  }));
}

function mapLink(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    ticketId: r.ticket_id,
    kind: r.kind,
    number: r.number,
    title: r.title ?? null,
    state: r.state ?? null,
    url: r.url ?? null,
    autoLinked: !!r.auto_linked,
    autoReason: r.auto_reason ?? null,
    /** どのリポジトリのPRか（KAIZEN202612-013）。repo 列が無いDB・移行前の行は null */
    repo: r.repo || null,
  };
}

/**
 * チケット詳細の「関連PR」が開くたびに叩く。GitHub API は一切使わず、DBだけで返る。
 *
 * チケットを開く速度に直結するので、Supabaseへの往復を最小限にしてある（BRU13-023）:
 *  ・インストールIDは使わないので引かない
 *  ・ticketId 指定のときは withWbs を飛ばす。「どのチケットのPRか」は
 *    呼び出し側が最初から知っているうえ、チケット詳細では使っていない
 *    （使うのは GitHub画面のPR一覧＝ticketId 指定なしの呼び出しだけ）
 */
async function handleLinks(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { installation: false, repo: req.query?.repo });
  const ticketId = String(req.query?.ticketId ?? "");

  let q = sb.from("ticket_github_links").select("*").eq("project_id", ctx.id);
  if (ticketId) q = q.eq("ticket_id", ticketId);
  let cq = sb.from("ticket_github_link_candidates").select("*")
    .eq("project_id", ctx.id).is("resolved_at", null);
  if (ticketId) cq = cq.eq("ticket_id", ticketId);

  const [{ data }, { data: cand }] = await Promise.all([q, cq]);
  return res.status(200).json({
    links: ticketId ? (data ?? []).map(mapLink) : await withWbs(sb, data ?? []),
    candidates: (cand ?? []).map(mapCandidate),
    level: ctx.level,
    perms: ctx.perms,
    repo: ctx.repo,
  });
}

/**
 * Dev Ticket から作ったブランチの一覧（BRU13-054）。
 *
 * ticketId を渡すとそのチケットのぶんだけ。渡さなければプロジェクト全体。
 * GitHub API は叩かない（DBに残した紐付けを読むだけ）ので、
 * チケット詳細を開くたびに走っても handleLinks と同じくらい軽い。
 */
async function handleTicketBranches(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { installation: false, repo: req.query?.repo });
  const ticketId = String(req.query?.ticketId ?? "");

  // repo の指定が無ければ、登録したすべてのリポジトリのブランチ（KAIZEN202612-013）。
  // 登録から外したリポジトリのブランチは出さない（同名のブランチへ誤って紐付けないため）
  const repoFilter = String(req.query?.repo ?? "").trim() ? [ctx.repo] : ctx.repos.map(r => r.repo);
  let q = sb.from("ticket_github_branches").select("*")
    .eq("project_id", ctx.id).in("repo", repoFilter)
    .order("created_at", { ascending: false })
    .order("id", { ascending: false });
  if (ticketId) q = q.eq("ticket_id", ticketId);
  const { data } = await q;
  const rows = (data ?? []) as any[];

  // 一覧に「どのチケットのブランチか」を出せるよう、WBS番号とタイトルを添える。
  // ticketId 指定のとき（チケット詳細）は呼び出し側が最初から知っているので引かない
  const titles = new Map<string, { wbs: string | null; title: string | null }>();
  if (!ticketId && rows.length) {
    const { data: tickets } = await sb.from("sprint_tickets")
      .select("id, wbs, title").in("id", Array.from(new Set(rows.map(r => String(r.ticket_id)))));
    for (const t of (tickets ?? []) as any[]) {
      titles.set(String(t.id), { wbs: t.wbs ?? null, title: t.title ?? null });
    }
  }

  return res.status(200).json({
    branches: rows.map(r => {
      const t = titles.get(String(r.ticket_id));
      return { ...mapTicketBranch(r), ticketWbs: t?.wbs ?? null, ticketTitle: t?.title ?? null };
    }),
    level: ctx.level,
    perms: ctx.perms,
    repo: ctx.repo,
    defaultBranch: ctx.defaultBranch,
  });
}

function mapTicketBranch(r: any) {
  return {
    id: r.id,
    projectId: r.project_id,
    ticketId: r.ticket_id,
    repo: r.repo,
    branchName: r.branch_name,
    baseBranch: r.base_branch ?? "",
    createdBy: r.created_by ?? null,
    createdByName: r.created_by_name ?? null,
    createdAt: r.created_at,
  };
}

function mapCandidate(r: any) {
  return {
    id: r.id,
    ticketId: r.ticket_id,
    wbsKey: r.wbs_key,
    kind: r.kind,
    number: r.number,
    spelling: r.spelling ?? null,
    title: r.title ?? null,
    state: r.state ?? null,
    url: r.url ?? null,
    autoReason: r.auto_reason ?? null,
    repo: r.repo || null,
  };
}

/**
 * 大文字小文字違いで割れていた候補から、人が1件を選んで確定する。
 *
 * 選ばれた1件だけを紐付け、同じWBS番号で自動的に付いていた他の紐付けは外す。
 * 選ばれなかった候補も含めて resolved_at を入れ、次の走査で再び出てこないようにする
 * （GitHub 側のブランチは残ったままなので、印を残さないと毎回また候補になる）。
 */
async function handleResolveCandidate(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const ticketId = String(body.ticketId ?? "");
  const number = Number(body.number ?? 0);
  if (!ticketId || !number) throw new HttpError(400, "選択された候補が不正です。");

  const { data: group } = await sb.from("ticket_github_link_candidates").select("*")
    .eq("project_id", ctx.id).eq("ticket_id", ticketId).is("resolved_at", null);
  // 別のリポジトリの同じ番号を区別する。repo の指定が無い（更新前の画面）ときは番号だけで探す（KAIZEN202612-013）
  const hasRepo = await hasLinkRepoColumn(sb);
  const wantRepo = String(body.repo ?? "").trim().toLowerCase();
  const sameRepoAs = (c: any, repo: string) => !hasRepo || String(c.repo ?? "").toLowerCase() === repo.toLowerCase();
  const chosen = (group ?? []).find(c => Number((c as any).number) === number
    && (!wantRepo || !hasRepo || String((c as any).repo ?? "").toLowerCase() === wantRepo));
  if (!chosen) throw new HttpError(404, "候補が見つかりません。すでに解決済みの可能性があります。");
  const chosenRepo = String((chosen as any).repo ?? "") || ctx.repo;

  const wbsKey = String((chosen as any).wbs_key ?? "");
  const siblings = (group ?? []).filter(c => String((c as any).wbs_key ?? "") === wbsKey);

  // 選ばれなかったPRの自動紐付けを外す。人が付けたもの（auto_linked=false）は触らない
  const drop = siblings.filter(c => (c as any).id !== (chosen as any).id);
  for (const c of drop) {
    // 選んだものと同じリポジトリ・同じ番号の行は消さない（下で付け直す）
    if (Number((c as any).number) === number && sameRepoAs(c, chosenRepo)) continue;
    let del = sb.from("ticket_github_links").delete()
      .eq("project_id", ctx.id).eq("ticket_id", ticketId).eq("kind", "pull")
      .eq("auto_linked", true).eq("number", Number((c as any).number));
    if (hasRepo) del = del.eq("repo", String((c as any).repo ?? ""));
    await del;
  }

  // 人が選んだ紐付けは auto_linked=false で残す。以後の自動処理で書き換えられない
  await sb.from("ticket_github_links").upsert(withLinkRepo(hasRepo, {
    project_id: ctx.id,
    ticket_id: ticketId,
    kind: (chosen as any).kind ?? "pull",
    number,
    title: (chosen as any).title ?? "",
    state: (chosen as any).state ?? "",
    url: (chosen as any).url ?? "",
    linked_by: caller.id,
    auto_linked: false,
    auto_reason: null,
    wbs_spelling: (chosen as any).spelling ?? null,
  } as Record<string, unknown>, chosenRepo), { onConflict: linkConflict(hasRepo) });

  const now = new Date().toISOString();
  await sb.from("ticket_github_link_candidates")
    .update({ resolved_at: now, resolved_by: caller.id, chosen: false })
    .in("id", siblings.map(c => (c as any).id));
  await sb.from("ticket_github_link_candidates")
    .update({ chosen: true }).eq("id", (chosen as any).id);

  return res.status(200).json({ ok: true, number });
}

async function handleLink(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const ticketId = String(body.ticketId ?? "");
  const kind = body.kind === "issue" ? "issue" : "pull";
  const number = Number(body.number ?? 0);
  if (!ticketId || !number) throw new HttpError(400, "紐付ける対象が不正です。");

  const token = await installationToken(ctx.installationId);
  const path = kind === "pull" ? `/repos/${ctx.repo}/pulls/${number}` : `/repos/${ctx.repo}/issues/${number}`;
  const item = await gh(token, path);

  const hasRepo = await hasLinkRepoColumn(sb);
  const { data, error } = await sb.from("ticket_github_links").upsert(withLinkRepo(hasRepo, {
    project_id: ctx.id,
    ticket_id: ticketId,
    kind,
    number,
    title: item?.title ?? "",
    state: item?.merged_at ? "merged" : (item?.state ?? ""),
    url: item?.html_url ?? "",
    linked_by: caller.id,
    auto_linked: false,
    auto_reason: null,
  } as Record<string, unknown>, ctx.repo), { onConflict: linkConflict(hasRepo) }).select("*").maybeSingle();
  if (error) throw new HttpError(500, "紐付けの保存に失敗しました。");

  return res.status(200).json({ link: data ? mapLink(data) : null });
}

async function handleUnlink(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const id = Number(body.id ?? 0);
  if (!id) throw new HttpError(400, "対象が不正です。");

  await sb.from("ticket_github_links").delete().eq("id", id).eq("project_id", ctx.id);
  return res.status(200).json({ ok: true });
}

// ── 書き込み系 ───────────────────────────────────────────────
function parseBody(req: any): Record<string, any> {
  if (!req.body) return {};
  if (typeof req.body === "string") { try { return JSON.parse(req.body); } catch { return {}; } }
  return req.body as Record<string, any>;
}

async function writeLog(sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, action: string, prNumber: number, result: string, detail: string) {
  // GitHub上は App(bot) 名義になるため、実行者はここに必ず残す
  await sb.from("github_action_logs").insert({
    project_id: ctx.id,
    actor_id: caller.id,
    actor_name: `${caller.name}${viaLabel(caller)}`,
    action,
    repo: ctx.repo,
    pr_number: prNumber,
    result,
    detail: detail.slice(0, 500),
  });
}

// ── 実行中の記録（supabase/add_github_action_runs.sql） ───────
//
// マージもPR作成も、GitHubの呼び出しからリリース反映まで全部この関数の中で終わる。
// クライアントが切断されても実行は止まらないので、タブやブラウザを閉じても
// 処理そのものは最後まで走り切る。止まるのは「画面の取り直し」だけ。
//
// ただし github_action_logs は終わったことしか書かないため、開き直した画面からは
// 「まだ実行中」と「もう終わった」を見分けられなかった。
// そこで開始時に running を1行置き、終わったら結果ごと書き換える。
// 画面はログイン直後にこの行を見て、実行中なら進捗モーダルを出し直す。

/** 記録に使う実行ID。画面が作った UUID をそのまま主キーにする */
const RUN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 記録を残す日数を超えた行は消す。復帰にしか使わないので溜め込まない */
const RUN_KEEP_MS = 24 * 60 * 60 * 1000;

/**
 * 実行の途中経過（supabase/add_github_action_run_progress.sql）。
 *
 * まとめてマージは押してから終わるまで数十秒かかることがあり、その間クライアントには
 * 何も返らない。「今どこを走っているか」を画面から読めるように、段ごとにここへ書く。
 */
interface RunProgress {
  step: "precheck" | "trial" | "merge";
  /** step の中で終わった件数 */
  done: number;
  total: number;
  /** いま扱っているPR番号 */
  current?: number;
  /** 試しマージが不要だったので省いた（変更ファイルが重ならない等） */
  trialSkipped?: boolean;
}

/**
 * 途中経過を記録へ書く。
 *
 * 記録は補助なので、書けなくても実行は止めない（列が未適用の環境では毎回失敗するが、
 * 画面がこれまでどおりの大まかな表示に落ちるだけで、マージ自体は従来どおり動く）。
 */
async function reportProgress(sb: SupabaseClient, runId: string, progress: RunProgress) {
  if (!runId) return;
  try {
    await sb.from("github_action_runs").update({ progress }).eq("id", runId);
  } catch { /* 記録は補助。落ちても実行結果には影響させない */ }
}

async function finishActionRun(
  sb: SupabaseClient, runId: string, actorId: string,
  state: "done" | "error", message: string, result: unknown,
) {
  // 記録の書き込みで実行そのものを失敗させない。ここが落ちても
  // GitHub 側の処理は終わっているので、応答は必ず返す
  try {
    await sb.from("github_action_runs").update({
      state,
      message: message ? message.slice(0, 500) : null,
      result: result ?? null,
      finished_at: new Date().toISOString(),
    }).eq("id", runId);
    // 復帰にしか使わない記録なので溜め込まない。
    // 実行した本人の古い行だけを消す（そのぶん索引がそのまま効く）
    await sb.from("github_action_runs").delete()
      .eq("actor_id", actorId)
      .lt("started_at", new Date(Date.now() - RUN_KEEP_MS).toISOString());
  } catch { /* 記録は補助。落ちても実行結果には影響させない */ }
}

/**
 * 実行を running で記録してから中身を走らせ、終わったら結果を書き戻す。
 *
 * 画面が runId を付けてこなかった場合（古い版・記録用の表が未適用）は、
 * 何も記録せずそのまま実行する。記録の有無で実行の可否を変えない。
 */
async function withActionRun(
  sb: SupabaseClient, caller: Caller, kind: string, req: any, res: any,
  run: (res: any) => Promise<any>,
): Promise<any> {
  const body = parseBody(req);
  const runId = String(body.runId ?? "");
  if (!RUN_ID_RE.test(runId)) return await run(res);

  const tracked = await sb.from("github_action_runs").insert({
    id: runId,
    project_id: String(body.projectId ?? ""),
    project_slug: String(body.runSlug ?? "") || null,
    actor_id: caller.id,
    kind,
    label: String(body.runLabel ?? "").slice(0, 200) || null,
  }).then(r => !r.error, () => false);
  if (!tracked) return await run(res);

  // 応答をそのまま記録へ写すために、書き出しを一度こちらで受ける。
  // 3つのハンドラはどれも res.status(...).json(...) しか使わない
  const sent = { status: 200, body: null as any };
  const recorder = {
    status(code: number) { sent.status = code; return this; },
    json(payload: any) { sent.body = payload; return res.status(sent.status).json(payload); },
    setHeader: (k: string, v: string) => res.setHeader(k, v),
  };

  try {
    const out = await run(recorder);
    // ハンドラが自分でエラー応答を返すことがある（権限・GitHub側の失敗）。
    // 投げられたかどうかではなく、返したステータスで成否を決める
    const failed = sent.status >= 400;
    await finishActionRun(sb, runId, caller.id, failed ? "error" : "done",
      failed ? String(sent.body?.error ?? "") : "", sent.body);
    return out;
  } catch (e) {
    const m = e instanceof HttpError ? { message: e.message } : jaMessage(e);
    await finishActionRun(sb, runId, caller.id, "error", m.message, null);
    throw e;
  }
}

/**
 * ブランチ名として使えるかを Git の規則で判定する（git check-ref-format 相当）。
 *
 * GitHub に投げれば 422 は返るが、理由が英語1行で「どこが悪いのか」が分からない。
 * 名前を自由に決められるようにする以上、ここで日本語の理由まで出す。
 * 返り値が null なら使える。
 */
function branchNameError(name: string): string | null {
  if (!name) return "ブランチ名を入力してください。";
  if (name.length > 244) return "ブランチ名が長すぎます。";
  if (/\s/.test(name)) return "ブランチ名に空白は使えません。";
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f~^:?*[\\]/.test(name)) return "ブランチ名に ~ ^ : ? * [ \\ と制御文字は使えません。";
  if (name.startsWith("/") || name.endsWith("/")) return "ブランチ名の先頭と末尾に / は使えません。";
  if (name.includes("//")) return "ブランチ名に / を続けて書くことはできません。";
  if (name.includes("..")) return "ブランチ名に .. は使えません。";
  if (name.includes("@{")) return "ブランチ名に @{ は使えません。";
  if (name === "@") return "ブランチ名を @ だけにすることはできません。";
  if (name.endsWith(".") || name.endsWith(".lock")) return "ブランチ名の末尾に . や .lock は使えません。";
  if (name.split("/").some(seg => seg.startsWith(".") || seg.endsWith(".lock"))) {
    return "ブランチ名の各区切りを . で始めたり .lock で終えたりはできません。";
  }
  return null;
}

/**
 * ブランチの作成（BRU13-054）。
 *
 * ブランチ名は完全に自由。チケットとの紐付けは名前ではなく
 * ticket_github_branches に残した記録で行うので、命名規則に縛る必要がない。
 * この記録があるおかげで、そのブランチから出たPRは名前が何であれチケットへ辿れる
 * （linkByBranch）。
 *
 * 要求する権限は githubBranchPermission = write。マージと分けてあるのは、
 * ブランチは消せば済むのに対し main へのマージは戻せないため。
 */
async function handleCreateBranch(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "branch", { repo: body.repo });

  // refs/heads/ を付けて書く人がいるので、受け取り側で剥がす（弾くほどのことではない）
  const name = String(body.name ?? "").trim().replace(/^refs\/heads\//, "");
  const ticketId = String(body.ticketId ?? "").trim();

  const nameError = branchNameError(name);
  if (nameError) throw new HttpError(400, nameError);

  await assertPermitted(ctx.installationId, "create-branch");
  const token = await installationToken(ctx.installationId);

  // 分岐元。指定が無ければ既定ブランチ。プロジェクト設定より GitHub 側の現在値を優先する
  const repoInfo = await gh(token, `/repos/${ctx.repo}`).catch(() => null);
  const base = String(body.base ?? "").trim()
    || (repoInfo?.default_branch as string | undefined)
    || ctx.defaultBranch || "main";
  if (name === base) throw new HttpError(400, "分岐元と同じ名前のブランチは作成できません。");

  // 分岐元の先端。ここで 404 なら分岐元の指定が間違っている
  const baseRef = await gh(token, `/repos/${ctx.repo}/git/ref/heads/${encodeURIComponent(base)}`)
    .catch(() => null);
  const sha = baseRef?.object?.sha as string | undefined;
  if (!sha) throw new HttpError(400, `分岐元のブランチ「${base}」が見つかりません。`);

  try {
    await gh(token, `/repos/${ctx.repo}/git/refs`, {
      method: "POST",
      body: { ref: `refs/heads/${name}`, sha },
    });
  } catch (e) {
    let { status, message } = jaMessage(e);
    const raw = String((e as Error)?.message ?? "").toLowerCase();
    if (e instanceof GithubError && e.status === 422) {
      status = 409;
      message = raw.includes("already exists")
        ? `ブランチ「${name}」はすでに存在します。別の名前を入力してください。`
        : `ブランチ「${name}」を作成できませんでした。名前をご確認ください。`;
    }
    const block = await explainForbidden(ctx.installationId, "create-branch", e);
    console.error("[github create-branch]", (e as Error)?.message);
    await writeLog(sb, ctx, caller, "create_branch", 0, "error", (e as Error)?.message ?? "");
    if (block) return res.status(403).json({ error: block.message, permission: block });
    return res.status(status).json({ error: message });
  }

  await writeLog(sb, ctx, caller, "create_branch", 0, "ok", `${base} → ${name}`);

  // チケットとの紐付け。ここが「名前を自由にしても紐付きが切れない」ことの本体。
  // 記録に失敗してもブランチ自体は出来ているので、作成そのものは成功として返す
  let linked = false;
  if (ticketId) {
    const { error } = await sb.from("ticket_github_branches").upsert({
      project_id: ctx.id,
      ticket_id: ticketId,
      repo: ctx.repo,
      branch_name: name,
      base_branch: base,
      created_by: caller.id,
      created_by_name: caller.name,
    }, { onConflict: "project_id,repo,branch_name" });
    linked = !error;
    if (error) console.error("[github create-branch link]", error.message);
  }

  return res.status(200).json({
    ok: true,
    name,
    base,
    linked,
    url: `https://github.com/${ctx.repo}/tree/${name.split("/").map(encodeURIComponent).join("/")}`,
  });
}

/**
 * プルリクエストの作成。GitHub の画面へ行かずに Dev Ticket 側で完結させるためのもの。
 * 要求する権限は githubPullPermission = write（BRU13-054 でマージ権限から分離）。
 */
async function handleCreatePull(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "create-pull", { repo: body.repo });
  const r = await createPull(sb, ctx, caller, body);
  return res.status(r.status).json(r.body);
}

/**
 * PR作成の本体。画面からの create-pull と、APIキーからの ticket-pull-create（BRU21-001）で共用する。
 * 入力の誤りは HttpError を投げ、GitHub 側の失敗は status と本文で返す（従来の handleCreatePull と同じ）。
 */
async function createPull(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, body: Record<string, any>,
): Promise<{ status: number; body: Record<string, any>; pr?: any }> {
  const head = String(body.head ?? "").trim();
  const title = String(body.title ?? "").trim();
  const draft = body.draft === true;

  if (!head) throw new HttpError(400, "比較するブランチを選択してください。");
  if (!title) throw new HttpError(400, "タイトルを入力してください。");

  await assertPermitted(ctx.installationId, "create-pull");

  const token = await installationToken(ctx.installationId);
  const base = String(body.base ?? "").trim() || await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  if (head === base) throw new HttpError(400, "比較するブランチとマージ先が同じです。");
  const text = String(body.body ?? "").trim();

  try {
    const pr = await gh(token, `/repos/${ctx.repo}/pulls`, {
      method: "POST",
      body: {
        title,
        head,
        base,
        draft,
        // 誰が Dev Ticket から作ったのかを本文に残す（GitHub上は App 名義になるため）
        body: `${text}${text ? "\n\n" : ""}---\n_Dev Ticket の ${caller.name} が作成${viaLabel(caller)}_`,
      },
    });
    await writeLog(sb, ctx, caller, "create_pull", pr?.number ?? 0, "ok", `${head} → ${base} / ${title}`);
    // 作成した時点で紐付けておく。PR一覧を開かないまま GitHub 側でマージされると、
    // 紐付けが残らずリリース反映の判定材料が無くなるため
    if (pr?.number) await autoLink(sb, ctx.id, ctx.repo, [mapPull(pr)]).catch(() => {});
    return {
      status: 200,
      pr,
      body: {
        ok: true,
        number: pr?.number ?? null,
        url: pr?.html_url ?? null,
        title: pr?.title ?? title,
      },
    };
  } catch (e) {
    // 作成時の 422 は「差分が無い」「既にPRがある」が大半で、
    // マージ時の 422（ブランチ保護）とは意味が違うので専用に訳す
    const raw = String((e as Error)?.message ?? "").toLowerCase();
    let message = jaMessage(e).message;
    let status = jaMessage(e).status;
    if (e instanceof GithubError && e.status === 422) {
      status = 409;
      if (raw.includes("no commits between")) {
        message = `「${head}」には「${base}」との差分がありません。コミットを push してから作成してください。`;
      } else if (raw.includes("already exists")) {
        message = `「${head}」のプルリクエストはすでに作成されています。`;
      } else if (raw.includes("field head") || raw.includes("invalid")) {
        message = `ブランチ「${head}」が見つかりません。一覧を更新して選び直してください。`;
      } else {
        message = "プルリクエストを作成できませんでした。ブランチとマージ先をご確認ください。";
      }
    }
    console.error("[github create-pull]", (e as Error)?.message);
    await writeLog(sb, ctx, caller, "create_pull", 0, "error", (e as Error)?.message ?? "");
    return { status, body: { error: message } };
  }
}

/**
 * マージできない理由。null ならマージできる。
 * 判定は src/app/lib/github.ts の mergeBlockReason と揃えてある（画面と結論が食い違わないように）。
 *
 * conflict を分けて持つのは、まとめてマージを止めた理由が「コンフリクト」なのか
 * 「CI・レビュー待ち」なのかで、人がやることが変わるため。
 */
function mergeBlockReasonOf(p: any): { conflict: boolean; pending: boolean; message: string } | null {
  const at = (conflict: boolean, message: string) => ({ conflict, pending: false, message });
  if (!p) return at(false, "プルリクエストを取得できませんでした。");
  if (p.merged_at || p.merged) return at(false, "すでにマージされています。");
  if (p.state && p.state !== "open") return at(false, "クローズ済みのためマージできません。");
  if (p.draft) return at(false, "Draft のためマージできません。");
  if (p.mergeable === false || p.mergeable_state === "dirty") {
    return at(true, "コンフリクトがあります。GitHub上で解消してください。");
  }
  switch (p.mergeable_state) {
    // CIが走っている間も blocked になる（PR作成・push の直後）。その場合は待てば通るので、
    // 「足りない」と断定せず、やり直せば通ることもあると添える（BRU17-007）
    case "blocked": return at(false, "必須チェックまたはレビュー承認が不足しています。CIが実行中の場合は、完了してからもう一度お試しください。");
    case "behind": return at(false, "ベースブランチより古いため更新が必要です。");
    case "draft": return at(false, "Draft のためマージできません。");
    // 「まだ計算が終わっていない」だけで、マージできないと決まったわけではない。
    // 呼ぶ側が pending を見て、待つのか先へ進むのかを決める（BRU13-042）
    case "unknown":
      return { conflict: false, pending: true, message: "GitHub側でマージ可否を判定中です。少し待ってから再度お試しください。" };
    default: return null;
  }
}

/** マージ前チェックの1件分の結果 */
interface PrecheckRow {
  number: number;
  title: string;
  ok: boolean;
  /** コンフリクトが理由かどうか */
  conflict: boolean;
  reason?: string;
  /**
   * 失敗しているチェックがある場合（層A）。
   *
   * ok とは別に持つ。ブランチ保護が無いリポジトリでは GitHub が clean を返すので
   * ok は true のままだが、そのままマージすると本番に届かない。
   * level が "block" のときだけ ok も false にする。
   */
  checkGate?: CheckGate;
  /** 権限不足などでチェックを確認できなかった情報源。空でなければ「問題なし」と言い切らない */
  checkUnavailable?: string[];
  /**
   * 試しマージで分かった「このPRより先に積んだPR」（BRU13-042）。
   * 単体では通るのに、この順番だと通らない、を画面で言い分けるために持つ。
   */
  conflictAfter?: number[];
  /** 試しマージに使う。画面では使わないがサーバー内で持ち回る */
  headSha?: string;
  /** マージ先ブランチ。マージ先ごとに試しマージを分けるために持つ */
  base?: string;
  /** PRのブランチ。マージの方式を決めるために持つ（ENHA2-061-5） */
  head?: string;
}

/**
 * マージ前の状態チェック（1件）。
 *
 * GitHub のマージ可否は「聞かれてから」計算されるため、判定中（unknown）なら引き直す。
 * それでも決まらないものは「判定中」として止める。分からないまま実行すると、
 * まとめてマージの途中でコンフリクトに当たり、一部だけ入った状態になる（BRU13-038）。
 *
 * poll=false は「決まっていなくても待たない」。まとめてマージの実行ループで使う。
 * 1件マージするたびにマージ先が動き、残り全部の計算がやり直しになるため、
 * ここで毎回待つと件数ぶんの待ち時間が積み上がる。ループ側は捨てブランチでの
 * 試しマージを通してあるので、判定中でもそのまま実行してよい（BRU13-042）。
 */
async function fetchPullForMerge(token: string, repo: string, number: number, poll = true) {
  let last = await gh(token, `/repos/${repo}/pulls/${number}`);
  if (!poll) return last;
  for (const wait of MERGEABLE_POLL_MS) {
    if (!needsMergeableRetry(last)) return last;
    await sleep(wait);
    last = await gh(token, `/repos/${repo}/pulls/${number}`).catch(() => last);
  }
  return last;
}

async function precheckPull(
  token: string, repo: string, number: number, mode: RequireChecksMode = "off",
): Promise<PrecheckRow> {
  try {
    const p = await fetchPullForMerge(token, repo, number);
    const blocked = mergeBlockReasonOf(p);

    // 失敗チェックの判定（層A）。コンフリクト等で既に止まっているなら見に行かない
    // （余計なリクエストを増やさない。止める理由はもう決まっている）。
    // Deployments までは見ない。まとめてマージでPR件数ぶん走るので、
    // 1件あたりのリクエストを増やさない（blocked は commit status 側に出る）
    let gate: CheckGate | null = null;
    let unavailable: string[] = [];
    if (!blocked && mode !== "off") {
      const sum = await summarizeSha(token, repo, String(p?.head?.sha ?? ""));
      gate = checkGateOf(mode, sum);
      unavailable = sum.unavailable;
    }

    return {
      number,
      title: p?.title ?? `#${number}`,
      // "block" のときだけマージ自体を止める。warn / reason は画面で判断させる
      ok: !blocked && gate?.level !== "block",
      conflict: !!blocked?.conflict,
      headSha: String(p?.head?.sha ?? ""),
      base: String(p?.base?.ref ?? ""),
      head: String(p?.head?.ref ?? ""),
      ...(blocked ? { reason: blocked.message } : {}),
      ...(gate ? { checkGate: gate, ...(gate.level === "block" ? { reason: checkGateMessage(gate, number) } : {}) } : {}),
      ...(unavailable.length ? { checkUnavailable: unavailable } : {}),
    };
  } catch (e) {
    // 取得そのものに失敗したものも「確認できていない」ので通さない
    return { number, title: `#${number}`, ok: false, conflict: false, reason: jaMessage(e).message };
  }
}

/** リクエストで渡されたPR番号の配列を検証して重複を潰す */
function parseMergeNumbers(raw: unknown): number[] {
  const numbers = Array.from(new Set((Array.isArray(raw) ? raw : [])
    .map((n: unknown) => Number(n)).filter((n: number) => Number.isInteger(n) && n > 0)));
  if (!numbers.length) throw new HttpError(400, "マージする対象が選択されていません。");
  if (numbers.length > MAX_BULK_MERGE) {
    throw new HttpError(400, `一度にマージできるのは${MAX_BULK_MERGE}件までです。`);
  }
  return numbers;
}

/**
 * マージ前のコンフリクトチェックだけを行う（実行はしない）。
 *
 * 1件でもコンフリクトしていたら1件もマージしない、を画面側から確かめるための入口。
 * マージ本体（merge / merge-bulk）も同じチェックを実行直前に必ずやり直す。
 */
async function handleMergePrecheck(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const numbers = parseMergeNumbers(body.numbers);

  const token = await installationToken(ctx.installationId);
  const [results, methods] = await Promise.all([
    Promise.all(numbers.map(n => precheckPull(token, ctx.repo, n, ctx.requireChecksMode))),
    flowMethods(sb, token, ctx.id, ctx.repo),
  ]);
  const forced = results.filter(r => r.base && methods.forced(r.head ?? "", r.base));
  if (!methods.allowed) for (const r of forced) if (r.ok) Object.assign(r, { ok: false, reason: mergeCommitRefused(ctx.repo) });

  return res.status(200).json({
    ok: results.every(r => r.ok),
    // 全件が、選んだ方式にかかわらずマージコミットで入る。画面は方式の表示をこれに合わせる
    ...(forced.length && forced.length === results.length ? { forcedMethod: "merge" } : {}),
    conflicts: results.filter(r => r.conflict).length,
    blocked: results.filter(r => !r.ok && !r.conflict).length,
    // 失敗チェックがあり、理由を書けば通せる状態（層A）。画面はここを見て入力欄を出す
    needsReason: results.some(r => r.checkGate?.level === "reason"),
    checkWarnings: results.filter(r => r.checkGate).length,
    requireChecksMode: ctx.requireChecksMode,
    results,
  });
}

/**
 * 層A: 失敗しているチェックのままマージしようとしていないかを、実行直前にもう一度見る。
 *
 * ブランチ保護（Required status checks）が未設定のリポジトリでは、チェックが真っ赤でも
 * GitHub は mergeable_state=clean を返す。つまり GitHub 側には関門が無く、
 * ここが唯一の関門になる。実際に、失敗が積み上がったまま11件がマージされて
 * 本番へ何も届かない状態が11日間続いた。
 *
 * 止める場合は HttpError を投げる。理由を書いて押し切った場合は監査ログに必ず残す
 *（残さないと「毎回みんな押し切っている」ことに誰も気付けない）。
 */
async function enforceCheckGate(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller,
  token: string, pull: any, number: number, reason: string,
): Promise<CheckGate | null> {
  if (ctx.requireChecksMode === "off") return null;

  const sum = await summarizeSha(token, ctx.repo, String(pull?.head?.sha ?? ""));
  const gate = checkGateOf(ctx.requireChecksMode, sum);
  if (!gate) return null;

  const row: PrecheckRow = {
    number,
    title: pull?.title ?? `#${number}`,
    ok: gate.level !== "block",
    conflict: false,
    reason: checkGateMessage(gate, number),
    checkGate: gate,
    checkUnavailable: sum.unavailable,
  };
  // 形は merge-precheck と揃える。画面側が同じ表示を使い回せるように
  const payload = (needsReason: boolean) => ({
    precheck: {
      ok: false, conflicts: 0, blocked: 1,
      needsReason, checkWarnings: 1, requireChecksMode: ctx.requireChecksMode,
      results: [row],
    },
  });

  if (gate.level === "block") {
    await writeLog(sb, ctx, caller, "merge", number, "blocked", `checks / ${gate.failed.join(" / ")}`);
    throw new HttpError(409, checkGateMessage(gate, number), payload(false));
  }
  if (gate.level === "reason" && !reason) {
    throw new HttpError(409, checkGateMessage(gate, number), payload(true));
  }

  await writeLog(sb, ctx, caller, "merge", number, "override",
    `checks / ${gate.failed.slice(0, 3).join(" / ")}${reason ? ` / 理由: ${reason}` : ""}`);
  return gate;
}

/** 押し切るときの理由。長すぎるものは監査ログの都合で切る */
function overrideReason(body: Record<string, any>): string {
  return String(body?.reason ?? "").trim().slice(0, 300);
}

/** 画面が SQL の一覧を作ったとき・流したときの、PR の先頭のコミット（KAIZEN202612-054）。違っていたらマージしない */
function assertSameHead(heads: unknown, number: number, now: unknown) {
  const was = String((heads as any)?.[number] ?? "");
  if (!was || was === String(now ?? "")) return;
  throw new HttpError(409, `SQL の一覧を確かめたあとに、PR #${number} に新しい変更が入ったので、マージしていません。もう一度、SQL の一覧を確かめてから、やり直してください。`);
}

/**
 * マージしたPRの紐付け行を「マージ済み」にする。
 *
 * チケット詳細の「マージする」ボタンは ticket_github_links.state だけを見て出している。
 * syncReleasesNow が state を直すのは「リリース待ち → リリース済み」へ進めたチケットのPRだけで、
 * 既にリリース済みのチケットへ追加したPRや、他にオープンなPRが残っているチケットのPRは
 * Webhook が届くまで「オープン」のまま残り、マージ済みなのにボタンが出続けていた。
 * マージした事実はここで分かっているので、Webhook を待たずに書く。
 *
 * 表示用の更新なので、書けなくてもマージの結果は変えない。
 */
async function markLinksMerged(sb: SupabaseClient, projectId: string, repo: string, numbers: number[]) {
  if (!numbers.length) return;
  try {
    // 別のリポジトリの同じ番号のPRまで「マージ済み」にしない（KAIZEN202612-013）
    let q = sb.from("ticket_github_links").update({ state: "merged" })
      .eq("project_id", projectId).eq("kind", "pull").in("number", numbers);
    if (await hasLinkRepoColumn(sb)) q = q.eq("repo", repo);
    await q;
  } catch { /* 表示用。落ちてもマージの結果には影響させない */ }
}

/**
 * main・production へ直接入れるために作った一時的なブランチ（hotfix）を、マージのあとに消す（ENHA2-061-3）。
 * 消すのは、AIで実装で用意したもの（分岐元を記録してあるもの）だけ。人が作った hotfix/… は消さない。
 * マージのあとに新しいコミットが積まれていたら残す。消せなくてもマージの結果は変えない。PRは残る。
 */
async function dropHotfixBranch(sb: SupabaseClient, token: string, projectId: string, repo: string, pr: any) {
  try {
    const name = String(pr?.head?.ref ?? "");
    if (!name || !(pr?.merged_at || pr?.merged) || !await flowReady(sb)) return;
    if (String(pr.head?.repo?.full_name ?? repo).toLowerCase() !== repo.toLowerCase()) return;
    const b = await findFlowBranch(sb, projectId, repo, name);
    if (!b || b.kind !== "hotfix" || !b.base_sha || b.deleted_at) return;
    const head = await readHead(repoGh(token, repo), name);
    if (head && head !== pr.head?.sha) return;
    if (head) await gh(token, `/repos/${repo}/git/refs/heads/${name.split("/").map(encodeURIComponent).join("/")}`, { method: "DELETE" });
    await patchFlowBranch(sb, b.id, { head_sha: pr.head?.sha ?? b.head_sha, deleted_at: new Date().toISOString() });
  } catch (e) {
    console.error("[github flow] hotfix", (e as Error)?.message);
  }
}

async function handleMerge(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const number = Number(body.number ?? 0);
  const method = ["merge", "squash", "rebase"].includes(body.method) ? body.method : "squash";
  if (!number) throw new HttpError(400, "PR番号が不正です。");
  const r = await mergePull(sb, ctx, caller, number, method, overrideReason(body), { heads: body.heads, checkOnly: body.checkOnly === true });
  return res.status(r.status).json(r.body);
}

/**
 * 本番のブランチへのマージなら、デプロイの進み具合を追うためのコミットを返す（KAIZEN202612-058）。
 * 本番のブランチは、控えてある名前（ENHA2-061）か、無ければリポジトリの既定のブランチ。
 * dev・stg などへのマージでは null（画面はモーダルを出さない）。
 */
async function deployTrackOf(
  sb: SupabaseClient, ctx: ProjectCtx, base: string, sha: string | null,
): Promise<{ sha: string; branch: string; repo: string } | null> {
  if (!sha || !base) return null;
  const saved = await savedProdBranches(sb, [ctx.id]).catch(() => new Map<string, string>());
  const prod = saved.get(`${ctx.id}|${ctx.repo.toLowerCase()}`) ?? ctx.defaultBranch;
  return prod && base === prod ? { sha, branch: base, repo: ctx.repo } : null;
}

/**
 * 1件のマージの本体。画面からの merge と、APIキーからの ticket-merge（BRU21-001）で共用する。
 * マージ前の確認（権限・衝突・CI・層A）で止めるときは HttpError を投げ、
 * GitHub 側の失敗は status と本文で返す（従来の handleMerge と同じ）。
 */
async function mergePull(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller,
  number: number, requested: "merge" | "squash" | "rebase", reason: string,
  /** heads … assertSameHead を参照。checkOnly … マージできるかを確かめるだけで、マージしない（先に SQL を流すとき） */
  opts?: { closeInSimple?: boolean; heads?: unknown; checkOnly?: boolean },
): Promise<{ status: number; body: Record<string, any> }> {
  // GitHub を叩く前に権限で止める。実行して初めて分かる状態にしない。
  // 止めた事実もログに残す。残さないと「誰も直さないまま何度も起きている」ことに気付けない
  const pre = await permissionBlock(ctx.installationId, "merge");
  if (pre) {
    await writeLog(sb, ctx, caller, "merge", number, "blocked", `permission:${pre.scope} / ${pre.missing.map(m => m.key).join(",")}`);
    throw new HttpError(403, pre.message, { permission: pre });
  }

  const token = await installationToken(ctx.installationId);
  // 判定中のまま実行しない。1件のマージでも、実行してから初めてコンフリクトに気付く状態は作らない
  const p = await fetchPullForMerge(token, ctx.repo, number);

  const preBlock = mergeBlockReasonOf(p);
  if (preBlock) {
    await writeLog(sb, ctx, caller, "merge", number, "blocked", `precheck / ${preBlock.message}`);
    if (preBlock.conflict) await recordConflict(sb, ctx.id, ctx.repo, p, preBlock.message);
    // 形は merge-precheck と揃える。画面側が同じ表示を使い回せるように
    throw new HttpError(409, preBlock.message, {
      precheck: {
        ok: false,
        conflicts: preBlock.conflict ? 1 : 0,
        blocked: preBlock.conflict ? 0 : 1,
        // GitHub がまだ計算している。少し待てば通るかもしれない（KAIZEN202612-055）
        ...(preBlock.pending ? { pending: true } : {}),
        results: [{ number, title: p?.title ?? `#${number}`, ok: false, conflict: preBlock.conflict, reason: preBlock.message }],
      },
    });
  }

  // dev・stg のあるリポジトリのブランチどうしは、選ばれた方式にかかわらずマージコミットで入れる（ENHA2-061-5）
  const methods = await flowMethods(sb, token, ctx.id, ctx.repo);
  const forced = methods.forced(String(p?.head?.ref ?? ""), String(p?.base?.ref ?? ""));
  const method = forced ? "merge" : requested;
  if (method !== requested && !methods.allowed) {
    await writeLog(sb, ctx, caller, "merge", number, "blocked", "merge commit not allowed");
    throw new HttpError(409, mergeCommitRefused(ctx.repo));
  }

  // 層A。ここを通さないと、失敗したままのPRが黙って本番ブランチへ入る
  await enforceCheckGate(sb, ctx, caller, token, p, number, reason);
  assertSameHead(opts?.heads, number, p.head?.sha);
  if (opts?.checkOnly) return { status: 200, body: { ok: true, checked: true, sha: null } };

  const retry = { refreshed: false };
  try {
    const result = await runWithFreshToken(ctx.installationId, retry, t =>
      gh(t, `/repos/${ctx.repo}/pulls/${number}/merge`, {
        method: "PUT",
        body: {
          merge_method: method,
          // rebase は commit_title/message を受け付けないため付けない
          ...(method === "rebase" ? {} : {
            commit_title: `${p.title} (#${number})`,
            commit_message: `Merged via Dev Ticket by ${caller.name}${caller.viaApiKey ? " (API key)" : ""}`,
          }),
          sha: p.head?.sha,
        },
      }));
    await writeLog(sb, ctx, caller, "merge", number, "ok", `${method} / ${result?.sha ?? ""}`);
    await markLinksMerged(sb, ctx.id, ctx.repo, [number]);
    const tickets = await afterFlowMerges(sb, token, ctx, ctx.repo, [number], { actor: caller.name, closeInSimple: opts?.closeInSimple });
    // マージした直後に「リリース待ち → リリース済み」を反映する
    await syncReleasesNow(sb, ctx.id);
    const deploy = await deployTrackOf(sb, ctx, String(p?.base?.ref ?? ""), result?.sha ?? null);
    return { status: 200, body: { ok: true, sha: result?.sha ?? null, ...(tickets.length ? { tickets } : {}), ...(deploy ? { deploy } : {}) } };
  } catch (e) {
    const block = await explainForbidden(ctx.installationId, "merge", e);
    const m = jaMessage(e);
    await writeLog(sb, ctx, caller, "merge", number, "error", (e as Error)?.message ?? "");
    if (forced && e instanceof GithubError && MERGE_COMMIT_REFUSED_RE.test(e.message)) {
      return { status: 409, body: { error: mergeCommitRefused(ctx.repo) } };
    }
    return {
      status: block ? 403 : m.status,
      body: block ? { error: block.message, permission: block } : { error: m.message },
    };
  }
}

// ── APIキーからのPR作成・マージ（BRU21-001） ──────────────────
//
// 「AIで実装」の手順書で、AI が gh pr create / gh pr merge を使う代わりに呼ぶ入口。
// 画面の「PRを作成」「マージ」と同じ処理（createPull / mergePull）を通すので、
// PRとマージコミットは GitHub App の bot 名義になり、衝突・CI・層Aの確認もそのまま効く。
// 違いは、呼び出し元をAPIキーの発行者で組み立てることと、対象をチケット1件に縛ること。

/** WBS は英数字とハイフンだけ（ticketsByWbs の ilike に _ や % を混ぜないため） */
const API_WBS_RE = /^[A-Za-z0-9-]+$/;

/** APIキーのプロジェクトの中から、WBS でチケットを1件引く（api/v1 の lookupTicket と同じ結論にする） */
async function ticketForApiKey(sb: SupabaseClient, projectId: string, wbs: string): Promise<{ id: string; wbs: string }> {
  if (!wbs) throw new HttpError(400, "wbs（チケット番号）は必須です。");
  if (!API_WBS_RE.test(wbs)) throw new HttpError(400, `wbs の形式が正しくありません: ${wbs}`);
  const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", projectId);
  const rows = await ticketsByWbs(sb, (sprints ?? []).map(s => (s as any).id), [wbs], "id, wbs");
  const exact = rows.filter(r => r.wbs === wbs);
  const hit = exact.length ? exact : rows;
  if (!hit.length) throw new HttpError(404, `チケット「${wbs}」がこのAPIキーのプロジェクトに見つかりません。`);
  if (hit.length > 1) throw new HttpError(409, `WBS「${wbs}」のチケットが複数あります。`);
  return { id: String(hit[0].id), wbs: String(hit[0].wbs) };
}

/** 同じPRで実装したチケット（wbsList）。指定した wbs 自身も含めて、重なりを除いた id を返す */
async function ticketsForPull(sb: SupabaseClient, projectId: string, ticket: { id: string }, raw: unknown): Promise<string[]> {
  const list = Array.from(new Set((Array.isArray(raw) ? raw : []).map(w => String(w ?? "").trim()).filter(Boolean)));
  if (list.length > 100) throw new HttpError(400, "wbsList に入れられるのは100件までです。");
  const ids = [ticket.id];
  for (const w of list) ids.push((await ticketForApiKey(sb, projectId, w)).id);
  return Array.from(new Set(ids));
}

/** ブランチ名にチケット番号が入っているか。T-012 が T-0123 に当たらないよう、前後が番号の続きでないことも見る */
function branchHasWbs(head: string, wbs: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9])${wbs}(?![0-9])`, "i").test(head);
}

async function handleApiKeyAction(sb: SupabaseClient, resource: string, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "POST を使ってください。");
  const auth = await authenticateApiKey(sb, req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });

  const key = auth.key;
  // ブランチの状態を読むだけなので、APIキーの権限は問わない（KAIZEN202612-074）
  if (resource === "ticket-branch-state") {
    const body = parseBody(req);
    const ticket = await ticketForApiKey(sb, key.project_id, String(body.wbs ?? "").trim());
    return handleTicketBranchState(sb, await callerFromApiKey(sb, key), key, ticket, body, res);
  }
  const what = resource === "ticket-merge" ? "PRをマージ" : resource === "ticket-sql-run" ? "SQLを実行" : resource === "ticket-sql-count" ? "DB の件数を読むことが" : "PRを作成";
  if (key.scope !== "full") {
    throw new HttpError(403, `このAPIキー（権限: ${SCOPE_LABEL[key.scope]}）では${what}できません。権限が「すべて」のキーを発行して使ってください。`);
  }
  const caller = await callerFromApiKey(sb, key);
  const body = parseBody(req);
  const ticket = await ticketForApiKey(sb, key.project_id, String(body.wbs ?? "").trim());

  return resource === "ticket-merge" ? handleTicketMerge(sb, caller, key, ticket, body, res)
    : resource === "ticket-sql-run" ? handleTicketSqlRun(sb, caller, key, ticket, body, res)
    : resource === "ticket-sql-count" ? handleTicketSqlCount(sb, caller, key, ticket, body, res)
      : handleTicketPullCreate(sb, caller, key, ticket, body, res);
}

/**
 * POST /api/github/ticket-pull-create { wbs, head, title, body?, base?, repo?, wbsList? }
 *
 * wbsList … 1本の開発ブランチでまとめて実装したチケット（ENHA2-061-3）。全部をこのPRに紐づける。
 * repo … PRを作るリポジトリ。省略したらメイン。登録していなければ 400（KAIZEN202612-013）。
 * bot 名義でPRを作り、そのままチケットへ紐づける。
 * 作るのは、ブランチの記録（ENHA2-061-1）にあるブランチか、名前にチケット番号が入ったブランチだけ。
 * どちらでもないと、どのチケットのPRかを後から辿れなくなるため 400 にする。
 * 記録にあるブランチは、base を省略したら記録の入れ先に向ける。
 */
async function handleTicketPullCreate(
  sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string },
  body: Record<string, any>, res: any,
) {
  const head = String(body.head ?? "").trim();
  if (!head) throw new HttpError(400, "head（push したブランチ名）は必須です。");
  const ctx = await projectContext(sb, caller, key.project_id, "create-pull", { repo: body.repo });
  const ready = await flowReady(sb);
  const rec = ready ? await findFlowBranch(sb, ctx.id, ctx.repo, head) : null;
  if (!rec && !branchHasWbs(head, ticket.wbs)) {
    throw new HttpError(400, `ブランチ名「${head}」にチケット番号「${ticket.wbs}」が入っていないため、PRを作成しません。ブランチ名に ${ticket.wbs} を含めてください。`);
  }
  const base = String(body.base ?? "").trim() || rec?.parent_branch || undefined;
  // KAIZEN202612-074 main にマージ済み・マージ中の開発ブランチには積ませない（最後の砦）。環境（dev など）へ出す PR だけを見る
  if (ready && base && (rec?.kind ?? (head.startsWith("hotfix/") ? "hotfix" : "dev")) === "dev") {
    const token = await installationToken(ctx.installationId);
    const f = repoGh(token, ctx.repo);
    const topo = await readTopo(sb, f, ctx.id, ctx.repo, await defaultBranchOf(token, ctx.repo, ctx.defaultBranch));
    if (topo.base && topo.envs.includes(base)) {
      const m = await liveBaseMerge(ctx, f, await loadFlowRows(sb, ctx.id, ctx.repo), topo.base, head);
      if (m) throw new HttpError(409, `${baseMergeMessage(head, topo.base, m)}PR は作っていません。`);
    }
  }
  const ticketIds = await ticketsForPull(sb, key.project_id, ticket, body.wbsList);
  // PRを作った時点の自動の紐付けに間に合うよう、先にブランチへ入れておく
  if (rec) await addFlowTickets(sb, ctx.id, rec.id, ticketIds);

  // 同じ開発ブランチに2件目を入れたときは、前のPRが開いたまま残っていることがある。GitHub は同じ組のPRを
  // 2つ作れないので、そのPRを使う（push した変更はもう入っている）
  const open = rec && base ? await openPullOf(ctx, head, base) : null;
  const r = open
    ? { status: 200, pr: open, body: { ok: true, number: open.number, url: open.html_url ?? null, title: open.title ?? "", reused: true } as Record<string, any> }
    : await createPull(sb, ctx, caller, { head, title: body.title, body: body.body, base });
  if (r.status !== 200 || !r.pr?.number) return res.status(r.status).json(r.body);
  if (ready) {
    await recordTicketPull(sb, ctx, caller, rec, ticketIds, r.pr, !!open)
      .catch(e => console.error("[github flow record]", (e as Error)?.message));
  }

  // 指定されたチケットへ紐づける。createPull の autoLink はWBSの綴りが割れていると候補止まりになるため、
  // ここで確実に付ける。人が手で付けた紐づけ（auto_linked=false）は上書きしない
  const pr = r.pr;
  let linked = false;
  let linkError: string | null = null;
  try {
    const hasRepo = await hasLinkRepoColumn(sb);
    for (const ticketId of ticketIds) {
      let prevQ = sb
        .from("ticket_github_links").select("auto_linked")
        .eq("project_id", ctx.id).eq("ticket_id", ticketId).eq("kind", "pull").eq("number", pr.number);
      if (hasRepo) prevQ = prevQ.eq("repo", ctx.repo);
      const { data: prev } = await prevQ.maybeSingle();
      if (prev?.auto_linked === false) continue;
      const { error } = await sb.from("ticket_github_links").upsert(withLinkRepo(hasRepo, {
        project_id: ctx.id,
        ticket_id: ticketId,
        kind: "pull",
        number: pr.number,
        title: pr.title ?? "",
        state: "open",
        url: pr.html_url ?? "",
        auto_linked: true,
        auto_reason: "AIで実装（APIからPR作成）",
      } as Record<string, unknown>, ctx.repo), { onConflict: linkConflict(hasRepo) });
      if (error) linkError = error.message;
    }
    linked = !linkError;
  } catch (e) {
    linkError = (e as Error)?.message ?? String(e);
  }

  return res.status(200).json({
    ...r.body,
    wbs: ticket.wbs,
    linked,
    ...(linkError ? { linkError: `PRは作成しましたが、チケットへの紐づけに失敗しました: ${linkError}` } : {}),
  });
}

/** そのブランチからマージ先へ向けて、もう開いているPR。無ければ null */
async function openPullOf(ctx: ProjectCtx, head: string, base: string): Promise<any | null> {
  const token = await installationToken(ctx.installationId);
  const owner = ctx.repo.split("/")[0];
  const list = await gh(token,
    `/repos/${ctx.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${head}`)}&base=${encodeURIComponent(base)}&per_page=10`);
  return (Array.isArray(list) ? list : []).find(p => p?.head?.ref === head && p?.base?.ref === base) ?? null;
}

/**
 * AI が作ったPRを、ブランチの流れの記録に残す（ENHA2-061-1）。
 * 記録に無いブランチ（今までどおりの feature/〈番号〉）も、チケット1件が入った開発ブランチとして足す。
 * チケットの「実装し終えた」時刻は GitHub の時計に合わせる（マージの時刻と前後を比べるため）
 */
async function recordTicketPull(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, rec: FlowBranchRow | null, ticketIds: string[], pr: any, reused: boolean,
) {
  const head = String(pr.head?.ref ?? "");
  const base = String(pr.base?.ref ?? "");
  const sha = pr.head?.sha ?? null;
  const kind = rec?.kind ?? (head.startsWith("hotfix/") ? "hotfix" : "dev");
  const id = await saveFlowBranch(sb, ctx.id, ctx.repo, {
    name: head, kind, headSha: sha, ...(rec ? {} : { parent: base, by: { id: caller.id, name: caller.name } }),
  });
  await addFlowTickets(sb, ctx.id, id, ticketIds);
  await markImplemented(sb, id, ticketIds, String((reused ? pr.updated_at : pr.created_at) ?? new Date().toISOString()), sha);
  const rows = await loadFlowRows(sb, ctx.id, ctx.repo);
  await saveFlowMerge(sb, ctx.id, ctx.repo, Number(pr.number), {
    source_branch: head, target_branch: base, head_branch: head, head_sha: sha, state: "open",
    direct: kind === "hotfix", ticket_ids: ticketIdsOf(rows, head), message: null,
    ...(pr.created_at ? { created_at: pr.created_at } : {}), actor_name: `${caller.name}${viaLabel(caller)}`,
  });
  await linkByFlow(sb, ctx.id, ctx.repo, [mapPull(pr)]);
  await touchFlow(sb, ctx.id, ctx.repo);
}

// ── ブランチの流れ（ENHA2-061） ───────────────────────────────

/** リポジトリの既定ブランチ。GitHub の今の値を優先し、読めなければ控えの値 */
async function defaultBranchOf(token: string, repo: string, saved: string): Promise<string> {
  const info = await gh(token, `/repos/${repo}`).catch(() => null);
  return String(info?.default_branch || saved || "main");
}

/**
 * 本番のブランチ（ENHA2-061-2）。Vercel の設定か GitHub のデプロイの記録から決め、分からなければ既定ブランチ。
 * pending … 本番のブランチを変えたあとで、その内容がまだ公開されていない（ENHA2-063-4）
 * GitHub を読めず、前に分かった値も無いときは例外を投げる（本番を取り違えたまま先へ進めない）
 */
async function prodBranchOf(
  sb: SupabaseClient, token: string, projectId: string, repo: string, defaultBranch: string,
): Promise<{ branch: string; pending: boolean }> {
  const p = await prodBranchFor(sb, repoGh(token, repo), projectId, repo, defaultBranch, { strict: true });
  return { branch: p.branch ?? defaultBranch, pending: p.pending };
}

/**
 * Vercel のログインを求める保護（Vercel Authentication）がかかっているか（KAIZEN202612-087）。
 * DB には保存せず、本番のブランチの控え（prod_info）と同じ読み直しの間隔で Vercel のプロジェクトから読む。分からなければ null
 */
async function vercelSso(sb: SupabaseClient, link: VercelLink | null): Promise<boolean | null> {
  if (!link) return null;
  return (await vercelProd(sb, link))?.sso ?? null;
}

/**
 * GET /api/github/flow-state?projectId=&repo=&light=1&reload=1
 *
 * どのチケットがどのブランチ・どの親まで入っているかを、GitHub の今の状態から読んで返す。
 * 切り替える前からある feature/〈番号〉 のブランチと開いているPRも、ここで記録に取り込む。
 * SQL（supabase/add_github_branch_flow.sql）を当てる前は { ready: false } だけを返す。
 * light  … PRの記録だけで求め、コミットの比較をしない（AIで実装のモーダル用）
 * reload … 本番のブランチも決め直す（画面の「読み直す」）
 * urls    … 環境の URL。①登録したもの（envUrls）②Vercel から読み取ったもの（vercel.urls）③デプロイの記録のもの、の順
 * envUrls … 登録した URL だけ。null なら DB の準備がまだなので、画面は登録の入口を出さない
 * envs・next・entry・base … 親のうちの環境・親ごとの「次に進む先」・最初に入れられる親・環境の先の親（main）。マージできる組み合わせは next で決まる
 * envSettings … 環境の設定（ENHA2-062）。null なら DB の準備がまだなので、画面は環境を追加・編集する入口を出さない
 * vercel.dbs … 環境ごとに選んだ DB の接続先（名前と進み具合だけ。値は入れない）。null なら DB の準備がまだ
 * vercel  … Vercel 連携（ENHA2-063）。結びつけていなければ null。state が ok 以外なら、画面に「つなぎ直してください」を出す
 * vercel.protected … Vercel のログインを求める保護がかかっているか。分からなければ null（KAIZEN202612-087）
 * places  … 環境ごとの場所（KAIZEN202612-050）。未設定の環境は null。places そのものが null なら DB の準備がまだ（今までどおりに出す）
 * deploys … 環境ごとのメモと、GitHub Actions から自動でセットした環境のワークフロー名（KAIZEN202612-082）。places と同じく、DB の準備がまだなら null
 * prod.pending … 本番のブランチを変えたあとで、まだ公開されていない（公開しているのは prod.live）
 * prod.branch が null … デプロイの記録からは分からない。判定には既定ブランチを使い（releaseBranch）、
 *                       画面は prod.help から直し方か理由を出す
 */
async function handleFlowState(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { repo: req.query?.repo });
  if (!await flowReady(sb)) return res.status(200).json({ ready: false });
  // 読んでいる間に知らせが来ても見落とさないよう、目印は GitHub を読む前の値を返す
  const [{ data: mark }, envUrls, vercel, places] = await Promise.all([
    sb.from("github_flow_repos").select("changed_at").eq("project_id", ctx.id).eq("repo", ctx.repo).maybeSingle(),
    loadEnvUrls(sb, ctx.id, ctx.repo),
    loadLink(sb, ctx.organizationId, ctx.repo),
    loadEnvPlaces(sb, ctx.id, ctx.repo),
  ]);

  const token = await installationToken(ctx.installationId);
  const defaultBranch = await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  const f = repoGh(token, ctx.repo);
  const flow = await readFlow(sb, f, ctx.id, ctx.repo, defaultBranch, { light: req.query?.light === "1" });
  const { topo } = flow;
  const prod = await prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { fresh: req.query?.reload === "1", parents: topo.heads });
  const [readUrls, dbs] = vercel ? await Promise.all([
    vercelUrls(sb, vercel, topo.parents, { fresh: req.query?.reload === "1" }), loadEnvDbs(sb, vercel),
  ]) : [{}, null];
  const autoUrls = withoutElsewhere(readUrls, places);
  const sso = await vercelSso(sb, vercel);
  return res.status(200).json({
    ready: true, repo: ctx.repo, parents: topo.parents, defaultBranch,
    envs: topo.envs, next: topo.next, entry: topo.entry, base: topo.base, configured: topo.configured,
    simple: topo.parents.length === 1,
    prod: { branch: prod.branch, help: prod.help, live: prod.live, pending: prod.pending }, releaseBranch: prod.branch ?? defaultBranch,
    urls: { ...prod.urls, ...autoUrls, ...envUrls }, envUrls,
    envSettings: topo.ready ? topo.settings : null,
    vercel: vercel && { state: vercel.conn.state, urls: autoUrls, canChangeProd: prod.fromVercel, dbs, protected: sso },
    places: places && Object.fromEntries(topo.parents.map(b => [b, placeOf(places, vercel, b).place])),
    // 「AIで実装」「AIで手直し」の手順書のデプロイの手順に使う（KAIZEN202612-082）。
    // memo … インフラのメモ（デプロイの手順）／workflow … GitHub Actions から自動でセットした環境のワークフロー名
    deploys: places && Object.fromEntries(topo.parents.map(b => {
      const p = placeOf(places, vercel, b);
      return [b, { memo: p.memo, workflow: actionsWorkflowOf(p) }];
    })),
    // 本番のブランチに入ったあと、反映を確かめてからクローズにするか（層B）
    layerB: ctx.deployCheckMode === "gate",
    // ブランチの名前を変えるボタンを出すか（KAIZEN202612-112）。ブランチを作れる人と同じ（環境のブランチ・main・production も同じ）。
    // locked … 次の環境にマージしたあとで、名前を変えられない開発ブランチ・まとめのブランチ。ボタンを押せない形で出す（KAIZEN202612-116）。
    // ほかの細かい判定（本番・進行中のチケット など）は、ボタンを押したときに flow-rename の check で行う
    rename: {
      branches: ctx.perms.branch === "write",
      envs: ctx.perms.branch === "write" && topo.ready,
      locked: renameLockedBranches(flow.rows, topo),
    },
    ...flow.view, stopped: flow.stopped, partial: flow.partial,
    changedAt: (mark as any)?.changed_at ?? null,
  });
}

/**
 * POST /api/github/flow-url { projectId, repo?, branch, url }
 *
 * 親のブランチ（環境・main・production）の環境の URL を登録する（KAIZEN202612-045）。url が空なら登録を消す。
 * 変えられるのは、プロジェクト設定・環境メモと同じく、プロジェクトを開ける人。
 */
async function handleFlowUrl(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { repo: body.repo });
  const parsed = parseEnvUrl(body.url);
  if ("error" in parsed) throw new HttpError(400, parsed.error);
  const branch = String(body.branch ?? "").trim();
  const current = await flowReady(sb) ? await loadEnvUrls(sb, ctx.id, ctx.repo) : null;
  if (!current) {
    throw new HttpError(409, "環境の URL を登録する準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  }
  const token = await installationToken(ctx.installationId);
  const topo = await readTopo(sb, repoGh(token, ctx.repo), ctx.id, ctx.repo, await defaultBranchOf(token, ctx.repo, ctx.defaultBranch));
  if (!topo.parents.includes(branch)) throw new HttpError(400, `「${branch}」は、このリポジトリの親のブランチではありません。`);

  const [saved, link, places] = await Promise.all([
    saveEnvUrl(sb, ctx.id, ctx.repo, current, branch, parsed.url), loadLink(sb, ctx.organizationId, ctx.repo), loadEnvPlaces(sb, ctx.id, ctx.repo),
  ]);
  const autoUrls = withoutElsewhere(link ? await vercelUrls(sb, link, topo.parents) : {}, places);
  return res.status(200).json({
    ok: true, envUrls: saved.envUrls, urls: { ...saved.recordUrls, ...autoUrls, ...saved.envUrls }, changedAt: saved.changedAt,
  });
}

/**
 * GET /api/github/flow-places?projectId=&repo=
 *
 * プロジェクトの設定の「インフラ」に出す、環境ごとの場所・メモ・URL と、GitHub から読み取った候補（KAIZEN202612-050）。
 * SQL（add_infra_places_KAIZEN202612-050.sql）を当てる前は { ready: false }。画面は今までの Vercel 連携の設定を出す。
 * inherited  … まだ1度も選んでおらず、前からある Vercel の結びつけから「Vercel」としている
 * hints      … 自動でセットできなかった環境の候補と根拠（保存はしない）
 * 候補が1つに決まる環境は、開いたときに自動でセットして保存する（KAIZEN202612-059）。開いた人の権限は問わない。
 * 人が選んだ環境（未設定に戻した場合も含む）は、自動では上書きしない
 * sharedWith … 同じリポジトリを使うほかのプロジェクト（オーナー・管理者にだけ返す）
 * vercelAuto … 結びつけが無いリポジトリで、GitHub のデプロイの記録から Vercel のプロジェクトを探した結果（KAIZEN202612-068）
 * db         … インフラの「データベース」。環境ごとの SQL を流す DB・自動で流す、登録した接続先、SQL のフォルダ（KAIZEN202612-060）。
 *              Vercel に接続していなくても返す。SQL（add_db_settings_KAIZEN202612-060.sql）を当てる前は null
 */
async function handleFlowPlaces(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const ctx = await projectContext(sb, caller, String(req.query?.projectId ?? ""), "view", { installation: false, repo: req.query?.repo });
  const places = await flowReady(sb) ? await loadEnvPlaces(sb, ctx.id, ctx.repo) : null;
  if (!places) return res.status(200).json({ ready: false });
  const token = await installationToken(await getInstallationId(sb, ctx.organizationId, ctx.repo));
  const f = repoGh(token, ctx.repo);
  const defaultBranch = await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  const [topo, envUrls, loaded] = await Promise.all([
    readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadEnvUrls(sb, ctx.id, ctx.repo), loadLink(sb, ctx.organizationId, ctx.repo),
  ]);
  let link = loaded;
  // 結びつけが無いときは、GitHub のデプロイの記録から Vercel のプロジェクトを探し、1つに決まれば結びつけて保存する（KAIZEN202612-068）。
  // 人が外したリポジトリでは動かない。Vercel の設定は変えず、デプロイもしない
  const vercelAuto = link ? null
    : await autoLinkVercel(sb, f, ctx.organizationId, ctx.repo, caller.name).catch(e => { console.error("[flow-places] vercel auto", (e as Error)?.message); return null; });
  if (vercelAuto?.state === "linked") {
    link = await loadLink(sb, ctx.organizationId, ctx.repo);
    if (link) await writeLog(sb, ctx, caller, "link_vercel", 0, "ok", `Vercel の「${link.projectName}」に結びつけ（GitHub から読み取って自動で結びつけ）`);
  }
  const before = Object.fromEntries(topo.parents.map(b => [b, placeOf(places, link, b)])) as EnvPlaces;
  const isOrgAdmin = caller.role === "owner" || caller.role === "admin";
  const [prod, readUrls, dbs, guess, sharedWith] = await Promise.all([
    prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { parents: topo.heads }),
    link ? vercelUrls(sb, link, topo.parents) : {}, link ? loadEnvDbs(sb, link) : null,
    // 人が未設定に戻した環境は調べない（自動ではセットしないため）
    guessPlaces(f, topo.heads, topo.parents.filter(b => !before[b].place && !decidedByUser(places, b))),
    isOrgAdmin ? otherProjectsOf(sb, ctx) : [],
  ]);
  // 候補が1つに決まった環境は、その場で保存する。Vercel の設定は変えず、デプロイもしない
  const auto = Object.keys(guess.hints).length
    ? await autoSetPlaces(sb, ctx.id, ctx.repo, topo.parents, link, guess.hints).catch(e => { console.error("[flow-places] auto", (e as Error)?.message); return null; })
    : null;
  for (const b of auto?.set ?? []) {
    await writeLog(sb, ctx, caller, "update_env_place", 0, "ok", `${b}：未設定 → ${PLACE_LABEL[guess.hints[b].place]}（GitHub から読み取って自動でセット）`);
  }
  const after = auto?.places ?? places;
  const current = Object.fromEntries(topo.parents.map(b => [b, placeOf(after, link, b)])) as EnvPlaces;
  const autoUrls = withoutElsewhere(readUrls, after);
  const sso = await vercelSso(sb, link);
  const sqlTargets = link?.sqlFolder !== undefined ? (await listTargets(sb, link!)).filter(t => t.isProduction) : null;
  // インフラの「データベース」（KAIZEN202612-060）。新しい表と SQL の表が無ければ null（今までどおり、Vercel の欄だけを出す）
  const home = await sqlReady(sb) ? await loadDbHome(sb, ctx.organizationId, ctx.repo, link).catch(e => { console.error("[flow-places] db", (e as Error)?.message); return null; }) : null;
  const prodOf = (b: string) => b === (prod.branch ?? (topo.parents.includes(defaultBranch) ? defaultBranch : null)) || b === prod.live;
  const db = home?.ready
    ? dbViewOf(home, await listTargets(sb, home.place), topo.parents, prodOf, b => (link && current[b]?.place === "vercel" ? dbs?.[b] ?? null : null))
    : null;
  return res.status(200).json({
    db,
    ready: true, repo: ctx.repo, parents: topo.parents, places: current, inherited: !after.saved && !!link?.beforePlaces,
    hints: Object.fromEntries(Object.entries(guess.hints).filter(([b]) => !current[b]?.place)), hintsDenied: guess.denied,
    prod: { branch: prod.branch, help: null, live: prod.live, pending: prod.pending },
    urls: { ...prod.urls, ...autoUrls, ...envUrls }, envUrls,
    vercel: link && {
      state: link.conn.state, urls: autoUrls, canChangeProd: prod.fromVercel, dbs, protected: sso,
      projectId: link.projectId, projectName: link.projectName, connectionId: link.conn.id, connectionName: link.conn.name,
      // 本番の環境で SQL を流す接続先（KAIZEN202612-054）
      sqlProd: sqlTargets && {
        targetId: link.sqlProdTargetId ?? null,
        targets: sqlTargets.map(t => ({ id: t.id, name: t.name, registered: !!t.sql?.registered, confirmed: !!t.sql?.checkedAt })),
      },
    },
    sharedWith,
    // 自動の結びつけの結果（KAIZEN202612-068）。linked は今回結びつけたとき、many・none・mismatch は結びつけられなかったときの案内
    vercelAuto: vercelAuto && (vercelAuto.state !== "linked" || link) ? vercelAuto : null,
  });
}

/** 同じ組織で、同じリポジトリを登録しているほかのプロジェクトの名前 */
async function otherProjectsOf(sb: SupabaseClient, ctx: ProjectCtx): Promise<string[]> {
  const { data } = await sb.from("projects").select("id, name, github_repo_full_name").eq("organization_id", ctx.organizationId)
    .is("archived_at", null).neq("id", ctx.id).order("name", { ascending: true }).order("id", { ascending: true });
  const list = (data ?? []) as any[];
  if (!list.length) return [];
  const { data: rows } = await sb.from("project_github_repos").select("project_id").eq("repo_full_name", ctx.repo)
    .in("project_id", list.map(p => p.id)).order("project_id", { ascending: true });
  const ids = new Set(((rows ?? []) as any[]).map(r => String(r.project_id)));
  return list.filter(p => ids.has(String(p.id)) || p.github_repo_full_name === ctx.repo).map(p => String(p.name));
}

/**
 * POST /api/github/flow-place { projectId, repo?, branch, place, memo, before: { place, memo } }
 *
 * 環境の場所（空なら未設定に戻す）とメモを保存する。オーナー・管理者だけ。
 * before … 画面で見ていた値。今の値と違えば、ほかの人の変更を消さないように止める。
 * 場所を変えても、前の設定（Vercel の結びつけ・つなぐ DB・URL・メモ）は消さない
 */
async function handleFlowPlace(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (caller.role !== "owner" && caller.role !== "admin") throw new HttpError(403, "インフラの設定を変えられるのは、オーナーと管理者だけです。");
  const { body, ctx, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  const branch = String(body.branch ?? "").trim();
  const place = body.place ? body.place : null;
  if (place !== null && !isPlace(place)) throw new HttpError(400, "動いている場所の指定が不正です。");
  const memo = String(body.memo ?? "").replace(/\r\n/g, "\n").trim();
  if (memo.length > MEMO_MAX) throw new HttpError(400, `メモは ${MEMO_MAX} 文字までです（今は ${memo.length} 文字）。`);

  const [topo, link] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadLink(sb, ctx.organizationId, ctx.repo)]);
  if (!topo.parents.includes(branch)) throw new HttpError(400, notParent(branch));
  // 書く直前に読む
  const places = await loadEnvPlaces(sb, ctx.id, ctx.repo);
  if (!places) throw new HttpError(409, "動いている場所を保存する準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  const now = placeOf(places, link, branch);
  if ((body.before?.place || null) !== now.place || String(body.before?.memo ?? "") !== now.memo) {
    throw new HttpError(409, "ほかの人がこの環境の設定を変えました。画面を読み直してから、もう一度お試しください。");
  }
  // 1度も設定していなければ、今の見え方（前からある Vercel の結びつけ）をほかの環境の分も一緒に書く
  const base = placesBase(places, link, topo.parents);
  // 場所を変えたら「人が選んだ」印を付ける（未設定に戻したときも。次に開いたときに自動でセットし直さない。KAIZEN202612-059）。
  // メモだけを変えたときは、自動でセットした印と根拠をそのまま残す
  const next: EnvPlaces = {
    ...base,
    [branch]: now.place === place ? { ...base[branch], place, memo } : { place, memo, by: "user", at: new Date().toISOString() },
  };
  const { error } = await sb.from("github_flow_repos").upsert(
    { project_id: ctx.id, repo: ctx.repo, env_places: next, changed_at: new Date().toISOString() }, { onConflict: "project_id,repo" });
  if (error) throw new Error(error.message);
  const label = (p: typeof now.place) => (p ? PLACE_LABEL[p] : "未設定");
  await writeLog(sb, ctx, caller, "update_env_place", 0, "ok", now.place === place ? `${branch} のメモ` : `${branch}：${label(now.place)} → ${label(place)}`);
  const saved: SavedPlaces = { saved: next };
  return res.status(200).json({ ok: true, places: Object.fromEntries(topo.parents.map(b => [b, placeOf(saved, link, b)])) });
}

/**
 * POST /api/github/server-* { projectId, repo?, branch, … }
 *
 * レンタルサーバーの環境へ、GitHub のファイルを送る（KAIZEN202612-052）。中身は api/_lib/serverDeploy.ts。オーナー・管理者だけ。
 *   server-state                                          … 接続先（パスワードは入れない）と、送った記録
 *   server-target { protocol, host, port, username, password?, remoteDir, sourceDir, before } … 接続先を保存する
 *   server-delete                                         … 接続先を消す（送った記録は残す）
 *   server-check  { acceptKey? }                          … 接続を確かめる
 *   server-plan   { all? }                                … 送るファイルの一覧
 *   server-send   { commit, base, count, all?, confirmProd? } … 送信を始める
 *   server-step   { sendId }                              … 続きを送る（終わるまで、くり返し呼ぶ）
 *   server-resume { sendId, confirmProd? }                … 止まった送信を、残りから続ける
 *   server-stop   { sendId }
 */
async function handleServer(sb: SupabaseClient, caller: Caller, resource: string, req: any, res: any) {
  if (caller.role !== "owner" && caller.role !== "admin") throw new HttpError(403, "サーバーの接続先の登録と、サーバーへの送信ができるのは、オーナーと管理者だけです。");
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  const env: server.ServerEnv = { projectId: ctx.id, repo: ctx.repo, branch: String(body.branch ?? "").trim() };
  const log = (action: string, detail: string) => writeLog(sb, ctx, caller, action, 0, "ok", `${env.branch}：${detail}`);
  try {
    // 続きを送る・止めるは何度も呼ぶので、環境の確かめは、始めるときに済ませたものを使う
    if (resource === "server-step") return res.status(200).json(await server.stepSend(sb, f, env, body.sendId, body.peek === true));
    if (resource === "server-stop") return res.status(200).json(await server.stopSend(sb, env, body.sendId, caller));

    const [topo, places] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadEnvPlaces(sb, ctx.id, ctx.repo)]);
    const head = topo.heads.get(env.branch);
    if (!head) throw new HttpError(400, notParent(env.branch));
    if (places?.saved?.[env.branch]?.place !== "server") throw new HttpError(409, `「${env.branch}」は、動いている場所が「レンタルサーバー」ではありません。画面を読み直してください。`);

    // 本番かどうか。デプロイの記録が無くて決められないときは、本番になり得るブランチ（main・production・既定ブランチ）を本番として扱う
    const readIsProd = async () => {
      const prod = (await prodBranchFor(sb, repoGh(token, ctx.repo), ctx.id, ctx.repo, defaultBranch, { parents: topo.heads })).branch;
      return prod ? env.branch === prod : ["main", "production", defaultBranch].includes(env.branch);
    };

    switch (resource) {
      case "server-state": {
        const [state, isProd] = await Promise.all([server.serverState(sb, env), readIsProd()]);
        return res.status(200).json({ ...state, isProd });
      }
      case "server-target": {
        const r = await server.saveTarget(sb, env, body, caller);
        await log("save_server_target", "接続先を保存");
        return res.status(200).json(r);
      }
      case "server-delete": {
        const r = await server.deleteTarget(sb, env);
        await log("delete_server_target", "接続先を削除");
        return res.status(200).json(r);
      }
      case "server-check": return res.status(200).json(await server.checkTarget(sb, env, body.acceptKey));
    }
    const isProd = await readIsProd();
    if (resource === "server-plan") return res.status(200).json({ ...await server.planSend(sb, f, env, head, body.all === true), isProd });
    const r = resource === "server-send" ? await server.startSend(sb, f, env, head, isProd, body, caller) : await server.resumeSend(sb, env, isProd, body);
    await log(resource === "server-send" ? "send_to_server" : "resume_server_send", `${r.send.commit.slice(0, 7)} を ${r.send.total}件`);
    return res.status(200).json(r);
  } catch (e) {
    if (e instanceof server.ServerError) throw new HttpError(e.status, e.message);
    if (e instanceof HttpError || e instanceof GithubError) throw e;
    // 何が起きたかは残すが、接続の情報が入らないように、種類だけにする
    console.error("[github]", resource, (e as Error)?.name, (e as any)?.code ?? "");
    throw new HttpError(500, "サーバーへ送る処理で、エラーが発生しました。時間をおいて、もう一度お試しください。");
  }
}

const NOT_LINKED = "このリポジトリは、Vercel のプロジェクトに結びつけていません。プロジェクトの「設定」の「インフラ」で結びつけてください。";

/**
 * DB の接続先・SQL の設定を置く場所（KAIZEN202612-060）。新しい表があれば、Vercel に接続していなくても使える。
 * home … SQL を流す設定（SQL の列・表がまだ無ければ null。接続先の登録だけはできる）
 */
async function requireDbPlace(sb: SupabaseClient, ctx: ProjectCtx): Promise<{ place: DbPlace; home: DbHome | null; link: VercelLink | null }> {
  const link = await loadLink(sb, ctx.organizationId, ctx.repo);
  const home = await loadDbHome(sb, ctx.organizationId, ctx.repo, link);
  if (home) return { place: home.place, home, link };
  if (link) return { place: link, home: null, link };
  throw new HttpError(409, NOT_LINKED);
}
async function requireDbHome(sb: SupabaseClient, ctx: ProjectCtx): Promise<DbHome> {
  const { home } = await requireDbPlace(sb, ctx);
  await needSql(sb);
  if (!home) throw new HttpError(409, NOT_LINKED);
  return home;
}

/** 使える Vercel のつなぎ先。無ければ理由を付けて止める */
async function requireLink(sb: SupabaseClient, ctx: ProjectCtx): Promise<VercelLink> {
  const link = await loadLink(sb, ctx.organizationId, ctx.repo);
  if (!link) throw new HttpError(409, NOT_LINKED);
  if (link.conn.state !== "ok") throw new HttpError(409, reconnectMessage(link.conn.state));
  return link;
}

/** 本番のブランチを変える操作で共通の準備（ENHA2-063-4）。オーナー・管理者だけ */
async function flowProdContext(sb: SupabaseClient, caller: Caller, req: any) {
  assertVercelAdmin(caller, "本番のブランチ");
  const c = await flowContext(sb, caller, req, "view");
  const [topo, link] = await Promise.all([readTopo(sb, c.f, c.ctx.id, c.ctx.repo, c.defaultBranch), requireLink(sb, c.ctx)]);
  const branch = String(c.body.branch ?? "").trim();
  if (!topo.parents.includes(branch)) throw new HttpError(400, notParent(branch));
  if (isElsewhere(await loadEnvPlaces(sb, c.ctx.id, c.ctx.repo), branch)) {
    throw new HttpError(400, `「${branch}」は、Vercel ではない場所で動いている環境です。プロジェクトの「設定」の「インフラ」を確かめてください。`);
  }
  return { ...c, link, branch };
}

const notParent = (branch: string) => `「${branch}」は、このリポジトリの親のブランチではありません。`;

function assertVercelAdmin(caller: Caller, what: string) {
  if (caller.role !== "owner" && caller.role !== "admin") throw new HttpError(403, `${what}を変えられるのは、オーナーと管理者だけです。`);
}

/** Vercel・接続先の処理の失敗を、画面に出す理由にする */
const vercelHttpError = (e: unknown) => (e instanceof VercelError ? new HttpError(e.status, e.message)
  : e instanceof DbError ? new HttpError(e.status, e.message, e.payload) : e instanceof SqlConnError ? new HttpError(409, e.message) : e);

/**
 * つなぐ DB の接続先の一覧・登録・削除（ENHA2-063-5）。オーナー・管理者だけ。
 *   POST /api/github/flow-dbs       { projectId, repo? }                                        → { targets }（値は返さない）
 *   POST /api/github/flow-db-save   { projectId, repo?, id?, name, isProduction, vars: [{ name, value }] }
 *   POST /api/github/flow-db-delete { projectId, repo?, id }
 */
async function handleFlowDbs(sb: SupabaseClient, caller: Caller, req: any, res: any, action: "list" | "save" | "delete") {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  assertVercelAdmin(caller, "つなぐ DB の接続先");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  const { place, home } = await requireDbPlace(sb, ctx);
  try {
    if (action === "save") {
      const id = await saveTarget(sb, place, caller.name, body);
      await writeLog(sb, ctx, caller, "save_db_target", 0, "ok", String(body.name ?? "").trim());
      await touchFlow(sb, ctx.id, ctx.repo);
      return res.status(200).json({ ok: true, id, targets: await listTargets(sb, place) });
    }
    if (action === "delete") {
      await writeLog(sb, ctx, caller, "delete_db_target", 0, "ok", await deleteTarget(sb, place, String(body.id ?? "")));
    }
    return res.status(200).json({ ok: true, targets: await listTargets(sb, place), sqlFolder: home && await sqlReady(sb) ? home.folder : undefined, relayReady: await relayReady(sb) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

// ── DB に流す SQL の記録（KAIZEN202612-054）。どれもオーナー・管理者だけ。接続文字列は、応答にもログにも入れない ──

/**
 * POST /api/github/flow-sql-check { projectId, repo?, id?, sqlUrl? }
 * 接続文字列で DB につながるか、テーブルを変えられるユーザーかを確かめる。何も書き込まない。sqlUrl が空なら、登録してあるものを使う
 */
async function handleFlowSqlCheck(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  assertVercelAdmin(caller, "つなぐ DB の接続先");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  try {
    const { place } = await requireDbPlace(sb, ctx);
    await needSql(sb);
    const target = body.id ? await findTarget(sb, place, String(body.id)) : null;
    const url = String(body.sqlUrl ?? "").trim() || (target ? sqlUrlOf(target) : "");
    if (!url) throw new HttpError(400, "接続文字列を入力してください。");
    // 選んだ種類と、接続文字列のホスト名が合うか（KAIZEN202612-060）
    const kind = parseDbKind(body.kind);
    const bad = kind && kindProblem(kind, parseSqlUrl(url));
    if (bad) throw new HttpError(400, bad);
    // 中継役を通す接続先は、中継役につないでもらう。つながったら、手順を「つながった」に進める（KAIZEN202612-061）
    const relay = target && relayOf(target);
    if (relay) {
      const out = await relayCheck(relay, relayNameOf(String(target.id)), url);
      const setup = await saveRelayStep(sb, place, String(target.id), { step: 5 });
      return res.status(200).json({ ok: true, ...out, relayStep: setup.step });
    }
    return res.status(200).json({ ok: true, ...await checkSqlUrl(url) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-db-relay { projectId, repo?, id, action, url? }（KAIZEN202612-061）。オーナー・管理者だけ。
 *   action=template … 中継役の設定ファイル（CloudFormation）を返す → { fileName, name, text }。DB のパスワードは入れない
 *   action=created  … 「AWS で作成した」に進める
 *   action=url      … 中継役の URL（AWS の「出力」の RelayUrl）を保存する
 * どれも、接続先の手順の進み具合（relay）を返す。応答・ログに、秘密の値と接続文字列は入れない
 */
async function handleFlowDbRelay(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  assertVercelAdmin(caller, "つなぐ DB の接続先");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  try {
    const { place } = await requireDbPlace(sb, ctx);
    if (!await relayReady(sb)) throw new HttpError(409, "中継役を通す準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
    const id = String(body.id ?? "");
    const action = String(body.action ?? "");
    if (action === "template") {
      const target = await findTarget(sb, place, id);
      const file = relayTemplateOf(target);
      await writeLog(sb, ctx, caller, "relay_template", 0, "ok", `${target.name}（${file.name}）`);
      return res.status(200).json({ ok: true, ...file, relay: target.relay_setup });
    }
    if (action === "created") return res.status(200).json({ ok: true, relay: await saveRelayStep(sb, place, id, { step: 4 }) });
    if (action === "url") {
      const relay = await saveRelayStep(sb, place, id, { url: String(body.url ?? "") });
      await touchFlow(sb, ctx.id, ctx.repo);
      return res.status(200).json({ ok: true, relay });
    }
    throw new HttpError(400, "action の指定が不正です。");
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-sql-files { projectId, repo?, id }
 *
 * 接続先ごとの、SQL のファイルと実行の記録。リポジトリに追加された順。
 * inScope … その接続先を使っている環境のブランチに、今あるファイル。最初の確かめでは、これを「実行済み」にしておく。
 *           まだ先の環境に入っていないだけのファイルを実行済みにすると、入れるときに流れなくなるため、ほかは外しておく
 */
async function handleFlowSqlFiles(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  assertVercelAdmin(caller, "SQL の実行済みの印");
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  try {
    const home = await requireDbHome(sb, ctx);
    const target = await findSqlTarget(sb, home.place, String(body.id ?? ""));
    const [topo, dbs] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), home.link ? loadEnvDbs(sb, home.link) : null]);
    const prod = (await prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { parents: topo.heads })).branch ?? defaultBranch;
    // Vercel の「つなぐ DB」か、インフラの「データベース」で、この接続先を選んでいる環境（KAIZEN202612-060）
    const scope = topo.parents.filter(b => b !== prod && (dbs?.[b]?.targetId === target.id || home.envs[b]?.targetId === target.id));
    const prodTarget = home.envs[prod] ? home.envs[prod].targetId : home.legacyProdId;
    if (topo.parents.includes(prod) && (prodTarget === target.id || (target.is_production && !scope.length))) scope.push(prod);
    const using = scope.length ? scope : topo.parents;
    const g = (query: string, variables: Record<string, unknown>) => ghGraphql(token, query, variables);
    const [trees, runs] = await Promise.all([
      listSqlFiles(g, ctx.repo, home.folder, Array.from(topo.heads.values())), loadRuns(sb, target),
    ]);
    const treeOf = (b: string) => trees.get(topo.heads.get(b)!);
    // 中身・追加された日時は、この接続先を使っている環境のものを先に見る
    const from = new Map<string, string>();
    for (const b of [...using, ...topo.parents]) for (const p of treeOf(b)?.keys() ?? []) if (!from.has(p)) from.set(p, b);
    const info = new Map<string, AddedInfo>();
    await Promise.all(Array.from(new Set(from.values())).map(async b => {
      const paths = Array.from(from).filter(([, x]) => x === b).map(([p]) => p);
      for (const [p, i] of await addedInfo(g, ctx.repo, topo.heads.get(b)!, paths)) info.set(p, i);
    }));
    return res.status(200).json({
      target: { id: target.id, name: target.name, isProduction: !!target.is_production, since: target.sql_since, confirmed: !!target.sql_checked_at },
      folder: home.folder, scope: using, used: scope.length > 0,
      files: inAddedOrder(Array.from(from.keys()), info).map(path => {
        const hash = treeOf(from.get(path)!)!.get(path)!, run = runs.get(path);
        return {
          path, hash, addedAt: info.get(path)?.at ?? null, pull: info.get(path)?.pr ?? null,
          branches: topo.parents.filter(b => treeOf(b)?.has(path)), inScope: using.some(b => treeOf(b)?.has(path)),
          run: run ? { state: run.state, error: run.error, branch: run.branch, pulls: run.pulls, by: run.by, at: run.at, changed: run.hash !== hash } : null,
        };
      }),
    });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/** POST /api/github/flow-sql-mark { projectId, repo?, id, since, confirm?, marks: [{ path, hash, done }] } 「実行済み」の印の付け外し（markRuns を参照） */
async function handleFlowSqlMark(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  assertVercelAdmin(caller, "SQL の実行済みの印");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  try {
    const home = await requireDbHome(sb, ctx);
    const r = await markRuns(sb, home, caller, { id: String(body.id ?? ""), since: String(body.since ?? ""), confirm: body.confirm === true, marks: body.marks });
    const names = (list: string[]) => list.map(p => p.split("/").pop()).join("、");
    await writeLog(sb, ctx, caller, "mark_sql_done", 0, "ok", body.confirm === true
      ? `${r.name}：どの SQL まで実行済みかを確かめた（実行済み ${r.done.length}本）`
      : `${r.name}：${[r.done.length && `実行済みにした ${r.done.length}本（${names(r.done)}）`, r.undone.length && `実行済みを外した ${r.undone.length}本（${names(r.undone)}）`].filter(Boolean).join("、") || "変更なし"}`);
    return res.status(200).json({ ok: true, targets: await listTargets(sb, home.place) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-sql-settings { projectId, repo?, folder } または { projectId, repo?, prodTargetId }
 *                                    または { projectId, repo?, branch, targetId, auto }（KAIZEN202612-060）
 * SQL のフォルダ、本番の環境で SQL を流す接続先（空なら外す）、または環境ごとの SQL を流す接続先と「自動で流す」を保存する。
 * Vercel の環境変数もデプロイも変えない
 */
async function handleFlowSqlSettings(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  assertVercelAdmin(caller, "SQL を流す設定");
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  try {
    const home = await requireDbHome(sb, ctx);
    if (body.branch !== undefined) return await saveSqlEnvOf(sb, ctx, caller, home, f, defaultBranch, body, res);
    if (body.folder !== undefined) {
      const v = parseSqlFolder(body.folder);
      if ("error" in v) throw new HttpError(400, v.error);
      const topo = await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch);
      const trees = await listSqlFiles((q, x) => ghGraphql(token, q, x), ctx.repo, v.folder, Array.from(topo.heads.values()));
      if (!Array.from(trees.values()).some(t => t.size)) throw new HttpError(400, `どの環境のブランチにも、「${v.folder}」の直下に .sql のファイルがありません。フォルダの名前を確かめてください。`);
      await saveSqlFolder(sb, home, v.folder, caller.name);
      await writeLog(sb, ctx, caller, "save_sql_setting", 0, "ok", `SQL のフォルダ → ${v.folder}`);
      return res.status(200).json({ ok: true, sqlFolder: v.folder, targets: await listTargets(sb, home.place) });
    }
    if (!home.link) throw new HttpError(409, NOT_LINKED);
    const name = await saveSqlProdTarget(sb, home.link, String(body.prodTargetId ?? ""));
    await writeLog(sb, ctx, caller, "save_sql_setting", 0, "ok", `SQLを流す本番DB → ${name ?? "選んでいない"}`);
    return res.status(200).json({ ok: true, prodTargetId: String(body.prodTargetId ?? "") || null });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * 環境の、SQL を流す接続先と「マージのときに SQL を自動で流す」を保存する（KAIZEN202612-060）。
 * targetId が空なら「選んでいない」。auto は、どの SQL まで実行済みかを確かめた接続先でなければオンにできない
 */
async function saveSqlEnvOf(sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, home: DbHome, f: FlowGh, defaultBranch: string, body: Record<string, any>, res: any) {
  const branch = String(body.branch ?? "").trim();
  const topo = await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch);
  if (!topo.parents.includes(branch)) throw new HttpError(400, notParent(branch));
  const prod = await prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { parents: topo.heads });
  const isProd = branch === (prod.branch ?? (topo.parents.includes(defaultBranch) ? defaultBranch : null)) || branch === prod.live;
  const id = String(body.targetId ?? "").trim();
  const auto = body.auto === true;
  const target = id ? await findTarget(sb, home.place, id) : null;
  if (target && !target.sql_cipher) throw new HttpError(409, `「${target.name}」に、SQLを流すための接続文字列が登録されていません。接続先を編集して、登録してください。`);
  if (target && isProd && !target.is_production) {
    throw new HttpError(400, `${branch} は本番の環境なので、「本番の DB」の印が付いた接続先だけを選べます。「${target.name}」を編集して、印を付けてください。`);
  }
  if (auto && !target) throw new HttpError(400, "SQL を流す DB を選んでから、オンにしてください。");
  if (auto && !target.sql_checked_at) throw new HttpError(409, `「${target.name}」は、どの SQL まで実行済みかを、まだ確かめていません。確かめてから、オンにできます。`);
  await saveSqlEnv(sb, home, branch, { targetId: target ? String(target.id) : null, auto }, caller.name);
  await writeLog(sb, ctx, caller, "save_sql_setting", 0, "ok", `${branch} の SQL を流す DB → ${target?.name ?? "選んでいない"}・マージのときに自動で流す：${auto ? "オン" : "オフ"}`);
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ok: true });
}

/** インフラの「データベース」に出すもの（KAIZEN202612-060）。接続文字列は入れない */
function dbViewOf(home: DbHome, targets: DbTarget[], parents: string[], isProd: (b: string) => boolean, vercelDbOf: (b: string) => EnvDb | null) {
  return {
    folder: home.folder,
    targets: targets.map(t => ({
      id: t.id, name: t.name, kind: t.kind, isProduction: t.isProduction, hasVars: t.varNames.length > 0,
      registered: !!t.sql?.registered, confirmed: !!t.sql?.checkedAt, checkedAt: t.sql?.checkedAt ?? null, checkedBy: t.sql?.checkedBy ?? null,
      usedBy: t.usedBy, sqlUsedBy: t.sqlUsedBy,
      // 中継役を通す接続先（KAIZEN202612-061）。ready … 中継役の URL まで登録した
      relay: t.relay ? { step: t.relay.step, ready: !!t.relay.url } : null,
    })),
    envs: Object.fromEntries(parents.map(b => {
      const s = home.envs[b];
      // Vercel で「つなぐ DB」を選んでいる環境は、そちらに流す（sqlEnvOf と同じ決め方）
      const v = isProd(b) ? null : vercelDbOf(b);
      return [b, {
        targetId: s ? s.targetId : isProd(b) ? home.legacyProdId : null, auto: s ? s.auto : null, saved: !!s,
        viaVercel: v && (v.targetId || v.state !== "ready") ? { targetId: v.targetId, name: v.name, state: v.state, stale: v.stale } : null,
      }];
    })),
  };
}

// ── マージと一緒に SQL を流す（KAIZEN202612-054） ──────────────

const gqlOf = (token: string): Gql => (query, variables) => ghGraphql(token, query, variables);
/** ファイル名にあるチケットの番号。子チケット（〜-054-1）も拾う */
const SQL_WBS_RE = /[A-Za-z][A-Za-z0-9]*-\d+(?:-\d+)*/g;

/** SQL のファイルごとの、チケットの番号とタイトル。ファイル名の番号 → 追加した PR に紐づくチケット、の順に探す */
async function ticketsOfSql(sb: SupabaseClient, ctx: ProjectCtx, files: { path: string; pull: number | null }[]): Promise<Map<string, { wbs: string; title: string }[]>> {
  const out = new Map<string, { wbs: string; title: string }[]>();
  if (!files.length) return out;
  // 子の番号が見つからなければ、親の番号で探す
  const names = new Map(files.map(f => [f.path, (f.path.split("/").pop()!.match(SQL_WBS_RE) ?? [])
    .map(w => [w.toUpperCase(), w.toUpperCase().split("-").slice(0, 2).join("-")])]));
  const pulls = Array.from(new Set(files.map(f => f.pull).filter((n): n is number => !!n)));
  const hasRepo = await hasLinkRepoColumn(sb);
  const [{ data: sprints }, { data: links }] = await Promise.all([
    sb.from("sprints").select("id").eq("project_id", ctx.id),
    pulls.length ? sb.from("ticket_github_links").select(`ticket_id, number${hasRepo ? ", repo" : ""}`).eq("project_id", ctx.id).eq("kind", "pull").in("number", pulls)
      : Promise.resolve({ data: [] as any[] }),
  ]);
  const mine = ((links ?? []) as any[]).filter(l => !l.repo || String(l.repo).toLowerCase() === ctx.repo.toLowerCase());
  const ids = Array.from(new Set(mine.map(l => String(l.ticket_id))));
  const [byName, { data: byId }] = await Promise.all([
    ticketsByWbs(sb, (sprints ?? []).map(s => (s as any).id), Array.from(new Set(Array.from(names.values()).flat(2))), "id, wbs, title"),
    ids.length ? sb.from("sprint_tickets").select("id, wbs, title").in("id", ids) : Promise.resolve({ data: [] as any[] }),
  ]);
  const wbsMap = new Map(byName.map(t => [String(t.wbs).toUpperCase(), t]));
  const idMap = new Map(((byId ?? []) as any[]).map(t => [String(t.id), t]));
  for (const f of files) {
    const named = names.get(f.path)!.map(([full, parent]) => wbsMap.get(full) ?? wbsMap.get(parent)).filter(Boolean);
    const found = named.length ? named : mine.filter(l => Number(l.number) === f.pull).map(l => idMap.get(String(l.ticket_id))).filter(Boolean);
    const uniq = new Map(found.map(t => [String(t.id), { wbs: String(t.wbs ?? ""), title: String(t.title ?? "") }]));
    out.set(f.path, Array.from(uniq.values()).sort((a, b) => (a.wbs < b.wbs ? -1 : 1)));
  }
  return out;
}

const sqlRepoOf = (sb: SupabaseClient, ctx: ProjectCtx, token: string) => loadSqlRepo(sb, {
  f: repoGh(token, ctx.repo), gql: gqlOf(token), projectId: ctx.id, organizationId: ctx.organizationId, repo: ctx.repo,
  defaultBranch: () => defaultBranchOf(token, ctx.repo, ctx.defaultBranch),
});

/** 画面・AI に返す、1つの環境の予定。接続先は名前だけで、接続文字列は入れない */
async function sqlPlanView(sb: SupabaseClient, ctx: ProjectCtx, env: SqlEnv, heads: SqlHead[], plan: SqlPlanBody | null) {
  const tickets = await ticketsOfSql(sb, ctx, plan?.files ?? []);
  return {
    base: env.base, isProd: env.isProd, sqlFirst: env.sqlFirst, reason: env.reason, auto: env.auto,
    target: env.target ? { id: String(env.target.id), name: String(env.target.name), isProduction: !!env.target.is_production } : null,
    heads: Object.fromEntries(heads.filter(h => h.number).map(h => [h.number!, h.sha])),
    files: (plan?.files ?? []).map(f => ({ ...f, tickets: tickets.get(f.path) ?? [] })), changed: plan?.changed ?? [], done: plan?.done ?? [],
  };
}

/**
 * POST /api/github/flow-sql-plan { projectId, repo?, items: [{ base, numbers?, sources? }] }
 *
 * マージ先の環境が今見ている DB と、マージすると流れる SQL の一覧。マージの権限がある人だけ。
 * numbers … これからマージする PR／sources … まだ PR の無い、これから入れるブランチ
 * 環境ではないブランチ・Vercel につないでいないリポジトリでは、返す plans に入らない（画面は何も足さない）
 */
async function handleFlowSqlPlan(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const items = (Array.isArray(body.items) ? body.items : []).slice(0, 12).map((x: any) => ({
    base: String(x?.base ?? ""),
    numbers: (Array.isArray(x?.numbers) ? x.numbers : []).map(Number).filter((n: number) => Number.isInteger(n) && n > 0).slice(0, MAX_BULK_MERGE) as number[],
    // まとめてマージで選べる本数に、まとめのブランチの1本を足した数まで（KAIZEN202612-055）
    sources: (Array.isArray(x?.sources) ? x.sources : []).map(String).slice(0, MAX_BULK_MERGE + 1) as string[],
  }));
  try {
    const token = await installationToken(ctx.installationId);
    const r = await sqlRepoOf(sb, ctx, token);
    if (!r) return res.status(200).json({ plans: [] });
    const plans = await Promise.all(items.map(async (x: typeof items[number]) => {
      const env = await sqlEnvOf(r, x.base);
      if (!env) return null;
      if (env.reason) return sqlPlanView(sb, ctx, env, [], null);
      const heads: SqlHead[] = [
        ...await Promise.all(x.numbers.map(async (n: number) => {
          const p = await gh(token, `/repos/${ctx.repo}/pulls/${n}`);
          if (String(p?.base?.ref ?? "") !== x.base) throw new HttpError(409, `PR #${n} のマージ先が変わっています。画面を読み直してください。`);
          return { sha: String(p?.head?.sha ?? ""), number: n, name: String(p?.head?.ref ?? "") };
        })),
        ...(await Promise.all(x.sources.map(async (name: string) => ({ name, sha: await readHead(r.f, name) ?? "" })))).filter(h => h.sha),
      ];
      return sqlPlanView(sb, ctx, env, heads, await sqlPlanOf(r, env, heads));
    }));
    return res.status(200).json({ plans: plans.filter(Boolean) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/** POST /api/github/flow-sql-text { projectId, repo?, path, hash, sha } 流す前に見る中身と、赤い印の位置。SQL のフォルダの中のファイルだけ */
async function handleFlowSqlText(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { repo: body.repo });
  const path = String(body.path ?? ""), hash = String(body.hash ?? ""), sha = String(body.sha ?? "");
  const home = await loadDbHome(sb, ctx.organizationId, ctx.repo);
  if (!home || !SHA_RE.test(sha)) throw new HttpError(404, "SQL のファイルが見つかりません。");
  const token = await installationToken(ctx.installationId);
  const tree = (await listSqlFiles(gqlOf(token), ctx.repo, home.folder, [sha])).get(sha);
  if (!hash || tree?.get(path) !== hash) throw new HttpError(404, "SQL のファイルが見つかりません。画面を読み直してください。");
  const text = (await readSqlTexts(gqlOf(token), repoGh(token, ctx.repo), ctx.repo, [hash])).get(hash) ?? null;
  if (text === null) throw new HttpError(409, "ファイルを読めないか、大きすぎるので、ここでは表示できません。GitHub で確かめてください。");
  return res.status(200).json({ text, marks: scanSql(text).marks });
}

/** 1つのリクエストの中で、SQL に使ってよい時間の締め切り（関数の上限が 60 秒のため） */
const SQL_DEADLINE_MS = 54_000;

/** SQL のファイルを1本流し、結果を記録する。流してよいか（順番・中身・権限）は、呼ぶ側で確かめておくこと */
async function execSqlFile(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, r: Pick<SqlRepo, "gql" | "f" | "repo">, target: any,
  file: { path: string; hash: string }, from: { branch: string; pulls: number[] }, startedAt: number,
): Promise<{ state: "success" | "failed" | "unknown"; error: string | null; bad: boolean }> {
  const text = (await readSqlTexts(r.gql, r.f, r.repo, [file.hash])).get(file.hash) ?? null;
  const scan = text === null ? null : scanSql(text);
  const stop = scan ? scan.stop : "ファイルを読めないので、流していません。";
  if (stop) throw new HttpError(409, stop);
  // begin・commit を書いた SQL・トランザクションの中で流せない文は、包まずに1文ずつ流す（KAIZEN202612-086）
  const raw = !!scan?.raw;
  const url = sqlUrlOf(target);
  // 中継役を通す接続先（KAIZEN202612-061）。設定が途中なら、ここで止める
  const relay = relayOf(target);
  const left = SQL_DEADLINE_MS - (Date.now() - startedAt);
  // 中継役では、中継役が DB につなぐ時間（10 秒まで）と、返事が届くまでの時間も取っておく
  const ms = Math.min(SQL_RUN_MAX_MS, left - (relay ? 16_000 : 6_000));
  if (left < 10_000 || ms < 4_000) throw new HttpError(409, "準備に時間がかかったので、SQL を流していません。もう一度お試しください。");
  const name = `${file.path} → ${target.name}（${from.branch}）`;
  const finish = await claimRun(sb, target, caller, file, from);
  await writeLog(sb, ctx, caller, "run_sql", from.pulls[0] ?? 0, "start", name);
  let out: SqlOutcome;
  try {
    out = relay
      ? await (raw ? relayRunRaw : relayRun)(relay, relayNameOf(String(target.id)), url, text!, ms)
      : await (raw ? runSqlTextRaw : runSqlText)(url, text!, ms);
  } catch (e) {
    console.error("[sql run]", (e as any)?.code ?? "", (e as Error)?.name ?? "");
    out = { state: "unknown", error: "実行の途中で思いがけない失敗が起きたため、結果が分かりません。DB を見て、確かめてください。" };
  }
  if (out.state === "busy") {
    await finish(null);
    throw new HttpError(409, "同じ DB に、ほかの SQL が流れている途中です。終わってから、もう一度お試しください。");
  }
  const result = { state: out.state, error: "error" in out ? out.error : null, bad: "bad" in out && !!out.bad };
  await finish({ state: result.state, error: result.error ?? undefined });
  await writeLog(sb, ctx, caller, "run_sql", from.pulls[0] ?? 0, result.state === "success" ? "ok" : "error", `${name}${result.error ? ` / ${result.error}` : ""}`);
  return result;
}

/**
 * POST /api/github/flow-sql-run { projectId, repo?, base, targetId, sqlFirst, path, hash, numbers?, heads?, reason? }
 *
 * 予定のいちばん前の SQL を1本だけ流す。画面が、1本ずつくり返し呼ぶ。マージの権限がある人だけ。
 * ・実行先は呼ばれるたびに環境の設定から読み直し、画面で見せた接続先（targetId・sqlFirst）と違えば流さない
 * ・中身は、画面で見せたハッシュ（hash）と違えば流さない
 * ・本番の環境・本番の DB（sqlFirst）は、これからマージする PR（numbers）の分も流す。先に、全部マージできることを確かめる
 * ・それ以外は、マージ先にもう入っているものだけを流す
 */
async function handleFlowSqlRun(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const startedAt = Date.now();
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  try {
    const token = await installationToken(ctx.installationId);
    const r = await sqlRepoOf(sb, ctx, token);
    const env = r && await sqlEnvOf(r, String(body.base ?? ""));
    if (!r || !env) throw new HttpError(409, "このブランチには、SQL を流す DB がありません。画面を読み直してください。");
    if (env.reason) throw new HttpError(409, env.reason.text);
    if (String(env.target.id) !== String(body.targetId ?? "") || env.sqlFirst !== (body.sqlFirst === true)) {
      throw new HttpError(409, `${env.base} がつなぐ DB が、画面を開いたあとに変わりました（今は「${env.target.name}」）。この SQL は流していません。画面を開き直して、確かめてください。`);
    }
    const heads = env.sqlFirst && Array.isArray(body.numbers) && body.numbers.length ? await mergeableHeads(ctx, token, env.base, parseMergeNumbers(body.numbers), body) : [];
    const plan = await sqlPlanOf(r, env, heads);
    const path = String(body.path ?? ""), hash = String(body.hash ?? "");
    if (plan.done.includes(path)) return res.status(200).json({ state: "already", error: null });
    const file = plan.files.find(x => x.path === path);
    if (!file || file.hash !== hash) throw new HttpError(409, "画面で見せたあとに、SQL の中身が変わりました。この SQL は流していません。画面を開き直して、確かめてください。");
    if (plan.files[0] !== file) throw new HttpError(409, `先に流す SQL（${plan.files[0].path}）があります。画面を開き直して、確かめてください。`);
    if (file.stop) throw new HttpError(409, file.stop);
    return res.status(200).json(await execSqlFile(sb, ctx, caller, r, env.target, file, { branch: env.base, pulls: heads.length ? heads.map(h => h.number!) : file.pull ? [file.pull] : [] }, startedAt));
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/** SQL を先に流すときの、これからマージする PR の先頭。1つでもマージできなければ止める（1本も流さない）。body が null … APIキーから（一覧を見せていない・理由を入れられない） */
async function mergeableHeads(ctx: ProjectCtx, token: string, base: string, numbers: number[], body: Record<string, any> | null): Promise<SqlHead[]> {
  const pre = await permissionBlock(ctx.installationId, "merge");
  if (pre) throw new HttpError(403, pre.message, { permission: pre });
  const rows = await Promise.all(numbers.map(n => precheckPull(token, ctx.repo, n, ctx.requireChecksMode)));
  for (const c of rows) {
    if (!c.ok) throw new HttpError(409, `PR #${c.number} をマージできないので、SQL を流していません。${c.reason ?? ""}`);
    if (c.base !== base) throw new HttpError(409, `PR #${c.number} のマージ先が変わっています。画面を読み直してください。`);
    if (c.checkGate?.level === "reason" && !(body && overrideReason(body))) {
      throw new HttpError(409, `PR #${c.number} に失敗しているチェックがあるので、SQL を流していません。${body ? "続ける理由を入れてください。" : "理由を入力して押し切るかどうかは人が判断するため、Dev Ticket の画面からマージしてください。"}`);
    }
    if (body && String(body.heads?.[c.number] ?? "") !== c.headSha) throw new HttpError(409, `SQL の一覧を確かめたあとに、PR #${c.number} に新しい変更が入りました。この SQL は流していません。画面を開き直して、確かめてください。`);
  }
  return rows.map(c => ({ sha: c.headSha!, number: c.number, name: c.head ?? "" }));
}

/**
 * ticket-sql-run が AI に返す文（KAIZEN202612-088）。AI がそのままチケットのコメントに写しても分かるように、
 * 何が起きたか・してほしいことを、ふだんの言葉で先に書き、ファイル名・DB が返したエラーは最後の「詳しい情報（エンジニア向け）」にまとめる。
 * 応答の項目（ok・sqlFault・feedback など）の名前と形は変えない（手順書がそれを見て AI の動きを決めているため）
 */
function sqlRunText(plain: string, details: (string | null | undefined | false)[] = []): string {
  const list = details.filter((d): d is string => !!d);
  return list.length ? `${plain}\n\n詳しい情報（エンジニア向け）：\n${list.map(d => `・${d}`).join("\n")}` : plain;
}

/** 続けて次の SQL を流してよい、始めてからの時間。過ぎたら、残りは次の呼び出しで流す（1本に使える時間を減らさないため） */
const SQL_NEXT_MS = 6_000;

/**
 * POST /api/github/ticket-sql-run { wbs, number, productionDb, repo? }
 *
 * 「AIで実装」の AI が呼ぶ。チケットに紐づいた PR のマージ先の環境が、今見ている DB に、まだ流していない SQL を順に流す。
 * ・本番の環境・本番の DB … マージの前に呼ぶ。マージできることを先に確かめ、PR の分も流す。
 *   データや列を消す・書き換える SQL も流す（利用者が「SQLも自動で実行する」を選んで渡した手順書のため。KAIZEN202612-086）。
 *   自動では流せない SQL（正しい SQL ではない・ほかの人が流している途中 など）が1本でもあれば、1本も流さない
 * ・それ以外 … マージのあとに呼ぶ
 * 正しい SQL ではなかったとき（DB が SQL の失敗を返した・psql の命令がある・ファイルを読めない）は、
 * チケットにコメントを登録して起票者へ知らせ、応答の feedback に入れる。DB の側の都合で流せなかったときは知らせない（KAIZEN202612-086）
 * productionDb … 手順書をコピーしたときに「本番の環境・本番の DB」だったか。今と違えば、流さずに止める。
 * 時間内に終わらなければ complete: false を返す。同じ内容でもう一度呼ぶと、続きを流す。
 */
async function handleTicketSqlRun(sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string }, body: Record<string, any>, res: any) {
  const startedAt = Date.now();
  if (typeof body.productionDb !== "boolean") throw new HttpError(400, "productionDb（手順書をコピーしたときに、本番の DB だったか）は true か false で指定してください。");
  const { ctx, number } = await pullOfTicket(sb, caller, key, ticket, body, "SQL を流しません");
  try {
    const token = await installationToken(ctx.installationId);
    const pr = await gh(token, `/repos/${ctx.repo}/pulls/${number}`);
    const base = String(pr?.base?.ref ?? "");
    const merged = !!(pr?.merged_at || pr?.merged);
    let r = await sqlRepoOf(sb, ctx, token);
    const env = r && await sqlEnvOf(r, base);
    if (!r || !env) {
      throw new HttpError(409, sqlRunText(`マージ先の「${base}」に、SQL（データベースへの命令）を流すデータベースが決まっていなかったので、SQL は流していません。プロジェクトの設定の「インフラ」で、「${base}」のデータベースを決めてください。`));
    }
    if (env.reason) throw new HttpError(409, sqlRunText(`SQL（データベースへの命令）は流していません。${env.reason.text}`));
    if (env.sqlFirst !== body.productionDb) {
      throw new HttpError(409, sqlRunText(env.sqlFirst
        ? `手順書をコピーしたあとに、マージ先の「${base}」が使うデータベースが、本番のデータベース「${env.target.name}」に変わりました。そのため、SQL（データベースへの命令）は流していません。Dev Ticket の画面で、人が中身を確かめてからマージしてください。`
        : `手順書をコピーしたあとに、マージ先の「${base}」が使うデータベースが、本番ではないデータベース「${env.target.name}」に変わりました。そのため、SQL（データベースへの命令）は流していません。SQL を流す順番とマージの順番が変わるので、「AIで実装」で手順書をコピーし直してください。`));
    }
    if (!env.sqlFirst) {
      if (!merged) throw new HttpError(409, sqlRunText(`プルリクエスト（PR #${number}）がまだマージされていなかったので、SQL（データベースへの命令）は流していません。「${base}」では、マージしてから SQL を流します。先にマージしてください。`));
      // マージした直後は、GitHub がまだ前の先頭を返すことがある
      for (let i = 0; !await containsCommit(r, base, String(pr.merge_commit_sha ?? "")); i++) {
        if (i >= 2) throw new HttpError(409, sqlRunText(`「${base}」にマージした内容を、GitHub からまだ読めなかった（反映待ち）ので、SQL（データベースへの命令）は流していません。1分ほど待ってから、もう一度流してください。`));
        await new Promise(ok => setTimeout(ok, 1500));
        r = (await sqlRepoOf(sb, ctx, token)) ?? r;
      }
    }
    const heads = env.sqlFirst && !merged ? await mergeableHeads(ctx, token, base, [number], null) : [];
    const plan = await sqlPlanOf(r, env, heads);
    const info = { wbs: ticket.wbs, number, base, database: String(env.target.name), productionDb: env.sqlFirst };
    const name = (p: string) => p.split("/").pop()!;
    // 正しい SQL ではなかったとき、チケットにコメントを登録して起票者へ知らせる（KAIZEN202612-086）
    const tell = (f: { path: string; raw?: string | null }, error: string, executed: boolean) => sqlFeedback(sb, key, ticket, {
      repo: ctx.repo, number, database: info.database, path: f.path, error, raw: executed && !!f.raw, merged: !env.sqlFirst, executed,
    });
    // 起票者へ知らせたか。登録できなかった理由は、詳しい情報に入れる
    const told = (fb: SqlFeedback) => (fb.commented ? "Dev Ticket が、チケットのコメントで、起票者に直してほしいことを知らせました。" : "起票者へのコメントは、登録できませんでした。");
    const toldDetail = (fb: SqlFeedback) => (fb.commented ? null : `コメントを登録できなかった理由：${fb.error}`);
    if (env.sqlFirst && plan.files.length) {
      if (merged) {
        throw new HttpError(409, sqlRunText(
          `プルリクエスト（PR #${number}）が、SQL（データベースへの命令）を流す前にマージされていました。そのため、SQL は1本も流していません。Dev Ticket の画面で、残っている SQL（${plan.files.length}本）の中身を確かめてから流してください。`,
          plan.files.map(f => `残っている SQL：${f.path}`),
        ), { ...info, files: plan.files.map(f => f.path) });
      }
      const stop = plan.files.find(f => f.stop);
      if (stop?.invalid) {
        const feedback = await tell(stop, stop.invalid, false);
        throw new HttpError(409, sqlRunText(
          `SQL（データベースへの命令）に誤りがあったので、SQL は1本も流していません。マージもしていません。${told(feedback)}起票者が SQL を直して、同じブランチに push（GitHub へ送ること）したら、もう一度流してください。`,
          [`誤りがあった SQL：${stop.path}`, `誤りの内容：${stop.invalid}`, toldDetail(feedback)],
        ), { ...info, files: [stop.path], sqlFault: true, feedback });
      }
      if (stop) {
        throw new HttpError(409, sqlRunText(
          `自動では流せない SQL（データベースへの命令）があったので、SQL は1本も流していません。マージもしていません。その SQL を自動で流せなかった理由：${stop.stop}Dev Ticket の画面で、人が中身を確かめてからマージしてください。`,
          [`自動では流せない SQL：${stop.path}`],
        ), { ...info, files: [stop.path] });
      }
    }
    const ran: { file: string; result: "success" | "failed" | "unknown"; error?: string }[] = [];
    const rest = () => plan.files.slice(ran.filter(x => x.result === "success").length).map(f => f.path);
    const from = { branch: base, pulls: [number] };
    for (const f of plan.files) {
      if (ran.length && Date.now() - startedAt > SQL_NEXT_MS) break;
      const before = ran.length ? `その前の SQL（${ran.length}本）は、流し終わっています。` : "";
      const mergeNote = env.sqlFirst ? "マージはしていません。" : "マージは済んでいます。";
      const fixNext = env.sqlFirst
        ? "起票者が SQL を直して、同じブランチに push（GitHub へ送ること）したら、もう一度流してください。"
        : "起票者が直した SQL を、新しいプルリクエストでマージ先に入れたら、もう一度流してください。";
      if (f.invalid) {
        const feedback = await tell(f, f.invalid, false);
        throw new HttpError(409, sqlRunText(
          `SQL（データベースへの命令）に誤りがあったので、その SQL の手前で止めました。${before}${mergeNote}${told(feedback)}${fixNext}`,
          [`誤りがあった SQL：${f.path}`, `誤りの内容：${f.invalid}`, toldDetail(feedback)],
        ), { ...info, ran, remaining: rest(), sqlFault: true, feedback });
      }
      if (f.stop) {
        throw new HttpError(409, sqlRunText(
          `自動では流せない SQL（データベースへの命令）があったので、その SQL の手前で止めました。${before}${mergeNote}その SQL を自動で流せなかった理由：${f.stop}`,
          [`自動では流せない SQL：${f.path}`],
        ), { ...info, ran, remaining: rest() });
      }
      let out: Awaited<ReturnType<typeof execSqlFile>>;
      try {
        out = await execSqlFile(sb, ctx, caller, r, env.target, f, heads.length || !f.pull ? from : { branch: base, pulls: [f.pull] }, startedAt);
      } catch (e) {
        if (e instanceof HttpError) {
          throw new HttpError(e.status, sqlRunText(`SQL（データベースへの命令）は流していません。${e.message}${before}${mergeNote}`, [`流していない SQL：${f.path}`]), { ...info, ran, remaining: rest() });
        }
        throw e;
      }
      ran.push({ file: f.path, result: out.state, ...(out.error ? { error: out.error } : {}) });
      if (out.state !== "success") {
        // 包まずに流したときは、失敗した文より前の文が DB に残っている（KAIZEN202612-086）
        const feedback = out.state === "failed" && out.bad ? await tell(f, out.error ?? "", true) : null;
        const what = out.state !== "failed"
          ? `データベース「${info.database}」で SQL（データベースへの命令）を流しましたが、結果が分からなかったので、止めました。データベースを見て、流れたかどうかを確かめてください。`
          : `データベース「${info.database}」で SQL（データベースへの命令）を流したところ、${feedback ? "SQL の誤りで" : ""}失敗したので、止めました。`
            + (f.raw
              ? "この SQL は、1文ずつ流しました（トランザクションで包まずに流しました）。そのため、失敗した文より前の文は、データベースに残っています。"
              : "失敗した SQL は取り消したので、この SQL の分は、データベースに残っていません。");
        throw new HttpError(409, sqlRunText(
          `${what}${before}${mergeNote}${feedback ? told(feedback) + fixNext : ""}`,
          [`止めた SQL：${f.path}`, out.error ? `データベースが返したこと：${out.error}` : null, feedback && toldDetail(feedback)],
        ), {
          ...info, ran, remaining: rest(), sqlFault: !!feedback, ...(feedback ? { feedback } : {}),
        });
      }
    }
    const remaining = rest();
    return res.status(200).json({
      ok: true, complete: !remaining.length, ...info, ran, remaining,
      ...(heads.length ? { headSha: heads[0].sha } : {}),
      ...(plan.changed.length ? { warnings: [`流したあとに、中身が変わっている SQL があります（もう一度は流していません）：${plan.changed.map(name).join("、")}`] } : {}),
    });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/ticket-sql-count { wbs, base, productionDb, sql, repo? }（KAIZEN202612-089）
 *
 * 「AIで実装」の AI が、データを消す・書き換える SQL を書く前に呼ぶ。入れ先のブランチ（base）の環境が、今見ている DB の件数を読む。
 * ・読む DB は ticket-sql-run と同じ決め方（sqlEnvOf）。PR はまだ無くてよい
 * ・返すのは件数（数字）だけ。送られた SQL を select count(*) from (…) の形に包んで流す（sqlConn.ts の countSqlText）
 * ・読み取り専用のトランザクションで、1文だけしか流せない流し方で流し、必ず取り消す。1回 10 秒まで
 * ・ticket-sql-run の「同じ DB に同時に1本だけ」の印は取らない（SQL を流している途中でも読めるように）
 * ・select の誤りは sqlFault にしない。起票者へのコメントも入れない
 * productionDb … 手順書をコピーしたときに「本番の DB」だったか。今と違えば、読まずに止める（ticket-sql-run と同じ）
 */
async function handleTicketSqlCount(sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string }, body: Record<string, any>, res: any) {
  if (typeof body.productionDb !== "boolean") throw new HttpError(400, "productionDb（手順書をコピーしたときに、本番の DB だったか）は true か false で指定してください。");
  const base = String(body.base ?? "").trim();
  if (!base) throw new HttpError(400, "base（入れ先のブランチ）は必須です。");
  const ctx = await projectContext(sb, caller, key.project_id, "merge", { repo: body.repo });
  const counted = countSqlOf(body.sql);
  if (!counted.ok) throw new HttpError(409, sqlRunText(`件数は読んでいません。${counted.error}`));
  try {
    const token = await installationToken(ctx.installationId);
    const r = await sqlRepoOf(sb, ctx, token);
    const env = r && await sqlEnvOf(r, base);
    if (!r || !env) {
      throw new HttpError(409, sqlRunText(`入れ先の「${base}」に、データベースが決まっていなかったので、件数は読んでいません。プロジェクトの設定の「インフラ」で、「${base}」のデータベースを決めてください。`));
    }
    // 読むだけなので、「自動で流す」がオフ・実行済みを確かめていない環境でも読む（どの DB を見ているかは決まっている）
    if (env.reason && !(env.target && (env.reason.code === "off" || env.reason.code === "unconfirmed"))) {
      throw new HttpError(409, sqlRunText(`件数は読んでいません。${env.reason.text}`));
    }
    const info = { wbs: ticket.wbs, database: String(env.target.name), base, productionDb: env.sqlFirst };
    if (env.sqlFirst !== body.productionDb) {
      throw new HttpError(409, sqlRunText(env.sqlFirst
        ? `手順書をコピーしたあとに、入れ先の「${base}」が使うデータベースが、本番のデータベース「${env.target.name}」に変わりました。そのため、件数は読んでいません。「AIで実装」で手順書をコピーし直してください。`
        : `手順書をコピーしたあとに、入れ先の「${base}」が使うデータベースが、本番ではないデータベース「${env.target.name}」に変わりました。そのため、件数は読んでいません。「AIで実装」で手順書をコピーし直してください。`), info);
    }
    const url = sqlUrlOf(env.target);
    const relay = relayOf(env.target);
    const name = `${base} → ${env.target.name}`;
    // 誰が・いつ・どの SQL を読んだかを残す（ticket-sql-run とは種類を分ける。記録の文は 500 文字まで）
    await writeLog(sb, ctx, caller, "count_sql", 0, "start", `${ticket.wbs} / ${name} / ${counted.sql}`);
    let out: CountOutcome;
    try {
      out = relay
        ? await relayCount(relay, relayNameOf(String(env.target.id)), url, counted, SQL_COUNT_MAX_MS)
        : await countSqlText(url, counted, SQL_COUNT_MAX_MS);
    } catch (e) {
      console.error("[sql count]", (e as any)?.code ?? "", (e as Error)?.name ?? "");
      out = { state: "failed", kind: "conn", error: "件数を読む途中で、思いがけない失敗が起きました。少し待ってから、もう一度お試しください。" };
    }
    await writeLog(sb, ctx, caller, "count_sql", 0, out.state === "counted" ? "ok" : "error",
      `${ticket.wbs} / ${name} / ${out.state === "counted" ? `${out.count}件` : out.error}`);
    if (out.state !== "counted") {
      const plain = out.kind === "sql"
        ? `データベース「${info.database}」が、送られた SQL を受け付けなかったので、件数は読んでいません。${COUNT_ONLY_SELECT}データベースが返したこと：${out.error}`
        : out.kind === "timeout"
          ? `データベース「${info.database}」で、件数を読むのに時間がかかりすぎたので、取り消しました。${out.error}`
          : `データベース「${info.database}」の件数を読めませんでした。${out.error}`;
      throw new HttpError(409, sqlRunText(plain), info);
    }
    return res.status(200).json({ ok: true, count: out.count, ...info });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/** 正しい SQL ではなかったときの、起票者へのコメントの結果（KAIZEN202612-086）。body … 登録したコメントの文 */
type SqlFeedback =
  | { commented: true; commentId: string; url: string | null; body: string; warnings: string[] }
  | { commented: false; error: string; body: string };

/**
 * 「AIで実装」で流した SQL が正しくなかったとき、チケットにコメントを登録して起票者へ知らせる（KAIZEN202612-086）。
 * 知らせ方は ticket-comment と同じ（ベルと Slack。子チケットで起票者が空なら親の起票者）。失敗しても、SQL の応答は落とさない
 */
async function sqlFeedback(
  sb: SupabaseClient, key: ApiKeyRow, ticket: { id: string; wbs: string },
  p: { repo: string; number: number; database: string; path: string; error: string; raw: boolean; merged: boolean; executed: boolean },
): Promise<SqlFeedback> {
  const pr = `https://github.com/${p.repo}/pull/${p.number}`;
  // 書き方は「AIで実装」の手順書の「コメントの書き方」と同じ（KAIZEN202612-088）。
  // 何が起きたか・してほしいことを先に、ふだんの言葉で書き、ファイル名・DB が返したエラー・PR の URL は最後の「詳しい情報（エンジニア向け）」にまとめる
  const lead = "SQL（データベースへの命令）に誤りがあったので、データベースに流せませんでした。SQL を直してください。";
  const happened = [
    p.executed
      ? `「AIで実装」で、Dev Ticket が SQL をデータベース「${p.database}」に流したところ、SQL の誤りで失敗しました。`
      : `「AIで実装」で、Dev Ticket が SQL をデータベース「${p.database}」に流す前に、SQL の誤りを見つけました。そのため、この SQL は流していません。`,
    ...(p.executed ? [p.raw
      ? "この SQL は、1文ずつ流しました（トランザクションで包まずに流しました）。そのため、失敗した文より前の文は、データベースに残っています。"
      : "失敗した SQL は取り消したので、この SQL の分は、データベースに残っていません。"] : []),
    p.merged
      ? "このプルリクエストは、もうマージされています。"
      : "AI は、マージせずに止まっています。",
  ];
  const todo = [
    "SQL の誤りを直してください。どこが誤っているかは、下の「詳しい情報（エンジニア向け）」に書いてあります。",
    ...(p.raw ? ["直した SQL を流すと、最初の文からもう一度流れます。もう一度流しても失敗しない書き方にするか、データベースに残っている分を確かめてください。"] : []),
    p.merged
      ? "直した SQL を、新しいプルリクエストでマージ先に入れてから、もう一度 SQL を流してください。"
      : "直した SQL を、同じブランチに push（GitHub へ送ること）してから、もう一度 SQL を流してください。AI に続けさせるときは、AI に「続けて」と伝えます。",
  ];
  const details = [`プルリクエスト：#${p.number}（${pr}）`, `ファイル：${p.path}`, `流した DB：${p.database}`];
  const lines = [
    lead,
    "",
    "何が起きたか",
    ...happened.map(l => `・${l}`),
    "",
    "してほしいこと",
    ...todo.map(l => `・${l}`),
    "",
    "詳しい情報（エンジニア向け）",
    ...details.map(l => `・${l}`),
    "・DB が返したこと（行は、ファイルの中の行）：",
    p.error,
  ];
  const body = lines.join("\n");
  const list = (items: string[]) => `<ul>${items.map(l => `<li><p>${escHtml(l)}</p></li>`).join("")}</ul>`;
  const html = [
    `<p><strong>${escHtml(lead)}</strong></p>`,
    `<p><strong>何が起きたか</strong></p>`, list(happened),
    `<p><strong>してほしいこと</strong></p>`, list(todo),
    `<p><strong>詳しい情報（エンジニア向け）</strong></p>`,
    `<ul><li><p>プルリクエスト：<a href="${escHtml(pr)}">#${p.number}</a></p></li><li><p>ファイル：<code>${escHtml(p.path)}</code></p></li><li><p>流した DB：${escHtml(p.database)}</p></li></ul>`,
    `<p>DB が返したこと（行は、ファイルの中の行）：</p><pre><code>${escHtml(p.error)}</code></pre>`,
  ].join("");
  try {
    const { data: row, error } = await sb.from("sprint_tickets").select("id, wbs, title, status, parent_id, created_by").eq("id", ticket.id).maybeSingle();
    if (error || !row) return { commented: false, error: error?.message ?? "チケットが見つかりません", body };
    const posted = await postTicketComment(sb, {
      key, ticket: row as any, via: `SQL の自動実行の結果（API連携（${key.name}））`, html, plain: `${p.path.split("/").pop()}：${p.error}`,
      notifyTitle: actor => `${actor}さん（AI）の SQL の自動実行で、SQL を直してほしいところがあります`,
    });
    if (!posted.ok) return { commented: false, error: posted.error, body };
    // KAIZEN202612-091 起票者が SQL を直すまで止まるので、ステータスを「実装中断（コメントあり）」にする
    const paused = await pauseTicket(sb, String(row.id), key.created_by || "API連携", "SQL の誤りを知らせるコメントを入れた");
    return { commented: true, commentId: posted.commentId, url: posted.url, body, warnings: paused.changed || !paused.warning ? posted.warnings : [...posted.warnings, paused.warning] };
  } catch (e) {
    return { commented: false, error: (e as Error)?.message ?? String(e), body };
  }
}

/** 環境のブランチの先頭に、そのコミットが入っているか */
async function containsCommit(r: SqlRepo, base: string, sha: string): Promise<boolean> {
  const head = r.topo.heads.get(base);
  if (!head || !sha) return false;
  if (head === sha) return true;
  try {
    const c = await r.f(`/compare/${sha}...${head}?per_page=1`);
    return c?.status === "ahead" || c?.status === "identical";
  } catch (e) {
    if (e instanceof GithubError && e.status === 404) return false;
    throw e;
  }
}

/**
 * つなぐ DB を変えるときの、足りない SQL（KAIZEN202612-054-4）。オーナー・管理者だけ。
 *   POST /api/github/flow-sql-diff     { projectId, repo?, branch, targetId } … 変える前の DB に入っていて、変えた先に入っていない SQL
 *   POST /api/github/flow-sql-diff-run { …, fromId, path, hash, confirmProduction? } … そのいちばん前の1本を、変えた先に流す。画面が、切り替える前に1本ずつくり返し呼ぶ
 * 準備ができていないリポジトリ・同じ DB のままのときは { diff: null }（画面は何も足さない）。
 * fromId … 画面で見せた、変える前の接続先（分からなければ空）。変わっていたら流さない
 */
async function handleFlowSqlDiff(sb: SupabaseClient, caller: Caller, req: any, res: any, run: boolean) {
  const startedAt = Date.now();
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  assertVercelAdmin(caller, "つなぐ DB ");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { repo: body.repo });
  const branch = String(body.branch ?? "").trim();
  try {
    const token = await installationToken(ctx.installationId);
    const r = await sqlRepoOf(sb, ctx, token);
    const d = r && await sqlDiffOf(r, branch, String(body.targetId ?? ""));
    if (!run) {
      if (!d) return res.status(200).json({ diff: null });
      const tickets = await ticketsOfSql(sb, ctx, [...d.files, ...d.outside]);
      const view = (t: any) => (t ? { id: String(t.id), name: String(t.name), isProduction: !!t.is_production } : null);
      const withTickets = <T extends { path: string }>(list: T[]) => list.map(f => ({ ...f, tickets: tickets.get(f.path) ?? [] }));
      return res.status(200).json({ diff: { branch, before: view(d.before), after: view(d.after), reason: d.reason, files: withTickets(d.files), outside: withTickets(d.outside) } });
    }
    if (!r || !d || String(d.before?.id ?? "") !== String(body.fromId ?? "")) {
      throw new HttpError(409, `${branch} がつなぐ DB が、画面を開いたあとに変わりました。この SQL は流していません。画面を開き直して、確かめてください。`);
    }
    if (d.reason) throw new HttpError(409, `${d.reason}この SQL は流していません。`);
    if (d.after.is_production && body.confirmProduction !== true) throw new HttpError(409, "本番の DB です。本番のデータが変わることを確かめてから、もう一度実行してください。");
    const path = String(body.path ?? "");
    if (d.done.includes(path)) return res.status(200).json({ state: "already", error: null });
    const file = d.files[0];
    if (!file || file.path !== path || file.hash !== String(body.hash ?? "")) throw new HttpError(409, "画面で見せたあとに、流す SQL が変わりました。この SQL は流していません。画面を開き直して、確かめてください。");
    if (file.stop) throw new HttpError(409, file.stop);
    return res.status(200).json(await execSqlFile(sb, ctx, caller, r, d.after, file, { branch, pulls: file.pull ? [file.pull] : [] }, startedAt));
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-env-db { projectId, repo?, branch, targetId, confirmProduction?, overwrite?, checkOnly? }
 *
 * checkOnly … 切り替えられるかを確かめるだけで、何も変えない。先に SQL を流すとき（KAIZEN202612-054-4）
 * 環境のつなぎ先を変える（ENHA2-063-5）。オーナー・管理者だけ。本番のブランチでは止める。targetId が空なら Vercel の設定のままに戻す。
 * release: true … 一覧から外した環境・本番になったブランチに残っている設定を外す（デプロイはしない）。
 * 本番の DB を選んだときは confirmProduction が要る（無ければ 409）。
 * Vercel の画面で設定した変数を上書きするときは overwrite が要る（無ければ何も変えずに、その名前を { overwrite } で返す）
 */
async function handleFlowEnvDb(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  assertVercelAdmin(caller, "つなぐ DB ");
  const { body, ctx, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  const [topo, link, places] = await Promise.all([
    readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), requireLink(sb, ctx), loadEnvPlaces(sb, ctx.id, ctx.repo),
  ]);
  const branch = String(body.branch ?? "").trim();
  const parent = topo.parents.includes(branch);
  const onVercel = !places || placeOf(places, link, branch).place === "vercel";
  try {
    if (body.release === true) {
      const prod = await vercelProd(sb, link, { fresh: true });
      if (!prod?.branch) throw new HttpError(409, "Vercel から、本番のブランチを読めませんでした。時間をおいて、もう一度お試しください。");
      if (parent && onVercel && branch !== prod.branch && branch !== prod.live) throw new HttpError(400, `${branch} は今も使っている環境です。「DB を選ぶ」から「Vercel の設定のまま」に戻してください。`);
      await releaseEnvDb(sb, link, branch);
      await writeLog(sb, ctx, caller, "change_env_db", 0, "ok", `${branch} の設定を外した`);
      await touchFlow(sb, ctx.id, ctx.repo);
      return res.status(200).json({ db: null });
    }
    if (!parent) throw new HttpError(400, notParent(branch));
    if (!onVercel) throw new HttpError(400, `「${branch}」は、動いている場所が Vercel ではないので、つなぐ DB を選べません。プロジェクトの「設定」の「インフラ」で確かめてください。`);
    const db = await applyEnvDb(sb, link, caller.name, {
      branch, targetId: String(body.targetId ?? ""), confirmProduction: body.confirmProduction === true, overwrite: body.overwrite === true, checkOnly: body.checkOnly === true,
    });
    if (!db) return res.status(200).json({ db: null, checked: true });
    await writeLog(sb, ctx, caller, "change_env_db", 0, db.state === "failed" ? "error" : "ok", `${branch} → ${db.name ?? "Vercel の設定のまま"}${db.message ? ` / ${db.message}` : ""}`);
    await touchFlow(sb, ctx.id, ctx.repo);
    return res.status(200).json({ db });
  } catch (e) {
    // まだ何も変えていない。画面で、上書きしてよいかを確かめてもらう
    if (e instanceof DbError && e.payload?.needsOverwrite) return res.status(200).json({ db: null, overwrite: e.payload.needsOverwrite });
    throw vercelHttpError(e);
  }
}

/** POST /api/github/flow-env-db-status { projectId, repo?, branch } 切り替えたあとのデプロイの進み具合。プロジェクトを見られる人が使う */
async function handleFlowEnvDbStatus(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  try {
    return res.status(200).json({ db: await refreshEnvDb(sb, await requireLink(sb, ctx), String(body.branch ?? "")) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-prod-preview { projectId, repo?, branch }
 *
 * 本番のブランチを branch に変えたときの、中身の差（コミットの数）を返す。チケットの差は画面が flow-state から出す。
 * current … Vercel の今の設定。画面はこれを flow-prod の before に渡す
 * ahead … 新しく本番に入るコミット／behind … 本番から無くなるコミット。比べられなければ null
 */
async function handleFlowProdPreview(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { ctx, f, link, branch } = await flowProdContext(sb, caller, req);
  const prod = await vercelProd(sb, link, { fresh: true });
  if (!prod?.branch) throw new HttpError(409, link.conn.state === "ok" ? "Vercel から、本番のブランチの設定を読めませんでした。時間をおいて、もう一度お試しください。" : reconnectMessage(link.conn.state));
  const cmp = prod.branch === branch ? null
    : await f(`/compare/${encodeURIComponent(prod.branch)}...${encodeURIComponent(branch)}?per_page=1`).catch(() => null);
  const { data: last } = await sb.from("github_action_logs").select("actor_name, detail, created_at")
    .eq("project_id", ctx.id).eq("repo", ctx.repo).eq("action", "change_prod").eq("result", "ok")
    .order("created_at", { ascending: false }).order("id", { ascending: false }).limit(1);
  const l = (last as any[] | null)?.[0];
  return res.status(200).json({
    current: prod.branch, live: prod.live, pending: prodPending(prod), projectName: link.projectName,
    ahead: cmp ? Number(cmp.ahead_by ?? 0) : null, behind: cmp ? Number(cmp.behind_by ?? 0) : null,
    last: l ? { by: l.actor_name ?? "", detail: l.detail ?? "", at: l.created_at } : null,
  });
}

/**
 * POST /api/github/flow-prod { projectId, repo?, branch, before }
 *
 * 本番のブランチを変える。Vercel の設定が変わるだけで、公開の内容は次に branch へ変更が入ったときに変わる。
 * before（画面で見ていた値）と Vercel の今の設定が違えば、変えずに止める
 */
async function handleFlowProd(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, link, branch } = await flowProdContext(sb, caller, req);
  const before = String(body.before ?? "").trim();
  if (!before) throw new HttpError(400, "今の本番のブランチ（before）を指定してください。");
  try {
    const prod = await changeProdBranch(sb, link, before, branch);
    await writeLog(sb, ctx, caller, "change_prod", 0, "ok", `${before} → ${branch}`);
    await touchFlow(sb, ctx.id, ctx.repo);
    return res.status(200).json({ ok: true, branch, live: prod.live, pending: prodPending(prod) });
  } catch (e) {
    await writeLog(sb, ctx, caller, "change_prod", 0, "error", `${before} → ${branch} / ${(e as Error)?.message ?? ""}`);
    throw vercelHttpError(e);
  }
}

/** 環境の設定を変えられるのは、オーナー・管理者だけ（ENHA2-062） */
/**
 * POST /api/github/flow-last-branch { projectId, repo?, branch }
 *
 * 最後のブランチ（本番に出るブランチ）を決める（KAIZEN202612-095）。オーナー・管理者だけ。
 * branch が空なら未設定に戻す（Vercel の設定か GitHub のデプロイの記録から分かった本番のブランチを使う）。
 * 決められるのは、GitHub にあるブランチだけ。Vercel の設定・GitHub のブランチは変えない
 */
async function handleFlowLastBranch(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  assertFlowAdmin(caller);
  const { body, ctx, f } = await flowContext(sb, caller, req, "view");
  const branch = String(body.branch ?? "").trim().replace(/^refs\/heads\//, "") || null;
  if (branch) {
    const bad = branchNameError(branch);
    if (bad) throw new HttpError(400, bad);
    if (!await readHead(f, branch)) throw new HttpError(409, `ブランチ「${branch}」が GitHub にありません。`);
  }
  const { error } = await sb.from("github_flow_repos").upsert(
    { project_id: ctx.id, repo: ctx.repo, last_branch: branch }, { onConflict: "project_id,repo" });
  if (error) {
    if (/last_branch/.test(error.message)) {
      throw new HttpError(409, "最後のブランチを保存する準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
    }
    throw new Error(error.message);
  }
  await touchFlow(sb, ctx.id, ctx.repo);
  await writeLog(sb, ctx, caller, "update_last_branch", 0, "ok", branch ? `最後のブランチ → ${branch}` : "最後のブランチ → 未設定");
  return res.status(200).json({ ok: true, branch });
}

function assertFlowAdmin(caller: Caller) {
  if (caller.role !== "owner" && caller.role !== "admin") {
    throw new HttpError(403, "環境を追加・編集できるのは、オーナーと管理者だけです。");
  }
}

const sameEnvs = (a: FlowEnv[], b: FlowEnv[]) => JSON.stringify(a.map(e => [e.name, e.next])) === JSON.stringify(b.map(e => [e.name, e.next]));

/** 環境の設定を変える操作で共通の準備。SQL を当てる前は理由を付けて止める */
async function flowEnvContext(sb: SupabaseClient, caller: Caller, req: any) {
  assertFlowAdmin(caller);
  const c = await flowContext(sb, caller, req, "view");
  const topo = await readTopo(sb, c.f, c.ctx.id, c.ctx.repo, c.defaultBranch);
  if (!topo.ready) throw new HttpError(409, "環境を追加・編集する準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  return { ...c, topo };
}

/** 新しく環境にするブランチの名前の誤り。無ければ null */
async function envNameError(sb: SupabaseClient, ctx: ProjectCtx, name: string): Promise<string | null> {
  const bad = branchNameError(name);
  if (bad) return bad;
  if (FIX_BRANCH_RE.test(name)) return `「${name}」は、コンフリクトを直すための一時的なブランチの名前なので、環境には使えません。`;
  const rec = await findFlowBranch(sb, ctx.id, ctx.repo, name);
  return rec ? `「${name}」は、${rec.kind === "bundle" ? "まとめのブランチ" : "開発ブランチ"}として使われています（前に使った名前も使えません）。別の名前にしてください。` : null;
}

/**
 * POST /api/github/flow-envs { projectId, repo?, envs: [{ name, next }], before: [{ name, next }] }
 *
 * 環境の設定（名前・並び順・次に進む先）をまとめて書き換える（ENHA2-062-1）。オーナー・管理者だけ。
 * before … 画面で見ていた設定。今の設定と違えば、ほかの人の変更を消さないように止める。
 * 一覧から外しても、GitHub のブランチは消さない。新しく足せるのは、GitHub に既にあるブランチだけ
 */
async function handleFlowEnvs(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, f, topo } = await flowEnvContext(sb, caller, req);
  const parse = (raw: unknown): FlowEnv[] => (Array.isArray(raw) ? raw : []).map(e => ({
    name: String((e as any)?.name ?? "").trim(), next: String((e as any)?.next ?? "").trim(),
  }));
  if (!Array.isArray(body.envs)) throw new HttpError(400, "環境の設定が不正です。");
  const envs = parse(body.envs);
  if (!Array.isArray(body.before) || !sameEnvs(parse(body.before), topo.settings)) {
    throw new HttpError(409, "ほかの人が環境の設定を変えました。画面を読み直してから、もう一度お試しください。");
  }
  const bad = envListError(envs, topo.base);
  if (bad) throw new HttpError(400, bad);
  for (const { name } of envs.filter(e => !topo.settings.some(x => x.name === e.name))) {
    const err = await envNameError(sb, ctx, name);
    if (err) throw new HttpError(400, err);
    if (!await readHead(f, name)) throw new HttpError(409, `ブランチ「${name}」が GitHub にありません。`);
  }
  await saveFlowEnvs(sb, ctx.id, ctx.repo, envs);
  await writeLog(sb, ctx, caller, "update_envs", 0, "ok", envs.map(e => `${e.name} → ${e.next}`).join(" / ") || "環境なし");
  return res.status(200).json({ ok: true, envs });
}

/**
 * POST /api/github/flow-env-add { projectId, repo?, name, from, next, adopt? }
 *
 * 環境を1つ追加する（ENHA2-062-3）。from の先頭から GitHub にブランチを作り、環境として登録する。オーナー・管理者だけ。
 * 同じ名前のブランチが既にあれば、何もせずに { exists: true } を返す。adopt を付けると、作らずにそのブランチを登録する。
 * 作れなかったときは登録しない。
 * 登録したあと、リポジトリが Vercel に結びついていて、その環境の URL がまだ無ければ、Vercel にその環境の画面を作らせる（KAIZEN202612-119）。
 * deploy … 作らせた画面（画面はこれで進み具合を読む）／deployError … 作らせられなかった理由。どちらでも、環境の追加は成功のまま返す
 */
async function handleFlowEnvAdd(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, topo, defaultBranch } = await flowEnvContext(sb, caller, req);
  const name = String(body.name ?? "").trim().replace(/^refs\/heads\//, "");
  const from = String(body.from ?? "").trim();
  const next = String(body.next ?? "").trim();
  const adopt = body.adopt === true;
  // 次に進む先の手前に並べる。main に進むものは最後
  const withNew = (list: FlowEnv[]) => {
    const at = list.findIndex(e => e.name === next);
    return [...list.slice(0, at < 0 ? list.length : at), { name, next }, ...(at < 0 ? [] : list.slice(at))];
  };
  const bad = await envNameError(sb, ctx, name) ?? envListError(withNew(topo.settings), topo.base);
  if (bad) throw new HttpError(400, bad);

  const exists = !!await readHead(f, name);
  if (exists && !adopt) return res.status(200).json({ ok: true, exists: true });
  if (!exists) {
    if (adopt) throw new HttpError(409, `ブランチ「${name}」が GitHub にありません。もう一度お試しください。`);
    if (from !== topo.base && !topo.envs.includes(from)) throw new HttpError(400, `どこから作るかは、${[topo.base, ...topo.envs].join("・")} から選んでください。`);
    if (ctx.perms.branch !== "write") throw new HttpError(403, NEED_MESSAGE.branch);
    await assertPermitted(ctx.installationId, "create-branch");
    try {
      await gh(token, `/repos/${ctx.repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${name}`, sha: topo.heads.get(from) } });
    } catch (e) {
      await writeLog(sb, ctx, caller, "create_branch", 0, "error", `${name} / ${(e as Error)?.message ?? ""}`);
      // 確かめたあとに、ほかの人が同じ名前で作った
      if (e instanceof GithubError && e.status === 422 && /already exists/i.test(e.message)) return res.status(200).json({ ok: true, exists: true });
      const block = await explainForbidden(ctx.installationId, "create-branch", e);
      if (block) throw new HttpError(403, block.message, { permission: block });
      if (e instanceof GithubError && e.status === 422) {
        throw new HttpError(409, `ブランチ「${name}」を GitHub に作れませんでした。名前が使えないか、リポジトリのルールで止められています。環境は登録していません。`);
      }
      throw e;
    }
    await writeLog(sb, ctx, caller, "create_branch", 0, "ok", `${from} → ${name}（環境）`);
  }

  // 作っているあいだに、ほかの人が設定を変えていることがある。今の設定に足す
  const latest = (await loadFlowEnvs(sb, ctx.id, ctx.repo)).list ?? topo.settings;
  const envs = withNew(latest);
  const conflict = envListError(envs, topo.base);
  if (conflict) throw new HttpError(409, `${conflict}${exists ? "" : `（ブランチ「${name}」は GitHub に作りました。環境としては登録していません）`}`);
  await saveFlowEnvs(sb, ctx.id, ctx.repo, envs);
  await writeLog(sb, ctx, caller, "update_envs", 0, "ok", `${name} → ${next}（追加）`);

  let deploy: VercelDeploy | null = null;
  let deployError: string | null = null;
  try {
    const link = await loadLink(sb, ctx.organizationId, ctx.repo);
    // 結びついていない・URL がもうある・本番のブランチ などのときは、何もしない
    if (link && !await envDeployBlock(sb, ctx, f, topo, defaultBranch, link, name, false)) deploy = await startEnvDeploy(sb, ctx, caller, link, name);
  } catch (e) {
    deployError = (e as Error)?.message || "Vercel が画面を作りませんでした。";
  }
  return res.status(200).json({ ok: true, name, created: !exists, envs, deploy, deployError });
}

// ── 環境の画面を Vercel に作らせる（KAIZEN202612-119） ─────────────────────

/**
 * branch の画面を Vercel に作らせてよいか。だめなら理由を返す（よければ null）。
 *   ・Vercel の接続が使える状態
 *   ・動いている場所：button（［URL を作る］）は「Vercel」のときだけ。環境の追加のときは、Vercel ではない場所にしてあれば作らない
 *   ・本番のブランチ（Vercel の本番の設定・最後のブランチ）ではない
 *   ・その環境の URL（登録したもの・Vercel から読み取ったもの・デプロイの記録のもの）が無い
 */
async function envDeployBlock(
  sb: SupabaseClient, ctx: ProjectCtx, f: FlowGh, topo: FlowTopo, defaultBranch: string, link: VercelLink, branch: string, button: boolean,
): Promise<string | null> {
  if (link.conn.state !== "ok") return reconnectMessage(link.conn.state);
  const places = await loadEnvPlaces(sb, ctx.id, ctx.repo);
  if (button ? !!places && placeOf(places, link, branch).place !== "vercel" : isElsewhere(places, branch)) {
    return `「${branch}」は、動いている場所が Vercel ではないので、画面を作らせられません。プロジェクトの「設定」の「インフラ」で確かめてください。`;
  }
  const [prod, rec] = await Promise.all([
    vercelProd(sb, link, { fresh: true }),
    prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { parents: topo.heads }),
  ]);
  if (!prod?.branch) return "Vercel から、本番のブランチを読めませんでした。時間をおいて、もう一度お試しください。";
  if ([prod.branch, prod.live, rec.branch].includes(branch)) return `「${branch}」は本番のブランチなので、Dev Ticket からは画面を作りません。`;
  const [envUrls, readUrls] = await Promise.all([loadEnvUrls(sb, ctx.id, ctx.repo), vercelUrls(sb, link, [branch], { fresh: true })]);
  if (envUrls?.[branch] || readUrls[branch] || rec.urls?.[branch]) return `「${branch}」には、もう URL があります。画面を読み直してください。`;
  return null;
}

/** Vercel に画面を作らせ、操作の記録に残す */
async function startEnvDeploy(sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, link: VercelLink, branch: string): Promise<VercelDeploy> {
  try {
    const d = await deployBranch(sb, link, branch);
    await writeLog(sb, ctx, caller, "env_deploy", 0, d.state === "failed" || d.state === "canceled" ? "error" : "ok",
      `${branch} の画面を Vercel の「${link.projectName}」に作らせた${d.message ? ` / ${d.message}` : ""}`);
    return d;
  } catch (e) {
    await writeLog(sb, ctx, caller, "env_deploy", 0, "error", `${branch} の画面を Vercel に作らせられなかった / ${(e as Error)?.message ?? ""}`);
    throw e;
  }
}

/**
 * POST /api/github/flow-env-deploy { projectId, repo?, branch }
 *
 * インフラの［URL を作る］（KAIZEN202612-119）。オーナー・管理者だけ。
 * 動いている場所が Vercel・接続が使える・URL が無い・本番のブランチではない、をここでも確かめてから、Vercel に画面を作らせる。
 * 同じブランチの画面を作っている最中なら、新しく頼まずにそれを返す
 */
async function handleFlowEnvDeploy(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (caller.role !== "owner" && caller.role !== "admin") throw new HttpError(403, "環境の URL を作れるのは、オーナーと管理者だけです。");
  const { body, ctx, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  const branch = String(body.branch ?? "").trim();
  const [topo, link] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), requireLink(sb, ctx)]);
  if (!topo.parents.includes(branch)) throw new HttpError(400, notParent(branch));
  try {
    const block = await envDeployBlock(sb, ctx, f, topo, defaultBranch, link, branch, true);
    if (block) throw new HttpError(409, block);
    return res.status(200).json({ deploy: await startEnvDeploy(sb, ctx, caller, link, branch) });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

/**
 * POST /api/github/flow-env-deploy-status { projectId, repo?, branch, id }
 *
 * 作らせた画面の状態と、その環境の URL（KAIZEN202612-119）。URL は控えを使わずに読み直す（できたときだけ）。
 * 終わったら（URL が取れた・失敗した・取り消された）操作の記録に残し、ブランチ管理にも知らせる。画面は15秒ごとに呼ぶ
 */
async function handleFlowEnvDeployStatus(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { installation: false, repo: body.repo });
  const branch = String(body.branch ?? "").trim();
  const id = String(body.id ?? "").trim();
  if (!branch || !id) throw new HttpError(400, "環境と、作らせた画面の ID を指定してください。");
  try {
    const link = await requireLink(sb, ctx);
    const deploy = await readDeploy(sb, link, id);
    const url = deploy.state === "ready" ? (await vercelUrls(sb, link, [branch], { fresh: true }))[branch] ?? null : null;
    if (url || deploy.state === "failed" || deploy.state === "canceled") {
      await writeLog(sb, ctx, caller, "env_deploy", 0, url ? "ok" : "error", url ? `${branch} の画面ができた / ${url}` : `${branch} の画面ができなかった / ${deploy.message ?? ""}`);
      if (url) await touchFlow(sb, ctx.id, ctx.repo);
    }
    return res.status(200).json({ deploy, url });
  } catch (e) {
    throw vercelHttpError(e);
  }
}

// ── ブランチの名前を変える（KAIZEN202612-112） ─────────────────────────

/** 名前を変えられない理由。画面はボタンを押したときに、ダイアログを開かずにポップアップで出す */
type RenameBlock =
  | { kind: "kind" | "prod" | "permission" | "merged"; message: string }
  | { kind: "pulls"; message: string; pulls: { number: number; url: string; title: string }[] }
  | { kind: "tickets"; message: string; tickets: string[] };

/** 次の環境にマージしたあとの開発ブランチ・まとめのブランチを止めるときの文（KAIZEN202612-116。画面のツールチップと同じ） */
const RENAME_MERGED_MESSAGE = "マージ後はブランチ名を変更できません";

/** 名前を変えるブランチから出ている、まだマージしていない PR。名前を変えると GitHub が閉じるので、新しい名前で作り直す（KAIZEN202612-116） */
interface RenamePull { number: number; url: string; title: string; body: string; base: string; draft: boolean }

/**
 * 名前を変えられるか。変えられなければ理由を返す。
 * 変えられるのは、開発ブランチ・まとめのブランチ・環境のブランチ（main・production も含む）。本番のブランチは変えない。
 * hotfix/〈番号〉・コンフリクトを直す一時的なブランチは変えない。
 * 開発ブランチ・まとめのブランチは、次の環境にマージしたあとは変えない（KAIZEN202612-116）。
 * まだマージしていない PR があっても変えられ、その PR は pulls に入れて返す（名前を変えたあとに作り直す）。環境のブランチは今までどおり止める
 */
async function renameBlockOf(
  sb: SupabaseClient, caller: Caller, ctx: ProjectCtx, f: FlowGh, topo: FlowTopo, rows: FlowRows, defaultBranch: string, name: string,
): Promise<{ block: RenameBlock | null; kind: "dev" | "bundle" | "env"; pulls: RenamePull[] }> {
  const rec = rows.branches.find(b => b.name === name && !b.deleted_at) ?? null;
  // 環境のブランチ（main・production を含む親のブランチ）
  const env = topo.parents.includes(name);
  const kind = env ? "env" : rec?.kind === "bundle" ? "bundle" : "dev";
  if (!env && (!rec || rec.kind === "hotfix" || FIX_BRANCH_RE.test(name))) {
    return { kind, pulls: [], block: { kind: "kind", message: rec?.kind === "hotfix"
      ? `「${name}」は一時的なブランチ（マージしたら消すもの）なので、名前を変えられません。`
      : `「${name}」は、名前を変えられるブランチ（開発ブランチ・まとめのブランチ・環境のブランチ）ではありません。画面を読み直してください。` } };
  }
  // 次の環境にマージしたあと（まとめのブランチに入っているときは、まとめのブランチが入ったあと）。画面ではボタンを押せない（KAIZEN202612-116）
  if (!env && renameLockedBranches(rows, topo).includes(name)) return { kind, pulls: [], block: { kind: "merged", message: `${RENAME_MERGED_MESSAGE}。` } };
  if (ctx.perms.branch !== "write") return { kind, pulls: [], block: { kind: "permission", message: NEED_MESSAGE.branch } };
  if (!await readHead(f, name)) return { kind, pulls: [], block: { kind: "kind", message: `ブランチ「${name}」が GitHub にありません。画面を読み直してください。` } };

  // 本番のブランチ。分からないときは、今までどおり既定ブランチを本番として扱う
  const [prod, vprod] = await Promise.all([
    prodBranchFor(sb, f, ctx.id, ctx.repo, defaultBranch, { parents: topo.heads }),
    vercelProdOf(sb, ctx.id, ctx.repo).catch(() => null),
  ]);
  const prodNames = [prod.branch ?? defaultBranch, prod.live, vprod?.branch, vprod?.live].filter(Boolean);
  if (prodNames.includes(name)) {
    return { kind, pulls: [], block: { kind: "prod", message: "本番のブランチは名前を変えられません。Vercel の本番に出すブランチの設定が古い名前のまま残り、本番に出なくなるためです。" } };
  }

  // そのブランチから出ている開いた PR。GitHub は、名前を変えたブランチから出ている開いた PR を閉じる。
  // 開発ブランチ・まとめのブランチは、名前を変えたあとに新しい名前で作り直す（KAIZEN202612-116）。環境のブランチは今までどおり止める
  const owner = ctx.repo.split("/")[0];
  const list = await f(`/pulls?state=open&head=${encodeURIComponent(`${owner}:${name}`)}&per_page=30`);
  const pulls: RenamePull[] = (Array.isArray(list) ? list : [])
    .filter((p: any) => p?.head?.ref === name && String(p.head?.repo?.full_name ?? ctx.repo).toLowerCase() === ctx.repo.toLowerCase())
    .map((p: any) => ({
      number: Number(p.number), url: String(p.html_url ?? `https://github.com/${ctx.repo}/pull/${p.number}`), title: String(p.title ?? ""),
      body: String(p.body ?? ""), base: String(p.base?.ref ?? ""), draft: p.draft === true,
    }))
    .sort((a, b) => a.number - b.number);
  if (env && pulls.length) {
    return { kind, pulls: [], block: { kind: "pulls", pulls: pulls.map(p => ({ number: p.number, url: p.url, title: p.title })), message: `「${name}」から出ている、まだマージされていないプルリクエスト（${pulls.map(p => `#${p.number}`).join("・")}）があるため、名前を変えられません。GitHub は、名前を変えたブランチから出ているプルリクエストを閉じてしまうためです。マージするか閉じてから、もう一度お試しください。` } };
  }

  // 入っているチケットに「進行中」のものがあれば止める（AI が手元の古い名前のまま push すると、古い名前のブランチが新しくできるため）。
  // 環境のブランチは、そこへ入れる開発ブランチ（まだ消えていないもの）のチケットを見る
  const own = env
    ? rows.branches.filter(b => !b.deleted_at && b.parent_branch === name && b.kind !== "hotfix").map(b => b.id)
    : [rec!.id, ...(rec!.kind === "bundle" ? rows.members.filter(m => m.bundle_id === rec!.id).map(m => m.branch_id) : [])];
  const ids = Array.from(new Set(rows.tickets.filter(t => own.includes(t.branch_id)).map(t => t.ticket_id)));
  if (ids.length) {
    const { data, error } = await sb.from("sprint_tickets").select("id, wbs").in("id", ids.slice(0, 500)).eq("status", "in-progress")
      .order("wbs", { ascending: true }).order("id", { ascending: true });
    if (error) throw new Error(error.message);
    const busy = ((data ?? []) as any[]).map(t => String(t.wbs || t.id));
    if (busy.length) {
      const shown = busy.slice(0, 10).join("・") + (busy.length > 10 ? ` ほか ${busy.length - 10} 件` : "");
      return { kind, pulls: [], block: { kind: "tickets", tickets: busy, message: `進行中のチケット（${shown}）があるため、名前を変えられません。` } };
    }
  }
  return { kind, block: null, pulls };
}

/**
 * 名前を変えたあと、閉じられた PR を新しい名前から同じマージ先・タイトル・本文で作り直し、
 * Dev Ticket のマージの記録とチケットの紐づけを新しい PR に付け替える（KAIZEN202612-116）。
 * 作り直せなかったものは、warnings に理由を足して返す（名前の変更は成功のまま）
 */
async function recreateRenamedPulls(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, token: string, name: string, pulls: RenamePull[], warnings: string[],
): Promise<{ from: number; to: number; url: string }[]> {
  const out: { from: number; to: number; url: string }[] = [];
  if (!pulls.length) return out;
  try {
    await assertPermitted(ctx.installationId, "create-pull");
  } catch (e) {
    warnings.push(`まだマージしていないプルリクエスト（${pulls.map(p => `#${p.number}`).join("・")}）を、新しい名前で作り直せませんでした（${(e as Error)?.message ?? ""}）。GitHub で「${name}」からプルリクエストを作り直してください。`);
    return out;
  }
  const owner = ctx.repo.split("/")[0];
  const sleep = (n: number) => new Promise(r => setTimeout(r, n));
  const hasRepo = await hasLinkRepoColumn(sb);
  for (const old of pulls) {
    let pr: any = null;
    let reason = "";
    // GitHub の名前の変更は裏で少し時間がかかることがあるので、作れるまで何回か待つ
    for (let i = 0; i < 5 && !pr; i++) {
      if (i) await sleep(1500);
      try {
        // GitHub が PR を閉じずに新しい名前へ付け替えていれば、それをそのまま使う
        const list = await gh(token, `/repos/${ctx.repo}/pulls?state=open&head=${encodeURIComponent(`${owner}:${name}`)}&base=${encodeURIComponent(old.base)}&per_page=10`);
        pr = (Array.isArray(list) ? list : []).find((p: any) => p?.head?.ref === name && p?.base?.ref === old.base) ?? null;
        if (!pr) {
          pr = await gh(token, `/repos/${ctx.repo}/pulls`, { method: "POST", body: { title: old.title, head: name, base: old.base, body: old.body, draft: old.draft } });
        }
      } catch (e) {
        reason = (e as Error)?.message ?? String(e);
        pr = null;
        if (!(e instanceof GithubError && (e.status === 422 || e.status === 404))) break;
      }
    }
    if (!pr?.number) {
      await writeLog(sb, ctx, caller, "create_pull", 0, "error", `${name} → ${old.base} / #${old.number} の作り直し / ${reason}`);
      warnings.push(`まだマージしていないプルリクエスト #${old.number} を、新しい名前で作り直せませんでした${reason ? `（${reason}）` : ""}。GitHub で「${name}」から ${old.base} へのプルリクエストを作り直してください。`);
      continue;
    }
    const to = Number(pr.number);
    const url = String(pr.html_url ?? `https://github.com/${ctx.repo}/pull/${to}`);
    if (to !== old.number) await writeLog(sb, ctx, caller, "create_pull", to, "ok", `${name} → ${old.base} / #${old.number} の作り直し / ${old.title}`);
    out.push({ from: old.number, to, url });
    if (to === old.number) continue;
    // マージの記録（source_branch は rename_flow_branch が新しい名前にしている）
    const { error: mErr } = await sb.from("github_flow_merges")
      .update({ pr_number: to, head_branch: name, head_sha: pr.head?.sha ?? null, updated_at: new Date().toISOString() })
      .eq("project_id", ctx.id).eq("repo", ctx.repo).eq("pr_number", old.number).in("state", ["open", "conflict"]);
    // チケットとプルリクエストのつながり
    let q = sb.from("ticket_github_links").update({ number: to, title: String(pr.title ?? old.title), state: "open", url })
      .eq("project_id", ctx.id).eq("kind", "pull").eq("number", old.number);
    if (hasRepo) q = q.eq("repo", ctx.repo);
    const { error: lErr } = await q;
    const bad = [mErr?.message, lErr?.message].filter(Boolean).join(" / ");
    if (bad) {
      console.error("[flow-rename] relink", bad);
      warnings.push(`プルリクエスト #${old.number} を #${to} に作り直しましたが、Dev Ticket の記録（マージの記録・チケットの紐づけ）を付け替えられませんでした（${bad}）。チケットのプルリクエストの欄で #${to} を紐づけ直してください。`);
    }
  }
  return out;
}

/** 新しい名前の誤り。無ければ null（ブランチを新しく作るときと同じ判定に、名前を変えるときだけの判定を足す） */
async function renameNameError(sb: SupabaseClient, ctx: ProjectCtx, f: FlowGh, topo: FlowTopo, kind: "dev" | "bundle" | "env", from: string, name: string): Promise<string | null> {
  const bad = branchNameError(name);
  if (bad) return bad;
  if (name === from) return "今と同じ名前です。別の名前を入れてください。";
  if (FIX_BRANCH_RE.test(name)) return `「${name}」は、コンフリクトを直すための一時的なブランチの名前なので使えません。`;
  if (name.startsWith("hotfix/")) return "hotfix/ で始まる名前は、一時的なブランチの名前なので使えません。";
  if (isParentName(topo, name)) return `「${name}」は、親のブランチ（環境・main・production）の名前なので使えません。`;
  if (await readHead(f, name)) return `ブランチ「${name}」は既にあります。別の名前にしてください。`;
  if (await findFlowBranch(sb, ctx.id, ctx.repo, name)) return `「${name}」は前に使った名前なので使えません。別の名前にしてください。`;
  // 前に同じ名前の環境があったときの設定が残っていると、書き換えがぶつかる
  const left = await Promise.all([
    sb.from("vercel_env_dbs").select("branch").eq("organization_id", ctx.organizationId ?? "").eq("repo", ctx.repo).eq("branch", name).limit(1),
    sb.from("db_sql_envs").select("branch").eq("organization_id", ctx.organizationId ?? "").eq("repo", ctx.repo).eq("branch", name).limit(1),
    sb.from("server_targets").select("branch").eq("project_id", ctx.id).eq("repo", ctx.repo).eq("branch", name).limit(1),
  ]);
  if (left.some(r => (r.data ?? []).length > 0)) return `「${name}」は、前に同じ名前の環境があったときの設定（つなぐ DB・サーバーへの反映など）が残っているので使えません。別の名前にしてください。`;
  // main・production（環境の設定に無い親）は、環境の一覧の判定をしない
  if (kind === "env" && topo.envs.includes(from)) {
    const renamed = topo.settings.map(e => ({ name: e.name === from ? name : e.name, next: e.next === from ? name : e.next }));
    return envListError(renamed, topo.base);
  }
  return null;
}

/**
 * POST /api/github/flow-rename { projectId, repo?, branch, name?, check? }
 *
 * GitHub のブランチの名前を変え、Dev Ticket の記録に残っている古い名前を新しい名前に書き換える（KAIZEN202612-112）。
 *   check: true … 変えられるかだけを確かめる。{ ok: true, recreate } か { blocked }（ボタンを押したときに、ダイアログを開く前に呼ぶ）。
 *                  recreate … まだマージしていない PR。名前を変えると閉じるので、新しい名前で作り直す（KAIZEN202612-116）
 * 書き換えは DB の関数 rename_flow_branch（supabase/add_rename_flow_branch_KAIZEN202612-112.sql）で1回にまとめて行う。
 * GitHub で名前を変えたあとに記録を書き換えられなかったときは、GitHub の名前を元に戻す。
 * 名前を変えたあと、まだマージしていない PR を作り直し、記録を付け替える（recreated。作り直せなければ warnings）
 */
async function handleFlowRename(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "view");
  const from = String(body.branch ?? "").trim().replace(/^refs\/heads\//, "");
  const [topo, rows] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadFlowRows(sb, ctx.id, ctx.repo)]);
  const { block, kind, pulls } = await renameBlockOf(sb, caller, ctx, f, topo, rows, defaultBranch, from);
  if (body.check === true) {
    return res.status(200).json(block ? { ok: false, blocked: block }
      : { ok: true, kind, recreate: pulls.map(p => ({ number: p.number, url: p.url, title: p.title })) });
  }
  if (block) throw new HttpError(block.kind === "permission" ? 403 : 409, block.message, { blocked: block });

  const name = String(body.name ?? "").trim().replace(/^refs\/heads\//, "");
  const bad = await renameNameError(sb, ctx, f, topo, kind, from, name);
  if (bad) throw new HttpError(400, bad, { field: "name" });

  // 同じプロジェクトのほかのリポジトリに同じ名前の環境があるときは、リポジトリを持たないチケットの表示（実装完了 (dev) など）を変えない
  const others = ctx.repos.map(r => r.repo).filter(r => r !== ctx.repo);
  let sharedEnv = false;
  if (kind === "env" && others.length) {
    const { data } = await sb.from("github_flow_repos").select("repo, envs").eq("project_id", ctx.id).in("repo", others);
    const saved = new Map(((data ?? []) as any[]).map(r => [String(r.repo), r.envs]));
    sharedEnv = others.some(r => {
      const envs = saved.get(r);
      return Array.isArray(envs) ? envs.some((e: any) => e?.name === from) : ["dev", "stg"].includes(from);
    });
  }
  const args = { p_project_id: ctx.id, p_org_id: ctx.organizationId ?? "", p_repo: ctx.repo, p_old: from, p_new: name, p_tickets: !sharedEnv };
  // 関数が無い（SQL を当てる前）なら、GitHub の名前を変える前に止める
  const dry = await sb.rpc("rename_flow_branch", { ...args, p_dry: true });
  if (dry.error) {
    console.error("[flow-rename] dry", dry.error.message);
    throw new HttpError(409, "ブランチの名前を変える準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  }

  await assertPermitted(ctx.installationId, "create-branch");
  const renamePath = (b: string) => `/repos/${ctx.repo}/branches/${b.split("/").map(encodeURIComponent).join("/")}/rename`;
  try {
    await gh(token, renamePath(from), { method: "POST", body: { new_name: name } });
  } catch (e) {
    await writeLog(sb, ctx, caller, "rename_branch", 0, "error", `${from} → ${name} / ${(e as Error)?.message ?? ""}`);
    const block2 = await explainForbidden(ctx.installationId, "create-branch", e);
    if (block2) throw new HttpError(403, block2.message, { permission: block2 });
    const detail = (e as Error)?.message ? `（GitHub の応答：${(e as Error).message}）` : "";
    if (e instanceof GithubError && e.status === 403) {
      throw new HttpError(403, `GitHub が名前の変更を断りました。${from === defaultBranch ? "既定ブランチの名前を変えられるのは、リポジトリの管理者だけです。" : "リポジトリのルールや権限で止められています。"}名前は変わっていません。${detail}`);
    }
    if (e instanceof GithubError && (e.status === 422 || e.status === 409)) {
      throw new HttpError(409, `GitHub で名前を変えられませんでした。名前が使えないか、リポジトリのルールで止められています。名前は変わっていません。${detail}`);
    }
    throw e;
  }

  const { data: done, error } = await sb.rpc("rename_flow_branch", args);
  if (error) {
    console.error("[flow-rename] rewrite", error.message);
    // 記録が古い名前のままなので、GitHub の名前を元に戻す
    const back = await gh(token, renamePath(name), { method: "POST", body: { new_name: from } }).then(() => true, () => false);
    await writeLog(sb, ctx, caller, "rename_branch", 0, "error", `${from} → ${name} / 記録を書き換えられませんでした（${error.message}）${back ? " / GitHub は元に戻した" : " / GitHub を元に戻せませんでした"}`);
    throw new HttpError(500, back
      ? "Dev Ticket の記録を新しい名前に書き換えられなかったので、GitHub のブランチの名前を元に戻しました。名前は変わっていません。もう一度お試しください。"
      : `GitHub のブランチの名前は「${name}」に変わりましたが、Dev Ticket の記録は古い名前（${from}）のままです。GitHub のリポジトリの Branches の画面で、名前を「${from}」に戻してください。`);
  }

  const warnings: string[] = [];
  if (sharedEnv) warnings.push(`同じプロジェクトのほかのリポジトリにも「${from}」の環境があるので、チケットの「実装完了 (${from})」「受入待ち(${from})」の表示は変えていません。`);
  // 環境のブランチの「つなぐ DB」は、Vercel の環境変数がブランチ名で結びついているので、新しい名前で設定し直す
  if (kind === "env") {
    const link = await loadLink(sb, ctx.organizationId, ctx.repo).catch(() => null);
    const { data: row } = link
      ? await sb.from("vercel_env_dbs").select("vercel_project_id, target_id, applied").eq("organization_id", link.organizationId).eq("repo", link.repo).eq("branch", name).maybeSingle()
      : { data: null };
    const r = row as any;
    if (link && r && r.vercel_project_id === link.projectId && (r.target_id || (r.applied ?? []).length)) {
      try {
        await releaseEnvDb(sb, link, name);
        if (r.target_id) {
          const db = await applyEnvDb(sb, link, caller.name, { branch: name, targetId: String(r.target_id), confirmProduction: true, overwrite: true });
          if (db?.state === "failed") throw new Error(db.message ?? "");
        }
      } catch (e) {
        warnings.push(`「${name}」のつなぐ DB を、Vercel に新しい名前で設定し直せませんでした（${(e as Error)?.message ?? ""}）。プロジェクトの設定の「インフラ」で、${name} のつなぐ DB を選び直してください。`);
      }
    }
    if (link) warnings.push(`Vercel で「${from}」に割り当てたドメインがあれば、Vercel の画面で「${name}」に割り当て直してください（Dev Ticket からは変えていません）。`);
  }
  await writeLog(sb, ctx, caller, "rename_branch", 0, "ok", `${from} → ${name}`);
  const recreated = await recreateRenamedPulls(sb, ctx, caller, token, name, pulls, warnings);
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ok: true, from, name, kind, done, warnings, recreated });
}

/**
 * POST /api/github/flow-reserve { projectId, repo?, target, mode, name?, wbs: [] }
 *
 * AIで実装の「手順をコピー」で、どのチケットをどのブランチで実装するかを先に記録する（ENHA2-061-3）。
 * ブランチそのものは AI が手元の git で作って push する。ここでは GitHub には何も作らない。
 *   mode=new      … 新しい開発ブランチ（name）。既定ブランチから作る
 *   mode=existing … 既にある開発ブランチ（name）に入れる
 *   mode=hotfix   … main・production に直接入れる一時的なブランチ hotfix/〈番号〉（チケットごとに1本）
 */
async function handleFlowReserve(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "view", { repo: body.repo });
  if (!await flowReady(sb)) return res.status(200).json({ ready: false });

  const mode = String(body.mode ?? "");
  if (!["new", "existing", "hotfix"].includes(mode)) throw new HttpError(400, "ブランチの選び方が不正です。");
  const list = Array.from(new Set((Array.isArray(body.wbs) ? body.wbs : []).map((w: unknown) => String(w ?? "").trim()).filter(Boolean))) as string[];
  if (!list.length || list.length > 100) throw new HttpError(400, "実装するチケットは1〜100件で指定してください。");
  const bad = list.find(w => !API_WBS_RE.test(w));
  if (bad) throw new HttpError(400, `チケット番号の形式が正しくありません: ${bad}`);
  const { data: sprints } = await sb.from("sprints").select("id").eq("project_id", ctx.id);
  const hits = await ticketsByWbs(sb, (sprints ?? []).map(s => (s as any).id), list, "id, wbs");
  const tickets = list.map(w => {
    const hit = hits.find(h => h.wbs === w) ?? hits.find(h => String(h.wbs).toUpperCase() === w.toUpperCase());
    if (!hit) throw new HttpError(404, `チケット「${w}」がこのプロジェクトに見つかりません。`);
    return { id: String(hit.id), wbs: String(hit.wbs) };
  });

  const token = await installationToken(ctx.installationId);
  const f = repoGh(token, ctx.repo);
  const defaultBranch = await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  const topo = await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch);
  const target = String(body.target ?? "").trim();
  if (!topo.parents.includes(target)) throw new HttpError(400, `入れ先のブランチ「${target}」がリポジトリにありません。画面を開き直してください。`);
  // main・production には開発ブランチを作らない。環境（dev・stg など）には hotfix を使わない
  if ((mode === "hotfix") === topo.envs.includes(target)) throw new HttpError(400, `「${target}」には、この入れ方はできません。`);

  const by = { id: caller.id, name: caller.name };
  const rows = await loadFlowRows(sb, ctx.id, ctx.repo);
  const recOf = (name: string) => rows.branches.find(b => b.name === name) ?? null;
  const plan: { name: string; ids: string[] }[] = mode === "hotfix"
    ? tickets.map(t => ({ name: `hotfix/${t.wbs}`, ids: [t.id] }))
    : [{ name: String(body.name ?? "").trim().replace(/^refs\/heads\//, ""), ids: tickets.map(t => t.id) }];

  for (const { name } of plan) {
    const err = branchNameError(name);
    if (err) throw new HttpError(400, err);
    const rec = recOf(name);
    const live = await readHead(f, name);
    if (mode === "existing") {
      if (!rec || rec.kind !== "dev" || !live) throw new HttpError(409, `開発ブランチ「${name}」が見つかりません。画面を開き直して選び直してください。`);
      // KAIZEN202612-074 画面を開いたあとに main にマージされた（マージ中になった）ブランチには積ませない
      const m = await liveBaseMerge(ctx, f, rows, topo.base, name);
      if (m) throw new HttpError(409, baseMergeMessage(name, topo.base, m));
    } else if (mode === "new") {
      if (live || isParentName(topo, name) || rec?.kind === "bundle" || rec?.deleted_at) {
        throw new HttpError(409, `ブランチ「${name}」は既にあります（前に使った名前も使えません）。別の名前にするか、既にある開発ブランチから選んでください。`);
      }
    } else if (live) {
      throw new HttpError(409, `一時的なブランチ「${name}」が GitHub に残っています。作業中でなければ、GitHub でそのブランチを消してからもう一度お試しください。`);
    }
  }

  const baseName = mode === "hotfix" ? target : defaultBranch;
  const baseSha = mode === "existing" ? null : (topo.heads.get(baseName) ?? await readHead(f, baseName));
  for (const { name, ids } of plan) {
    const id = await saveFlowBranch(sb, ctx.id, ctx.repo, mode === "existing"
      ? { name, kind: "dev" }
      : { name, kind: mode === "hotfix" ? "hotfix" : "dev", parent: target, baseSha, by });
    await addFlowTickets(sb, ctx.id, id, ids);
    // 前に別のブランチを選んでいたチケットは、まだ実装していなければそちらから外す
    await releaseFlowTickets(sb, rows, id, ids);
  }
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ready: true, target, branches: plan.map(p => p.name) });
}

// ── main にマージ済み・マージ中のブランチと、AIで実装中のチケット（KAIZEN202612-074） ──

/**
 * 開発ブランチ name の、main（環境の先の親 base）へのマージの状態。
 * PR の記録に加えて GitHub の PR も読む（画面を開いたあとにマージされたもの・GitHub の画面でマージされたものも拾うため）。
 * まとめのブランチ経由で main に入ったもの・入ろうとしているものも含む。チケットの記録の有無には頼らない
 */
async function liveBaseMerge(ctx: ProjectCtx, f: FlowGh, rows: FlowRows, base: string, name: string): Promise<BaseMerge | null> {
  if (!base) return null;
  const rec = baseMergeOf(rows, base, name);
  if (rec?.state === "merged") return rec;
  const owner = ctx.repo.split("/")[0];
  let open: BaseMerge | null = rec;
  for (const n of [name, ...bundlesOf(rows, name)]) {
    const list = await f(`/pulls?state=all&head=${encodeURIComponent(`${owner}:${n}`)}&base=${encodeURIComponent(base)}&per_page=30`);
    for (const p of Array.isArray(list) ? list : []) {
      // fork からの PR は、同じ名前でも別のブランチなので混ぜない
      if (p?.head?.ref !== n || p?.base?.ref !== base || String(p.head?.repo?.full_name ?? ctx.repo).toLowerCase() !== ctx.repo.toLowerCase()) continue;
      if (p.merged_at) return { state: "merged", number: Number(p.number), via: n };
      if (p.state === "open") open ??= { state: "merging", number: Number(p.number), via: n };
    }
  }
  return open;
}

/** マージ済み・マージ中のブランチに積ませないときの文。次にすることが分かるように書く */
function baseMergeMessage(name: string, base: string, m: BaseMerge): string {
  return `開発ブランチ「${name}」は ${base} にマージ${m.state === "merged" ? "済み" : "中"}です（PR #${m.number}${m.via !== name ? `・まとめのブランチ「${m.via}」経由` : ""}）。新しい開発ブランチを作ってください。`;
}

/** AIで実装中のチケット（画面に並べる形）。reserved … 手順をコピーしただけで PR が無い（「予定を外す」で外せる） */
interface AiBusyTicket { id: string; wbs: string; title: string; branch: string; reserved: boolean }

/** source（まとめのブランチなら中の開発ブランチも）の、AIで実装中のチケット。クローズ・取下のチケットは数えない */
async function aiBusyTickets(sb: SupabaseClient, rows: FlowRows, topo: FlowTopo, source: string): Promise<AiBusyTicket[]> {
  const busy = aiBusyOf(rows, topo, source);
  if (!busy.length) return [];
  const { data, error } = await sb.from("sprint_tickets").select("id, wbs, title, status")
    .in("id", busy.map(b => b.ticketId)).order("wbs", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  const byId = new Map(((data ?? []) as any[]).map(t => [String(t.id), t]));
  return busy.flatMap(b => {
    const t = byId.get(b.ticketId);
    if (!t || t.status === "closed" || t.status === "withdrawn") return [];
    return [{ id: b.ticketId, wbs: String(t.wbs ?? ""), title: String(t.title ?? ""), branch: b.branch, reserved: b.reserved }];
  }).sort((a, b) => a.wbs.localeCompare(b.wbs));
}

const aiBusyError = (base: string, busy: AiBusyTicket[]) => new HttpError(409,
  `AIで実装中のチケットがあるため、${base} にマージしていません（${busy.map(b => b.wbs).join("・")}）。実装が終わってからマージしてください。`,
  { aiBusy: busy });

/**
 * POST /api/github/flow-unreserve { projectId, repo?, items: [{ branch, ticketId }] }（KAIZEN202612-074）
 * 「AIで実装」で手順をコピーしただけの予定（PR がまだ無い記録）を外す。PR を作ったもの（implemented_at があるもの）は消さない。
 * 外したチケットは、次に「AIで実装」するときに別のブランチを選び直す
 */
async function handleFlowUnreserve(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx } = await flowContext(sb, caller, req, "create-pull");
  const items = (Array.isArray(body.items) ? body.items : [])
    .map((x: any) => ({ branch: String(x?.branch ?? "").trim(), ticketId: String(x?.ticketId ?? "").trim() }))
    .filter((x: { branch: string; ticketId: string }) => x.branch && x.ticketId) as { branch: string; ticketId: string }[];
  if (!items.length || items.length > 100) throw new HttpError(400, "外す予定は1〜100件で指定してください。");
  const rows = await loadFlowRows(sb, ctx.id, ctx.repo);
  let removed = 0;
  for (const branch of new Set(items.map(x => x.branch))) {
    const b = rows.branches.find(x => x.name === branch);
    if (!b) continue;
    const { data, error } = await sb.from("github_flow_branch_tickets").delete()
      .eq("project_id", ctx.id).eq("branch_id", b.id).in("ticket_id", items.filter(x => x.branch === branch).map(x => x.ticketId))
      .is("implemented_at", null).select("ticket_id");
    if (error) throw new Error(error.message);
    removed += (data ?? []).length;
  }
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ok: true, removed });
}

/**
 * POST /api/github/ticket-branch-state { wbs, branch, repo? }（KAIZEN202612-074）
 *
 * 「AIで実装」で既にある開発ブランチに入れるとき、手順書が作業の前と push の前に呼ぶ。
 * state … merged（main にマージ済み）／merging（main への PR が開いている）／ok（積める）
 * exists … GitHub にそのブランチがあるか
 */
async function handleTicketBranchState(
  sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string }, body: Record<string, any>, res: any,
) {
  const branch = String(body.branch ?? "").trim().replace(/^refs\/heads\//, "");
  if (!branch) throw new HttpError(400, "branch（開発ブランチの名前）は必須です。");
  const ctx = await projectContext(sb, caller, key.project_id, "view", { repo: body.repo });
  if (!await flowReady(sb)) throw new HttpError(409, "ブランチ管理の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  const token = await installationToken(ctx.installationId);
  const f = repoGh(token, ctx.repo);
  const defaultBranch = await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  const [topo, rows, head] = await Promise.all([
    readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadFlowRows(sb, ctx.id, ctx.repo), readHead(f, branch),
  ]);
  const m = await liveBaseMerge(ctx, f, rows, topo.base, branch);
  return res.status(200).json({
    ok: true, wbs: ticket.wbs, branch, base: topo.base || null, exists: !!head, state: m ? m.state : "ok",
    ...(m ? { number: m.number, url: `https://github.com/${ctx.repo}/pull/${m.number}`, message: baseMergeMessage(branch, topo.base, m) } : {}),
  });
}

// ── ブランチどうしのマージ（ENHA2-061-5） ─────────────────────

const MERGE_COMMIT_REFUSED_RE = /merge commits? (is|are) not allowed/i;

/** マージコミットが許可されていないリポジトリで止めるときの文 */
function mergeCommitRefused(repo: string): string {
  return `リポジトリ ${repo} は、GitHub の設定でマージコミットが許可されていないため、マージしていません。`
    + "環境（dev・stg など）のあるリポジトリのブランチどうしは、どのブランチが入ったかを履歴に残すためにマージコミットで入れます。"
    + "GitHub のリポジトリの Settings → General → Pull Requests で「Allow merge commits」にチェックを入れてから、もう一度お試しください。";
}

interface FlowMethods {
  /** 選ばれた方式にかかわらず、ふつうのマージ（マージコミット）で入れるか */
  forced: (head: string, base: string) => boolean;
  /** リポジトリでマージコミットが許可されているか */
  allowed: boolean;
}

/** ブランチの流れから決まるマージの方式。SQL を当てる前・親が main だけのリポジトリでは、今までどおり選ばれた方式 */
async function flowMethods(sb: SupabaseClient, token: string, projectId: string, repo: string): Promise<FlowMethods> {
  if (!await flowReady(sb)) return { forced: () => false, allowed: true };
  const info = await gh(token, `/repos/${repo}`);
  const [topo, { data: bundles }] = await Promise.all([
    readTopo(sb, repoGh(token, repo), projectId, repo, String(info?.default_branch || "main")),
    sb.from("github_flow_branches").select("name").eq("project_id", projectId).eq("repo", repo).eq("kind", "bundle"),
  ]);
  const inFlow = new Set([...topo.parents, ...((bundles ?? []) as any[]).map(b => String(b.name))]);
  return {
    forced: (head, base) => inFlow.has(base) && flowMergeMethod(topo, head) === "merge",
    allowed: info?.allow_merge_commit !== false,
  };
}

/** コンフリクトで止まったPRを覚えておく（ブランチ管理の画面に「AI で直す」を出すため） */
async function recordConflict(sb: SupabaseClient, projectId: string, repo: string, pr: any, message: string) {
  try {
    if (!await flowReady(sb)) return;
    const rec = await findFlowMerge(sb, projectId, repo, Number(pr.number));
    if (!rec || rec.state === "merged") return;
    await saveFlowMerge(sb, projectId, repo, Number(pr.number), {
      source_branch: rec.source_branch, target_branch: rec.target_branch, head_branch: rec.head_branch,
      state: "conflict", head_sha: pr.head?.sha ?? null, message,
    });
    await touchFlow(sb, projectId, repo);
  } catch (e) {
    console.error("[github flow] conflict", (e as Error)?.message);
  }
}

const delBranch = (token: string, repo: string, name: string) =>
  gh(token, `/repos/${repo}/git/refs/heads/${name.split("/").map(encodeURIComponent).join("/")}`, { method: "DELETE" });

/** ブランチの流れでチケットを進めた結果 */
interface FlowAdvanced { id: string; wbs: string; title: string; status: "released" | "waiting-release" | "closed" | "implemented" }

/**
 * PRがマージされたあとの後始末（ENHA2-061-5）。Dev Ticket からのマージ・Webhook の両方から呼ぶ。
 *   ・一時的なブランチ（hotfix・コンフリクトを直すためのもの）を消す
 *   ・マージの記録を「マージ済み」にし、開いている画面に知らせる
 *   ・このPRではじめて本番のブランチに入ったチケットを、クローズ（層B があればリリース待ち）に進める
 *   ・本番でない親のブランチ（dev・stg、本番が production のときの main）に入ったチケットを「実装完了 (そのブランチ)」にする（KAIZEN202612-091）
 *
 * 親が main だけのリポジトリは今までどおり、AI の手順・人の操作で進める。
 * closeInSimple … ブランチ管理の画面からのマージのときは、そのリポジトリでも進める
 * 失敗してもマージの結果は変えない
 */
async function afterFlowMerges(
  sb: SupabaseClient, token: string,
  project: { id: string; organizationId: string | null; defaultBranch: string },
  repo: string, numbers: number[], opts: { actor: string; closeInSimple?: boolean },
): Promise<FlowAdvanced[]> {
  try {
    if (!numbers.length || !await flowReady(sb)) return [];
    const prs = (await Promise.all(numbers.map(n => gh(token, `/repos/${repo}/pulls/${n}`)))).filter(p => p?.merged_at);
    if (!prs.length) return [];
    const recs = new Map<number, FlowMergeRow | null>();
    for (const pr of prs) {
      const number = Number(pr.number);
      await dropHotfixBranch(sb, token, project.id, repo, pr);
      const rec = await findFlowMerge(sb, project.id, repo, number);
      recs.set(number, rec);
      if (!rec) continue;
      if (rec.state !== "merged") {
        await saveFlowMerge(sb, project.id, repo, number, {
          source_branch: rec.source_branch, target_branch: String(pr.base?.ref ?? rec.target_branch), head_branch: rec.head_branch,
          state: "merged", head_sha: pr.head?.sha ?? rec.head_sha, merge_sha: pr.merge_commit_sha ?? null, merged_at: pr.merged_at, message: null,
        });
      }
      // コンフリクトを直すための一時的なブランチ。もう消えていれば何もしない
      if (rec.head_branch !== rec.source_branch) await delBranch(token, repo, rec.head_branch).catch(() => null);
    }
    await touchFlow(sb, project.id, repo);

    const f = repoGh(token, repo);
    const defaultBranch = await defaultBranchOf(token, repo, project.defaultBranch);
    const topo = await readTopo(sb, f, project.id, repo, defaultBranch);
    const release = (await prodBranchFor(sb, f, project.id, repo, defaultBranch, { strict: true, parents: topo.heads })).branch ?? defaultBranch;
    // KAIZEN202612-095 最後のブランチに入ったチケットは、受入待ちのままでもリリースノートに入れる（リリース日はマージした日）。
    // 親が main だけのリポジトリ（MP Core など）は、ステータスを AI・人が進めるので、ここで日付だけを入れる
    if (topo.parents.length === 1 && !opts.closeInSimple) {
      for (const pr of prs.filter(p => !recs.get(Number(p.number))?.pull_down && String(p.base?.ref ?? "") === release)) {
        await stampLastMerge(sb, project.id, Number(pr.number), release, String(pr.merged_at), await ticketsLinkedTo(sb, project.id, repo, Number(pr.number)), opts.actor);
      }
      return [];
    }
    const landed = prs.filter(p => !recs.get(Number(p.number))?.pull_down && reachesProd(topo, release, String(p.base?.ref ?? "")));
    // KAIZEN202612-091 本番でない親のブランチに入ったPR（本番から下ろしただけのものは除く）
    const staged = prs.filter(p => {
      const base = String(p.base?.ref ?? "");
      return !recs.get(Number(p.number))?.pull_down && topo.parents.includes(base) && !reachesProd(topo, release, base);
    });
    if (!landed.length && !staged.length) return [];

    const flow = await readFlow(sb, f, project.id, repo, defaultBranch, { light: true });
    const edges = edgesOf(flow.rows, repo);
    const out: FlowAdvanced[] = [];
    for (const pr of staged) {
      const number = Number(pr.number);
      const target = String(pr.base.ref);
      const ids = ticketsEnteredBy(flow.rows, flow.view, edges, number, target);
      if (ids.length) out.push(...await markStatusImplemented(sb, number, target, ids, opts.actor));
    }
    for (const pr of landed) {
      const number = Number(pr.number);
      const target = String(pr.base.ref);
      const ids = ticketsEnteredBy(flow.rows, flow.view, edges, number, target);
      if (!ids.length) continue;
      const row = flow.rows.merges.find(m => m.pr_number === number);
      if (row && ids.some(id => !row.ticket_ids?.includes(id))) {
        await saveFlowMerge(sb, project.id, repo, number, {
          source_branch: row.source_branch, target_branch: row.target_branch, head_branch: row.head_branch, ticket_ids: ids,
        });
      }
      // KAIZEN202612-095 最後のブランチに入れたPRなら、先にリリース日をマージした日にする（advanceToRelease は空のときだけ日付を入れる）
      if (target === release) await stampLastMerge(sb, project.id, number, release, String(pr.merged_at), ids, opts.actor);
      // リリース待ち → クローズ（syncProjectReleases）は、本番に入れたPRの紐付けを見て進める
      await linkPairs(sb, project.id, repo, ids.map(ticketId => ({ pull: mapPull(pr), ticketId, reason: `${target} に入れたPR` })));
      out.push(...await advanceToRelease(sb, token, project, repo, number, target, ids, opts.actor));
    }
    return out;
  } catch (e) {
    console.error("[github flow] after merge", repo, (e as Error)?.message);
    return [];
  }
}

/** PRに紐づいたチケット（ticket_github_links）。親が main だけのリポジトリで、最後のブランチに入ったチケットを知るために使う */
async function ticketsLinkedTo(sb: SupabaseClient, projectId: string, repo: string, number: number): Promise<string[]> {
  const hasRepo = await hasLinkRepoColumn(sb);
  let q = sb.from("ticket_github_links").select("ticket_id")
    .eq("project_id", projectId).eq("kind", "pull").eq("number", number);
  if (hasRepo) q = q.or(`repo.eq."${repo}",repo.is.null`);
  const { data, error } = await q.order("ticket_id", { ascending: true });
  if (error) { console.error("[github flow] last merge links", error.message); return []; }
  return Array.from(new Set(((data ?? []) as any[]).map(l => String(l.ticket_id))));
}

/**
 * 最後のブランチ（本番に出るブランチ）に入ったチケットの、リリース日とマージした日時を記録する（KAIZEN202612-095）。
 * ・リリースノートは、受入待ちでも last_merged_at があるチケットを出す。リリース日はマージした日（日本時間）にする
 * ・子チケットのPRなら、その親チケットに記録する。すでに記録がある・クローズ済み・取下のものは変えない（最初にマージした日のまま）
 * ・本番反映の確認が gate のプロジェクトでは記録しない。マージしただけでは本番に届いたか分からないため
 *   （本番に届いたものは、今までどおりリリース待ち → クローズでリリースノートに入る）
 * ・SQL（add_ticket_close_condition_last_branch_KAIZEN202612-095.sql）を当てる前は何もしない。失敗してもマージの結果は変えない
 */
async function stampLastMerge(
  sb: SupabaseClient, projectId: string, number: number, target: string, mergedAt: string, ids: string[], actor: string,
): Promise<void> {
  try {
    if (!ids.length || !mergedAt || Number.isNaN(Date.parse(mergedAt))) return;
    if (await anyDeployGate(sb, projectId)) return;
    const cols = "id, wbs, parent_id, status, release_date, last_merged_at";
    const { data: rows, error } = await sb.from("sprint_tickets").select(cols).in("id", ids)
      .order("created_at", { ascending: true }).order("id", { ascending: true });
    if (error) return; // 列がまだ無い
    const parentIds = Array.from(new Set(((rows ?? []) as any[]).map(r => String(r.parent_id || r.id))));
    if (!parentIds.length) return;
    const { data: parents, error: parentError } = await sb.from("sprint_tickets").select(cols)
      .in("id", parentIds).is("parent_id", null).order("created_at", { ascending: true }).order("id", { ascending: true });
    if (parentError) return;
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date(mergedAt));
    const comments: Record<string, unknown>[] = [];
    for (const p of (parents ?? []) as any[]) {
      if (p.last_merged_at || ["released", "withdrawn"].includes(String(p.status))) continue;
      const { data: updated, error: updateError } = await sb.from("sprint_tickets")
        .update({ last_merged_at: new Date(mergedAt).toISOString(), release_date: day, is_release_date_undecided: false })
        .eq("id", p.id).is("last_merged_at", null).select("id");
      if (updateError) { console.error("[github flow] last merge", p.wbs, updateError.message); continue; }
      if (!updated?.length) continue;
      comments.push({
        id: `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        ticket_id: p.id, user_name: actor,
        content: `<p>PR #${number} で最後のブランチ（${escHtml(target)}）に入ったため、リリースノートに入れました（リリース日 ${p.release_date && p.release_date !== day ? `${String(p.release_date).slice(5).replace("-", "/")} → ` : ""}${day.slice(5).replace("-", "/")}）</p>`,
        ticket_status: p.status, comment_type: "status_change", images: [],
      });
    }
    if (comments.length) {
      const { error: commentError } = await sb.from("ticket_comments").insert(comments);
      if (commentError) console.error("[github flow] last merge history", commentError.message);
    }
  } catch (e) {
    console.error("[github flow] last merge", (e as Error)?.message);
  }
}

/** 本番反映の確認（層B）が gate のリポジトリが、プロジェクトに1つでもあるか（api/v1 の hasDeployGate と同じ） */
async function anyDeployGate(sb: SupabaseClient, projectId: string): Promise<boolean> {
  const { data: p, error } = await sb.from("projects").select("deploy_check_mode").eq("id", projectId).maybeSingle();
  if (error) throw new Error(error.message);
  if ((p as any)?.deploy_check_mode === "gate") return true;
  const { data } = await sb.from("project_github_repos").select("id")
    .eq("project_id", projectId).eq("is_main", false).eq("deploy_check_mode", "gate").limit(1);
  return (data?.length ?? 0) > 0;
}

/**
 * 終わっているチケット・止めてあるチケット。本番に入っても自動では動かさない（実装中断も。KAIZEN202612-091）。
 * 受入待ち（verifying）は、本番に入ったら進める（KAIZEN202612-113。KAIZEN202612-093 の「進めない」を変えた）。
 * リリース待ち（waiting-release）は、本番反映の確認が gate でないプロジェクトの親チケットだけ進める（KAIZEN202612-113。
 * 受入OKを本番の前に押したものを、本番に入ったときにクローズにする）。gate のプロジェクトでは、本番反映の確認がクローズにする
 */
const ADVANCE_SKIP = new Set(["released", "waiting-release", "closed", "done", "withdrawn", "on-hold", "paused"]);

/** 本番でない親に入ったとき、自動で「実装完了」にしてよいステータス（KAIZEN202612-091） */
const IMPLEMENTED_FROM = ["in-progress", "implemented"];

/**
 * 本番でない親のブランチ（dev・stg、本番が production のときの main）に入ったチケットを「実装完了 (target)」にする（KAIZEN202612-091）。
 * ・変えるのは、今のステータスが「進行中」か「実装完了 (前の環境)」の親チケットだけ。レビュー中・実装中断などは変えない。
 *   子チケットのステータスは「未着手・進行中・対応完了」だけなので、子チケットは変えない
 * ・条件に元のステータスを残して更新し、人が同時に変えていたら上書きしない（advanceToRelease と同じ書き方）
 * ・入ったブランチ名は implemented_branch に書く。本番の DB にまだ列が無いときは、ブランチ名を書かずにステータスだけ変える
 * ・変えたときは、チケットのコメントに履歴を1件残す
 */
async function markStatusImplemented(sb: SupabaseClient, number: number, target: string, ids: string[], actor: string): Promise<FlowAdvanced[]> {
  const { data, error } = await sb.from("sprint_tickets").select("*")
    .in("id", ids).is("parent_id", null).in("status", IMPLEMENTED_FROM)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  const out: FlowAdvanced[] = [];
  const comments: Record<string, unknown>[] = [];
  for (const t of (data ?? []) as any[]) {
    const hasColumn = Object.prototype.hasOwnProperty.call(t, "implemented_branch");
    // 同じブランチの「実装完了」のまま（知らせが2回届いたなど）。何もしない
    if (t.status === "implemented" && (!hasColumn || t.implemented_branch === target)) continue;
    const patch: Record<string, unknown> = { status: "implemented", progress: 20, ...(hasColumn ? { implemented_branch: target } : {}) };
    const { data: updated, error: updateError } = await sb.from("sprint_tickets")
      .update(patch).eq("id", t.id).eq("status", t.status).select("id");
    if (updateError) { console.error("[github flow] implemented", t.wbs, updateError.message); continue; }
    if (!updated?.length) continue;
    out.push({ id: t.id, wbs: t.wbs ?? "", title: t.title ?? "", status: "implemented" });
    comments.push({
      id: `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ticket_id: t.id, user_name: actor,
      content: `<p>PR #${number} で ${escHtml(target)} に入ったため、ステータスを「実装完了 (${escHtml(target)})」に変更しました</p>`,
      ticket_status: "implemented", comment_type: "status_change", images: [],
    });
  }
  if (comments.length) {
    const { error: commentError } = await sb.from("ticket_comments").insert(comments);
    if (commentError) console.error("[github flow] implemented history", commentError.message);
  }
  return out;
}

/**
 * 本番のブランチに入ったチケットを、クローズ（層B があればリリース待ち）に進める。
 * 書く内容は、AI がステータスを変えたとき（api/v1 の ticket-status）と同じ。
 * ほかに開いているPRがある・別のリポジトリの分がまだ本番に入っていない・子チケットが終わっていないものは進めない。
 */
async function advanceToRelease(
  sb: SupabaseClient, token: string, project: { id: string; organizationId: string | null }, repo: string,
  number: number, target: string, ids: string[], actor: string,
): Promise<FlowAdvanced[]> {
  const { data, error } = await sb.from("sprint_tickets")
    .select(`id, wbs, title, status, parent_id, release_date, ${WAIVED_MILESTONE_COLUMNS.join(", ")}`)
    .in("id", ids).order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  const all = (data ?? []) as any[];
  if (!all.length) return [];
  const gate = await anyDeployGate(sb, project.id);
  const rows = all.filter(t => !ADVANCE_SKIP.has(String(t.status))
    || (!gate && !t.parent_id && String(t.status) === "waiting-release"));
  if (!rows.length) return [];
  const busy = await unfinishedElsewhere(sb, token, project, repo, number, rows.map(t => String(t.id)));

  const out: FlowAdvanced[] = [];
  const comments: Record<string, unknown>[] = [];
  // 子チケットを先に進める（親は、子が終わっていないと進めないため）
  for (const t of [...rows.filter(x => x.parent_id), ...rows.filter(x => !x.parent_id)]) {
    if (busy.has(String(t.id))) continue;
    const now = new Date().toISOString();
    const status = t.parent_id ? "closed" : gate ? "waiting-release" : "released";
    const patch: Record<string, unknown> = { status, progress: 100 };
    let dated = "";
    if (t.parent_id) {
      patch.released_at = now;
    } else {
      const { data: children, error: childError } = await sb.from("sprint_tickets").select("status").eq("parent_id", t.id);
      if (childError) throw new Error(childError.message);
      if (((children ?? []) as any[]).some(c => !["closed", "done", "released", "waiting-release", "withdrawn"].includes(String(c.status)))) continue;
      for (const c of WAIVED_MILESTONE_COLUMNS) if (!t[c]) patch[c] = now;
      if (!t.release_date) {
        const today = todayJst();
        Object.assign(patch, { release_date: today, is_release_date_undecided: false });
        dated = `、リリース日を ${today.slice(5).replace("-", "/")} にしました`;
      }
    }
    // 条件に元のステータスを残す。人が同時に動かしていたら上書きしない（知らせが2回届いても履歴は1行）
    const { data: updated, error: updateError } = await sb.from("sprint_tickets")
      .update(patch).eq("id", t.id).eq("status", t.status).select("id");
    if (updateError) { console.error("[github flow] advance", t.wbs, updateError.message); continue; }
    if (!updated?.length) continue;
    const label = status === "closed" ? "対応完了" : status === "released" ? "クローズ" : "リリース待ち";
    out.push({ id: t.id, wbs: t.wbs ?? "", title: t.title ?? "", status });
    comments.push({
      id: `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      ticket_id: t.id, user_name: actor,
      content: `<p>PR #${number} で ${target} に入ったため、ステータスを「${label}」に変更しました${dated}</p>`,
      ticket_status: status, comment_type: "status_change", images: [],
    });
  }
  if (comments.length) {
    const { error: commentError } = await sb.from("ticket_comments").insert(comments);
    if (commentError) console.error("[github flow] advance history", commentError.message);
  }
  return out;
}

/** ほかに開いているPRがあるか、別のリポジトリの分がまだ本番に入っていないチケット */
async function unfinishedElsewhere(
  sb: SupabaseClient, token: string, project: { id: string; organizationId: string | null }, repo: string, number: number, ids: string[],
): Promise<Set<string>> {
  const busy = new Set<string>();
  const hasRepo = await hasLinkRepoColumn(sb);
  const { data: links, error } = await sb.from("ticket_github_links")
    .select(hasRepo ? "ticket_id, number, repo" : "ticket_id, number")
    .eq("project_id", project.id).eq("kind", "pull").eq("state", "open").in("ticket_id", ids)
    .order("number", { ascending: true }).order("id", { ascending: true });
  if (error) throw new Error(error.message);
  const tokens = new Map<string, Promise<string>>([[repo, Promise.resolve(token)]]);
  for (const l of (links ?? []) as any[]) {
    const r = String(l.repo || repo);
    if (r === repo && Number(l.number) === number) continue;
    // 紐付けの控えが古いことがあるので、いまも開いているかを GitHub で確かめる
    if (!tokens.has(r)) tokens.set(r, getInstallationId(sb, project.organizationId, r).then(installationToken));
    try {
      const pr = await gh(await tokens.get(r)!, `/repos/${r}/pulls/${l.number}`);
      if (pr?.state === "open") busy.add(String(l.ticket_id));
    } catch (e) {
      if (!(e instanceof GithubError && e.status === 404)) busy.add(String(l.ticket_id));
    }
  }

  // 別のリポジトリのブランチにも入っているチケット。記録だけで判定する
  const { data: spots } = await sb.from("github_flow_branch_tickets").select("ticket_id, branch_id")
    .eq("project_id", project.id).in("ticket_id", ids).order("branch_id", { ascending: true }).order("ticket_id", { ascending: true });
  const branchIds = Array.from(new Set(((spots ?? []) as any[]).map(s => Number(s.branch_id))));
  if (!branchIds.length) return busy;
  const { data: branches } = await sb.from("github_flow_branches").select("id, repo").in("id", branchIds).neq("repo", repo);
  const { data: row } = await sb.from("projects").select(DEPLOY_PROJECT_COLUMNS).eq("id", project.id).maybeSingle();
  const entries = row ? await loadProjectRepos(sb, row) : [];
  for (const other of new Set(((branches ?? []) as any[]).map(b => String(b.repo)))) {
    const entry = entries.find(e => e.repo === other);
    if (!entry) continue;
    const rows = await loadFlowRows(sb, project.id, other);
    const { data: saved } = await sb.from("github_flow_repos").select("prod_branch")
      .eq("project_id", project.id).eq("repo", other).maybeSingle();
    const set = await vercelProdOf(sb, project.id, other, { strict: true });
    const last = await lastBranchOf(sb, project.id, other);
    const release = String(last || set?.branch || (saved as any)?.prod_branch || entry.defaultBranch || "main");
    // 変えたばかりでまだ公開されていないときは、今公開しているブランチにも入っているかを見る
    const needs = prodPending(set) ? [release, set!.live!] : [release];
    const edges = edgesOf(rows, other);
    for (const id of ids) {
      const mine = rows.tickets.filter(t => t.ticket_id === id);
      const done = mine.some(t => {
        const b = rows.branches.find(x => x.id === t.branch_id);
        if (!b || !t.implemented_at) return false;
        const walked = walkEntries(b.name, t.implemented_at, edges);
        const { head, merged } = commitsOf(rows, b, t.implemented_sha, walked);
        return needs.every(p => walked.has(p) || knownInside(b, [...(head ? [head] : []), ...merged], p));
      });
      if (mine.length && !done) busy.add(id);
    }
  }
  return busy;
}

/** ブランチ管理の操作で共通の準備。SQL を当てる前は null */
async function flowContext(sb: SupabaseClient, caller: Caller, req: any, need: GithubNeed) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), need, { repo: body.repo });
  if (!await flowReady(sb)) {
    throw new HttpError(409, "ブランチ管理の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
  }
  const token = await installationToken(ctx.installationId);
  const f = repoGh(token, ctx.repo);
  const defaultBranch = await defaultBranchOf(token, ctx.repo, ctx.defaultBranch);
  return { body, ctx, token, f, defaultBranch };
}

/**
 * POST /api/github/flow-bundle { projectId, repo?, name, target? }
 * まとめのブランチ（いくつかの開発ブランチを1本にまとめ、target へ入れるもの）を、既定ブランチから作る。
 */
async function handleFlowBundle(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "branch");
  const name = String(body.name ?? "").trim().replace(/^refs\/heads\//, "");
  const bad = branchNameError(name);
  if (bad) throw new HttpError(400, bad);
  const [rec, topo] = await Promise.all([findFlowBranch(sb, ctx.id, ctx.repo, name), readTopo(sb, f, ctx.id, ctx.repo, defaultBranch)]);
  if (rec || isParentName(topo, name) || FIX_BRANCH_RE.test(name) || await readHead(f, name)) {
    throw new HttpError(409, `ブランチ「${name}」は既にあります（前に使った名前も使えません）。別の名前にしてください。`);
  }
  await assertPermitted(ctx.installationId, "create-branch");
  const baseSha = await readHead(f, defaultBranch);
  if (!baseSha) throw new HttpError(409, `既定ブランチ「${defaultBranch}」が見つかりません。`);
  try {
    await gh(token, `/repos/${ctx.repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${name}`, sha: baseSha } });
  } catch (e) {
    await writeLog(sb, ctx, caller, "create_branch", 0, "error", `${name} / ${(e as Error)?.message ?? ""}`);
    throw e;
  }
  await writeLog(sb, ctx, caller, "create_branch", 0, "ok", `${defaultBranch} → ${name}（まとめのブランチ）`);
  await saveFlowBranch(sb, ctx.id, ctx.repo, {
    name, kind: "bundle", parent: String(body.target ?? ""), baseSha, headSha: baseSha, by: { id: caller.id, name: caller.name },
  });
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ok: true, name });
}

/**
 * POST /api/github/flow-pull { projectId, repo?, source, target, pullDown?, finish? }
 *
 * source を target へ入れるPRを1つ用意する（bot の名義）。開いたままのPRがあればそれを使い、
 * 入れるものが無ければ { none: true } を返す。マージは flow-merge で行う。
 * 入れられるのは、開発ブランチ・まとめのブランチ → 親（環境の「次に進む先」の順。enterError）、開発ブランチ → まとめのブランチ、
 * main → production（丸ごと）、 * 直接入れた直しの取り込み（pullDown。production → main など）。
 * finish … まだPRの無いチケットも、実装し終えたものとして一緒に進める
 */
async function handleFlowPull(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "create-pull");
  const source = String(body.source ?? "").trim();
  const target = String(body.target ?? "").trim();
  const pullDown = body.pullDown === true;
  const [topo, rows] = await Promise.all([readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), loadFlowRows(sb, ctx.id, ctx.repo)]);
  const { parents } = topo;
  const src = rows.branches.find(b => b.name === source) ?? null;
  const tgt = rows.branches.find(b => b.name === target) ?? null;
  const allowed = pullDown ? parents.includes(source) && lowerParents(topo, source).includes(target)
    : parents.includes(source) ? source === topo.base && topo.next[source] === target
      : !!src && src.kind !== "hotfix" && (parents.includes(target) || (tgt?.kind === "bundle" && src.kind === "dev"));
  if (!allowed) throw new HttpError(400, `「${source}」から「${target}」へは入れられません。`);
  const early = !pullDown && src && parents.includes(target) ? await enterError(f, rows, ctx.repo, topo, src, target) : null;
  if (early) throw new HttpError(400, early);
  // KAIZEN202612-074 AIで実装中のチケットがあるブランチ（まとめのブランチなら中の開発ブランチ）は、main へ入れない。
  // main へ入れるためのまとめのブランチに入れるときも、最初の段で止める（まとめたあとで止まらないように）
  if (!pullDown && src && topo.base && (target === topo.base || (tgt?.kind === "bundle" && tgt.parent_branch === topo.base))) {
    const busy = await aiBusyTickets(sb, rows, topo, source);
    if (busy.length) throw aiBusyError(topo.base, busy);
  }

  const sourceSha = await readHead(f, source);
  if (!sourceSha || !await readHead(f, target)) {
    throw new HttpError(409, `ブランチ「${sourceSha ? target : source}」が GitHub にありません。画面を読み直してください。`);
  }

  // 前に止まったPR・人が開いたPRがあれば、それを使う（同じ組のPRを2つ作らない）
  let pr: any = null;
  for (const m of rows.merges.filter(x => (x.state === "open" || x.state === "conflict") && x.source_branch === source && x.target_branch === target).reverse()) {
    const p = await gh(token, `/repos/${ctx.repo}/pulls/${m.pr_number}`).catch(() => null);
    if (p?.state === "open") { pr = p; break; }
  }
  pr ??= await openPullOf(ctx, source, target);
  const reused = !!pr;

  if (!pr) {
    if (await isInside(f, target, source)) return res.status(200).json({ ok: true, none: true });
    const what = pullDown ? `${source} に直接入れた直しを ${target} に取り込む` : `${source} を ${target} に入れる`;
    const r = await createPull(sb, ctx, caller, { head: source, base: target, title: what, body: "Dev Ticket のブランチ管理から作成しました。" });
    if (r.status !== 200 || !r.pr?.number) return res.status(r.status).json(r.body);
    pr = r.pr;
  } else if (String(pr.head?.ref) !== source) {
    // コンフリクトを直すためのブランチで開いているPR。そのあと source に積まれた変更も入れる
    try {
      await gh(token, `/repos/${ctx.repo}/merges`, { method: "POST", body: { base: pr.head.ref, head: source, commit_message: `${source} の新しい変更を取り込む` } });
      pr = await gh(token, `/repos/${ctx.repo}/pulls/${pr.number}`);
    } catch (e) {
      if (!(e instanceof GithubError && e.status === 409)) throw e;
      const message = `${source} に新しく入った変更と、直している途中の変更がコンフリクトしています。`;
      await recordConflict(sb, ctx.id, ctx.repo, pr, message);
      return res.status(200).json({ ok: true, number: Number(pr.number), url: pr.html_url ?? "", conflict: true, message });
    }
  }

  const number = Number(pr.number);
  if (src?.kind === "dev") {
    const inside = rows.tickets.filter(t => t.branch_id === src.id);
    const rest = inside.filter(t => !t.implemented_at).map(t => t.ticket_id);
    if (rest.length && (body.finish === true || rest.length === inside.length)) {
      const at = String((reused ? pr.updated_at : pr.created_at) ?? new Date().toISOString());
      await markImplemented(sb, src.id, rest, at, sourceSha);
      // 下の控えのチケット（ticketIdsOf）は印のあるものだけを数えるので、読んだ記録にも印を付ける（KAIZEN202612-072）
      for (const t of inside) if (rest.includes(t.ticket_id)) Object.assign(t, { implemented_at: at, implemented_sha: sourceSha });
    }
  }
  const prev = rows.merges.find(m => m.pr_number === number);
  await saveFlowMerge(sb, ctx.id, ctx.repo, number, {
    source_branch: source, target_branch: target, head_branch: String(pr.head?.ref ?? source), head_sha: pr.head?.sha ?? null,
    state: "open", direct: false, pull_down: pullDown, message: null,
    ticket_ids: pullDown ? [] : ticketIdsOf(rows, source),
    ...(prev ? {} : { created_at: pr.created_at, actor_name: caller.name }),
  });
  if (!pullDown) await linkByFlow(sb, ctx.id, ctx.repo, [mapPull(pr)]);
  await touchFlow(sb, ctx.id, ctx.repo);
  return res.status(200).json({ ok: true, number, url: pr.html_url ?? "", reused });
}

/**
 * POST /api/github/flow-merge { projectId, repo?, number, reason? }
 *
 * flow-pull で用意したPR・前に止まったPRをマージする。確認（権限・CI・層A）は、ほかのマージと同じ mergePull を通す。
 * コンフリクトで止まったら { ok: false, conflict: true } を返し、直すためのPRを記録する。
 * 直したあとは、その番号をもう一度渡す。
 */
async function handleFlowMerge(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "merge");
  const number = Number(body.number ?? 0);
  const rec = Number.isInteger(number) && number > 0 ? await findFlowMerge(sb, ctx.id, ctx.repo, number) : null;
  if (!rec) throw new HttpError(404, "マージするプルリクエストの記録が見つかりません。画面を読み直してください。");
  const before = await gh(token, `/repos/${ctx.repo}/pulls/${number}`);
  if (before?.merged_at) {
    // 人が GitHub で先にマージしていた
    const tickets = await afterFlowMerges(sb, token, ctx, ctx.repo, [number], { actor: caller.name, closeInSimple: true });
    return res.status(200).json({ ok: true, number, already: true, tickets });
  }
  if (before?.state !== "open") {
    throw new HttpError(409, `PR #${number} は GitHub で閉じられています。画面を読み直して、もう一度入れ直してください。`);
  }
  // KAIZEN202612-074 PR を用意したあとに「AIで実装」の予定が入ったときも、main へはマージしない
  if (!rec.pull_down) {
    const topo = await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch);
    if (topo.base && rec.target_branch === topo.base) {
      const busy = await aiBusyTickets(sb, await loadFlowRows(sb, ctx.id, ctx.repo), topo, rec.source_branch);
      if (busy.length) throw aiBusyError(topo.base, busy);
    }
  }
  try {
    const r = await mergePull(sb, ctx, caller, number, "squash", overrideReason(body), { closeInSimple: true, heads: body.heads, checkOnly: body.checkOnly === true });
    return res.status(r.status).json({ ...r.body, number });
  } catch (e) {
    if (!(e instanceof HttpError) || !Number((e.payload as any)?.precheck?.conflicts)) throw e;
    const fix = await prepareFix(sb, ctx, caller, token, await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), rec, before);
    return res.status(200).json({ ok: false, conflict: true, ...fix });
  }
}

/**
 * POST /api/github/flow-fix { projectId, repo?, number }
 * 止まっているPRを「AI で直す」ための準備。直すブランチとマージ先を返す。もう直っていれば { conflict: false }
 */
async function handleFlowFix(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  const { body, ctx, token, f, defaultBranch } = await flowContext(sb, caller, req, "create-pull");
  const number = Number(body.number ?? 0);
  const rec = Number.isInteger(number) && number > 0 ? await findFlowMerge(sb, ctx.id, ctx.repo, number) : null;
  if (!rec) throw new HttpError(404, "プルリクエストの記録が見つかりません。画面を読み直してください。");
  const pr = await fetchPullForMerge(token, ctx.repo, number);
  if (pr?.state !== "open") throw new HttpError(409, `PR #${number} はもう開いていません。画面を読み直してください。`);
  const behind = rec.head_branch !== rec.source_branch && !await isInside(f, rec.head_branch, rec.source_branch);
  if (!behind && !mergeBlockReasonOf(pr)?.conflict) return res.status(200).json({ ok: true, conflict: false, number });
  const fix = await prepareFix(sb, ctx, caller, token, await readTopo(sb, f, ctx.id, ctx.repo, defaultBranch), rec, pr);
  return res.status(200).json({ ok: true, conflict: true, ...fix });
}

/**
 * コンフリクトを直せる形にする。
 * 開発ブランチに環境（dev・stg など）を取り込むと、ほかの作りかけまで一緒に次の親へ進んでしまうため、
 * そのときは source の先頭から一時的なブランチを作り、PRをそちらに作り直す（元のPRは閉じる）。
 * 以後は、このPRを直して、同じ番号をもう一度マージする。
 */
async function prepareFix(
  sb: SupabaseClient, ctx: ProjectCtx, caller: Caller, token: string, topo: FlowTopo, rec: FlowMergeRow, pr: any,
): Promise<{ number: number; url: string; head: string; source: string; target: string; message: string }> {
  const { source_branch: source, target_branch: target } = rec;
  const message = `${source} と ${target} の変更がコンフリクトしています。`;
  const done = (p: any, head: string) => ({ number: Number(p.number), url: p.html_url ?? "", head, source, target, message });
  if (rec.head_branch !== source || !needsFixBranch(topo, source, target)) {
    await recordConflict(sb, ctx.id, ctx.repo, pr, message);
    return done(pr, rec.head_branch);
  }

  const f = repoGh(token, ctx.repo);
  const sha = await readHead(f, source);
  if (!sha) throw new HttpError(409, `ブランチ「${source}」が GitHub にありません。画面を読み直してください。`);
  let name = `merge/${source}-to-${target}`;
  for (let i = 2; await readHead(f, name); i++) {
    if (i > 20) throw new HttpError(409, `一時的なブランチ「merge/${source}-to-${target}」が GitHub にたくさん残っています。使っていないものを消してください。`);
    name = `merge/${source}-to-${target}-${i}`;
  }
  await gh(token, `/repos/${ctx.repo}/git/refs`, { method: "POST", body: { ref: `refs/heads/${name}`, sha } });
  let next: any;
  try {
    const r = await createPull(sb, ctx, caller, {
      head: name, base: target, title: String(pr.title ?? `${source} を ${target} に入れる`),
      body: `#${pr.number} のコンフリクトを直すために作り直したものです。\n${source} に ${target} の変更を混ぜないよう、一時的なブランチ ${name} で直します。マージしたあと、このブランチは消えます。`,
    });
    if (r.status !== 200 || !r.pr?.number) throw new HttpError(r.status, String(r.body.error ?? "プルリクエストを作成できませんでした。"));
    next = r.pr;
  } catch (e) {
    await delBranch(token, ctx.repo, name).catch(() => null);
    throw e;
  }
  await saveFlowMerge(sb, ctx.id, ctx.repo, Number(next.number), {
    source_branch: source, target_branch: target, head_branch: name, head_sha: next.head?.sha ?? sha, state: "conflict",
    direct: rec.direct, pull_down: rec.pull_down, ticket_ids: rec.ticket_ids ?? [], message,
    created_at: next.created_at, actor_name: caller.name,
  });
  const closed = await gh(token, `/repos/${ctx.repo}/pulls/${pr.number}`, { method: "PATCH", body: { state: "closed" } });
  await saveFlowMerge(sb, ctx.id, ctx.repo, Number(pr.number), {
    source_branch: source, target_branch: target, head_branch: rec.head_branch, state: "closed",
    message: `コンフリクトを直すため #${next.number} に作り直した`,
  });
  if (!rec.pull_down) await linkByFlow(sb, ctx.id, ctx.repo, [mapPull(closed), mapPull(next)]);
  await touchFlow(sb, ctx.id, ctx.repo);
  return done(next, name);
}

/**
 * POST /api/github/ticket-merge { wbs, number, repo?, headSha? }
 *
 * headSha … 先に SQL を流したとき（ticket-sql-run）の、PR の先頭。新しい変更が入っていたらマージしない（KAIZEN202612-054）。
 * repo … PRのリポジトリ。省略したらメイン。登録していなければ 400（KAIZEN202612-013）。
 * そのチケットに紐づいたPRだけを、bot 名義で Squash マージする
 * （環境のあるリポジトリのブランチどうしは、mergePull がマージコミットに切り替える。ENHA2-061-5）。
 * 確認（権限・衝突・CI・層A）は画面からのマージと同じ mergePull を通す。
 * 層Aが reason のときは、押し切る理由を書くのは人なので、APIではマージせずに止める。
 */
async function handleTicketMerge(
  sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string },
  body: Record<string, any>, res: any,
) {
  const { ctx, number } = await pullOfTicket(sb, caller, key, ticket, body, "マージしません");

  try {
    const r = await mergePull(sb, ctx, caller, number, "squash", "", body.headSha ? { heads: { [number]: String(body.headSha) } } : undefined);
    return res.status(r.status).json(r.status === 200 ? { ...r.body, wbs: ticket.wbs, number } : r.body);
  } catch (e) {
    if (e instanceof HttpError && (e.payload as any)?.precheck?.needsReason) {
      throw new HttpError(e.status,
        `${e.message.replace(/続ける場合は理由を入力してください。$/, "")}理由を入力して押し切るかどうかは人が判断するため、APIではマージしません。Dev Ticket の画面からマージしてください。`,
        e.payload);
    }
    throw e;
  }
}

/** APIキーで指定された PR。発行した人のマージの権限と、チケットに紐づいていることを確かめる */
async function pullOfTicket(
  sb: SupabaseClient, caller: Caller, key: ApiKeyRow, ticket: { id: string; wbs: string }, body: Record<string, any>, refused: string,
): Promise<{ ctx: ProjectCtx; number: number }> {
  const number = Number(body.number ?? 0);
  if (!Number.isInteger(number) || number <= 0) throw new HttpError(400, "number（プルリクエストの番号）は正の整数で指定してください。");

  const ctx = await projectContext(sb, caller, key.project_id, "merge", { repo: body.repo });

  // repo と番号の組で、チケットに紐付いたPRを特定する（KAIZEN202612-013）
  let linkQ = sb
    .from("ticket_github_links").select("id")
    .eq("project_id", ctx.id).eq("ticket_id", ticket.id).eq("kind", "pull").eq("number", number);
  if (await hasLinkRepoColumn(sb)) linkQ = linkQ.eq("repo", ctx.repo);
  const { data: link } = await linkQ.maybeSingle();
  if (!link) {
    throw new HttpError(400, `PR #${number} はチケット「${ticket.wbs}」に紐づいていないため、${refused}。`);
  }
  return { ctx, number };
}

/** 一度に扱えるPRの上限。多すぎると実行時間が読めなくなるため */
const MAX_BULK_MERGE = 20;

// ── 試しマージ（BRU13-042） ──────────────────────────────────────
//
// GitHub の mergeable は「今のマージ先の先端に対して」しか計算されない。
// まとめてマージは1件入れるたびにマージ先が動くので、押した時点で全件 clean でも
// 2件目以降がコンフリクトになることがある。これは何回聞いても分からないので、
// 実際に同じ順番で積んでみるしかない。
//
// 積むのは本番のマージ先ではなく、その場で作って必ず消す捨てブランチ。
// 途中で失敗しても本番側には何も残らないので、戻す作業が発生しない。

/** 捨てブランチの名前の頭。GitHub 上で見かけたときに用途が分かるようにしておく */
const TRIAL_BRANCH_PREFIX = "dev-ticket/merge-trial";

/**
 * 試しマージに使ってよい時間。
 *
 * 関数全体の上限は 60 秒（vercel.json）。使い切ったら「確認しきれなかった」として
 * 1件もマージしない。確認できていないものを通す方向には倒さない。
 */
const TRIAL_BUDGET_MS = 32_000;

/** 変更ファイル一覧を見に行くページ数の上限（100件×3ページ） */
const TRIAL_FILE_PAGES = 3;

/** 試しマージで止まった1件 */
interface TrialFailure {
  number: number;
  /** このPRより先に積み終わっていたPR。「#50〜#52 のあとだと通らない」と言うために持つ */
  after: number[];
  conflict: boolean;
  reason: string;
}

/**
 * PRが変更したファイルの一覧。
 * 取り切れなかったときは null を返す（「重なっていない」と言い切れないため）。
 */
async function changedFiles(token: string, repo: string, number: number): Promise<Set<string> | null> {
  const files = new Set<string>();
  for (let page = 1; page <= TRIAL_FILE_PAGES; page++) {
    const list = await gh(token, `/repos/${repo}/pulls/${number}/files?per_page=100&page=${page}`) as any[];
    for (const f of list ?? []) {
      if (f?.filename) files.add(String(f.filename));
      // リネームは元の名前でも衝突しうるので両方入れる
      if (f?.previous_filename) files.add(String(f.previous_filename));
    }
    if (!list || list.length < 100) return files;
  }
  return null;
}

/**
 * 試しマージが要るかどうか。
 *
 * 変更ファイルが1つも重ならないPR同士は、順番を入れ替えても結果が変わらない。
 * 後から入れる側が触るファイルを、先に入れた側が動かしていないためで、
 * 「前のマージでマージ先が進んだせいで衝突する」が起こりえない。
 * この場合は捨てブランチを作らずに済ませる（GitHub 側に余計な痕跡を残さない）。
 *
 * 判断がつかないときは true を返す。確認を省く方向には倒さない。
 */
async function needsTrial(token: string, repo: string, numbers: number[]): Promise<boolean> {
  const sets = await Promise.all(numbers.map(n => changedFiles(token, repo, n).catch(() => null)));
  if (sets.some(x => x === null)) return true;
  const seen = new Set<string>();
  for (const set of sets as Set<string>[]) {
    for (const f of set) {
      if (seen.has(f)) return true;
      seen.add(f);
    }
  }
  return false;
}

/**
 * squash / rebase を捨てブランチ上で再現する。
 *
 * どちらも「PRのブランチとのつながりを残さず、中身だけをマージ先に載せる」方式。
 * 試しマージの結果（本物のマージコミット）をそのまま積むと、つながりが残るぶん
 * 後続が実際より通りやすくなる。特に前のブランチの上に積んで作ったPRで差が出る。
 * マージ結果のツリーだけを引き継いだ、親が1つのコミットへ置き換えて先端を進める。
 */
async function flattenTrialTip(
  token: string, repo: string, branch: string, parent: string, merged: any, number: number,
): Promise<string> {
  const tree = String(merged?.commit?.tree?.sha ?? "");
  if (!tree) return String(merged?.sha ?? parent);
  const commit = await gh(token, `/repos/${repo}/git/commits`, {
    method: "POST",
    body: { message: `dev-ticket trial squash #${number}`, tree, parents: [parent] },
  });
  await gh(token, `/repos/${repo}/git/refs/heads/${branch}`, {
    method: "PATCH", body: { sha: commit.sha, force: true },
  });
  return String(commit.sha);
}

/**
 * 選んだPRを、実際に入れる順番どおりに捨てブランチへ積んでみる。
 *
 * failure が null なら全件通った＝本番でも同じ順番で通る。
 * baseSha は試した時点のマージ先の先端。実行に移る直前、ここが動いていないかを見る
 * （動いていたら試した結果はもう当てにならない）。
 */
async function trialMerge(
  token: string, repo: string, base: string,
  rows: { number: number; headSha: string }[],
  method: string, deadline: number,
  /** 1件積むごとに呼ぶ。画面の進捗に出すためだけのもので、失敗させない */
  onStacked?: (number: number) => Promise<void>,
): Promise<{ baseSha: string; failure: TrialFailure | null }> {
  const ref = await gh(token, `/repos/${repo}/git/ref/heads/${encodeURI(base)}`);
  const baseSha = String(ref?.object?.sha ?? "");
  if (!baseSha) throw new HttpError(502, `マージ先ブランチ「${base}」を取得できませんでした。`);

  const branch = `${TRIAL_BRANCH_PREFIX}/${crypto.randomBytes(6).toString("hex")}`;
  await gh(token, `/repos/${repo}/git/refs`, {
    method: "POST", body: { ref: `refs/heads/${branch}`, sha: baseSha },
  });

  let tip = baseSha;
  const done: number[] = [];
  try {
    for (const r of rows) {
      if (Date.now() > deadline) {
        return {
          baseSha,
          failure: {
            number: r.number, after: [...done], conflict: false,
            reason: "確認に時間がかかりすぎたため中断しました。件数を減らしてお試しください。",
          },
        };
      }
      let merged: any;
      try {
        merged = await gh(token, `/repos/${repo}/merges`, {
          method: "POST",
          body: { base: branch, head: r.headSha, commit_message: `dev-ticket trial merge #${r.number}` },
        });
      } catch (e) {
        // 409 = コンフリクト。それ以外（404 など）は確認そのものができなかった側
        const conflict = e instanceof GithubError && (e.status === 409 || e.status === 405);
        return {
          baseSha,
          failure: {
            number: r.number, after: [...done], conflict,
            reason: conflict
              ? "この順番で入れるとコンフリクトします。GitHub上で解消してください。"
              : jaMessage(e).message,
          },
        };
      }
      // 204（取り込むものが無い）のときは先端が動かない
      if (merged?.sha) {
        tip = method === "merge"
          ? String(merged.sha)
          : await flattenTrialTip(token, repo, branch, tip, merged, r.number);
      }
      done.push(r.number);
      await onStacked?.(r.number);
    }
    return { baseSha, failure: null };
  } finally {
    // 捨てブランチは必ず消す。消せなくても本処理は止めない（残っても実害は無い）
    await gh(token, `/repos/${repo}/git/refs/heads/${branch}`, { method: "DELETE" }).catch(() => null);
  }
}

/**
 * 複数のPRをまとめてマージする。
 *
 * 手順は3段階。押すのは1回で、途中の確認はすべてこの中で完結する。
 *
 *   1. 全件のマージ可否チェック（BRU13-038）
 *        今のマージ先に対して、1件ずつ単独で見る。1件でも通らなければ1件もマージしない。
 *   2. 捨てブランチでの試しマージ（BRU13-042）
 *        1 で見ているのは「今のマージ先に対して」だけ。1件マージするたびにマージ先が
 *        進むので、2件目以降が通るかどうかは実際に同じ順番で積んでみないと分からない。
 *        本番には触らず捨てブランチの上で積み、1件でも失敗したら1件もマージしない。
 *   3. 本番のマージ
 *        ここまで来て初めてマージ先へ入れる。
 *
 * 3 でもなお失敗した場合（マージ先が第三者に動かされた、CIが走り直して落ちた等）は、
 * そこで打ち切って残りは実行しない。
 */
async function handleMergeBulk(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  // 試しマージに使ってよい時間はここから数える。関数全体の上限（60秒）のうち、
  // 本番のマージに回すぶんを必ず残すため、確認の側に先に締め切りを置く
  const startedAt = Date.now();
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const method = ["merge", "squash", "rebase"].includes(body.method) ? body.method : "squash";

  const numbers = parseMergeNumbers(body.numbers);

  // 1件ずつ同じ理由で全滅するのを防ぐため、1件目を叩く前に権限で止める。
  // ここで 403 を投げると1件もマージされないまま、直し先つきの理由が1つだけ返る
  const pre = await permissionBlock(ctx.installationId, "merge");
  if (pre) {
    await writeLog(sb, ctx, caller, "merge", 0, "blocked", `bulk / permission:${pre.scope} / ${pre.missing.map(m => m.key).join(",")}`);
    throw new HttpError(403, pre.message, { permission: pre });
  }

  const token = await installationToken(ctx.installationId);

  // 押してから終わるまでの間、何をしている最中かを画面へ流す。
  // 記録が無い環境（列が未適用・古い画面）では書かないだけで、実行は変わらない
  const runId = RUN_ID_RE.test(String(body.runId ?? "")) ? String(body.runId) : "";
  const total = numbers.length;
  await reportProgress(sb, runId, { step: "precheck", done: 0, total });

  // 全件チェック。画面側でも事前に同じことを確かめているが、
  // 確認してから押すまでの間に状態が変わることがあるのでサーバー側でもやり直す
  const [checks, methods] = await Promise.all([
    Promise.all(numbers.map(n => precheckPull(token, ctx.repo, n, ctx.requireChecksMode))),
    flowMethods(sb, token, ctx.id, ctx.repo),
  ]);
  // dev・stg のあるリポジトリのブランチどうしは、選ばれた方式にかかわらずマージコミットで入れる（ENHA2-061-5）
  const methodOf = (c: { head?: string; base?: string } | undefined) => (c?.base && methods.forced(c.head ?? "", c.base) ? "merge" : method);
  if (!methods.allowed) {
    for (const c of checks) if (c.ok && method !== "merge" && methodOf(c) === "merge") Object.assign(c, { ok: false, reason: mergeCommitRefused(ctx.repo) });
  }
  const bad = checks.filter(c => !c.ok);
  if (bad.length) {
    const label = bad.map(b => `#${b.number}`).join("、");
    await writeLog(sb, ctx, caller, "merge", 0, "blocked", `bulk precheck / ${bad.map(b => `#${b.number}:${b.reason ?? ""}`).join(" / ")}`);
    throw new HttpError(409,
      `${label} がマージできない状態のため、1件もマージしていません。解消してからやり直してください。`,
      {
        precheck: {
          ok: false,
          conflicts: bad.filter(b => b.conflict).length,
          blocked: bad.filter(b => !b.conflict).length,
          needsReason: false,
          checkWarnings: checks.filter(c => c.checkGate).length,
          requireChecksMode: ctx.requireChecksMode,
          results: checks,
        },
      });
  }

  // 層A: 失敗チェックがあるものは、理由を書かないと1件も実行しない。
  // 全件チェックと同じ「1件でも引っかかれば1件もマージしない」の考え方に揃える（BRU13-038）
  const reason = overrideReason(body);
  const needReason = checks.filter(c => c.checkGate?.level === "reason");
  if (needReason.length && !reason) {
    const label = needReason.map(b => `#${b.number}`).join("、");
    throw new HttpError(409,
      `${label} に失敗しているチェックがあります。このままマージすると本番に反映されない可能性があるため、1件もマージしていません。続ける場合は理由を入力してください。`,
      {
        precheck: {
          ok: false, conflicts: 0, blocked: needReason.length,
          needsReason: true,
          checkWarnings: checks.filter(c => c.checkGate).length,
          requireChecksMode: ctx.requireChecksMode,
          results: checks,
        },
      });
  }

  for (const c of checks) assertSameHead(body.heads, c.number, c.headSha);

  // ── 試しマージ。ここを通るまで本番のマージ先には一切触らない ──────────
  // マージ先ごとに分ける。マージ先が違うPR同士は互いに影響しないため、
  // 1本の捨てブランチにまとめて積むと実際とは違う結果になる
  const byBase = new Map<string, { number: number; headSha: string }[]>();
  for (const n of numbers) {
    const c = checks.find(x => x.number === n);
    if (!c?.headSha || !c.base) continue;
    byBase.set(c.base, [...(byBase.get(c.base) ?? []), { number: n, headSha: c.headSha }]);
  }

  await reportProgress(sb, runId, { step: "precheck", done: total, total });

  // 何本の捨てブランチで何件を試すのかを先に決める。進捗に総数を出すため
  const plan: { base: string; rows: { number: number; headSha: string }[] }[] = [];
  for (const [base, rows] of byBase) {
    // 1件だけならマージ先が動く前に終わるので、順番の影響が無い
    if (rows.length < 2) continue;
    // 変更ファイルが1つも重ならない同士も、順番で結果が変わらないので試す必要が無い
    if (!(await needsTrial(token, ctx.repo, rows.map(r => r.number)))) continue;
    plan.push({ base, rows });
  }
  const trialTotal = plan.reduce((n, g) => n + g.rows.length, 0);
  await reportProgress(sb, runId, {
    step: "trial", done: 0, total: trialTotal, ...(trialTotal ? {} : { trialSkipped: true }),
  });

  const deadline = startedAt + TRIAL_BUDGET_MS;
  /** 試した時点のマージ先の先端。実行に移る直前、動いていないかを見るために持つ */
  const trialedBase = new Map<string, string>();
  /** 進捗に出す「積み終わった件数」。捨てブランチをまたいで通しで数える */
  let stacked = 0;

  for (const { base, rows } of plan) {
    let trial: { baseSha: string; failure: TrialFailure | null };
    try {
      const way = rows.some(r => methodOf(checks.find(c => c.number === r.number)) === "merge") ? "merge" : method;
      trial = await trialMerge(token, ctx.repo, base, rows, way, deadline, async n => {
        stacked += 1;
        await reportProgress(sb, runId, { step: "trial", done: stacked, total: trialTotal, current: n });
      });
    } catch (e) {
      // 試しマージ自体ができなかった（捨てブランチを作れない等）。
      // 確認できていない以上、通す方向には倒さない
      await writeLog(sb, ctx, caller, "merge", 0, "blocked", `bulk trial / failed / ${(e as Error)?.message ?? ""}`);
      throw new HttpError(jaMessage(e).status,
        `マージできるかどうかの確認ができなかったため、1件もマージしていません。（${jaMessage(e).message}）`);
    }
    const { baseSha, failure } = trial;
    trialedBase.set(base, baseSha);
    if (!failure) continue;

    const after = failure.after;
    const head = after.length
      ? `#${failure.number} は ${after.map(n => `#${n}`).join("、")} のあとに入れるとマージできません`
      : `#${failure.number} をマージできません`;
    await writeLog(sb, ctx, caller, "merge", 0, "blocked",
      `bulk trial / #${failure.number} after:${after.join(",") || "-"} / ${failure.reason}`);
    throw new HttpError(409, `${head}。1件もマージしていません。`, {
      precheck: {
        ok: false,
        conflicts: failure.conflict ? 1 : 0,
        blocked: failure.conflict ? 0 : 1,
        needsReason: false,
        checkWarnings: checks.filter(c => c.checkGate).length,
        requireChecksMode: ctx.requireChecksMode,
        // 単独では通ったが、この順番だと通らなかった、と画面で言い分けるための印
        trial: true,
        results: checks.map(c => c.number === failure.number
          ? { ...c, ok: false, conflict: failure.conflict, reason: failure.reason, conflictAfter: after }
          : c),
      },
    });
  }

  // 試している間にマージ先が動いていたら、試した結果はもう当てにならない。
  // そのまま流すと「一部だけ入る」に逆戻りするので、1件もマージせずに戻す
  for (const [base, sha] of trialedBase) {
    const now = await gh(token, `/repos/${ctx.repo}/git/ref/heads/${encodeURI(base)}`).catch(() => null);
    if (now?.object?.sha && String(now.object.sha) !== sha) {
      await writeLog(sb, ctx, caller, "merge", 0, "blocked", `bulk trial / base moved / ${base}`);
      throw new HttpError(409,
        `確認している間にマージ先「${base}」が更新されました。1件もマージしていません。一覧を更新してから、もう一度お試しください。`);
    }
  }

  // 先に SQL を流すとき。全部マージできることだけを確かめて、ここで返す（KAIZEN202612-054）
  if (body.checkOnly === true) return res.status(200).json({ ok: true, checked: true, merged: 0, failed: 0, results: [] });

  const results: { number: number; ok: boolean; title: string; sha?: string | null; error?: string; skipped?: boolean }[] = [];
  const retry = { refreshed: false };
  /** 権限で止まったと分かった時点で、残りは叩かずに同じ理由を並べる */
  let blocked: PermissionBlock | null = null;
  /** 1件でも失敗したら以降は実行しない。中途半端に入る件数を増やさないため */
  let stopped = false;
  /** 入ったマージのコミットとマージ先。最後の本番へのマージのデプロイを追う（KAIZEN202612-058） */
  const mergedInto: { sha: string; base: string }[] = [];

  await reportProgress(sb, runId, { step: "merge", done: 0, total });

  for (const number of numbers) {
    const checked = checks.find(c => c.number === number);
    let title = checked?.title ?? `#${number}`;
    if (blocked || stopped) {
      results.push({
        number, ok: false, title, skipped: true,
        error: blocked ? blocked.message : "前のPRが失敗したため実行していません。",
      });
      continue;
    }
    try {
      // 直前の状態を必ず引き直す。前のマージでマージ先が進んでいる可能性があるため。
      // ただし「判定中」を待つことはしない（poll=false）。1件マージするたびに
      // 残り全部の計算がやり直しになるので、待つと件数ぶんの待ち時間が積み上がる
      const p = await fetchPullForMerge(token, ctx.repo, number, false);
      title = p?.title ?? title;

      const nowBlocked = mergeBlockReasonOf(p);
      // 「判定中」では止めない。中身が衝突しないことは試しマージで確かめてあり、
      // GitHub 側の再計算が追いついていないだけ。ここで失敗にすると、直す必要の無い
      // ものを直しに行かせてしまう（BRU13-042）。本当にマージできなければ
      // マージAPI自体が理由を返すので、判断はそちらに任せる
      if (nowBlocked && !nowBlocked.pending) throw new HttpError(409, nowBlocked.message);

      // 実行直前にもう一度チェックを見る。前のマージで走り直したCIが落ちていることがある
      await enforceCheckGate(sb, ctx, caller, token, p, number, reason);
      assertSameHead(body.heads, number, p.head?.sha);

      const way = methodOf(checked);
      const result = await runWithFreshToken(ctx.installationId, retry, t =>
        gh(t, `/repos/${ctx.repo}/pulls/${number}/merge`, {
          method: "PUT",
          body: {
            merge_method: way,
            ...(way === "rebase" ? {} : {
              commit_title: `${p.title} (#${number})`,
              commit_message: `Merged via Dev Ticket by ${caller.name}`,
            }),
            sha: p.head?.sha,
          },
        }));
      await writeLog(sb, ctx, caller, "merge", number, "ok", `bulk / ${way} / ${result?.sha ?? ""}`);
      results.push({ number, ok: true, title, sha: result?.sha ?? null });
      if (result?.sha) mergedInto.push({ sha: String(result.sha), base: String(p?.base?.ref ?? "") });
      await reportProgress(sb, runId, {
        step: "merge", done: results.filter(r => r.ok).length, total, current: number,
      });
    } catch (e) {
      blocked = await explainForbidden(ctx.installationId, "merge", e);
      const message = blocked ? blocked.message : e instanceof HttpError ? e.message : jaMessage(e).message;
      await writeLog(sb, ctx, caller, "merge", number, "error", `bulk / ${(e as Error)?.message ?? ""}`);
      results.push({ number, ok: false, title, error: message });
      // ここから先は実行しない。事前チェックを通ったのに落ちたということは、
      // 前のマージでベースが動いた影響が濃い。続けるほど「入った分」と
      // 「残った分」が混ざって直しにくくなる（BRU13-038）
      stopped = true;
    }
  }

  // 途中で打ち切った場合も、入った分は「マージ済み」にしておく
  await markLinksMerged(sb, ctx.id, ctx.repo, results.filter(r => r.ok).map(r => r.number));
  await afterFlowMerges(sb, token, ctx, ctx.repo, results.filter(r => r.ok).map(r => r.number), { actor: caller.name });

  // まとめてマージしたぶんも、最後に1回だけ反映する
  if (results.some(r => r.ok)) await syncReleasesNow(sb, ctx.id);

  let deploy: Awaited<ReturnType<typeof deployTrackOf>> = null;
  for (let i = mergedInto.length - 1; i >= 0 && !deploy; i--) {
    deploy = await deployTrackOf(sb, ctx, mergedInto[i].base, mergedInto[i].sha);
  }

  return res.status(200).json({
    ...(deploy ? { deploy } : {}),
    ok: true,
    merged: results.filter(r => r.ok).length,
    failed: results.filter(r => !r.ok).length,
    /** 失敗を受けて実行を打ち切ったかどうか（結果画面の案内を変えるために返す） */
    aborted: stopped || !!blocked,
    results,
    // 全件が同じ理由（権限）で落ちたときは、直し先を画面に出すために添える
    ...(blocked ? { permission: blocked } : {}),
  });
}

async function handleReview(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const number = Number(body.number ?? 0);
  const event = body.event === "REQUEST_CHANGES" ? "REQUEST_CHANGES" : "APPROVE";
  if (!number) throw new HttpError(400, "PR番号が不正です。");
  if (event === "REQUEST_CHANGES" && !String(body.body ?? "").trim()) {
    throw new HttpError(400, "変更を依頼する場合はコメントを入力してください。");
  }

  await assertPermitted(ctx.installationId, "review");

  const token = await installationToken(ctx.installationId);
  const text = String(body.body ?? "").trim();
  const signature = `\n\n---\n_Dev Ticket の ${caller.name} が実行_`;

  try {
    await gh(token, `/repos/${ctx.repo}/pulls/${number}/reviews`, {
      method: "POST",
      body: { event, body: (text || (event === "APPROVE" ? "承認しました。" : "")) + signature },
    });
    await writeLog(sb, ctx, caller, event === "APPROVE" ? "approve" : "request_changes", number, "ok", "");
    return res.status(200).json({ ok: true });
  } catch (e) {
    const m = jaMessage(e);
    await writeLog(sb, ctx, caller, event === "APPROVE" ? "approve" : "request_changes", number, "error", (e as Error)?.message ?? "");
    return res.status(m.status).json({ error: m.message });
  }
}

async function handleComment(sb: SupabaseClient, caller: Caller, req: any, res: any) {
  if (req.method !== "POST") throw new HttpError(405, "Method Not Allowed");
  const body = parseBody(req);
  const ctx = await projectContext(sb, caller, String(body.projectId ?? ""), "merge", { repo: body.repo });
  const number = Number(body.number ?? 0);
  const text = String(body.body ?? "").trim();
  if (!number || !text) throw new HttpError(400, "コメントを入力してください。");

  const token = await installationToken(ctx.installationId);
  try {
    await gh(token, `/repos/${ctx.repo}/issues/${number}/comments`, {
      method: "POST",
      body: { body: `${text}\n\n---\n_Dev Ticket の ${caller.name} が投稿_` },
    });
    await writeLog(sb, ctx, caller, "comment", number, "ok", "");
    return res.status(200).json({ ok: true });
  } catch (e) {
    const m = jaMessage(e);
    await writeLog(sb, ctx, caller, "comment", number, "error", (e as Error)?.message ?? "");
    return res.status(m.status).json({ error: m.message });
  }
}
