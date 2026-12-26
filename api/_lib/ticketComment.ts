// ============================================================
// APIキーから、チケットにコメントを登録し、起票者へ知らせる共通処理（BRU25-001・KAIZEN202612-086）。
//
// ・api/v1/[resource].ts の ticket-comment（AI の確認の質問）と、
//   api/github/[resource].ts の ticket-sql-run（SQL が正しくなかったときの知らせ）が使う
// ・ふつうのコメント（comment_type = comment）として入れ、起票者へベルと Slack で知らせる。
//   子チケットで起票者が空なら、親チケットの起票者へ知らせる
// ・プランのコメント件数の上限を超えるときは登録しない（画面と同じく comment_type = comment の件数で数える）
// ・質問で止まるときは、pauseTicket でステータスを「実装中断（コメントあり）」にする（KAIZEN202612-091）
// ・宛先（to）で知らせる相手を選べる（KAIZEN202612-092）。author … 起票者（既定）／executor … 実行者（APIキーを発行した人）。
//   止まった知らせ・続けるかの判断は、決める人が実行者なので、起票者ではなく実行者に届ける
// ・notify でメンバーを名前で複数人指定して知らせられる（KAIZEN202612-096）。名前の確かめは呼ぶ側で済ませておく。
//   skipTo を付けると、to の相手（起票者・実行者）には知らせず、notify の人だけに知らせる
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

/** 知らせる相手（KAIZEN202612-092）。author … 起票者／executor … 実行者（APIキーを発行した人） */
export type CommentRecipient = "author" | "executor";

export type PostCommentResult =
  | { ok: true; commentId: string; url: string | null; warnings: string[]; notified: string[] }
  | { ok: false; status: number; error: string };

/**
 * コメントを登録して、起票者（to が executor なら実行者）へ知らせる。
 * via … 先頭の「@相手の名前」に続ける文（例：AIからの確認（API連携（キー名）））。HTML の文字はこちらで逃がす
 * html … 本文（HTML。呼ぶ側で安全な形にしておく）／plain … Slack に載せる抜き書きの元の文
 * notifyTitle … ベル・Slack の見出し（actor … 投稿者の名前）
 * to … 知らせる相手。省くと起票者（今までの呼び方はそのまま動く）
 * notify … ほかに知らせるメンバーの名前（KAIZEN202612-096。メンバーかどうかは呼ぶ側で確かめておく）
 * skipTo … true なら to の相手には知らせない（notify だけを指定したとき）
 * notified … 実際に知らせた人（ベルの通知を入れられた人）
 */
