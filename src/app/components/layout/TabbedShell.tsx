import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useNavigationType } from "react-router";
import { Sidebar } from "./Sidebar";
import { TabBar } from "./TabBar";
import { RestoreTabsBanner } from "./RestoreTabsBanner";
import { TabPane } from "./TabPane";
import { Topbar } from "./Topbar";
import { usePushNotifications } from "@/app/hooks/usePushNotifications";
import { TabProvider, useTabs } from "@/app/contexts/TabContext";
import { useAuth } from "@/app/contexts/AuthContext";
import { PageLoader } from "@/app/components/shared/PageLoader";
import { isNativeTabletApp } from "@/app/lib/platform";
import { APP_SAFE_TOP, RESTORE_BANNER_HEIGHT, TAB_BAR_BOTTOM, TAB_MODAL_STRIP_Z, activeTabModalDims, subscribeTabModals, type TabModalDim } from "@/app/components/shared/ModalLayer";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { SIDEBAR_WIDTH } from "./Sidebar";

/**
 * KAIZEN202612-075 タブの中でモーダルを開いている間、左メニューの、タブの帯と同じ高さの部分を暗くする。
 * モーダルの幕は帯の下から始まる（タブの帯は押せるように覆わない）ため、
 * 左メニューの上の部分だけが幕の外に残る。そこを幕と同じ色で覆い、押せないようにする。
 * KAIZEN202612-078 帯も同じ色で覆う（覆いはクリックを通す）。
 * 表のタブで開いているモーダルの幕と同じ色を、同じ枚数だけ重ねる（幕の色はモーダルごとに違うため）。
 */
