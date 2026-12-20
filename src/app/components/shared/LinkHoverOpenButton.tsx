// 編集中のリッチテキストで、外部リンクにマウスを乗せたら「別タブで開く」ボタンを出す（KAIZEN202612-016）
//
// 編集中の外部リンクは、誤クリックでページを離れないよう ⌘/Ctrl+クリックでしか開かない
// （RichEditor の handleLinkClick）。その案内が画面に無く「リンクが壊れている」と見えるため、
// マウスを乗せたリンクのすぐ下にボタンを出して、普通のクリックでも開けるようにする。
//
// ・エディタの外枠（containerId）の中の <a> を mouseover / mouseout で検知する
// ・ボタンは document.body へ portal し position: fixed で置く（外枠の overflow: hidden に切られないため）
// ・ボタンの onMouseDown で preventDefault し、エディタのフォーカスとカーソル位置を動かさない
// ・内部リンクのチップとホワイトボードへのリンクは対象外（編集中でも普通のクリックで開けるため）
// ・readOnly 表示は呼び出し側で enabled=false にする（普通のクリックで開けるため）
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink } from "lucide-react";
import { openExternalUrl } from "@/lib/openExternal";
import { parseWhiteboardLink } from "@/app/lib/whiteboardLink";

// リンクからボタンへマウスを動かす間の猶予（ミリ秒）
const HIDE_DELAY_MS = 250;

const IS_MAC = typeof navigator !== "undefined" && /Mac|iP(hone|ad|od)/.test(navigator.platform || navigator.userAgent);
const HINT_TEXT = IS_MAC ? "⌘＋クリックでも開けます" : "Ctrl＋クリックでも開けます";

interface Shown {
  anchor: HTMLAnchorElement;
  href: string;
  top: number;
  left: number;
}

// ボタンを出してよい外部リンクなら <a> を返す
function findTargetAnchor(target: EventTarget | null, container: HTMLElement): HTMLAnchorElement | null {
  if (!(target instanceof Element)) return null;
  const anchor = target.closest("a");
  if (!anchor || !container.contains(anchor)) return null;
  // 本文（ProseMirror）の中のリンクだけ
  if (!anchor.closest(".ProseMirror")) return null;
  const href = anchor.getAttribute("href");
  if (!href) return null;
  if (anchor.closest(".internal-link-chip")) return null;
  if (parseWhiteboardLink(href)) return null;
  return anchor;
}

// リンクが折り返して複数行になっている場合は、マウスが乗っている行の直下に出す
function pickRect(anchor: HTMLAnchorElement, x: number, y: number): DOMRect {
  const rects = Array.from(anchor.getClientRects());
  const hit = rects.find(r => x >= r.left && x <= r.right && y >= r.top && y <= r.bottom);
  return hit ?? rects[rects.length - 1] ?? anchor.getBoundingClientRect();
}

export function LinkHoverOpenButton({ containerId, enabled }: { containerId: string; enabled: boolean }) {
  const [shown, setShown] = useState<Shown | null>(null);
  const [hintOpen, setHintOpen] = useState(false);
  const hideTimerRef = useRef<number | null>(null);

  const cancelHide = () => {
    if (hideTimerRef.current != null) {
      window.clearTimeout(hideTimerRef.current);
      hideTimerRef.current = null;
    }
  };
  const hideNow = () => {
    cancelHide();
    setShown(null);
    setHintOpen(false);
  };
  const scheduleHide = () => {
    cancelHide();
    hideTimerRef.current = window.setTimeout(() => {
      hideTimerRef.current = null;
      setShown(null);
      setHintOpen(false);
    }, HIDE_DELAY_MS);
  };

  useEffect(() => {
    if (!enabled) { hideNow(); return; }
    const container = document.getElementById(containerId);
    if (!container) return;

    const onOver = (e: MouseEvent) => {
      const anchor = findTargetAnchor(e.target, container);
      if (!anchor) return;
      cancelHide();
      const rect = pickRect(anchor, e.clientX, e.clientY);
      const href = anchor.getAttribute("href") ?? "";
      setShown(prev => (prev && prev.anchor === anchor ? prev : { anchor, href, top: rect.bottom + 2, left: rect.left }));
    };
    const onOut = (e: MouseEvent) => {
      const anchor = findTargetAnchor(e.target, container);
      if (!anchor) return;
      // リンクの中の子要素どうしの移動は「離れた」とみなさない
      if (e.relatedTarget instanceof Node && anchor.contains(e.relatedTarget)) return;
      scheduleHide();
    };
    // 画面（エディタ内のスクロール領域を含む）をスクロールしたら消す
    const onScroll = () => hideNow();

    container.addEventListener("mouseover", onOver);
    container.addEventListener("mouseout", onOut);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      container.removeEventListener("mouseover", onOver);
      container.removeEventListener("mouseout", onOut);
      window.removeEventListener("scroll", onScroll, true);
      hideNow();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [containerId, enabled]);

  if (!enabled || !shown) return null;

  const handleOpen = () => {
    const href = shown.anchor.getAttribute("href") || shown.href;
    hideNow();
    void openExternalUrl(href);
  };

  return createPortal(
    <div
      style={{ position: "fixed", top: shown.top, left: shown.left, zIndex: 10000, display: "flex", alignItems: "center", gap: 6 }}
      onMouseEnter={cancelHide}
      onMouseLeave={scheduleHide}
    >
      <button
        type="button"
        // エディタのフォーカスとカーソル位置を奪わない
        onMouseDown={e => e.preventDefault()}
        onClick={handleOpen}
        onMouseEnter={() => setHintOpen(true)}
        onMouseLeave={() => setHintOpen(false)}
        style={{
          display: "inline-flex", alignItems: "center", gap: 4,
          padding: "3px 8px", fontSize: 11, fontWeight: 600, lineHeight: 1.4,
          color: "#1A1714", background: "#FFF",
          border: "1px solid rgba(26,23,20,0.15)", borderRadius: 6,
          boxShadow: "0 2px 8px rgba(26,23,20,0.12)", cursor: "pointer", whiteSpace: "nowrap",
        }}
      >
        <ExternalLink style={{ width: 11, height: 11 }} aria-hidden />
        別タブで開く
      </button>
      {hintOpen && (
        <span
          role="tooltip"
          style={{
            padding: "3px 8px", fontSize: 11, lineHeight: 1.4, color: "#FFF",
            background: "rgba(26,23,20,0.88)", borderRadius: 6, whiteSpace: "nowrap", pointerEvents: "none",
          }}
        >
          {HINT_TEXT}
        </span>
      )}
    </div>,
    document.body,
  );
}
