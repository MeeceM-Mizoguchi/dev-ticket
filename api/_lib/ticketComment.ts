// ============================================================
// APIキーから、チケットにコメントを登録し、起票者へ知らせる共通処理（BRU25-001・KAIZEN202612-086）。
//
// ・api/v1/[resource].ts の ticket-comment（AI の確認の質問）と、
//   api/github/[resource].ts の ticket-sql-run（SQL が正しくなかったときの知らせ）が使う
// ・ふつうのコメント（comment_type = comment）として入れ、起票者へベルと Slack で知らせる。
//   子チケットで起票者が空なら、親チケットの起票者へ知らせる
// ・プランのコメント件数の上限を超えるときは登録しない（画面と同じく comment_type = comment の件数で数える）
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import type { ApiKeyRow } from "./apiKeyAuth.js";
import { slackMentionsByName } from "./slackMention.js";

export const escHtml = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escSlack = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** リンクに使う公開オリジン。未設定ならリンク無しで送る */
const publicOrigin = () => (process.env.PUBLIC_URL || process.env.VITE_PUBLIC_APP_ORIGIN || "").replace(/\/+$/, "");

const newCommentId = () => `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

export interface CommentTicket { id: string; wbs: string; title: string; status: string; parent_id: string | null; created_by: string | null }

export type PostCommentResult =
  | { ok: true; commentId: string; url: string | null; warnings: string[] }
  | { ok: false; status: number; error: string };

/**
 * コメントを登録して、起票者へ知らせる。
 * via … 先頭の「@起票者名」に続ける文（例：AIからの確認（API連携（キー名）））。HTML の文字はこちらで逃がす
 * html … 本文（HTML。呼ぶ側で安全な形にしておく）／plain … Slack に載せる抜き書きの元の文
 * notifyTitle … ベル・Slack の見出し（actor … 投稿者の名前）
 */
export async function postTicketComment(sb: SupabaseClient, p: {
  key: ApiKeyRow; ticket: CommentTicket; via: string; html: string; plain: string; notifyTitle: (actor: string) => string;
}): Promise<PostCommentResult> {
  const { key, ticket: row } = p;
  const warnings: string[] = [];

  const { data: project } = await sb
    .from("projects")
    .select("slug, organization_id, slack_access_token, slack_channel, slack_notifications_enabled")
    .eq("id", key.project_id).maybeSingle();

  // プランのコメント件数の上限（画面と同じく comment_type = comment の件数で数える）
  const orgId = (project?.organization_id as string | null | undefined) ?? key.organization_id;
  if (orgId) {
    const { data: org } = await sb.from("organizations").select("plan_id").eq("id", orgId).maybeSingle();
    if (org?.plan_id) {
      const { data: plan } = await sb
        .from("plans").select("max_comments_per_ticket").eq("id", org.plan_id).maybeSingle();
      const max = (plan?.max_comments_per_ticket as number | null | undefined) ?? null;
      if (max !== null) {
        const { count, error: countError } = await sb
          .from("ticket_comments").select("id", { count: "exact", head: true })
          .eq("ticket_id", row.id).eq("comment_type", "comment");
        if (countError) return { ok: false, status: 500, error: countError.message };
        if ((count ?? 0) >= max) {
          return { ok: false, status: 409, error: `「${row.wbs}」のコメントがプランの上限（${max}件）に達しているため、登録できません` };
        }
      }
    }
  }

  // 知らせる相手：起票者。子チケットで空なら親チケットの起票者
  let recipient = String(row.created_by ?? "").trim();
  if (!recipient && row.parent_id) {
    const { data: parent } = await sb
      .from("sprint_tickets").select("created_by").eq("id", row.parent_id).maybeSingle();
    recipient = String(parent?.created_by ?? "").trim();
  }

  const actor = key.created_by || "API連携";
  const via = escHtml(p.via);
  // 先頭の「@起票者名」は、コメント欄で候補を選んだときと同じメンションの印で書く。
  // 画面では緑のメンションの表示になり、「確認済み」チェックの対象になる（BRU25-006）
  const head = recipient
    ? `<p><span data-type="mention" class="mention" data-id="${escHtml(recipient)}">@${escHtml(recipient)}</span> ${via}</p>`
    : `<p>${via}</p>`;
  const commentId = newCommentId();
  const { error: insertError } = await sb.from("ticket_comments").insert({
    id: commentId, ticket_id: row.id, user_name: actor,
    content: head + p.html,
    ticket_status: row.status, comment_type: "comment", images: [],
  });
  if (insertError) return { ok: false, status: 500, error: `コメントの登録に失敗しました: ${insertError.message}` };

  const slug = String(project?.slug ?? "");
  const origin = publicOrigin();
  const url = origin && slug ? `${origin}/${encodeURIComponent(slug)}/${encodeURIComponent(row.wbs)}` : null;

  // コメントは登録済みなので、通知の失敗で応答を落とさず warnings に入れる
  if (!recipient) {
    warnings.push("起票者が不明のため通知していません");
  } else {
    const title = p.notifyTitle(actor);
    const { error: notifyError } = await sb.from("notifications").insert({
      user_name: recipient, type: "mention",
      title,
      body: `${row.wbs}: ${row.title}`,
      ticket_id: row.id, ticket_wbs: row.wbs, ticket_title: row.title,
      project_slug: slug || null, is_read: false,
    });
    if (notifyError) warnings.push(`起票者への通知に失敗しました: ${notifyError.message}`);

    // Slack はプロジェクトで有効なときだけ。プロジェクトの組織の人だけをメンション
    if (project?.slack_notifications_enabled && project?.slack_channel && project?.slack_access_token) {
      try {
        const mention = (await slackMentionsByName(sb, [recipient], project.organization_id))(recipient);
        const label = escSlack(`${row.wbs}: ${row.title}`);
        const link = url ? `<${url}|${label}>` : label;
        const plain = p.plain.replace(/\s+/g, " ").trim();
        const excerpt = escSlack(plain.length > 300 ? `${plain.slice(0, 300)}…` : plain);
        const slackRes = await fetch("https://slack.com/api/chat.postMessage", {
          method: "POST",
          headers: { Authorization: `Bearer ${project.slack_access_token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ channel: project.slack_channel, text: `*${escSlack(title)}*\n${mention} ${link}\n${excerpt}` }),
        });
        const json = await slackRes.json() as { ok: boolean; error?: string };
        if (!json.ok) warnings.push(`Slack への通知に失敗しました: ${json.error ?? "unknown"}`);
      } catch (e) {
        warnings.push(`Slack への通知に失敗しました: ${(e as Error)?.message ?? String(e)}`);
      }
    }
  }

  return { ok: true, commentId, url, warnings };
}
