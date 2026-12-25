// ============================================================
// 外からつなげない AWS の RDS・Aurora に、AWS の中の中継役（Lambda）を通して SQL を流す（KAIZEN202612-061）。
//
// ・中継役は、利用者が設定ファイル（CloudFormation）を自分の AWS にアップロードして作る。AWS の強い権限は Dev Ticket に預けない
// ・設定ファイルに入れるのは、DB のホスト・ポート・ネットワークの値と、署名の秘密の値だけ。DB のパスワードは入れない
// ・DB の接続文字列は Dev Ticket に暗号化して持ち、呼ぶときだけ HTTPS で渡す
// ・依頼には、秘密の値による署名と時刻と使い捨ての番号を付ける。中継役は、合わない・古い・繰り返しの依頼を断る
// ・中継役は、設定ファイルに書いたホストとポートにだけつなぐ
// ・応答・ログ・エラー文に、接続文字列・パスワード・SQL の本文・秘密の値を入れない
//
// 中継役のプログラムは relayCode.ts。SQL を流す流れは sqlConn.ts の runSqlText と同じで、結果の文も sqlConn.ts のものを使う。
// ============================================================
import crypto from "crypto";
import { RELAY_CODE } from "./relayCode.js";
import { CHECK_BROKEN, connectError, countFailure, countValue, isRdsHost, isSqlFault, judgeCheck, parseSqlUrl, rawOutcome, RUN_TEXT, sqlErrorText, SqlConnError, TIMEOUT, type CountOutcome, type PgTarget, type SqlOutcome } from "./sqlConn.js";
import { splitSql } from "./sqlScan.js";

/**
 * 中継役の設定の進み具合と、入力した値（パスワードと秘密の値は入れない。秘密の値は、別に暗号化して持つ）。
 * step … 3 設定ファイルを作った／4 AWS で作成した／5 つながった。url … 中継役の URL（AWS が出したもの。まだなら null）
 */
export interface RelaySetup {
  step: 3 | 4 | 5;
  region: string; vpcId: string; subnetIds: string[]; securityGroupId: string;
  host: string; port: number; database: string; user: string;
  url: string | null;
}
export type RelayInput = Omit<RelaySetup, "step" | "url">;
/** 呼ぶときに要るもの */
export interface RelayRef { url: string; secret: string }

