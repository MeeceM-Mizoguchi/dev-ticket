import { useEffect } from "react";
import { Routes, Route, Navigate, useNavigate } from "react-router";
import { Capacitor } from "@capacitor/core";
import { setWebNavigate } from "@/app/contexts/TabContext";
import { ToastProvider } from "@/app/contexts/ToastContext";
import { UploadProvider } from "@/app/contexts/UploadContext";
import { UploadPanel } from "@/app/components/files/UploadPanel";
import { AlertProvider } from "@/app/contexts/AlertContext";
import { AuthProvider } from "@/app/contexts/AuthContext";
import { PreviewPanelProvider } from "@/app/contexts/PreviewPanelContext";
import { LinkPreviewPanel } from "@/app/components/shared/LinkPreviewPanel";
import { ExportProgressOverlay } from "@/app/components/shared/ExportProgressOverlay";
import { GithubRunOverlay } from "@/app/components/github/GithubRunOverlay";
import { MergeCelebrationHost } from "@/app/components/github/MergeCelebration";
import { DeployProgressHost } from "@/app/components/github/DeployProgressModal";
import { ProtectedShell } from "@/app/components/layout/AppShell";
import { PROTECTED_ROUTES } from "@/app/components/layout/AppRoutes";
import { LoginPage } from "@/app/pages/LoginPage";
import { AcceptInvitePage } from "@/app/pages/AcceptInvitePage";
import { LandingPage } from "@/app/pages/lp/LandingPage";
import { DemoBookingPage } from "@/app/pages/lp/DemoBookingPage";
import { DemoPreviewPage } from "@/app/pages/lp/DemoPreviewPage";
import { PrivacyPolicyPage } from "@/app/pages/lp/PrivacyPolicyPage";
import { TermsOfServicePage } from "@/app/pages/lp/TermsOfServicePage";
import { NewsListPage } from "@/app/pages/lp/news/NewsListPage";
import { NewsArticlePage } from "@/app/pages/lp/news/NewsArticlePage";
import { WbsSharePage } from "@/app/pages/WbsSharePage";
import { OrgProvider } from "@/app/contexts/OrgContext";
import { PlanProvider } from "@/app/contexts/PlanContext";
import { useVersionCheck } from "@/app/hooks/useVersionCheck";
import { AppUpdateOverlay } from "@/app/components/shared/AppUpdateOverlay";
import { NativeTitleTips } from "@/app/components/shared/HoverTip";

// ネイティブアプリ(macOS/iPad)では営業用LPを表示せず、
// ログイン済みならダッシュボード、未ログインならログイン画面へ直行する。
// Web版は従来どおりLPを表示する。
// Web(非タブ)環境で BrowserRouter の navigate をモジュールブリッジへ登録する。
// これにより navigateInActiveTab がフルリロードなしで SPA 遷移でき、通話中の
// 画面遷移で CallProvider がアンマウント→通話が切れる問題を防ぐ。
// タブモード(ネイティブ)では navigateInActiveTab がタブ遷移を優先するため無害。
function WebNavBridge() {
  const navigate = useNavigate();
  useEffect(() => {
    setWebNavigate(navigate);
    return () => setWebNavigate(null);
  }, [navigate]);
  return null;
}

// 新しいバージョンがデプロイされたら自動でリロードする監視（BRU11-045）。
// ログイン済み画面だけでなくログイン画面/LP/スプラッシュ中も含めて常時動かすため、
// シェルではなくアプリ最上位（ToastProvider の内側）に置く。
// 検知から新しい画面に切り替わり終わるまでは AppUpdateOverlay が全画面で進捗を出す。
function VersionWatcher() {
  useVersionCheck();
  return <AppUpdateOverlay />;
}

function RootRoute() {
  if (Capacitor.isNativePlatform()) {
    const loggedIn = sessionStorage.getItem("isLoggedIn") === "true";
    return <Navigate to={loggedIn ? "/dashboard" : "/login"} replace />;
  }
  return <LandingPage />;
}

export default function App() {
  return (
    <ToastProvider>
      {/* ファイルボックスのアップロード。画面を移っても送信と右下の表示が切れないよう最上位に置く（BRU20-010） */}
      <UploadProvider>
      <UploadPanel />
      <VersionWatcher />
      {/* title 属性のツールチップを、全画面でブラウザ標準からアプリの見た目へ置き換える */}
      <NativeTitleTips />
      <AlertProvider>
        <AuthProvider>
          <PreviewPanelProvider>
          <WebNavBridge />
          <LinkPreviewPanel />
          <ExportProgressOverlay />
          {/* 閉じたあともサーバー側で続いていたマージ・PR作成を、ログイン直後に拾って
              進捗モーダルを出し直す。どの画面から戻ってきても効くようにここに置く */}
          <GithubRunOverlay />
          {/* マージが終わったときの全画面の表示。出す側はどの画面にも居るのでここに1つだけ置く */}
          <MergeCelebrationHost />
          {/* 本番へマージした人にだけ、デプロイの進み具合を出す。「マージ完了」の表示が閉じてから出る（KAIZEN202612-058） */}
          <DeployProgressHost />
          <Routes>
            <Route path="/" element={<RootRoute />} />
            <Route path="/book-demo" element={<DemoBookingPage />} />
            <Route path="/demo-preview" element={<DemoPreviewPage />} />
            <Route path="/privacy" element={<PrivacyPolicyPage />} />
            <Route path="/terms" element={<TermsOfServicePage />} />
            <Route path="/news" element={<NewsListPage />} />
            <Route path="/news/:slug" element={<NewsArticlePage />} />
            <Route path="/login" element={<LoginPage />} />
            <Route path="/accept-invite" element={<AcceptInvitePage />} />
            {/* KAIZEN202612-006 AI からの更新の案の、見るだけのリンク（ログイン不要） */}
            <Route path="/wbs-share/:token" element={<WbsSharePage />} />
            <Route element={<OrgProvider><PlanProvider><ProtectedShell /></PlanProvider></OrgProvider>}>
              {PROTECTED_ROUTES.map((r) => (
                <Route key={r.path} path={r.path} element={r.element} />
              ))}
            </Route>
            {/* 不明なURLの受け皿は PROTECTED_ROUTES 末尾の "*"（404画面）が担う。
                ここで /dashboard へ飛ばしてしまうと 404 に辿り着けない。 */}
          </Routes>
          </PreviewPanelProvider>
        </AuthProvider>
      </AlertProvider>
      </UploadProvider>
    </ToastProvider>
  );
}
