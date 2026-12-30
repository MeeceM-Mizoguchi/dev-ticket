// KAIZEN202612-105 チケットの「手で流す SQL」（ticket_manual_sqls）を読む。
// GitHub の無料の枠が尽きて、DB に変更を当てる自動処理（マイグレーション）が始まらなかったときに、
// AI が POST /api/v1/ticket-manual-sql で送ったもの。読めるのはプロジェクトにアクセスできる人だけ（RLS）。
import { supabase, isSupabaseEnabled } from "@/lib/supabase";

export interface TicketManualSql {
  id: string;
  /** 流す先。GitHub の Environment の名前（例：staging） */
  environment: string;
  /** マージしたブランチ（例：main） */
  branch: string;
  sql: string;
  versionFrom: string | null;
  versionTo: string | null;
  verifySql: string | null;
  verifyExpect: string | null;
  runUrl: string | null;
  createdBy: string | null;
  createdAt: string;
}

/** 新しいものが先。表が無い DB（SQL を流す前）・読めないときは null（欄ごと出さない） */
export async function listTicketManualSqls(ticketId: string): Promise<TicketManualSql[] | null> {
  if (!isSupabaseEnabled || !supabase || !ticketId) return null;
  const { data, error } = await supabase.from("ticket_manual_sqls")
    .select("id, environment, branch, sql, version_from, version_to, verify_sql, verify_expect, run_url, created_by, created_at")
    .eq("ticket_id", ticketId)
    // BUG-01 並びが毎回変わらないように、id でもう1段並べる
    .order("created_at", { ascending: false }).order("id", { ascending: true })
    .limit(20);
  if (error || !data) return null;
  return (data as any[]).map(r => ({
    id: String(r.id),
    environment: String(r.environment ?? ""),
    branch: String(r.branch ?? ""),
    sql: String(r.sql ?? ""),
    versionFrom: r.version_from ?? null,
    versionTo: r.version_to ?? null,
    verifySql: r.verify_sql ?? null,
    verifyExpect: r.verify_expect ?? null,
    runUrl: r.run_url ?? null,
    createdBy: r.created_by ?? null,
    createdAt: String(r.created_at ?? ""),
  }));
}