const ID = (p: string) => new RegExp(`^${p}-[0-9a-f]{8}(?:[0-9a-f]{9})?$`);
const VPC_RE = ID("vpc"), SUBNET_RE = ID("subnet"), SG_RE = ID("sg");
const REGION_RE = /^[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d$/;
/** 関数の URL（https://<url-id>.lambda-url.<リージョン>.on.aws/） */
const RELAY_URL_RE = /^https:\/\/([a-z0-9]{10,64})\.lambda-url\.([a-z0-9-]+)\.on\.aws\/?$/;
const SUBNETS_MAX = 6;

/** RDS のエンドポイントに入っているリージョン */
export const regionOfHost = (host: string): string | null => /\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.rds\.amazonaws\.com(\.cn)?\.?$/i.exec(host)?.[1]?.toLowerCase() ?? null;

/** 中継役の名前（AWS の関数とスタックの名前）。接続先ごとに決まる */
export const relayNameOf = (targetId: string) => `dev-ticket-sql-${targetId.replace(/-/g, "").slice(0, 8).toLowerCase()}`;

export const newRelaySecret = () => crypto.randomBytes(32).toString("hex");

const bad = (m: string) => new SqlConnError("format", m);

/**
 * 画面で入力した値を確かめる。形が違えば、どの欄かが分かる文で止める（画面でも、欄の下に同じ確かめをしている）。
 * パスワードは、ここでは受けない（接続文字列として別に受ける）
 */
export function parseRelayInput(v: any): RelayInput {
  const host = String(v?.host ?? "").trim().toLowerCase().replace(/\.$/, "");
  if (!isRdsHost(host)) throw bad("ホスト名は、RDS の画面の「エンドポイント」（〜.rds.amazonaws.com）をそのまま入力してください。");
  const port = Number(String(v?.port ?? "").trim() || 5432);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw bad("ポートは 1〜65535 の数字です（PostgreSQL は通常 5432）。");
  const database = String(v?.database ?? "").trim();
  if (!database || database.length > 63 || /[\s/?#]/.test(database)) throw bad("DB の名前の形が正しくありません（63 文字まで。空白と / ? # は使えません）。");
  const user = String(v?.user ?? "").trim();
  if (!user || user.length > 63) throw bad("ユーザー名を入力してください（63 文字まで）。");
  const region = String(v?.region ?? "").trim().toLowerCase();
  if (!REGION_RE.test(region)) throw bad("リージョンの形が正しくありません（例：ap-northeast-1）。");
  const fromHost = regionOfHost(host);
  if (fromHost && fromHost !== region) throw bad(`リージョンが、ホスト名のリージョン（${fromHost}）と違います。DB と同じリージョンにしてください。`);
  const vpcId = String(v?.vpcId ?? "").trim().toLowerCase();
  if (!VPC_RE.test(vpcId)) throw bad("VPC の ID の形が正しくありません（例：vpc-0123456789abcdef0）。");
  const subnetIds = Array.from(new Set((Array.isArray(v?.subnetIds) ? v.subnetIds : String(v?.subnetIds ?? "").split(/[\s,、]+/))
    .map((s: unknown) => String(s).trim().toLowerCase()).filter(Boolean))) as string[];
  if (!subnetIds.length || subnetIds.length > SUBNETS_MAX || !subnetIds.every(s => SUBNET_RE.test(s))) {
    throw bad(`サブネットの ID の形が正しくありません（例：subnet-0123456789abcdef0。1〜${SUBNETS_MAX} 個）。`);
  }
  const securityGroupId = String(v?.securityGroupId ?? "").trim().toLowerCase();
  if (!SG_RE.test(securityGroupId)) throw bad("セキュリティグループの ID の形が正しくありません（例：sg-0123456789abcdef0）。");
  return { region, vpcId, subnetIds, securityGroupId, host, port, database, user };
}

/** 入力した値から、中継役に渡す接続文字列を作る（中継役は URL として読むので、記号は必ず % の形にする） */
export const relaySqlUrl = (s: Pick<RelayInput, "host" | "port" | "database" | "user">, password: string) =>
  `postgresql://${encodeURIComponent(s.user)}:${encodeURIComponent(password)}@${s.host}:${s.port}/${encodeURIComponent(s.database)}`;

/** 貼られた中継役の URL の問題。良ければ null */
export function relayUrlProblem(raw: string, region: string): string | null {
  const m = RELAY_URL_RE.exec(raw.trim());
  if (!m) return "中継役の URL の形が正しくありません。CloudFormation の「出力」の RelayUrl（https://〜.lambda-url.〜.on.aws/）を、そのまま貼ってください。";
  if (m[2] !== region) return `中継役の URL のリージョン（${m[2]}）が、DB のリージョン（${region}）と違います。DB と同じリージョンで作成した中継役の URL を貼ってください。`;
  return null;
}
export const normalizeRelayUrl = (raw: string) => raw.trim().replace(/\/?$/, "/");

/**
 * 設定ファイル（CloudFormation。JSON）を作る。
 * 作るもの … 中継役の関数・実行の役割・中継役のセキュリティグループ（DB のポートへの送信だけ）・
 *            DB のセキュリティグループに足す受信の許可（中継役からだけ）・呼び出し用の URL と、その許可・ログ（30 日）
 */
export function relayTemplate(s: RelayInput, secret: string, targetId: string): string {
  const name = relayNameOf(targetId);
  const port = s.port;
  const template = {
    AWSTemplateFormatVersion: "2010-09-09",
    Description: `Dev Ticket SQL relay for ${s.host}:${port}. Runs SQL from Dev Ticket in this VPC. No database password in this file.`,
    Resources: {
      RelaySecurityGroup: {
        Type: "AWS::EC2::SecurityGroup",
        Properties: {
          GroupDescription: "Dev Ticket SQL relay: outbound to the database port only",
          VpcId: s.vpcId,
          SecurityGroupEgress: [{ IpProtocol: "tcp", FromPort: port, ToPort: port, DestinationSecurityGroupId: s.securityGroupId, Description: "Dev Ticket SQL relay to the database" }],
          Tags: [{ Key: "Name", Value: name }],
        },
      },
      DatabaseIngress: {
        Type: "AWS::EC2::SecurityGroupIngress",
        Properties: {
          GroupId: s.securityGroupId, IpProtocol: "tcp", FromPort: port, ToPort: port,
          SourceSecurityGroupId: { Ref: "RelaySecurityGroup" }, Description: "Dev Ticket SQL relay",
        },
      },
      RelayRole: {
        Type: "AWS::IAM::Role",
        Properties: {
          AssumeRolePolicyDocument: { Version: "2012-10-17", Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }] },
          ManagedPolicyArns: [{ "Fn::Sub": "arn:${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole" }],
        },
      },
      RelayLogGroup: { Type: "AWS::Logs::LogGroup", Properties: { LogGroupName: `/aws/lambda/${name}`, RetentionInDays: 30 } },
      RelayFunction: {
        Type: "AWS::Lambda::Function",
        DependsOn: "RelayLogGroup",
        Properties: {
          FunctionName: name,
          Description: "Dev Ticket SQL relay (KAIZEN202612-061)",
          Runtime: "nodejs24.x",
          Handler: "index.handler",
          Code: { ZipFile: RELAY_CODE },
          Role: { "Fn::GetAtt": ["RelayRole", "Arn"] },
          Timeout: 60,
          MemorySize: 256,
          VpcConfig: { SecurityGroupIds: [{ Ref: "RelaySecurityGroup" }], SubnetIds: s.subnetIds },
          Environment: { Variables: { DB_HOST: s.host, DB_PORT: String(port), RELAY_SECRET: secret, NODE_EXTRA_CA_CERTS: "/var/runtime/ca-cert.pem" } },
        },
      },
      RelayUrl: { Type: "AWS::Lambda::Url", Properties: { AuthType: "NONE", TargetFunctionArn: { Ref: "RelayFunction" } } },
      // 認証なし（NONE）の URL には、2つの許可が要る（AWS の説明。2025年10月から InvokeFunction も要る）。中を通すかは、中継役が署名で決める
      RelayUrlPermission: {
        Type: "AWS::Lambda::Permission",
        Properties: { Action: "lambda:InvokeFunctionUrl", FunctionName: { Ref: "RelayFunction" }, Principal: "*", FunctionUrlAuthType: "NONE" },
      },
      RelayInvokePermission: {
        Type: "AWS::Lambda::Permission",
        Properties: { Action: "lambda:InvokeFunction", FunctionName: { Ref: "RelayFunction" }, Principal: "*", InvokedViaFunctionUrl: true },
      },
    },
    Outputs: {
      RelayUrl: { Description: "Paste this URL into Dev Ticket", Value: { "Fn::GetAtt": ["RelayUrl", "FunctionUrl"] } },
    },
  };
  return `${JSON.stringify(template, null, 2)}\n`;
}

// ── 中継役を呼ぶ ──────────────────────────────────────────────

type Answer = { status: number; body: any } | { lost: "unreached" | "noAnswer" };

const RELAY_TEXT = {
  unreached: "中継役に届きませんでした。中継役の URL（CloudFormation の「出力」の RelayUrl）が正しいかを確かめてください。",
  rejected: "中継役が、署名が合わないとして依頼を断りました。この接続先の画面で作った設定ファイルの中継役の URL かを確かめてください。設定ファイルを作り直したときは、AWS の CloudFormation で、スタックを新しいファイルで更新してください。",
  host: "中継役は、設定ファイルに書いた DB のホストとポートにだけつなぎます。ホスト名・ポートを変えたときは、設定ファイルを作り直し、AWS の CloudFormation で、スタックを新しいファイルで更新してください。",
  forbidden: "中継役の URL に届きましたが、AWS が呼び出しを断りました。CloudFormation のスタックの作成が「CREATE_COMPLETE」になっているか、URL が「出力」の RelayUrl と同じかを確かめてください。",
  busy: "中継役の呼び出しが、AWS の上限に達しました。少し待ってから、もう一度お試しください。",
  broken: (name: string) => `中継役が途中で止まりました。AWS の Lambda の画面で、関数「${name}」の「モニタリング」の「CloudWatch のログを表示」を確かめてください。`,
  noAnswer: "中継役から返事がありませんでした。時間をおいて、もう一度お試しください。",
  old: "中継役が依頼を読めませんでした。設定ファイルを作り直し、AWS の CloudFormation で、スタックを新しいファイルで更新してください。",
  oldRaw: "この SQL は、トランザクションで包まずに流す必要がありますが、中継役がその流し方に対応していません（2026年12月25日より前に作った中継役）。接続先の画面で設定ファイルを作り直し、AWS の CloudFormation で、スタックを新しいファイルで更新してください。",
  oldCount: "中継役が、件数を読む命令に対応していません（2026年12月26日より前に作った中継役）。接続先の画面で設定ファイルを作り直し、AWS の CloudFormation で、スタックを新しいファイルで更新してください。件数は読んでいません。",
  runUnknown: "中継役の返事が途中で切れたため、SQL が DB に残ったかが分かりません。DB を見て、変わっているかを確かめてください。",
};

async function post(ref: RelayRef, payload: unknown, timeoutMs: number): Promise<Answer> {
  const raw = JSON.stringify(payload);
  const time = String(Date.now()), nonce = crypto.randomBytes(16).toString("hex");
  const sign = crypto.createHmac("sha256", ref.secret).update(`${time}.${nonce}.${raw}`).digest("hex");
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    // 形を確かめた URL にだけ送る（社内のアドレスには送らない）
    if (!RELAY_URL_RE.test(ref.url)) return { lost: "unreached" };
    const res = await fetch(ref.url, {
      method: "POST", body: raw, signal: ac.signal, redirect: "error",
      headers: { "content-type": "application/json", "x-dt-time": time, "x-dt-nonce": nonce, "x-dt-sign": sign },
    });
    const text = await res.text();
    let body: any = null;
    try { body = JSON.parse(text); } catch { /* AWS の失敗の返事は JSON でないことがある */ }
    return { status: res.status, body };
  } catch (e: any) {
    // 送る前に失敗した（名前が引けない・断られた・証明書）なら、SQL は流れていない
    const code = String(e?.cause?.code ?? e?.code ?? "");
    if (!ac.signal.aborted && /ENOTFOUND|EAI_AGAIN|ECONNREFUSED|CERT|ERR_TLS|UNABLE_TO|SELF_SIGNED/.test(code)) return { lost: "unreached" };
    return { lost: "noAnswer" };
  } finally {
    clearTimeout(timer);
  }
}

