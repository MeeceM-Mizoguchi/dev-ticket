// ブランチ管理（ENHA2-061）の画面・モーダルで共用する色と小さな部品。
import type { CSSProperties, ReactNode } from "react";
import { BtnSpinner } from "@/app/components/shared/PageLoader";

export const MONO = "var(--font-mono)";
export const C = {
  text: "#1A1714", sub: "#8A837B", line: "rgba(26,23,20,0.10)", bg: "#F9F8F6", card: "#FFFFFF",
  blue: "#2563EB", blueBg: "#EFF4FF", green: "#15803D", greenBg: "#ECFDF3",
  amber: "#B45309", amberBg: "#FFF7E6", red: "#B91C1C", redBg: "#FEF2F2", prod: "#7C3AED", prodBg: "#F5F0FF",
  teal: "#0F766E", tealBg: "#E6F6F4",
};

export const radioLabel: CSSProperties = { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, color: C.text, cursor: "pointer" };

export function Chip({ tone, children }: { tone: "blue" | "green" | "amber" | "gray" | "prod" | "teal"; children: ReactNode }) {
  const t = { blue: [C.blueBg, C.blue], green: [C.greenBg, C.green], amber: [C.amberBg, C.amber], gray: ["#EEECE9", "#6B6458"], prod: [C.prodBg, C.prod], teal: [C.tealBg, C.teal] }[tone];
  return <span style={{ fontSize: 10.5, fontWeight: 600, background: t[0], color: t[1], borderRadius: 999, padding: "2px 8px", whiteSpace: "nowrap" }}>{children}</span>;
}

export function Notice({ tone, children }: { tone: "red" | "amber"; children: ReactNode }) {
  const t = { red: [C.redBg, "#F5C2C2", C.red], amber: [C.amberBg, "#F5D9A8", C.text] }[tone];
  return <div style={{ background: t[0], border: `1px solid ${t[1]}`, color: t[2], borderRadius: 8, padding: "8px 10px", fontSize: 12, margin: "8px 0", lineHeight: 1.6 }}>{children}</div>;
}

/** 行の中に置く小さなボタン */
export function SmallBtn({ disabled, onClick, children, title }: { disabled?: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled} title={title} style={{
      fontSize: 11.5, fontWeight: 600, padding: "4px 10px", borderRadius: 7, cursor: disabled ? "default" : "pointer",
      border: "1px solid rgba(26,23,20,0.15)", background: C.card, color: C.text, opacity: disabled ? 0.45 : 1, whiteSpace: "nowrap",
      display: "inline-flex", alignItems: "center", gap: 5,
    }}>{children}</button>
  );
}

/** モーダルの下に置く、その画面の主なボタン（マージの確認と同じ見た目） */
export function PrimaryBtn({ onClick, disabled = false, loading = false, children }: { onClick: () => void; disabled?: boolean; loading?: boolean; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled || loading}
      style={{ padding: "9px 20px", background: disabled ? "#9CA3AF" : "#1F2328", color: "#fff", fontSize: 13, fontWeight: 700, borderRadius: 10, border: "none", cursor: disabled ? "not-allowed" : loading ? "progress" : "pointer" }}>
      {children}{loading && <BtnSpinner />}
    </button>
  );
}

/** 文の中に置くリンクの見た目のボタン */
export function LinkBtn({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      style={{ background: "none", border: "none", padding: 0, color: C.blue, textDecoration: "underline", cursor: "pointer", fontSize: 12 }}>{children}</button>
  );
}

export const Code = ({ children }: { children: ReactNode }) => (
  <code style={{ fontFamily: MONO, background: "#F3F4F6", padding: "1px 5px", borderRadius: 4, fontSize: 12, wordBreak: "break-all" }}>{children}</code>
);
