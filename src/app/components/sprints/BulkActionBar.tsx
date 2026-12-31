// BRU6-002 一括操作 ─ 画面下部のバー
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
//
// 見た目（KAIZEN202612-120 の手直し）：暗い帯の上にボタンごとに色の違う枠を並べていたのをやめ、
//   画面と同じ白い帯に、枠の無いボタン（アイコン＋文字）を並べる。色で塗るのは主な操作の「一括アサイン」だけ。
//   受入OK・AIで実装はアイコンだけに色を付け、ゴミ箱は赤いアイコン。メニューも同じ白い見た目にそろえる。
//
// 置き方（KAIZEN202612-120 の手直し2）：画面の下に浮かぶ小さなバーをやめ、左のメニューの右から画面の右端まで広がる
//   フッター（高さ 72px）にする。左に件数、真ん中に操作、右の端に削除と解除。上の縁に緑の線と上向きの影を付けて、
//   出たことに気づけるようにする。ボタン・文字・アイコンも、ひと回り大きくする。

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Trash2, ArrowRightLeft, Sparkles, Link2, Download, X, Bot, GitPullRequest, Check, ClipboardList, CheckCircle2, ChevronDown, MoreHorizontal } from "lucide-react";
import { TICKET_EXPORT_LABEL, type TicketExportFormat } from "@/app/lib/ticketExport";
import { BtnSpinner } from "@/app/components/shared/PageLoader";
import { SIDEBAR_WIDTH } from "@/app/components/layout/Sidebar";

const EXPORT_FORMATS: TicketExportFormat[] = ["csv", "docx", "md"];
const EXPORT_DENIED = "現在のプランではご利用できません";

/**
 * 画面の下端のフッターの高さ（72px）に余白を足したもの。
 * 一覧を一番下までスクロールしたときに最後のチケットがバーに隠れないよう、
 * 選択中はリストの末尾にこの高さのスペーサーを置く（useBulkTicketActions の ui が描画する）。
 */
export const BULK_ACTION_BAR_CLEARANCE = 92;

/** バー（zIndex 250）より上に出す */
const MENU_Z = 260;
/** 画面の端から空ける幅 */
const EDGE = 8;

/** バーとメニューの色 */
const C = {
  text: "#292524",
  icon: "#57534E",
  muted: "#A8A29E",
  line: "#E7E5E4",
  hover: "#F5F5F4",
  active: "#EEECEA",
  green: "#059669",
  greenDark: "#047857",
  purple: "#7C3AED",
  red: "#DC2626",
  redBg: "#FEF2F2",
} as const;
const SHADOW = "0 18px 44px rgba(28,25,23,0.22), 0 4px 12px rgba(28,25,23,0.12)";

