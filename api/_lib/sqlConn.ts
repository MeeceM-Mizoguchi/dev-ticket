// ============================================================
// 登録した接続文字列で Postgres につなぐ処理（KAIZEN202612-054）。
//
// ★ 接続文字列を外に出さない ★
//   応答・ログ・エラー文に入れない。つなげなかったときは、理由の種類ごとに決めた文だけを出す。
// ・社内のアドレスや自分自身にはつながない（serverConn.ts と同じ確かめ方。確かめた IP にそのままつなぐ）
// ・TLS だけを使い、サーバーの証明書を確かめる。Supabase は独自の発行元なので、公開されている発行元の証明書を持っておく
// ・AWS の RDS・Aurora も独自の発行元なので、ホスト名が RDS のときだけ、AWS が配っている発行元の証明書を足す（rdsCa.ts。KAIZEN202612-060）
// ・外からつなげない DB には、AWS の中の中継役を通して流す（sqlRelay.ts。KAIZEN202612-061）。中継役の結果も、ここの文と判定で出す
// ============================================================
import crypto from "crypto";
import net from "net";
import tls from "tls";
import type { Client } from "pg";
import { ConnError, hostError, publicAddress } from "./serverConn.js";
import { splitSql, type SqlStatement } from "./sqlScan.js";

/**
 * format … 形がおかしい／address … つないではいけない／connect … つながらない／closed … 外からの接続を断っている見込み（KAIZEN202612-060）／
 * cert … 証明書／login／database … DB が無い／permission … テーブルを変えられない／relay … 中継役に届かない・断られた（KAIZEN202612-061）
 */
export type SqlConnErrorKind = "format" | "address" | "connect" | "closed" | "cert" | "login" | "database" | "permission" | "relay";
export class SqlConnError extends Error {
  constructor(readonly kind: SqlConnErrorKind, message: string) { super(message); }
}

const CONNECT_MS = 12_000;
const CHECK_MS = 15_000;
export const SQL_URL_MAX = 2000;

/** Supabase Root 2021 CA（Supabase の Database Settings の「SSL Certificate」で配っているもの。2031-04-26 まで） */
const SUPABASE_CA = `-----BEGIN CERTIFICATE-----
MIIDxDCCAqygAwIBAgIUbLxMod62P2ktCiAkxnKJwtE9VPYwDQYJKoZIhvcNAQEL
BQAwazELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5l
dyBDYXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJh
c2UgUm9vdCAyMDIxIENBMB4XDTIxMDQyODEwNTY1M1oXDTMxMDQyNjEwNTY1M1ow
azELMAkGA1UEBhMCVVMxEDAOBgNVBAgMB0RlbHdhcmUxEzARBgNVBAcMCk5ldyBD
YXN0bGUxFTATBgNVBAoMDFN1cGFiYXNlIEluYzEeMBwGA1UEAwwVU3VwYWJhc2Ug
Um9vdCAyMDIxIENBMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAqQXW
QyHOB+qR2GJobCq/CBmQ40G0oDmCC3mzVnn8sv4XNeWtE5XcEL0uVih7Jo4Dkx1Q
DmGHBH1zDfgs2qXiLb6xpw/CKQPypZW1JssOTMIfQppNQ87K75Ya0p25Y3ePS2t2
GtvHxNjUV6kjOZjEn2yWEcBdpOVCUYBVFBNMB4YBHkNRDa/+S4uywAoaTWnCJLUi
cvTlHmMw6xSQQn1UfRQHk50DMCEJ7Cy1RxrZJrkXXRP3LqQL2ijJ6F4yMfh+Gyb4
O4XajoVj/+R4GwywKYrrS8PrSNtwxr5StlQO8zIQUSMiq26wM8mgELFlS/32Uclt
NaQ1xBRizkzpZct9DwIDAQABo2AwXjALBgNVHQ8EBAMCAQYwHQYDVR0OBBYEFKjX
uXY32CztkhImng4yJNUtaUYsMB8GA1UdIwQYMBaAFKjXuXY32CztkhImng4yJNUt
aUYsMA8GA1UdEwEB/wQFMAMBAf8wDQYJKoZIhvcNAQELBQADggEBAB8spzNn+4VU
tVxbdMaX+39Z50sc7uATmus16jmmHjhIHz+l/9GlJ5KqAMOx26mPZgfzG7oneL2b
VW+WgYUkTT3XEPFWnTp2RJwQao8/tYPXWEJDc0WVQHrpmnWOFKU/d3MqBgBm5y+6
jB81TU/RG2rVerPDWP+1MMcNNy0491CTL5XQZ7JfDJJ9CCmXSdtTl4uUQnSuv/Qx
Cea13BX2ZgJc7Au30vihLhub52De4P/4gonKsNHYdbWjg7OWKwNv/zitGDVDB9Y2
CMTyZKG3XEu5Ghl1LEnI3QmEKsqaCLv12BnVjbkSeZsMnevJPs1Ye6TjjJwdik5P
o/bKiIz+Fq8=
-----END CERTIFICATE-----`;