function useTabModalDims(activeId: string): TabModalDim[] {
  const [dims, setDims] = useState<TabModalDim[]>([]);
  useEffect(() => {
    const update = () => {
      const next = activeTabModalDims();
      setDims(prev => (JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
    };
    update();
    return subscribeTabModals(update);
    // 表のタブが替わったら読み直す
  }, [activeId]);
  return dims;
}

/**
 * KAIZEN202612-009 ログインし直した直後に、ログインした人が分からないまま待てる長さ。
 * プロフィールの取得が失敗し続けたときに、画面が出ないままにならないための保険。
 */
const USER_WAIT_TIMEOUT_MS = 15000;

export function TabbedShell() {
  // KAIZEN202612-009 開いていたタブは、保存したときの人（userId）と同じ人のときだけ戻す。
  // ログインし直した直後（Mac／iPad アプリ・起動の待ちが打ち切られたブラウザ）は、
  // userId がまだ sessionStorage に入っておらず、組み立てると保存したタブが捨てられる。
  // そのため userId が分かるまでタブの部分を組み立てずに待つ（一度組み立てたら待ちに戻さない）
  const { userId } = useAuth();
  const knowsUser = !!(userId || sessionStorage.getItem("userId"));
  const [ready, setReady] = useState(knowsUser);
  useEffect(() => {
    if (ready) return;
    if (knowsUser) { setReady(true); return; }
    const t = setTimeout(() => setReady(true), USER_WAIT_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [ready, knowsUser]);

  if (!ready && !knowsUser) {
    return (
      <div style={{ height: "100vh", width: "100vw", background: "#F5F6F8", paddingTop: "var(--app-safe-top, env(safe-area-inset-top))" }}>
        <PageLoader />
      </div>
    );
  }
  return (
    <TabProvider>
      <TabbedShellInner />
    </TabProvider>
  );
}

function TabbedShellInner() {
  // バージョン監視(useVersionCheck)は App.tsx 直下で常時稼働（BRU11-045）。
  usePushNotifications();
  const tabs = useTabs()!;
  const navigate = useNavigate();
  const location = useLocation();
  const navigationType = useNavigationType();
  const tabbedOuterRef = useRef<HTMLDivElement>(null);
  const modalDims = useTabModalDims(tabs.activeId);

  // 🌟 鉄壁の画面ブレ防止（TabbedShell版）:
  // タブシェル環境下においても、裏で発生するあらゆる不意の突き上げスクロールを
  // 完全に検知・遮断し、画面の最上部位置をミリ単位で死守します。
  useEffect(() => {
    const el = tabbedOuterRef.current;
    if (!el) return;

    const resetTabbedScroll = () => {
      if (el.scrollTop !== 0) el.scrollTop = 0;
      if (el.scrollLeft !== 0) el.scrollLeft = 0;
    };

    el.addEventListener("scroll", resetTabbedScroll, { passive: true });
    document.addEventListener("focusin", resetTabbedScroll, { passive: true });

    return () => {
      el.removeEventListener("scroll", resetTabbedScroll);
      document.removeEventListener("focusin", resetTabbedScroll);
    };
  }, []);

  useEffect(() => {
    tabs.setNavigate((path, opts) => navigate(path, opts));
  }, [navigate, tabs]);

  // ENHA2-059 実ルーターの今の場所を、どのタブが描くか。別の画面へ移る移動なら
  // どのタブも描かず（元のタブは元の URL のまま）、effect で新しいタブを開く
  const liveTabId = tabs.resolveLocation(location, navigationType);
  useEffect(() => {
    tabs.commitLocation(location);
    // 1つの移動につき1回（location.key で見分ける）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key, tabs.commitLocation]);

  useEffect(() => {
    // Web ではブラウザが先に受け取るので、Ctrl+T・Ctrl+W・Ctrl+数字 はアプリのタブに使わない
    if (!isNativeTabletApp()) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey)) return;
      if (e.key === "t" || e.key === "T") {
        e.preventDefault();
        tabs.openTab("/dashboard");
        return;
      }
      if (e.key === "w" || e.key === "W") {
        e.preventDefault();
        tabs.closeTab(tabs.activeId);
        return;
      }
      if (e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        const target = tabs.tabs[idx];
        if (target) {
          e.preventDefault();
          tabs.activateTab(target.id);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [tabs]);

  return (
    <div
      ref={tabbedOuterRef}
      style={{
        display: "flex",
        height: "100vh",
        width: "100vw",
        overflow: "hidden",
        background: "#F5F6F8",
        paddingTop: "var(--app-safe-top, env(safe-area-inset-top))",
        position: "relative",
        // KAIZEN202612-102 「前回のタブを引き継ぎますか？」の帯の分だけ、タブの帯の下端（モーダルの幕の上端）を下げる
        ["--restore-banner-h" as string]: tabs.restoreOffer ? `${RESTORE_BANNER_HEIGHT}px` : "0px",
      }}
    >
      <Sidebar />
      <div style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", position: "relative" }}>
        {/* KAIZEN202612-102 新しいブラウザのタブで、前回のタブを引き継ぐかを聞く帯（タブの並びの上） */}
        <RestoreTabsBanner />
        <TabBar modalOpen={modalDims.length > 0} />
        {/* ENHA2-059-2 上の帯（検索・通知）はタブの外に1つだけ置く。タブを開くたびに作り直すと
            通知・お知らせを読み込み直し、30秒ごとの通知の読み込みもタブの枚数分走るため */}
        <Topbar />
        {/* KAIZEN202612-075 タブの中で開くモーダルの幕の上端（タブの帯の下端）。
            ここにだけ置き、タブの外（左メニュー・上の帯）のモーダルは今のまま画面全体を覆う */}
        <div style={{ flex: 1, position: "relative", overflow: "hidden", ["--tab-modal-top" as string]: TAB_BAR_BOTTOM }}>
          {tabs.tabs.map((t) => (
            <TabPane key={t.id} tab={t} active={t.id === tabs.activeId} live={t.id === liveTabId} />
          ))}
        </div>
      </div>
      {/* KAIZEN202612-078 左メニューの上の部分・帯の上の余白（safe-area）・タブの帯を、まとめてモーダルの幕と同じ色で覆う。
          帯だけが明るく浮いて見えないように、帯も同じ暗さにする。覆いはクリックを通す（帯のタブ・「＋」は今までどおり押せる）。
          マウスを乗せたタブは、TabBar が覆いの上に出して明るく見せる */}
      {modalDims.map((d, i) => (
        <div
          key={i}
          data-tab-modal-strip=""
          aria-hidden
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            height: TAB_BAR_BOTTOM,
            zIndex: TAB_MODAL_STRIP_Z,
            background: d.background,
            backdropFilter: d.backdropFilter,
            pointerEvents: "none",
          }}
        />
      ))}
      {/* KAIZEN202612-075 左メニューの上の部分と、帯の上の余白（safe-area）は、今までどおり押せないようにする（見た目は上の覆い）。
          タブの帯の範囲だけは切り抜いて、帯を押せるようにする */}
      {modalDims.length > 0 && (
        <div
          aria-hidden
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            height: TAB_BAR_BOTTOM,
            zIndex: TAB_MODAL_STRIP_Z,
            clipPath: `polygon(0 0, 100% 0, 100% ${APP_SAFE_TOP}, ${SIDEBAR_WIDTH}px ${APP_SAFE_TOP}, ${SIDEBAR_WIDTH}px 100%, 0 100%)`,
          }}
        />
      )}
      {/* KAIZEN202612-075 入力中のモーダルがあるタブを閉じようとしたときの確認 */}
      {tabs.closeAsk && (
        <DialogShell title="タブを閉じる確認" size="sm" zIndex={1100} onClose={tabs.cancelClose}
          footer={<>
            <BtnSecondary onClick={tabs.cancelClose}>戻る</BtnSecondary>
            <button type="button" onClick={tabs.confirmClose}
              style={{ padding: "9px 20px", background: "#059669", color: "#fff", fontSize: 13, fontWeight: 700, borderRadius: 10, border: "none", cursor: "pointer", boxShadow: "0 2px 8px rgba(5,150,105,0.30)" }}>
              閉じる
            </button>
          </>}>
          <p style={{ fontSize: 14, color: "#1A1714", lineHeight: 1.7 }}>入力中の内容は消えます。閉じますか？</p>
        </DialogShell>
      )}
    </div>
  );
}