/** 中継役が断った・止まったときの失敗。answered … 中継役が中身を受け取って、返事をした */
function relayFailure(a: Answer, name: string): SqlConnError | null {
  if ("lost" in a) return new SqlConnError("relay", a.lost === "unreached" ? RELAY_TEXT.unreached : RELAY_TEXT.noAnswer);
  if (a.status === 200) return null;
  if (a.status === 401) return new SqlConnError("relay", RELAY_TEXT.rejected);
  if (a.status === 403 && a.body?.state === "host") return new SqlConnError("relay", RELAY_TEXT.host);
  if (a.status === 403 || a.status === 404) return new SqlConnError("relay", RELAY_TEXT.forbidden);
  if (a.status === 429) return new SqlConnError("relay", RELAY_TEXT.busy);
  if (a.status === 400) return new SqlConnError("relay", RELAY_TEXT.old);
  return new SqlConnError("relay", RELAY_TEXT.broken(name));
}

/** つないで、テーブルを変えられるユーザーかを見る（checkSqlUrl と同じ）。中継役が見つからない・断ったときは relay の失敗 */
export async function relayCheck(ref: RelayRef, name: string, url: string): Promise<{ notOwned: number }> {
  const t = parseSqlUrl(url);
  const a = await post(ref, { op: "check", url: relaySqlUrl(t, t.password) }, 40_000);
  const failed = relayFailure(a, name);
  if (failed) throw failed;
  const body = (a as { body: any }).body;
  if (body?.state === "connect") throw connectError(body.err ?? {}, t, true);
  if (body?.state === "checked" && body.row) {
    return judgeCheck({ replica: !!body.row.replica, canCreate: !!body.row.canCreate, tables: Number(body.row.tables), notOwned: Number(body.row.notOwned) });
  }
  if (body?.state === "broken") throw new SqlConnError("connect", CHECK_BROKEN);
  throw new SqlConnError("relay", RELAY_TEXT.old);
}

