// 「？」のマークにマウスを乗せたときに、白い枠で説明を出す共通部品（KAIZEN202612-065）。
//
// 欄の下に説明の文を並べると、画面の高さが足りずにスクロールが出る。説明はここへ外に出し、
// 画面には選ぶもの（プルダウン・チェック・入力欄）だけを残すために使う。
//
//   <HelpPopover title="ステータスの更新">説明の文や箇条書き</HelpPopover>
//
//   ・乗せて少し待つと出る。枠の上へマウスを移しても消えない（中の文を選んでコピーできる）
//   ・キーボードで「？」に移ったときも出る。Esc で閉じる
//   ・枠は body の直下に出し、position: fixed で置く（モーダルやスクロールする欄に切られない）。
//     置き場所は「？」の右。右に入らなければ左。上下は画面の中に収める
//   ・重なりの順番は、モーダル（300〜400台）より上、トースト（9999）より下
//
// HoverTip（黒くて小さい吹き出し・上下に出す）は1〜2行の補足用。こちらは数行〜十数行の説明用。
import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { CircleHelp } from "lucide-react";
import { escStack } from "@/app/lib/escStack";

const OPEN_DELAY_MS = 150;
const CLOSE_GRACE_MS = 180;
const WIDTH = 360;
const GAP = 8;
const MARGIN = 8;
const Z_INDEX = 9000;

type Placed = { top: number; left: number };

export function HelpPopover({ title, children, size = 14, color = "#9E9690", label }: {
  /** 枠の見出し（省くと見出し無し） */
  title?: string;
  children: ReactNode;
  /** マークの大きさ（px） */
  size?: number;
  color?: string;
  /** 読み上げ用の名前。省くと「{title}の説明」 */
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [placed, setPlaced] = useState<Placed | null>(null);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const id = useId();

  const clearTimers = () => {
    if (openTimer.current) { window.clearTimeout(openTimer.current); openTimer.current = null; }
    if (closeTimer.current) { window.clearTimeout(closeTimer.current); closeTimer.current = null; }
  };
  const show = (delay: number) => {
    clearTimers();
    openTimer.current = window.setTimeout(() => setOpen(true), delay);
  };
  const hide = () => {
    clearTimers();
    closeTimer.current = window.setTimeout(() => setOpen(false), CLOSE_GRACE_MS);
  };
  useEffect(() => () => clearTimers(), []);

  /** 「？」の位置から置き場所を決める。右に入らなければ左、上下は画面の中に収める */
  const place = useCallback(() => {
    const a = anchorRef.current?.getBoundingClientRect();
    const box = boxRef.current;
    if (!a || !box) return;
    const { width, height } = box.getBoundingClientRect();
    const fitsRight = a.right + GAP + width <= window.innerWidth - MARGIN;
    const fitsLeft = a.left - GAP - width >= MARGIN;
    const left = fitsRight || !fitsLeft
      ? Math.min(a.right + GAP, Math.max(MARGIN, window.innerWidth - width - MARGIN))
      : a.left - GAP - width;
    const top = Math.min(Math.max(MARGIN, a.top - 10), Math.max(MARGIN, window.innerHeight - height - MARGIN));
    setPlaced({ top, left });
  }, []);

  useLayoutEffect(() => {
    if (!open) { setPlaced(null); return; }
    place();
  }, [open, place]);

  // 開いている間は、画面のスクロールや大きさの変更で置き直す。
  // Esc は escStack に積み、モーダルより先に説明の枠だけを閉じる
  useEffect(() => {
    if (!open) return;
    const close = () => { clearTimers(); setOpen(false); };
    escStack.push(close);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      escStack.pop(close);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [open, place]);

  return (
    <>
      <button
        ref={anchorRef}
        type="button"
        aria-label={label ?? (title ? `${title}の説明` : "説明")}
        aria-describedby={open ? id : undefined}
        onMouseEnter={() => show(OPEN_DELAY_MS)}
        onMouseLeave={hide}
        onFocus={() => show(0)}
        onBlur={hide}
        // label の中に置いたときに、押してもチェックが切り替わらないようにする
        onClick={e => { e.preventDefault(); e.stopPropagation(); show(0); }}
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
          width: size + 4, height: size + 4, padding: 0, border: "none", background: "none",
          color: open ? "#059669" : color, cursor: "help", verticalAlign: "middle", borderRadius: "50%",
        }}
      >
        <CircleHelp style={{ width: size, height: size }} />
      </button>
      {open && createPortal(
        <div
          ref={boxRef}
          id={id}
          role="tooltip"
          data-help-popover=""
          onMouseEnter={() => clearTimers()}
          onMouseLeave={hide}
          onMouseDown={e => e.stopPropagation()}
          onClick={e => e.stopPropagation()}
          style={{
            position: "fixed", top: placed?.top ?? 0, left: placed?.left ?? 0, zIndex: Z_INDEX,
            visibility: placed ? "visible" : "hidden",
            width: WIDTH, maxWidth: `calc(100vw - ${MARGIN * 2}px)`, maxHeight: `calc(100vh - ${MARGIN * 2}px)`, overflowY: "auto",
            background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 12,
            boxShadow: "0 16px 48px rgba(0,0,0,0.20)", padding: "13px 15px",
            fontSize: 11.5, lineHeight: 1.8, color: "#4B4640", textAlign: "left", fontWeight: 400,
            whiteSpace: "normal", cursor: "text", userSelect: "text",
          }}
        >
          {title && <p style={{ fontSize: 12, fontWeight: 800, color: "#1A1714", marginBottom: 6 }}>{title}</p>}
          {children}
        </div>,
        document.body,
      )}
    </>
  );
}
