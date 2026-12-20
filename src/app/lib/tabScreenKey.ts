// ENHA2-059 アプリ内タブで「別の画面へ移る」かどうかを見分けるための、URL → 画面の種類。
//
// 種類が変わる移動は新しいタブで開き、同じ種類の中の移動（Wiki のページを選ぶ、
// WBS を一覧から開く など）は今のタブの中で移る。各画面の navigate・リンクは書き換えず、
// タブの側（TabContext）でこれを使ってまとめて見分ける。
//
//   /dashboard, /projects, /members …        → 1つ目の区切り（dashboard / projects / …）
//   /clients/:id/notes 以下                   → クライアントごとのメモ（client-notes:<id>）
//   /:slug, /:slug/<チケットのWBS・スプリント> → スプリント（<slug>:sprint）
//   /:slug/<画面>（wiki・wbs・files …）以下   → <slug>:<画面>
//   /:slug/wbs/:id/master                     → マスタースケジュール（<slug>:wbs-master）

/** 1つ目の区切りがそのまま画面になるもの（PROTECTED_ROUTES の固定の経路） */
const GLOBAL_SCREENS = new Set([
  "dashboard", "projects", "clients", "members", "permissions", "roles",
  "announcement-settings", "my-actions", "requests", "release-notes", "reports", "bug-reports", "organization",
]);

/** プロジェクトの中で、2つ目の区切りで画面が決まるもの */
export const PROJECT_SCREENS: Record<string, string> = {
  "ticket-search": "一覧検索",
  backlog: "バックログ",
  wiki: "Wiki",
  minutes: "議事録",
  files: "ファイルボックス",
  knowledge: "ナレッジノート",
  "release-notes": "リリースノート",
  github: "GitHub",
  whiteboard: "ホワイトボード",
  research: "高度検索",
  wbs: "WBS",
};

function segmentsOf(path: string): string[] {
  const pathname = path.split(/[?#]/)[0] || "/";
  return pathname.split("/").filter(Boolean);
}

/** URL から画面の種類を出す。同じ値なら同じ画面（タブの中で移る） */
export function screenKeyForPath(path: string): string {
  const seg = segmentsOf(path);
  if (seg.length === 0) return "dashboard";
  const [first, second, third, fourth] = seg;
  // 「外部連携」の画面は無くし、プロジェクト管理へ移す（KAIZEN202612-049）。古いリンクを別の画面として扱わない
  if (first === "settings" || first === "admin-settings") return "projects";
  if (first === "clients" && second && third === "notes") return `client-notes:${second}`;
  if (GLOBAL_SCREENS.has(first)) return first;
  // 削除したタスク（ENHA2-032）の旧 URL（/tasks・/:slug/tasks）は依頼リストへ移るので、依頼リストと同じ画面にする（ENHA2-060）
  if ((first === "tasks" && !second) || (second === "tasks" && seg.length === 2)) return "requests";
  if (!second) return `${first}:sprint`;
  if (second === "wbs" && third && fourth === "master") return `${first}:wbs-master`;
  if (PROJECT_SCREENS[second]) return `${first}:${second}`;
  // /:slug/<チケットのWBS> と /:slug/<スプリント識別子> は、どちらもスプリント一覧が引き受ける
  if (seg.length === 2) return `${first}:sprint`;
  return `${first}:${second}`;
}

/**
 * 画面の入口の URL か（左メニュー・プロジェクトの中のタブで来る URL）。
 * 入口で来たときは、もう開いているタブの中身（開いている WBS など）を残して切り替えるだけにする。
 * チケットなど中のものを指していれば、そのタブをそこへ移す。
 */
export function isScreenEntry(path: string): boolean {
  const seg = segmentsOf(path);
  if (seg.length <= 1) return true;
  const [first, second, third] = seg;
  if (first === "clients") return seg.length === 3 && third === "notes";
  if (GLOBAL_SCREENS.has(first)) return false;
  return seg.length === 2 && !!PROJECT_SCREENS[second];
}