/**
 * SQL のファイル1本を、中継役に流してもらう（runSqlText と同じ結果を返す）。
 * 中継役が中身を受け取ったあとに返事が切れたときは、DB に残ったかが分からない（unknown）
 */
export async function relayRun(ref: RelayRef, name: string, url: string, raw: string, maxMs: number): Promise<SqlOutcome> {
  let t: PgTarget;
  try { t = parseSqlUrl(url); } catch (e) { return { state: "failed", error: (e as Error).message }; }
  const text = raw.replace(/^\uFEFF/, "");
  // 中継役の中で、つなぐ時間（10 秒）と SQL の時間のあとに返事が来る
  const a = await post(ref, { op: "run", url: relaySqlUrl(t, t.password), sql: text, maxMs }, maxMs + 12_000);
  if ("lost" in a) return a.lost === "unreached" ? { state: "failed", error: RELAY_TEXT.unreached } : { state: "unknown", error: RELAY_TEXT.runUnknown };
  // 中継役が止まった（5xx）ときは、SQL の途中だったかもしれない
  if (a.status >= 500) return { state: "unknown", error: `${RELAY_TEXT.runUnknown}${RELAY_TEXT.broken(name)}` };
  const failed = relayFailure(a, name);
  if (failed) return { state: "failed", error: `${failed.message}この SQL は流れていません。` };
  const b = a.body ?? {};
  switch (b.state) {
    case "success": return { state: "success" };
    case "busy": return { state: "busy" };
    case "connect": return { state: "failed", error: connectError(b.err ?? {}, t, true).message };
    case "unknown": return { state: "unknown", error: b.why === "txid" ? RUN_TEXT.txid : RUN_TEXT.commit };
    case "failed":
      if (b.why === "late") return { state: "failed", error: TIMEOUT(maxMs) };
      if (b.why === "rollback") return { state: "failed", error: RUN_TEXT.rollback };
      return { state: "failed", error: sqlErrorText(b.pg ?? {}, text, maxMs), ...(isSqlFault(b.pg) ? { bad: true } : {}) };
    default: return { state: "unknown", error: RELAY_TEXT.runUnknown };
  }
}

