// ブランチ管理（ENHA2-061）の画面・モーダルで共用する色と小さな部品。
import { useLayoutEffect, useRef, type CSSProperties, type ReactNode } from "react";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";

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

/**
 * 行の中に置く小さなボタン。
 * loading … 押したあと待っている間。文字の横にぐるぐるを出し、押せなくする（薄くはしない。KAIZEN202612-069）
 */
export function SmallBtn({ disabled, loading = false, onClick, children, title }: { disabled?: boolean; loading?: boolean; onClick: () => void; children: ReactNode; title?: string }) {
  return (
    <button type="button" onClick={onClick} disabled={disabled || loading} title={title} aria-busy={loading || undefined} style={{
      fontSize: 11.5, fontWeight: 600, padding: "4px 10px", borderRadius: 7, cursor: loading ? "progress" : disabled ? "default" : "pointer",
      border: "1px solid rgba(26,23,20,0.15)", background: C.card, color: C.text, opacity: disabled && !loading ? 0.45 : 1, whiteSpace: "nowrap",
      display: "inline-flex", alignItems: "center", gap: 5,
    }}>{children}{loading && <BtnSpinner size={11} inFlex />}</button>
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

/**
 * 読み込みが終わってから出る欄の、読み込み中のスケルトン（KAIZEN202612-065）。
 * 前に読み終わったときの欄の高さで場所を取り、読み終わっても下の欄（チェックボックスなど）の位置を動かさない
 */
export function LoadingField({ label, height }: { label: string; height: number }) {
  return (
    <div data-loading-field="" aria-busy="true" style={{ height, overflow: "hidden", display: "flex", flexDirection: "column", gap: 7 }}>
      <span style={{ fontSize: 11, color: C.sub }}><InlineLoading label={label} size={12} /></span>
      {skeletonBars(height - 24).map((b, i) => (
        <div key={i} className="skeleton-shimmer" style={{ width: b.w, maxWidth: "100%", height: b.h, borderRadius: b.h > 20 ? 8 : 5, flexShrink: 0 }} />
      ))}
    </div>
  );
}

/** 欄の形（選ぶ欄・説明の行・入力欄）に似せた帯を、空きができないよう高さいっぱいまで並べる */
const BAR_PATTERN: { h: number; w: number | string }[] = [
  { h: 34, w: 280 }, { h: 10, w: "38%" }, { h: 30, w: 260 }, { h: 10, w: "62%" }, { h: 10, w: "48%" },
];
function skeletonBars(space: number) {
  const bars: { h: number; w: number | string }[] = [];
  for (let used = 0, i = 0; ; i++) {
    const b = BAR_PATTERN[i % BAR_PATTERN.length];
    if (bars.length > 0 && used + 7 + b.h > space) break;
    bars.push(b); used += (bars.length > 1 ? 7 : 0) + b.h;
  }
  return bars;
}

/** 読み終わった欄の高さ（欄の種類とリポジトリなどごと）。次に読み込むときの LoadingField の高さに使う */
const fieldHeights = new Map<string, number>();
/** 欄の高さを覚える。ref を読み終わった欄に付ける。height(初めの値) で、覚えた高さ（無ければ初めの値）を返す */
export const knownFieldHeight = (key: string) => fieldHeights.get(key) ?? null;
export function useFieldHeight(key: string | null, ready: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => { if (key && ready && ref.current) fieldHeights.set(key, ref.current.offsetHeight); });
  return { ref, height: (fallback: number) => (key ? fieldHeights.get(key) : undefined) ?? fallback };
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
