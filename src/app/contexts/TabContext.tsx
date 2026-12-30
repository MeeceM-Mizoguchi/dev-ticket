import { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo, type ReactNode } from "react";
import type { Location, NavigationType } from "react-router";
import { useToast } from "@/app/contexts/ToastContext";
import { screenKeyForPath, isScreenEntry, PROJECT_SCREENS } from "@/app/lib/tabScreenKey";
import { escStack } from "@/app/lib/escStack";
import { tabModalState } from "@/app/components/shared/ModalLayer";
import { useAuth } from "@/app/contexts/AuthContext";

// アプリ内タブ(Mac/iPad版・PCのブラウザ)の状態管理。
//
// react-router 7 は Router の入れ子を禁止するため、タブごとに MemoryRouter は
// 作れない。代わりに単一の BrowserRouter を使い、
//   - アクティブタブ … 実ルーターの現在地で描画(遷移が効く)
//   - 非アクティブタブ … <Routes location> でパスを固定して keep-alive(状態保持)
// とする。タブ切替時は「アクティブタブの保存パス」へ実ルーターを navigate する。
// よってナビゲーションは TabPane ごとではなく、単一の navigate を共有する。
//
// ENHA2-059 別の画面へ移る移動（PUSH で画面の種類が変わるもの）は、新しいタブで開く。
// 各画面の navigate・リンクは書き換えず、実ルーターの移動をここで1回ずつ見分ける
// （resolveLocation / commitLocation）。画面の種類は lib/tabScreenKey.ts。

export type Tab = { id: string; title: string; path: string };

type NavFn = (path: string, opts?: { replace?: boolean }) => void;

/** openOrFocus の結果。full = タブが上限のため開けなかった */
export type OpenResult = "opened" | "focused" | "full";

type TabContextValue = {
  tabs: Tab[];
  activeId: string;
  activePath: string;
  /** 新規タブを開いてアクティブ化する（Ctrl＋クリック等）。上限なら今のタブの中で開く */
  openTab: (path: string) => void;
  /** 同じ画面のタブがあればそこへ切り替え、無ければ新しいタブで開く */
  openOrFocus: (path: string) => OpenResult;
  /** タブを閉じる。閉じたら true（閉じずに止めた・確かめているときは false） */
  closeTab: (id: string) => boolean;
  /**
   * タブをまとめて閉じる。全部閉じたらダッシュボードのタブを1枚開く。閉じたら true。
   * KAIZEN202612-075 処理中のモーダルがあるタブは閉じずに知らせ、入力中のモーダルがあるタブは
   * 閉じる前に確かめる（closeAsk に入れ、confirmClose で閉じる）
   */
  closeTabs: (ids: string[]) => boolean;
  /** KAIZEN202612-075 入力中のモーダルがあるため、閉じてよいかを確かめているタブ（無ければ null） */
  closeAsk: readonly string[] | null;
  /** closeAsk のタブを閉じる */
  confirmClose: () => void;
  /** closeAsk のタブを閉じずに戻る */
  cancelClose: () => void;
  /** 指定タブをアクティブ化する */
  activateTab: (id: string) => void;
  /** アクティブタブの中で遷移する(共有 navigate を呼ぶ) */
  navigateActive: (path: string) => void;
  /** アクティブタブが現在地を報告して見出し・復元パスを最新化する */
  setTabMeta: (id: string, meta: { path: string }) => void;
  /** TabbedShell が単一 BrowserRouter の navigate を登録する */
  setNavigate: (fn: NavFn) => void;
  /** 画面を組み立てている途中のタブ（見出しにくるくるを出す） */
  loadingIds: ReadonlySet<string>;
  setTabLoading: (id: string, loading: boolean) => void;
  /** アプリを開いたときに表に出ていたタブ。これだけは読み込み中の表示を挟まずにすぐ組み立てる */
  isBootTab: (id: string) => boolean;
  /**
   * 実ルーターの今の場所を、どのタブが描くか（描画中に呼ぶ）。null = どのタブも描かない
   * （新しいタブを開く・切り替えの移動を待っている間。元のタブは元の URL のまま描く）。
   */
  resolveLocation: (location: Location, navigationType: NavigationType) => string | null;
  /** resolveLocation で決めたことを実行する（effect で呼ぶ。1つの移動につき1回だけ） */
  commitLocation: (location: Location) => void;
  /** KAIZEN202612-008 閉じているプロジェクトのまとまり（プロジェクトの slug） */
  collapsedGroups: ReadonlySet<string>;
  /** KAIZEN202612-008 プロジェクトのまとまりを閉じる／開く */
  toggleGroup: (project: string) => void;
  /**
   * KAIZEN202612-102 前回のタブを引き継ぐかを聞く帯（出さないときは null）。
   * count = 前回開いていたタブの数
   */
  restoreOffer: { count: number } | null;
  /** 前回のタブをすべて開き、前回選んでいたタブを選ぶ（帯を消す） */
  acceptRestore: () => void;
  /** 前回のタブの記憶を消し、帯を消す（今のタブはそのまま） */
  discardRestore: () => void;
  /** 帯だけを消す。記憶は残し、次に新しいブラウザのタブを開いたときにもう一度出す */
  dismissRestore: () => void;
};