export async function postTicketComment(sb: SupabaseClient, p: {
  key: ApiKeyRow; ticket: CommentTicket; via: string; html: string; plain: string; notifyTitle: (actor: string) => string;
  to?: CommentRecipient; notify?: string[]; skipTo?: boolean;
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

  // 知らせる相手：起票者。子チケットで空なら親チケットの起票者。
  // 実行者宛て（KAIZEN202612-092）のときは、APIキーを発行した人
  const toExecutor = p.to === "executor";
  const recipientLabel = toExecutor ? "実行者" : "起票者";
  let recipient = "";
  if (!p.skipTo) {
    recipient = String((toExecutor ? key.created_by : row.created_by) ?? "").trim();
    if (!toExecutor && !recipient && row.parent_id) {
      const { data: parent } = await sb
        .from("sprint_tickets").select("created_by").eq("id", row.parent_id).maybeSingle();
      recipient = String(parent?.created_by ?? "").trim();
    }
  }
  // KAIZEN202612-096 知らせる人の一覧。to の相手を先に、notify の人を指定した順に並べる。同じ人は1回だけ
  const recipients: string[] = [];
  for (const n of [recipient, ...(p.notify ?? [])].map(v => String(v ?? "").trim())) {
    if (n && !recipients.includes(n)) recipients.push(n);
  }

  const actor = key.created_by || "API連携";
  const via = escHtml(p.via);
  // 先頭の「@名前」は、コメント欄で候補を選んだときと同じメンションの印で書く。知らせる人の数だけ並べる。
  // 画面では緑のメンションの表示になり、それぞれの人の「確認済み」チェックの対象になる（BRU25-006）
  const mentions = recipients
    .map(n => `<span data-type="mention" class="mention" data-id="${escHtml(n)}">@${escHtml(n)}</span>`).join(" ");
  const head = mentions ? `<p>${mentions} ${via}</p>` : `<p>${via}</p>`;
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
  if (!p.skipTo && !recipient) warnings.push(`${recipientLabel}が不明のため通知していません`);
  let notified: string[] = [];
  if (recipients.length) {
    const title = p.notifyTitle(actor);
    const { error: notifyError } = await sb.from("notifications").insert(recipients.map(n => ({
      user_name: n, type: "mention",
      title,
      body: `${row.wbs}: ${row.title}`,
      ticket_id: row.id, ticket_wbs: row.wbs, ticket_title: row.title,
      project_slug: slug || null, is_read: false,
    })));
    if (notifyError) warnings.push(`${recipients.length === 1 && recipients[0] === recipient ? recipientLabel : recipients.join("・")}への通知に失敗しました: ${notifyError.message}`);
    else notified = recipients;

    // Slack はプロジェクトで有効なときだけ。プロジェクトの組織の人だけをメンション（知らせる人ごとに付ける）
    if (project?.slack_notifications_enabled && project?.slack_channel && project?.slack_access_token) {
      try {
        const toMention = await slackMentionsByName(sb, recipients, project.organization_id);
        const mention = recipients.map(n => toMention(n)).join(" ");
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

  return { ok: true, commentId, url, warnings, notified };
}

/** 「実装中断（コメントあり）」の表示名（KAIZEN202612-091） */
export const PAUSED_LABEL = "実装中断（コメントあり）";

/** 実装中断にしてよい今のステータス（未着手・進行中・実装完了）。実装中断のままなら何もしない */
const PAUSE_FROM = ["todo", "in-progress", "implemented"];

const STATUS_NAME: Record<string, string> = {
  "in-review": "レビュー中", "review-done": "レビュー完了", "stg-test": "STG完了", uat: "UAT完了", verifying: "受入待ち",
  "waiting-release": "リリース待ち", released: "クローズ", closed: "対応完了", done: "対応完了",
  "on-hold": "保留中", withdrawn: "取下",
};

export type PauseResult =
  | { changed: true; from: string }
  | { changed: false; warning: string | null };

/**
 * 質問で止まったチケットを「実装中断（コメントあり）」にする（KAIZEN202612-091）。
 * ・変えるのは、今のステータスが「未着手」「進行中」「実装完了」のときだけ。実装中断のままなら何もしない。
 *   それ以外（レビュー中・クローズなど）は変えずに、理由を warning で返す
 * ・条件に元のステータスを残して更新し、人が同時に変えていたら上書きしない
 * ・親チケットのステータスは変えない
 * ・変えたときは、ステータスの履歴（status_change のコメント）を1件残す
 * 失敗してもコメントの登録は取り消さないので、呼ぶ側は warning を応答の warnings に入れる
 */
export async function pauseTicket(sb: SupabaseClient, ticketId: string, actor: string, reason: string): Promise<PauseResult> {
  const { data: row, error } = await sb.from("sprint_tickets").select("id, status").eq("id", ticketId).maybeSingle();
  if (error || !row) return { changed: false, warning: `ステータスを「${PAUSED_LABEL}」にできませんでした: ${error?.message ?? "チケットが見つかりません"}` };
  const from = String(row.status ?? "");
  if (from === "paused") return { changed: false, warning: null };
  if (!PAUSE_FROM.includes(from)) {
    return { changed: false, warning: `ステータスが「${STATUS_NAME[from] ?? from}」なので、「${PAUSED_LABEL}」にはしていません` };
  }
  const { data: updated, error: updateError } = await sb.from("sprint_tickets")
    .update({ status: "paused", progress: 10 }).eq("id", ticketId).eq("status", from).select("id");
  if (updateError) return { changed: false, warning: `ステータスを「${PAUSED_LABEL}」にできませんでした: ${updateError.message}` };
  if (!updated?.length) return { changed: false, warning: `ステータスがほかで変わったため、「${PAUSED_LABEL}」にはしていません` };
  const { error: historyError } = await sb.from("ticket_comments").insert({
    id: newCommentId(), ticket_id: ticketId, user_name: actor,
    content: `<p>${escHtml(reason)}ため、ステータスを「${PAUSED_LABEL}」に変更しました</p>`,
    ticket_status: "paused", comment_type: "status_change", images: [],
  });
  if (historyError) console.error("[ticket comment] pause history", historyError.message);
  return { changed: true, from };
}