type Icon = ComponentType<{ style?: CSSProperties }>;
/** メニューの1項目。denied … 押せない理由（マウスを乗せると出す） */
interface MenuItem { key: string; label: string; Icon: Icon; onSelect: () => void; denied?: string }
interface MenuGroup { heading?: string; items: MenuItem[] }
type MenuId = "move" | "copy" | "other";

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

  const divider = <div style={{ width: 1, height: 20, flexShrink: 0, margin: "0 6px", background: C.line }} />;
  const iconStyle = (color: string): CSSProperties => ({ width: 16, height: 16, flexShrink: 0, color });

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
  const menu = (id: MenuId, label: string, Lead: Icon, groups: MenuGroup[], busy: boolean) => {
    const items = groups.flatMap(g => g.items);
    if (!items.length) return null;
    if (items.length === 1) {
      const it = items[0];
      return (
        <ToolButton key={id} disabled={disabled || !!it.denied} title={it.denied} busy={busy} onClick={it.onSelect}>
          <it.Icon style={iconStyle(C.icon)} />{it.label}{busy && <BtnSpinner size={13} inFlex />}
        </ToolButton>
      );
    }
    return (
      <BarMenu key={id} open={open === id && !disabled} onToggle={() => setOpen(o => (o === id ? null : id))} onClose={close} groups={groups}>
        {(ref, toggle, isOpen) => (
          <ToolButton refEl={ref} disabled={disabled} busy={busy} onClick={toggle} expanded={isOpen}>
            <Lead style={iconStyle(C.icon)} />{label}
            {busy ? <BtnSpinner size={13} inFlex /> : <ChevronDown style={{ width: 13, height: 13, color: C.muted, transition: "transform 0.15s", transform: isOpen ? "rotate(180deg)" : "none" }} />}
          </ToolButton>
        )}
      </BarMenu>
    );
  };

  const countEl = (
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0, padding: "0 6px 0 4px" }}>
        <span style={{ display: "flex", alignItems: "center", justifyContent: "center", minWidth: 24, height: 24, padding: "0 7px", borderRadius: 999, background: C.green, color: "#fff", fontSize: 13, fontWeight: 800 }}>{count}</span>
        <span style={{ fontSize: 13.5, fontWeight: 600, color: C.text, whiteSpace: "nowrap" }}>件選択中</span>
      </div>
  );
  const actionsEl = (
    <>
      <ToolButton primary disabled={disabled} busy={false} onClick={onAssign}>
        <Sparkles style={iconStyle("#fff")} />一括アサイン
      </ToolButton>

      {onAcceptOk && (
        <ToolButton disabled={disabled} busy={working === "accept"} onClick={onAcceptOk} title="選んだうち受入待ちのチケットを受入OKにする">
          <CheckCircle2 style={iconStyle(C.green)} />受入OK{working === "accept" && <BtnSpinner size={13} inFlex />}
        </ToolButton>
      )}

      {onAiImplement && (
        <ToolButton disabled={disabled} busy={false} onClick={onAiImplement} title="選んだチケットをAIに読み取らせて実装させる手順をコピー">
          <Bot style={iconStyle(C.purple)} />AIで実装
        </ToolButton>
      )}

      {divider}

      {menu("move", "移動", ArrowRightLeft, moveGroups, false)}
      {menu("copy", "コピー", Link2, copyGroups, working === "copyPrs")}
      {menu("other", "その他", MoreHorizontal, otherGroups, working === "waive" || working === "export")}
    </>
  );
  const deleteEl = (
      <IconButton label="削除" disabled={disabled} color={C.red} hoverBg={C.redBg} hoverColor={C.red} onClick={onDelete}>
        <Trash2 style={{ width: 17, height: 17 }} />
      </IconButton>
  );
  const clearEl = (
      <IconButton label="選択を解除" color={C.muted} hoverBg={C.hover} hoverColor={C.text} onClick={() => { setOpen(null); onClear(); }}>
        <X style={{ width: 17, height: 17 }} />
      </IconButton>
  );

  // 左のメニューの右から画面の右端まで広がるフッター。左に件数、真ん中に操作、右の端に削除と解除を置く。
  // 画面が狭くて入りきらないときは、折り返さずに横へスクロールさせる
  return (
    <div role="toolbar" aria-label="選んだチケットの一括操作"
      style={{ position: "fixed", left: SIDEBAR_WIDTH, right: 0, bottom: 0, zIndex: 250, height: 72, display: "flex", alignItems: "center", gap: 12, padding: "0 24px", background: "#FFFFFF", borderTop: `3px solid ${C.green}`, boxShadow: "0 -10px 30px rgba(28,25,23,0.14), 0 -2px 8px rgba(28,25,23,0.06)", overflowX: "auto" }}>
      {countEl}
      <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 4, minWidth: "max-content" }}>
        {actionsEl}
      </div>
      <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
        {deleteEl}
        {clearEl}
      </div>
    </div>
  );
}

/**
 * バーのボタン。枠を付けず、マウスを乗せたときと、メニューを開いているときだけ薄い背景を付ける。
 * primary … 主な操作（一括アサイン）。緑で塗る
 */