// ── 接続文字列 ────────────────────────────────────────────────

export interface PgTarget {
  host: string; port: number; user: string; password: string; database: string;
  /** Supabase のプロジェクトの ID。Supabase でなければ null */
  supabaseRef: string | null;
}

const FORMAT = "接続文字列の形が正しくありません。postgresql://ユーザー名:パスワード@ホスト:5432/postgres の形で貼ってください。";
const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
const isSupabaseHost = (host: string) => /\.supabase\.(co|com|net)$/i.test(host);
/** AWS の RDS・Aurora（RDS Proxy を含む）のエンドポイント */
export const isRdsHost = (host: string) => /\.rds\.amazonaws\.com(\.cn)?\.?$/i.test(host);

/** DB の種類（KAIZEN202612-060）。画面で選ぶ。接続文字列のホスト名と合わなければ保存しない */
export type DbKind = "supabase" | "aws" | "other";
export const DB_KINDS: DbKind[] = ["supabase", "aws", "other"];
export const parseDbKind = (v: unknown): DbKind | null => (DB_KINDS.includes(v as DbKind) ? v as DbKind : null);
/** 接続文字列のホスト名から見た種類 */
export const kindOfHost = (host: string): DbKind => (isSupabaseHost(host) ? "supabase" : isRdsHost(host) ? "aws" : "other");

/** 選んだ種類と、接続文字列のホスト名が合わないときの理由。合えば null（「その他」は何でもよい） */
export function kindProblem(kind: DbKind, t: PgTarget): string | null {
  if (kind === "supabase" && !t.supabaseRef) {
    return "種類に「Supabase」を選んでいますが、接続文字列のホスト名が Supabase のもの（〜.pooler.supabase.com など）ではありません。Supabase の画面の「Connect」の「Session pooler」から、そのままコピーしてください。";
  }
  if (kind === "aws" && !isRdsHost(t.host)) {
    return "種類に「AWS（RDS・Aurora）」を選んでいますが、接続文字列のホスト名が「〜.rds.amazonaws.com」ではありません。RDS の画面の「接続とセキュリティ」の「エンドポイント」を、そのまま使ってください（独自のドメイン名では、証明書を確かめられません）。";
  }
  return null;
}

/**
 * 接続文字列を読む。パスワードに @ や / や # がそのまま入っていても読めるように、URL としてではなく、
 * 「最後の @ の前がユーザー名とパスワード」として分ける。エラーの文に、貼られた値は入れない
 */
