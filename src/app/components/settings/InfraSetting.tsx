// プロジェクトの設定の「インフラ」（KAIZEN202612-050）。
// 環境（ブランチ管理の親のブランチ）ごとに動いている場所を選び、保存した場所に合う設定だけを出す。
// GitHub から読み取った候補が1つに決まる環境は、開いたときにサーバーが自動でセットして保存する（KAIZEN202612-059）。
// 人が選んだ環境（未設定に戻した場合も含む）は、自動では上書きしない。
// 環境ごとの「データベース」と、リポジトリごとの SQL のフォルダは、Vercel に接続していなくても出す（KAIZEN202612-060）。
// 開いたとき・操作したときは、保存と読み直しがすべて終わるまでローディングを出す（KAIZEN202612-109。infraBusy.tsx）。
// 環境（dev・stg など）の追加・編集と、本番のブランチの変更も、ここで行う（KAIZEN202612-118。前はブランチ管理にあった）。
// 出すのはオーナー・管理者だけ。ダイアログは、ブランチ管理で使っていたもの（EnvAddDialog・EnvEditDialog・ProdChangeDialog）をそのまま使う。
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { EnvDbDialog, SqlFolderRow } from "@/app/components/branches/EnvDbDialog";
import { EnvAddDialog, EnvEditDialog } from "@/app/components/branches/EnvDialogs";
import { Code, SmallBtn } from "@/app/components/branches/parts";
import { ProdChangeDialog } from "@/app/components/branches/ProdChangeDialog";
import { SqlDoneDialog } from "@/app/components/branches/SqlDoneDialog";
import { useEnvDbWatch, useFlowState } from "@/app/components/branches/useFlowState";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { supabase } from "@/lib/supabase";
import { saveSqlEnv, type EnvDeployStart, type FlowEnvDb } from "@/app/lib/githubFlow";
import { fetchProjectRepos } from "@/app/lib/githubRepos";
import { fetchInfra, saveEnvPlace, type InfraDbTarget, type InfraState } from "@/app/lib/infra";
import { fetchVercelStatus, type VercelConnection } from "@/app/lib/vercel";
import { InfraBusyScope, useInfraBusy } from "./infraBusy";
import { InfraEnvRow } from "./InfraEnvRow";
import { useEnvDeploys } from "./useEnvDeploys";
import { ErrorNote, OrgWideNote, PanelHead, ReadOnlyNote } from "./parts";
import { Box, message } from "./VercelConnectForm";
import { VercelLink } from "./VercelLink";
import { VercelSetting } from "./VercelSetting";

