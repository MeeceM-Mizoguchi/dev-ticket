import { type ReactNode } from "react";
import { BtnSpinner } from "./PageLoader";

// loading: 処理中。BtnPrimary と同じく、文字は元のままで横にぐるぐるを出し、押せなくする（KAIZEN202612-043）。
// size="sm": 高さ 28px の小さいボタン。帯（ヘッダーメッセージ）など高さの低い場所で使う（KAIZEN202612-102）。
export function BtnSecondary({ children, onClick, disabled = false, loading = false, size }: { children: ReactNode; onClick?: () => void; disabled?: boolean; loading?: boolean; size?: "sm" }) {
  const blocked = disabled || loading;
  const sm = size === "sm";
  return (
    <button type="button" onClick={onClick} disabled={blocked}
      style={{ ...(sm ? { display: "inline-flex", alignItems: "center", height: 28, boxSizing: "border-box" as const } : {}), padding: sm ? "0 14px" : "9px 20px", background: "transparent", color: disabled ? "#C9C4BB" : "#6B6458", fontSize: sm ? 12 : 13, fontWeight: 600, borderRadius: sm ? 8 : 10, border: "1px solid rgba(26,23,20,0.12)", cursor: disabled ? "not-allowed" : loading ? "progress" : "pointer", transition: "all 0.15s", opacity: disabled ? 0.6 : 1 }}
      onMouseEnter={e => { if (!blocked) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
      {children}{loading && <BtnSpinner />}
    </button>
  );
}
