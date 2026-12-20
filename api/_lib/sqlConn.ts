// ============================================================
// 登録した接続文字列で Postgres につなぐ処理（KAIZEN202612-054）。
//
// ★ 接続文字列を外に出さない ★
//   応答・ログ・エラー文に入れない。つなげなかったときは、理由の種類ごとに決めた文だけを出す。
// ・社内のアドレスや自分自身にはつながない（serverConn.ts と同じ確かめ方。確かめた IP にそのままつなぐ）
// ・TLS だけを使い、サーバーの証明書を確かめる。Supabase は独自の発行元なので、公開されている発行元の証明書を持っておく
// ============================================================
import crypto from "crypto";
import net from "net";
import tls from "tls";
import type { Client } from "pg";
import { ConnError, hostError, publicAddress } from "./serverConn.js";

/** format … 形がおかしい／address … つないではいけない／connect … つながらない／cert … 証明書／login／database … DB が無い／permission … テーブルを変えられない */
export type SqlConnErrorKind = "format" | "address" | "connect" | "cert" | "login" | "database" | "permission";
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

/** つなぐときの失敗を、決めた文にする。元の文には接続先の情報が入ることがあるので、使わない */
function connectError(e: any, t: PgTarget): SqlConnError {
  if (e instanceof SqlConnError) return e;
  const code = String(e?.code ?? ""), text = String(e?.message ?? "");
  if (e instanceof ConnError) {
    return e.kind === "address" ? new SqlConnError("address", e.message)
      : new SqlConnError("connect", `DB のサーバーが見つかりません。接続文字列のホスト名を確かめてください。${t.supabaseRef ? POOLER : ""}`);
  }
  if (code === "28P01" || code === "28000" || /tenant or user not found|password authentication failed|SCRAM/i.test(text)) {
    return new SqlConnError("login", `DB にログインできませんでした。ユーザー名とパスワードを確かめてください。${t.supabaseRef ? "パスワードは、Supabase の Database Settings で作り直せます。" : ""}`);
  }
  if (code === "3D000") return new SqlConnError("database", "接続文字列の DB の名前が見つかりません。最後の / より後ろの名前を確かめてください。");
  if (code === "53300" || /max clients|too many (clients|connections)/i.test(text)) return new SqlConnError("connect", "DB の接続の数が上限に達していて、つながりませんでした。少し待ってから、もう一度お試しください。");
  if (/does not support SSL/i.test(text)) return new SqlConnError("cert", "この DB は、暗号化した接続（TLS）を受け付けていないため、つなぎません。");
  if (/CERT|SIGNATURE|ISSUER|SELF_SIGNED|ALTNAME/.test(code)) return new SqlConnError("cert", "DB のサーバーの証明書を確かめられないため、つなぎませんでした。ホスト名が正しいかを確かめてください。");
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
    db = new PgClient({
      host: ip, port: t.port, user: t.user, password: t.password, database: t.database,
      ssl: {
        rejectUnauthorized: true, ...(net.isIP(t.host) ? {} : { servername: t.host }),
        ...(isSupabaseHost(t.host) ? { ca: [...tls.rootCertificates, SUPABASE_CA] } : {}),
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
      throw new SqlConnError("connect", "DB にはつながりましたが、途中で切れたか、確かめる処理が終わりませんでした。時間をおいて、もう一度お試しください。");
    }
    if (row.replica) throw new SqlConnError("permission", "読み取り専用の DB（レプリカ）です。書き込める DB の接続文字列を使ってください。");
    if (!row.can_create || (row.tables > 0 && row.not_owned === row.tables)) {
      throw new SqlConnError("permission", "DB にはつながりましたが、このユーザーではテーブルを作ったり変えたりできません。テーブルの持ち主のユーザー（Supabase では postgres）の接続文字列を使ってください。");
    }
    return { notOwned: Number(row.not_owned) };
  });
}
