// 枠つきの選択欄（プルダウン）。WBS の画面で使う。
// ENHA2-060 で、削除したタスク画面の部品からここへ移した。
//
// ブラウザ標準の <select> はOSごとに見た目が変わり、開いたときだけ他の画面と
// 雰囲気が違うものが出てしまう。ここでは他のプルダウン（CustomSelect・ステータス）
// と同じ見た目のメニューを自前で出す。
//
// メニューは body の直下に出し、ボタンの位置から position: fixed で置く
// （モーダルの中で開いても、モーダルの枠に切られない）。
import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown } from "lucide-react";

export interface PickerOption {
  value: string;
  label: string;
  /** 左に付ける丸の色（優先度など） */
  color?: string;
}

/** メニュー1件ぶんの高さ（見積り）。上に出すか下に出すかの判定に使う */
const ITEM_H = 32;
const MENU_MAX_H = 260;

interface MenuPos { top?: number; bottom?: number; left: number; width: number }

/** ボタンの下（入りきらなければ上）にメニューを出すための土台 */
function useAnchoredMenu(itemCount: number) {
  const [pos, setPos] = useState<MenuPos | null>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const open = pos !== null;
  const close = useCallback(() => setPos(null), []);

  const place = () => {
    const el = btnRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const h = Math.min(itemCount * ITEM_H + 8, MENU_MAX_H);
    const w = Math.max(r.width, 140);
    // 下に入りきらなければ上へ出す（最終行でも選択肢が見える）
    const up = window.innerHeight - r.bottom < h + 8 && r.top > h + 8;
    setPos(up
      ? { bottom: window.innerHeight - r.top + 4, left: r.left, width: w }
      : { top: r.bottom + 4, left: r.left, width: w });
  };

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target;
      if (!(t instanceof Node)) return;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      close();
    };
    const onScroll = (e: Event) => {
      // メニューの中のスクロールでは閉じない
      const t = e.target;
      if (t instanceof Node && menuRef.current?.contains(t)) return;
      close();
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", close);
    };
  }, [open, close]);

  return { pos, btnRef, menuRef, close, toggle: () => (open ? close() : place()) };
}

/** メニューの外枠。中身（行）は呼び出し側が描く */
function MenuPortal({ pos, menuRef, children }: {
  pos: MenuPos;
  menuRef: React.RefObject<HTMLDivElement>;
  children: React.ReactNode;
}) {
  return createPortal(
    <div ref={menuRef}
      style={{
        position: "fixed", top: pos.top, bottom: pos.bottom, left: pos.left, width: pos.width,
        zIndex: 400, background: "#FFF", border: "1px solid rgba(26,23,20,0.1)",
        borderRadius: 9, boxShadow: "0 10px 28px rgba(0,0,0,0.14)",
        maxHeight: MENU_MAX_H, overflowY: "auto", padding: 4,
      }}>
      {children}
    </div>,
    document.body,
  );
}

export function PickerCell({
  width, value, options, onChange, disabled, title, placeholder = "—", align = "left", textStyle,
}: {
  /** 省略すると中身に合わせて伸びる（フィルタなど） */
  width?: number;
  value: string;
  options: PickerOption[];
  onChange: (v: string) => void;
  disabled?: boolean;
  title?: string;
  /** 値が選択肢に無いときに出す文字 */
  placeholder?: string;
  align?: "left" | "center";
  /** 文字色など、欄ごとの味付け */
  textStyle?: React.CSSProperties;
  /**
   * 見た目の種類。今は chip（枠つき・▼は常時）だけ。
   * タスクの表のセル用の cell は、タスク画面と一緒に削除した（ENHA2-060）。
   */
  variant?: "chip";
}) {
  const { pos, btnRef, menuRef, close, toggle } = useAnchoredMenu(options.length);
  const selected = options.find(o => o.value === value);

  return (
    <span style={{ position: "relative", display: "inline-flex", alignItems: "center", flexShrink: 0, width }}>
      {/* 説明は data-tip（アプリのUI）。title だとブラウザ標準の見た目になる */}
      <button ref={btnRef} type="button" disabled={disabled} data-tip={title}
        onClick={toggle}
        onKeyDown={e => { if (e.key === "Escape") close(); }}
        style={{
          width: width ? "100%" : undefined,
          fontFamily: "inherit", cursor: disabled ? "default" : "pointer",
          display: "inline-flex", alignItems: "center", gap: 6,
          justifyContent: align === "center" ? "center" : "flex-start",
          textAlign: "left" as const,
          overflow: "hidden",
          whiteSpace: "nowrap",
          padding: "7px 10px", fontSize: 11.5, fontWeight: 600, color: "#6B6458",
          background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.1)", borderRadius: 8,
          ...textStyle,
        }}>
        {selected?.color && (
          <span style={{ width: 7, height: 7, borderRadius: "50%", background: selected.color, flexShrink: 0 }} />
        )}
        <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
          {selected?.label ?? placeholder}
        </span>
        <ChevronDown style={{ width: 11, height: 11, color: "#B0A9A4", flexShrink: 0, marginLeft: "auto" }} />
      </button>

      {pos && (
        <MenuPortal pos={pos} menuRef={menuRef}>
          {options.map(o => {
            const sel = o.value === value;
            return (
              <button key={o.value} type="button"
                onClick={() => { close(); if (!sel) onChange(o.value); }}
                style={{
                  display: "flex", alignItems: "center", gap: 7, width: "100%",
                  padding: "7px 9px", border: "none", borderRadius: 6, cursor: "pointer",
                  background: sel ? "#ECFDF5" : "transparent", textAlign: "left" as const,
                }}
                onMouseEnter={e => { if (!sel) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = sel ? "#ECFDF5" : "transparent"; }}>
                {o.color && <span style={{ width: 7, height: 7, borderRadius: "50%", background: o.color, flexShrink: 0 }} />}
                <span style={{ flex: 1, minWidth: 0, fontSize: 11.5, fontWeight: 600, color: sel ? "#059669" : "#1A1714", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {o.label}
                </span>
                {sel && <Check style={{ width: 11, height: 11, color: "#059669", flexShrink: 0 }} />}
              </button>
            );
          })}
        </MenuPortal>
      )}
    </span>
  );
}
