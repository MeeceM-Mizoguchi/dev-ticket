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

/** busy … 同じ DB に、ほかの実行がある（何もしていない） */
export type SqlOutcome = { state: "success" | "busy" } | { state: "failed" | "unknown"; error: string };

export const TIMEOUT = (ms: number) => `${Math.round(ms / 1000)}秒で終わらなかったので、取り消しました。DB は変わっていません。時間のかかる SQL は、手で実行して「実行済み」の印を付けてください。`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** 実行の結果の文（中継役の結果にも使う。KAIZEN202612-061） */
export const RUN_TEXT = {
  txid: "SQL の中でトランザクションが終わっていたため、どこまで流れたかが分かりません。DB を見て、確かめてください。",
  rollback: "DB が確定を断ったため、取り消されました。DB は変わっていません。",
  commit: "SQL は最後まで流れましたが、確定の返事が来る前に、DB との接続が切れました。DB を見て、変わっているかを確かめてください。",
};

/** DB が返した失敗の文。何行目かを付ける */
export function sqlErrorText(e: any, text: string, ms: number): string {
  // 番号（SQLSTATE）の無い失敗は、DB ではなく通信の失敗
  if (!e?.severity || /^(57P|08)/.test(String(e.code))) return "途中で DB との接続が切れました。この SQL は取り消されていて、DB は変わっていません。";
  if (e.code === "57014") return TIMEOUT(ms);
  if (e.code === "55P03") return "ほかの処理がテーブルを使っているため、待ちきれずに取り消しました。DB は変わっていません。少し待ってから、もう一度お試しください。";
  const line = Number(e.position) > 0 ? `${text.slice(0, Number(e.position)).split("\n").length}行目：` : "";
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
        return { state: "failed", error: late ? TIMEOUT(maxMs) : sqlErrorText(e, text, maxMs) };
      } finally {
        clearTimeout(timer);
      }
    });
  } catch (e) {
    if (e instanceof SqlConnError) return { state: "failed", error: e.message };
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