const TabContext = createContext<TabContextValue | null>(null);

// スマホ（タブなし）では Provider が存在しないため null を返す。
// Sidebar 等は戻り値が null かどうかでタブモードを判定する。
export function useTabs(): TabContextValue | null {
  return useContext(TabContext);
}

// --- TabProvider の外側に描画されるグローバル UI 用のブリッジ ---
// 例: LinkPreviewPanel は App.tsx 直下(TabProvider の外)にあり useTabs() が
// null になるため、モジュールレベルの参照経由でアクティブタブを操作する。
let globalActiveNav: NavFn | null = null;
let globalActivePath: string | null = null;
// Web(非タブ)環境で SPA 遷移するための BrowserRouter navigate ブリッジ。
// これが登録されていれば window.location.href によるフルリロードを回避でき、
// 通話中に画面遷移しても CallProvider がアンマウントされず通話が維持される。
let globalWebNav: NavFn | null = null;

/** Web(非タブ)環境の BrowserRouter navigate を登録する(App 直下の WebNavBridge が呼ぶ)。 */
export function setWebNavigate(fn: NavFn | null): void {
  globalWebNav = fn;
}

/**
 * アプリ内 SPA 遷移を行う。タブモードならアクティブタブ内で、Web なら BrowserRouter で遷移する。
 * どちらのルーターも未登録のときだけ false を返す(呼び出し側が window.location へフォールバック)。
 */
export function navigateInActiveTab(path: string): boolean {
  if (globalActiveNav) {
    globalActiveNav(path);
    return true;
  }
  if (globalWebNav) {
    globalWebNav(path);
    return true;
  }
  return false;
}

/** アクティブタブの現在パス。タブモードでなければ null。 */
export function getActiveTabPath(): string | null {
  return globalActivePath;
}

// 同時に開けるタブの上限(全タブ常時マウントの負荷対策)。
export const MAX_TABS = 8;

const PAGE_TITLES: Record<string, string> = {
  "/dashboard": "ダッシュ",
  "/projects": "PJ一覧",
  "/my-actions": "アクション",
  "/requests": "依頼リスト",
  "/release-notes": "リリースノート",
  "/reports": "レポート管理",
  "/clients": "クライアント",
  "/members": "メンバー",
  "/permissions": "アサイン計画",
  "/roles": "ロール設定",

  "/announcement-settings": "お知らせ設定",
  "/organization": "組織管理",
  "/bug-reports": "バグ報告",
};

/** KAIZEN202612-075 処理中のモーダルがあるタブを閉じようとしたときのお知らせ */
const TAB_BUSY_MESSAGE = "処理中のため閉じられません";

/** タブが上限のときに、別の画面へ移ったときのお知らせ */
const TABS_FULL_MESSAGE = `タブが${MAX_TABS}枚のため、このタブの中で開きました`;

/**
 * KAIZEN202612-008 パスを「プロジェクト」と「画面名」に分ける（タブをプロジェクトごとにまとめるため）。
 * project が null の画面（ダッシュボード・組織管理・クライアントなど）は、まとまりに入れない。
 */
