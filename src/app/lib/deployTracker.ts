// 本番へマージしたあとのデプロイを追い始める合図（KAIZEN202612-058）。
//
// マージを呼ぶ所（lib/github.ts・lib/githubFlow.ts）が、サーバーの応答に deploy が入っていた
// とき（＝本番のブランチへのマージ）だけ trackDeploy() を呼ぶ。表示する側
// （components/github/DeployProgressModal.tsx）は App の最上位に1つだけ置く。
// マージした人の画面でしか呼ばれないので、ほかの人の画面にはモーダルは出ない。

/** サーバーがマージの応答に添える「追うコミット」 */
export interface GithubDeployTrack {
  sha: string;
  /** マージ先（本番のブランチ） */
  branch: string;
  repo: string;
}

export interface DeployTrack extends GithubDeployTrack {
  projectId: string;
  /** モーダルの下に出す「何をマージしたか」 */
  label: string;
  /** マージが終わった時刻（経過時間の起点） */
  at: number;
}

let listener: ((t: DeployTrack) => void) | null = null;

/** デプロイを追い始める。表示する側がまだ居なければ何もしない */
export function trackDeploy(t: Omit<DeployTrack, "at">) {
  listener?.({ ...t, at: Date.now() });
}

/** 表示する側が受け取りを登録する。戻り値で外す */
export function onDeployTrack(fn: (t: DeployTrack) => void): () => void {
  listener = fn;
  return () => { if (listener === fn) listener = null; };
}
