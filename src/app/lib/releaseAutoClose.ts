// PR不要のチケットの自動クローズと、「リリース不要」でのクローズ（KAIZEN2611-006）。
//
// 「リリース待ち」→「クローズ」へ自動で進める定期処理（api/github の sync-released）は、
// マージ済みのPRが紐付いているチケットだけを進める。PR不要のチケットはPRが無いので進まず、
// リリース日になってもリリース待ちのまま残っていた。
//
// そこで「PR不要・リリース待ち・リリース日が日本時間の今日以前」の親チケットはクローズにする。
// 判定と更新はここにまとめ、詳細パネル・関連PRの枠・リリースノートで同じものを使う。
// リリース日が未来のものは、その日になったら定期処理（サーバー側）がクローズにする。
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { recordMilestoneFromTicketStatus } from "@/app/hooks/useProject";
import type { SprintTicket, TicketStatus } from "@/app/types";
import { validateParentStatusChange } from "@/app/lib/helpers";
import { acceptOkLabel, acceptStatusLabel } from "@/app/lib/acceptEnv";

/**
 * 日本時間の今日（"2026-11-18"）。
 * new Date().toISOString().slice(0, 10) は UTC の日付になり、日本時間の 0:00〜8:59 は前日になるため使わない。
 */
export function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  }).format(new Date());
}

/** 履歴に書く日付（"2026-11-18" → "11/18"） */
function shortDate(date: string): string {
  return date.slice(5).replace("-", "/");
}

export interface WaivedReleaseTarget {
  status: TicketStatus | string;
  prLinkWaived?: boolean;
  releaseDate?: string | null;
  isReleaseDateUndecided?: boolean;
  parentId?: string | null;
}

/**
 * PR不要のチケットを、いまクローズにしてよいか。
 * 親チケット・リリース待ち・PR不要・リリース日が決まっていて日本時間の今日以前、のすべてを満たすとき。
 * リリース日が「未定」のものは、PR不要でも自動ではクローズにしない。
 */
export function isWaivedReleaseDue(t: WaivedReleaseTarget): boolean {
  if (t.parentId) return false;
  if (t.status !== "waiting-release") return false;
  if (!t.prLinkWaived) return false;
  if (t.isReleaseDateUndecided || !t.releaseDate) return false;
  return t.releaseDate <= todayJst();
}

/** PR不要・リリース日の到来でクローズにしたときの履歴の文 */
export function waivedReleaseHistoryHtml(releaseDate: string): string {
  return `<p>PR不要・リリース日（${shortDate(releaseDate)}）到来のためクローズにしました</p>`;
}

/**
 * 親チケットをクローズ（released・progress 100）にし、完了時刻（マイルストーン）を記録する。
 * 画面からクローズにしたとき（handleStatusAction）と同じ書き方。
 *
 * @param expectStatus 読んでから書くまでの間に人が別のステータスへ動かしていたら上書きしないよう、条件に入れる今のステータス
 * @param extra 一緒に書く列（リリース不要のチェックなど）
 * @returns 更新できたら true。条件に合わず更新しなかった・失敗したら false
 */
export async function closeAsReleased(
  ticketId: string,
  opts: { expectStatus?: string; extra?: Record<string, unknown> } = {},
): Promise<{ ok: true } | { ok: false; error?: string }> {
  if (!isSupabaseEnabled) return { ok: true };
  let q = supabase!.from("sprint_tickets")
    .update({ status: "released", progress: 100, ...(opts.extra ?? {}) })
    .eq("id", ticketId);
  if (opts.expectStatus) q = q.eq("status", opts.expectStatus);
  const { data, error } = await q.select("id");
  if (error) return { ok: false, error: error.message };
  if (!data || data.length === 0) return { ok: false };
  await recordMilestoneFromTicketStatus(ticketId, "released");
  return { ok: true };
}

