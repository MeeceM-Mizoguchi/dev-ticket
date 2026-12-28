import { createContext, useContext, type CSSProperties, type HTMLAttributes, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * KAIZEN202612-075 モーダルを開いている間も、アプリのタブの帯だけは見えて押せるようにする。
 *
 * - モーダルの幕は、上端をタブの帯の下端にそろえる（MODAL_LAYER_POSITION）。
 *   帯の下端の値（--tab-modal-top）は、タブの中身を並べる枠（TabbedShell）にだけ置く。
 *   タブの外（左メニュー・上の帯・通話・スマホの画面）で出すモーダルは値を受け取らないので、
 *   今までどおり画面全体を覆う。
 * - 左メニューの、帯と同じ高さの部分は、TabbedShell がモーダルを開いている間だけ暗くする。
 * - body の直下に出していたモーダルは、タブの中の出し先（ModalPortal）へ出す。
 *   タブを切り替えると、裏のタブ（visibility: hidden）といっしょにモーダルも隠れる。
 *   中の要素に visibility: visible を付けると裏のタブのモーダルが見えてしまうので、付けないこと。
 * - プルダウン・ツールチップなど、欄の位置に合わせて出す一覧は対象外（今のまま body の直下）。
 */

/** タブの帯（TabBar）の高さ */
export const TAB_BAR_HEIGHT = 40;

/** iPad・Mac のアプリの上の余白（safe-area）。タブの帯はこの下から始まる */
export const APP_SAFE_TOP = "var(--app-safe-top, env(safe-area-inset-top))";

/** KAIZEN202612-102 タブの帯の上に出す「前回のタブを引き継ぎますか？」の帯の高さ */
export const RESTORE_BANNER_HEIGHT = 44;

/** 「前回のタブを引き継ぎますか？」の帯の分のずれ。TabbedShell が --restore-banner-h を置く（帯が無いときは 0） */
export const RESTORE_BANNER_OFFSET = "var(--restore-banner-h, 0px)";

/** タブの帯の下端（画面の上からの位置）。TabbedShell がタブの中身の枠に --tab-modal-top として置く */
export const TAB_BAR_BOTTOM = `calc(${APP_SAFE_TOP} + ${RESTORE_BANNER_OFFSET} + ${TAB_BAR_HEIGHT}px)`;

/** モーダルの幕の上端。タブの外では 0（画面全体を覆う） */
export const TAB_MODAL_TOP = "var(--tab-modal-top, 0px)";

/**
 * KAIZEN202612-078 モーダルを開いている間、左メニューの上の部分とタブの帯を覆う、幕と同じ色の覆いの重なり順（TabbedShell）。
 * マウスを乗せたタブは、これより1つ上に出して明るく見せる（TabBar）
 */
export const TAB_MODAL_STRIP_Z = 300;

/** モーダルの幕の位置。position: "fixed", inset: 0 の代わりに使う */
export const MODAL_LAYER_POSITION: CSSProperties = { position: "fixed", top: TAB_MODAL_TOP, right: 0, bottom: 0, left: 0 };

/**
 * 背景と別の要素で出す中身（position: fixed）を、幕の中の上下の中央に置く top。top: "50%" の代わりに使う
 * （幕と同じく、タブの帯の下の範囲の中央。タブの外では画面の中央）
 */
export const MODAL_CENTER_TOP = `calc(50% + ${TAB_MODAL_TOP} / 2)`;

/** 中身の高さ（"90vh" など）を、幕の高さ（タブの帯の分だけ低い）に合わせる。タブの外では n vh のまま */
export function modalVh(n: number): string {
  return `calc(${n}vh - ${TAB_MODAL_TOP})`;
}

/** 中身を上から n vh の位置に置く top（"5vh" など）。タブの帯の下から数える */
export function modalTopVh(n: number): string {
  return `calc(${n}vh + ${TAB_MODAL_TOP})`;
}

/** モーダルが開いた・閉じたことを TabbedShell へ知らせる（左メニューの上の部分を、幕と同じ色にする） */
const modalListeners = new Set<() => void>();
let modalNotifyQueued = false;
function notifyTabModalsChanged(): void {
  if (modalNotifyQueued) return;
  modalNotifyQueued = true;
  requestAnimationFrame(() => {
    modalNotifyQueued = false;
    modalListeners.forEach(fn => fn());
  });
}
/** モーダルが開いた・閉じたときに呼ばれる。戻り値で外す */
export function subscribeTabModals(fn: () => void): () => void {
  modalListeners.add(fn);
  return () => { modalListeners.delete(fn); };
}
/** 幕の要素が付いた・外れたとき（React の ref）。いつも同じ関数なので、開いたときと閉じたときだけ呼ばれる */
const trackModalLayer = (_el: HTMLElement | null) => notifyTabModalsChanged();

/**
 * モーダルの幕に付ける印。TabbedShell（左メニューの上の部分を暗くする）と、
 * タブを閉じる前の確認（tabModalState）が、この印でモーダルを見つける。
 * busy … 取り消しのできない処理の実行中（そのタブは × で閉じられない）
 * 幕の要素に別の ref を付けるときは、この ref を上書きしないこと（左メニューの上の色が変わらなくなる）
 */
export function modalLayerAttrs(busy = false): { "data-tab-modal": string; "data-tab-modal-busy"?: string; ref: (el: HTMLElement | null) => void } {
  return busy
    ? { "data-tab-modal": "", "data-tab-modal-busy": "", ref: trackModalLayer }
    : { "data-tab-modal": "", ref: trackModalLayer };
}

/** 幕の色とぼかし（左メニューの上の部分を、同じ見た目にするため） */
export type TabModalDim = { background: string; backdropFilter: string };

const isClear = (c: string) => c === "transparent" || /rgba\(\s*0,\s*0,\s*0,\s*0\s*\)/.test(c);

/**
 * 表のタブで開いているモーダルの幕の色を、重なっている順に返す。
 * 幕そのものに色が無いもの（DialogShell など、中の1つ目の要素が背景）は、1つ目の要素の色を使う
 */
export function activeTabModalDims(): TabModalDim[] {
  const pane = document.querySelector<HTMLElement>("[data-tab-pane][data-tab-active]");
  if (!pane) return [];
  return Array.from(pane.querySelectorAll<HTMLElement>("[data-tab-modal]")).map(m => {
    let cs = getComputedStyle(m);
    if (isClear(cs.backgroundColor) && m.firstElementChild) cs = getComputedStyle(m.firstElementChild);
    return { background: cs.backgroundColor, backdropFilter: cs.backdropFilter };
  });
}

/** タブの中身（TabPane）が渡す、そのタブの情報 */
type TabScope = { tabId: string; portal: HTMLElement | null };

export const TabScopeContext = createContext<TabScope | null>(null);

/** モーダルを出しているタブ。タブの外（左メニュー・上の帯・スマホの画面）では null */
export function useTabScopeId(): string | null {
  return useContext(TabScopeContext)?.tabId ?? null;
}

/** モーダルの出し先。タブの中ならそのタブの出し先、タブの外なら body */
export function useModalPortalTarget(): HTMLElement {
  return useContext(TabScopeContext)?.portal ?? document.body;
}

/** body の直下に出していたモーダルを、タブの中の出し先へ出す */
export function ModalPortal({ children }: { children: ReactNode }) {
  return createPortal(children, useModalPortalTarget());
}

/** モーダルの幕。上端をタブの帯の下端にそろえ、印を付ける */
export function ModalLayer({ zIndex, busy = false, style, children, ...rest }: HTMLAttributes<HTMLDivElement> & { zIndex?: number; busy?: boolean }) {
  return (
    <div {...modalLayerAttrs(busy)} {...rest} style={{ ...MODAL_LAYER_POSITION, zIndex, ...style }}>
      {children}
    </div>
  );
}

/**
 * そのタブで入力の操作（input・change）があったときに、開いているモーダルに「入力した」印を付ける（TabPane が呼ぶ）。
 * 背景と中身を別の要素で出すモーダルもあるため、入力欄がモーダルの中にあるかは見ず、
 * 入力したときに開いていたモーダルすべてに付ける。モーダルを閉じると要素ごと消えるので、印も消える
 */
export function markTabModalsEdited(pane: HTMLElement): void {
  pane.querySelectorAll("[data-tab-modal]").forEach(m => m.setAttribute("data-tab-modal-edited", ""));
}

/**
 * タブを閉じる前に、そのタブで開いているモーダルを確かめる。
 * busy … 処理中のモーダルがある（閉じない） / editing … 入力したモーダルが開いている（確かめる）
 */
export function tabModalState(tabId: string): { busy: boolean; editing: boolean } {
  const pane = Array.from(document.querySelectorAll<HTMLElement>("[data-tab-pane]")).find(el => el.dataset.tabPane === tabId);
  if (!pane) return { busy: false, editing: false };
  return {
    busy: !!pane.querySelector("[data-tab-modal-busy]"),
    editing: !!pane.querySelector("[data-tab-modal][data-tab-modal-edited]"),
  };
}
