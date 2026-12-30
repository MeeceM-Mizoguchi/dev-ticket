// BRU6-002 一括操作 ─ 画面下部フローティングバー
//
// チケットを1件以上選択している間だけ出現。選択件数と一括アクションを提供する。
// 「エクスポート」(CSV / Word / Markdown)は選択したチケットを書き出す。バーは画面下端に貼り付いて
// いるので、メニューは上向きに開く。
// 「AIで実装」は、選んだチケットをAIに1件ずつ読み取らせて実装させる手順書をコピーする（BRU20-022）。
// 「PR不要」は、選んだチケットの pr_link_waived をまとめて付け外しする（BRU21-003）。
// 「受入OK」は、選んだうち受入待ちの親チケットを、チケット詳細の受入OKと同じ処理でまとめて進める（KAIZEN202612-113）。
//
// 並び（KAIZEN202612-120）：件選択中 │ 一括アサイン・受入OK・AIで実装 │ 移動 ▾・コピー ▾・その他 ▾ │ 削除（ゴミ箱のアイコン）・×
//   移動 … スプリント移動・バックログへ戻す／コピー … チケットのリンク・PRのリンク／その他 … PR不要・エクスポート
//   メニューの中身は、今までボタンを出していた条件のまま。中身が1つだけなら、メニューにせずにその操作のボタンを出す。0なら出さない。
//   メニューは body の直下に出し、ボタンの上に position: fixed で置く（バーの外で切られないように。画面の左右の端にも収める）。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Trash2, ArrowRightLeft, Sparkles, Link2, Download, X, Bot, GitPullRequest, Check, ClipboardList, CheckCircle2, ChevronDown } from "lucide-react";
import { TICKET_EXPORT_LABEL, type TicketExportFormat } from "@/app/lib/ticketExport";
import { BtnSpinner } from "@/app/components/shared/PageLoader";

const EXPORT_FORMATS: TicketExportFormat[] = ["csv", "docx", "md"];
const EXPORT_DENIED = "現在のプランではご利用できません";

/**
 * バーが画面下端に貼り付いている分の高さ（bottom:24 + バー本体 ≒ 80px）に余白を足したもの。
 * 一覧を一番下までスクロールしたときに最後のチケットがバーに隠れないよう、
 * 選択中はリストの末尾にこの高さのスペーサーを置く（useBulkTicketActions の ui が描画する）。
 */
export const BULK_ACTION_BAR_CLEARANCE = 96;

/** バー（zIndex 250）より上に出す */
const MENU_Z = 260;
/** 画面の端から空ける幅 */
const EDGE = 8;

type Icon = ComponentType<{ style?: CSSProperties }>;
/** メニューの1項目。denied … 押せない理由（マウスを乗せると出す） */
interface MenuItem { key: string; label: string; Icon: Icon; onSelect: () => void; denied?: string }
interface MenuGroup { heading?: string; items: MenuItem[] }
type MenuId = "move" | "copy" | "other";

const DARK = { background: "rgba(255,255,255,0.10)", color: "#F3F4F6", border: "1px solid rgba(255,255,255,0.16)" } as const;
const DARK_HOVER = "rgba(255,255,255,0.18)";