export function InfraSetting({ projectId, orgId, reposVersion, onDirtyChange, onOpenGithub }: {
  projectId: string; orgId?: string | null;
  /** 「GitHub」の項目で保存するたびに変わる値（リポジトリを読み直す） */
  reposVersion: number;
  onDirtyChange?: (dirty: boolean) => void;
  onOpenGithub: () => void;
}) {
  const { userRole } = useAuth();
  const canEdit = userRole === "owner" || userRole === "admin";
  const [repos, setRepos] = useState<string[] | null>(null);
  const [reposError, setReposError] = useState("");
  /** DB の準備がまだ。今までの Vercel 連携の設定を出す */
  const [notReady, setNotReady] = useState(false);
  const [connections, setConnections] = useState<VercelConnection[] | null>(null);
  const [connectionsError, setConnectionsError] = useState("");
  const [dirtyRepos, setDirtyRepos] = useState<Record<string, boolean>>({});
  /**
   * リポジトリごとの読み直し。結びつけ・接続が変わったら、同じ接続を使うほかのリポジトリも読み直し、終わるまで待つ（KAIZEN202612-109）。
   * 前は version を進めるだけで終わり、結びつけの「保存しています」が先に消えてから、読み直しの結果で画面が変わっていた
   */
  const reloaders = useRef(new Map<string, () => Promise<void>>());
  const registerReload = useCallback((repo: string, fn: () => Promise<void>) => {
    reloaders.current.set(repo, fn);
    return () => { if (reloaders.current.get(repo) === fn) reloaders.current.delete(repo); };
  }, []);

  const loadRepos = useCallback(async () => {
    try {
      setRepos((await fetchProjectRepos(projectId)).map(r => r.repoFullName).filter(Boolean));
      setReposError("");
    } catch (e) {
      setReposError(message(e));
    }
  }, [projectId]);
  useEffect(() => { void loadRepos(); }, [loadRepos, reposVersion]);

  const loadConnections = useCallback(async () => {
    if (!canEdit) return;
    try {
      const s = await fetchVercelStatus(orgId);
      setConnections(s.ready ? s.connections ?? [] : []);
      setConnectionsError(s.ready ? "" : "Vercel 連携の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。");
    } catch (e) {
      setConnectionsError(message(e));
    }
  }, [canEdit, orgId]);
  useEffect(() => { void loadConnections(); }, [loadConnections]);

  const dirty = !!repos?.some(r => dirtyRepos[r]);
  useEffect(() => { if (!notReady) onDirtyChange?.(dirty); }, [dirty, notReady]); // eslint-disable-line react-hooks/exhaustive-deps
  const markDirty = useCallback((repo: string, v: boolean) => setDirtyRepos(m => (!!m[repo] === v ? m : { ...m, [repo]: v })), []);
  const onNotReady = useCallback(() => setNotReady(true), []);
  const onVercelChanged = useCallback(async () => {
    await loadConnections();
    await Promise.all([...reloaders.current.values()].map(fn => fn()));
  }, [loadConnections]);

  if (notReady) return <>
    <PanelHead title="インフラ" desc="Vercel で公開しているプロジェクトを、ブランチ管理とつなぎます"
      save="接続は［接続を確かめる］を押すと、結びつけは選ぶと、その場で保存します" />
    <OrgWideNote what="Vercel のキー" />
    <VercelSetting orgId={orgId} onDirtyChange={onDirtyChange} />
  </>;

  return <>
    <InfraBusyScope>
    <InfraLoads loading={!repos && !reposError} connecting={canEdit && !connections && !connectionsError} />
    <PanelHead title="インフラ" desc="環境（ブランチ）ごとに、動いている場所を GitHub から読み取ってセットします。場所に合う設定が出ます"
      save={canEdit ? "動いている場所は、選び直すとその場で保存します。URL とメモは、［保存する］を押すと保存します" : undefined} />
    <p data-infra-about="" style={{ fontSize: 12.5, color: "#374151", lineHeight: 1.8, background: "#F9F8F6", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "10px 14px", marginBottom: 14 }}>
      マージするだけなら、この設定は要りません。設定すると、マージのときに SQL を自動で流す・環境がつなぐ DB を切り替える・レンタルサーバーにファイルを送る、ができます。
    </p>
    {!canEdit && <ReadOnlyNote>インフラの設定を変えられるのは、オーナーと管理者だけです。</ReadOnlyNote>}
    {reposError && <ErrorNote>{reposError}</ErrorNote>}
    {!repos ? !reposError && <InlineLoading /> : !repos.length ? (
      <div data-infra-no-repo="">
        <Box tone="amber" title="先に、GitHub のリポジトリを登録してください">
          環境は、リポジトリのブランチ（dev・main など）から読み取ります。「GitHub」の項目で、このプロジェクトのリポジトリを登録してください。
          <div style={{ marginTop: 8 }}><SmallBtn onClick={onOpenGithub}>「GitHub」を開く</SmallBtn></div>
        </Box>
      </div>
    ) : (
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        {repos.map(repo => (
          <RepoInfra key={repo} projectId={projectId} orgId={orgId} repo={repo} canEdit={canEdit} registerReload={registerReload}
            connections={canEdit ? connections : undefined} connectionsError={connectionsError}
            onNotReady={onNotReady} onDirtyChange={markDirty} onVercelChanged={onVercelChanged} onOpenGithub={onOpenGithub} />
        ))}
      </div>
    )}
    </InfraBusyScope>
  </>;
}

/** リポジトリの一覧・Vercel の接続を読んでいる間、ローディングを出す（KAIZEN202612-109） */
function InfraLoads({ loading, connecting }: { loading: boolean; connecting: boolean }) {
  useInfraBusy(loading, "リポジトリを読み込んでいます");
  useInfraBusy(connecting, "Vercel の接続を読み込んでいます");
  return null;
}

