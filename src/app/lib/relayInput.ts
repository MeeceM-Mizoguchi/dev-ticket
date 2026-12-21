// 中継役（AWS の中の Lambda）を通して SQL を流す接続先の、入力の確かめと案内（KAIZEN202612-061）。
// サーバー（api/_lib/sqlRelay.ts の parseRelayInput・relayUrlProblem）と同じ決まりで、欄ごとに理由を出す。
import type { FlowRelay, FlowRelayInput } from "./githubFlow";

export type RelayField = keyof FlowRelayInput | "password";
export type RelayForm = FlowRelayInput & { password: string };

const ID = (p: string) => new RegExp(`^${p}-[0-9a-f]{8}(?:[0-9a-f]{9})?$`);
const VPC_RE = ID("vpc"), SUBNET_RE = ID("subnet"), SG_RE = ID("sg");
const REGION_RE = /^[a-z]{2}(?:-gov|-iso[a-z]?)?-[a-z]+-\d$/;
const RDS_RE = /\.rds\.amazonaws\.com(\.cn)?\.?$/i;
const RELAY_URL_RE = /^https:\/\/([a-z0-9]{10,64})\.lambda-url\.([a-z0-9-]+)\.on\.aws\/?$/;
export const SUBNETS_MAX = 6;

/** RDS のエンドポイントに入っているリージョン */
export const regionOfHost = (host: string): string | null => /\.([a-z]{2}(?:-gov)?-[a-z]+-\d)\.rds\.amazonaws\.com(\.cn)?\.?$/i.exec(host.trim())?.[1]?.toLowerCase() ?? null;
export const subnetsOf = (raw: string) => Array.from(new Set(raw.split(/[\s,、]+/).map(s => s.trim().toLowerCase()).filter(Boolean)));

/** 入力の欄と、AWS の画面のどこで見られるか（手順1の案内と、欄の下の説明に使う） */
export const RELAY_FIELDS: { key: RelayField; label: string; placeholder: string; where: string }[] = [
  { key: "host", label: "ホスト名（エンドポイント）", placeholder: "mydb.abcdefghijkl.ap-northeast-1.rds.amazonaws.com",
    where: "RDS の「データベース」で DB を選び、「接続とセキュリティ」タブの「エンドポイント」。Aurora は、クラスターを選び、種類が「書き込み」のエンドポイント。" },
  { key: "port", label: "ポート", placeholder: "5432", where: "同じ「接続とセキュリティ」タブの「ポート」（PostgreSQL は通常 5432）。" },
  { key: "database", label: "DB の名前", placeholder: "postgres", where: "「設定」タブの「DB 名」（Aurora はクラスターの「設定」タブ）。空欄のときは postgres。" },
  { key: "user", label: "ユーザー名", placeholder: "postgres", where: "「設定」タブの「マスターユーザー名」。テーブルを作ったり変えたりできるユーザーにしてください。" },
  { key: "password", label: "パスワード", placeholder: "", where: "DB を作ったときに決めたパスワード（RDS の「変更」で設定し直せます）。Secrets Manager で管理しているときは、そのシークレットの「シークレットの値を取得する」で見られます。" },
  { key: "region", label: "リージョン", placeholder: "ap-northeast-1", where: "AWS の画面の右上のリージョン（例：アジアパシフィック (東京) は ap-northeast-1）。ホスト名を入れると、自動で入ります。" },
  { key: "vpcId", label: "VPC", placeholder: "vpc-0123456789abcdef0", where: "「接続とセキュリティ」タブの「VPC」。" },
  { key: "subnetIds", label: "サブネット", placeholder: "subnet-0123456789abcdef0, subnet-0fedcba9876543210",
    where: "「接続とセキュリティ」タブの「サブネットグループ」を押して出る「サブネット」（subnet-〜）。DB と同じ VPC のものを、カンマで区切って 2 つ以上入れるのがおすすめです。" },
  { key: "securityGroupId", label: "DB のセキュリティグループ", placeholder: "sg-0123456789abcdef0", where: "「接続とセキュリティ」タブの「VPC セキュリティグループ」（sg-〜）。" },
];

/** 欄ごとの問題。tried … 「設定ファイルを作る」を押した（空の欄にも理由を出す）。needPassword … 新しく登録するとき */
export function relayInputProblems(v: RelayForm, tried: boolean, needPassword: boolean): Partial<Record<RelayField, string>> {
  const out: Partial<Record<RelayField, string>> = {};
  const empty = (k: RelayField) => !String(v[k] ?? "").trim();
  const need = (k: RelayField, text = "入力してください。") => { if (tried && empty(k)) out[k] = text; };
  const host = v.host.trim();
  if (host && !RDS_RE.test(host)) out.host = "RDS の画面の「エンドポイント」（〜.rds.amazonaws.com）を、そのまま入れてください。";
  need("host");
  const port = v.port.trim();
  if (port && (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535)) out.port = "1〜65535 の数字です（PostgreSQL は通常 5432）。";
  const db = v.database.trim();
  if (db && (db.length > 63 || /[\s/?#]/.test(db))) out.database = "63 文字まで。空白と / ? # は使えません。";
  need("database");
  if (v.user.trim().length > 63) out.user = "63 文字までです。";
  need("user");
  if (needPassword) need("password", "DB のパスワードを入力してください。");
  const region = v.region.trim().toLowerCase(), fromHost = regionOfHost(host);
  if (region && !REGION_RE.test(region)) out.region = "形が正しくありません（例：ap-northeast-1）。";
  else if (region && fromHost && fromHost !== region) out.region = `ホスト名のリージョン（${fromHost}）と違います。DB と同じリージョンにしてください。`;
  need("region");
  if (v.vpcId.trim() && !VPC_RE.test(v.vpcId.trim().toLowerCase())) out.vpcId = "形が正しくありません（例：vpc-0123456789abcdef0）。";
  need("vpcId");
  const subnets = subnetsOf(v.subnetIds);
  if (subnets.length > SUBNETS_MAX) out.subnetIds = `${SUBNETS_MAX} 個までです。`;
  else if (subnets.some(s => !SUBNET_RE.test(s))) out.subnetIds = `形が正しくないものがあります：${subnets.filter(s => !SUBNET_RE.test(s)).join("、")}（例：subnet-0123456789abcdef0）`;
  need("subnetIds");
  if (v.securityGroupId.trim() && !SG_RE.test(v.securityGroupId.trim().toLowerCase())) out.securityGroupId = "形が正しくありません（例：sg-0123456789abcdef0）。";
  need("securityGroupId");
  return out;
}

/** 貼られた中継役の URL の問題。良ければ null */
export function relayUrlProblem(raw: string, region: string): string | null {
  const m = RELAY_URL_RE.exec(raw.trim());
  if (!m) return "形が正しくありません。CloudFormation の「出力」の RelayUrl（https://〜.lambda-url.〜.on.aws/）を、そのまま貼ってください。";
  if (m[2] !== region) return `リージョン（${m[2]}）が、DB のリージョン（${region}）と違います。DB と同じリージョンで作成した中継役の URL を貼ってください。`;
  return null;
}

/** 登録してある中継役の値から、入力欄の初めの値を作る（パスワードは返らないので空） */
export const relayFormOf = (r: FlowRelay | null | undefined): RelayForm => ({
  host: r?.host ?? "", port: r ? String(r.port) : "5432", database: r?.database ?? "postgres", user: r?.user ?? "",
  region: r?.region ?? "", vpcId: r?.vpcId ?? "", subnetIds: r?.subnetIds.join(", ") ?? "", securityGroupId: r?.securityGroupId ?? "", password: "",
});
