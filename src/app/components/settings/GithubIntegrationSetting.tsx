// GitHub連携の設定（docs/github-integration-design.md 8-1）。プロジェクトの設定の「GitHub」に出す（KAIZEN202612-049）。
//
// 接続しているアカウントとリリースの反映は組織で共通、リポジトリの紐付けと本番反映の確認はこのプロジェクトのもの。
//
// 設計方針: GitHub のインストールは Dev Ticket の外へ出る操作なので、
// 離れる前に「何が起きるか」を必ず出す。そして今どこまで終わっているかを常に見せる。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlertTriangle, ExternalLink, Plus, RefreshCw, Star, Trash2 } from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { copyText } from "@/lib/clipboard";
import { useToast } from "@/app/contexts/ToastContext";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { BtnSpinner, InlineLoading, PageLoader } from "@/app/components/shared/PageLoader";
import {
  fetchGithubStatus, fetchGithubReposDetail, startGithubInstall, adoptGithubInstallation, syncReleasedTickets,
  disconnectGithubInstallation, backfillGithubLinks, fetchDeployOverview, runDeployCheck, elapsedSince,
  relativeTime, GithubApiError,
} from "@/app/lib/github";
import { GithubSetupSteps, GithubSetupDone, type SetupStepState } from "@/app/components/github/GithubSetupSteps";
import { invalidateGithubAccessCache } from "@/app/hooks/useGithubAccess";
import { githubPermsFrom, toLegacyGithubLevel } from "@/app/lib/githubPerms";
import { projectSettingsPath } from "@/app/lib/projectSettingsLink";
import { GithubDeployCheckSetting } from "./GithubDeployCheckSetting";
import { LastBranchSetting } from "./LastBranchSetting";
import { OrgWideNote, ReadOnlyNote } from "./parts";
import { fetchReposForProjects, saveProjectRepos, validateRepoDrafts, type ProjectRepoDraft } from "@/app/lib/githubRepos";
import type {
  GithubStatus, GithubRepo, GithubAccessLevel, GithubReleaseSyncResult, GithubDeployOverview,
  GithubDeployOverviewRow, GithubInstallation,
} from "@/app/types";

const GITHUB_BLACK = "#1F2328";

const GITHUB_MARK = (
  <svg width="20" height="20" viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
  </svg>
);

/** 設定画面で編集するリポジトリの1行（KAIZEN202612-013） */
interface RepoEditRow {
  /** 画面の中だけで使う key */
  key: string;
  repo: string;          // "" = まだ選んでいない
  /** リポジトリの既定ブランチ（GitHub の値の控え。入力欄は無い） */
  branch: string;
  displayName: string;
  isMain: boolean;
}

interface ProjectRow {
  id: string;
  name: string;
  enabled: boolean;
  /** 登録するリポジトリ（並び順は配列の順） */
  repos: RepoEditRow[];
  /** 保存した時点の repos。差分だけ保存するために持つ */
  savedKey: string;
  /** 保存済みのリポジトリの本数 */
  savedCount: number;
}

let repoRowSeq = 0;
const newRepoKey = () => `r${++repoRowSeq}`;

/** 差分を見るための文字列（画面の key は含めない） */
const reposKey = (repos: RepoEditRow[]) =>
  JSON.stringify(repos.map(r => [r.repo.trim(), r.branch.trim(), r.displayName.trim(), r.isMain]));

const toDrafts = (repos: RepoEditRow[]): ProjectRepoDraft[] =>
  repos.map(r => ({ repoFullName: r.repo, defaultBranch: r.branch, displayName: r.displayName, isMain: r.isMain }));

interface Props {
  projectId: string;
  /** 今のプロジェクト識別子（接続から戻る場所に使う） */
  projectSlug: string;
  /** 接続の設定を変えられる人か（canAccessAdminSettings）。違えば接続の項目は変えられない形で出す */
  isAdmin: boolean;
  orgId?: string | null;
  /** インストールから戻ってきた直後か（?github=success） */
  justConnected?: boolean;
  onDirtyChange?: (dirty: boolean) => void;
  /** リポジトリの紐付けを保存したとき */
  onSaved?: () => void;
  /** ほかの画面（アサイン計画）へ移る */
  onNavigate: (path: string) => void;
}

