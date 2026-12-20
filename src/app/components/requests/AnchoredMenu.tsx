// 依頼リストで使う、欄の下に開くメニューの枠。
// モーダルやパネルの枠（overflow）に切られないよう body の直下に出し、欄の位置から置き場所を決める。
// 重なりは、モーダル・パネルより上、トースト（9999）より下。
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { escStack } from "@/app/lib/escStack";

const GAP = 4;
const MARGIN = 8;
const MENU_Z = 9000;

type Pos = { top: number; left: number; maxHeight: number };

export function AnchoredMenu({ anchorRef, width, maxHeight = 320, align = "left", onClose, children }: {
  anchorRef: RefObject<HTMLElement | null>;
  width: number;
  maxHeight?: number;
  /** 欄のどちらの端にそろえるか */
  align?: "left" | "right";
  onClose: () => void;
  children: ReactNode;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<Pos | null>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;

  const placeRef = useRef(() => {});
  placeRef.current = () => {
    const anchor = anchorRef.current, menu = menuRef.current;
    if (!anchor || !menu) return;
    const r = anchor.getBoundingClientRect();
    const below = window.innerHeight - r.bottom - GAP - MARGIN;
    const above = r.top - GAP - MARGIN;
    const wanted = Math.min(menu.scrollHeight + 2, maxHeight);
    const down = wanted <= below || below >= above;
    const height = Math.min(wanted, Math.max(120, down ? below : above));
    const next = {
      top: down ? r.bottom + GAP : r.top - GAP - height,
      left: Math.max(MARGIN, Math.min(align === "right" ? r.right - width : r.left, window.innerWidth - width - MARGIN)),
      maxHeight: height,
    };
    setPos(cur => cur && cur.top === next.top && cur.left === next.left && cur.maxHeight === next.maxHeight ? cur : next);
  };
  // 選んだ人が増えると欄の高さが変わり、ボタンが動く。描くたびに置き直す
  useLayoutEffect(() => { placeRef.current(); });

  useEffect(() => {
    const close = () => closeRef.current();
    const place = () => placeRef.current();
    const onDown = (e: PointerEvent) => {
      if (!(e.target instanceof Node)) return;
      if (menuRef.current?.contains(e.target) || anchorRef.current?.contains(e.target)) return;
      close();
    };
    escStack.push(close);
    document.addEventListener("pointerdown", onDown, true);
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => {
      escStack.pop(close);
      document.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
    };
  }, [anchorRef]);

  return createPortal(
    <div ref={menuRef} data-request-menu=""
      // React のイベントはポータル越しでも親へ伝わる。行や名前の onClick まで届かせない
      onClick={e => e.stopPropagation()} onPointerDown={e => e.stopPropagation()}
      style={{
        position: "fixed", top: pos?.top ?? 0, left: pos?.left ?? 0, width, maxHeight: pos?.maxHeight ?? maxHeight,
        visibility: pos ? "visible" : "hidden", zIndex: MENU_Z, overflow: "hidden",
        display: "flex", flexDirection: "column",
        background: "#FFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, boxShadow: "0 10px 28px rgba(0,0,0,0.16)",
      }}>
      {children}
    </div>,
    document.body,
  );
}

export function MenuItem({ icon, children, onClick, danger = false }: {
  icon?: ReactNode; children: ReactNode; onClick: () => void; danger?: boolean;
}) {
  return (
    <button type="button" onClick={onClick}
      style={{
        display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "8px 10px", border: "none", borderRadius: 7,
        background: "transparent", cursor: "pointer", textAlign: "left", fontSize: 12.5, fontWeight: 600, fontFamily: "inherit",
        color: danger ? "#DC2626" : "#1A1714",
      }}
      onMouseEnter={e => { e.currentTarget.style.background = danger ? "#FEF2F2" : "#F4F5F6"; }}
      onMouseLeave={e => { e.currentTarget.style.background = "transparent"; }}>
      {icon}{children}
    </button>
  );
}