/** コメント欄にステータス変更の履歴を1件残す（詳細パネルの外で使う。詳細パネルは addComment を使う） */
export async function insertStatusHistory(ticketId: string, userName: string, html: string, ticketStatus: string = "released"): Promise<void> {
  if (!isSupabaseEnabled) return;
  const { error } = await supabase!.from("ticket_comments").insert({
    id: `CMT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    ticket_id: ticketId, user_name: userName, content: html,
    ticket_status: ticketStatus, comment_type: "status_change", images: [],
  });
  if (error) console.error("[releaseAutoClose] history insert failed:", error.message);
}

export type AcceptOkResult =
  | { ok: true; status: "released" | "waiting-release"; releaseDate: string | null; html: string }
  | { ok: false; reason: string };

/**
 * 受入待ちの親チケットを「受入OK」で進める（KAIZEN202612-113。チケット詳細の受入OKと、一覧の一括の受入OKの両方から使う）。
 * ・子チケットがすべて対応完了しているかを確かめる（取下の子は数えない）
 * ・最後のブランチ（本番）にマージした日時（last_merged_at）が入っていればクローズ、入っていなければリリース待ちにする
 * ・「今も受入待ちのときだけ」の条件で書く。読んでから書くまでに人が動かしていたら上書きしない（closeAsReleased の expectStatus と同じ）
 * ・リリース日が空（または未定）なら今日（日本時間）を入れる。入っていれば変えない
 * ・完了の時刻（マイルストーン）は、クローズにしたときだけ記録する（closeAsReleased）
 * ・履歴の文は返すだけで、書くのは呼び出し側（詳細パネルは addComment、一括は insertStatusHistory）
 *
 * チケットの今の値は DB から読み直す（一覧の値が古くても、今の状態で決めるため）
 */
export async function acceptOkTicket(ticketId: string): Promise<AcceptOkResult> {
  if (!isSupabaseEnabled) return { ok: false, reason: "DB に接続していません" };
  const { data: row, error } = await supabase!.from("sprint_tickets")
    .select("id, parent_id, status, release_date, is_release_date_undecided, accept_env, close_condition, last_merged_at")
    .eq("id", ticketId).maybeSingle();
  if (error) return { ok: false, reason: error.message };
  if (!row) return { ok: false, reason: "チケットが見つかりませんでした" };
  const t = row as any;
  if (t.parent_id) return { ok: false, reason: "子チケットは受入OKにできません" };
  if (t.status !== "verifying") return { ok: false, reason: "ステータスが受入待ちではなくなっていたため、進めませんでした" };

  const { data: children, error: childError } = await supabase!.from("sprint_tickets")
    .select("id, status").eq("parent_id", ticketId)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (childError) return { ok: false, reason: childError.message };
  const childErr = validateParentStatusChange("closed", (children ?? []) as unknown as SprintTicket[]);
  if (childErr) return { ok: false, reason: childErr };

  const label = acceptOkLabel(t.close_condition);
  const today = todayJst();
  const keepDate = !!t.release_date && !t.is_release_date_undecided;
  const dateExtra = keepDate ? {} : { release_date: today, is_release_date_undecided: false };
  const toRelease = !!t.last_merged_at;
  if (toRelease) {
    const r = await closeAsReleased(ticketId, { expectStatus: "verifying", extra: dateExtra });
    if (!r.ok) return { ok: false, reason: r.error ?? "ステータスが受入待ちではなくなっていたため、進めませんでした" };
  } else {
    const { data: updated, error: updateError } = await supabase!.from("sprint_tickets")
      .update({ status: "waiting-release", progress: 100, ...dateExtra })
      .eq("id", ticketId).eq("status", "verifying").select("id");
    if (updateError) return { ok: false, reason: updateError.message };
    if (!updated || updated.length === 0) return { ok: false, reason: "ステータスが受入待ちではなくなっていたため、進めませんでした" };
  }
  const toLabel = toRelease ? "クローズ" : "リリース待ち";
  const html = `<p>${label}：ステータスを「${acceptStatusLabel(t.accept_env)}」から「${toLabel}」に変更しました${keepDate ? "" : `、リリース日を ${shortDate(today)} にしました`}</p>`;
  return { ok: true, status: toRelease ? "released" : "waiting-release", releaseDate: keepDate ? null : today, html };
}

/**
 * PR不要でリリース日が来ていれば、その場でクローズにする（詳細パネルの外から使う）。
 * クローズにしたら true を返す。
 */
export async function closeWaivedIfDue(
  ticketId: string, t: WaivedReleaseTarget, userName: string,
): Promise<boolean> {
  if (!isWaivedReleaseDue(t)) return false;
  const r = await closeAsReleased(ticketId, { expectStatus: "waiting-release" });
  if (!r.ok) return false;
  await insertStatusHistory(ticketId, userName, waivedReleaseHistoryHtml(t.releaseDate as string));
  return true;
}
