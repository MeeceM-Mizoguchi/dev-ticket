// 依頼リストの通知（ENHA2-060-3）。ベル（notifications）と Slack。
//
// どちらも、失敗しても依頼の保存は成功のままにする。失敗はサーバーのログに残す。
// 宛先は人の ID で決める（同姓同名の人に届かないように。recipient_id。ENHA2-060-2）。
import type { SupabaseClient } from "@supabase/supabase-js";

export interface BellItem {
  recipientId: string;
  type: "assign" | "status" | "mention";
  title: string;
  /** 依頼名（複数の依頼をまとめたときは、つなげたもの） */
  body: string;
  requestId: string;
  projectSlug: string;
}

/** ベルに出す。操作した本人には送らない。同じ人が2回入っていたら、先に書いたほうだけを送る */
export async function sendBells(sb: SupabaseClient, actorId: string, items: BellItem[]): Promise<void> {
  try {
    const byPerson = new Map<string, BellItem>();
    for (const i of items) {
      if (i.recipientId && i.recipientId !== actorId && !byPerson.has(i.recipientId)) byPerson.set(i.recipientId, i);
    }
    if (byPerson.size === 0) return;
    // ベルは名前と ID の両方で自分宛てかを見るので、名前は登録時のものではなく今のものを入れる
    const { data, error } = await sb.from("profiles").select("id, name").in("id", Array.from(byPerson.keys()));
    if (error) throw new Error(error.message);
    const rows = (data ?? []).map(p => {
      const i = byPerson.get(String(p.id))!;
      return {
        user_name: p.name,
        recipient_id: p.id,
        type: i.type,
        title: i.title,
        body: i.body,
        ticket_id: null,
        ticket_wbs: "",
        ticket_title: i.body,
        project_slug: i.projectSlug,
        mention_context: `request:${i.requestId}`,
        is_read: false,
      };
    });
    if (rows.length === 0) return;
    const { error: insertError } = await sb.from("notifications").insert(rows);
    if (insertError) throw new Error(insertError.message);
  } catch (e: any) {
    console.error("[requests] ベルの通知に失敗:", e?.message ?? e);
  }
}

const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/**
 * Slack に「依頼が届きました」を1件だけ投稿する。依頼名・依頼内容は載せない。
 * 「その他」の依頼と、Slack を設定していないプロジェクトは投稿しない。
 * headline を渡すと1行目をその文にする（KAIZEN202612-032 再依頼など）。渡さなければ「〇〇さんから依頼が届きました」
 * assigneeLabel を渡すと、assigneeIds の行の見出しをその文にする（KAIZEN202612-033 ログの @ は「宛先」）。渡さなければ「依頼先」
 */
export async function postRequestToSlack(sb: SupabaseClient, input: {
  projectId: string | null; fromName: string; assigneeIds: string[]; relatedIds: string[]; url: string; headline?: string;
  assigneeLabel?: string;
}): Promise<void> {
  const { projectId, assigneeIds, relatedIds } = input;
  if (!projectId || assigneeIds.length + relatedIds.length === 0) return;
  try {
    const { data: project, error } = await sb.from("projects")
      .select("slack_access_token, slack_channel, slack_notifications_enabled").eq("id", projectId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!project?.slack_notifications_enabled || !project.slack_channel || !project.slack_access_token) return;

    const { data: people, error: peopleError } = await sb.from("profiles")
      .select("id, name, slack_member_id").in("id", [...assigneeIds, ...relatedIds]);
    if (peopleError) throw new Error(peopleError.message);
    const byId = new Map((people ?? []).map(p => [String(p.id), p]));
    const line = (label: string, ids: string[]) => {
      const names = ids.map(id => byId.get(id)).filter(p => !!p)
        .map(p => p!.slack_member_id ? `<@${p!.slack_member_id}>` : escapeSlack(String(p!.name)));
      return names.length > 0 ? [`${label}：${names.join(" ")}`] : [];
    };
    const text = [
      escapeSlack(input.headline ?? `${input.fromName}さんから依頼が届きました`),
      ...line(input.assigneeLabel ?? "依頼先", assigneeIds),
      ...line("関連", relatedIds),
      `<${input.url}|依頼リストを開く>`,
    ].join("\n");

    const r = await fetch("https://slack.com/api/chat.postMessage", {
      method: "POST",
      headers: { Authorization: `Bearer ${project.slack_access_token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ channel: project.slack_channel, text }),
      signal: AbortSignal.timeout(8000),
    });
    const result = await r.json() as { ok: boolean; error?: string };
    if (!result.ok) throw new Error(result.error ?? `HTTP ${r.status}`);
  } catch (e: any) {
    console.error("[requests] Slack の通知に失敗:", e?.message ?? e);
  }
}