export function BulkActionBar({
  count, onDelete, onMove, onMoveToBacklog, onAssign, onCopyLinks, onCopyPrLinks, onPrWaive, onAcceptOk, onAiImplement, onExport, exportEnabled = true, onClear, disabled, working = null,
}: {
  count: number;
  onDelete: () => void;
  onMove: () => void;
  /** 選んだチケットをバックログへ戻す（BRU24-001）。未指定ならボタンを出さない */
  onMoveToBacklog?: () => void;
  onAssign: () => void;
  onCopyLinks: () => void;
  /** 選んだチケットに紐づくPRのリンクをまとめてコピーする（BRU24-007）。未指定ならボタンを出さない */
  onCopyPrLinks?: () => void;
  /** 選んだチケットを「PR不要」にする（true）／外す（false）。未指定ならボタンを出さない */
  onPrWaive?: (waived: boolean) => void;
  /** 選んだうち受入待ちの親チケットを受入OKにする（KAIZEN202612-113）。未指定ならボタンを出さない */
  onAcceptOk?: () => void;
  /** 選んだチケットを「AIで実装」する手順書の画面を開く。未指定ならボタンを出さない */
  onAiImplement?: () => void;
  /** 選択したチケットを書き出す。未指定ならエクスポートボタンを出さない */
  onExport?: (format: TicketExportFormat) => void;
  /** プランの都合で使えないときは false（項目は出すが押せない） */
  exportEnabled?: boolean;
  onClear: () => void;
  disabled?: boolean;
  /** 押して待っている操作。その操作が入っているボタンにぐるぐるを出し、そのボタンだけは薄くしない（KAIZEN202612-069） */
  working?: "copyPrs" | "waive" | "accept" | "export" | null;
}) {
  /** 開いているメニュー。1つだけ開く */
  const [open, setOpen] = useState<MenuId | null>(null);
  const close = useCallback(() => setOpen(null), []);

  // 選択が解除されてバーが消えるときにメニューだけ残らないようにする
  useEffect(() => { if (count === 0) setOpen(null); }, [count]);
  useEffect(() => { if (disabled) setOpen(null); }, [disabled]);

  if (count === 0) return null;

  // whiteSpace/flexShrink はラベルの折り返し（BRU14-002）対策。
  // 幅が足りないときに文字を折り返すのではなく、バー全体を横に伸ばして1行に保つ。
  const btnBase = {
    display: "flex", alignItems: "center", gap: 5, padding: "8px 12px",
    fontSize: 12.5, fontWeight: 700, borderRadius: 10, border: "none",
    whiteSpace: "nowrap", flexShrink: 0,
    cursor: disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.6 : 1,
    transition: "all 0.15s",
  } as const;
  const busyStyle = { opacity: 1, cursor: "progress" } as const;
  const divider = <div style={{ width: 1, height: 22, flexShrink: 0, background: "rgba(255,255,255,0.14)" }} />;

  const moveGroups: MenuGroup[] = [{ items: [
    { key: "move", label: "スプリント移動", Icon: ArrowRightLeft, onSelect: onMove },
    ...(onMoveToBacklog ? [{ key: "backlog", label: "バックログへ戻す", Icon: ClipboardList, onSelect: onMoveToBacklog }] : []),
  ] }];
  const copyGroups: MenuGroup[] = [{ items: [
    { key: "links", label: "チケットのリンクをコピー", Icon: Link2, onSelect: onCopyLinks },
    ...(onCopyPrLinks ? [{ key: "prs", label: "PRのリンクをコピー", Icon: GitPullRequest, onSelect: onCopyPrLinks }] : []),
  ] }];
  const otherGroups: MenuGroup[] = [
    ...(onPrWaive ? [{ heading: "PR不要", items: [
      { key: "waive", label: "PR不要にする", Icon: Check, onSelect: () => onPrWaive(true) },
      { key: "unwaive", label: "PR不要を外す", Icon: X, onSelect: () => onPrWaive(false) },
    ] }] : []),
    ...(onExport ? [{ heading: "エクスポート", items: EXPORT_FORMATS.map(f => ({
      key: `export-${f}`, label: TICKET_EXPORT_LABEL[f], Icon: Download, onSelect: () => onExport(f), denied: exportEnabled ? undefined : EXPORT_DENIED,
    })) }] : []),
  ];

  /** メニュー（中身が1つならその操作のボタン、0なら出さない） */
  const menu = (id: MenuId, label: string, icon: Icon | null, groups: MenuGroup[], busy: boolean) => {
    const items = groups.flatMap(g => g.items);
    if (!items.length) return null;
    if (items.length === 1) {
      const it = items[0];
      return (
        <DarkButton key={id} base={btnBase} disabled={disabled || !!it.denied} title={it.denied} busy={busy} busyStyle={busyStyle} onClick={it.onSelect}>
          <it.Icon style={{ width: 14, height: 14 }} />{it.label}{busy && <BtnSpinner size={13} inFlex />}
        </DarkButton>
      );
    }
    const Lead = icon;
    return (
      <BarMenu key={id} open={open === id && !disabled} onToggle={() => setOpen(o => (o === id ? null : id))} onClose={close} groups={groups}>
        {(ref, toggle, isOpen) => (
          <DarkButton refEl={ref} base={btnBase} disabled={disabled} busy={busy} busyStyle={busyStyle} onClick={toggle} expanded={isOpen}>
            {Lead && <Lead style={{ width: 14, height: 14 }} />}{label}
            {busy ? <BtnSpinner size={13} inFlex /> : <ChevronDown style={{ width: 13, height: 13, opacity: 0.8 }} />}
          </DarkButton>
        )}
      </BarMenu>
    );
  };

  // width:max-content が要点。left:50% で置いた fixed 要素の shrink-to-fit 幅は
  // 「画面右半分」しか取れず、収まらないと min-content（＝各ボタンが折り返した幅）まで
  // 縮んでしまう。max-content を明示して、中身がそのまま1行で並ぶ幅にする。
  return (
    <div style={{ position: "fixed", left: "50%", bottom: 24, transform: "translateX(-50%)", zIndex: 250, display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", width: "max-content", background: "#1A1714", borderRadius: 14, boxShadow: "0 12px 40px rgba(0,0,0,0.28), 0 2px 8px rgba(0,0,0,0.16)" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, paddingLeft: 4, paddingRight: 2 }}>
        <span style={{ display: "flex", alignItems: "center", justifyContent: "center", minWidth: 22, height: 22, padding: "0 6px", borderRadius: 999, background: "#059669", color: "#fff", fontSize: 12, fontWeight: 800 }}>{count}</span>
        <span style={{ fontSize: 12.5, fontWeight: 600, color: "#F3F4F6", whiteSpace: "nowrap" }}>件選択中</span>
      </div>

      {divider}

      <button type="button" disabled={disabled} onClick={onAssign}
        style={{ ...btnBase, background: "#059669", color: "#fff" }}
        onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = "#047857"; }}
        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#059669"; }}>
        <Sparkles style={{ width: 14, height: 14 }} />一括アサイン
      </button>

      {onAcceptOk && (
        <button type="button" disabled={disabled} onClick={onAcceptOk}
          title="選んだうち受入待ちのチケットを受入OKにする"
          aria-busy={working === "accept" || undefined}
          style={{ ...btnBase, background: "rgba(5,150,105,0.20)", color: "#D1FAE5", border: "1px solid rgba(52,211,153,0.40)", ...(working === "accept" ? busyStyle : {}) }}
          onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = "rgba(5,150,105,0.36)"; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "rgba(5,150,105,0.20)"; }}>
          <CheckCircle2 style={{ width: 14, height: 14 }} />受入OK{working === "accept" && <BtnSpinner size={13} inFlex />}
        </button>
      )}

      {onAiImplement && (
        <button type="button" disabled={disabled} onClick={onAiImplement}
          title="選んだチケットをAIに読み取らせて実装させる手順をコピー"
          style={{ ...btnBase, background: "rgba(124,58,237,0.22)", color: "#EDE9FE", border: "1px solid rgba(167,139,250,0.40)" }}
          onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = "rgba(124,58,237,0.38)"; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "rgba(124,58,237,0.22)"; }}>
          <Bot style={{ width: 14, height: 14 }} />AIで実装
        </button>
      )}

      {divider}

      {menu("move", "移動", ArrowRightLeft, moveGroups, false)}
      {menu("copy", "コピー", Link2, copyGroups, working === "copyPrs")}
      {menu("other", "その他", null, otherGroups, working === "waive" || working === "export")}

      {divider}

      <button type="button" disabled={disabled} onClick={onDelete} title="削除" aria-label="削除"
        style={{ ...btnBase, justifyContent: "center", width: 34, height: 34, padding: 0, background: "rgba(220,38,38,0.16)", color: "#FCA5A5", border: "1px solid rgba(220,38,38,0.35)" }}
        onMouseEnter={e => { if (!disabled) { (e.currentTarget as HTMLElement).style.background = "#DC2626"; (e.currentTarget as HTMLElement).style.color = "#fff"; } }}
        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "rgba(220,38,38,0.16)"; (e.currentTarget as HTMLElement).style.color = "#FCA5A5"; }}>
        <Trash2 style={{ width: 15, height: 15 }} />
      </button>

      <button type="button" onClick={() => { setOpen(null); onClear(); }} title="選択を解除"
        style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, flexShrink: 0, borderRadius: 9, border: "none", background: "transparent", color: "#B0A9A4", cursor: "pointer" }}
        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "rgba(255,255,255,0.10)"; (e.currentTarget as HTMLElement).style.color = "#fff"; }}
        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
        <X style={{ width: 16, height: 16 }} />
      </button>
    </div>
  );
}

