// Global Esc key stack — the most recently registered handler fires when Escape is pressed.
// Stored on window to survive Vite HMR module re-evaluations in development.
//
// KAIZEN202612-075 モーダルを開いたまま別のタブへ移れるため、裏のタブのモーダルが ESC を受けないよう、
// 積んだ処理ごとにタブ（scope）を覚え、表のタブのもの（とタブに属さないもの）だけを呼ぶ。
// scope を渡さないときは、積んだときに表に出ていたタブにする（モーダルは表のタブで開くため）。
// ただし、裏のタブの画面が描き直されて積み直した（effect の依存の onClose などが変わった）ときは、
// 外したときのタブを引き継ぐ（表のタブにすると、裏のタブのモーダルが ESC を受けてしまう）。
// React は1回の反映で、外す処理（cleanup）を先にすべて行い、そのあと積む処理を同じ順に行うので、
// 同じ反映の中で外したものを、外した順に引き継ぐ。
type EscHandler = () => void;
type EscEntry = { fn: EscHandler; scope: string | null; implicit: boolean };

declare global {
  interface Window {
    __escStackV2?: EscEntry[];
    __escStackV2Inited?: boolean;
    /** 表に出ているタブ（タブの無い画面では null） */
    __escActiveScope?: string | null;
  }
}

if (!window.__escStackV2) window.__escStackV2 = [];
if (window.__escActiveScope === undefined) window.__escActiveScope = null;

/** 同じ反映の中で外した処理のタブ（scope を省いて積んだものだけ。外した順） */
let recentPops: (string | null)[] = [];
let recentPopsClearQueued = false;

/** 表のタブで受けてよい処理か（タブの無い画面・タブに属さない処理は、いつも受ける） */
function eligible(entry: EscEntry): boolean {
  const active = window.__escActiveScope ?? null;
  return active === null || entry.scope === null || entry.scope === active;
}

/** いま ESC を受ける処理（表のタブで、いちばん上に積まれたもの） */
function topEntry(): EscEntry | undefined {
  const stack = window.__escStackV2!;
  for (let i = stack.length - 1; i >= 0; i--) {
    if (eligible(stack[i])) return stack[i];
  }
  return undefined;
}

if (!window.__escStackV2Inited) {
  window.__escStackV2Inited = true;
  // capture:true fires before React synthetic events so no component can intercept it
  document.addEventListener("keydown", (e: KeyboardEvent) => {
    if (e.key !== "Escape") return;
    const top = topEntry();
    if (!top) return;
    e.preventDefault();
    top.fn();
  }, true);
}

export const escStack = {
  /**
   * scope … 積んだ処理が属するタブ。null はタブに属さない（どのタブでも受ける）。
   * 省略すると、いま表に出ているタブにする
   */
  push(fn: EscHandler, scope?: string | null): void {
    if (scope !== undefined) {
      window.__escStackV2!.push({ fn, scope, implicit: false });
      return;
    }
    const inherited = recentPops.length > 0 ? recentPops.shift()! : (window.__escActiveScope ?? null);
    window.__escStackV2!.push({ fn, scope: inherited, implicit: true });
  },
  pop(fn: EscHandler): void {
    const stack = window.__escStackV2!;
    for (let i = stack.length - 1; i >= 0; i--) {
      if (stack[i].fn !== fn) continue;
      const [entry] = stack.splice(i, 1);
      if (entry.implicit) {
        recentPops.push(entry.scope);
        if (!recentPopsClearQueued) {
          recentPopsClearQueued = true;
          queueMicrotask(() => { recentPops = []; recentPopsClearQueued = false; });
        }
      }
      return;
    }
  },
  /** fn が最前面（＝表のタブで、上に重なっているモーダル等が無い）かどうか */
  isTop(fn: EscHandler): boolean {
    return topEntry()?.fn === fn;
  },
  /** 表に出ているタブを知らせる（TabContext が呼ぶ。タブの無い画面では呼ばない） */
  setActiveScope(scope: string | null): void {
    window.__escActiveScope = scope;
  },
};
