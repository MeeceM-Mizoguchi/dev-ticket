// KAIZEN202612-027 WBS の AI からの更新の案の確認依頼の通知。ベル（notifications）と Slack。
//
// どちらも、失敗しても依頼・OK・反映は成功のままにする（呼び出し側は await しても例外を受けない）。失敗はサーバーのログに残す。
// ベルの宛先は人の ID（recipient_id）で決める（同姓同名の人に届かないように。ENHA2-060-2）。
// ベルを押したときの飛び先は mention_context の「wbsproposal:{WBSのid}:{案のid}」（Topbar が解釈して案の画面を開く）。
// Slack はプロジェクトのチャンネルに1件投稿し、宛先の人に @ を付ける（DM ではない）。Slack を設定していないプロジェクトには投稿しない。
import type { SupabaseClient } from "@supabase/supabase-js";

export interface WbsReviewNotifyTarget {
  projectId: string;
  projectSlug: string;
  sheetId: string;
  sheetName: string;
  proposalId: string;
  /** 案の画面の URL（Slack のリンク） */
  url: string;
}

export interface WbsReviewNotice {
  /** ベルの種類（既存の種類を使う。notifications の type の check に入っているもの） */
  type: "review_request" | "review_approved" | "revision_request" | "status";
  /** ベルの見出し */
  title: string;
  /** ベルの本文 */
  body: string;
  /** Slack の1行目（宛先の @ の行と、リンクの行は自動で足す） */
  slackText: string;
}

const escapeSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** ベルを押したときの飛び先 */
export function wbsProposalMentionContext(sheetId: string, proposalId: string): string {
  return `wbsproposal:${sheetId}:${proposalId}`;
}

/** 宛先の人に、ベルと Slack で知らせる。操作した本人には送らない */
export async function notifyWbsReview(
  sb: SupabaseClient, actorId: string, recipientIds: string[], target: WbsReviewNotifyTarget, notice: WbsReviewNotice,
): Promise<void> {
  const ids = Array.from(new Set(recipientIds.filter(id => !!id && id !== actorId)));
  if (ids.length === 0) return;
  let people: { id: string; name: string; slack_member_id: string | null }[] = [];
  try {
    // ベルは名前と ID の両方で自分宛てかを見るので、名前は今のものを入れる
    const { data, error } = await sb.from("profiles").select("id, name, slack_member_id").in("id", ids);
    if (error) throw new Error(error.message);
    people = (data ?? []).map(p => ({ id: String(p.id), name: String(p.name ?? ""), slack_member_id: (p as any).slack_member_id ?? null }));
  } catch (e: any) {
    console.error("[wbs review] 宛先の人を読めませんでした:", e?.message ?? e);
    return;
  }
  await sendBells(sb, people, target, notice);
  await postToSlack(sb, people, target, notice);
}

async function sendBells(
  sb: SupabaseClient, people: { id: string; name: string }[], target: WbsReviewNotifyTarget, notice: WbsReviewNotice,
): Promise<void> {
  try {
    if (people.length === 0) return;
    const rows = people.map(p => ({
      user_name: p.name,
      recipient_id: p.id,
      type: notice.type,
      title: notice.title,
      body: notice.body,
      ticket_id: null,
      ticket_wbs: "",
      ticket_title: target.sheetName,
      project_slug: target.projectSlug,
      mention_context: wbsProposalMentionContext(target.sheetId, target.proposalId),
      is_read: false,
    }));
    const { error } = await sb.from("notifications").insert(rows);
    if (error) throw new Error(error.message);
  } catch (e: any) {
    console.error("[wbs review] ベルの通知に失敗:", e?.message ?? e);
  }
}

async function postToSlack(
  sb: SupabaseClient, people: { id: string; name: string; slack_member_id: string | null }[],
  target: WbsReviewNotifyTarget, notice: WbsReviewNotice,
): Promise<void> {
  try {
    if (people.length === 0) return;
    const { data: project, error } = await sb.from("projects")
      .select("slack_access_token, slack_channel, slack_notifications_enabled").eq("id", target.projectId).maybeSingle();
    if (error) throw new Error(error.message);
    if (!project?.slack_notifications_enabled || !project.slack_channel || !project.slack_access_token) return;

    const names = people.map(p => (p.slack_member_id ? `<@${p.slack_member_id}>` : escapeSlack(p.name)));
    const text = [
      escapeSlack(notice.slackText),
      `宛先：${names.join(" ")}`,
      `<${target.url}|案の画面を開く>`,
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
    console.error("[wbs review] Slack の通知に失敗:", e?.message ?? e);
  }
}
