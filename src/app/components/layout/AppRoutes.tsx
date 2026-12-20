import { Routes, Route, Navigate, useLocation } from "react-router";
import type { ReactElement } from "react";
import { ErrorBoundary } from "@/app/components/ErrorBoundary";
import { RouteNotFoundPage } from "@/app/components/shared/NotFoundView";
import { Dashboard } from "@/app/pages/Dashboard";
import { ProjectsPage } from "@/app/pages/ProjectsPage";
import { SprintPage } from "@/app/pages/SprintPage";
import { ClientsPage } from "@/app/pages/ClientsPage";
import { ClientNotesPage } from "@/app/pages/ClientNotesPage";
import { MembersPage } from "@/app/pages/MembersPage";
import { PermissionsPage } from "@/app/pages/PermissionsPage";
import { RolesPage } from "@/app/pages/RolesPage";

import { MyActionsPage } from "@/app/pages/MyActionsPage";
import { RequestsPage } from "@/app/pages/RequestsPage";
import { ReleaseNotesPage } from "@/app/pages/ReleaseNotesPage";
import { ReportsPage } from "@/app/pages/ReportsPage";
import { BacklogPage } from "@/app/pages/BacklogPage";
import { TicketSearchPage } from "@/app/pages/TicketSearchPage";
import { BugReportsPage } from "@/app/pages/BugReportsPage";
import { WikiPage } from "@/app/pages/WikiPage";
import { MinutesPage } from "@/app/pages/MinutesPage";
import { FileBoxPage } from "@/app/pages/FileBoxPage";
import { KnowledgePage } from "@/app/pages/KnowledgePage";
import { WhiteboardPage } from "@/app/pages/WhiteboardPage";
import { WbsPage } from "@/app/pages/WbsPage";
import { WbsMasterSchedulePage } from "@/app/pages/WbsMasterSchedulePage";
import { GithubPage } from "@/app/pages/GithubPage";
import { OrganizationPage } from "@/app/pages/OrganizationPage";
import { AnnouncementSettingsPage } from "@/app/pages/AnnouncementSettingsPage";
import { ProjectArchiveGuard } from "@/app/components/projects/ProjectArchiveGuard";
import { ResearchPage } from "@/app/pages/ResearchPage";
import { ResearchQuoteHighlighter } from "@/app/components/research/ResearchQuoteHighlighter";

