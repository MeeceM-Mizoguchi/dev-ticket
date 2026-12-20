import type { CSSProperties, ReactNode } from "react";

/**
 * ガントチャートの、線が無い行に出す注記。横スクロールしても消えないよう sticky で貼り付ける。
 * 幅0の箱を sticky にして、中の文字だけを絶対配置ではみ出させることで行の高さ・配置に影響させない。
 * 置く側の行は display: flex・alignItems: center にする。
 */
export function EdgeNote({ side, italic, offsetY = 0, children }: {
  side: "left" | "right"; italic?: boolean;
  /** 行の中央から下へずらす量。同じ行に線があるときに重ねないため */
  offsetY?: number;
  children: ReactNode;
}) {
  const box: CSSProperties = side === "left"
    ? { position: "sticky", left: 8, width: 0, height: 0, zIndex: 3 }
    : { position: "sticky", right: 8, width: 0, height: 0, zIndex: 3, marginLeft: "auto" };
  const text: CSSProperties = {
    position: "absolute", top: offsetY, transform: "translateY(-50%)", whiteSpace: "nowrap",
    fontSize: 8, fontFamily: "var(--font-mono)", color: italic ? "#D5D0CB" : "#C9C4BB",
    fontStyle: italic ? "italic" : undefined,
    ...(side === "left" ? { left: 0 } : { right: 0 }),
  };
  return (
    <div style={box}>
      <span style={text}>{children}</span>
    </div>
  );
}