/**
 * SQL のファイル1本を、中継役に、トランザクションで包まずに1文ずつ流してもらう（runSqlTextRaw と同じ結果を返す。KAIZEN202612-086）。
 * 文に分けるのは Dev Ticket の側。この流し方を知らない古い中継役は、依頼を読めずに断る（何も流れない）
 */
export async function relayRunRaw(ref: RelayRef, name: string, url: string, raw: string, maxMs: number): Promise<SqlOutcome> {
  let t: PgTarget;
  try { t = parseSqlUrl(url); } catch (e) { return { state: "failed", error: (e as Error).message }; }
  const text = raw.replace(/^\uFEFF/, "");
  const stmts = splitSql(text);
  const a = await post(ref, { op: "raw", url: relaySqlUrl(t, t.password), sqls: stmts.map(s => s.text), maxMs }, maxMs + 15_000);
  if ("lost" in a) return a.lost === "unreached" ? { state: "failed", error: RELAY_TEXT.unreached } : { state: "unknown", error: RELAY_TEXT.runUnknown };
  if (a.status >= 500) return { state: "unknown", error: `${RELAY_TEXT.runUnknown}${RELAY_TEXT.broken(name)}` };
  if (a.status === 400) return { state: "failed", error: `${RELAY_TEXT.oldRaw}この SQL は流れていません。` };
  const failed = relayFailure(a, name);
  if (failed) return { state: "failed", error: `${failed.message}この SQL は流れていません。` };
  const b = a.body ?? {};
  if (b.state === "connect") return { state: "failed", error: connectError(b.err ?? {}, t, true).message };
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) <= stmts.length;
  const at = (n: unknown) => Number.isInteger(n) && (n as number) >= 0 && (n as number) < stmts.length;
  switch (b.state) {
    case "success": return { state: "success" };
    case "busy": return { state: "busy" };
    case "open": if (ok(b.done)) return rawOutcome({ state: "open", done: b.done }, stmts, text, maxMs); break;
    case "lost": if (at(b.at) && ok(b.done)) return rawOutcome({ state: "lost", at: b.at, done: b.done }, stmts, text, maxMs); break;
    case "failed": if (at(b.at) && ok(b.done)) return rawOutcome({ state: "failed", at: b.at, done: b.done, pg: b.pg ?? {} }, stmts, text, maxMs); break;
  }
  return { state: "unknown", error: RELAY_TEXT.runUnknown };
}