// 保護下(ログイン後)ページの単一定義。
export const PROTECTED_ROUTES: { path: string; element: ReactElement }[] = [
  { path: "/dashboard", element: <Dashboard /> },
  { path: "/projects", element: <ProjectsPage /> },
  { path: "/clients", element: <ClientsPage /> },
  // クライアント単位の打ち合わせメモ（プロジェクト配下の議事録とは別物）
  { path: "/clients/:clientId/notes", element: <ClientNotesPage /> },
  // フォルダ用の静的セグメントなので /:noteId より優先される
  { path: "/clients/:clientId/notes/folders/:folderId", element: <ClientNotesPage /> },
  { path: "/clients/:clientId/notes/:noteId", element: <ClientNotesPage /> },
  { path: "/members", element: <MembersPage /> },
  { path: "/permissions", element: <PermissionsPage /> },
  { path: "/roles", element: <RolesPage /> },
  // 「外部連携」の画面は無くし、プロジェクトの設定へまとめた（KAIZEN202612-049）。古いリンクはプロジェクト管理へ移す
  { path: "/settings", element: <Navigate to="/projects" replace /> },
  { path: "/admin-settings", element: <Navigate to="/projects" replace /> },
  { path: "/announcement-settings", element: <AnnouncementSettingsPage /> },
  { path: "/my-actions", element: <MyActionsPage /> },
  { path: "/requests", element: <RequestsPage /> },
  // タスク（ENHA2-032）は ENHA2-060 で削除した。過去の URL・ブックマークは依頼リストへ移す
  { path: "/tasks", element: <Navigate to="/requests" replace /> },
  { path: "/release-notes", element: <ReleaseNotesPage /> },
  { path: "/reports", element: <ReportsPage /> },
  { path: "/bug-reports", element: <BugReportsPage /> },
  { path: "/organization", element: <OrganizationPage /> },
  // Sprint list
  { path: "/:projectSlug", element: <SprintPage /> },
  // ENHA2-048 チケット一覧検索（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/ticket-search", element: <TicketSearchPage /> },
  { path: "/:projectSlug/backlog", element: <BacklogPage /> },
  // フォルダ用の静的セグメントなので /:itemId より優先される
  { path: "/:projectSlug/backlog/folders/:folderId", element: <BacklogPage /> },
  { path: "/:projectSlug/backlog/:itemId", element: <BacklogPage /> },
  
  // 🌟 修正: Wikiの動的パスパラメータを明示的にマッピング
  { path: "/:projectSlug/wiki", element: <WikiPage /> },
  { path: "/:projectSlug/wiki/folders/:folderId", element: <WikiPage /> },
  { path: "/:projectSlug/wiki/pages/:pageId", element: <WikiPage /> },
  { path: "/:projectSlug/wiki/*", element: <WikiPage /> },
  
  { path: "/:projectSlug/minutes", element: <MinutesPage /> },
  // フォルダ用の静的セグメントなので /:minuteId より優先される
  { path: "/:projectSlug/minutes/folders/:folderId", element: <MinutesPage /> },
  { path: "/:projectSlug/minutes/:minuteId", element: <MinutesPage /> },
  // ENHA2-035 ファイルボックス（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/files", element: <FileBoxPage /> },
  // 削除したタスク（ENHA2-032）の旧 URL。依頼リストへ移す（同上。/:projectSlug/:segment より必ず前に置くこと）
  { path: "/:projectSlug/tasks", element: <Navigate to="/requests" replace /> },
  // ナレッジノート（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/knowledge", element: <KnowledgePage /> },
  { path: "/:projectSlug/knowledge/:docId", element: <KnowledgePage /> },
  // リリースノート（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/release-notes", element: <ReleaseNotesPage /> },
  // GitHub連携（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/github", element: <GithubPage /> },
  { path: "/:projectSlug/whiteboard", element: <WhiteboardPage /> },
  { path: "/:projectSlug/whiteboard/:boardId", element: <WhiteboardPage /> },
  // ENHA2-055 高度検索（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/research", element: <ResearchPage /> },
  // ENHA2-053 WBS（静的セグメントなので /:projectSlug/:segment より優先される）
  { path: "/:projectSlug/wbs", element: <WbsPage /> },
  { path: "/:projectSlug/wbs/:wbsId", element: <WbsPage /> },
  // WBSのマスタースケジュール（大項目だけを矢羽根で表示）
  { path: "/:projectSlug/wbs/:wbsId/master", element: <WbsMasterSchedulePage /> },
  // チケット一覧(スプリント詳細)画面は廃止した。配布済みのチケットURL(/PJ/BRU4-016)を
  // 生かすため、この経路もスプリント一覧が引き受ける。スプリント識別子だけのURLは
  // スプリント一覧へ寄せ、どちらでもないセグメントはその場で404を出す。
  { path: "/:projectSlug/:segment", element: <SprintPage /> },
  // どのルートにも当たらないURL。黙ってダッシュボードへ飛ばすと「リンクが壊れている」のか
  // 「打ち間違えた」のかが分からないため、理由とURLを出す 404 を描画する。
  // 保護シェル配下に置いてあるので、サイドバー付きのまま表示される。
  { path: "*", element: <RouteNotFoundPage /> },
].map(withProjectArchiveGuard);

// BRU25-012 /:projectSlug で始まる経路（プロジェクトの中の全画面）を、アーカイブの確認で包む。
// 1か所で包むので、経路を足しても各画面に判定を足す必要は無い。
function withProjectArchiveGuard(r: { path: string; element: ReactElement }): { path: string; element: ReactElement } {
  if (!r.path.startsWith("/:projectSlug")) return r;
  return { path: r.path, element: <ProjectArchiveGuard>{r.element}</ProjectArchiveGuard> };
}

export function ProtectedRoutes({ location, live }: { location?: string; live?: boolean }) {
  const current = useLocation();
  // アクティブタブは location 未指定(=実ルーター現在地)。境界リセット用のキーは実際に描画を
  // 駆動している経路にそろえる（固定 location があればそれ、無ければ現在地）。
  const resetKey = location ?? current.pathname + current.search;
  return (
    // アプリ全体の保険（BRU7-043）: いずれかのページが描画中に例外を投げても白画面にしない。
    // 画面遷移のたびに境界をリセットし、他画面へ移れば自然に復帰する。
    <ErrorBoundary resetKeys={[resetKey]}>
      <Routes location={location}>
        {PROTECTED_ROUTES.map((r) => (
          <Route key={r.path} path={r.path} element={r.element} />
        ))}
      </Routes>
      {/* ENHA2-055 高度検索の出典から移ってきたとき、根拠の文を目立たせる。
          非アクティブのタブ（location 固定）では動かさない */}
      {(live ?? !location) && <ResearchQuoteHighlighter />}
    </ErrorBoundary>
  );
}