export function parseSqlUrl(raw: string): PgTarget {
  const text = raw.trim();
  const bad = (m = FORMAT) => new SqlConnError("format", m);
  if (text.length > SQL_URL_MAX) throw bad("接続文字列が長すぎます。");
  const m = /^postgres(?:ql)?:\/\/([\s\S]*)@([^@]*)$/i.exec(text);
  if (!m) throw bad();
  const colon = m[1].indexOf(":");
  const user = decode(colon < 0 ? m[1] : m[1].slice(0, colon)), password = colon < 0 ? "" : m[1].slice(colon + 1);
  const at = /^(\[[0-9a-f:.]+\]|[^:/?#,\s]+)(?::(\d{1,5}))?\/([^/?#\s]+)(?:\?[^\s]*)?$/i.exec(m[2]);
  if (!user || !at) throw bad();
  if (/^\[YOUR-PASSWORD\]$/i.test(password)) throw bad("[YOUR-PASSWORD] の所を、DB のパスワードに置き換えてください。");
  if (!password) throw bad("接続文字列にパスワードが入っていません。");
  const host = at[1].replace(/^\[|\]$/g, "").toLowerCase(), port = at[2] ? Number(at[2]) : 5432;
  if (port < 1 || port > 65535) throw bad("ポートは 1〜65535 の数字です。");
  const address = hostError(host);
  if (address) throw new SqlConnError("address", /^サーバー名/.test(address) ? "接続文字列のホスト名の形が正しくありません。" : address);

  let supabaseRef: string | null = null;
  if (isSupabaseHost(host)) {
    // 直接の接続は db.<ID>.supabase.co、Pooler はユーザー名が postgres.<ID>
    supabaseRef = /^db\.([a-z0-9]+)\.supabase\./.exec(host)?.[1] ?? /\.([a-z0-9]+)$/i.exec(user)?.[1]?.toLowerCase() ?? null;
    if (!supabaseRef) throw bad("Supabase の接続文字列の、ユーザー名の形が正しくありません。Supabase の画面の「Connect」の「Session pooler」から、そのままコピーしてください。");
  }
  return { host, port, user, password: decode(password), database: decode(at[3]), supabaseRef };
}

/** どの DB かを見分ける印。Supabase は、つなぎ方（Direct・Pooler）が違っても、同じプロジェクトなら同じ印になる */
export function dbKeyOf(t: PgTarget): string {
  const where = t.supabaseRef ? `supabase:${t.supabaseRef}` : `${t.host.replace(/\.$/, "").replace(/^([^.]+)-pooler\./, "$1.")}:${t.port}`;
  return crypto.createHash("sha256").update(`${where}/${t.database}`).digest("hex");
}

/** 環境変数の値に入っている、Supabase のプロジェクトの ID */
export function supabaseRefsIn(values: string[]): string[] {
  return Array.from(new Set(values.flatMap(v => Array.from(v.matchAll(/https?:\/\/([a-z0-9]+)\.supabase\.co\b/gi), m => m[1].toLowerCase()))));
}

// ── 接続 ──────────────────────────────────────────────────────

const POOLER = "Supabase では、「Connect」の「Session pooler」の接続文字列を使ってください（Direct connection は IPv6 だけなので、つながらないことがあります）。";
/** 外からの接続を断っている見込みのとき。DB を広く公開することはすすめない */
const CLOSED = "DB のサーバーに届きませんでした。DB の側（AWS ではセキュリティグループ・ネットワーク ACL など）で、外からの接続を断っている（閉じている）見込みです。Dev Ticket の接続元の IP アドレスは決まっていないので、IP アドレスで許可する方法では、つながらないことがあります。";
const PRIVATE_RDS = "この DB のホスト名は、AWS の中だけで使うアドレスを指しています（DB の「パブリックアクセス」が「なし」の見込みです）。外からつなげない DB なので、Dev Ticket からは直接つなげません。";
const isTimeout = (code: string, text: string) => code === "ETIMEDOUT" || code === "ENETUNREACH" || code === "EHOSTUNREACH" || /timeout|timed out/i.test(text);
/** 中継役から DB に届かないとき（KAIZEN202612-061） */
const RELAY_CLOSED = "中継役から DB に届きませんでした。DB のセキュリティグループに、中継役からの接続を許す設定（設定ファイルで足したもの）が残っているか、選んだサブネットが DB と同じ VPC にあり、DB に届くかを確かめてください。";

/**
 * つなぐときの失敗を、決めた文にする。元の文には接続先の情報が入ることがあるので、使わない。
 * relay … 中継役（AWS の中）からつないだときの失敗（KAIZEN202612-061）
 */
export function connectError(e: any, t: PgTarget, relay = false): SqlConnError {
  if (e instanceof SqlConnError) return e;
  const code = String(e?.code ?? ""), text = String(e?.message ?? "");
  const rds = isRdsHost(t.host);
  if (relay) {
    if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new SqlConnError("connect", "中継役から、DB のホスト名が見つかりませんでした。RDS の画面の「接続とセキュリティ」の「エンドポイント」と、入力したホスト名が同じかを確かめてください。");
    if (isTimeout(code, text)) return new SqlConnError("closed", RELAY_CLOSED);
    if (code === "AUTH") return new SqlConnError("login", "この DB のログインの方式には対応していません（パスワードでのログイン（SCRAM-SHA-256・md5）だけに対応しています）。");
  }
  if (e instanceof ConnError) {
    if (e.kind === "address") return rds ? new SqlConnError("closed", PRIVATE_RDS) : new SqlConnError("address", e.message);
    return new SqlConnError("connect", `DB のサーバーが見つかりません。接続文字列のホスト名を確かめてください。${t.supabaseRef ? POOLER : rds ? "RDS の画面の「接続とセキュリティ」の「エンドポイント」を、そのまま使ってください。" : ""}`);
  }
  if (code === "28P01" || code === "28000" || /tenant or user not found|password authentication failed|SCRAM/i.test(text)) {
    return new SqlConnError("login", `DB にログインできませんでした。ユーザー名とパスワードを確かめてください。${t.supabaseRef ? "パスワードは、Supabase の Database Settings で作り直せます。" : rds ? "RDS のマスターユーザー名は、RDS の画面の「設定」で確かめられます（パスワードは「変更」で設定し直せます）。" : ""}`);
  }
  if (code === "3D000") {
    return new SqlConnError("database", `接続文字列の DB の名前が見つかりません。最後の / より後ろの名前を確かめてください。${rds ? "RDS では、作るときに付けた「最初のデータベース名」（付けなかったときは postgres）です。" : ""}`);
  }
  if (code === "53300" || /max clients|too many (clients|connections)/i.test(text)) return new SqlConnError("connect", "DB の接続の数が上限に達していて、つながりませんでした。少し待ってから、もう一度お試しください。");
  if (/does not support SSL/i.test(text)) return new SqlConnError("cert", "この DB は、暗号化した接続（TLS）を受け付けていないため、つなぎません。");
  if (/CERT|SIGNATURE|ISSUER|SELF_SIGNED|ALTNAME/.test(code)) {
    return new SqlConnError("cert", `DB のサーバーの証明書を確かめられないため、つなぎませんでした。ホスト名が正しいかを確かめてください。${rds ? "RDS では、エンドポイントのホスト名をそのまま使ってください（独自のドメイン名や IP アドレスでは、証明書を確かめられません）。" : ""}`);
  }
  if (code === "ECONNREFUSED") return new SqlConnError("connect", "DB のサーバーには届きましたが、接続を断られました。ポートの番号（PostgreSQL は通常 5432）を確かめてください。");
  if (relay) return new SqlConnError("connect", `DB につながりませんでした。${RELAY_CLOSED}`);
  if (isTimeout(code, text) && !t.supabaseRef) return new SqlConnError("closed", CLOSED);
  return new SqlConnError("connect", `DB につながりませんでした。ホスト名とポートを確かめてください。${t.supabaseRef ? POOLER : "DB 側で接続元の IP アドレスを制限していると、つながりません。"}`);
}

/** 接続文字列の DB につないで fn を動かし、必ず切る */
export async function withDb<T>(url: string, fn: (db: Client) => Promise<T>): Promise<T> {
  const t = parseSqlUrl(url);
  let db: Client;
  try {
    const ip = await publicAddress(t.host);
    // 使うときだけ読み込む（ほかの処理の起動を重くしない）
    const mod = await import("pg");
    const { Client: PgClient } = mod.default ?? mod;
    // 発行元を足すのは、そのサービスのホスト名のときだけ。足しても、公開されている発行元はそのまま使う
    const extra = isSupabaseHost(t.host) ? [SUPABASE_CA] : isRdsHost(t.host) ? (await import("./rdsCa.js")).RDS_CA : [];
    db = new PgClient({
      host: ip, port: t.port, user: t.user, password: t.password, database: t.database,
      ssl: {
        rejectUnauthorized: true, ...(net.isIP(t.host) ? {} : { servername: t.host }),
        ...(extra.length ? { ca: [...tls.rootCertificates, ...extra] } : {}),
      },
      connectionTimeoutMillis: CONNECT_MS, keepAlive: true, application_name: "dev-ticket",
    });
    // 受け取る人がいないと、切れたときに関数ごと落ちる
    db.on("error", () => {});
    await db.connect();
  } catch (e) {
    throw connectError(e, t);
  }
  try {
    return await fn(db);
  } finally {
    // 終わりの合図に返事が無くても待ち続けない
    await Promise.race([db.end().catch(() => {}), new Promise(r => setTimeout(r, 2000))]);
  }
}

/** 1回の実行にかける時間の上限。これを超えたら取り消す（関数そのものの上限が 60 秒のため） */
export const SQL_RUN_MAX_MS = 42_000;

/**
 * busy … 同じ DB に、ほかの実行がある（何もしていない）。
 * bad … DB が SQL の失敗として返した（SQL の書き方が原因。通信の失敗・DB の側の都合は除く。KAIZEN202612-086）
 */
export type SqlOutcome = { state: "success" | "busy" } | { state: "failed" | "unknown"; error: string; bad?: boolean };

/**
 * DB の側の都合で流せなかった失敗（SQL の書き方は正しい。KAIZEN202612-086）。
 * 55P03 待ちきれなかった・57014 時間切れ・40 デッドロックなど・53 DB の資源が足りない
 */
export const dbSideCode = (code: unknown) => /^(55P03|57014|40|53)/.test(String(code ?? ""));
/** DB が SQL の失敗として返したもの（通信の失敗・DB の側の都合を除く） */
export const isSqlFault = (e: any) => !!e?.severity && !/^(57P|08)/.test(String(e.code)) && !dbSideCode(e.code);

export const TIMEOUT = (ms: number) => `${Math.round(ms / 1000)}秒で終わらなかったので、取り消しました。DB は変わっていません。時間のかかる SQL は、手で実行して「実行済み」の印を付けてください。`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 実行の結果の文（中継役の結果にも使う。KAIZEN202612-061） */
export const RUN_TEXT = {
  txid: "SQL の中でトランザクションが終わっていたため、どこまで流れたかが分かりません。DB を見て、確かめてください。",
  rollback: "DB が確定を断ったため、取り消されました。DB は変わっていません。",
  commit: "SQL は最後まで流れましたが、確定の返事が来る前に、DB との接続が切れました。DB を見て、変わっているかを確かめてください。",
};

/** DB が返した失敗の文。何行目かを付ける。offset … 流した文が、ファイルの中で始まる位置（1文ずつ流したとき。KAIZEN202612-086） */
export function sqlErrorText(e: any, text: string, ms: number, offset = 0): string {
  // 番号（SQLSTATE）の無い失敗は、DB ではなく通信の失敗
  if (!e?.severity || /^(57P|08)/.test(String(e.code))) return "途中で DB との接続が切れました。この SQL は取り消されていて、DB は変わっていません。";
  if (e.code === "57014") return TIMEOUT(ms);
  if (e.code === "55P03") return "ほかの処理がテーブルを使っているため、待ちきれずに取り消しました。DB は変わっていません。少し待ってから、もう一度お試しください。";
  const line = Number(e.position) > 0 ? `${text.slice(0, offset + Number(e.position)).split("\n").length}行目：` : "";
  return cut([`${line}${e.message}`, e.detail, e.hint && `（${e.hint}）`].filter(Boolean).join("\n"), 1500)
    + (e.code === "25001" ? "\nトランザクションの中で流せない SQL です。手で実行して、「実行済み」の印を付けてください。" : "");
}

/**
 * SQL のファイル1本を、1つのトランザクションで流す。途中で失敗したら、丸ごと取り消す。
 * commit を送ったあとに接続が切れたときだけ、DB に残ったかが分からない（unknown）。それより前なら、何も残らない
 */
export async function runSqlText(url: string, raw: string, maxMs = SQL_RUN_MAX_MS): Promise<SqlOutcome> {
  const text = raw.replace(/^\uFEFF/, "");
  try {
    return await withDb(url, async db => {
      const row = async (sql: string) => (await db.query(sql)).rows[0];
      let timer: ReturnType<typeof setTimeout> | undefined, late = false, committing = false;
      try {
        // こちらが途中で切れたとき、DB の側も早く止まるようにする（使えない DB では何もしない）
        await db.query("set client_connection_check_interval = 2000").catch(() => {});
        await db.query("begin");
        await db.query(`set local statement_timeout = ${maxMs}; set local lock_timeout = 15000`);
        if (!(await row("select pg_try_advisory_xact_lock(hashtext('dev-ticket'), hashtext('sql')) as ok")).ok) {
          await db.query("rollback");
          return { state: "busy" };
        }
        const before = (await row("select txid_current()::text as id")).id;
        // statement_timeout は1文ごとに数えるので、ファイル全体の時間はこちらで計る
        timer = setTimeout(() => { late = true; (db as any).connection?.stream?.destroy(); }, maxMs);
        await db.query(text);
        clearTimeout(timer);
        // 見落としで、SQL の中でトランザクションが終わっていた
        if ((await row("select pg_catalog.txid_current()::pg_catalog.text as id")).id !== before) {
          return { state: "unknown", error: RUN_TEXT.txid };
        }
        committing = true;
        const done = await db.query("commit");
        if (done.command !== "COMMIT") return { state: "failed", error: RUN_TEXT.rollback };
        return { state: "success" };
      } catch (e: any) {
        // 確定の途中で切れた。DB を止めたとき（57P・08）も、確定したかどうかは分からない
        if (committing && (!e?.severity || /^(57P|08)/.test(String(e.code)))) {
          return { state: "unknown", error: RUN_TEXT.commit };
        }
        return { state: "failed", error: late ? TIMEOUT(maxMs) : sqlErrorText(e, text, maxMs), ...(!late && isSqlFault(e) ? { bad: true } : {}) };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (e) {
    if (e instanceof SqlConnError) return { state: "failed", error: e.message };
    throw e;
  }
}

// ── トランザクションで包まずに流す（KAIZEN202612-086） ─────────

/**
 * 包まずに1文ずつ流したときの結果（中継役も同じ形で返す）。at … 何文目か（0 から）。
 * done … 先頭から何文目までが DB に残ったか（SQL の中の begin のあとで、commit の前の文は数えない）。
 * failed … DB が失敗を返した／lost … その文の途中で接続が切れた（その文が残ったかが分からない）／
 * open … 最後まで流れたが、begin のあとに commit が無いまま終わった（取り消した）
 */
export type RawRun =
  | { state: "success" }
  | { state: "busy" }
  | { state: "failed"; at: number; done: number; pg: any }
  | { state: "lost"; at: number; done: number }
  | { state: "open"; done: number };

const pgOf = (e: any) => ({ severity: e.severity, code: e.code, message: e.message, detail: e.detail, hint: e.hint, position: e.position });

/** 包まずに流す1文に使える時間が、これより短ければ流さない */
const RAW_MIN_MS = 500;

/**
 * 文を1つずつ、トランザクションで包まずに流す。begin・commit を書いた SQL は、書かれたとおりに流れる。
 * 途中の文で失敗したら、そこで止める（それより前に確定した文は残る）。
 * 文ごとの時間の上限は、残りの時間（全体で maxMs）。ほかの実行と重ならないよう、包んで流すときと同じ印（advisory lock）を取る。
 * export しているのは検証用（つないだ DB を渡して、直接呼べるようにするため）
 */
export async function runStatements(db: Client, stmts: string[], maxMs: number): Promise<RawRun> {
  // DB が返す「今トランザクションの中か」（I … 外／T … 中／E … 中で失敗した）
  let status = "I";
  (db as any).connection?.on("readyForQuery", (m: any) => { if (m?.status) status = String(m.status); });
  const until = Date.now() + maxMs;
  await db.query("set client_connection_check_interval = 2000").catch(() => {});
  await db.query("set lock_timeout = 15000");
  if (!(await db.query("select pg_try_advisory_lock(hashtext('dev-ticket'), hashtext('sql')) as ok")).rows[0].ok) return { state: "busy" };
  let done = 0, late = false;
  // 文ごとの上限で止まらなかったとき（DB が返事をしない など）の、最後の止め
  const timer = setTimeout(() => { late = true; (db as any).connection?.stream?.destroy(); }, maxMs + 3000);
  try {
    for (let i = 0; i < stmts.length; i++) {
      const left = Math.floor(until - Date.now());
      if (left < RAW_MIN_MS) {
        if (status !== "I") await db.query("rollback").catch(() => {});
        return { state: "failed", at: i, done, pg: { severity: "ERROR", code: "57014", message: "canceling statement due to statement timeout" } };
      }
      try {
        await db.query(`set statement_timeout = ${left}`);
        await db.query(stmts[i]);
      } catch (e: any) {
        if (late || !e?.severity || /^(57P|08)/.test(String(e.code))) return { state: "lost", at: i, done };
        if (status !== "I") await db.query("rollback").catch(() => {});
        return { state: "failed", at: i, done, pg: pgOf(e) };
      }
      if (status === "I") done = i + 1;
    }
    if (status !== "I") {
      await db.query("rollback").catch(() => {});
      return { state: "open", done };
    }
    return { state: "success" };
  } finally {
    clearTimeout(timer);
  }
}

/** 包まずに流した結果を、利用者に見せる文にする（中継役の結果にも使う） */
export function rawOutcome(r: RawRun, stmts: SqlStatement[], text: string, maxMs: number): SqlOutcome {
  if (r.state === "success") return { state: "success" };
  if (r.state === "busy") return { state: "busy" };
  const total = stmts.length;
  const range = (a: number, b: number) => (a === b ? `${a}文目` : `${a}〜${b}文目`);
  const head = `トランザクションで包まずに、1文ずつ流しました（全${total}文）。`;
  const kept = r.done ? `${range(1, r.done)}は DB に残っています` : "DB に残った文はありません";
  if (r.state === "open") {
    return { state: "failed", bad: true, error: `${head}SQL の中の begin のあとに commit が無いまま終わったので、begin からあとの文（${range(r.done + 1, total)}）は取り消しました。${kept}。begin に合う commit を書いてください。` };
  }
  const s = stmts[r.at];
  const line = text.slice(0, s.start + Math.max(0, s.text.search(/\S/))).split("\n").length;
  const at = `${r.at + 1}文目（${line}行目から）`;
  if (r.state === "lost") {
    return { state: "unknown", error: `${head}${at}の途中で DB との接続が切れたため、その文が DB に残ったかが分かりません。${kept}（${at}より前）。DB を見て、確かめてください。` };
  }
  const undone = r.at > r.done ? `${range(r.done + 1, r.at)}は、SQL の中の begin（とそのあと）だったので取り消されました。` : "";
  const code = String(r.pg?.code ?? "");
  const detail = code === "57014" ? `時間内（${Math.round(maxMs / 1000)}秒）に終わらなかったので、この文は取り消しました。時間のかかる SQL は、手で実行して「実行済み」の印を付けてください。`
    : code === "55P03" ? "ほかの処理がテーブルを使っているため、待ちきれずにこの文を取り消しました。少し待ってから、もう一度お試しください。"
    : sqlErrorText(r.pg, text, maxMs, s.start);
  return { state: "failed", error: `${head}${at}で失敗したので、そこで止めました。${kept}。${undone}\n${detail}`, ...(isSqlFault(r.pg) ? { bad: true } : {}) };
}

/** SQL のファイル1本を、トランザクションで包まずに1文ずつ流す（KAIZEN202612-086）。結果の決め方は rawOutcome */
export async function runSqlTextRaw(url: string, raw: string, maxMs = SQL_RUN_MAX_MS): Promise<SqlOutcome> {
  const text = raw.replace(/^\uFEFF/, "");
  const stmts = splitSql(text);
  try {
    return rawOutcome(await withDb(url, db => runStatements(db, stmts.map(s => s.text), maxMs)), stmts, text, maxMs);
  } catch (e) {
    if (e instanceof SqlConnError) return { state: "failed", error: e.message };
    throw e;
  }
}

// ── 件数を読む（KAIZEN202612-089） ─────────────────────────────
//
// 「AIで実装」の AI が、データを消す・書き換える SQL を書く前に、対象の件数を確かめるためのもの。
// 返すのは件数（数字）だけ。送られた SQL を select count(*) from (…) の形に包んで流し、行の中身は返さない。
// 書き換えられないように、①読み取り専用のトランザクションで流し、終わったら必ず取り消す（rollback）
// ②1文だけしか流せない流し方（値つきの問い合わせ＝extended の問い合わせ）で流す。
// DB のユーザーはテーブルを変えられるユーザーのままなので、②が無いと「commit; delete …」で読み取り専用から抜けられる。
// ほかの人の接続を切る関数（pg_terminate_backend など）は、これでは止まらない（チケットで受け入れると決めた危険）。

/** 件数を読む1回の時間の上限 */
export const SQL_COUNT_MAX_MS = 10_000;
/** 送ってよい SQL の長さ */
export const SQL_COUNT_TEXT_MAX = 20_000;
/** 送られた SQL を包む前後。後ろを改行から始めるのは、最後の行の -- のコメントで閉じかっこが消えないようにするため */
const COUNT_HEAD = "select pg_catalog.count(*)::pg_catalog.text as count from (\n";
const COUNT_TAIL = "\n) as dev_ticket_count";
export const COUNT_ONLY_SELECT = "読むだけの select を1つだけ送ってください（select か with で始まる文を1つ。最後の ; は無くてもかまいません）。";

/** 先頭の空白とコメントを飛ばす（select・with で始まるかを見るため） */
function skipLead(s: string): string {
  let t = s;
  for (;;) {
    t = t.replace(/^\s+/, "");
    if (t.startsWith("--")) { const i = t.indexOf("\n"); t = i < 0 ? "" : t.slice(i + 1); continue; }
    if (t.startsWith("/*")) { const i = t.indexOf("*/"); t = i < 0 ? "" : t.slice(i + 2); continue; }
    return t;
  }
}

export type CountSql = { ok: true; sql: string; wrapped: string } | { ok: false; error: string };

/** 送られた SQL を確かめて、件数の形に包む。最後の ; は取り除く。select・with で始まらなければ、理由を返す */
export function countSqlOf(raw: unknown): CountSql {
  if (typeof raw !== "string") return { ok: false, error: `sql が入っていません。${COUNT_ONLY_SELECT}` };
  const sql = raw.replace(/^\uFEFF/, "").trim().replace(/[\s;]+$/, "");
  if (!sql) return { ok: false, error: `sql が空です。${COUNT_ONLY_SELECT}` };
  if (sql.length > SQL_COUNT_TEXT_MAX) return { ok: false, error: `sql が長すぎます（${SQL_COUNT_TEXT_MAX} 文字まで）。` };
  if (!/^(select|with)\b/i.test(skipLead(sql))) return { ok: false, error: COUNT_ONLY_SELECT };
  return { ok: true, sql, wrapped: `${COUNT_HEAD}${sql}${COUNT_TAIL}` };
}

/** timeout … 時間切れ／sql … DB が SQL の失敗を返した／conn … つながらない・切れた・中継役に届かない */
export type CountOutcome = { state: "counted"; count: number } | { state: "failed"; kind: "timeout" | "sql" | "conn"; error: string };

/** 件数を読むときの失敗の文（中継役の結果にも使う）。pg … DB が返した失敗。late … こちらで時間切れにした */
export function countFailure(pg: any, sql: string, ms: number, late = false): CountOutcome {
  if (late || pg?.code === "57014") {
    return { state: "failed", kind: "timeout", error: `${Math.round(ms / 1000)}秒で終わらなかったので、取り消しました。DB は変わっていません。数える範囲を絞った select にしてください。` };
  }
  if (!pg?.severity || /^(57P|08)/.test(String(pg.code))) {
    return { state: "failed", kind: "conn", error: "途中で DB との接続が切れたので、件数を読めませんでした。DB は変わっていません。少し待ってから、もう一度お試しください。" };
  }
  // DB が返す位置は包んだ SQL の中の位置なので、送られた SQL の中の位置に直す（包んだ部分の失敗なら位置は付けない）
  const p = Number(pg.position);
  const position = p > COUNT_HEAD.length && p <= COUNT_HEAD.length + sql.length ? p - COUNT_HEAD.length : null;
  // pg の失敗は Error なので、message は ... では写らない。項目を1つずつ写す
  return { state: "failed", kind: "sql", error: sqlErrorText({ severity: pg.severity, code: pg.code, message: pg.message, detail: pg.detail, hint: pg.hint, position }, sql, ms) };
}

/** 包んだ SQL が返した件数（文字）を数字にする */
export function countValue(v: unknown): CountOutcome {
  const s = String(v ?? "");
  const n = Number(s);
  return /^\d+$/.test(s) && Number.isSafeInteger(n)
    ? { state: "counted", count: n }
    : { state: "failed", kind: "conn", error: "件数を読めませんでした。少し待ってから、もう一度お試しください。" };
}

/**
 * つないだ DB で、countSqlOf で包んだ SQL を流して、件数を返す。
 * 読み取り専用のトランザクションで流し、終わったら必ず取り消す。1文だけしか流せない流し方で流す（上の説明）。
 * ほかの実行の印（advisory lock）は取らない（SQL を流している途中でも読めるように）。
 * export しているのは検証用（つないだ DB を渡して、直接呼べるようにするため。runStatements と同じ）
 */
export async function countOn(db: Client, c: { sql: string; wrapped: string }, maxMs: number): Promise<CountOutcome> {
  let timer: ReturnType<typeof setTimeout> | undefined, late = false;
  try {
    await db.query("set client_connection_check_interval = 2000").catch(() => {});
    await db.query("begin read only");
    await db.query(`set local statement_timeout = ${maxMs}`);
    // statement_timeout で止まらなかったとき（DB が返事をしない など）の、最後の止め
    timer = setTimeout(() => { late = true; (db as any).connection?.stream?.destroy(); }, maxMs + 2000);
    // queryMode: "extended" … 1文だけしか流せない流し方。文が2つ以上あると DB が断る
    const r = await db.query({ text: c.wrapped, queryMode: "extended" } as any);
    clearTimeout(timer);
    return countValue(r.rows[0]?.count);
  } catch (e: any) {
    return countFailure(e, c.sql, maxMs, late);
  } finally {
    clearTimeout(timer);
    // 読むだけでも、必ず取り消す（接続が切れていたら、DB の側で取り消される）
    if (!late) await db.query("rollback").catch(() => {});
  }
}

/** 登録した接続文字列の DB で、件数を読む（countOn） */
export async function countSqlText(url: string, c: { sql: string; wrapped: string }, maxMs = SQL_COUNT_MAX_MS): Promise<CountOutcome> {
  try {
    return await withDb(url, db => countOn(db, c, maxMs));
  } catch (e) {
    if (e instanceof SqlConnError) return { state: "failed", kind: "conn", error: e.message };
    throw e;
  }
}

/**
 * 接続を確かめる。つないで、テーブルを変えられるユーザーかを見る。何も書き込まない。
 * 変えられないテーブルが一部だけのときは、その数を返す
 */
export async function checkSqlUrl(url: string): Promise<{ notOwned: number }> {
  return withDb(url, async db => {
    let row: any;
    try {
      await db.query("begin read only");
      await db.query(`set local statement_timeout = ${CHECK_MS}`);
      row = (await db.query(`
        select pg_is_in_recovery() as replica,
               case when to_regnamespace('public') is null then has_database_privilege(current_database(), 'CREATE')
                    else has_schema_privilege('public', 'CREATE') end as can_create,
               (select count(*)::int from pg_class c where c.relnamespace = to_regnamespace('public') and c.relkind in ('r', 'p')) as tables,
               (select count(*)::int from pg_class c where c.relnamespace = to_regnamespace('public') and c.relkind in ('r', 'p')
                  and not pg_has_role(c.relowner, 'USAGE')) as not_owned`)).rows[0];
      await db.query("rollback");
    } catch {
      throw new SqlConnError("connect", CHECK_BROKEN);
    }
    return judgeCheck({ replica: !!row.replica, canCreate: !!row.can_create, tables: Number(row.tables), notOwned: Number(row.not_owned) });
  });
}

export const CHECK_BROKEN = "DB にはつながりましたが、途中で切れたか、確かめる処理が終わりませんでした。時間をおいて、もう一度お試しください。";

/** 確かめた結果から、SQL を流せるユーザーかを決める（中継役の結果にも使う。KAIZEN202612-061） */
export function judgeCheck(row: { replica: boolean; canCreate: boolean; tables: number; notOwned: number }): { notOwned: number } {
  if (row.replica) throw new SqlConnError("permission", "読み取り専用の DB（レプリカ）です。書き込める DB の接続文字列を使ってください。");
  if (!row.canCreate || (row.tables > 0 && row.notOwned === row.tables)) {
    throw new SqlConnError("permission", "DB にはつながりましたが、このユーザーではテーブルを作ったり変えたりできません。テーブルの持ち主のユーザー（Supabase では postgres）の接続文字列を使ってください。");
  }
  return { notOwned: Number(row.notOwned) };
}