/**
 * 件数を読む（countSqlText と同じ結果を返す。KAIZEN202612-089）。包んだ SQL を、中継役が読み取り専用・1文だけで流し、必ず取り消す。
 * この命令を知らない古い中継役は、依頼を読めずに断る（何も流れない）
 */
export async function relayCount(ref: RelayRef, name: string, url: string, c: { sql: string; wrapped: string }, maxMs: number): Promise<CountOutcome> {
  let t: PgTarget;
  try { t = parseSqlUrl(url); } catch (e) { return { state: "failed", kind: "conn", error: (e as Error).message }; }
  const a = await post(ref, { op: "count", url: relaySqlUrl(t, t.password), sql: c.wrapped, maxMs }, maxMs + 16_000);
  if ("lost" in a) return { state: "failed", kind: "conn", error: a.lost === "unreached" ? RELAY_TEXT.unreached : RELAY_TEXT.noAnswer };
  if (a.status === 400) return { state: "failed", kind: "conn", error: RELAY_TEXT.oldCount };
  const failed = relayFailure(a, name);
  if (failed) return { state: "failed", kind: "conn", error: failed.message };
  const b = a.body ?? {};
  switch (b.state) {
    case "counted": return countValue(b.count);
    case "connect": return { state: "failed", kind: "conn", error: connectError(b.err ?? {}, t, true).message };
    case "failed":
      if (b.why === "late") return countFailure(null, c.sql, maxMs, true);
      if (b.why === "lost") return countFailure(null, c.sql, maxMs);
      return countFailure(b.pg ?? {}, c.sql, maxMs);
    default: return { state: "failed", kind: "conn", error: RELAY_TEXT.old };
  }
}
