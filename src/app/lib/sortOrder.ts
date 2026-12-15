// 並び順（sort_order）の計算。WBS の行の並べ替えで使う。
// ENHA2-060 で、削除したタスクの処理からここへ移した。

/** 並びの初期間隔 */
export const SORT_GAP = 1024;

/**
 * 落とした位置の前後から新しい sort_order を決める。
 * 前後が無ければ ±GAP。中点が縮退したら null を返し、呼び出し側に採番し直しを促す。
 */
export function computeSortOrder(prev: number | null, next: number | null): number | null {
  if (prev == null && next == null) return 0;
  if (prev == null) return next! - SORT_GAP;
  if (next == null) return prev + SORT_GAP;
  const mid = (prev + next) / 2;
  // double precision でも刻み続ければいつかは潰れる。潰れたら再採番させる
  if (Math.abs(next - prev) < 1e-6 || mid === prev || mid === next) return null;
  return mid;
}
