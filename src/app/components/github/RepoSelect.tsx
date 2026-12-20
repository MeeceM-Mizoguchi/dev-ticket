// プロジェクトに登録した GitHub のリポジトリを選ぶ欄（KAIZEN202612-013）。
//
// ブランチ作成・AIで実装のダイアログ、GitHub の画面の切り替えで使う。
// 登録が1本だけのときも欄は出し、その1本を選んだ状態で変えられない（非活性）ようにする。
// ブラウザ標準の <select> なので、モーダルの中でも一覧が枠に切られない。
import type { CSSProperties } from "react";
import { repoLabel } from "@/app/lib/githubRepos";
import type { ProjectGithubRepo } from "@/app/types";

/** GitHub の画面で「すべてのリポジトリ」を選んだときの値 */
export const ALL_REPOS = "*";

/** 表示する文字。表示名があれば「表示名（owner/name）」、無ければ owner/name */
export function repoOptionLabel(r: Pick<ProjectGithubRepo, "repoFullName" | "displayName" | "isMain">): string {
  const name = r.displayName?.trim();
  const base = name ? `${name}（${r.repoFullName}）` : r.repoFullName;
  return r.isMain ? `★ ${base}` : base;
}

export function RepoSelect({ repos, value, onChange, disabled, allowAll, id, style }: {
  repos: ProjectGithubRepo[];
  value: string;
  onChange: (repo: string) => void;
  disabled?: boolean;
  /** 「すべてのリポジトリ」を選べるようにする（GitHub の画面だけ） */
  allowAll?: boolean;
  id?: string;
  style?: CSSProperties;
}) {
  // 1本だけなら選び直す意味が無いので変えられないようにする
  const locked = disabled || (repos.length <= 1 && !allowAll);
  // 選んでいる値が一覧に無いと <select> は先頭を表示してしまうので、必ず選択肢に含める
  const missing = value && value !== ALL_REPOS && !repos.some(r => r.repoFullName === value);
  return (
    <select id={id} value={value} disabled={locked}
      onChange={e => onChange(e.target.value)}
      title={repos.length <= 1 && !allowAll ? "このプロジェクトに登録されているリポジトリは1本です" : undefined}
      style={{
        padding: "7px 10px", fontSize: 12, borderRadius: 8, border: "1px solid rgba(26,23,20,0.14)",
        background: locked ? "#F4F5F6" : "#FFF", color: locked ? "#6B6458" : "#1A1714",
        fontFamily: "var(--font-mono)", maxWidth: "100%", cursor: locked ? "default" : "pointer", ...style,
      }}>
      {allowAll && <option value={ALL_REPOS}>すべてのリポジトリ</option>}
      {missing && <option value={value}>{value}</option>}
      {repos.map(r => <option key={r.repoFullName} value={r.repoFullName}>{repoOptionLabel(r)}</option>)}
    </select>
  );
}

/** PR・ブランチの行に付ける、リポジトリの表示名の小さな札 */
export function RepoChip({ repo, repos }: { repo: string | null | undefined; repos: ProjectGithubRepo[] }) {
  if (!repo) return null;
  const hit = repos.find(r => r.repoFullName.toLowerCase() === repo.toLowerCase());
  const label = hit ? repoLabel(hit) : repo;
  return (
    <span title={repo}
      style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 10, background: "#EEF2FF", color: "#4338CA", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
      {label}
    </span>
  );
}