export function GithubIntegrationSetting({ projectId, projectSlug, isAdmin, orgId, justConnected, onDirtyChange, onSaved, onNavigate }: Props) {
  const { toast } = useToast();

  const [status, setStatus] = useState<GithubStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [repos, setRepos] = useState<GithubRepo[]>([]);
  /** リポジトリ一覧を取れなかった接続アカウント（他のアカウントの一覧は出している） */
  const [unavailableAccounts, setUnavailableAccounts] = useState<string[]>([]);
  /** このプロジェクトだけの1行（無ければ読み込み中か、読めなかった） */
  const [rows, setRows] = useState<ProjectRow[]>([]);
  /** ほかのプロジェクトで、そのリポジトリを使っている数 */
  const [repoUsage, setRepoUsage] = useState<Map<string, number>>(new Map());
  /** リポジトリの保存のたびに増やし、本番反映の確認の欄に読み直させる */
  const [repoVersion, setRepoVersion] = useState(0);
  const [deployDirty, setDeployDirty] = useState(false);
  /** project_github_repos があるか（false なら SQL 未適用。2本以上は保存できない） */
  const [repoTableReady, setRepoTableReady] = useState(true);
  /** await を挟む保存の二重実行よけ（BUG-05）。saving は表示用 */
  const savingRef = useRef(false);

  const [saving, setSaving] = useState(false);
  const [connecting, setConnecting] = useState(false);
  /** 接続を始めたボタン（"add" … GitHubアカウントを追加／installationId … そのアカウントの「リポジトリを追加・変更」）。押したボタンにだけぐるぐるを出す（KAIZEN202612-069） */
  const [connectFrom, setConnectFrom] = useState<string>("add");
  /** ［一覧を再取得］を押して待っている間 */
  const [refetching, setRefetching] = useState(false);
  const refetchingRef = useRef(false); // BUG-05
  /** 解除中のインストールID（""=全部）。null なら解除していない */
  const [disconnectingId, setDisconnectingId] = useState<string | null>(null);
  const [adopting, setAdopting] = useState(false);
  const [syncing, setSyncing] = useState(false);
  const [syncResult, setSyncResult] = useState<GithubReleaseSyncResult | null>(null);
  const [copied, setCopied] = useState(false);
  const [webhookCopied, setWebhookCopied] = useState(false);
  const [grantCounts, setGrantCounts] = useState<{ merge: number; view: number; none: number } | null>(null);
  /**
   * 本番反映の診断（docs/deploy-verification-design.md 層D）。
   * 「main が未保護」「反映確認が未設定」「本番が遅れている」を1画面で見せる。
   */
  const [overview, setOverview] = useState<GithubDeployOverview | null>(null);
  const [overviewLoading, setOverviewLoading] = useState(false);
  const [recheckingId, setRecheckingId] = useState<string | null>(null);

  const linkRef = useRef<HTMLDivElement>(null);
  const permRef = useRef<HTMLDivElement>(null);
  const connectRef = useRef<HTMLDivElement>(null);
  const deployRef = useRef<HTMLDivElement>(null);

  // ── 読み込み ──────────────────────────────────────────────
  const loadStatus = useCallback(async () => {
    try {
      const s = await fetchGithubStatus(orgId);
      setStatus(s);
      setError("");
      return s;
    } catch (e) {
      setError(e instanceof GithubApiError ? e.message : "接続状態を取得できませんでした");
      return null;
    }
  }, [orgId]);

  const loadRepos = useCallback(async () => {
    try {
      const r = await fetchGithubReposDetail(orgId);
      setRepos(r.repos);
      setUnavailableAccounts(r.unavailableAccounts ?? []);
    } catch {
      setRepos([]);
      setUnavailableAccounts([]);
    }
  }, [orgId]);

  /** keepEdits … 保存していない変更があれば残す（保存した直後は、DB に入った内容で出し直す） */
  const loadProjects = useCallback(async (keepEdits = true) => {
    if (!isSupabaseEnabled) return;
    let q = supabase!
      .from("projects")
      .select("id, name, github_repo_full_name, github_default_branch, github_enabled, deploy_check_url, deploy_check_key, deploy_check_mode")
      .order("name")
      .order("id");
    // ほかのプロジェクトは「使用中」の数を出すためだけに読む
    if (orgId) q = q.or(`organization_id.eq.${orgId},id.eq.${projectId}`);
    const { data } = await q;
    const projects = (data ?? []) as any[];
    // リポジトリは project_github_repos から読む。表が無い・行が無いときは projects の列から1本を作る
    const { byProject, tableReady } = await fetchReposForProjects(projects.map(p => ({
      id: p.id,
      githubRepoFullName: p.github_repo_full_name,
      githubDefaultBranch: p.github_default_branch,
      deployCheckUrl: p.deploy_check_url,
      deployCheckKey: p.deploy_check_key,
      deployCheckMode: p.deploy_check_mode,
    })));
    setRepoTableReady(tableReady);
    const usage = new Map<string, number>();
    for (const p of projects) {
      if (p.id === projectId) continue;
      for (const name of new Set((byProject.get(p.id) ?? []).map(r => r.repoFullName))) usage.set(name, (usage.get(name) ?? 0) + 1);
    }
    setRepoUsage(usage);
    const own = projects.filter(p => p.id === projectId).map((p): ProjectRow => {
      const repos: RepoEditRow[] = (byProject.get(p.id) ?? []).map(r => ({
        key: newRepoKey(),
        repo: r.repoFullName,
        branch: r.defaultBranch ?? "",
        displayName: r.displayName ?? "",
        isMain: r.isMain,
      }));
      return {
        id: p.id,
        name: p.name,
        enabled: p.github_enabled ?? false,
        repos,
        savedKey: reposKey(repos),
        savedCount: repos.length,
      };
    });
    setRows(prev => own.map(r => {
      const before = keepEdits ? prev.find(x => x.id === r.id) : undefined;
      return before && reposKey(before.repos) !== before.savedKey ? { ...r, repos: before.repos } : r;
    }));
  }, [orgId, projectId]);

  /**
   * ④の付与状況。個別設定 → グループ → ロール既定 の順で解決する
   * （サーバー側 resolveGithubPerms と同じ優先順位）。
   *
   * 操作ごとの権限（BRU13-054）は、ここでは1段階に畳んで数える。
   * この欄は「何人に配られているか」の概観で、内訳はアサイン計画の画面で見るため。
   */
  const loadGrantCounts = useCallback(async () => {
    if (!isSupabaseEnabled || !isAdmin) return;
    let mq = supabase!.from("profiles").select("id, role").eq("status", "active");
    if (orgId) mq = mq.eq("organization_id", orgId);
    const { data: profiles } = await mq;
    if (!profiles) return;

    const levels = new Map<string, GithubAccessLevel>();
    const stronger = (a: GithubAccessLevel, b: GithubAccessLevel) =>
      (a === "merge" || b === "merge") ? "merge" : (a === "view" || b === "view") ? "view" : "none";

    // ロール既定（roles.base_permissions）
    const { data: roles } = await supabase!.from("roles").select("name, base_permissions");
    const roleLevel = new Map<string, GithubAccessLevel>();
    for (const r of roles ?? []) {
      const p = githubPermsFrom((r as any).base_permissions);
      if (p) roleLevel.set((r as any).name, toLegacyGithubLevel(p));
    }
    for (const p of profiles as any[]) {
      const role = p.role as string;
      // admin / PM でも既定は none。付与はアサイン計画でのみ行う（BRU13-034）
      const base: GithubAccessLevel = role === "owner" ? "merge" : roleLevel.get(role) ?? "none";
      levels.set(p.id, base);
    }

    // グループ
    let gq = supabase!.from("permission_groups").select("id, permissions");
    if (orgId) gq = gq.or(`organization_id.eq.${orgId},organization_id.is.null`);
    const { data: groups } = await gq;
    const groupLevel = new Map<number, GithubAccessLevel>();
    for (const g of groups ?? []) {
      const p = githubPermsFrom((g as any).permissions);
      const lv = p ? toLegacyGithubLevel(p) : undefined;
      if (lv && lv !== "none") groupLevel.set((g as any).id, lv);
    }
    if (groupLevel.size) {
      const { data: gm } = await supabase!
        .from("group_members").select("group_id, member_id").in("group_id", Array.from(groupLevel.keys()));
      for (const m of gm ?? []) {
        const id = (m as any).member_id as string;
        if (!levels.has(id)) continue;
        levels.set(id, stronger(levels.get(id)!, groupLevel.get((m as any).group_id)!));
      }
    }

    // 個別（このプロジェクトで付けたもの）
    const { data: pmp } = await supabase!
      .from("project_member_permissions").select("member_id, permissions").eq("project_id", projectId);
    for (const row of pmp ?? []) {
      const id = (row as any).member_id as string;
      const p = githubPermsFrom((row as any).permissions);
      const lv = p ? toLegacyGithubLevel(p) : undefined;
      if (!lv || !levels.has(id)) continue;
      levels.set(id, stronger(levels.get(id)!, lv));
    }

    let merge = 0, view = 0, none = 0;
    for (const lv of levels.values()) {
      if (lv === "merge") merge++;
      else if (lv === "view") view++;
      else none++;
    }
    setGrantCounts({ merge, view, none });
  }, [orgId, projectId, isAdmin]);

  /**
   * 診断は GitHub をリポジトリ件数ぶん叩くので、接続済みのときだけ・別に読む。
   * 取れなくても他の設定は使えるため、失敗しても画面は止めない。
   */
  const loadOverview = useCallback(async () => {
    setOverviewLoading(true);
    try {
      setOverview(await fetchDeployOverview(orgId, projectId));
    } catch {
      setOverview(null);
    } finally {
      setOverviewLoading(false);
    }
  }, [orgId, projectId]);

  useEffect(() => {
    let alive = true;
    (async () => {
      setLoading(true);
      const s = await loadStatus();
      if (!alive) return;
      await loadProjects();
      if (s?.installed && !s.revoked) await loadRepos();
      if (alive) setLoading(false);
      if (alive && isAdmin && s?.installed && !s.revoked) void loadOverview();
    })();
    return () => { alive = false; };
  }, [isAdmin, loadStatus, loadProjects, loadRepos, loadOverview]);

  useEffect(() => { void loadGrantCounts(); }, [loadGrantCounts]);

  // 接続直後は「次にリポジトリを紐付けてください」へ誘導する
  useEffect(() => {
    if (!justConnected || loading || !status?.installed) return;
    const t = setTimeout(() => linkRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
    return () => clearTimeout(t);
  }, [justConnected, loading, status?.installed]);

  // ── 派生 ──────────────────────────────────────────────────
  /**
   * 接続しているGitHubアカウント。
   * サーバーが installations を返さない場合（デプロイの入れ替わり中）は、
   * 従来の単数フィールドから1件だけ組み立てて同じ形で扱う。
   */
  const installations: GithubInstallation[] = useMemo(() => {
    if (status?.installations) return status.installations;
    if (!status?.installed) return [];
    return [{
      installationId: "",
      accountLogin: status.accountLogin ?? "",
      accountType: status.accountType,
      repoSelection: status.repoSelection,
      connectedAt: status.connectedAt,
      connectedByName: status.connectedByName,
      repoCount: status.repoCount,
      revoked: status.revoked,
      manageUrl: status.manageUrl,
    }];
  }, [status]);

  const savedRepoCount = rows[0]?.savedCount ?? 0;
  const grantedCount = (grantCounts?.merge ?? 0) + (grantCounts?.view ?? 0);
  const steps: SetupStepState = {
    installed: !!status?.installed && !status.revoked,
    linked: savedRepoCount > 0,
    granted: grantedCount > 0,
  };
  const allDone = steps.installed && steps.linked && steps.granted;
  const dirty = rows.some(r => reposKey(r.repos) !== r.savedKey);
  useEffect(() => { onDirtyChange?.(dirty || deployDirty); }, [dirty, deployDirty]); // eslint-disable-line react-hooks/exhaustive-deps
  const returnPath = projectSettingsPath(projectSlug || projectId, "github");

  const repoOptions = useMemo(() => repos.map(r => ({ value: r.fullName, label: r.fullName })), [repos]);
  /** 登録済みでも、GitHub から取れた一覧に無いリポジトリ（取れなかったアカウントのもの）はそのまま出す */
  const optionsFor = (current: string) =>
    current && !repoOptions.some(o => o.value === current) ? [{ value: current, label: current }, ...repoOptions] : repoOptions;


  // ── 操作 ──────────────────────────────────────────────────
  const handleConnect = async (from = "add") => {
    setConnectFrom(from);
    setConnecting(true);
    try {
      await startGithubInstall(orgId, { projectId, returnPath });
    } catch (e) {
      setConnecting(false);
      toast(e instanceof GithubApiError ? e.message : "接続を開始できませんでした", "error");
    }
  };

  const refetch = async () => {
    if (refetchingRef.current) return;
    refetchingRef.current = true;
    setRefetching(true);
    try { await Promise.all([loadRepos(), loadStatus()]); } finally { refetchingRef.current = false; setRefetching(false); }
  };

  const handleAdopt = async (installationId: string) => {
    setAdopting(true);
    try {
      const r = await adoptGithubInstallation(installationId, orgId);
      toast(`${r.accountLogin} の接続を取り込みました`, "success");
      invalidateGithubAccessCache();
      const s = await loadStatus();
      if (s?.installed && !s.revoked) await loadRepos();
      setTimeout(() => linkRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 120);
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "取り込みに失敗しました", "error");
    } finally {
      setAdopting(false);
    }
  };

  // ── リポジトリの一覧の編集（KAIZEN202612-013）──────────────
  const updateRepos = (projectId: string, fn: (list: RepoEditRow[]) => RepoEditRow[]) => {
    setRows(prev => prev.map(r => (r.id === projectId ? { ...r, repos: fn(r.repos) } : r)));
  };

  const handleRepoChange = (projectId: string, key: string, repo: string) => {
    updateRepos(projectId, list => list.map(x => {
      if (x.key !== key) return x;
      // リポジトリを選んだら既定ブランチを GitHub から拾って入れる
      const def = repos.find(g => g.fullName === repo)?.defaultBranch ?? "";
      return { ...x, repo, branch: repo ? (x.repo === repo ? x.branch : def) : "" };
    }));
  };

  const handleAddRepo = (projectId: string) => {
    // 1本目はメインにする
    updateRepos(projectId, list => [...list, { key: newRepoKey(), repo: "", branch: "", displayName: "", isMain: list.length === 0 }]);
  };

  const handleRemoveRepo = (projectId: string, key: string) => {
    updateRepos(projectId, list => {
      const target = list.find(x => x.key === key);
      const rest = list.filter(x => x.key !== key);
      // メインを消すときは、残りの1本目をメインにしてから消す
      if (target?.isMain && rest.length) return rest.map((x, i) => ({ ...x, isMain: i === 0 }));
      return rest;
    });
  };

  const handleSetMain = (projectId: string, key: string) => {
    updateRepos(projectId, list => list.map(x => ({ ...x, isMain: x.key === key })));
  };

  const handleSave = async () => {
    if (!isSupabaseEnabled || savingRef.current) return;
    const changed = rows.filter(r => reposKey(r.repos) !== r.savedKey);
    // 同じリポジトリの2回登録などは、どのプロジェクトも保存せずに理由を出す
    for (const r of changed) {
      const invalid = validateRepoDrafts(toDrafts(r.repos));
      if (invalid) { toast(`${r.name}: ${invalid}`, "error"); return; }
    }

    savingRef.current = true;
    setSaving(true);
    const failures: string[] = [];
    const added: { projectId: string; repos: string[] }[] = [];
    try {
      for (const r of changed) {
        try {
          const res = await saveProjectRepos(r.id, toDrafts(r.repos), repoTableReady);
          if (res.added.length) added.push({ projectId: r.id, repos: res.added });
        } catch (e) {
          failures.push(`${r.name}: ${e instanceof Error ? e.message : "保存できませんでした"}`);
        }
      }

      // 新しく登録したリポジトリの過去PRを1回だけ遡って埋める。
      // リポジトリを紐付ける前にマージ・クローズされたPRは、Webhook でもPR一覧でも拾えないため。
      // 同じリポジトリで2回目以降はサーバー側が何もせずに返す
      let backfilled = 0;
      for (const a of added) {
        for (const repo of a.repos) {
          try {
            const b = await backfillGithubLinks(a.projectId, repoTableReady ? repo : undefined);
            if (!b.skipped) backfilled += b.scanned;
          } catch {
            // 穴埋めに失敗しても紐付けの保存自体は済んでいる。以後は Webhook で追従できる
          }
        }
      }

      if (failures.length) toast(`リポジトリの紐付けを保存できませんでした。${failures.join(" / ")}`, "error");
      else if (backfilled) toast(`過去のプルリクエスト ${backfilled}件を確認して紐付けました`, "success");
      else toast("紐付けを保存しました", "success");

      // 実際に DB に入った内容で出し直す（成功したように見せない）
      await loadProjects(failures.length > 0);
      setRepoVersion(v => v + 1);
      onSaved?.();
      if (isAdmin) void loadOverview();
      // GitHubタブの表示可否はキャッシュしているので、紐付けを変えたら捨てる
      invalidateGithubAccessCache();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  /**
   * 接続を1つだけ解除する。
   *
   * このテーブルはサーバー(service_role)しか書けないので、必ずAPI経由で行う
   * （ブラウザから直接 delete しても RLS で1行も消えない）。
   * 残ったアカウントで扱えるプロジェクトは、そのまま使える状態を保つ。
   */
  const handleDisconnect = async (inst: GithubInstallation) => {
    if (disconnectingId !== null) return;
    setDisconnectingId(inst.installationId);
    try {
      const r = await disconnectGithubInstallation(inst.installationId, orgId);
      invalidateGithubAccessCache();
      const s = await loadStatus();
      await loadProjects();
      if (s?.installed && !s.revoked) {
        await loadRepos();
      } else {
        setRepos([]);
        setUnavailableAccounts([]);
      }
      toast(
        r.disabledProjects > 0
          ? `${inst.accountLogin} の接続を解除しました（${r.disabledProjects}件のプロジェクトのGitHubタブを閉じました）`
          : `${inst.accountLogin} の接続を解除しました`,
        "success",
      );
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "接続を解除できませんでした", "error");
    } finally {
      setDisconnectingId(null);
    }
  };

  // 定期実行と同じ処理を、この組織だけを対象に手動で走らせる
  const handleSyncReleased = async () => {
    setSyncing(true);
    try {
      const r = await syncReleasedTickets(orgId);
      setSyncResult(r);
      toast(r.released > 0 ? `${r.released}件をリリース済みにしました` : "対象のチケットはありませんでした", "success");
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "リリース反映に失敗しました", "error");
    } finally {
      setSyncing(false);
    }
  };

  /** 1行（＝1リポジトリ）だけ本番反映を確認し直す（KAIZEN202612-013-4） */
  const handleRecheckDeploy = async (row: GithubDeployOverviewRow) => {
    const key = deployRowKey(row);
    setRecheckingId(key);
    try {
      const r = await runDeployCheck(row.projectId, row.repo);
      setOverview(prev => prev && ({
        ...prev,
        rows: prev.rows.map(x => (deployRowKey(x) === key ? { ...x, deploy: r.deploy } : x)),
      }));
      const name = row.repoLabel ? `${row.projectName}（${row.repoLabel}）` : row.projectName;
      toast(
        r.deploy.state === "in-sync" ? `${name}: 本番は最新です`
          : r.deploy.state === "behind" ? `${name}: ${r.deploy.behindBy}コミット未反映です`
            : `${name}: ${r.deploy.message ?? "確認できませんでした"}`,
        r.deploy.state === "in-sync" ? "success" : "error",
      );
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "確認に失敗しました", "error");
    } finally {
      setRecheckingId(null);
    }
  };

  const handleCopyUrl = async () => {
    if (await copyText(`${window.location.origin}${returnPath}`)) {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    }
  };

  // GitHub App 側に登録する Webhook の宛先。設定しておくとマージした瞬間に反映される
  const webhookUrl = `${window.location.origin}/api/github/webhook`;
  const handleCopyWebhookUrl = async () => {
    if (await copyText(webhookUrl)) {
      setWebhookCopied(true);
      setTimeout(() => setWebhookCopied(false), 2000);
    }
  };

  const jumpTo = (key: keyof SetupStepState) => {
    setTimeout(() => {
      const el = key === "installed" ? connectRef.current : key === "linked" ? linkRef.current : permRef.current;
      el?.scrollIntoView({ behavior: "smooth", block: "center" });
    }, 60);
  };

  // ── 表示 ──────────────────────────────────────────────────
  if (!isSupabaseEnabled) return <p style={{ fontSize: 12, color: "#A09790" }}>Supabase未接続のため利用できません。</p>;
  if (loading) return <PageLoader label="GitHub連携の状態を確認中" />;

  // 8-1-A: サーバー側の設定がまだ
  if (status && !status.appConfigured) {
    return (
      <Notice tone="warn" title="GitHub連携がまだ有効化されていません">
        サーバー側の設定（GitHub App）が未登録のため、この機能は利用できません。システム管理者にお問い合わせください。
        <br />
        <span style={{ fontSize: 11, color: "#9CA3AF" }}>
          管理者向け: docs/github-integration-design.md の「12. GitHub App の作成と環境変数」を参照してください
        </span>
      </Notice>
    );
  }


  // 変える権限が無い人で、まだ接続していない（切れている）とき
  if (!isAdmin && !steps.installed) {
    return (
      <ReadOnlyNote>
        {error ? `接続の状態を読み込めませんでした（${error}）。` : status?.revoked ? "GitHub との接続が切れています。" : "この組織はまだ GitHub に接続されていません。"}
        管理者に GitHub 連携の設定を依頼してください。
      </ReadOnlyNote>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column" as const, gap: 0 }}>
      {!isAdmin && (
        <ReadOnlyNote>
          GitHub の接続・2本以上のリポジトリの登録・リリースの反映は、管理者だけが変えられます。変更が必要なときは、管理者に依頼してください。
        </ReadOnlyNote>
      )}
      {/* 完了しても設定は畳まない。設定画面なのに中身が消えると迷わせるため。 */}
      {isAdmin && (allDone
        ? <GithubSetupDone repoCount={savedRepoCount} grantedCount={grantedCount} />
        : <GithubSetupSteps state={steps} onJump={jumpTo} />)}

      {error && <Notice tone="warn" title="接続状態を取得できませんでした">{error}</Notice>}

      {/* 接続ボタンを押す前に、App の資格情報が通るかをここで知らせる。
          通らないまま GitHub へ進むと、戻ってきてから失敗して原因が分からなくなる。 */}
      {status?.appConfigured && !status.appAuthOk && (
        <Notice tone="warn" title="GitHub App の資格情報が GitHub に通りませんでした">
          このまま接続しても失敗します。Vercel の環境変数をご確認ください。
          {status.appAuthError && (
            <>
              <br />
              <span style={{ fontSize: 11, color: "#B45309" }}>応答: {status.appAuthError}</span>
            </>
          )}
          {status.appKeyShape && (
            <>
              <br />
              <span style={{ fontSize: 11, color: "#B45309", fontFamily: "var(--font-mono)" }}>
                鍵の状態: {status.appKeyShape}
              </span>
            </>
          )}
          {/* 改行が潰れて鍵が読めないケースが多いので、確実な入れ方を画面に出しておく */}
          {status.appAuthError?.includes("秘密鍵") && (
            <>
              <br />
              <span style={{ fontSize: 11, color: "#92400E" }}>
                改行が失われている可能性があります。PEM をそのまま貼る代わりに、base64 にした1行の文字列を{" "}
                <code>GITHUB_APP_PRIVATE_KEY_BASE64</code> に登録する方法でも動きます（PowerShell:{" "}
                <code>[Convert]::ToBase64String([IO.File]::ReadAllBytes("鍵のパス.pem"))</code>）。
              </span>
            </>
          )}
        </Notice>
      )}

      {status?.appSlugMismatch && (
        <Notice tone="warn" title="GITHUB_APP_SLUG が実際の App と一致していません">
          {status.appSlugMismatch}。このままでは接続ボタンから正しい App のインストール画面へ遷移しません。
        </Notice>
      )}

      {/* 権限が足りないと、閲覧はできるのにマージだけが必ず失敗する。
          実行して初めて分かる状態にしないよう、ここで先に出す。

          直しに行く画面は原因で変わる。
            ・permissionScope="app"     … App の設定そのもの。承認しても直らない
            ・permissionScope="install" … 宣言は足りていて、承認がまだ
          以前は常に「承認してください」と案内していたため、App 側が原因のときは
          案内どおりに操作しても直らず、同じ失敗を繰り返していた。 */}
      {isAdmin && (status?.missingPermissions?.length ?? 0) > 0 && (
        <Notice tone="warn" title={status!.permissionScope === "app"
          ? "GitHub App の設定に権限がありません（承認では直りません）"
          : "GitHub App の権限更新が承認されていません"}>
          次の権限が足りないため、その操作は実行しても必ず失敗します。
          <br />
          {status!.missingPermissions.map(p => (
            <span key={p.key} style={{ display: "block", marginTop: 4, fontSize: 11 }}>
              ・<strong>{p.label}</strong>：{p.current} → <strong>{p.need}</strong> が必要（{p.why}）
            </span>
          ))}
          <br />
          {status!.permissionScope === "app" ? (
            <>
              App の所有者が GitHub の <strong>App 設定（Permissions）</strong>で権限を追加し、
              そのうえでインストール画面の更新を承認してください。
              インストール画面での承認だけでは直りません。
              {status!.appPermissionsUrl && (
                <>
                  {" "}
                  <a href={status!.appPermissionsUrl} target="_blank" rel="noopener noreferrer"
                    style={{ color: "#92400E", fontWeight: 700, textDecoration: "underline" }}>
                    App の権限設定をひらく
                  </a>
                </>
              )}
            </>
          ) : (
            <>
              GitHub の<strong>インストール画面で権限の更新を承認</strong>してください。
              {status!.manageUrl && (
                <>
                  {" "}
                  <a href={status!.manageUrl} target="_blank" rel="noopener noreferrer"
                    style={{ color: "#92400E", fontWeight: 700, textDecoration: "underline" }}>
                    インストール設定をひらく
                  </a>
                  {/* このURLはインストールを持つ本人しか開けない。押して404になったときに
                      「壊れている」と読まれないよう、開ける人を先に書いておく（BRU14-014） */}
                  <span style={{ fontSize: 11 }}>
                    （承認できるのは、そのアカウントを管理できる人だけです）
                  </span>
                </>
              )}
            </>
          )}
        </Notice>
      )}

      {/* 無くても動くが、無いとデプロイの事故を取りこぼす権限。
          必須権限と同じ強さで出すと「操作が失敗する」と誤読されるので、青い案内にする。
          Vercel の「Deployment was blocked」は Checks ではなく commit status 側に出ることがあり、
          この権限が無いと失敗ですらなく「チェックなし」に見える */}
      {isAdmin && (status?.optionalMissingPermissions?.length ?? 0) > 0 && (
        <Notice tone="info" title="デプロイの失敗を検知するための権限が不足しています">
          この権限が無くても、閲覧・マージ・リリース反映はこれまでどおり動きます。
          ただし <strong>デプロイが止まっている（blocked）ことを検知できません</strong>。
          <br />
          {status!.optionalMissingPermissions!.map(p => (
            <span key={p.key} style={{ display: "block", marginTop: 4, fontSize: 11 }}>
              ・<strong>{p.label}</strong>：{p.current} → <strong>{p.need}</strong> があると検知できます（{p.why}）
            </span>
          ))}
          <br />
          App の所有者が権限を追加し、インストール画面で更新を承認してください。
          {status!.appPermissionsUrl && (
            <>
              {" "}
              <a href={status!.appPermissionsUrl} target="_blank" rel="noopener noreferrer"
                style={{ color: "#075985", fontWeight: 700, textDecoration: "underline" }}>
                App の権限設定をひらく
              </a>
            </>
          )}
        </Notice>
      )}

      {!steps.installed ? (
        <div ref={connectRef}>
          <OrgWideNote what="GitHub の接続" />
          {/* GitHub側にはインストール済みなのに、こちらに記録が無い状態からの復旧 */}
          {!status?.installed && (status?.unclaimedInstallations?.length ?? 0) > 0 && (
            <div style={{ background: "#F0F9FF", border: "1px solid rgba(2,132,199,0.28)", borderRadius: 12, padding: "16px 18px", marginBottom: 14 }}>
              <p style={{ fontSize: 13, fontWeight: 700, color: "#075985", marginBottom: 5 }}>
                GitHub 側にインストール済みの接続が見つかりました
              </p>
              <p style={{ fontSize: 12, color: "#075985", lineHeight: 1.7, marginBottom: 12 }}>
                インストールは完了していますが、Dev Ticket 側に接続情報が記録されていません。
                下の接続を取り込むと、インストールをやり直さずに続きから進められます。
              </p>
              <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                {status!.unclaimedInstallations.map(inst => (
                  <div key={inst.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9, padding: "10px 14px" }}>
                    <div>
                      <p style={{ fontSize: 13, fontWeight: 700, color: "#1A1714" }}>{inst.accountLogin}</p>
                      <p style={{ fontSize: 11, color: "#A09790", marginTop: 1 }}>
                        {inst.accountType === "Organization" ? "Organization" : "アカウント"}
                        {inst.repoSelection === "all" ? " ・ 全リポジトリ" : " ・ 選択したリポジトリのみ"}
                      </p>
                    </div>
                    <button onClick={() => handleAdopt(inst.id)} disabled={adopting}
                      style={{ padding: "8px 18px", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "none", background: adopting ? "#9CA3AF" : GITHUB_BLACK, color: "#FFF", cursor: adopting ? "default" : "pointer", whiteSpace: "nowrap" as const }}>
                      この接続を取り込む{adopting && <BtnSpinner />}
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {status?.installed && status.revoked
            ? <RevokedCard onReconnect={() => void handleConnect()} connecting={connecting} />
            : <ConnectCard
                visibility={status?.visibility ?? "public"}
                connecting={connecting}
                copied={copied}
                onConnect={() => void handleConnect()}
                onCopyUrl={handleCopyUrl}
              />}
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column" as const, gap: 16 }}>

          {/* ① 接続状態（複数アカウントを接続できる。BRU14-014） */}
          <section ref={connectRef} style={cardStyle}>
            <SectionTitle no="①" title="接続しているGitHubアカウント" />
            <OrgWideNote what="接続しているアカウント" />

            <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
              {installations.map(inst => (
                <AccountCard
                  key={inst.installationId || inst.accountLogin}
                  inst={inst}
                  fallbackRepoCount={installations.length === 1 ? repos.length : null}
                  busy={disconnectingId === inst.installationId}
                  disabled={disconnectingId !== null || connecting}
                  readOnly={!isAdmin}
                  managing={connecting && connectFrom === (inst.installationId || inst.accountLogin)}
                  onManage={() => void handleConnect(inst.installationId || inst.accountLogin)}
                  onDisconnect={() => handleDisconnect(inst)}
                />
              ))}
            </div>

            {/* GitHub側にはインストール済みなのに、こちらに記録が無いものを足す経路。
                2つ目以降のアカウントでもコールバックが失敗し得るので、接続済みでも出す */}
            {isAdmin && (status?.unclaimedInstallations?.length ?? 0) > 0 && (
              <div style={{ marginTop: 10, background: "#F0F9FF", border: "1px solid rgba(2,132,199,0.28)", borderRadius: 10, padding: "12px 14px" }}>
                <p style={{ fontSize: 12, fontWeight: 700, color: "#075985", marginBottom: 8 }}>
                  GitHub 側にインストール済みで、まだ取り込んでいないアカウントがあります
                </p>
                <div style={{ display: "flex", flexDirection: "column" as const, gap: 8 }}>
                  {status!.unclaimedInstallations.map(u => (
                    <div key={u.id} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9, padding: "8px 12px" }}>
                      <div>
                        <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>{u.accountLogin}</p>
                        <p style={{ fontSize: 11, color: "#A09790", marginTop: 1 }}>
                          {u.accountType === "Organization" ? "Organization" : "アカウント"}
                          {u.repoSelection === "all" ? " ・ 全リポジトリ" : " ・ 選択したリポジトリのみ"}
                        </p>
                      </div>
                      <button onClick={() => handleAdopt(u.id)} disabled={adopting}
                        style={{ padding: "6px 14px", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", background: adopting ? "#9CA3AF" : GITHUB_BLACK, color: "#FFF", cursor: adopting ? "default" : "pointer", whiteSpace: "nowrap" as const }}>
                        この接続を取り込む{adopting && <BtnSpinner />}
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            )}

            {isAdmin && <><div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" as const, marginTop: 12 }}>
              <button onClick={() => void handleConnect()} disabled={connecting}
                style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "8px 16px", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "none", background: connecting ? "#9CA3AF" : GITHUB_BLACK, color: "#FFF", cursor: connecting ? "default" : "pointer", whiteSpace: "nowrap" as const }}>
                <Plus style={{ width: 13, height: 13 }} />
                GitHubアカウントを追加{connecting && connectFrom === "add" && <BtnSpinner inFlex />}
              </button>
              <button onClick={() => void refetch()} disabled={refetching} aria-busy={refetching || undefined}
                style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "8px 14px", fontSize: 12, fontWeight: 600, borderRadius: 9, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#4B4540", cursor: refetching ? "progress" : "pointer" }}>
                <RefreshCw className={refetching ? "animate-spin" : undefined} style={{ width: 11, height: 11 }} />一覧を再取得
              </button>
            </div>

            <p style={{ fontSize: 11, color: "#A09790", marginTop: 10, lineHeight: 1.7 }}>
              個人アカウントと Organization を、いくつでも接続できます。
              自分のアカウントのリポジトリを使いたい場合も、上の「GitHubアカウントを追加」から進めてください。
              <br />
              各アカウントの「リポジトリを追加・変更」も同じ GitHub のインストール画面へ移動します。
              GitHub 側で許可するリポジトリを選び直したあとは「一覧を再取得」を押してください。
              <br />
              「切断する」を押しても GitHub 上の App インストールは残ります（Dev Ticket 側の接続情報だけを消します）。
              そのアカウントのリポジトリを見ていたプロジェクトだけ GitHub タブが閉じ、他のアカウントのプロジェクトはそのまま使えます。
            </p></>}
          </section>

          {/* ② リポジトリの紐付け */}
          <section ref={linkRef} style={cardStyle}>
            <SectionTitle no="②" title="リポジトリの紐付け" />
            <p style={{ fontSize: 12, color: "#6B6458", marginBottom: 12, lineHeight: 1.7 }}>
              このプロジェクトで扱うリポジトリを設定します。リポジトリは何本でも登録できます
              （例：フロント・基幹・インフラ）。
              {installations.length > 1 && "接続しているアカウントすべてのリポジトリが並びます。"}
              <br />
              <Star style={{ width: 11, height: 11, color: "#D97706", fill: "#D97706", verticalAlign: "-1px" }} /> ＝メイン（リポジトリの指定が無いときに使うリポジトリ）。
            </p>
            {!repoTableReady && (
              <p style={{ fontSize: 11, color: "#B45309", marginBottom: 10, lineHeight: 1.7 }}>
                DB の更新（add_project_github_repos.sql）がまだのため、1つのプロジェクトに登録できるリポジトリは1本だけです。
              </p>
            )}

            {/* 一部のアカウントだけ取れなかったことを黙って隠さない。
                隠すと「そのリポジトリはもう無い」と読まれてしまう */}
            {unavailableAccounts.length > 0 && (
              <p style={{ fontSize: 11, color: "#B45309", marginBottom: 10, lineHeight: 1.7 }}>
                {unavailableAccounts.join(" / ")} のリポジトリを取得できませんでした。
                このアカウントのリポジトリは下のプルダウンに出ていません（①で接続し直してください）。
              </p>
            )}

            {rows.length === 0 ? (
              <p style={{ fontSize: 12, color: "#B0A9A4", padding: "16px 0", textAlign: "center" as const }}>プロジェクトを読み込めませんでした。</p>
            ) : (
              <div style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, overflow: "visible" }}>
                {rows.map(r => {
                  const invalid = validateRepoDrafts(toDrafts(r.repos));
                  // 変える権限が無い人は、今までの設定モーダルと同じく、1本のリポジトリの選び直しまで
                  const canEditRepos = isAdmin || r.savedCount <= 1;
                  const canAdd = canEditRepos && (r.repos.length === 0 || (isAdmin && repoTableReady));
                  return (
                    <fieldset key={r.id} data-repo-links="" disabled={!canEditRepos}
                      style={{ padding: "10px 12px", margin: 0, border: "none", minWidth: 0, ...(canEditRepos ? {} : { pointerEvents: "none" as const, opacity: 0.7 }) }}>
                      {r.repos.length === 0 && <p style={{ fontSize: 12, color: "#6B6458" }}>まだリポジトリを登録していません。</p>}
                      {r.repos.length > 0 && (
                        <div style={{ display: "grid", gridTemplateColumns: REPO_COLS, gap: 8, padding: "0 0 4px", fontSize: 10, fontWeight: 700, color: "#8A837B", letterSpacing: "0.06em" }}>
                          <span style={{ textAlign: "center" as const }}>メイン</span><span>表示名</span><span>リポジトリ</span><span />
                        </div>
                      )}
                      {r.repos.map(x => {
                        const dup = x.repo ? (repoUsage.get(x.repo) ?? 0) : 0;
                        return (
                          <div key={x.key} style={{ padding: "3px 0" }}>
                            <div style={{ display: "grid", gridTemplateColumns: REPO_COLS, gap: 8, alignItems: "center" }}>
                              <button type="button" onClick={() => handleSetMain(r.id, x.key)}
                                title={x.isMain ? "メイン（リポジトリの指定が無いときに使う）" : "メインにする"}
                                aria-pressed={x.isMain}
                                style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 28, height: 28, borderRadius: 7, border: "none", background: "transparent", cursor: "pointer" }}>
                                <Star style={{ width: 15, height: 15, color: x.isMain ? "#D97706" : "#C9C4BB", fill: x.isMain ? "#D97706" : "none" }} />
                              </button>
                              <input value={x.displayName} placeholder="例: フロント"
                                onChange={e => updateRepos(r.id, list => list.map(y => (y.key === x.key ? { ...y, displayName: e.target.value } : y)))}
                                style={{ width: "100%", boxSizing: "border-box" as const, padding: "7px 10px", fontSize: 12, borderRadius: 8, border: "1px solid rgba(26,23,20,0.12)", background: "#F9F8F6", color: "#1A1714", outline: "none" }} />
                              <CustomSelect value={x.repo} options={optionsFor(x.repo)} onChange={v => handleRepoChange(r.id, x.key, v)} placeholder="リポジトリを選ぶ" />
                              <button type="button" onClick={() => handleRemoveRepo(r.id, x.key)} title="削除"
                                style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, borderRadius: 7, border: "1px solid rgba(26,23,20,0.10)", background: "#FFF", color: "#9E9690", cursor: "pointer" }}>
                                <Trash2 style={{ width: 13, height: 13 }} />
                              </button>
                            </div>
                            {dup > 0 && <p style={{ fontSize: 10, color: "#A09790", margin: "2px 0 0 36px" }}>他{dup}プロジェクトでも使用中</p>}
                          </div>
                        );
                      })}

                      {invalid && (
                        <p style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#DC2626", margin: "4px 0 0" }}>
                          <AlertTriangle style={{ width: 11, height: 11, flexShrink: 0 }} />{invalid}
                        </p>
                      )}

                      <button type="button" onClick={() => handleAddRepo(r.id)} disabled={!canAdd}
                        title={canAdd ? undefined : !isAdmin ? "2本目からは、管理者だけが登録できます" : "DB の更新（add_project_github_repos.sql）のあとに、2本目を登録できます"}
                        style={{ display: "inline-flex", alignItems: "center", gap: 4, margin: "6px 0 0", padding: "5px 10px", fontSize: 11.5, fontWeight: 600, borderRadius: 7, border: "1px dashed rgba(26,23,20,0.20)", background: "#FFF", color: canAdd ? "#4B4540" : "#C9C4BB", cursor: canAdd ? "pointer" : "default" }}>
                        <Plus style={{ width: 11, height: 11 }} />リポジトリを追加
                      </button>
                    </fieldset>
                  );
                })}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
              <button onClick={handleSave} disabled={saving || !dirty}
                style={{ padding: "9px 22px", fontSize: 13, fontWeight: 700, borderRadius: 10, border: "none", cursor: (saving || !dirty) ? "default" : "pointer", background: (saving || !dirty) ? "#E5E7EB" : "linear-gradient(135deg,#059669,#047857)", color: (saving || !dirty) ? "#9CA3AF" : "#fff", letterSpacing: "-0.01em" }}>
                保存する{saving && <BtnSpinner />}
              </button>
            </div>

            <p style={{ fontSize: 11, color: "#A09790", marginTop: 10, lineHeight: 1.7, borderTop: "1px solid rgba(26,23,20,0.06)", paddingTop: 10 }}>
              プルダウンには、GitHub で許可したリポジトリだけが表示されます。
              {isAdmin ? <>
                目的のリポジトリが無い場合は、①の「リポジトリを追加・変更」から GitHub 側で許可を追加してください。
                そのリポジトリが別のGitHubアカウント（自分のアカウントや他の Organization）にある場合は、
                ①の「GitHubアカウントを追加」でそのアカウントを接続してください。
              </> : "目的のリポジトリが無い場合は、管理者に依頼してください。"}
              <br />
              リポジトリをすべて削除すると GitHub タブは消えますが、チケットとPRの紐付けデータは保持されます。
            </p>
          </section>

          {/* ③ マージ前のチェックと本番反映の確認（docs/deploy-verification-design.md 層A・層D） */}
          <section ref={deployRef} style={cardStyle}>
            <SectionTitle no="③" title="マージ前のチェックと、本番反映の確認" />
            <GithubDeployCheckSetting projectId={projectId} reloadKey={repoVersion} onDirtyChange={setDeployDirty}
              onSaved={() => { if (isAdmin) void loadOverview(); }} />

            {/* KAIZEN202612-095 最後のブランチ（本番に出るブランチ）。ここにマージしたチケットは受入待ちでもリリースノートに入る */}
            {savedRepoCount > 0 && (
              <div style={{ marginTop: 16, borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 14 }}>
                <LastBranchSetting projectId={projectId} reloadKey={repoVersion} isAdmin={isAdmin} />
              </div>
            )}

            {isAdmin && savedRepoCount > 0 && (
              <div style={{ marginTop: 16, borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 14 }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, marginBottom: 8 }}>
                  <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714" }}>今の反映の状態</p>
                  <button onClick={() => void loadOverview()} disabled={overviewLoading}
                    style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 12px", fontSize: 11, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#4B4540", cursor: overviewLoading ? "default" : "pointer", opacity: overviewLoading ? 0.6 : 1 }}>
                    <RefreshCw style={{ width: 10, height: 10 }} />診断を更新{overviewLoading && <BtnSpinner inFlex />}
                  </button>
                </div>
                {overviewLoading && !overview ? (
                  <p style={{ fontSize: 12, color: "#6B6458", padding: "8px 0" }}><InlineLoading label="診断中" /></p>
                ) : !overview || overview.rows.length === 0 ? (
                  <p style={{ fontSize: 12, color: "#6B6458", padding: "8px 0" }}>診断の結果を読み込めませんでした。［診断を更新］を押してください。</p>
                ) : (
                  <div style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, overflow: "hidden" }}>
                    {overview.rows.map((r, i) => (
                      <DeployOverviewRow
                        key={deployRowKey(r)}
                        row={r}
                        last={i === overview.rows.length - 1}
                        rechecking={recheckingId === deployRowKey(r)}
                        onRecheck={() => handleRecheckDeploy(r)}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}

            <p style={{ fontSize: 11, color: "#6B7280", marginTop: 10, lineHeight: 1.7, borderTop: "1px solid rgba(26,23,20,0.06)", paddingTop: 10 }}>
              <strong>ブランチ保護が未設定</strong>のリポジトリでは、チェックが失敗していても GitHub 側はマージを止めません。
              その場合は上の「マージ前に失敗しているチェックがあるとき」を
              「理由を入力しないとマージできない」にすると、Dev Ticket 側で同じ関門を作れます。
              <br />
              遅れは{DEPLOY_GRACE_LABEL}を過ぎると画面に、{DEPLOY_SLACK_LABEL}を過ぎるとプロジェクトの Slack チャンネルに出ます
              （Slack通知が有効なプロジェクトのみ）。
            </p>
          </section>

          {/* ④ メンバーの権限 */}
          <section ref={permRef} style={cardStyle}>
            <SectionTitle no="④" title="メンバーの権限" />
            <div style={{ display: "flex", gap: 8, padding: "10px 13px", background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10, marginBottom: 12 }}>
              <AlertTriangle style={{ width: 14, height: 14, color: "#D97706", flexShrink: 0, marginTop: 1 }} />
              <p style={{ fontSize: 12, color: "#92400E", lineHeight: 1.7 }}>
                初期状態では、すべてのメンバーが「権限なし」です。
                権限を付けるまで、GitHub タブは本人の画面に表示されません。
              </p>
            </div>

            {isAdmin && <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const }}>
              <div>
                <p style={{ fontSize: 11, fontWeight: 700, color: "#8A837B", letterSpacing: "0.06em", marginBottom: 4 }}>このプロジェクトでの付与状況</p>
                <p style={{ fontSize: 13, color: "#1A1714" }}>
                  {grantCounts
                    ? <>マージ可 <strong>{grantCounts.merge}名</strong> ・ 閲覧のみ <strong>{grantCounts.view}名</strong> ・ 権限なし <strong>{grantCounts.none}名</strong></>
                    : <InlineLoading label="集計中" />}
                </p>
              </div>
              <button onClick={() => onNavigate("/permissions")}
                style={{ padding: "8px 16px", fontSize: 12, fontWeight: 600, borderRadius: 9, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#1A1714", cursor: "pointer", whiteSpace: "nowrap" as const }}>
                アサイン計画をひらく →
              </button>
            </div>}

            <p style={{ fontSize: 11, color: "#A09790", marginTop: 10, lineHeight: 1.7 }}>
              GitHub の閲覧・マージ権限は「アサイン計画」でメンバーまたはグループ単位に設定します。
            </p>
          </section>

          {/* ⑤ リリースノートへの自動反映 */}
          {isAdmin && <section style={cardStyle}>
            <SectionTitle no="⑤" title="リリースノートへの自動反映" />
            <OrgWideNote what="［今すぐ反映する］と Webhook" />
            <p style={{ fontSize: 12, color: "#6B6458", marginBottom: 12, lineHeight: 1.8 }}>
              チケットのプルリクエストが本番のブランチへマージされると、
              <strong>「リリース待ち」のチケットを自動で「リリース済み」に</strong>します。
              下のWebhookを設定していればマージした瞬間に、していなくても
              マージ直後・GitHubタブを開いたとき・定期実行のいずれかで反映されます。
              <br />
              判定に使うのは GitHub 上のPRの状態とデプロイの記録（本番のブランチを決めるため）だけなので、そのプロジェクトのデプロイ先には依存しません。
              <br />
              あわせて、<strong>チケットとPRの紐付け（チケット詳細の「関連PR」）も自動で埋めます</strong>。
              こちらはステータスを問わないので、クローズ済み・リリース済みのチケットにも過去のPRが並びます。
            </p>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const }}>
              <div style={{ minWidth: 0 }}>
                {syncResult
                  ? <p style={{ fontSize: 13, color: syncResult.released > 0 ? "#15803D" : "#6B6458" }}>
                      {syncResult.released > 0
                        ? `${syncResult.released}件をリリース済みにしました`
                        : "リリース済みにできるチケットはありませんでした"}
                    </p>
                  : <p style={{ fontSize: 12, color: "#A09790" }}>すぐに反映したいときは、右のボタンで実行できます。</p>}
                {syncResult && syncResult.released > 0 && (
                  <p style={{ fontSize: 11, color: "#A09790", marginTop: 3 }}>
                    {syncResult.details.flatMap(d => d.released.map(r => r.wbs)).filter(Boolean).join(" / ")}
                  </p>
                )}
                {/* 本番反映を確認できず前へ進めなかったものは、必ず理由まで出す。
                    黙って0件で返すと「対象が無かった」と読まれて放置される */}
                {syncResult?.details.filter(d => d.deployHold).map(d => (
                  <p key={d.projectId} style={{ fontSize: 11, color: "#B45309", marginTop: 3, lineHeight: 1.7 }}>
                    {d.projectName}: {d.deployHold}
                  </p>
                ))}
                {(syncResult?.behind ?? 0) > 0 && (
                  <p style={{ fontSize: 11, color: "#B91C1C", marginTop: 3, fontWeight: 600 }}>
                    本番へ反映されていないプロジェクトが {syncResult!.behind}件あります（各プロジェクトの設定の③をご確認ください）。
                  </p>
                )}
              </div>
              <button onClick={handleSyncReleased} disabled={syncing}
                style={{ padding: "8px 16px", fontSize: 12, fontWeight: 600, borderRadius: 9, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#1A1714", cursor: syncing ? "default" : "pointer", opacity: syncing ? 0.6 : 1, whiteSpace: "nowrap" as const }}>
                今すぐ反映する{syncing && <BtnSpinner />}
              </button>
            </div>

            {/* GitHub App 側に登録する Webhook。任意だが、設定するとマージ直後に反映される */}
            <div style={{ marginTop: 14, borderTop: "1px solid rgba(26,23,20,0.06)", paddingTop: 12 }}>
              <p style={{ fontSize: 12, fontWeight: 700, color: "#1A1714", marginBottom: 6 }}>
                Webhook（任意）
              </p>
              <p style={{ fontSize: 11, color: "#6B6458", lineHeight: 1.7, marginBottom: 8 }}>
                GitHub App の設定画面で下のURLを Webhook URL に登録し、Secret に環境変数
                <code style={{ fontFamily: "var(--font-mono)", fontSize: 10 }}> GITHUB_WEBHOOK_SECRET </code>
                と同じ値を入れ、購読イベントに「Pull requests」を追加してください。
                設定するとマージした瞬間に反映されます。未設定でも動作します。
              </p>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" as const }}>
                <code style={{ flex: 1, minWidth: 220, padding: "7px 10px", background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 8, fontFamily: "var(--font-mono)", fontSize: 11, color: "#1A1714", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                  {webhookUrl}
                </code>
                <button onClick={handleCopyWebhookUrl}
                  style={{ padding: "7px 12px", fontSize: 11, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: "#1A1714", cursor: "pointer", whiteSpace: "nowrap" as const }}>
                  {webhookCopied ? "✓ コピーしました" : "URLをコピー"}
                </button>
              </div>
            </div>

            <p style={{ fontSize: 11, color: "#A09790", marginTop: 10, lineHeight: 1.7, borderTop: "1px solid rgba(26,23,20,0.06)", paddingTop: 10 }}>
              既定では、判定に使うのは GitHub 上のPRの状態だけです。
              <strong>本番へのデプロイが止まっていても「リリース済み」になります</strong>。
              これを防ぐには、上の③で本番反映の確認を設定してください。
              <br />
              前へ進めるのは「リリース待ち」からだけです。他のステータスのチケットは動かしません。
              <br />
              判定はブランチ名・PRタイトルの WBS 番号を根拠にしています（紐付けが無いマージ済みPRも遡って突き合わせます）。
              番号を含まないブランチのPRは自動では拾えないため、その場合はチケット詳細の「関連PR」から手動で紐付けてください。
              <br />
              未マージのまま閉じたPRは取り下げとみなして無視し、まだ開いているPRが残っているチケットは反映を見送ります。
            </p>
          </section>}
        </div>
      )}
    </div>
  );
}

// ── 部品 ─────────────────────────────────────────────────────
/** リポジトリの行：メイン・表示名・リポジトリ・削除 */
const REPO_COLS = "28px minmax(0, 130px) minmax(0, 1fr) 32px";

const cardStyle = { background: "#FFF", border: "1px solid #E5E7EB", borderRadius: 12, padding: "18px 20px" } as const;

// サーバー側の閾値（DEPLOY_GRACE_MIN / DEPLOY_SLACK_MIN）と合わせている。
// 数字がずれると案内が嘘になるので、変えるときは api/github/[resource].ts も直すこと。
const DEPLOY_GRACE_LABEL = "30分";
const DEPLOY_SLACK_LABEL = "2時間";

/** 診断の行の目印。1行＝1リポジトリなので、プロジェクトとリポジトリの組で見分ける（KAIZEN202612-013-4） */
function deployRowKey(row: Pick<GithubDeployOverviewRow, "projectId" | "repo">): string {
  return `${row.projectId}|${String(row.repo ?? "").toLowerCase()}`;
}

/** 診断の1行。状態は「良い／注意／悪い／確認できていない」の4つに落として出す */
function DeployOverviewRow({ row, last, rechecking, onRecheck }: {
  row: GithubDeployOverviewRow;
  last: boolean;
  rechecking: boolean;
  onRecheck: () => void;
}) {
  const d = row.deploy;
  const tone = d.state === "behind"
    ? (d.level === "critical" ? "bad" : d.level === "none" ? "info" : "warn")
    : d.state === "in-sync" ? "good"
      : d.state === "not-configured" ? "muted" : "warn";

  const color = tone === "good" ? "#059669"
    : tone === "bad" ? "#DC2626"
      : tone === "warn" ? "#D97706"
        : tone === "info" ? "#0284C7" : "#A09790";

  const text = d.state === "not-configured" ? "未設定（確認していません）"
    : d.state === "in-sync" ? "最新"
      : d.state === "behind"
        ? `${d.behindBy}コミット未反映${d.behindSince ? `（${elapsedSince(d.behindSince)}前から）` : ""}`
        : d.message ?? "確認できませんでした";

  return (
    <div style={{ display: "flex", flexWrap: "wrap" as const, gap: "6px 12px", padding: "9px 12px", alignItems: "center", borderBottom: last ? "none" : "1px solid rgba(26,23,20,0.05)" }}>
      <div style={{ flex: "1 1 190px", minWidth: 0 }}>
        {/* リポジトリが2本以上のプロジェクトは、どのリポジトリの行かを表示名で出す */}
        {row.repoLabel && <p style={{ fontSize: 13, fontWeight: 600, color: "#1A1714" }}>{row.isMain ? `★ ${row.repoLabel}` : row.repoLabel}</p>}
        <p style={{ fontSize: 11, color: "#6B6458", fontFamily: "var(--font-mono)", wordBreak: "break-all" as const }}>{row.repo}</p>
      </div>

      {/* ブランチ保護。未保護＝「失敗していてもマージできる」ので、判定できたときは必ず出す */}
      <span style={{ fontSize: 11, fontWeight: 700, color: row.branchProtected === null ? "#6B7280" : row.branchProtected ? "#059669" : "#B45309" }}>
        ブランチ保護：{row.branchProtected === null ? "判定できず" : row.branchProtected ? "あり" : "なし"}
      </span>

      <div style={{ flex: "1 1 180px", minWidth: 0 }}>
        <p style={{ fontSize: 12, color, fontWeight: tone === "good" || tone === "muted" ? 500 : 700, lineHeight: 1.5, wordBreak: "break-word" as const }}>
          {text}
        </p>
        {d.checkState === "failure" && d.checkSummary && (
          <p style={{ fontSize: 10, color: "#B91C1C", marginTop: 1 }}>{row.defaultBranch ?? "main"}: {d.checkSummary}</p>
        )}
        {d.checkedAt && d.state !== "not-configured" && (
          <p style={{ fontSize: 10, color: "#B0A9A4", marginTop: 1 }}>{relativeTime(d.checkedAt)}に確認</p>
        )}
      </div>

      {d.configured ? (
        <button onClick={onRecheck} disabled={rechecking}
          style={{ padding: "5px 8px", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: "#4B4540", cursor: rechecking ? "default" : "pointer", opacity: rechecking ? 0.6 : 1, whiteSpace: "nowrap" as const }}>
          今すぐ確認{rechecking && <BtnSpinner />}
        </button>
      ) : (
        <span style={{ fontSize: 11, color: "#6B7280", lineHeight: 1.4 }}>上で指定</span>
      )}
    </div>
  );
}

/**
 * 接続しているGitHubアカウント1件（BRU14-014）。
 *
 * 「リポジトリを追加・変更」は、GitHub App のインストール画面
 * （/apps/&lt;app&gt;/installations/new）へ送る。
 * 以前はアカウント個別の設定画面（/settings/installations/&lt;id&gt;）へ直接リンクしていたが、
 * そのURLはインストールを持つ本人（Organization ならそのオーナー）しか開けず、
 * 他のメンバーが押すと GitHub が 404 を返していた。
 * App のインストール画面なら誰が開いても 404 にならず、その人が管理できるアカウントが並ぶ
 * ＝ 自分のアカウントを新しく足すこともできる。
 * 直リンクは「そのアカウントを管理できる人だけ」と断ったうえで、下に小さく置く。
 */
function AccountCard({ inst, fallbackRepoCount, busy, managing, disabled, readOnly, onManage, onDisconnect }: {
  inst: GithubInstallation;
  /** サーバーが件数を返せなかったときの代わり（接続が1つのときだけ意味がある） */
  fallbackRepoCount: number | null;
  busy: boolean;
  /** 「リポジトリを追加・変更」を押して、GitHub の画面へ移るのを待っている */
  managing: boolean;
  disabled: boolean;
  /** 変える権限が無い人。状態だけを見せる */
  readOnly: boolean;
  onManage: () => void;
  onDisconnect: () => void;
}) {
  const ok = !inst.revoked;
  const count = inst.repoCount ?? fallbackRepoCount;

  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, padding: "11px 14px", background: ok ? "#F0FDF4" : "#FFFBEB", border: `1px solid ${ok ? "#BBF7D0" : "rgba(217,119,6,0.28)"}`, borderRadius: 10 }}>
      <div style={{ display: "flex", alignItems: "flex-start", gap: 10, minWidth: 0 }}>
        <div style={{ width: 22, height: 22, borderRadius: "50%", background: ok ? "#059669" : "#D97706", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, marginTop: 1 }}>
          {ok
            ? <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="3.5"><polyline points="20 6 9 17 4 12" /></svg>
            : <AlertTriangle style={{ width: 12, height: 12, color: "#FFF" }} />}
        </div>
        <div style={{ minWidth: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 600, color: ok ? "#15803D" : "#92400E" }}>
            {ok ? "接続済み" : "接続が切れています"}
          </span>
          <span style={{ fontSize: 13, color: ok ? "#166534" : "#92400E", marginLeft: 8, fontWeight: 700 }}>{inst.accountLogin}</span>
          <span style={{ fontSize: 11, color: ok ? "#166534" : "#92400E", marginLeft: 6 }}>
            （{inst.accountType === "Organization" ? "Organization" : "アカウント"}）
          </span>
          <p style={{ fontSize: 11, color: ok ? "#166534" : "#92400E", marginTop: 2, lineHeight: 1.6 }}>
            {ok
              ? inst.checkError
                ? <span style={{ color: "#92400E" }}>{inst.checkError}</span>
                : <>許可リポジトリ {count ?? "―"}件</>
              : <>GitHub 側でアンインストールされたか、権限が失効しています。</>}
            {inst.connectedAt && ` ・ ${new Date(inst.connectedAt).toLocaleDateString("ja-JP")} に ${inst.connectedByName ?? "―"} が接続`}
          </p>
          {inst.manageUrl && !readOnly && (
            <p style={{ fontSize: 10, color: "#A09790", marginTop: 3, lineHeight: 1.6 }}>
              <a href={inst.manageUrl} target="_blank" rel="noopener noreferrer"
                style={{ color: "#4B4540", textDecoration: "underline" }}>
                GitHub の設定画面を直接ひらく
              </a>
              {" "}（{inst.accountLogin} を管理できる人のみ。他の人が開くと GitHub が404を返します）
            </p>
          )}
        </div>
      </div>
      {!readOnly && <div style={{ display: "flex", flexWrap: "wrap" as const, gap: 8 }}>
        <button onClick={onManage} disabled={disabled}
          style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 12px", fontSize: 12, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: GITHUB_BLACK, cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.6 : 1, whiteSpace: "nowrap" as const }}>
          {ok ? "リポジトリを追加・変更" : "接続し直す"} {managing ? <BtnSpinner size={11} inFlex /> : <ExternalLink style={{ width: 11, height: 11 }} />}
        </button>
        <button onClick={onDisconnect} disabled={disabled}
          style={{ padding: "5px 12px", fontSize: 12, fontWeight: 500, borderRadius: 7, border: "1px solid rgba(220,38,38,0.25)", background: "#FEF2F2", color: "#DC2626", cursor: disabled ? "default" : "pointer", opacity: disabled ? 0.6 : 1, whiteSpace: "nowrap" as const }}>
          切断する{busy && <BtnSpinner />}
        </button>
      </div>}
    </div>
  );
}

function SectionTitle({ no, title }: { no: string; title: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 12 }}>
      <span style={{ fontSize: 12, fontWeight: 800, color: "#059669" }}>{no}</span>
      <p style={{ fontSize: 13, fontWeight: 700, color: "#111827" }}>{title}</p>
    </div>
  );
}

