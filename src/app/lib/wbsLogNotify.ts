// KAIZEN202612-012 WBS の行のログでメンションしたときの通知。
//
// ファイルボックスのコメント（fileCommentNotify.ts）・タスク（taskNotify.ts）と同じ経路に相乗りする：
//   notifications テーブルへ insert  → ベルのお知らせ＋（DBフックで）プッシュ通知
//   /api/slack-notify へ POST        → Slack の DM/チャンネル通知
// テーブルもAPIも既存のものをそのまま使うので、通知のための追加のマイグレーションは無い。
//
// 通知からの復帰先はチケットではなく WBS の行なので、飛び先は mention_context に
// 「wbslog:{WBSのid}:{行のid}」の形で入れる（Topbar が解釈して /{slug}/wbs/{WBSのid}?log={行のid} へ飛ばす）。
// WBS の画面は ?log= を受けると、その行まで表を送ってログのポップアップを開く。
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { fireSlackNotify } from "@/app/utils/slackNotify";
import { appOrigin } from "@/app/lib/appOrigin";
import { mentionedMembers } from "@/app/lib/whiteboardComments";

const WBS_LOG_CONTEXT_PREFIX = "wbslog:";

/** WBS の画面でログのポップアップを開く行を渡す、URL の検索パラメータの名前 */
export const WBS_LOG_PARAM = "log";

export function buildWbsLogMentionContext(sheetId: string, itemId: string): string {
  return `${WBS_LOG_CONTEXT_PREFIX}${sheetId}:${itemId}`;
}

/** お知らせが WBS のログ宛てなら中身を返す。それ以外は null */
export function parseWbsLogMentionContext(ctx: string | null | undefined): { sheetId: string; itemId: string } | null {
  if (!ctx || !ctx.startsWith(WBS_LOG_CONTEXT_PREFIX)) return null;
  const [sheetId, itemId] = ctx.slice(WBS_LOG_CONTEXT_PREFIX.length).split(":");
  if (!sheetId || !itemId) return null;
  return { sheetId, itemId };
}

/** その行のログを開く画面のパス */
export function buildWbsLogPath(projectSlug: string, sheetId: string, itemId: string): string {
  return `/${encodeURIComponent(projectSlug)}/wbs/${encodeURIComponent(sheetId)}?${WBS_LOG_PARAM}=${encodeURIComponent(itemId)}`;
}

/** 本文の HTML を、メンションの判定と抜粋に使う素の文字にする */
export function wbsLogPlainText(html: string): string {
  if (!html) return "";
  try {
    const doc = new DOMParser().parseFromString(html, "text/html");
    return (doc.body.textContent ?? "").replace(/\s+/g, " ").trim();
  } catch {
    return html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  }
}

export interface WbsLogNotifyBase {
  projectSlug: string;
  sheetId: string;
  sheetName: string;
  itemId: string;
  itemName: string;
  fromUserName: string;
}

/** 名前が空の行は「（名前なし）」と出す */
function itemLabel(base: WbsLogNotifyBase): string {
  return base.itemName.trim() || "（名前なし）";
}

/** Slack本文は「リンク＋本文の抜粋」（slackNotify 側で長さを丸める） */
function slackBody(base: WbsLogNotifyBase, text: string): string {
  const origin = appOrigin();
  const label = `WBS: ${base.sheetName} / ${itemLabel(base)}`.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const head = origin ? `<${origin}${buildWbsLogPath(base.projectSlug, base.sheetId, base.itemId)}|${label}>` : label;
  return `${head}\n${text}`;
}

async function insertNotification(row: Record<string, unknown>): Promise<void> {
  const { error } = await supabase!.from("notifications").insert(row);
  if (error) console.error("[notifications] wbs log insert failed:", error.message);
}

/**
 * ログの本文で新しくメンションされた人へ、ベルの通知と Slack を送る。
 * 編集のときは prevHtml を渡すと「今回増えた分」だけに絞る（同じ人へ何度も飛ばさない）。
 */
export async function notifyWbsLogMentions(
  base: WbsLogNotifyBase, html: string, members: string[], prevHtml?: string,
): Promise<void> {
  if (!isSupabaseEnabled || !base.projectSlug) return;
  const text = wbsLogPlainText(html);
  const now = mentionedMembers(text, members, base.fromUserName);
  const before = prevHtml ? mentionedMembers(wbsLogPlainText(prevHtml), members, base.fromUserName) : [];
  const targets = now.filter(n => !before.includes(n));
  if (targets.length === 0) return;

  const title = `${base.fromUserName}さんが WBS『${base.sheetName}』の『${itemLabel(base)}』のログであなたをメンションしました`;
  const excerpt = text.length > 120 ? `${text.slice(0, 120)}…` : text;
  for (const name of targets) {
    await insertNotification({
      user_name: name,
      type: "mention",
      title,
      body: excerpt,
      ticket_id: null,
      ticket_wbs: "",
      ticket_title: `${base.sheetName} / ${itemLabel(base)}`,
      project_slug: base.projectSlug,
      mention_context: buildWbsLogMentionContext(base.sheetId, base.itemId),
      is_read: false,
    });
  }

  fireSlackNotify({
    recipientUserNames: targets,
    projectSlug: base.projectSlug,
    title,
    body: slackBody(base, text),
  });
}
