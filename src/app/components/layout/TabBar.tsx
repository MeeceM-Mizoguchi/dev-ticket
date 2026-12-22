import { useRef, useState } from "react";
import { X, Plus, ChevronDown, ChevronRight } from "lucide-react";
import { useTabs, MAX_TABS, tabTitleParts, type Tab } from "@/app/contexts/TabContext";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { TAB_BAR_HEIGHT, TAB_MODAL_STRIP_Z } from "@/app/components/shared/ModalLayer";

/** タブの帯の、タブどうしのすき間（flex の gap） */
const TAB_GAP = 2;

/**
 * ENHA2-059-3 × で閉じたあと、カーソルが帯の中にある間だけ止めておく幅。
 * 閉じたタブの場所へ寄ってきたタブを閉じたタブと同じ幅にして、次の × をカーソルの下に置く。
 * 「＋」も元の場所に止めるため、その前に空き（plusSpacer）を置く。
 */
type FrozenWidths = { widths: Map<string, number>; plusSpacer: number };

/**
 * KAIZEN202612-008 帯に並べるもの。同じプロジェクトのタブは、そのプロジェクトの最初のタブの位置に
 * まとめて並べ、先頭に見出しを置く。プロジェクトが無い画面のタブは、まとめずに1枚ずつ置く。
 * 並べ替えるのは表示だけで、保存しているタブの並び（tabs）は変えない。
 */
type BarItem = { kind: "tab"; tab: Tab } | { kind: "group"; project: string; tabs: Tab[] };

function groupTabs(list: Tab[]): BarItem[] {
  const items: BarItem[] = [];
  const groups = new Map<string, Tab[]>();
  for (const t of list) {
    const { project } = tabTitleParts(t.path);
    if (!project) { items.push({ kind: "tab", tab: t }); continue; }
    const g = groups.get(project);
    if (g) { g.push(t); continue; }
    const tabsOfGroup = [t];
    groups.set(project, tabsOfGroup);
    items.push({ kind: "group", project, tabs: tabsOfGroup });
  }
  return items;
}

/** 見出しの要素を、タブの要素と同じ Map で測るためのキー */
const headKey = (project: string) => `group:${project}`;