function Notice({ tone, title, children }: { tone: "warn" | "info"; title: string; children: React.ReactNode }) {
  const warn = tone === "warn";
  return (
    <div style={{ display: "flex", gap: 10, padding: "13px 16px", borderRadius: 10, marginBottom: 16, background: warn ? "#FFFBEB" : "#F0F9FF", border: `1px solid ${warn ? "rgba(217,119,6,0.25)" : "rgba(2,132,199,0.25)"}` }}>
      <AlertTriangle style={{ width: 15, height: 15, color: warn ? "#D97706" : "#0284C7", flexShrink: 0, marginTop: 1 }} />
      <div>
        <p style={{ fontSize: 13, fontWeight: 700, color: warn ? "#92400E" : "#075985", marginBottom: 4 }}>{title}</p>
        <p style={{ fontSize: 12, color: warn ? "#92400E" : "#075985", lineHeight: 1.7 }}>{children}</p>
      </div>
    </div>
  );
}

/** 8-1-B: 未接続。ここが一番説明を厚くする画面 */
function ConnectCard({ visibility, connecting, copied, onConnect, onCopyUrl }: {
  visibility: "private" | "public";
  connecting: boolean;
  copied: boolean;
  onConnect: () => void;
  onCopyUrl: () => void;
}) {
  const isPrivate = visibility === "private";
  const steps = [
    "下のボタンを押すと GitHub の画面に移動します",
    isPrivate
      ? "接続先のアカウントを確認します（選択肢は自社の GitHub 組織のみです）"
      : "接続先の Organization（またはアカウント）を選びます",
    "Dev Ticket から見せたいリポジトリを選んで Install を押します",
    "自動でこの画面に戻ります",
  ];

  return (
    <div style={{ background: "#FAFAF8", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 14, padding: "30px 24px", display: "flex", flexDirection: "column" as const, alignItems: "center" }}>
      <div style={{ width: 52, height: 52, borderRadius: 14, background: GITHUB_BLACK, display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 14, color: "#fff", boxShadow: "0 4px 16px rgba(31,35,40,0.22)" }}>
        {GITHUB_MARK}
      </div>

      <p style={{ fontSize: 15, fontWeight: 700, color: "#1A1714", marginBottom: 6, fontFamily: "var(--font-heading)", letterSpacing: "-0.02em" }}>
        GitHubに接続する
      </p>
      <p style={{ fontSize: 12, color: "#6B6458", marginBottom: 22, lineHeight: 1.8, textAlign: "center" as const }}>
        接続すると、プルリクエスト・Issue・コミットを Dev Ticket の画面内で確認できるようになります。<br />
        閲覧するメンバーに GitHub アカウントは必要ありません。
      </p>

      {/* 画面幅を活かすため、広い画面では横2列・狭い画面では自動で縦積みにする */}
      <div style={{ width: "100%", maxWidth: 1240, display: "flex", flexWrap: "wrap" as const, gap: 14, alignItems: "stretch", marginBottom: 22 }}>
        <div style={{ flex: "1 1 280px", minWidth: 0, background: "#fff", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "14px 18px" }}>
          <p style={{ fontSize: 10, fontWeight: 700, color: "#A09790", letterSpacing: "0.08em", textTransform: "uppercase" as const, marginBottom: 10 }}>接続の流れ</p>
          {steps.map((text, i) => (
            <div key={i} style={{ display: "flex", alignItems: "flex-start", gap: 12, padding: "7px 0", borderBottom: i < steps.length - 1 ? "1px solid rgba(26,23,20,0.05)" : "none" }}>
              <div style={{ width: 20, height: 20, borderRadius: "50%", background: GITHUB_BLACK, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 10, fontWeight: 700, color: "#fff", flexShrink: 0, marginTop: 1 }}>
                {i + 1}
              </div>
              <div>
                <p style={{ fontSize: 12, color: "#374151", lineHeight: 1.6 }}>{text}</p>
                {i === 2 && (
                  <p style={{ fontSize: 11, color: "#A09790", marginTop: 3, lineHeight: 1.6 }}>
                    ・「All repositories」＝ 今後追加される分も自動で対象<br />
                    ・「Only select repositories」＝ 選んだものだけ
                  </p>
                )}
              </div>
            </div>
          ))}
        </div>

        <div style={{ flex: "1 1 280px", minWidth: 0, display: "flex", flexDirection: "column" as const, gap: 14 }}>
          <div style={{ background: "#FFFBEB", border: "1px solid rgba(217,119,6,0.22)", borderRadius: 10, padding: "13px 16px" }}>
            <div style={{ display: "flex", gap: 9 }}>
              <AlertTriangle style={{ width: 14, height: 14, color: "#D97706", flexShrink: 0, marginTop: 2 }} />
              <div style={{ flex: 1 }}>
                <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E", marginBottom: 4 }}>GitHub の管理者権限が必要です</p>
                <p style={{ fontSize: 11, color: "#92400E", lineHeight: 1.7 }}>
                  {isPrivate
                    ? "この操作には、自社 GitHub 組織で App をインストールできる権限（Owner など）が必要です。"
                    : "この操作には、対象 Organization で App をインストールできる権限（Owner など）が必要です。権限が無い場合は、この画面の URL を管理者に共有して実施してもらってください。"}
                </p>
                {!isPrivate && (
                  <button onClick={onCopyUrl}
                    style={{ marginTop: 8, padding: "5px 12px", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(217,119,6,0.3)", background: "#FFF", color: "#92400E", cursor: "pointer" }}>
                    {copied ? "✓ コピーしました" : "URLをコピー"}
                  </button>
                )}
              </div>
            </div>
          </div>

          {/* 接続後に何ができるようになるかを先に見せる（右側の余白の活用も兼ねる） */}
          <div style={{ flex: 1, background: "#fff", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "14px 18px" }}>
            <p style={{ fontSize: 10, fontWeight: 700, color: "#A09790", letterSpacing: "0.08em", textTransform: "uppercase" as const, marginBottom: 10 }}>接続してできること</p>
            {[
              { icon: "🔀", title: "プルリクエストの確認", desc: "オープンなPR・CI状態・レビュー状況をアプリ内で一覧" },
              { icon: "✅", title: "権限を持つ人だけのマージ", desc: "アサイン計画で「マージ可」にした人だけが実行できる" },
              { icon: "🔗", title: "チケットとPRの紐付け", desc: "ブランチ名のWBS番号から自動で対応付け" },
              { icon: "📄", title: "Issue・コミット・ブランチ", desc: "リポジトリの状況をタブで切り替えて確認" },
            ].map((f, i, arr) => (
              <div key={f.title} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "7px 0", borderBottom: i < arr.length - 1 ? "1px solid rgba(26,23,20,0.05)" : "none" }}>
                <span style={{ fontSize: 13, lineHeight: 1.4, flexShrink: 0 }}>{f.icon}</span>
                <div>
                  <p style={{ fontSize: 12, fontWeight: 600, color: "#374151" }}>{f.title}</p>
                  <p style={{ fontSize: 11, color: "#A09790", marginTop: 1, lineHeight: 1.6 }}>{f.desc}</p>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      <button onClick={onConnect} disabled={connecting}
        style={{ display: "inline-flex", alignItems: "center", gap: 9, padding: "11px 26px", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "none", cursor: connecting ? "default" : "pointer", background: connecting ? "#6B7280" : GITHUB_BLACK, color: "#fff", boxShadow: "0 2px 10px rgba(31,35,40,0.25)", letterSpacing: "-0.01em" }}>
        <span style={{ color: "#fff", display: "flex" }}>{GITHUB_MARK}</span>
        GitHubに接続する{connecting && <BtnSpinner inFlex />}
      </button>

      <p style={{ fontSize: 11, color: "#A09790", marginTop: 14, textAlign: "center" as const, lineHeight: 1.7 }}>
        接続は組織につき1回だけです。プロジェクトが増えても、この操作をやり直す必要はありません。
      </p>
    </div>
  );
}

/** 8-1-E: GitHub 側でアンインストールされた */
function RevokedCard({ onReconnect, connecting }: { onReconnect: () => void; connecting: boolean }) {
  return (
    <div style={{ display: "flex", gap: 12, padding: "16px 18px", background: "#FEF2F2", border: "1px solid rgba(220,38,38,0.25)", borderRadius: 12 }}>
      <AlertTriangle style={{ width: 16, height: 16, color: "#DC2626", flexShrink: 0, marginTop: 2 }} />
      <div style={{ flex: 1 }}>
        <p style={{ fontSize: 13, fontWeight: 700, color: "#B91C1C", marginBottom: 5 }}>GitHub との接続が解除されています</p>
        <p style={{ fontSize: 12, color: "#B91C1C", lineHeight: 1.7 }}>
          GitHub 側で Dev Ticket App がアンインストールされたか、権限が取り消された可能性があります。
          再接続すると復旧します。プロジェクトとリポジトリの紐付けは保持されています。
        </p>
        <button onClick={onReconnect} disabled={connecting}
          style={{ marginTop: 10, padding: "8px 18px", fontSize: 12, fontWeight: 700, borderRadius: 9, border: "none", background: connecting ? "#9CA3AF" : GITHUB_BLACK, color: "#FFF", cursor: connecting ? "default" : "pointer" }}>
          再接続する{connecting && <BtnSpinner />}
        </button>
      </div>
    </div>
  );
}
