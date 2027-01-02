import { createContext, useContext, useEffect, useRef, type MutableRefObject } from "react";

// KAIZEN2701-001 画面のタブの中の読み直しを、表のタブだけで行うための共通のフック。
//
// タブは一度開いた画面をすべて残しているため、各画面が自分で setInterval・focus を持つと、
// 裏のタブも表と同じだけ読み直し続ける。定期の読み直しと、戻ってきたときの読み直しは
// 各画面に書かず、ここを通すこと。
// （マージ・デプロイ・アップロードの進み具合など、裏でも止めてはいけない処理には使わない）

/** そのタブが表にあるか。値が変わっても画面を描き直さないよう、state ではなく購読で知らせる */
export type TabActivity = {
  isActive: () => boolean;
  /** 表・裏が変わったときに呼ばれる。戻り値で外す */
  subscribe: (fn: () => void) => () => void;
};

/** TabPane が1タブに1つ作り、表・裏が変わるたびに set で知らせる */
export function createTabActivity(initial: boolean): TabActivity & { set: (active: boolean) => void } {
  let active = initial;
  const listeners = new Set<() => void>();
  return {
    isActive: () => active,
    subscribe: fn => { listeners.add(fn); return () => { listeners.delete(fn); }; },
    set: next => {
      if (active === next) return;
      active = next;
      listeners.forEach(fn => fn());
    },
  };
}

/** タブの外（左メニュー・上の帯）とスマホの画面では、いつも表として扱う */
const ALWAYS_ACTIVE: TabActivity = { isActive: () => true, subscribe: () => () => {} };

export const TabActivityContext = createContext<TabActivity>(ALWAYS_ACTIVE);

/** 自分が今、表のタブにあるかを知る */
export function useTabActivity(): TabActivity {
  return useContext(TabActivityContext);
}

/** 定期の読み直しが無い画面で、裏のタブを表に出したときに読み直すまでの時間 */
const DEFAULT_STALE_MS = 60_000;
/** ブラウザに戻ると visibilitychange と focus が続けて来るので、続けて来たものは1回にまとめる */
const BROWSER_RETURN_MERGE_MS = 1500;

/** interval = 定期の読み直し / return = 裏のタブ・別のウィンドウから戻ってきたときの読み直し */
export type TabRefreshReason = "interval" | "return";

type Options = {
  /** false の間は何もしない */
  enabled?: boolean;
  /** 定期の読み直しの間隔。省くと、戻ってきたときだけ読み直す */
  intervalMs?: number;
  /** ブラウザの別のタブ・ウィンドウから戻ってきたときは、時間がたっていなくても読み直す */
  onBrowserReturn?: boolean;
  /**
   * 最後に読んだ時刻。画面の読み込みの関数で Date.now() を入れておくと、
   * 操作のあとの読み直しなども「前に読んだ」に数える。省くと、このフックが読んだ時刻だけを見る
   */
  lastReadRef?: MutableRefObject<number>;
};

/**
 * 表のタブにある間だけ refresh を呼ぶ。裏のタブ・裏のウィンドウでは呼ばず、
 * 戻ってきたときに、前に読んでから間隔以上たっていれば1回だけ呼ぶ。
 * refresh は最新のものを使うので、useCallback で包まなくてよい。
 */
export function useTabRefresh(
  refresh: (reason: TabRefreshReason) => unknown,
  { enabled = true, intervalMs, onBrowserReturn = false, lastReadRef }: Options,
): void {
  const activity = useTabActivity();
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;
  const ownReadRef = useRef(0);

  useEffect(() => {
    if (!enabled) return;
    const last = lastReadRef ?? ownReadRef;
    if (!lastReadRef || last.current === 0) last.current = Date.now();

    let timer: number | undefined;
    const shown = () => activity.isActive() && document.visibilityState === "visible";
    // 端末の時計が戻されたときは、古いものとして扱う
    const elapsed = () => { const ms = Date.now() - last.current; return ms < 0 ? Infinity : ms; };
    const run = (reason: TabRefreshReason) => {
      last.current = Date.now();
      refreshRef.current(reason);
    };
    const schedule = () => {
      window.clearTimeout(timer);
      if (!intervalMs || !shown()) return;
      timer = window.setTimeout(() => {
        // 待っている間に操作のあとの読み直しがあったら、そこから数え直す
        if (elapsed() >= intervalMs) run("interval");
        schedule();
      }, Math.max(0, intervalMs - elapsed()));
    };
    const comeBack = (staleMs: number) => {
      if (shown() && elapsed() >= staleMs) run("return");
      schedule();
    };

    const staleMs = intervalMs ?? DEFAULT_STALE_MS;
    const onTab = () => comeBack(staleMs);
    const onBrowser = () => comeBack(onBrowserReturn ? BROWSER_RETURN_MERGE_MS : staleMs);

    schedule();
    const unsubscribe = activity.subscribe(onTab);
    document.addEventListener("visibilitychange", onBrowser);
    if (onBrowserReturn) window.addEventListener("focus", onBrowser);
    return () => {
      window.clearTimeout(timer);
      unsubscribe();
      document.removeEventListener("visibilitychange", onBrowser);
      window.removeEventListener("focus", onBrowser);
    };
  }, [activity, enabled, intervalMs, onBrowserReturn, lastReadRef]);
}