// アプリ内タブバー（Mac/iPad 版・PCのブラウザ）。ブラウザのタブを模した見た目。
export function TabBar({ modalOpen = false }: {
  /** KAIZEN202612-078 表のタブでモーダルを開いている（帯が幕と同じ色の覆いで暗くなっている） */
  modalOpen?: boolean;
} = {}) {
  const tabs = useTabs();
  const tabEls = useRef(new Map<string, HTMLElement>());
  /** KAIZEN202612-078 マウスを乗せているタブ。モーダルを開いている間は、覆いの上に出して明るく見せる */
  const [hoverId, setHoverId] = useState<string | null>(null);
  /** Shift＋クリックで選んでいるタブ（選択の起点のタブを含む） */
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  /** 前にクリックしたタブ（Shift＋クリックの起点） */
  const anchorRef = useRef<string | null>(null);
  const [frozen, setFrozen] = useState<FrozenWidths | null>(null);

  if (!tabs) return null;

  const { tabs: list, activeId, activateTab, closeTabs, openTab, loadingIds, collapsedGroups, toggleGroup } = tabs;
  const canAdd = list.length < MAX_TABS;

  // KAIZEN202612-008 プロジェクトごとにまとめた並び。閉じたまとまりは、いま見ているタブだけを残す
  const items = groupTabs(list);
  const shownTabsOf = (it: Extract<BarItem, { kind: "group" }>) =>
    collapsedGroups.has(it.project) ? it.tabs.filter(t => t.id === activeId) : it.tabs;
  /** 帯に見えている順のタブ（Shift＋クリックの範囲・× で閉じたあとに寄ってくるタブに使う） */
  const visibleTabs = items.flatMap(it => (it.kind === "tab" ? [it.tab] : shownTabsOf(it)));
  /** 帯に見えている順の要素（見出しを含む）。キーは tabEls と同じ */
  const visibleKeys = items.flatMap(it => (it.kind === "tab" ? [it.tab.id] : [headKey(it.project), ...shownTabsOf(it).map(t => t.id)]));

  /** 閉じる前に各タブの幅を測り、閉じたあとの幅と「＋」の前の空きを決める */
  const freezeFor = (closing: Set<string>) => {
    const widths = new Map<string, number>();
    for (const key of visibleKeys) {
      const el = tabEls.current.get(key);
      if (el) widths.set(key, el.getBoundingClientRect().width);
    }
    // 閉じたあとも残る要素。まとまりのタブがすべて閉じると、見出しも消える
    const remainingTabs = new Set(list.filter(t => !closing.has(t.id)).map(t => t.id));
    const remaining = items.flatMap(it => {
      if (it.kind === "tab") return remainingTabs.has(it.tab.id) ? [it.tab.id] : [];
      if (!it.tabs.some(t => remainingTabs.has(t.id))) return [];
      return [headKey(it.project), ...shownTabsOf(it).filter(t => remainingTabs.has(t.id)).map(t => t.id)];
    });
    // 1枚だけ閉じたときは、閉じたタブの場所へ寄ってくるタブを、閉じたタブと同じ幅にする
    if (closing.size === 1) {
      const [closedId] = [...closing];
      const idx = visibleTabs.findIndex(t => t.id === closedId);
      const slid = idx === -1 ? undefined : visibleTabs[idx + 1];
      const w = widths.get(closedId);
      if (slid && w !== undefined) widths.set(slid.id, w);
    }
    const rowWidth = (ids: string[]) =>
      ids.reduce((sum, id) => sum + (widths.get(id) ?? 0), 0) + TAB_GAP * Math.max(0, ids.length - 1);
    const before = visibleKeys.reduce((sum, key) => sum + (tabEls.current.get(key)?.getBoundingClientRect().width ?? 0), 0)
      + TAB_GAP * Math.max(0, visibleKeys.length - 1);
    const after = rowWidth(remaining);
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
    // KAIZEN202612-075 処理中・入力中のモーダルがあって閉じなかったときは、止めた幅を戻す
    if (!closeTabs(ids)) setFrozen(null);
  };

  const onTabClick = (id: string, shift: boolean) => {
    if (shift) {
      // 前にクリックしたタブ（無ければ表に出ているタブ）から押したタブまでを、帯に見えている順で選ぶ
      const from = visibleTabs.findIndex(t => t.id === (anchorRef.current ?? activeId));
      const to = visibleTabs.findIndex(t => t.id === id);
      if (from !== -1 && to !== -1) {
        const [a, b] = from < to ? [from, to] : [to, from];
        setSelected(new Set(visibleTabs.slice(a, b + 1).map(t => t.id)));
      }
      activateTab(id);
      return;
    }
    anchorRef.current = id;
    setSelected(new Set());
    activateTab(id);
  };

  /** タブ1枚。label … 帯に出す名前（まとまりの中では画面の名前だけ） */
  const renderTab = (t: Tab, label: string) => {
    const active = t.id === activeId;
    const isSelected = selected.size > 1 && selected.has(t.id);
    const frozenWidth = frozen?.widths.get(t.id);
    const closeIds = isSelected ? [...selected] : [t.id];
    const restBg = isSelected ? "#ECFDF5" : "transparent";
    // KAIZEN202612-078 モーダルを開いている間にマウスを乗せたタブは、覆いの上に出す。
    // 下の帯は暗いままなので、背景は透けない色にする（ふだんの半透明の白を帯の色に重ねた色）
    const lifted = modalOpen && hoverId === t.id;
    const hoverBg = isSelected ? "#D1FAE5" : modalOpen ? "#F6F6F6" : "rgba(255,255,255,0.55)";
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
          background: active ? "#FFFFFF" : lifted ? hoverBg : restBg,
          border: active ? "1px solid rgba(26,23,20,0.10)" : "1px solid transparent",
          borderBottom: "none",
          // 選んだタブは上の端に緑の線
          boxShadow: isSelected ? "inset 0 2px 0 #059669" : undefined,
          cursor: "pointer",
          userSelect: "none",
          transition: "background 0.12s",
          ...(lifted ? { position: "relative" as const, zIndex: TAB_MODAL_STRIP_Z + 1 } : {}),
        }}
        onMouseEnter={(e) => {
          setHoverId(t.id);
          if (!active) (e.currentTarget as HTMLElement).style.background = hoverBg;
        }}
        onMouseLeave={(e) => {
          setHoverId(cur => (cur === t.id ? null : cur));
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
          text={label}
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
  };

  /** KAIZEN202612-008 まとまりの見出し。押すと、まとまりのタブを閉じる（隠す）／開く */
  const renderHead = (it: Extract<BarItem, { kind: "group" }>) => {
    const collapsed = collapsedGroups.has(it.project);
    const hidden = it.tabs.length - shownTabsOf(it).length;
    const label = collapsed ? `${it.project} のタブを開く` : `${it.project} のタブを閉じる`;
    return (
      <button
        key={headKey(it.project)}
        ref={(el) => { const k = headKey(it.project); if (el) tabEls.current.set(k, el); else tabEls.current.delete(k); }}
        type="button"
        onClick={() => toggleGroup(it.project)}
        aria-expanded={!collapsed}
        aria-label={label}
        title={label}
        style={{
          display: "flex",
          alignItems: "center",
          gap: 3,
          height: 24,
          marginBottom: 4,
          marginLeft: 4,
          padding: "0 8px 0 5px",
          maxWidth: 160,
          flexShrink: 0,
          borderRadius: 7,
          border: "1px solid rgba(26,23,20,0.10)",
          background: collapsed ? "#E2E8F0" : "#F7F7F7",
          color: "#334155",
          fontSize: 11.5,
          fontWeight: 700,
          cursor: "pointer",
          userSelect: "none",
        }}
        onMouseEnter={(e) => { (e.currentTarget as HTMLElement).style.background = "#FFFFFF"; }}
        onMouseLeave={(e) => { (e.currentTarget as HTMLElement).style.background = collapsed ? "#E2E8F0" : "#F7F7F7"; }}
      >
        {collapsed ? <ChevronRight style={{ width: 13, height: 13, flexShrink: 0 }} /> : <ChevronDown style={{ width: 13, height: 13, flexShrink: 0 }} />}
        <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.project}</span>
        {collapsed && hidden > 0 && (
          <span style={{ flexShrink: 0, minWidth: 16, height: 16, padding: "0 4px", borderRadius: 8, background: "#64748B", color: "#FFFFFF", fontSize: 10, lineHeight: "16px", textAlign: "center", boxSizing: "border-box" }}>
            {hidden}
          </span>
        )}
      </button>
    );
  };

  return (
    <div
      // カーソルが帯から出たら、タブの幅と「＋」の場所を元に戻す
      onMouseLeave={() => setFrozen(null)}
      style={{
        display: "flex",
        alignItems: "flex-end",
        gap: TAB_GAP,
        height: TAB_BAR_HEIGHT,
        flexShrink: 0,
        padding: "0 8px",
        background: "#ECECEC",
        borderBottom: "1px solid rgba(26,23,20,0.10)",
        overflowX: "auto",
        overflowY: "hidden",
      }}
    >
      {items.map((it) => (it.kind === "tab"
        ? renderTab(it.tab, it.tab.title)
        : [renderHead(it), ...shownTabsOf(it).map(t => renderTab(t, tabTitleParts(t.path).screen))]
      ))}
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
