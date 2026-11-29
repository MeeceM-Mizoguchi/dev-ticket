import { useRef, useState } from "react";
import { X, Plus } from "lucide-react";
import { useTabs, MAX_TABS } from "@/app/contexts/TabContext";
import { TruncatedText } from "@/app/components/shared/TruncatedText";

/** タブの帯の、タブどうしのすき間（flex の gap） */
const TAB_GAP = 2;

/**
 * ENHA2-059-3 × で閉じたあと、カーソルが帯の中にある間だけ止めておく幅。
 * 閉じたタブの場所へ寄ってきたタブを閉じたタブと同じ幅にして、次の × をカーソルの下に置く。
 * 「＋」も元の場所に止めるため、その前に空き（plusSpacer）を置く。
 */
type FrozenWidths = { widths: Map<string, number>; plusSpacer: number };

// アプリ内タブバー（Mac/iPad 版・PCのブラウザ）。ブラウザのタブを模した見た目。
export function TabBar() {
  const tabs = useTabs();
  const tabEls = useRef(new Map<string, HTMLDivElement>());
  /** Shift＋クリックで選んでいるタブ（選択の起点のタブを含む） */
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  /** 前にクリックしたタブ（Shift＋クリックの起点） */
  const anchorRef = useRef<string | null>(null);
  const [frozen, setFrozen] = useState<FrozenWidths | null>(null);

  if (!tabs) return null;

  const { tabs: list, activeId, activateTab, closeTabs, openTab, loadingIds } = tabs;
  const canAdd = list.length < MAX_TABS;

  /** 閉じる前に各タブの幅を測り、閉じたあとの幅と「＋」の前の空きを決める */
  const freezeFor = (closing: Set<string>) => {
    const widths = new Map<string, number>();
    for (const t of list) {
      const el = tabEls.current.get(t.id);
      if (el) widths.set(t.id, el.getBoundingClientRect().width);
    }
    const remaining = list.filter(t => !closing.has(t.id));
    // 1枚だけ閉じたときは、閉じたタブの場所へ寄ってくるタブを、閉じたタブと同じ幅にする
    if (closing.size === 1) {
      const [closedId] = [...closing];
      const idx = list.findIndex(t => t.id === closedId);
      const slid = list[idx + 1];
      const w = widths.get(closedId);
      if (slid && w !== undefined) widths.set(slid.id, w);
    }
    const rowWidth = (ids: string[]) =>
      ids.reduce((sum, id) => sum + (widths.get(id) ?? 0), 0) + TAB_GAP * Math.max(0, ids.length - 1);
    const before = list.reduce((sum, t) => sum + (tabEls.current.get(t.id)?.getBoundingClientRect().width ?? 0), 0)
      + TAB_GAP * Math.max(0, list.length - 1);
    const after = rowWidth(remaining.map(t => t.id));
    // 空きそのものも flex の要素なので、gap の分を差し引く
    const plusSpacer = Math.max(0, before - after - TAB_GAP);
    for (const id of closing) widths.delete(id);
    setFrozen({ widths, plusSpacer });
  };

  const close = (ids: string[]) => {
    const closing = new Set(ids);
    freezeFor(closing);
    setSelected(prev => {
      if (![...prev].some(id => closing.has(id))) return prev;
      return new Set([...prev].filter(id => !closing.has(id)));
    });
    if (anchorRef.current && closing.has(anchorRef.current)) anchorRef.current = null;
    closeTabs(ids);
  };

  const onTabClick = (id: string, shift: boolean) => {
    if (shift) {
      // 前にクリックしたタブ（無ければ表に出ているタブ）から押したタブまでを選ぶ
      const from = list.findIndex(t => t.id === (anchorRef.current ?? activeId));
      const to = list.findIndex(t => t.id === id);
      if (from !== -1 && to !== -1) {
        const [a, b] = from < to ? [from, to] : [to, from];
        setSelected(new Set(list.slice(a, b + 1).map(t => t.id)));
      }
      activateTab(id);
      return;
    }
    anchorRef.current = id;
    setSelected(new Set());
    activateTab(id);
  };

  return (
    <div
      // カーソルが帯から出たら、タブの幅と「＋」の場所を元に戻す
      onMouseLeave={() => setFrozen(null)}
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: TAB_GAP,
        height: 40,
        flexShrink: 0,
        padding: "0 8px",
        background: "#ECECEC",
        borderBottom: "1px solid rgba(26,23,20,0.10)",
        overflowX: "auto",
        overflowY: "hidden",
      }}
    >
      {list.map((t) => {
        const active = t.id === activeId;
        const isSelected = selected.size > 1 && selected.has(t.id);
        const frozenWidth = frozen?.widths.get(t.id);
        const closeIds = isSelected ? [...selected] : [t.id];
        const restBg = isSelected ? "#ECFDF5" : "transparent";
        return (
          <div
            key={t.id}
            ref={(el) => { if (el) tabEls.current.set(t.id, el); else tabEls.current.delete(t.id); }}
            // Shift＋クリックで文字が選ばれないように
            onMouseDown={(e) => { if (e.shiftKey) e.preventDefault(); }}
            onClick={(e) => onTabClick(t.id, e.shiftKey)}
            onAuxClick={(e) => {
              // 中クリックで閉じる(ブラウザ同等)
              if (e.button === 1) {
                e.preventDefault();
                close([t.id]);
              }
            }}
            title={t.path}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              // ふだんは見出しの長さで 120〜220px。止めているときだけ測った幅にする
              // （測った幅と同じになるよう、そのときだけ border-box）
              ...(frozenWidth !== undefined
                ? { width: frozenWidth, minWidth: frozenWidth, maxWidth: frozenWidth, boxSizing: "border-box" as const, flexShrink: 0 }
                : { maxWidth: 220, minWidth: 120 }),
              height: 32,
              padding: "0 8px 0 12px",
              borderRadius: "10px 10px 0 0",
              background: active ? "#FFFFFF" : restBg,
              border: active ? "1px solid rgba(26,23,20,0.10)" : "1px solid transparent",
              borderBottom: "none",
              // 選んだタブは上の端に緑の線
              boxShadow: isSelected ? "inset 0 2px 0 #059669" : undefined,
              cursor: "pointer",
              userSelect: "none",
              transition: "background 0.12s",
            }}
            onMouseEnter={(e) => {
              if (!active) (e.currentTarget as HTMLElement).style.background = isSelected ? "#D1FAE5" : "rgba(255,255,255,0.55)";
            }}
            onMouseLeave={(e) => {
              if (!active) (e.currentTarget as HTMLElement).style.background = restBg;
            }}
          >
            {/* ENHA2-059-2 画面を組み立てている間は、見出しに小さなくるくるを出す */}
            {loadingIds.has(t.id) && (
              <span
                aria-label="読み込み中"
                style={{ width: 11, height: 11, flexShrink: 0, border: "2px solid rgba(5,150,105,0.18)", borderTop: "2px solid #059669", borderRadius: "50%", animation: "pageloader-spin 0.75s linear infinite" }}
              />
            )}
            <TruncatedText
              text={t.title}
              style={{
                flex: 1,
                fontSize: 12.5,
                fontWeight: active ? 700 : 500,
                color: active ? "#1A1714" : "#6B6458",
              }}
            />
            <button
              onClick={(e) => {
                e.stopPropagation();
                close(closeIds);
              }}
              aria-label={isSelected ? `選んだ${closeIds.length}枚のタブを閉じる` : "タブを閉じる"}
              title={isSelected ? `選んだ${closeIds.length}枚のタブを閉じる` : undefined}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                width: 18,
                height: 18,
                borderRadius: 6,
                border: "none",
                background: "transparent",
                cursor: "pointer",
                flexShrink: 0,
                color: "#9E9690",
              }}
              onMouseEnter={(e) => {
                (e.currentTarget as HTMLElement).style.background = "rgba(26,23,20,0.08)";
              }}
              onMouseLeave={(e) => {
                (e.currentTarget as HTMLElement).style.background = "transparent";
              }}
            >
              <X style={{ width: 13, height: 13 }} />
            </button>
          </div>
        );
      })}
      {loadingIds.size > 0 && <style>{`@keyframes pageloader-spin { to { transform: rotate(360deg); } }`}</style>}
      {/* 閉じたあと、カーソルが帯の中にある間は「＋」を元の場所に止めておく */}
      {frozen && frozen.plusSpacer > 0 && <div aria-hidden style={{ width: frozen.plusSpacer, flexShrink: 0 }} />}
      {canAdd && (
        <button
          onClick={() => openTab("/dashboard")}
          aria-label="新しいタブ"
          title="新しいタブ (⌘T)"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            width: 28,
            height: 28,
            marginBottom: 2,
            marginLeft: 4,
            borderRadius: 8,
            border: "none",
            background: "transparent",
            cursor: "pointer",
            flexShrink: 0,
            color: "#6B6458",
          }}
          onMouseEnter={(e) => {
            (e.currentTarget as HTMLElement).style.background = "rgba(26,23,20,0.08)";
          }}
          onMouseLeave={(e) => {
            (e.currentTarget as HTMLElement).style.background = "transparent";
          }}
        >
          <Plus style={{ width: 16, height: 16 }} />
        </button>
      )}
    </div>
  );
}