/** バーの暗いボタン（移動・コピー・その他・中身が1つのときの操作） */
function DarkButton({ base, disabled, title, busy, busyStyle, onClick, expanded, refEl, children }: {
  base: CSSProperties; disabled?: boolean; title?: string; busy: boolean; busyStyle: CSSProperties;
  onClick: () => void; expanded?: boolean; refEl?: (el: HTMLButtonElement | null) => void; children: ReactNode;
}) {
  const off = !!disabled;
  return (
    <button ref={refEl} type="button" disabled={off} title={title} onClick={onClick}
      aria-busy={busy || undefined} aria-haspopup={expanded !== undefined ? "menu" : undefined} aria-expanded={expanded}
      style={{ ...base, ...DARK, ...(expanded ? { background: DARK_HOVER } : {}), ...(off ? { cursor: "not-allowed", opacity: 0.6 } : {}), ...(busy ? busyStyle : {}) }}
      onMouseEnter={e => { if (!off) (e.currentTarget as HTMLElement).style.background = DARK_HOVER; }}
      onMouseLeave={e => { if (!expanded) (e.currentTarget as HTMLElement).style.background = DARK.background; }}>
      {children}
    </button>
  );
}

/**
 * 上に開くメニュー。body の直下に出し、ボタンの位置から position: fixed で置く。
 * 画面のスクロール・大きさの変更で置き直し、左右は画面の中に収める。
 * メニューの外を押す・Esc・項目を選ぶ、で閉じる（「外」の判定にはボタンとメニューの両方を入れる）
 */
