import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { Github } from "lucide-react";
import type {
  Project, GithubRepo, GithubDeployCheckMode, GithubRequireChecksMode, ProjectGithubRepo,
} from "@/app/types";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { useAuth } from "@/app/contexts/AuthContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { FieldInput } from "@/app/components/shared/FieldInput";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { inputCls, labelCls } from "@/app/lib/helpers";
import {
  fetchGithubStatus, fetchGithubRepos, backfillGithubLinks,
  DEPLOY_MODE_LABELS, REQUIRE_CHECKS_LABELS,
} from "@/app/lib/github";
import { invalidateGithubAccessCache } from "@/app/hooks/useGithubAccess";
import { findSlugConflict, SLUG_CONFLICT_MESSAGE } from "@/app/lib/projectResolve";
import { fetchReposForProjects, saveProjectRepos, repoLabel } from "@/app/lib/githubRepos";

/** 本番反映の確認の設定（1リポジトリ分）。2本目以降のリポジトリの入力に使う（KAIZEN202612-013-4） */
interface DeployDraft { url: string; key: string; mode: GithubDeployCheckMode }

/** 確認先URLとモードの組み合わせの誤り。問題が無ければ空 */
function deployDraftError(d: DeployDraft, name?: string): string {
  const url = d.url.trim();
  const who = name ? `「${name}」の` : "";
  if (!url && d.mode !== "off") return `${who}本番反映の確認先URLを入力してください（未入力なら「確認しない」を選んでください）。`;
  if (url && !/^https?:\/\//i.test(url)) return `${who}確認先URLは http:// または https:// から入力してください。`;
  return "";
}

/** 保存する列の値。URL が無ければ確認しない（今の保存と同じ決まり） */
function deployColumns(d: DeployDraft) {
  const url = d.url.trim();
  return {
    deploy_check_url: url || null,
    deploy_check_key: url ? (d.key.trim() || "buildId") : null,
    deploy_check_mode: url ? d.mode : "off",
  };
}

const RESERVED_SLUGS = new Set(["login", "dashboard", "projects", "clients", "members", "permissions", "roles", "settings", "accept-invite"]);

function sanitizeSlug(v: string) { return v.replace(/[^A-Z0-9]/g, ""); }

export function ProjectSettingsDialog({ project, onClose, onUpdated }: {
  project: Project;
  onClose: () => void;
  onUpdated?: (newSlug: string) => void;
}) {
  const { userOrgId, userPermissions } = useAuth();
  const { plan } = usePlan();
  const navigate = useNavigate();
  const orgId = project.organizationId ?? userOrgId;
  const [slug, setSlug] = useState(project.slug);
  const [slugError, setSlugError] = useState("");
  const [saving, setSaving] = useState(false);

  // ── GitHubリポジトリ（docs/github-integration-design.md 8-6） ──
  // 書き込み先は「外部連携」画面の紐付け表と同じ projects.github_repo_full_name。
  // データが二重化しないので、どちらから編集しても食い違わない。
  const [ghInstalled, setGhInstalled] = useState<boolean | null>(null);
  const [ghRepos, setGhRepos] = useState<GithubRepo[]>([]);
  const [ghRepo, setGhRepo] = useState(project.githubRepoFullName ?? "");
  const [ghBranch, setGhBranch] = useState(project.githubDefaultBranch ?? "");

  // ── 本番反映の確認（docs/deploy-verification-design.md） ──
  // 「マージした」と「本番に届いた」を別の事実として扱うための設定。
  // ここが未設定だと、デプロイが止まっていても全件「リリース済み」になる。
  const [deployUrl, setDeployUrl] = useState(project.deployCheckUrl ?? "");
  const [deployKey, setDeployKey] = useState(project.deployCheckKey ?? "");
  const [deployCheckMode, setDeployCheckMode] = useState<GithubDeployCheckMode>(project.deployCheckMode ?? "off");
  const [requireChecks, setRequireChecks] = useState<GithubRequireChecksMode>(project.requireChecksMode ?? "warn");
  const [deployError, setDeployError] = useState("");

  // ── 登録したリポジトリ（KAIZEN202612-013-4） ──
  // 2本以上なら、本番反映の確認をリポジトリごとに設定する（メインは上の state、2本目以降は extraDeploy）。
  // リポジトリの追加・変更は「外部連携 > GitHub連携」で行うので、2本以上のときはここでは変えない。
  // tableReady … リポジトリの表（add_project_github_repos.sql）があるか
  const [repoList, setRepoList] = useState<ProjectGithubRepo[]>([]);
  const [tableReady, setTableReady] = useState(false);
  const [extraDeploy, setExtraDeploy] = useState<Record<string, DeployDraft>>({});
  const multiRepo = repoList.length > 1;
  const extraRepos = repoList.filter(r => !r.isMain);
  const mainRepoRow = repoList.find(r => r.isMain) ?? null;
  // 保存の二重実行よけ（BUG-05）
  const savingRef = useRef(false);

  useEffect(() => {
    if (!plan.featureGithub || !isSupabaseEnabled) return;
    let alive = true;
    void fetchReposForProjects([project]).then(({ byProject, tableReady: ready }) => {
      if (!alive) return;
      const list = byProject.get(project.id) ?? [];
      setRepoList(list);
      setTableReady(ready);
      setExtraDeploy(Object.fromEntries(list.filter(r => !r.isMain).map(r => [r.repoFullName, {
        url: r.deployCheckUrl ?? "", key: r.deployCheckKey ?? "", mode: r.deployCheckMode ?? "off",
      }])));
    }).catch(() => { /* 読めなければ今までどおり1本の画面で出す */ });
    return () => { alive = false; };
    // 親の再描画で project のオブジェクトが作り直されても読み直さない（入力中の値を消さないため）
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [plan.featureGithub, project.id]);

  useEffect(() => {
    if (!plan.featureGithub || !isSupabaseEnabled) { setGhInstalled(false); return; }
    let alive = true;
    (async () => {
      try {
        const s = await fetchGithubStatus();
        if (!alive) return;
        const ok = s.appConfigured && s.installed && !s.revoked;
        setGhInstalled(ok);
        if (ok) setGhRepos(await fetchGithubRepos());
      } catch {
        if (alive) setGhInstalled(false);
      }
    })();
    return () => { alive = false; };
  }, [plan.featureGithub]);

  const handleGhRepoChange = (v: string) => {
    setGhRepo(v);
    // リポジトリを選んだら既定ブランチを GitHub から拾って入れる
    setGhBranch(v ? (v === project.githubRepoFullName ? (project.githubDefaultBranch ?? "") : (ghRepos.find(r => r.fullName === v)?.defaultBranch ?? "")) : "");
  };

  const handleSave = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    try {
      await saveAll();
    } finally {
      savingRef.current = false;
    }
  };

  const saveAll = async () => {
    const finalSlug = sanitizeSlug(slug.trim().toUpperCase());

    if (!finalSlug) { setSlugError("識別子を入力してください。"); return; }
    if (RESERVED_SLUGS.has(finalSlug.toLowerCase())) {
      setSlugError("その識別子は予約済みです。別の名前を使用してください。");
      return;
    }
    setSlugError("");

    // 確認先URLが無いのに「反映まで待つ」を選ぶと、チケットが永久にリリース待ちで止まる。
    // 保存させてから気づくのでは遅いので、ここで弾く
    const trimmedDeployUrl = deployUrl.trim();
    if (!trimmedDeployUrl && deployCheckMode !== "off") {
      setDeployError("本番反映の確認先URLを入力してください（未入力なら「確認しない」を選んでください）。");
      return;
    }
    if (trimmedDeployUrl && !/^https?:\/\//i.test(trimmedDeployUrl)) {
      setDeployError("確認先URLは http:// または https:// から入力してください。");
      return;
    }
    // 2本目以降のリポジトリも同じ決まりで確かめる（KAIZEN202612-013-4）
    if (multiRepo) {
      for (const r of extraRepos) {
        const err = deployDraftError(extraDeploy[r.repoFullName] ?? { url: "", key: "", mode: "off" }, repoLabel(r));
        if (err) { setDeployError(err); return; }
      }
    }
    setDeployError("");

    if (isSupabaseEnabled) {
      setSaving(true);
      if (finalSlug !== project.slug) {
        const conflict = await findSlugConflict(finalSlug, orgId, project.id);
        if (conflict) { setSlugError(SLUG_CONFLICT_MESSAGE[conflict]); setSaving(false); return; }
      }
      // リポジトリが1本（か未登録）で、ここでリポジトリ・既定ブランチを変えたときは、リポジトリの表もそろえる
      // （KAIZEN202612-013）。サーバーは表を先に読むので、projects だけを変えると変更が効かない。
      // 表のメインを projects へ写すので、このあと projects を書く（本番反映の確認の値はこの画面の値になる）
      const current = repoList[0] ?? null;
      const repoChanged = ghRepo !== (current?.repoFullName ?? "")
        || (ghBranch.trim() || null) !== (current?.defaultBranch ?? null);
      if (tableReady && ghInstalled && !multiRepo && repoChanged) {
        try {
          await saveProjectRepos(project.id, ghRepo ? [{
            repoFullName: ghRepo,
            defaultBranch: ghBranch.trim() || null,
            displayName: current && current.repoFullName === ghRepo ? current.displayName : null,
            isMain: true,
          }] : [], true);
        } catch (e) {
          setSaving(false);
          setSlugError(`リポジトリを保存できませんでした: ${(e as Error)?.message ?? e}`);
          return;
        }
      }
      const { data, error } = await supabase!.from("projects").update({
        slug: finalSlug,
        // env_memos は送らない。環境メモのモーダルで足したメモを、ここで古い内容に戻さないため
        github_repo_full_name: ghRepo || null,
        github_default_branch: ghRepo ? (ghBranch || null) : null,
        github_enabled: !!ghRepo,
        ...deployColumns({ url: deployUrl, key: deployKey, mode: deployCheckMode }),
        require_checks_mode: requireChecks,
      }).eq("id", project.id).select("id");
      setSaving(false);
      if (error) {
        setSlugError(error.code === "23505"
          ? "その識別子はすでに使用されています。別の名前を使用してください。"
          : "保存に失敗しました。時間をおいて再度お試しください。");
        return;
      }
      if (!data || data.length === 0) {
        setSlugError("保存できませんでした。編集権限をご確認ください。");
        return;
      }
      // 本番反映の確認を、リポジトリの表にも書く（KAIZEN202612-013-4）。
      // メインはサーバーが projects の列を使うので、表の行は写しとしてそろえるだけ（失敗しても動きは変わらない）。
      // 2本目以降は表の行が正なので、書けなければ知らせて閉じない
      if (tableReady && ghRepo && repoList.length > 0) {
        setSaving(true);
        const { error: mainErr } = await supabase!.from("project_github_repos")
          .update({ ...deployColumns({ url: deployUrl, key: deployKey, mode: deployCheckMode }), updated_at: new Date().toISOString() })
          .eq("project_id", project.id).eq("repo_full_name", ghRepo);
        if (mainErr) console.error("[ProjectSettings] メインのリポジトリの本番反映の確認を表へ写せませんでした:", mainErr.message);
        if (multiRepo) {
          for (const r of extraRepos) {
            const d = extraDeploy[r.repoFullName] ?? { url: "", key: "", mode: "off" as GithubDeployCheckMode };
            const { error: extraErr } = await supabase!.from("project_github_repos")
              .update({ ...deployColumns(d), updated_at: new Date().toISOString() })
              .eq("project_id", project.id).eq("repo_full_name", r.repoFullName);
            if (extraErr) {
              setSaving(false);
              setDeployError(`「${repoLabel(r)}」の本番反映の確認を保存できませんでした: ${extraErr.message}`);
              return;
            }
          }
        }
        setSaving(false);
      }
      // 旧識別子は projects の UPDATE トリガーが project_slug_aliases に残す（lib/projectResolve.ts 参照）
      // 紐付けたリポジトリの過去PRを1回だけ遡って埋める。
      // 同じリポジトリで2回目以降はサーバー側が何もせずに返す
      if (ghRepo) {
        setSaving(true);
        try { await backfillGithubLinks(project.id); } catch { /* 穴埋めに失敗しても保存自体は済んでいる */ }
        setSaving(false);
      }
    }
    // GitHubタブの表示可否をキャッシュしているので、保存したら捨てる
    invalidateGithubAccessCache();
    onUpdated?.(finalSlug);
    onClose();
  };

  return (
    <DialogShell title="設定" onClose={onClose}
      footer={<><BtnSecondary onClick={onClose}>キャンセル</BtnSecondary><BtnPrimary onClick={handleSave}>{saving ? "保存中..." : "保存する"}</BtnPrimary></>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 20 }}>
        {/* 識別子セクション */}
        <div>
          <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", textTransform: "uppercase", letterSpacing: "0.08em", marginBottom: 10 }}>識別子の設定</p>
          <FieldInput
            label="プロジェクト識別子"
            placeholder="例: TEST"
            value={slug}
            onChange={v => setSlug(sanitizeSlug(v.toUpperCase()))}
          />
          <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 4 }}>
            URLに使用されます: <code style={{ background: "#F3F4F6", padding: "1px 6px", borderRadius: 4, fontSize: 11 }}>{slug || "TEST"}/TS-00001</code>
          </p>
          {slugError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 4 }}>{slugError}</p>}
        </div>

        {/* 区切り線 */}
        <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)" }} />

        {/* GitHubリポジトリセクション（docs/github-integration-design.md 8-6） */}
        {plan.featureGithub && (
          <>
            <div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10 }}>
                <Github style={{ width: 13, height: 13, color: "#1F2328" }} />
                <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", textTransform: "uppercase", letterSpacing: "0.08em" }}>GitHubリポジトリ</p>
              </div>

              {ghInstalled === null ? (
                <p style={{ fontSize: 12, color: "#B0A9A4" }}>読み込み中...</p>
              ) : ghInstalled ? (
                <>
                  {multiRepo ? (
                    // 2本以上のときは、リポジトリの追加・変更は「外部連携 > GitHub連携」だけで行う（KAIZEN202612-013）
                    <div>
                      <p style={{ fontSize: 12, color: "#4B4640", lineHeight: 1.7 }}>
                        このプロジェクトには {repoList.length} 本のリポジトリを登録しています。
                      </p>
                      <ul style={{ margin: "4px 0 0", paddingLeft: 18, fontSize: 12, color: "#1A1714", lineHeight: 1.8 }}>
                        {repoList.map(r => (
                          <li key={r.repoFullName}>
                            {r.isMain ? "★ " : ""}{repoLabel(r)}
                            <span style={{ fontFamily: "var(--font-mono)", color: "#8A837B", marginLeft: 6 }}>{r.repoFullName}</span>
                          </li>
                        ))}
                      </ul>
                      <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 6 }}>
                        リポジトリの追加・変更は「外部連携 &gt; GitHub連携」で行います。★ はメインのリポジトリです。
                      </p>
                    </div>
                  ) : (
                  <>
                  <div style={{ display: "flex", gap: 8, alignItems: "flex-start" }}>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <label className={labelCls}>リポジトリ</label>
                      <CustomSelect
                        value={ghRepo}
                        options={[{ value: "", label: "未設定" }, ...ghRepos.map(r => ({ value: r.fullName, label: r.fullName }))]}
                        onChange={handleGhRepoChange}
                        placeholder="未設定"
                      />
                    </div>
                    <div style={{ flex: "0 0 150px" }}>
                      <label className={labelCls}>既定ブランチ</label>
                      <input
                        className={inputCls}
                        placeholder={ghRepo ? "main" : "—"}
                        value={ghBranch}
                        disabled={!ghRepo}
                        onChange={e => setGhBranch(e.target.value)}
                      />
                    </div>
                  </div>
                  <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 6 }}>
                    選択すると、このプロジェクトに GitHub タブが表示されます（閲覧できるのは権限を付与されたメンバーだけです）。
                  </p>
                  </>
                  )}

                  {/* 本番反映の確認（docs/deploy-verification-design.md）。
                      リポジトリを紐付けているプロジェクトでだけ意味を持つのでここに置く */}
                  {ghRepo && (
                    <div style={{ marginTop: 14, paddingTop: 13, borderTop: "1px solid rgba(26,23,20,0.07)" }}>
                      <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", marginBottom: 4 }}>本番反映の確認</p>
                      <p style={{ fontSize: 11, color: "#9CA3AF", lineHeight: 1.75, marginBottom: 10 }}>
                        本番が公開しているバージョン情報を読み、いま動いているコミットと {ghBranch || "main"} を突き合わせます。
                        マージは成功しているのにデプロイが止まっている状態を、そのまま「リリース済み」にしないための設定です。
                        {multiRepo && <><br />リポジトリごとに設定します。チケットは、紐付いたマージ済みのPRのリポジトリすべてで反映を確認できてから「リリース済み」になります（「確認しない」のリポジトリは確かめません）。</>}
                      </p>
                      {multiRepo && mainRepoRow && (
                        <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714", marginBottom: 6 }}>
                          ★ {repoLabel(mainRepoRow)}
                          <span style={{ fontSize: 11, fontWeight: 400, fontFamily: "var(--font-mono)", color: "#8A837B", marginLeft: 6 }}>{mainRepoRow.repoFullName}</span>
                        </p>
                      )}

                      <label className={labelCls}>確認先URL</label>
                      <input
                        className={inputCls}
                        placeholder="https://example.com/version.json"
                        value={deployUrl}
                        onChange={e => { setDeployUrl(e.target.value); setDeployError(""); }}
                      />
                      <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 3, lineHeight: 1.7 }}>
                        JSON を返すURLを指定してください。社内・ローカル向けのアドレスは指定できません。
                      </p>

                      <div style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 8 }}>
                        <div style={{ flex: "0 0 180px" }}>
                          <label className={labelCls}>コミットのキー名</label>
                          <input
                            className={inputCls}
                            placeholder="buildId"
                            value={deployKey}
                            disabled={!deployUrl.trim()}
                            onChange={e => setDeployKey(e.target.value)}
                          />
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <label className={labelCls}>反映を確認できないとき</label>
                          <CustomSelect
                            value={deployCheckMode}
                            options={(Object.keys(DEPLOY_MODE_LABELS) as GithubDeployCheckMode[])
                              .map(v => ({ value: v, label: DEPLOY_MODE_LABELS[v] }))}
                            onChange={v => { setDeployCheckMode(v as GithubDeployCheckMode); setDeployError(""); }}
                          />
                        </div>
                      </div>
                      <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 3, lineHeight: 1.7 }}>
                        値がコミットSHA（先頭7桁以上）であれば比較できます。
                        {deployCheckMode === "gate" && (
                          <><br />
                            <span style={{ color: "#B45309" }}>
                              「リリース済みにしない」を選ぶと、本番への反映を確認できない間はチケットが「リリース待ち」のまま残ります。
                            </span>
                          </>
                        )}
                      </p>

                      {/* 2本目以降のリポジトリの本番反映の確認（KAIZEN202612-013-4） */}
                      {multiRepo && extraRepos.map(r => {
                        const d = extraDeploy[r.repoFullName] ?? { url: "", key: "", mode: "off" as GithubDeployCheckMode };
                        const set = (patch: Partial<DeployDraft>) => {
                          setExtraDeploy(prev => ({ ...prev, [r.repoFullName]: { ...d, ...patch } }));
                          setDeployError("");
                        };
                        return (
                          <div key={r.repoFullName} style={{ marginTop: 14, paddingTop: 12, borderTop: "1px dashed rgba(26,23,20,0.10)" }}>
                            <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714", marginBottom: 6 }}>
                              {repoLabel(r)}
                              <span style={{ fontSize: 11, fontWeight: 400, fontFamily: "var(--font-mono)", color: "#8A837B", marginLeft: 6 }}>{r.repoFullName}</span>
                            </p>
                            <label className={labelCls}>確認先URL</label>
                            <input
                              className={inputCls}
                              placeholder="https://example.com/version.json"
                              value={d.url}
                              onChange={e => set({ url: e.target.value })}
                            />
                            <div style={{ display: "flex", gap: 8, alignItems: "flex-start", marginTop: 8 }}>
                              <div style={{ flex: "0 0 180px" }}>
                                <label className={labelCls}>コミットのキー名</label>
                                <input
                                  className={inputCls}
                                  placeholder="buildId"
                                  value={d.key}
                                  disabled={!d.url.trim()}
                                  onChange={e => set({ key: e.target.value })}
                                />
                              </div>
                              <div style={{ flex: 1, minWidth: 0 }}>
                                <label className={labelCls}>反映を確認できないとき</label>
                                <CustomSelect
                                  value={d.mode}
                                  options={(Object.keys(DEPLOY_MODE_LABELS) as GithubDeployCheckMode[])
                                    .map(v => ({ value: v, label: DEPLOY_MODE_LABELS[v] }))}
                                  onChange={v => set({ mode: v as GithubDeployCheckMode })}
                                />
                              </div>
                            </div>
                            <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 3, lineHeight: 1.7 }}>
                              既定ブランチ {r.defaultBranch || "（GitHub の既定ブランチ）"} と突き合わせます。
                              {d.mode === "gate" && (
                                <><br />
                                  <span style={{ color: "#B45309" }}>
                                    このリポジトリへの反映を確認できない間は、このリポジトリのPRが紐付いたチケットが「リリース待ち」のまま残ります。
                                  </span>
                                </>
                              )}
                            </p>
                          </div>
                        );
                      })}

                      <div style={{ marginTop: multiRepo ? 16 : 10 }}>
                        <label className={labelCls}>マージ前に失敗しているチェックがあるとき</label>
                        <CustomSelect
                          value={requireChecks}
                          options={(Object.keys(REQUIRE_CHECKS_LABELS) as GithubRequireChecksMode[])
                            .map(v => ({ value: v, label: REQUIRE_CHECKS_LABELS[v] }))}
                          onChange={v => setRequireChecks(v as GithubRequireChecksMode)}
                        />
                        <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 3, lineHeight: 1.7 }}>
                          GitHub のブランチ保護が未設定でも、Dev Ticket 側で同じ関門を作ります。
                          「理由を入力しないとマージできない」を選ぶと、押し切った理由が監査ログに残ります。
                        </p>
                      </div>

                      {deployError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 6 }}>{deployError}</p>}
                    </div>
                  )}
                </>
              ) : (
                <div style={{ padding: "14px 16px", background: "#F9FAFB", borderRadius: 10, border: "1px dashed rgba(26,23,20,0.12)" }}>
                  <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>
                    この組織はまだ GitHub に接続されていません。
                  </p>
                  {userPermissions.canAccessAdminSettings ? (
                    <button
                      onClick={() => { onClose(); navigate("/admin-settings?tab=github"); }}
                      style={{ marginTop: 8, padding: "6px 14px", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#1F2328", cursor: "pointer" }}>
                      外部連携をひらく →
                    </button>
                  ) : (
                    <p style={{ fontSize: 11, color: "#9CA3AF", marginTop: 4 }}>
                      管理者に GitHub 連携の設定を依頼してください。
                    </p>
                  )}
                </div>
              )}
            </div>

            <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)" }} />
          </>
        )}

        {/* 環境メモはスプリント管理の「環境メモ」ボタンから編集する（BRU20-021） */}
      </div>
    </DialogShell>
  );
}
