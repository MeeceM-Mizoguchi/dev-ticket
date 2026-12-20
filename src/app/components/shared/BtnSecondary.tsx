import { type ReactNode } from "react";
import { BtnSpinner } from "./PageLoader";

// loading: 処理中。BtnPrimary と同じく、文字は元のままで横にぐるぐるを出し、押せなくする（KAIZEN202612-043）。
export function BtnSecondary({ children, onClick, disabled = false, loading = false }: { children: ReactNode; onClick?: () => void; disabled?: boolean; loading?: boolean }) {
  const blocked = disabled || loading;
  return (
    <button type="button" onClick={onClick} disabled={blocked}
      style={{ padding: "9px 20px", background: "transparent", color: disabled ? "#C9C4BB" : "#6B6458", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "1px solid rgba(26,23,20,0.12)", cursor: disabled ? "not-allowed" : loading ? "progress" : "pointer", transition: "all 0.15s", opacity: disabled ? 0.6 : 1 }}
      onMouseEnter={e => { if (!blocked) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
      {children}{loading && <BtnSpinner />}
    </button>
  );
}