function BarMenu({ open, onToggle, onClose, groups, children }: {
  open: boolean; onToggle: () => void; onClose: () => void; groups: MenuGroup[];
  children: (ref: (el: HTMLButtonElement | null) => void, toggle: () => void, open: boolean) => ReactNode;
}) {
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);

  const place = useCallback(() => {
    const b = btnRef.current?.getBoundingClientRect();
    const m = menuRef.current;
    if (!b || !m) return;
    const w = m.offsetWidth;
    const left = Math.min(Math.max(EDGE, b.left + b.width / 2 - w / 2), Math.max(EDGE, window.innerWidth - w - EDGE));
    setPos({ left, bottom: window.innerHeight - b.top + 8 });
  }, []);

  useLayoutEffect(() => {
    if (!open) { setPos(null); return; }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    return () => { window.removeEventListener("scroll", place, true); window.removeEventListener("resize", place); };
  }, [open, place]);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (btnRef.current?.contains(t) || menuRef.current?.contains(t)) return;
      onClose();
    };
    // 日本語入力の確定中の Esc は拾わない
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape" && !e.isComposing && e.keyCode !== 229) onClose(); };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => { document.removeEventListener("mousedown", onDown); document.removeEventListener("keydown", onKey); };
  }, [open, onClose]);

  const setBtn = useCallback((el: HTMLButtonElement | null) => { btnRef.current = el; }, []);

  return <>
    {children(setBtn, onToggle, open)}
    {open && createPortal(
      <div ref={menuRef} role="menu"
        style={{ position: "fixed", left: pos?.left ?? 0, bottom: pos?.bottom ?? 0, visibility: pos ? "visible" : "hidden", zIndex: MENU_Z, minWidth: 168, padding: 5, background: "#241F1B", border: "1px solid rgba(255,255,255,0.14)", borderRadius: 10, boxShadow: "0 10px 30px rgba(0,0,0,0.35)", display: "flex", flexDirection: "column", gap: 2 }}>
        {groups.map((g, gi) => (
          <div key={g.heading ?? gi} style={{ display: "flex", flexDirection: "column", gap: 2, ...(gi > 0 ? { borderTop: "1px solid rgba(255,255,255,0.10)", marginTop: 3, paddingTop: 5 } : {}) }}>
            {g.heading && <p style={{ padding: "4px 10px 2px", fontSize: 11, fontWeight: 700, color: "#9C948C", whiteSpace: "nowrap" }}>{g.heading}</p>}
            {g.items.map(it => (
              <button key={it.key} type="button" role="menuitem" title={it.denied} aria-disabled={!!it.denied || undefined}
                onClick={() => { if (it.denied) return; onClose(); it.onSelect(); }}
                style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 10px", fontSize: 12, fontWeight: 600, color: "#F3F4F6", background: "transparent", border: "none", borderRadius: 7, cursor: it.denied ? "not-allowed" : "pointer", opacity: it.denied ? 0.45 : 1, whiteSpace: "nowrap", textAlign: "left" }}
                onMouseEnter={e => { if (!it.denied) (e.currentTarget as HTMLElement).style.background = "rgba(255,255,255,0.10)"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                <it.Icon style={{ width: 13, height: 13, opacity: 0.75 }} />{it.label}
              </button>
            ))}
          </div>
        ))}
      </div>,
      document.body,
    )}
  </>;
}
