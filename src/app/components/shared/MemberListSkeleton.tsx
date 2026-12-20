// メンバーを選ぶ一覧の、読み込み中のスケルトン。
// 読み終わったあとの一覧と同じ形（チェックボックスの四角＋名前の帯）を並べ、
// 一覧に替わったときにダイアログの高さが急に変わらないようにする。
// 帯・四角はアプリ共通の .skeleton-shimmer（globals.css）を使う。
import type { CSSProperties } from "react";

// 名前の帯の長さ。行ごとに変えて、本物の一覧らしく見せる
const NAME_WIDTHS = ["42%", "58%", "36%", "50%", "46%", "62%"];

interface Props {
  /** メンバーの行の数 */
  rows?: number;
  /** 行の余白（本物の行に合わせる） */
  rowPadding?: string;
  /** チェックボックスの四角の大きさ */
  boxSize?: number;
  /** 四角と名前の帯のあいだ */
  gap?: number;
  /** 行の中身の高さ（本物の行の文字の高さに合わせる） */
  lineHeight?: number;
  /** 先頭に「すべて選ぶ」の行の形を出す */
  withSelectAll?: boolean;
  /** 本物の一覧と同じ枠（角丸・薄い枠線）で囲む */
  framed?: boolean;
}

export function MemberListSkeleton({
  rows = 4, rowPadding = "9px 12px", boxSize = 16, gap = 9, lineHeight = 18,
  withSelectAll = false, framed = false,
}: Props) {
  const row = (nameWidth: string, extra?: CSSProperties) => (
    <div style={{ display: "flex", alignItems: "center", gap, padding: rowPadding, ...extra }}>
      <div className="skeleton-shimmer" style={{ width: boxSize, height: boxSize, borderRadius: 4, flexShrink: 0 }} />
      <div style={{ flex: 1, minWidth: 0, height: lineHeight, display: "flex", alignItems: "center" }}>
        <div className="skeleton-shimmer" style={{ width: nameWidth, height: 11, borderRadius: 5 }} />
      </div>
    </div>
  );

  const body = (
    <div aria-busy="true" aria-label="メンバーを読み込み中">
      {withSelectAll && row("28%", { background: "#F8F9FB", borderBottom: "1px solid rgba(26,23,20,0.08)" })}
      {Array.from({ length: rows }, (_, i) =>
        <div key={i}>
          {row(NAME_WIDTHS[i % NAME_WIDTHS.length], {
            borderTop: withSelectAll || i > 0 ? "1px solid rgba(26,23,20,0.05)" : "none",
          })}
        </div>,
      )}
    </div>
  );

  if (!framed) return body;
  return (
    <div style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, overflow: "hidden" }}>
      {body}
    </div>
  );
}
