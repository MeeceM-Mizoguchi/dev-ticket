// チケットの実績の期間（着手 → 完了）。
// プロジェクト一覧から開くタイムラインと、スプリント画面のガントチャートで同じ計算を使う（KAIZEN202612-046）。
import type { SprintTicket } from "@/app/types";

/** 完了として扱うステータス */
export const TERMINAL: string[] = ["done", "closed", "waiting-release", "released"];

/** 端末の時刻での日付（YYYY-MM-DD）。toISOString は UTC の日付になり、1日ずれることがあるので使わない */
export function toIso(d: Date): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

// マイルストーンはタイムスタンプなので、ローカル日付に落としてから軸に載せる。
export function tsToDate(v: string | null | undefined): string {
  if (!v) return "";
  const d = new Date(v);
  return isNaN(d.getTime()) ? "" : toIso(d);
}

/** チケット自身の完了日時。優先順は ReportsPage と揃える（closedAt → releasedAt） */
export function closeDateOf(t: SprintTicket): string {
  return tsToDate(t.closedAt || t.releasedAt);
}

export interface ActualSpan { start: string; end: string; fallback: boolean }

/**
 * 完了チケットの実績期間（着手 → 完了）。
 * 子チケットの完了日は BRU11-020 以前に完了したものには入っていないため、
 * その場合だけ親チケットの完了日で代替する（fallback=true でその旨を表示に出す）。
 * 着手日が無いものは推測しようがないので実績なし扱い。
 */
export function actualSpan(t: SprintTicket, fallbackEnd = ""): ActualSpan | null {
  if (!TERMINAL.includes(t.status)) return null;
  const start = tsToDate(t.startedAt);
  if (!start) return null;
  const own = closeDateOf(t);
  const end = own || fallbackEnd;
  if (!end) return null;
  return { start, end: end < start ? start : end, fallback: !own };
}
