// DB の種類ごとの、接続文字列の見つけ方の案内と、入力の形の確かめ（KAIZEN202612-060）。
// 種類ごとの番号つきの手順と、項目ごとの欄から接続文字列を組み立てる処理（KAIZEN202612-062）。
// 形の確かめは、押す前に欄の下へ出すためのもの。最後の確かめはサーバー（api/_lib/sqlConn.ts）が行う。
import type { DbKind } from "@/app/lib/githubFlow";

export const DB_KINDS: DbKind[] = ["supabase", "aws", "other"];

/** 番号つきの手順の1つ（最後の手順は、画面で入力の欄を付ける） */
export interface DbGuideStep { title: string; text?: string }

/**
 * 種類ごとの、番号つきの手順と、開くボタン（KAIZEN202612-062）。
 * open … 手順①の［〜を開く ↗］。request … 権限が無いときに管理者へ送る依頼文
 */
export const DB_KIND_GUIDE: Record<DbKind, { steps: DbGuideStep[]; open?: { label: string; url: string }; request?: string; example: string }> = {
  supabase: {
    open: { label: "Supabase を開く", url: "https://supabase.com/dashboard/projects" },
    request: `Supabase の管理者の方へ

Dev Ticket から DB に SQL を流すため、DB の接続文字列とパスワードを教えていただけますか。

1. https://supabase.com/dashboard/projects で、対象のプロジェクトを開く
2. 画面の上の「Connect」を押し、「Session pooler」の接続文字列（URI）をコピーする（Direct connection ではなく Session pooler）
3. DB のパスワード（プロジェクトを作ったときに決めたもの）を用意する
4. 接続文字列とパスワードを、Dev Ticket のプロジェクトの「設定」＞「インフラ」の「DB を登録する」に入れる

パスワードはチャットやメールに貼らないでください。`,
    steps: [
      { title: "Supabase で、プロジェクトを開く" },
      { title: "画面の上の「Connect」を押し、「Session pooler」の接続文字列（URI）をコピーする", text: "「Direct connection」は使わないでください（IPv6 だけなので、つながらないことがあります）。" },
      { title: "DB のパスワードを用意する", text: "プロジェクトを作ったときに決めたパスワードです。忘れたときは、Supabase の「Project Settings」＞「Database」の「Reset database password」で決め直せます。決め直すと、今そのパスワードでつないでいるアプリもつながらなくなるので、アプリの設定も一緒に変えてください。" },
      { title: "「接続文字列」と「パスワード」の欄に入れて、接続を確かめる" },
    ],
    example: "postgresql://postgres.abcdefghijklmnop:[YOUR-PASSWORD]@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres",
  },
  aws: {
    open: { label: "RDS を開く", url: "https://console.aws.amazon.com/rds/home#databases:" },
    request: `AWS の管理者の方へ

Dev Ticket から RDS（Aurora）の DB に SQL を流すため、次の値を教えていただけますか。

1. AWS のコンソールで「RDS」→「データベース」を開き、対象の DB を選ぶ
2. 「接続とセキュリティ」の「エンドポイント」と「ポート」（Aurora はクラスターの「書き込み」のエンドポイント）
3. 「設定」の「マスターユーザー名」と、そのパスワード
4. DB 名（初めは postgres）

パスワードはチャットやメールに貼らず、Dev Ticket のプロジェクトの「設定」＞「インフラ」の「DB を登録する」に直接入れてください。`,
    steps: [
      { title: "AWS のコンソールで、RDS を開く" },
      { title: "DB を選び、「接続とセキュリティ」のエンドポイントとポートをコピーする", text: "Aurora は、クラスターの「書き込み」のエンドポイントを使ってください。" },
      { title: "ユーザー名とパスワードを用意する", text: "ユーザー名は、DB の「設定」の「マスターユーザー名」です。パスワードは、DB を作ったときに決めたものです。" },
      { title: "「エンドポイント」「ポート」「ユーザー名」「パスワード」「DB名」の欄に入れて、接続を確かめる", text: "ポートは初めは 5432、DB名は初めは postgres です。" },
    ],
    example: "postgresql://postgres:パスワード@mydb.abcdefghijkl.ap-northeast-1.rds.amazonaws.com:5432/postgres",
  },
  other: {
    steps: [
      { title: "接続文字列を貼って、接続を確かめる", text: "DB の管理画面や、契約しているサービスの画面にある、postgresql:// で始まる接続文字列を貼ってください。暗号化した接続（TLS）を受け付ける DB にだけつなぎます。" },
    ],
    example: "postgresql://ユーザー名:パスワード@db.example.com:5432/DB名",
  },
};

const PLACEHOLDER = /\[YOUR-PASSWORD\]/i;
const enc = (s: string) => encodeURIComponent(s);

/** Supabase の入力。接続文字列は [YOUR-PASSWORD] の入ったままでよい */
export interface SupabaseInput { url: string; password: string }
/** AWS（直接つなぐ）の入力 */
export interface AwsInput { host: string; port: string; user: string; password: string; database: string }
export const AWS_DEFAULT: AwsInput = { host: "", port: "5432", user: "", password: "", database: "postgres" };

