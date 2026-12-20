// 本番反映の確認と、マージ前のチェック（docs/deploy-verification-design.md）。
// 今まで設定モーダルにあった項目を、プロジェクトの設定の「GitHub」に移したもの（KAIZEN202612-049）。
//
// 「マージした」と「本番に届いた」を別の事実として扱うための設定。
// ここが未設定だと、デプロイが止まっていても全件「リリース済み」になる。
// メインのリポジトリの値は projects の列（サーバーが使う）と表の両方に、2本目以降は表の行に書く（KAIZEN202612-013-4）。
import { useCallback, useEffect, useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { useToast } from "@/app/contexts/ToastContext";
import { DEPLOY_MODE_LABELS, REQUIRE_CHECKS_LABELS } from "@/app/lib/github";
import { fetchReposForProjects, repoLabel } from "@/app/lib/githubRepos";
import { inputCls, labelCls } from "@/app/lib/helpers";
import type { GithubDeployCheckMode, GithubRequireChecksMode, ProjectGithubRepo } from "@/app/types";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { ErrorNote } from "./parts";

/** 本番反映の確認の設定（1リポジトリ分） */
interface DeployDraft { url: string; key: string; mode: GithubDeployCheckMode }

const EMPTY: DeployDraft = { url: "", key: "", mode: "off" };
const same = (a: DeployDraft, b: DeployDraft) => a.url === b.url && a.key === b.key && a.mode === b.mode;

/** 確認先URLとモードの組み合わせの誤り。問題が無ければ空 */
function deployDraftError(d: DeployDraft, name?: string): string {
  const url = d.url.trim();
  const who = name ? `「${name}」の` : "";
  // 確認先URLが無いのに「反映まで待つ」を選ぶと、チケットが永久にリリース待ちで止まる
  if (!url && d.mode !== "off") return `${who}本番反映の確認先URLを入力してください（未入力なら「確認しない」を選んでください）。`;
  if (url && !/^https?:\/\//i.test(url)) return `${who}確認先URLは http:// または https:// から入力してください。`;
  return "";
}

/** 保存する列の値。URL が無ければ確認しない */
function deployColumns(d: DeployDraft) {
  const url = d.url.trim();
  return {
    deploy_check_url: url || null,
    deploy_check_key: url ? (d.key.trim() || "buildId") : null,
    deploy_check_mode: url ? d.mode : "off",
  };
}

const note = { fontSize: 11, color: "#6B7280", marginTop: 3, lineHeight: 1.7 } as const;

export function GithubDeployCheckSetting({ projectId, reloadKey, onSaved, onDirtyChange }: {
  projectId: string;
  /** リポジトリの紐付けを保存したら変わる値。リポジトリを読み直す（入力の途中の値は残す） */
  reloadKey: number;
  onSaved?: () => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { toast } = useToast();
  const [repos, setRepos] = useState<ProjectGithubRepo[] | null>(null);
  const [tableReady, setTableReady] = useState(false);
  const [saved, setSaved] = useState<Record<string, DeployDraft>>({});
  /** 変えた分だけ持つ */
  const [edits, setEdits] = useState<Record<string, DeployDraft>>({});
  const [savedChecks, setSavedChecks] = useState<GithubRequireChecksMode>("warn");
  const [checksEdit, setChecksEdit] = useState<GithubRequireChecksMode | null>(null);
  const [error, setError] = useState("");
  const [loadError, setLoadError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05

  const load = useCallback(async () => {
    if (!isSupabaseEnabled) { setRepos([]); return; }
    try {
      const { data: p, error: pErr } = await supabase!.from("projects")
        .select("id, github_repo_full_name, github_default_branch, deploy_check_url, deploy_check_key, deploy_check_mode, require_checks_mode")
        .eq("id", projectId).maybeSingle();
      if (pErr) throw new Error(pErr.message);
      const row = (p ?? {}) as any;
      const { byProject, tableReady: ready } = await fetchReposForProjects([{
        id: projectId, githubRepoFullName: row.github_repo_full_name, githubDefaultBranch: row.github_default_branch,
        deployCheckUrl: row.deploy_check_url, deployCheckKey: row.deploy_check_key, deployCheckMode: row.deploy_check_mode,
      }]);
      const list = byProject.get(projectId) ?? [];
      setTableReady(ready);
      setSaved(Object.fromEntries(list.map(r => [r.repoFullName, r.isMain
        // メインはサーバーが projects の列を使うので、そちらの値を出す
        ? { url: row.deploy_check_url ?? "", key: row.deploy_check_key ?? "", mode: row.deploy_check_mode ?? "off" }
        : { url: r.deployCheckUrl ?? "", key: r.deployCheckKey ?? "", mode: r.deployCheckMode ?? "off" }])));
      setSavedChecks(row.require_checks_mode ?? "warn");
      setRepos(list);
      setLoadError("");
    } catch (e) {
      setLoadError((e as Error)?.message ?? "読み込めませんでした");
    }
  }, [projectId]);
  useEffect(() => { void load(); }, [load, reloadKey]);

  const list = repos ?? [];
  const valueOf = (repo: string) => edits[repo] ?? saved[repo] ?? EMPTY;
  const checks = checksEdit ?? savedChecks;
  const dirty = list.some(r => !same(valueOf(r.repoFullName), saved[r.repoFullName] ?? EMPTY)) || checks !== savedChecks;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (repo: string, patch: Partial<DeployDraft>) => {
    setEdits(prev => ({ ...prev, [repo]: { ...valueOf(repo), ...patch } }));
    setError("");
  };

  const save = async () => {
    if (savingRef.current || !isSupabaseEnabled) return;
    const multi = list.length > 1;
    for (const r of list) {
      const invalid = deployDraftError(valueOf(r.repoFullName), multi ? repoLabel(r) : undefined);
      if (invalid) { setError(invalid); return; }
    }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      const main = list.find(r => r.isMain) ?? list[0];
      const { data, error: pErr } = await supabase!.from("projects")
        .update({ ...(main ? deployColumns(valueOf(main.repoFullName)) : {}), require_checks_mode: checks })
        .eq("id", projectId).select("id");
      if (pErr) throw new Error("保存に失敗しました。時間をおいて再度お試しください。");
      if (!data?.length) throw new Error("保存できませんでした。編集権限をご確認ください。");
      if (tableReady) {
        for (const r of list) {
          const { error: rErr } = await supabase!.from("project_github_repos")
            .update({ ...deployColumns(valueOf(r.repoFullName)), updated_at: new Date().toISOString() })
            .eq("project_id", projectId).eq("repo_full_name", r.repoFullName);
          // メインの行は写しなので、書けなくても動きは変わらない。2本目以降は表の行が正なので知らせる
          if (rErr && r !== main) throw new Error(`「${repoLabel(r)}」の本番反映の確認を保存できませんでした: ${rErr.message}`);
          if (rErr) console.error("[GithubDeployCheck] メインのリポジトリの行へ写せませんでした:", rErr.message);
        }
      }
      await load();
      setEdits({});
      setChecksEdit(null);
      onSaved?.();
      toast("マージ前のチェックと、本番反映の確認を保存しました");
    } catch (e) {
      setError((e as Error)?.message ?? "保存に失敗しました。");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (!repos) return loadError ? <ErrorNote>設定を読み込めませんでした（{loadError}）</ErrorNote> : <InlineLoading />;
  if (!list.length) return <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>リポジトリを紐付けて保存すると、ここで設定できます。</p>;

  const multi = list.length > 1;
  const ordered = [...list.filter(r => r.isMain), ...list.filter(r => !r.isMain)];

  return (
    <div data-deploy-check="">
      <label className={labelCls}>マージ前に失敗しているチェックがあるとき</label>
      <CustomSelect value={checks}
        options={(Object.keys(REQUIRE_CHECKS_LABELS) as GithubRequireChecksMode[]).map(v => ({ value: v, label: REQUIRE_CHECKS_LABELS[v] }))}
        onChange={v => setChecksEdit(v as GithubRequireChecksMode)} />
      <p style={note}>
        GitHub のブランチ保護が未設定でも、Dev Ticket 側で同じ関門を作ります。
        「理由を入力しないとマージできない」を選ぶと、押し切った理由が監査ログに残ります。
      </p>

      <div style={{ marginTop: 14, paddingTop: 13, borderTop: "1px solid rgba(26,23,20,0.07)" }}>
        <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714", marginBottom: 4 }}>本番反映の確認</p>
        <p style={{ ...note, marginBottom: 10 }}>
          本番が公開しているバージョン情報を読み、いま動いているコミットと、本番のブランチの先頭を突き合わせます（本番のブランチは、GitHub のデプロイの記録から自動で決まります）。
          マージは成功しているのにデプロイが止まっている状態を、そのまま「リリース済み」にしないための設定です。
          {multi && <><br />リポジトリごとに設定します。チケットは、紐付いたマージ済みのPRのリポジトリすべてで反映を確認できてから「リリース済み」になります（「確認しない」のリポジトリは確かめません）。</>}
        </p>

        {ordered.map((r, i) => {
          const d = valueOf(r.repoFullName);
          return (
            <div key={r.repoFullName} style={i ? { marginTop: 14, paddingTop: 12, borderTop: "1px dashed rgba(26,23,20,0.12)" } : undefined}>
              {multi && (
                <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714", marginBottom: 6, wordBreak: "break-all" }}>
                  {r.isMain ? "★ " : ""}{repoLabel(r)}
                  <span style={{ fontSize: 11, fontWeight: 400, fontFamily: "var(--font-mono)", color: "#8A837B", marginLeft: 6 }}>{r.repoFullName}</span>
                </p>
              )}
              <label className={labelCls}>確認先URL</label>
              <input className={inputCls} placeholder="https://example.com/version.json" value={d.url} onChange={e => set(r.repoFullName, { url: e.target.value })} />
              {i === 0 && <p style={note}>JSON を返すURLを指定してください。社内・ローカル向けのアドレスは指定できません。</p>}
              <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "flex-start", marginTop: 8 }}>
                <div style={{ flex: "1 1 160px", maxWidth: 200 }}>
                  <label className={labelCls}>コミットのキー名</label>
                  <input className={inputCls} placeholder="buildId" value={d.key} disabled={!d.url.trim()} onChange={e => set(r.repoFullName, { key: e.target.value })} />
                </div>
                <div style={{ flex: "2 1 220px", minWidth: 0 }}>
                  <label className={labelCls}>反映を確認できないとき</label>
                  <CustomSelect value={d.mode}
                    options={(Object.keys(DEPLOY_MODE_LABELS) as GithubDeployCheckMode[]).map(v => ({ value: v, label: DEPLOY_MODE_LABELS[v] }))}
                    onChange={v => set(r.repoFullName, { mode: v as GithubDeployCheckMode })} />
                </div>
              </div>
              <p style={note}>
                {i === 0 && "値がコミットSHA（先頭7桁以上）であれば比較できます。"}
                {d.mode === "gate" && (
                  <span style={{ color: "#B45309" }}>
                    {i === 0 && <br />}
                    {multi
                      ? "このリポジトリへの反映を確認できない間は、このリポジトリのPRが紐付いたチケットが「リリース待ち」のまま残ります。"
                      : "「リリース済みにしない」を選ぶと、本番への反映を確認できない間はチケットが「リリース待ち」のまま残ります。"}
                  </span>
                )}
              </p>
            </div>
          );
        })}
      </div>

      {error && <ErrorNote>{error}</ErrorNote>}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
        <BtnPrimary onClick={() => void save()} disabled={!dirty} loading={saving}>保存する</BtnPrimary>
      </div>
    </div>
  );
}
