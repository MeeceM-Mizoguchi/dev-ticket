import { memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { UNSAFE_LocationContext, UNSAFE_RouteContext, parsePath } from "react-router";
import { ProtectedRoutes } from "./AppRoutes";
import { useTabs, type Tab } from "@/app/contexts/TabContext";
import { useRefresh } from "@/app/contexts/RefreshContext";
import { TabActivityContext, createTabActivity } from "@/app/hooks/useTabRefresh";
import { PageLoader } from "@/app/components/shared/PageLoader";
import { TabScopeContext, markTabModalsEdited } from "@/app/components/shared/ModalLayer";

type LocationCtx = React.ContextType<typeof UNSAFE_LocationContext>;
type RouteCtx = React.ContextType<typeof UNSAFE_RouteContext>;

function pathOf(ctx: LocationCtx): string {
  return ctx.location.pathname + ctx.location.search;
}

/** 固定パスで描くタブ用の、URL の情報 */
function frozenLocation(path: string): LocationCtx {
  const { pathname = "/", search = "", hash = "" } = parsePath(path);
  return { location: { pathname, search, hash, state: null, key: `tab:${path}` }, navigationType: "POP" as LocationCtx["navigationType"] };
}

/**
 * ENHA2-059-2 タブの中身。memo で包み、裏のタブには変わらない値だけを渡す。
 *
 * react-router の Routes は location を渡していても、中で useLocation を読んでいるため、
 * 実際の URL が変わるたびに描き直される（裏のタブの画面も全部）。そこでタブごとに
 * URL の情報（LocationContext）を包んで渡し、Routes には location を渡さない。
 * 中身の形がいつも同じになるので、タブを切り替えても画面は作り直されない。
 * react-router を更新したときは、この動きが変わっていないか確かめること。
 */
const TabContent = memo(function TabContent({ locationCtx, routeCtx, refreshNonce, live }: {
  locationCtx: LocationCtx;
  routeCtx: RouteCtx;
  refreshNonce: number;
  live: boolean;
}) {
  return (
    <UNSAFE_RouteContext.Provider value={routeCtx}>
      <UNSAFE_LocationContext.Provider value={locationCtx}>
        {/* refreshNonce を key にしてソフト更新時に再マウント→各ページの初期fetchを再実行する。 */}
        <div key={refreshNonce} style={{ display: "contents" }}>
          <ProtectedRoutes live={live} />
        </div>
      </UNSAFE_LocationContext.Provider>
    </UNSAFE_RouteContext.Provider>
  );
});

// 1タブ分のペイン。全タブを常時マウント(keep-alive)し、
// 非アクティブは visibility/inert で隠してスクロール位置・入力中フォーム・
// Handsontable のグリッド状態などを保持する。
// 実ルーターの現在地を描くのは live のタブだけ（TabContext.resolveLocation が決める）。
// ほかのタブは固定パスで描画する。表のタブでも、別の画面へ移る移動を見分けている間は
// live にならず元の URL のまま描く（いったん移り先を描くと、元のタブの画面が消えてしまう）。
// 親(TabbedShell)は position:relative のコンテナを用意する前提。
// KAIZEN2701-001 裏のタブは、表示の計算（見た目・配置）もすべて止める（content-visibility）。中身は作り直さない。
// 直前に見ていたタブの計算だけ残す形も測ったが、表・裏が替わるたびに中身すべての見た目を計算し直すため、
// 止めたほうが切り替えも速かった（スプリント一覧で約0.9秒 → 約0.2秒）。
export function TabPane({ tab, active, live }: { tab: Tab; active: boolean; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { refreshNonce } = useRefresh();
  const { isBootTab, setTabLoading } = useTabs()!;
  const realLocation = useContext(UNSAFE_LocationContext);
  // 外側の RouteContext はパスを持たないレイアウトの経路の値なので、最初の値を使い続けてよい
  // （実際の URL が変わるたびに作り直される値なので、そのまま渡すと裏のタブが描き直される）
  // KAIZEN202612-028 ただし params は空にして渡す。react-router はパスの無いレイアウトの経路にも
  // 末端の経路の params（例 /DEVTICKET/KAIZEN202612-026 の segment）を入れ、内側の Routes は
  // 「外側の params ＋ 今の経路の params」を useParams にする。最初の値のまま渡すと、
  // 保存したときの URL の segment が /:projectSlug など segment の無い画面に残ってしまう
  const outerRouteCtx = useContext(UNSAFE_RouteContext);
  const [stableRouteCtx] = useState<RouteCtx>(() => ({
    ...outerRouteCtx,
    matches: outerRouteCtx.matches.map((m) => ({ ...m, params: {} })),
  }));

  // 裏のタブに渡す URL の情報。表で描いていた最後の値をそのまま使い、memo を効かせる。
  // タブの URL が外から変わったとき（切り替え先に指定された等）だけ作り直す
  const frozenRef = useRef<LocationCtx | null>(null);
  if (live) frozenRef.current = realLocation;
  else if (!frozenRef.current || pathOf(frozenRef.current) !== tab.path) frozenRef.current = frozenLocation(tab.path);
  const locationCtx = live ? realLocation : frozenRef.current;

  // KAIZEN202612-075 このタブで開くモーダルの出し先。body の直下に出していたモーダルをここへ出し、
  // タブを切り替えたら裏のタブといっしょに隠す（visibility: hidden・inert を受け継ぐ）。
  // main の外に置き、画面の中の重なりの単位（transform・z-index）の影響を受けないようにする
  const [portalEl, setPortalEl] = useState<HTMLDivElement | null>(null);
  const scope = useMemo(() => ({ tabId: tab.id, portal: portalEl }), [tab.id, portalEl]);

  // KAIZEN2701-001 中の画面の読み直し（useTabRefresh）に、表・裏が変わったことを知らせる
  const [activity] = useState(() => createTabActivity(active));
  useEffect(() => { activity.set(active); }, [active, activity]);

  // はじめて表に出たときに組み立てる（再読み込みで戻したタブ・新しく開いたタブ）。
  // 先に読み込み中の表示を1度描いてから（requestAnimationFrame を2回待って）画面を組み立て、
  // 押してすぐタブが出て、待っていることが分かるようにする
  const [mounted, setMounted] = useState(() => isBootTab(tab.id));
  useEffect(() => {
    if (!active || mounted) return;
    setTabLoading(tab.id, true);
    let r2 = 0;
    const r1 = requestAnimationFrame(() => { r2 = requestAnimationFrame(() => setMounted(true)); });
    return () => { cancelAnimationFrame(r1); cancelAnimationFrame(r2); };
  }, [active, mounted, tab.id, setTabLoading]);
  // 画面ができたら、見出しのくるくるを消す
  useEffect(() => {
    if (mounted) setTabLoading(tab.id, false);
  }, [mounted, tab.id, setTabLoading]);

  // KAIZEN202612-075 モーダルを開いている間に入力したら、そのモーダルに印を付ける
  // （タブを × で閉じるときに「入力中の内容は消えます。閉じますか？」を出す）
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const onEdit = () => markTabModalsEdited(el);
    el.addEventListener("input", onEdit, true);
    el.addEventListener("change", onEdit, true);
    return () => {
      el.removeEventListener("input", onEdit, true);
      el.removeEventListener("change", onEdit, true);
    };
  }, []);

  // 非アクティブペインは inert にして、誤フォーカス・ESC/モーダルの
  // 誤発火を防ぐ(visibility:hidden でも操作不可)。
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (active) el.removeAttribute("inert");
    else el.setAttribute("inert", "");
  }, [active]);

  return (
    <div
      ref={ref}
      // KAIZEN202612-075 タブを閉じる前の確認（tabModalState）と、左メニューの上を暗くする判定に使う
      data-tab-pane={tab.id}
      data-tab-active={active ? "" : undefined}
      aria-hidden={!active}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        visibility: active ? "visible" : "hidden",
        pointerEvents: active ? "auto" : "none",
        contentVisibility: active ? undefined : "hidden",
        // ENHA2-059-5 zIndex は付けない。付けると枠が重なりの単位になり、中のモーダル（300以上）も
        // 枠ごと上の帯（Topbar の 250）より下に描かれて、上の帯だけ暗くならない。
        // 裏のタブは visibility:hidden と inert で隠しているので、重なり順は要らない
      }}
    >
      {/* scrollbarGutter については AppShell の <main> と同じ（位置ずれ防止） */}
      <TabActivityContext.Provider value={activity}>
      <TabScopeContext.Provider value={scope}>
        <main style={{ flex: 1, overflow: "auto", scrollbarGutter: "stable" }}>
          {mounted
            ? <TabContent locationCtx={locationCtx} routeCtx={stableRouteCtx} refreshNonce={refreshNonce} live={live} />
            : <PageLoader />}
        </main>
      </TabScopeContext.Provider>
      </TabActivityContext.Provider>
      {/* KAIZEN202612-075 モーダルの出し先（中身は position: fixed なので、大きさを持たない） */}
      <div ref={setPortalEl} data-tab-modal-root="" />
    </div>
  );
}
