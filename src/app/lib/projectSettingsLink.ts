// プロジェクトの設定（ProjectSettingsDialog）の項目と、その項目を開く URL（KAIZEN202612-049）。
//
// /<プロジェクト識別子>?settings=<項目> を開くと、スプリント管理の画面が設定のその項目を開く。
// Slack・GitHub・Google の接続から戻るときも同じ URL に、結果（slack / github / google = success …）を付けて戻す。
// ★ 項目の名前は api/_lib/projectSettingsUrl.ts と揃えること

export type ProjectSettingsItem = "basic" | "github" | "infra" | "notify" | "files";

const ITEMS: ProjectSettingsItem[] = ["basic", "github", "infra", "notify", "files"];

export const SETTINGS_PARAM = "settings";
/** 接続から戻ったときに付くもの。読んだら URL から消す */
const RESULT_PARAMS = ["slack", "github", "google", "message", "repos", "action", "projectId"];

/** 接続から戻ったときの結果の文 */
export interface SettingsNotice { type: "success" | "error"; message: string }

export function projectSettingsPath(slug: string, item: ProjectSettingsItem): string {
  return `/${encodeURIComponent(slug)}?${SETTINGS_PARAM}=${item}`;
}

/** 接続の結果の文。結果が付いていなければ null */
export function connectionNotice(params: URLSearchParams): SettingsNotice | null {
  const message = params.get("message");
  const repos = params.get("repos");
  const count = repos && /^\d+$/.test(repos) ? `（${repos}リポジトリ）` : "";
  switch (params.get("slack")) {
    case "success": return { type: "success", message: "Slackへの接続が完了しました。続けて、通知先チャンネルを入力して保存してください。" };
    case "error": return { type: "error", message: message || "Slackへの接続に失敗しました" };
  }
  switch (params.get("github")) {
    // 成功で終わらせず、次の作業（リポジトリの紐付け）へ誘導する
    case "success": return { type: "success", message: `GitHubに接続しました${count}。次に、このプロジェクトのリポジトリを紐付けてください。` };
    // 「リポジトリを追加・変更」から戻ってきたとき。新規接続ではないので文言を分ける
    case "updated": return { type: "success", message: `GitHubのリポジトリ設定を更新しました${count}。` };
    case "error": return { type: "error", message: message || "GitHubへの接続に失敗しました" };
  }
  switch (params.get("google")) {
    case "success": return { type: "success", message: "Googleアカウントを連携しました。続けて保存先を選択して保存してください。" };
    case "error": return { type: "error", message: message || "Googleへの接続に失敗しました" };
  }
  return null;
}

/** 開く項目と結果を URL から読む。設定を開く URL でなければ null */
export function readSettingsParams(params: URLSearchParams): { item: ProjectSettingsItem; notice: SettingsNotice | null; githubConnected: boolean } | null {
  const raw = params.get(SETTINGS_PARAM);
  if (raw === null) return null;
  const item = ITEMS.find(i => i === raw) ?? "basic";
  const github = params.get("github");
  return { item, notice: connectionNotice(params), githubConnected: github === "success" || github === "updated" };
}

/** 読み終えた項目・結果を除いたクエリ（リロードで開き直さないため） */
export function withoutSettingsParams(params: URLSearchParams): URLSearchParams {
  const next = new URLSearchParams(params);
  for (const k of [SETTINGS_PARAM, ...RESULT_PARAMS]) next.delete(k);
  return next;
}

// ── GitHub から、どのプロジェクトから始めたか分からずに戻ったとき ─────────
// GitHub の画面でリポジトリを選び直して戻ると、こちらが付けた目印（state）が返ってこないことがある。
// 出かける前に、同じブラウザのタブに開いていた設定を控えておき、戻ったらそこを開く。
const PENDING_KEY = "github_settings_return";
const PENDING_MS = 30 * 60_000;

export function rememberGithubReturn(path: string): void {
  try { sessionStorage.setItem(PENDING_KEY, JSON.stringify({ path, at: Date.now() })); } catch { /* 控えられなければプロジェクト管理に出す */ }
}

/** 控えた場所を1回だけ取り出す */
export function takeGithubReturn(): string | null {
  try {
    const raw = sessionStorage.getItem(PENDING_KEY);
    sessionStorage.removeItem(PENDING_KEY);
    const { path, at } = JSON.parse(raw ?? "null") ?? {};
    if (typeof path !== "string" || !/^\/[^/\\]/.test(path) || Date.now() - Number(at) > PENDING_MS) return null;
    return path;
  } catch { return null; }
}