export function tabTitleParts(path: string): { project: string | null; screen: string } {
  const clean = (path.split(/[?#]/)[0] || "/").replace(/\/+$/, "") || "/";
  if (clean === "/" || clean === "") return { project: null, screen: "ダッシュ" };
  if (PAGE_TITLES[clean]) return { project: null, screen: PAGE_TITLES[clean] };
  const seg = clean.split("/").filter(Boolean).map(s => { try { return decodeURIComponent(s); } catch { return s; } });
  const [slug, sub, , fourth] = seg;
  if (slug === "clients" && seg[2] === "notes") return { project: null, screen: "クライアント / メモ" };
  if (PAGE_TITLES[`/${slug}`]) return { project: null, screen: PAGE_TITLES[`/${slug}`] };
  if (!sub) return { project: slug, screen: "スプリント" };
  if (sub === "wbs" && fourth === "master") return { project: slug, screen: "マスタースケジュール" };
  if (PROJECT_SCREENS[sub]) return { project: slug, screen: PROJECT_SCREENS[sub] };
  // /:slug/<チケットのWBS・スプリント識別子>（例「BRU / BRU4-016」）
  return { project: slug, screen: sub };
}

// パスから人間可読なタブ見出しを算出する（「プロジェクト / 画面名」）。
export function titleForPath(path: string): string {
  const { project, screen } = tabTitleParts(path);
  return project ? `${project} / ${screen}` : screen;
}

/** 再読み込みしても開いていたタブを戻すための保存先（ブラウザのタブごと） */
const STORAGE_KEY = "dt_app_tabs_v1";

/** KAIZEN202612-008 プロジェクトのまとまりの開閉の保存先（ブラウザのタブごと。タブの保存とは分ける） */
const GROUPS_STORAGE_KEY = "dt_app_tab_groups_v1";
type StoredGroups = { collapsed: string[]; userId: string };

function loadCollapsedGroups(): Set<string> {
  try {
    const raw = sessionStorage.getItem(GROUPS_STORAGE_KEY);
    if (!raw) return new Set();
    const v = JSON.parse(raw) as StoredGroups;
    if (!Array.isArray(v.collapsed) || v.userId !== currentUserId()) return new Set();
    return new Set(v.collapsed.map(String));
  } catch {
    return new Set();
  }
}

/** userId … ログアウトして別の人が同じブラウザのタブでログインしたときに、前の人のタブを戻さない */
type StoredTabs = { tabs: { id: string; path: string }[]; activeId: string; counter: number; userId: string };

function currentUserId(): string {
  return sessionStorage.getItem("userId") ?? "";
}

function loadStoredTabs(): StoredTabs | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as StoredTabs;
    if (!Array.isArray(v.tabs) || v.tabs.length === 0 || typeof v.activeId !== "string") return null;
    if (v.userId !== currentUserId()) return null;
    return v;
  } catch {
    return null;
  }
}

/**
 * KAIZEN202612-102 ブラウザのタブを閉じても消えない、前回開いていたタブの記憶（ログインしている人ごと）。
 * sessionStorage の保存（再読み込みで戻す）はそのまま残し、こちらは新しいブラウザのタブで
 * 「前回のタブを引き継ぎますか？」の帯を出すためだけに使う。
 */
const LAST_TABS_KEY_PREFIX = "dt_app_tabs_last_v1:";
type LastTabs = { tabs: { id: string; path: string }[]; activeId: string; userId: string };

/**
 * 帯を出したまま・「×」で帯を消したブラウザのタブの印（中身はそのときの userId。ブラウザのタブごと）。
 * 印があるブラウザのタブでは、記憶を書かない（もう一度出したい前回のタブが、今のタブに置き換わるため）
 */
const RESTORE_HOLD_KEY = "dt_app_tabs_restore_hold_v1";

function lastTabsKey(userId: string): string {
  return LAST_TABS_KEY_PREFIX + userId;
}

/** 前回のタブの記憶を読む。無い・壊れている・別の人の記憶・localStorage が使えないときは null */
function loadLastTabs(userId: string): LastTabs | null {
  try {
    const raw = localStorage.getItem(lastTabsKey(userId));
    if (!raw) return null;
    const v = JSON.parse(raw) as LastTabs;
    if (!Array.isArray(v.tabs) || v.tabs.length === 0 || typeof v.activeId !== "string") return null;
    if (v.userId !== userId) return null;
    if (!v.tabs.every(t => t && typeof t.id === "string" && typeof t.path === "string")) return null;
    if (!v.tabs.some(t => t.id === v.activeId)) return null;
    return v;
  } catch {
    return null;
  }
}

function serializeLastTabs(tabs: readonly Tab[], activeId: string, userId: string): string {
  const v: LastTabs = { tabs: tabs.map(t => ({ id: t.id, path: t.path })), activeId, userId };
  return JSON.stringify(v);
}

function isRestoreHeld(userId: string): boolean {
  try {
    return sessionStorage.getItem(RESTORE_HOLD_KEY) === userId;
  } catch {
    return false;
  }
}

function setRestoreHold(userId: string | null): void {
  try {
    if (userId) sessionStorage.setItem(RESTORE_HOLD_KEY, userId);
    else sessionStorage.removeItem(RESTORE_HOLD_KEY);
  } catch { /* 使えない環境では記憶もしない */ }
}

/** このブラウザのタブに、再読み込みで戻すためのタブの保存がまだ無いか（＝新しいブラウザのタブ） */
function isNewBrowserTab(): boolean {
  try {
    return sessionStorage.getItem(STORAGE_KEY) === null;
  } catch {
    return false;
  }
}

function currentUrlPath(): string {
  return window.location.pathname + window.location.search;
}

/**
 * ENHA2-059-4 新しいタブを開いた（同じ画面のタブへ切り替えた）移動。ブラウザの履歴の目印
 * （移る前の location.key と、移った先の location.key）といっしょに覚え、
 * 「戻る」でそのタブを閉じて元のタブを選び、「進む」で戻す。
 */
type HistoryRecord = {
  fromKey: string;
  toKey: string;
  fromTabId: string;
  toTabId: string;
  /** true = 新しく開いたタブ（「戻る」で閉じる）。false = もうあったタブへ切り替えた（閉じない） */
  opened: boolean;
};
type PendingRecord = Omit<HistoryRecord, "toKey">;

/** 覚えておく、タブを開いた移動の数 */
const MAX_HISTORY_RECORDS = 50;

/** 移動ごとに決めたこと */
type Decision =
  /** tabId のタブが、この場所を描く（そのタブの中で移る） */
  | { kind: "live"; tabId: string; toast?: string }
  /** 新しいタブで開く */
  | { kind: "open"; path: string; from: PendingFrom }
  /** もう開いている同じ画面のタブへ切り替える。keep = そのタブの中身を残す（画面の入口の URL で来た） */
  | { kind: "focus"; tabId: string; path: string; keep: boolean; from: PendingFrom }
  /** ブラウザの「戻る／進む」が、タブを開いた移動をまたいだ */
  | { kind: "history"; dir: "back" | "forward"; record: HistoryRecord };

/** 移る前の場所（履歴の記録用）。key が無い = 最初の場所 */
type PendingFrom = { key: string | null; tabId: string };

/** 覚えておく移動の数（古いものから捨てる） */
const MAX_DECISIONS = 200;

export function TabProvider({ children }: { children: ReactNode }) {
  const { toast } = useToast();
  const { userId: authUserId } = useAuth();
  const navRef = useRef<NavFn | null>(null);

  // KAIZEN202612-102 新しいブラウザのタブか（再読み込みではないか）。タブの保存を書く前に1回だけ見る
  const bootNewTab = useRef<boolean | null>(null);
  if (bootNewTab.current === null) bootNewTab.current = isNewBrowserTab();

  // 最初のタブは今の URL から始める。再読み込みのときは開いていたタブを戻し、
  // 選んでいたタブは今の URL で開く
  const initial = useRef<{ tabs: Tab[]; activeId: string; counter: number } | null>(null);
  if (initial.current === null) {
    const url = currentUrlPath();
    const stored = loadStoredTabs();
    if (stored && stored.tabs.some(t => t.id === stored.activeId)) {
      initial.current = {
        tabs: stored.tabs.slice(0, MAX_TABS).map(t => {
          const path = t.id === stored.activeId ? url : t.path;
          return { id: t.id, path, title: titleForPath(path) };
        }),
        activeId: stored.activeId,
        counter: stored.counter,
      };
    } else {
      initial.current = { tabs: [{ id: "tab-1", path: url, title: titleForPath(url) }], activeId: "tab-1", counter: 1 };
    }
  }
  const idCounter = useRef(initial.current.counter);
  // KAIZEN202612-075 ESC を受けるモーダルを、表のタブのものに絞る（最初の描画から効かせる）
  const escActiveInit = useRef(false);
  if (escActiveInit.current === false) {
    escActiveInit.current = true;
    escStack.setActiveScope(initial.current.activeId);
  }

  const makeTab = useCallback((path: string): Tab => {
    idCounter.current += 1;
    const id = `tab-${idCounter.current}`;
    return { id, title: titleForPath(path), path };
  }, []);

  const [tabs, setTabsState] = useState<Tab[]>(initial.current.tabs);
  const [activeId, setActiveIdState] = useState<string>(initial.current.activeId);
  const [loadingIds, setLoadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const bootTabId = useRef(initial.current.activeId);

  const isBootTab = useCallback((id: string) => id === bootTabId.current, []);
  const setTabLoading = useCallback((id: string, loading: boolean) => {
    setLoadingIds(prev => {
      if (prev.has(id) === loading) return prev;
      const next = new Set(prev);
      if (loading) next.add(id); else next.delete(id);
      return next;
    });
  }, []);

  // 最新の tabs / activeId を、イベントや描画中の判定から参照するための ref。
  // 更新はここを通して ref も同時に進める（同じイベントの中で続けて読んでも古くならない）
  const tabsRef = useRef<Tab[]>(tabs);
  const activeIdRef = useRef(activeId);
  const setTabs = useCallback((next: Tab[]) => { tabsRef.current = next; setTabsState(next); }, []);
  const setActiveId = useCallback((id: string) => {
    activeIdRef.current = id;
    escStack.setActiveScope(id);
    setActiveIdState(id);
  }, []);
  // タブの部分を外したら（ログアウトなど）、ESC をタブで絞らない
  useEffect(() => {
    escStack.setActiveScope(activeIdRef.current);
    return () => escStack.setActiveScope(null);
  }, []);

  /** location.key → 決めたこと。同じ移動を2回扱わない */
  const decisions = useRef(new Map<string, Decision>());
  const committed = useRef(new Set<string>());
  /** 実ルーターの今の場所（描画中の resolveLocation で最新化） */
  const currentLoc = useRef<{ key: string; path: string } | null>(null);
  /**
   * タブを切り替えたときの実ルーターの移動待ち。fromKey 以外の場所が届いたら、それが切り替えの移動。
   * 届くまでは画面の種類の見分けをしない（切り替えの移動を「別の画面への移動」と取り違えるため）
   */
  const syncRef = useRef<{ fromKey: string } | null>(null);
  /** タブを開いた移動の記録（ENHA2-059-4） */
  const records = useRef<HistoryRecord[]>([]);
  /** 切り替えの移動が届いたら記録する分（届くまで toKey が分からない） */
  const pendingRecord = useRef<PendingRecord | null>(null);

  const addRecord = useCallback((r: HistoryRecord) => {
    records.current.push(r);
    if (records.current.length > MAX_HISTORY_RECORDS) records.current.shift();
  }, []);

  const setNavigate = useCallback((fn: NavFn) => {
    navRef.current = fn;
  }, []);

  /** 表に出すタブを替え、実ルーターをそのタブの URL へ移す（もう居れば移さない） */
  /** record … この切り替えを「タブを開いた移動」として記録する（「戻る」で元のタブへ戻す） */
  const showTab = useCallback((id: string, opts?: { replace?: boolean; record?: PendingRecord }) => {
    const t = tabsRef.current.find(x => x.id === id);
    if (!t) return;
    setActiveId(id);
    const cur = currentLoc.current;
    if (cur && cur.path === t.path) {
      decisions.current.set(cur.key, { kind: "live", tabId: id });
      return;
    }
    if (cur) syncRef.current = { fromKey: cur.key };
    pendingRecord.current = opts?.record ?? null;
    navRef.current?.(t.path, { replace: opts?.replace });
  }, [setActiveId]);

  const openTab = useCallback((path: string) => {
    if (tabsRef.current.length >= MAX_TABS) {
      // 上限のときは今のタブの中で開く（移動の見分けの側でお知らせを出す）
      navRef.current?.(path);
      return;
    }
    const from = activeIdRef.current;
    const fromKey = currentLoc.current?.key;
    const tab = makeTab(path);
    setTabs([...tabsRef.current, tab]);
    showTab(tab.id, { record: fromKey ? { fromKey, fromTabId: from, toTabId: tab.id, opened: true } : undefined });
  }, [makeTab, setTabs, showTab]);

  const openOrFocus = useCallback((path: string): OpenResult => {
    const key = screenKeyForPath(path);
    const target = tabsRef.current.find(t => t.id !== activeIdRef.current && screenKeyForPath(t.path) === key);
    if (target) {
      if (!isScreenEntry(path) && target.path !== path) {
        setTabs(tabsRef.current.map(t => t.id === target.id ? { ...t, path, title: titleForPath(path) } : t));
      }
      const fromKey = currentLoc.current?.key;
      showTab(target.id, { record: fromKey ? { fromKey, fromTabId: activeIdRef.current, toTabId: target.id, opened: false } : undefined });
      return "focused";
    }
    if (tabsRef.current.length >= MAX_TABS) return "full";
    openTab(path);
    return "opened";
  }, [openTab, setTabs, showTab]);

  /** 確かめずにタブを閉じる */
  const closeTabsNow = useCallback((ids: readonly string[]) => {
    const prev = tabsRef.current;
    const closing = new Set(ids);
    const next = prev.filter((t) => !closing.has(t.id));
    if (next.length === prev.length) return;
    // 全部閉じたときは、ダッシュボードのタブを1枚だけ開く
    if (next.length === 0) {
      const tab = makeTab("/dashboard");
      setTabs([tab]);
      showTab(tab.id);
      return;
    }
    setTabs(next);
    // 閉じたのがアクティブタブなら、すぐ右(無ければ左)の残るタブへ移す
    const active = activeIdRef.current;
    if (closing.has(active)) {
      const idx = prev.findIndex((t) => t.id === active);
      const right = prev.slice(idx + 1).find((t) => !closing.has(t.id));
      const left = prev.slice(0, idx).reverse().find((t) => !closing.has(t.id));
      showTab((right ?? left ?? next[0]).id);
    }
  }, [makeTab, setTabs, showTab]);

  // KAIZEN202612-075 モーダルを開いたまま別のタブへ移れるので、閉じる前にそのタブのモーダルを確かめる。
  // 処理中（取り消しのできない処理の実行中）のモーダルがあれば閉じずに知らせ、
  // 入力したモーダルが開いていれば、閉じてよいかを確かめる（TabbedShell が確認を出す）
  const [closeAsk, setCloseAsk] = useState<readonly string[] | null>(null);
  const closeTabs = useCallback((ids: string[]): boolean => {
    const targets = ids.filter(id => tabsRef.current.some(t => t.id === id));
    if (targets.length === 0) return false;
    const states = targets.map(id => tabModalState(id));
    if (states.some(s => s.busy)) {
      toast(TAB_BUSY_MESSAGE, "error");
      return false;
    }
    if (states.some(s => s.editing)) {
      setCloseAsk(targets);
      return false;
    }
    closeTabsNow(targets);
    return true;
  }, [closeTabsNow, toast]);

  const closeTab = useCallback((id: string) => closeTabs([id]), [closeTabs]);

  const confirmClose = useCallback(() => {
    const ids = closeAsk;
    setCloseAsk(null);
    if (!ids) return;
    // 確かめている間に処理が始まっていたら閉じない
    if (ids.some(id => tabModalState(id).busy)) {
      toast(TAB_BUSY_MESSAGE, "error");
      return;
    }
    closeTabsNow(ids);
  }, [closeAsk, closeTabsNow, toast]);
  const cancelClose = useCallback(() => setCloseAsk(null), []);

  const activateTab = useCallback((id: string) => {
    if (id === activeIdRef.current) return;
    showTab(id);
  }, [showTab]);

  const navigateActive = useCallback((path: string) => {
    navRef.current?.(path);
  }, []);

  const setTabMeta = useCallback((id: string, meta: { path: string }) => {
    const prev = tabsRef.current;
    const t = prev.find((x) => x.id === id);
    if (!t || t.path === meta.path) return; // 変化なしなら据え置き
    setTabs(prev.map((x) =>
      x.id === id ? { ...x, path: meta.path, title: titleForPath(meta.path) } : x,
    ));
  }, [setTabs]);

  /** 実ルーターの移動を見て、どうするかを決める（純粋な判定。実行は commitLocation） */
  const decide = useCallback((location: Location, navigationType: NavigationType, prevKey: string | null): Decision => {
    const path = location.pathname + location.search;
    const list = tabsRef.current;
    const active = list.find(t => t.id === activeIdRef.current) ?? list[0];

    // タブの切り替えで実ルーターを移した、その移動が届いた
    if (syncRef.current && syncRef.current.fromKey !== location.key) {
      syncRef.current = null;
      const pending = pendingRecord.current;
      pendingRecord.current = null;
      if (pending && navigationType !== "POP") addRecord({ ...pending, toKey: location.key });
      return { kind: "live", tabId: active.id };
    }
    // 最初の場所
    if (prevKey === null) return { kind: "live", tabId: active.id };

    // ENHA2-059-4 ブラウザの「戻る／進む」が、タブを開いた移動をまたいだか。
    // 新しいタブの中でさらに移っていたときは当たらないので、まずそのタブの中で戻る
    if (navigationType === "POP") {
      const back = records.current.find(r => r.toKey === prevKey && r.fromKey === location.key);
      if (back) return { kind: "history", dir: "back", record: back };
      const forward = records.current.find(r => r.fromKey === prevKey && r.toKey === location.key);
      if (forward) return { kind: "history", dir: "forward", record: forward };
    }
    // ブラウザの「戻る／進む」・画面が自分で URL を置き換える移動は、今のタブの中
    if (navigationType !== "PUSH") return { kind: "live", tabId: active.id };

    const from = screenKeyForPath(active.path);
    const to = screenKeyForPath(path);
    if (from === to) return { kind: "live", tabId: active.id };
    // プロジェクト一覧から移るときは、そのタブの中で開く（新しいタブは Ctrl＋クリック）
    if (from === "projects") return { kind: "live", tabId: active.id };

    const target = list.find(t => t.id !== active.id && screenKeyForPath(t.path) === to);
    const origin = { key: prevKey, tabId: active.id };
    if (target) return { kind: "focus", tabId: target.id, path, keep: isScreenEntry(path) && target.path !== path, from: origin };
    if (list.length >= MAX_TABS) return { kind: "live", tabId: active.id, toast: TABS_FULL_MESSAGE };
    return { kind: "open", path, from: origin };
  }, [addRecord]);

  const resolveLocation = useCallback((location: Location, navigationType: NavigationType): string | null => {
    const prev = currentLoc.current;
    // 場所が変わった（「戻る」で前に居た場所へ来たときも、来るたびに決め直す）。
    // 同じ場所で描き直されただけなら、決めたことをそのまま使う
    const arrived = !prev || prev.key !== location.key;
    let d = decisions.current.get(location.key);
    if (arrived || !d) {
      d = decide(location, navigationType, prev?.key ?? null);
      decisions.current.delete(location.key);
      decisions.current.set(location.key, d);
      committed.current.delete(location.key);
      if (decisions.current.size > MAX_DECISIONS) {
        const oldest = decisions.current.keys().next().value;
        if (oldest !== undefined) { decisions.current.delete(oldest); committed.current.delete(oldest); }
      }
    }
    currentLoc.current = { key: location.key, path: location.pathname + location.search };
    return d.kind === "live" && d.tabId === activeIdRef.current ? d.tabId : null;
  }, [decide]);

  const commitLocation = useCallback((location: Location) => {
    const key = location.key;
    const d = decisions.current.get(key);
    if (!d || committed.current.has(key)) return;
    committed.current.add(key);
    const path = location.pathname + location.search;

    if (d.kind === "live") {
      setTabMeta(d.tabId, { path });
      if (d.toast) toast(d.toast, "info");
      return;
    }
    if (d.kind === "open") {
      // 実ルーターはもう移り先にいるので、移り終わりを待たずにそのまま描く
      const tab = makeTab(d.path);
      setTabs([...tabsRef.current, tab]);
      setActiveId(tab.id);
      decisions.current.set(key, { kind: "live", tabId: tab.id });
      if (d.from.key) addRecord({ fromKey: d.from.key, toKey: key, fromTabId: d.from.tabId, toTabId: tab.id, opened: true });
      return;
    }
    if (d.kind === "focus") {
      if (d.keep) {
        // 画面の入口で来た … そのタブの中身を残し、実ルーターをそのタブの URL へ置き換える
        // （置き換えた先の目印が「戻る」の相手になるので、届いたときに記録する）
        showTab(d.tabId, {
          replace: true,
          record: d.from.key ? { fromKey: d.from.key, fromTabId: d.from.tabId, toTabId: d.tabId, opened: false } : undefined,
        });
        return;
      }
      setTabs(tabsRef.current.map(t => t.id === d.tabId ? { ...t, path, title: titleForPath(path) } : t));
      setActiveId(d.tabId);
      decisions.current.set(key, { kind: "live", tabId: d.tabId });
      if (d.from.key) addRecord({ fromKey: d.from.key, toKey: key, fromTabId: d.from.tabId, toTabId: d.tabId, opened: false });
      return;
    }

    // ENHA2-059-4 history … 実ルーターはもう戻った（進んだ）先にいるので、タブだけを合わせる
    const { record } = d;
    let list = tabsRef.current;
    let showId: string;
    if (d.dir === "back") {
      // 開いたタブを閉じ（切り替えただけのタブは閉じない）、開く前のタブを選ぶ
      if (record.opened) list = list.filter(t => t.id !== record.toTabId);
      const from = list.find(t => t.id === record.fromTabId);
      if (from) {
        showId = from.id;
      } else {
        // 開く前のタブを閉じていたときは、元の画面を新しいタブで出す
        const tab = makeTab(path);
        list = [...list, tab];
        record.fromTabId = tab.id;
        showId = tab.id;
      }
    } else {
      const to = list.find(t => t.id === record.toTabId);
      if (to) {
        showId = to.id;
      } else if (list.length >= MAX_TABS) {
        showId = activeIdRef.current;
        toast(TABS_FULL_MESSAGE, "info");
      } else {
        // 閉じたタブを、元のタブのすぐ右に戻す（画面は作り直しになる）
        const tab = makeTab(path);
        const idx = list.findIndex(t => t.id === record.fromTabId);
        list = idx === -1 ? [...list, tab] : [...list.slice(0, idx + 1), tab, ...list.slice(idx + 1)];
        record.toTabId = tab.id;
        showId = tab.id;
      }
    }
    if (list.length === 0) {
      const tab = makeTab(path);
      list = [tab];
      showId = tab.id;
    }
    list = list.map(t => t.id === showId && t.path !== path ? { ...t, path, title: titleForPath(path) } : t);
    setTabs(list);
    setActiveId(showId);
    decisions.current.set(key, { kind: "live", tabId: showId });
  }, [addRecord, makeTab, setActiveId, setTabMeta, setTabs, showTab, toast]);

  // 再読み込みしても戻せるよう、開いているタブを保存する
  useEffect(() => {
    // KAIZEN202612-009 誰がログインしているか分からないあいだは、前に保存したタブを上書きしない
    if (!currentUserId()) return;
    try {
      const v: StoredTabs = { tabs: tabs.map(t => ({ id: t.id, path: t.path })), activeId, counter: idCounter.current, userId: currentUserId() };
      sessionStorage.setItem(STORAGE_KEY, JSON.stringify(v));
    } catch { /* 保存できない環境では戻せないだけ */ }
  }, [tabs, activeId]);

  // KAIZEN202612-102 新しいブラウザのタブで、前回のタブを引き継ぐかを聞く帯
  const [restoreLast, setRestoreLast] = useState<LastTabs | null>(null);
  /** 帯を出すかを決めたか。決めるまでは記憶を書かない（再読み込みでは帯を出さないので、決めたことにする） */
  const restoreDecided = useRef(!bootNewTab.current);
  /** 帯のボタンを押したか（連打で二重に開かない。BUG-05） */
  const restoreActed = useRef(false);
  /**
   * 最後に記憶へ書いた内容。同じ内容は書き直さない。
   * 再読み込みのときは、戻したタブを書いたことにする（タブを変えていないのに、ほかのブラウザのタブの記憶を上書きしない）
   */
  const lastWritten = useRef<string | null>(
    bootNewTab.current ? null : serializeLastTabs(initial.current.tabs, initial.current.activeId, currentUserId()),
  );

  // 誰がログインしているか分かってから、記憶を読んで帯を出すかを決める（KAIZEN202612-009 と同じく、
  // 新しいブラウザのタブでは、起動の直後に userId がまだ入っていないことがある）。
  // 記憶を書く effect より先に置く（同じ描画で、決める前の今のタブが記憶に書かれないように）
  useEffect(() => {
    if (restoreDecided.current) return;
    const uid = currentUserId();
    if (!uid) return;
    restoreDecided.current = true;
    const last = loadLastTabs(uid);
    if (!last) return;
    const nowPaths = tabsRef.current.map(t => t.path);
    const lastPaths = last.tabs.slice(0, MAX_TABS).map(t => t.path);
    // 記憶のタブが今開いているタブと同じ（例：どちらもダッシュだけ）なら出さない
    if (nowPaths.length === lastPaths.length && nowPaths.every((p, i) => p === lastPaths[i])) return;
    setRestoreHold(uid);
    setRestoreLast(last);
  }, [authUserId]);

  // ブラウザのタブを閉じても残るよう、開いているタブを記憶する（ログインしている人ごと）。
  // 帯を出している間と「×」で消したあとは書かない。複数のブラウザのタブで書いたら、最後に変えたものが残る
  useEffect(() => {
    const uid = currentUserId();
    if (!uid || !restoreDecided.current || restoreLast || isRestoreHeld(uid)) return;
    const json = serializeLastTabs(tabs, activeId, uid);
    if (lastWritten.current === json) return;
    try {
      localStorage.setItem(lastTabsKey(uid), json);
      lastWritten.current = json;
    } catch { /* localStorage が使えない環境では記憶しない（帯も出ない） */ }
  }, [tabs, activeId, authUserId, restoreLast]);

  const acceptRestore = useCallback(() => {
    const last = restoreLast;
    if (!last || restoreActed.current) return;
    restoreActed.current = true;
    const current = tabsRef.current;
    const used = new Set<string>();
    const list: Tab[] = [];
    let showId: string | null = null;
    for (const t of last.tabs.slice(0, MAX_TABS)) {
      // 今開いているタブに同じ画面があれば、重ねて開かずにそのタブを前回の並びの場所に置く
      const key = screenKeyForPath(t.path);
      const same = current.find(c => !used.has(c.id) && screenKeyForPath(c.path) === key);
      let tab: Tab;
      if (same) {
        used.add(same.id);
        tab = same;
      } else {
        tab = makeTab(t.path);
      }
      list.push(tab);
      if (t.id === last.activeId) showId = tab.id;
    }
    // 前回に無かった今のタブは、並びの最後に残す（タブの上限を超える分は開かない）
    for (const c of current) {
      if (!used.has(c.id) && list.length < MAX_TABS) list.push(c);
    }
    setRestoreHold(null);
    setRestoreLast(null);
    setTabs(list);
    showTab(showId ?? list[0].id);
  }, [restoreLast, makeTab, setTabs, showTab]);

  const discardRestore = useCallback(() => {
    if (!restoreLast || restoreActed.current) return;
    restoreActed.current = true;
    const uid = currentUserId();
    try { if (uid) localStorage.removeItem(lastTabsKey(uid)); } catch { /* 使えない環境では何もしない */ }
    // 押したあとは、開いているタブが変わったときから新しい記憶として書く
    if (uid) lastWritten.current = serializeLastTabs(tabsRef.current, activeIdRef.current, uid);
    setRestoreHold(null);
    setRestoreLast(null);
  }, [restoreLast]);

  const dismissRestore = useCallback(() => {
    // 記憶は残し、このブラウザのタブでは書かない（印は残す）。次の新しいブラウザのタブでもう一度出す
    setRestoreLast(null);
  }, []);

  const restoreCount = restoreLast ? Math.min(restoreLast.tabs.length, MAX_TABS) : 0;
  const restoreOffer = useMemo(() => (restoreCount > 0 ? { count: restoreCount } : null), [restoreCount]);

  // KAIZEN202612-008 プロジェクトのまとまりの開閉。再読み込みしても残す
  const [collapsedGroups, setCollapsedGroups] = useState<ReadonlySet<string>>(loadCollapsedGroups);
  const toggleGroup = useCallback((project: string) => {
    setCollapsedGroups(prev => {
      const next = new Set(prev);
      if (next.has(project)) next.delete(project); else next.add(project);
      return next;
    });
  }, []);
  // タブが無くなったまとまりの印は外す（あとで同じプロジェクトを開いたときに、閉じたまま出さない）
  useEffect(() => {
    const open = new Set(tabs.map(t => tabTitleParts(t.path).project).filter((p): p is string => !!p));
    if ([...collapsedGroups].some(p => !open.has(p))) {
      setCollapsedGroups(prev => new Set([...prev].filter(p => open.has(p))));
    }
  }, [tabs, collapsedGroups]);
  useEffect(() => {
    // KAIZEN202612-009 誰がログインしているか分からないあいだは、前に保存した開閉を上書きしない
    if (!currentUserId()) return;
    try {
      const v: StoredGroups = { collapsed: [...collapsedGroups], userId: currentUserId() };
      sessionStorage.setItem(GROUPS_STORAGE_KEY, JSON.stringify(v));
    } catch { /* 保存できない環境では戻せないだけ */ }
  }, [collapsedGroups]);

  const activePath = tabs.find((t) => t.id === activeId)?.path ?? "/dashboard";

  // TabProvider 外のグローバル UI(LinkPreviewPanel 等)から参照できるよう
  // モジュールレベルのブリッジを最新化する。
  useEffect(() => {
    globalActiveNav = navigateActive;
    return () => {
      if (globalActiveNav === navigateActive) globalActiveNav = null;
    };
  }, [navigateActive]);
  useEffect(() => {
    globalActivePath = activePath;
    return () => {
      if (globalActivePath === activePath) globalActivePath = null;
    };
  }, [activePath]);

  const value: TabContextValue = {
    tabs,
    activeId,
    activePath,
    openTab,
    openOrFocus,
    closeTab,
    closeTabs,
    closeAsk,
    confirmClose,
    cancelClose,
    activateTab,
    navigateActive,
    setTabMeta,
    setNavigate,
    loadingIds,
    setTabLoading,
    isBootTab,
    resolveLocation,
    commitLocation,
    collapsedGroups,
    toggleGroup,
    restoreOffer,
    acceptRestore,
    discardRestore,
    dismissRestore,
  };

  return <TabContext.Provider value={value}>{children}</TabContext.Provider>;
}
