import { useEffect, useRef } from "react";
import { Topbar } from "./Topbar";
import { ProtectedRoutes } from "./AppRoutes";
import type { Tab } from "@/app/contexts/TabContext";
import { useRefresh } from "@/app/contexts/RefreshContext";

// 1タブ分のペイン。全タブを常時マウント(keep-alive)し、
// 非アクティブは visibility/inert で隠してスクロール位置・入力中フォーム・
// Handsontable のグリッド状態などを保持する。
// 実ルーターの現在地を描くのは live のタブだけ（TabContext.resolveLocation が決める）。
// ほかのタブは固定パスで描画する。表のタブでも、別の画面へ移る移動を見分けている間は
// live にならず元の URL のまま描く（いったん移り先を描くと、元のタブの画面が消えてしまう）。
// 親(TabbedShell)は position:relative のコンテナを用意する前提。
export function TabPane({ tab, active, live }: { tab: Tab; active: boolean; live: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const { refreshNonce } = useRefresh();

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
      aria-hidden={!active}
      style={{
        position: "absolute",
        inset: 0,
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        visibility: active ? "visible" : "hidden",
        pointerEvents: active ? "auto" : "none",
        zIndex: active ? 1 : 0,
      }}
    >
      <Topbar />
      {/* scrollbarGutter については AppShell の <main> と同じ（位置ずれ防止） */}
      <main style={{ flex: 1, overflow: "auto", scrollbarGutter: "stable" }}>
        {/* live は location 未指定(=実ルーター現在地)、それ以外は固定。
            refreshNonce を key にしてソフト更新時に再マウント→各ページの初期fetchを再実行する。 */}
        <div key={refreshNonce} style={{ display: "contents" }}>
          <ProtectedRoutes location={live ? undefined : tab.path} />
        </div>
      </main>
    </div>
  );
}