function ToolButton({ primary, disabled, title, busy, onClick, expanded, refEl, children }: {
  primary?: boolean; disabled?: boolean; title?: string; busy: boolean;
  onClick: () => void; expanded?: boolean; refEl?: (el: HTMLButtonElement | null) => void; children: ReactNode;
}) {
  const off = !!disabled;
  const rest = primary ? C.green : expanded ? C.active : "transparent";
  const hover = primary ? C.greenDark : C.hover;
  // whiteSpace/flexShrink はラベルの折り返し（BRU14-002）対策。
  // 幅が足りないときに文字を折り返すのではなく、バー全体を横に伸ばして1行に保つ。
  return (
    <button ref={refEl} type="button" disabled={off} title={title} onClick={onClick}
      aria-busy={busy || undefined} aria-haspopup={expanded !== undefined ? "menu" : undefined} aria-expanded={expanded}
      style={{
        display: "flex", alignItems: "center", gap: 6, height: 38, padding: primary ? "0 15px" : "0 12px",
        fontSize: 13.5, fontWeight: primary ? 700 : 600, color: primary ? "#fff" : C.text,
        background: rest, border: "none", borderRadius: 10, whiteSpace: "nowrap", flexShrink: 0,
        cursor: off ? "not-allowed" : "pointer", opacity: off && !busy ? 0.5 : 1, transition: "background 0.15s",
        ...(primary ? { boxShadow: "0 1px 2px rgba(5,150,105,0.35)" } : {}),
        ...(busy ? { opacity: 1, cursor: "progress" } : {}),
      }}
      onMouseEnter={e => { if (!off) (e.currentTarget as HTMLElement).style.background = hover; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = rest; }}>
      {children}
    </button>
  );
}

/** 文字の無い四角いボタン（削除・選択を解除）。マウスを乗せると label を出す */
function IconButton({ label, disabled, color, hoverBg, hoverColor, onClick, children }: {
  label: string; disabled?: boolean; color: string; hoverBg: string; hoverColor: string; onClick: () => void; children: ReactNode;
}) {
  const off = !!disabled;
  return (
    <button type="button" disabled={off} onClick={onClick} title={label} aria-label={label}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 38, height: 38, flexShrink: 0, padding: 0, borderRadius: 10, border: "none", background: "transparent", color, cursor: off ? "not-allowed" : "pointer", opacity: off ? 0.5 : 1, transition: "background 0.15s, color 0.15s" }}
      onMouseEnter={e => { if (!off) { (e.currentTarget as HTMLElement).style.background = hoverBg; (e.currentTarget as HTMLElement).style.color = hoverColor; } }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = color; }}>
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
    // フッターの上の縁（緑の線）の外に出るよう、ボタンの上端から 22px 空ける
    setPos({ left, bottom: window.innerHeight - b.top + 22 });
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
        style={{ position: "fixed", left: pos?.left ?? 0, bottom: pos?.bottom ?? 0, visibility: pos ? "visible" : "hidden", zIndex: MENU_Z, minWidth: 196, padding: 6, background: "#FFFFFF", border: `1px solid ${C.line}`, borderRadius: 12, boxShadow: SHADOW, display: "flex", flexDirection: "column", gap: 1 }}>
        {groups.map((g, gi) => (
          <div key={g.heading ?? gi} style={{ display: "flex", flexDirection: "column", gap: 1, ...(gi > 0 ? { borderTop: `1px solid ${C.line}`, marginTop: 4, paddingTop: 5 } : {}) }}>
            {g.heading && <p style={{ margin: 0, padding: "4px 10px 3px", fontSize: 11, fontWeight: 700, color: C.muted, whiteSpace: "nowrap" }}>{g.heading}</p>}
            {g.items.map(it => (
              <button key={it.key} type="button" role="menuitem" title={it.denied} aria-disabled={!!it.denied || undefined}
                onClick={() => { if (it.denied) return; onClose(); it.onSelect(); }}
                style={{ display: "flex", alignItems: "center", gap: 9, padding: "8px 10px", fontSize: 13.5, fontWeight: 600, color: C.text, background: "transparent", border: "none", borderRadius: 8, cursor: it.denied ? "not-allowed" : "pointer", opacity: it.denied ? 0.45 : 1, whiteSpace: "nowrap", textAlign: "left" }}
                onMouseEnter={e => { if (!it.denied) (e.currentTarget as HTMLElement).style.background = C.hover; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                <it.Icon style={{ width: 14, height: 14, flexShrink: 0, color: C.icon }} />{it.label}
              </button>
            ))}
          </div>
        ))}
      </div>,
      document.body,
    )}
  </>;
}