/** 組み立てた接続文字列。missing … 欄が空（入力の途中なので、欄の下には出さず、ボタンの近くにだけ出す） */
export interface BuiltUrl { url: string; problem: string | null; missing?: boolean }

/** 入力が何か入っているか（編集で、空のままなら登録してある接続文字列のまま） */
export const supabaseTouched = (v: SupabaseInput) => !!(v.url.trim() || v.password);
export const awsTouched = (v: AwsInput) => !!(v.host.trim() || v.user.trim() || v.password);

/**
 * Supabase の欄から接続文字列を組み立てる。[YOUR-PASSWORD] をパスワードで置き換える。
 * [YOUR-PASSWORD] が無く、パスワードを入れたときは、接続文字列のパスワードを入れ替える
 */
export function buildSupabaseUrl(v: SupabaseInput): BuiltUrl {
  const text = v.url.trim();
  if (!text) return { url: "", problem: "接続文字列を入れてください。", missing: true };
  if (PLACEHOLDER.test(text)) {
    if (!v.password) return { url: "", problem: "パスワードを入力してください。", missing: true };
    const url = text.replace(PLACEHOLDER, enc(v.password));
    return { url, problem: sqlUrlProblem("supabase", url) };
  }
  let url = text;
  if (v.password) {
    const m = /^(postgres(?:ql)?:\/\/)([\s\S]*)@([^@]*)$/i.exec(text);
    if (m) url = `${m[1]}${m[2].split(":")[0]}:${enc(v.password)}@${m[3]}`;
  }
  return { url, problem: sqlUrlProblem("supabase", url) };
}

/** AWS の欄から、postgresql://ユーザー名:パスワード@エンドポイント:ポート/DB名 を組み立てる */
export function buildAwsUrl(v: AwsInput): BuiltUrl {
  const host = v.host.trim().replace(/^[a-z]+:\/\//i, "").replace(/\/+$/, "");
  const port = v.port.trim(), user = v.user.trim(), database = v.database.trim();
  if (!host) return { url: "", problem: "エンドポイントを入力してください。", missing: true };
  if (!/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) return { url: "", problem: "ポートは 1〜65535 の数字を入れてください（初めは 5432）。" };
  if (!user) return { url: "", problem: "ユーザー名を入力してください。", missing: true };
  if (!v.password) return { url: "", problem: "パスワードを入力してください。", missing: true };
  if (!database) return { url: "", problem: "DB名を入力してください（初めは postgres）。", missing: true };
  const url = `postgresql://${enc(user)}:${enc(v.password)}@${host}:${port}/${enc(database)}`;
  return { url, problem: sqlUrlProblem("aws", url) };
}

/**
 * 接続文字列の形が違うときの理由。合っていれば null。
 * パスワードに @ や / が入っていても読めるように、最後の @ で分ける（サーバーと同じ）
 */
export function sqlUrlProblem(kind: DbKind | null, raw: string): string | null {
  const text = raw.trim();
  if (!text) return "接続文字列を入力してください。";
  if (!/^postgres(ql)?:\/\//i.test(text)) return "postgresql:// で始まる形で入力してください（今の入力は、postgresql:// で始まっていません）。";
  const rest = text.replace(/^postgres(ql)?:\/\//i, "");
  const at = rest.lastIndexOf("@");
  if (at < 0) return "「ユーザー名:パスワード@ホスト」の @ がありません。postgresql://ユーザー名:パスワード@ホスト:5432/DB名 の形で入力してください。";
  const cred = rest.slice(0, at), place = rest.slice(at + 1);
  if (!cred.includes(":") || cred.endsWith(":")) return "パスワードが入っていません。@ の前を「ユーザー名:パスワード」の形にしてください。";
  if (/\[YOUR-PASSWORD\]/i.test(cred)) return "[YOUR-PASSWORD] の所を、DB のパスワードに置き換えてください。";
  const m = /^(\[[0-9a-f:.]+\]|[^:/?#,\s]+)(?::(\d{1,5}))?\/([^/?#\s]+)/i.exec(place);
  if (!m) {
    if (!place.includes("/")) return "最後の / と DB の名前がありません。ホストのあとに :5432/postgres のように付けてください。";
    return "@ より後ろの「ホスト:ポート/DB名」の形が正しくありません。";
  }
  const host = m[1].toLowerCase();
  if (kind === "supabase" && !/\.supabase\.(co|com|net)$/.test(host)) {
    return "種類に「Supabase」を選んでいますが、ホスト名が Supabase のもの（〜.pooler.supabase.com など）ではありません。";
  }
  if (kind === "aws" && !/\.rds\.amazonaws\.com(\.cn)?$/.test(host)) {
    return "種類に「AWS（RDS・Aurora）」を選んでいますが、ホスト名が「〜.rds.amazonaws.com」ではありません。RDS の「エンドポイント」をそのまま使ってください。";
  }
  return null;
}