function RepoInfra({ projectId, orgId, repo, canEdit, registerReload, connections, connectionsError, onNotReady, onDirtyChange, onVercelChanged, onOpenGithub }: {
  projectId: string; orgId?: string | null; repo: string; canEdit: boolean;
  /** このリポジトリの読み直しを、ほかの操作から呼べるようにする（終わるまで待てるように） */
  registerReload: (repo: string, fn: () => Promise<void>) => () => void;
  connections: VercelConnection[] | null | undefined; connectionsError: string;
  onNotReady: () => void; onDirtyChange: (repo: string, dirty: boolean) => void; onVercelChanged: () => Promise<void>; onOpenGithub: () => void;
}) {
  const [infra, setInfra] = useState<InfraState | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const turn = useRef(0);
  /** つなぐ DB のモーダルを開いている環境。branch が null なら、接続先の登録・編集だけ。register … その環境のための DB を登録する */
  const [dbOf, setDbOf] = useState<{ branch: string | null; register?: { branch: string; isProd: boolean } } | null>(null);
  /** どの SQL まで実行済みかを確かめている接続先（KAIZEN202612-060） */
  const [sqlOf, setSqlOf] = useState<InfraDbTarget | null>(null);
  const [dirtyEnvs, setDirtyEnvs] = useState<Record<string, boolean>>({});
  // 環境の追加・編集と本番のブランチの変更（KAIZEN202612-118）。ブランチの流れは、オーナー・管理者のときだけ読む
  const { toast } = useToast();
  const { flow, load: loadFlow } = useFlowState(projectId, canEdit ? repo : null);
  /** DB の準備がまだ（envSettings が null）なら、環境の入口を出さない（ブランチ管理と同じ） */
  const canEditEnvs = canEdit && !!flow?.envSettings;
  const canChangeProd = canEdit && !!flow?.vercel?.canChangeProd;
  const [envDialog, setEnvDialog] = useState<"add" | "edit" | null>(null);
  const [prodChange, setProdChange] = useState(false);
  const wbsOf = useTicketWbs(prodChange && flow ? Object.keys(flow.tickets) : null);
  // 環境の画面を Vercel に作らせたあとの進み具合（KAIZEN202612-119）。URL が取れたら、読み直さずに「Vercel から読み取り」の URL として出す
  const onDeployedUrl = useCallback((branch: string, url: string) => {
    setInfra(prev => prev && {
      ...prev, urls: { ...prev.urls, [branch]: url },
      vercel: prev.vercel && { ...prev.vercel, urls: { ...prev.vercel.urls, [branch]: url } },
    });
    toast(`${branch} の URL ができました`);
  }, [toast]);
  const deploys = useEnvDeploys(projectId, repo, onDeployedUrl);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    setLoading(true);
    try {
      const r = await fetchInfra(projectId, repo);
      if (mine !== turn.current) return;
      if (!r) { onNotReady(); return; }
      setInfra(r);
      setError("");
    } catch (e) {
      if (mine === turn.current) setError(message(e));
    } finally {
      if (mine === turn.current) setLoading(false);
    }
  }, [projectId, repo, onNotReady]);
  useEffect(() => { void load(); return () => { turn.current++; }; }, [load]);
  useEffect(() => registerReload(repo, load), [registerReload, repo, load]);
  // 初めて読むまでと、読み直している間（KAIZEN202612-109）
  useInfraBusy(loading || (!infra && !error), "GitHub と Vercel から読み直しています");

  const applyDb = useCallback((branch: string, db: FlowEnvDb | null) => {
    setInfra(prev => {
      if (!prev?.vercel?.dbs) return prev;
      const { [branch]: _, ...dbs } = prev.vercel.dbs;
      return { ...prev, vercel: { ...prev.vercel, dbs: db ? { ...dbs, [branch]: db } : dbs } };
    });
  }, []);
  useEnvDbWatch(projectId, repo, infra?.vercel?.dbs, applyDb);

  const dirty = !!infra?.parents.some(b => dirtyEnvs[b]);
  useEffect(() => { onDirtyChange(repo, dirty); }, [repo, dirty, onDirtyChange]);
  useEffect(() => () => onDirtyChange(repo, false), [repo, onDirtyChange]);

  const onVercel = infra?.parents.filter(b => infra.places[b].place === "vercel") ?? [];
  /** 環境を追加・編集した／本番のブランチを変えたあと。インフラの一覧とブランチの流れを、すぐ読み直す */
  const onFlowChanged = (m: string, started?: EnvDeployStart) => {
    toast(m);
    if (started) deploys.started(started);
    void load();
    void loadFlow({ fresh: true });
  };
  /** 「編集」を出す環境（main・production 以外で、環境として登録してあるもの） */
  const isEnv = (b: string) => canEditEnvs && !!flow?.envSettings?.some(e => e.name === b);
  const prodRowShown = !!infra && !!infra.prod.branch && infra.parents.includes(infra.prod.branch);

  return (
    <div data-infra-repo={repo} style={{ border: "1px solid rgba(26,23,20,0.12)", borderRadius: 12, background: "#FFF" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 14px", borderBottom: "1px solid rgba(26,23,20,0.08)", background: "#F9F8F6", borderRadius: "12px 12px 0 0" }}>
        <p style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: "#1A1714", wordBreak: "break-all" }}>{repo}</p>
        <SmallBtn onClick={() => void load()} disabled={loading} title="GitHub と Vercel から読み直します">
          <RefreshCw className={loading ? "animate-spin" : undefined} style={{ width: 11, height: 11 }} />読み直す
        </SmallBtn>
        {canEditEnvs && <SmallBtn onClick={() => setEnvDialog("add")} title="dev・stg などの環境を追加します（GitHub にブランチを作ります）">＋ 環境を追加</SmallBtn>}
      </div>
      <div style={{ padding: "0 14px 6px" }}>
        {error && (
          <div style={{ margin: "12px 0" }}><Box tone="red" title={infra ? "読み直せませんでした。前に読んだ内容を出しています" : "環境を読めませんでした"}>
            {error}{!infra && <div style={{ marginTop: 8 }}><SmallBtn onClick={onOpenGithub}>「GitHub」の設定を確かめる</SmallBtn></div>}
          </Box></div>
        )}
        {!infra ? !error && <div style={{ padding: "14px 0" }}><InlineLoading /></div> : <>
          {!infra.parents.length && <p style={{ fontSize: 12, color: "#6B6458", padding: "12px 0" }}>環境になるブランチ（dev・stg・main・production）が、GitHub にありません。</p>}
          {infra.hintsDenied && infra.parents.some(b => !infra.places[b].place) && (
            <p data-hints-denied="" style={{ fontSize: 12, color: "#92400E", paddingTop: 12, lineHeight: 1.7 }}>
              GitHub の権限（Deployments: Read）が無いので、デプロイの記録から動いている場所を読み取れません。動いている場所は、手で選べます。
            </p>
          )}
          {canChangeProd && !prodRowShown && (
            <div data-infra-prod-line="" style={{ display: "flex", alignItems: "center", gap: 8, paddingTop: 12, fontSize: 12.5, color: "#1A1714" }}>
              本番のブランチ：{infra.prod.branch ? <Code>{infra.prod.branch}</Code> : <span style={{ color: "#B91C1C" }}>分かりません</span>}
              <SmallBtn onClick={() => setProdChange(true)} title="本番に出すブランチを選びます（Vercel の設定を変えます）">変更する</SmallBtn>
            </div>
          )}
          {infra.parents.map((b, i) => (
            <InfraEnvRow key={b} projectId={projectId} infra={infra} branch={b} canEdit={canEdit} first={i === 0}
              onEditEnv={isEnv(b) ? () => setEnvDialog("edit") : undefined}
              onChangeProd={canChangeProd && b === infra.prod.branch ? () => setProdChange(true) : undefined}
              deploy={deploys.views[b]} onMakeUrl={canEdit ? () => void deploys.make(b) : undefined}
              onPlaces={places => setInfra(prev => prev && { ...prev, places, inherited: false })} onReload={load}
              onUrls={next => setInfra(prev => prev && { ...prev, urls: next.urls, envUrls: next.envUrls })}
              onChooseDb={() => setDbOf({ branch: b })} onManageDbs={() => setDbOf({ branch: null })}
              onSqlProd={targetId => setInfra(prev => (prev?.vercel?.sqlProd ? { ...prev, vercel: { ...prev.vercel, sqlProd: { ...prev.vercel.sqlProd, targetId } } } : prev))}
              onRegisterDb={() => setDbOf({ branch: null, register: { branch: b, isProd: b === infra.prod.branch || b === infra.prod.live } })} onConfirmDb={setSqlOf}
              onDirtyChange={v => setDirtyEnvs(m => (!!m[b] === v ? m : { ...m, [b]: v }))} />
          ))}
          {infra.db && infra.parents.length > 0 && (
            <div data-infra-sql-folder="" style={{ borderTop: "1px solid rgba(26,23,20,0.10)", padding: "12px 0" }}>
              {canEdit
                ? <SqlFolderRow projectId={projectId} repo={repo} folder={infra.db.folder} disabled={false} onSaved={() => void load()} />
                : <p style={{ fontSize: 11.5, color: "#6B6458" }}>SQL のフォルダ：<Code>{infra.db.folder}</Code>（直下の .sql のファイル）</p>}
            </div>
          )}
          {onVercel.length > 0 && (
            <div style={{ borderTop: "1px solid rgba(26,23,20,0.10)", padding: "14px 0 10px" }}>
              <VercelLink orgId={orgId} infra={infra} connections={connections} connectionsError={connectionsError} envs={onVercel} onReload={onVercelChanged}
                // 前からある結びつけで「Vercel」としているだけのときは、外すと「未設定」に戻ってしまう。先に、今の場所を保存しておく
                onBeforeUnlink={async () => {
                  if (!infra.inherited) return;
                  const now = infra.places[onVercel[0]];
                  await saveEnvPlace({ projectId, repo, branch: onVercel[0], ...now, before: now });
                }} />
            </div>
          )}
        </>}
      </div>
      {dbOf && infra && (infra.vercel?.dbs || infra.db) && (
        <EnvDbDialog projectId={projectId} repo={repo} branch={dbOf.branch} kindReady={!!infra.db} register={dbOf.register}
          flow={{ parents: infra.parents, prod: infra.prod, vercel: infra.vercel, places: Object.fromEntries(infra.parents.map(b => [b, infra.places[b].place])) }}
          onRegistered={async id => { if (dbOf.register) await saveSqlEnv({ projectId, repo, branch: dbOf.register.branch, targetId: id, auto: false }); }}
          onClose={() => setDbOf(null)} onChanged={applyDb} onTargetsChanged={() => void load()} />
      )}
      {sqlOf && (
        <SqlDoneDialog projectId={projectId} repo={repo} targetId={sqlOf.id} name={sqlOf.name}
          onClose={() => setSqlOf(null)} onSaved={() => { setSqlOf(null); void load(); }} />
      )}
      {/* 設定のモーダル（重なり 300）の上に出る（ダイアログは 320） */}
      {envDialog && canEditEnvs && flow && (() => {
        const Dialog = envDialog === "add" ? EnvAddDialog : EnvEditDialog;
        return <Dialog projectId={projectId} repo={repo} flow={flow} onClose={() => setEnvDialog(null)} onSaved={onFlowChanged} />;
      })()}
      {prodChange && canChangeProd && flow && (
        <ProdChangeDialog projectId={projectId} repo={repo} flow={flow} wbsOf={wbsOf} onClose={() => setProdChange(false)} onChanged={onFlowChanged} />
      )}
    </div>
  );
}

/**
 * チケットの id から WBS を引く（本番のブランチを変えるダイアログの「新しく本番に入る」チケットの番号用。KAIZEN202612-118）。
 * ブランチ管理はスプリントのチケットを持っているが、設定の画面は持っていないので、開いたときに読む
 */
function useTicketWbs(ids: string[] | null) {
  const [map, setMap] = useState<Record<string, string>>({});
  const key = ids?.join(",") ?? "";
  useEffect(() => {
    if (!key || !supabase) return;
    let alive = true;
    void (async () => {
      const list = key.split(",");
      const out: Record<string, string> = {};
      for (let i = 0; i < list.length; i += 200) {
        const { data } = await supabase!.from("sprint_tickets").select("id, wbs").in("id", list.slice(i, i + 200));
        for (const r of data ?? []) if (r.wbs) out[String(r.id)] = String(r.wbs);
      }
      if (alive) setMap(out);
    })();
    return () => { alive = false; };
  }, [key]);
  return useCallback((list: string[]) => list.map(id => map[id]).filter((w): w is string => !!w), [map]);
}
