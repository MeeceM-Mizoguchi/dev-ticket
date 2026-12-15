// 依頼リストの一括操作のバー（ENHA2-060-5）。
// 見た目はスプリント一覧のバー（sprints/BulkActionBar.tsx）に合わせる。
// あちらはチケット用のボタンが固定で入っているので、部品は分けて、チケット側の動きは変えない。
import { Link2, PauseCircle, Trash2, Undo2, X } from "lucide-react";

const btnBase = {
  display: "flex", alignItems: "center", gap: 5, padding: "8px 12px",
  fontSize: 12.5, fontWeight: 700, borderRadius: 10, border: "none",
  whiteSpace: "nowrap", flexShrink: 0, cursor: "pointer", transition: "all 0.15s", fontFamily: "inherit",
} as const;

const NEUTRAL = { background: "rgba(255,255,255,0.10)", color: "#F3F4F6", border: "1px solid rgba(255,255,255,0.16)" };
const DANGER = { background: "rgba(220,38,38,0.16)", color: "#FCA5A5", border: "1px solid rgba(220,38,38,0.35)" };

export function RequestBulkBar({ count, onCopyLinks, onHold, onWithdraw, onDelete, onClear, disabled = false }: {
  count: number;
  onCopyLinks: () => void;
  onHold: () => void;
  onWithdraw: () => void;
  onDelete: () => void;
  onClear: () => void;
  disabled?: boolean;
}) {
  if (count === 0) return null;
  const neutral = (label: string, Icon: typeof Link2, onClick: () => void, tip: string) => (
    <button type="button" disabled={disabled} onClick={onClick} title={tip}
      style={{ ...btnBase, ...NEUTRAL, opacity: disabled ? 0.6 : 1, cursor: disabled ? "not-allowed" : "pointer" }}
      onMouseEnter={e => { if (!disabled) e.currentTarget.style.background = "rgba(255,255,255,0.18)"; }}
      onMouseLeave={e => { e.currentTarget.style.background = NEUTRAL.background; }}>
      <Icon style={{ width: 14, height: 14 }} />{label}
    </button>
  );
  return (
    <div data-request-bulk-bar="" style={{ position: "fixed", left: "50%", bottom: 24, transform: "translateX(-50%)", zIndex: 250, display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", width: "max-content", background: "#1A1714", borderRadius: 14, boxShadow: "0 12px 40px rgba(0,0,0,0.28), 0 2px 8px rgba(0,0,0,0.16)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, paddingLeft: 4, paddingRight: 2 }}>
        <span style={{ display: "flex", alignItems: "center", justifyContent: "center", minWidth: 22, height: 22, padding: "0 6px", borderRadius: 999, background: "#059669", color: "#fff", fontSize: 12, fontWeight: 800 }}>{count}</span>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "#F3F4F6", whiteSpace: "nowrap" }}>件選択中</span>
      </div>

      <div style={{ width: 1, height: 22, flexShrink: 0, background: "rgba(255,255,255,0.14)" }} />

      {neutral("リンクをコピー", Link2, onCopyLinks, "選んだ依頼のリンクを、1行に1件でコピー")}
      {neutral("保留にする", PauseCircle, onHold, "依頼者と依頼先が使えます")}
      {neutral("取り下げる", Undo2, onWithdraw, "依頼者だけが使えます")}

      <button type="button" disabled={disabled} onClick={onDelete} title="依頼者だけが使えます"
        style={{ ...btnBase, ...DANGER, opacity: disabled ? 0.6 : 1, cursor: disabled ? "not-allowed" : "pointer" }}
        onMouseEnter={e => { if (!disabled) { e.currentTarget.style.background = "#DC2626"; e.currentTarget.style.color = "#fff"; } }}
        onMouseLeave={e => { e.currentTarget.style.background = DANGER.background; e.currentTarget.style.color = DANGER.color; }}>
        <Trash2 style={{ width: 14, height: 14 }} />削除
      </button>

      <div style={{ width: 1, height: 22, flexShrink: 0, background: "rgba(255,255,255,0.14)" }} />

      <button type="button" onClick={onClear} title="選択を解除" aria-label="選択を解除"
        style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, flexShrink: 0, borderRadius: 9, border: "none", background: "transparent", color: "#B0A9A4", cursor: "pointer" }}
        onMouseEnter={e => { e.currentTarget.style.background = "rgba(255,255,255,0.10)"; e.currentTarget.style.color = "#fff"; }}
        onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#B0A9A4"; }}>
        <X style={{ width: 16, height: 16 }} />
      </button>
    </div>
  );
}
