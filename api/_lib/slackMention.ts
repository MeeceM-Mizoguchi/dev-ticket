// 通知の宛先の名前から、Slack のメンションを作る共通処理（ENHA2-060-2）。
//
// profiles を名前だけで探すと、他組織にいる同姓同名の人をメンションしてしまう。
// 必ずプロジェクトの組織で絞る。api/slack-notify.ts と api/v1/[resource].ts が使う。
import type { SupabaseClient } from "@supabase/supabase-js";

/**
 * 名前 → Slack の文字列。Slack ID を登録していない人は、名前を文字のまま返す。
 * 同じ組織に同姓同名の人がいるときは、ベルと同じく全員を宛先にする（名前だけでは見分けられないため）。
 * 組織の無い古いプロジェクトでは、その名前の人が1人に決まるときだけメンションする。
 */
export async function slackMentionsByName(
  sb: SupabaseClient,
  names: string[],
  organizationId: string | null | undefined,
): Promise<(name: string) => string> {
  const unique = Array.from(new Set(names.filter(Boolean)));
  const found = new Map<string, (string | null)[]>();
  if (unique.length > 0) {
    let query = sb.from("profiles").select("name, slack_member_id").in("name", unique);
    if (organizationId) query = query.eq("organization_id", organizationId);
    const { data, error } = await query.order("created_at", { ascending: true }).order("id", { ascending: true });
    if (error) console.error("[slack] 宛先の検索に失敗:", error.message);
    for (const p of (data ?? []) as { name: string; slack_member_id: string | null }[]) {
      found.set(p.name, [...(found.get(p.name) ?? []), p.slack_member_id]);
    }
  }
  return (name: string) => {
    const hits = found.get(name) ?? [];
    if (!organizationId && hits.length !== 1) return name;
    const ids = hits.filter((v): v is string => !!v);
    return ids.length > 0 ? ids.map(id => `<@${id}>`).join(" ") : name;
  };
}
