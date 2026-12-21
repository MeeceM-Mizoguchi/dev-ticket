// DB の種類ごとの、接続文字列の見つけ方の案内と、入力の形の確かめ（KAIZEN202612-060）。
// 形の確かめは、押す前に欄の下へ出すためのもの。最後の確かめはサーバー（api/_lib/sqlConn.ts）が行う。
import type { DbKind } from "@/app/lib/githubFlow";

export const DB_KINDS: DbKind[] = ["supabase", "aws", "other"];

/** 種類ごとの、どこで見つけるかの案内と、入力の例 */
export const DB_KIND_GUIDE: Record<DbKind, { where: string; example: string }> = {
  supabase: {
    where: "Supabase の画面の上の「Connect」を押して出る「Session pooler」の接続文字列を貼り、[YOUR-PASSWORD] を DB のパスワードに置き換えてください。「Direct connection」は IPv6 だけなので、つながらないことがあります。",
    example: "postgresql://postgres.abcdefghijklmnop:パスワード@aws-0-ap-northeast-1.pooler.supabase.com:5432/postgres",
  },
  aws: {
    where: "AWS のコンソールの「RDS」→「データベース」で DB を開き、「接続とセキュリティ」の「エンドポイント」と「ポート」を使います。Aurora は、クラスターの「書き込み」のエンドポイントを使ってください。ユーザー名とパスワードは、DB を作ったときのマスターユーザーのものです（ユーザー名は「設定」で確かめられます）。",
    example: "postgresql://postgres:パスワード@mydb.abcdefghijkl.ap-northeast-1.rds.amazonaws.com:5432/postgres",
  },
  other: {
    where: "DB の管理画面や、契約しているサービスの画面にある、postgresql:// で始まる接続文字列を貼ってください。暗号化した接続（TLS）を受け付ける DB にだけつなぎます。",
    example: "postgresql://ユーザー名:パスワード@db.example.com:5432/DB名",
  },
};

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
