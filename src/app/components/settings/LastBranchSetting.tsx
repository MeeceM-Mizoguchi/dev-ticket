// 最後のブランチ（本番に出るブランチ）の設定（KAIZEN202612-095）。プロジェクトの設定の「GitHub」に置く。
//
// ・リポジトリごとに1つ決める。決めていないときは、今までどおり Vercel の設定か GitHub のデプロイの記録から分かった本番のブランチを使う
// ・最後のブランチにマージしたチケットは、受入待ちのままでもリリースノートに入る（リリース日はマージした日）
// ・保存はサーバーの API（flow-last-branch）だけ。github_flow_repos は画面から書けない（RLS）
// ・選んだらその場で保存する（ほかの項目の「保存」ボタンとは別）
import { useCallback, useEffect, useRef, useState } from "react";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { useToast } from "@/app/contexts/ToastContext";
import { saveLastBranch } from "@/app/lib/githubFlow";
import { fetchReposForProjects, repoLabel } from "@/app/lib/githubRepos";
import { labelCls } from "@/app/lib/helpers";
import type { ProjectGithubRepo } from "@/app/types";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { ErrorNote } from "./parts";

/** リポジトリごとの今の値 */
interface RepoState { last: string | null; prod: string | null; envs: string[] | null }

const note = { fontSize: 11, color: "#6B7280", marginTop: 3, lineHeight: 1.7 } as const;

/** 候補。ブランチ管理の環境＋main・production＋今の本番のブランチ・既定ブランチ（GitHub に無いものは保存のときにサーバーが断る） */
function choicesOf(r: ProjectGithubRepo, s: RepoState | undefined): string[] {
  const out: string[] = [];
  const add = (v: string | null | undefined) => {
    const n = String(v ?? "").trim();
    if (n && !out.some(x => x.toLowerCase() === n.toLowerCase())) out.push(n);
  };
  for (const e of s?.envs ?? []) add(e);
  add("main");
  add("production");
  add(s?.prod);
  add(r.defaultBranch);
  add(s?.last);
  return out;
}

export function LastBranchSetting({ projectId, reloadKey, isAdmin }: {
  projectId: string;
  /** リポジトリの紐付けを保存したら変わる値。読み直す */
  reloadKey: number;
  /** 変えられるのはオーナー・管理者だけ（サーバーも同じ判定） */
  isAdmin: boolean;
}) {
  const { toast } = useToast();
  const [repos, setRepos] = useState<ProjectGithubRepo[] | null>(null);
  const [states, setStates] = useState<Record<string, RepoState>>({});
  /** 列がまだ無い（SQL を当てる前） */
  const [notReady, setNotReady] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [savingRepo, setSavingRepo] = useState<string | null>(null);
  const [error, setError] = useState("");
  const savingRef = useRef(false); // BUG-05

  const load = useCallback(async () => {
    if (!isSupabaseEnabled) { setRepos([]); return; }
    try {
      const { data: p, error: pErr } = await supabase!.from("projects")
        .select("id, github_repo_full_name, github_default_branch").eq("id", projectId).maybeSingle();
      if (pErr) throw new Error(pErr.message);
      const row = (p ?? {}) as any;
      const { byProject } = await fetchReposForProjects([{
        id: projectId, githubRepoFullName: row.github_repo_full_name, githubDefaultBranch: row.github_default_branch,
      } as any]);
      const list = byProject.get(projectId) ?? [];
      let ready = true;
      let flowRows: any[] = [];
      const { data: f, error: fErr } = await supabase!.from("github_flow_repos")
        .select("repo, last_branch, prod_branch, envs").eq("project_id", projectId).order("repo", { ascending: true });
      if (fErr) {
        ready = false;
        const { data: f2 } = await supabase!.from("github_flow_repos")
          .select("repo, prod_branch, envs").eq("project_id", projectId).order("repo", { ascending: true });
        flowRows = (f2 ?? []) as any[];
      } else flowRows = (f ?? []) as any[];
      const next: Record<string, RepoState> = {};
      for (const r of list) {
        const fr = flowRows.find(x => String(x.repo).toLowerCase() === r.repoFullName.toLowerCase());
        next[r.repoFullName] = {
          last: fr?.last_branch ?? null,
          prod: fr?.prod_branch ?? null,
          envs: Array.isArray(fr?.envs) ? fr.envs.map((e: any) => String(e?.name ?? "")).filter(Boolean) : null,
        };
      }
      setNotReady(!ready);
      setStates(next);
      setRepos(list);
      setLoadError("");
    } catch (e) {
      setLoadError((e as Error)?.message ?? "読み込めませんでした");
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load, reloadKey]);

  const change = async (r: ProjectGithubRepo, value: string) => {
    if (savingRef.current || !isAdmin) return;
    const branch = value || null;
    if ((states[r.repoFullName]?.last ?? null) === branch) return;
    savingRef.current = true;
    setSavingRepo(r.repoFullName);
    setError("");
    try {
      await saveLastBranch({ projectId, repo: r.repoFullName, branch });
      setStates(prev => ({ ...prev, [r.repoFullName]: { ...(prev[r.repoFullName] ?? { prod: null, envs: null }), last: branch } }));
      toast(branch ? `最後のブランチを「${branch}」にしました` : "最後のブランチを未設定に戻しました");
    } catch (e) {
      setError((e as Error)?.message || "保存できませんでした。時間をおいて、もう一度お試しください。");
    } finally {
      savingRef.current = false;
      setSavingRepo(null);
    }
  };

  if (!repos) return loadError ? <ErrorNote>設定を読み込めませんでした（{loadError}）</ErrorNote> : <InlineLoading />;
  if (repos.length === 0) return null;

  return (
    <div data-last-branch-setting="">
      <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>最後のブランチ（本番に出るブランチ）</p>
      <p style={note}>
        ここにマージしたチケットは、受入待ちのままでもリリースノートに入ります（リリース日はマージした日。受入OK などでクローズしても変わりません）。
        未設定なら、Vercel の設定か GitHub のデプロイの記録から分かった本番のブランチを使います。
        本番反映の確認が「反映まで待つ」のプロジェクトでは、マージしただけではリリースノートに入れず、本番に届いてから入ります。
      </p>
      {notReady && <p style={{ ...note, color: "#B45309" }}>保存する準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。</p>}
      <div style={{ display: "flex", flexDirection: "column", gap: 10, marginTop: 10 }}>
        {repos.map(r => {
          const s = states[r.repoFullName];
          const current = s?.prod || r.defaultBranch || "";
          return (
            <div key={r.repoFullName}>
              {repos.length > 1 && <label className={labelCls}>{r.isMain ? "★ " : ""}{repoLabel(r)}</label>}
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <div style={{ flex: 1, minWidth: 0, maxWidth: 420 }}>
                  <CustomSelect
                    value={s?.last ?? ""}
                    disabled={!isAdmin || notReady || savingRepo !== null}
                    options={[
                      { value: "", label: `未設定（今の本番のブランチ：${current || "分からない"}）` },
                      ...choicesOf(r, s).map(b => ({ value: b, label: b })),
                    ]}
                    onChange={v => { void change(r, v); }}
                  />
                </div>
                {savingRepo === r.repoFullName && <InlineLoading label="保存しています" size={11} />}
              </div>
            </div>
          );
        })}
      </div>
      {!isAdmin && <p style={note}>変えられるのは、オーナーと管理者だけです。</p>}
      {error && <ErrorNote>{error}</ErrorNote>}
    </div>
  );
}
