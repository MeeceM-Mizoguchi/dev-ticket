// KAIZEN202612-097 「AIで実装」で手順をコピーしたときの条件を、チケットごとに残す（ai_implement_conditions）。
// コメントの「⋯」の「この返信で実装を続ける」は、ここに残した条件で続きの手順書を作る。
//
// ・同じチケットでコピーし直したら上書きする（チケットごとに最新の1行）
// ・まとめてコピーしたときは、選んだチケットのそれぞれに同じ条件を残す
// ・APIキーは id だけを残す（平文は残さない）。続けるときに、そのキーをもう一度復号して手順書に入れる
// ・表が無い DB（SQL を当てる前）では、保存は何もせず、読み込みは「残っていない」として扱う

import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import type { ImplementDeploy, ImplementFlow, ImplementSelection, ImplementSql } from "@/app/lib/apiImplementPrompt";

/** 残す条件（condition 列の JSON） */
export interface ImplementConditions {
  /** どこまでやるか（6つの手順）と、最後に進めるステータス */
  selection: ImplementSelection;
  /** クローズ後に動作確認する（KAIZEN202612-017） */
  operationCheck: boolean;
  /** 反映するリポジトリ（"owner/name"）。未接続なら null */
  repo: string | null;
  /** そのリポジトリの既定ブランチ */
  defaultBranch: string | null;
  /** 入れ先と開発ブランチ（新しく作るか・既にあるものか）。ブランチを作らなかった・入れ先を選ばないリポジトリなら null */
  flow: ImplementFlow | null;
  /** SQLも自動で実行する。null なら手で実行する手順 */
  sql: ImplementSql | null;
  /** 入れ先の環境のデプロイの仕方 */
  deploy: ImplementDeploy | null;
}

export interface SavedImplementConditions {
  ticketId: string;
  wbs: string;
  condition: ImplementConditions;
  apiKeyId: string | null;
  copiedBy: string | null;
  copiedAt: string;
}

const missingTable = (e: { code?: string; message?: string }) =>
  e.code === "42P01" || e.code === "PGRST205" || e.code === "PGRST204" || /ai_implement_conditions/.test(e.message ?? "");

/**
 * 手順をコピーしたチケット（親・子とも）に、そのときの条件を残す。
 * 表が無い DB では何もしない。保存できなかったときはエラーの文を返す
 */
export async function saveImplementConditions(p: {
  projectId: string; wbsList: string[]; condition: ImplementConditions; apiKeyId: string | null; copiedBy: string | null;
}): Promise<string | null> {
  if (!isSupabaseEnabled || !p.projectId || p.wbsList.length === 0) return null;
  const { data, error } = await supabase!.from("sprint_tickets").select("id, wbs, sprints!inner(project_id)")
    .in("wbs", p.wbsList).eq("sprints.project_id", p.projectId)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) return error.message;
  const rows = ((data ?? []) as { id: string; wbs: string }[]).map(r => ({
    project_id: p.projectId, ticket_id: r.id, wbs: r.wbs, condition: p.condition,
    api_key_id: p.apiKeyId, copied_by: p.copiedBy, copied_at: new Date().toISOString(),
  }));
  if (rows.length === 0) return null;
  const { error: upsertError } = await supabase!.from("ai_implement_conditions").upsert(rows, { onConflict: "ticket_id" });
  if (upsertError && !missingTable(upsertError)) return upsertError.message;
  return null;
}

/** チケットに残っている最新の条件。残っていない・表が無いときは null */
export async function loadImplementConditions(ticketId: string): Promise<SavedImplementConditions | null> {
  if (!isSupabaseEnabled || !ticketId) return null;
  const { data, error } = await supabase!.from("ai_implement_conditions")
    .select("ticket_id, wbs, condition, api_key_id, copied_by, copied_at")
    .eq("ticket_id", ticketId)
    .order("copied_at", { ascending: false }).order("id", { ascending: false })
    .limit(1).maybeSingle();
  if (error || !data) return null;
  const r = data as { ticket_id: string; wbs: string; condition: ImplementConditions | null; api_key_id: string | null; copied_by: string | null; copied_at: string };
  if (!r.condition || typeof r.condition !== "object" || !r.condition.selection) return null;
  return { ticketId: r.ticket_id, wbs: r.wbs, condition: r.condition, apiKeyId: r.api_key_id, copiedBy: r.copied_by, copiedAt: r.copied_at };
}
