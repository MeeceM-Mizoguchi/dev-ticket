// インフラで「Vercel」を選んだ環境の、つなぎ先（接続と Vercel のプロジェクト）。リポジトリごとに1つ（KAIZEN202612-050）。
// 結びつけ・プロジェクトの一覧・保護の状態を読み書きしている間は、ローディングのモーダルを出す（KAIZEN202612-109。infraBusy.tsx）。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { SmallBtn } from "@/app/components/branches/parts";
import { useToast } from "@/app/contexts/ToastContext";
import type { InfraState, VercelAuto } from "@/app/lib/infra";
import {
  fetchVercelProjects, fetchVercelProtection, linkVercel, setVercelProtection, STANDARD_PROTECTION, VERCEL_STATE_TEXT,
  type VercelConnection, type VercelProject, type VercelProtection,
} from "@/app/lib/vercel";
import { useInfraBusy } from "./infraBusy";
import { Box, day, message } from "./VercelConnectForm";
import { connectionLabel, expiresSoon, VercelConnectDialog, VercelConnectionsDialog } from "./VercelConnections";

const NEW = "__new";
const NONE = "__none";
const label = { fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 6 } as const;

export function VercelLink({ orgId, infra, connections, connectionsError, envs, onBeforeUnlink, onReload }: {
  orgId?: string | null; infra: InfraState;
  /** まだ読めていなければ null。オーナー・管理者でなければ undefined（変えられない） */
  connections: VercelConnection[] | null | undefined; connectionsError: string;
  /** Vercel で動いている環境 */
  envs: string[];
  /** 結びつけを外す直前にしておくこと */
  onBeforeUnlink: () => Promise<void>;
  /** 接続・結びつけが変わった */
  onReload: () => Promise<void>;
}) {
  const { toast } = useToast();
  const { repo, vercel } = infra;
  const [picked, setPicked] = useState<string | null>(null);
  const [projects, setProjects] = useState<{ id: string; list: VercelProject[] } | null>(null);
  const [projectsError, setProjectsError] = useState("");
  const [linkError, setLinkError] = useState("");
  const [linking, setLinking] = useState(false);
  const linkingRef = useRef(false); // BUG-05
  const [dialog, setDialog] = useState<"new" | "manage" | "replace" | null>(null);
  const [asking, setAsking] = useState<{ id: string; name: string } | null>(null);

  const list = connections ?? [];
  // 選んでいなければ、今の結びつけの接続。結びつけが無ければ、接続が1つだけでも選ばない（ほかのプロジェクトの設定に見えるため。KAIZEN202612-068）。
  // 接続を複数持てるようにする前の結びつけ（接続の ID が無い）は、接続が1つだけならそれ（サーバーの connectionFor と同じ）
  const currentId = (picked && list.some(c => c.id === picked) ? picked : null)
    || vercel?.connectionId || (vercel && list.length === 1 ? list[0].id : "");
  const conn = list.find(c => c.id === currentId) ?? null;
  const usable = conn?.state === "ok";
  const stamp = conn ? `${conn.id} ${conn.connectedAt} ${conn.state}` : "";

  useEffect(() => {
    if (!usable) { setProjects(null); return; }
    let alive = true;
    setProjectsError("");
    fetchVercelProjects(orgId, currentId)
      .then(r => { if (alive) setProjects({ id: currentId, list: r }); })
      .catch(e => {
        if (!alive) return;
        setProjects(null);
        setProjectsError(message(e));
        // キーが使えなくなっていれば、その状態に表示を変える
        void onReload();
      });
    return () => { alive = false; };
  }, [orgId, stamp]); // eslint-disable-line react-hooks/exhaustive-deps

  // 結びつけの保存と、そのあとの読み直し（リポジトリのインフラ・Vercel の接続）が終わるまで。プロジェクトの一覧を読んでいる間も
  useInfraBusy(linking, "Vercel の結びつけを保存して、読み直しています");
  useInfraBusy(usable && projects?.id !== currentId && !projectsError, "Vercel のプロジェクトを読み込んでいます");

  const shared = infra.sharedWith.length > 0 ? `同じリポジトリを使う「${infra.sharedWith.join("」「")}」にも効きます。` : "";

  if (connections === undefined) {
    return (
      <div data-vercel-link={repo} style={{ fontSize: 12, color: "#374151", lineHeight: 1.8 }}>
        <p style={{ ...label, marginBottom: 2 }}>Vercel のつなぎ先</p>
        {vercel ? <p>Vercel のプロジェクト：{vercel.projectName}</p> : <p style={{ color: "#6B6458" }}>まだ結びつけていません。</p>}
        {vercel && vercel.state !== "ok" && <p style={{ color: "#B91C1C" }}>{VERCEL_STATE_TEXT[vercel.state]}つなぎ直しは、オーナーか管理者に依頼してください。</p>}
        {vercel?.state === "ok" && vercel.protected != null && (
          <p data-vercel-protection-text={vercel.protected ? "on" : "off"}>
            {vercel.protected
              ? "dev・stg などの URL：開くと Vercel のログインを求められます（オーナー・管理者が、ここで外せます）。"
              : "dev・stg などの URL：Vercel にログインしなくても、誰でも見られます。"}
          </p>
        )}
      </div>
    );
  }

  const link = async (projectId: string) => {
    if (linkingRef.current) return;
    linkingRef.current = true;
    setLinking(true);
    setLinkError("");
    try {
      if (!projectId) await onBeforeUnlink();
      const r = await linkVercel(orgId, { repo, vercelProjectId: projectId, connectionId: projectId ? currentId : undefined });
      toast(r.vercelProjectId ? `${repo} を Vercel の「${r.vercelProjectName}」に結びつけました` : `${repo} の結びつけを外しました`);
      await onReload();
      // 外したあとも、同じ接続のまま選び直せるようにしておく
      setPicked(projectId ? null : currentId);
    } catch (e) {
      setLinkError(message(e));
      await onReload();
    } finally {
      linkingRef.current = false;
      setLinking(false);
    }
  };

  const linkedHere = !!vercel && vercel.connectionId === currentId;
  const ready = projects?.id === currentId ? projects.list : null;
  const found = (ready ?? []).filter(p => p.repo?.toLowerCase() === repo.toLowerCase());
  const gone = linkedHere && !!ready && !found.some(p => p.id === vercel!.projectId);
  const value = linkedHere ? vercel!.projectId : NONE;
  const projectOptions = [
    { value: NONE, label: linkedHere ? "結びつけを外す" : "使うプロジェクトを選んでください", disabled: !linkedHere },
    ...(gone || (linkedHere && !ready) ? [{ value: vercel!.projectId, label: `${vercel!.projectName}${gone ? "（Vercel で見つかりません）" : ""}` }] : []),
    ...found.map(p => ({ value: p.id, label: p.name })),
  ];
  const choose = (v: string) => {
    if (v === value) return;
    const next = { id: v === NONE ? "" : v, name: found.find(p => p.id === v)?.name ?? "" };
    if (vercel) setAsking(next); else void link(next.id);
  };
  const hasDb = Object.values(vercel?.dbs ?? {}).some(d => d.targetId);
  const askText = asking ? [
    asking.id
      ? `${repo} の結びつけを、「${vercel?.projectName}」から${conn && !linkedHere ? `「${connectionLabel(conn)}」の` : ""}「${asking.name}」に変えます。`
      : `${repo} と、Vercel の「${vercel?.projectName}」の結びつけを外します。本番のブランチと URL は、GitHub のデプロイの記録から出すようになります。`,
    shared,
    hasDb && asking.id && asking.id !== vercel?.projectId ? `環境ごとに選んだ「つなぐ DB」は、選び直しになります（「${vercel?.projectName}」に設定した環境変数は、Vercel に残ります）。` : "",
    "Vercel の設定は変わりません。",
  ].filter(Boolean).join("\n") : "";

  return (
    <div data-vercel-link={repo} style={{ fontSize: 12, color: "#374151", lineHeight: 1.8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginBottom: 6 }}>
        <p style={{ flex: "1 1 200px", fontSize: 13, fontWeight: 700, color: "#1A1714" }}>
          Vercel のつなぎ先{envs.length > 1 && <span style={{ fontSize: 11.5, fontWeight: 400, color: "#6B6458" }}>（{envs.join("・")} で共通）</span>}
        </p>
        {list.length > 0 && <SmallBtn onClick={() => setDialog("manage")} disabled={linking}>接続を管理</SmallBtn>}
      </div>
      <p style={{ color: "#6B6458", marginBottom: 8 }}>結びつけは、リポジトリごとに1つです。{shared}プロジェクトを選ぶと、すぐに保存します。</p>

      {!connections ? (connectionsError ? <Box tone="red" title="Vercel の接続を読めませんでした">{connectionsError}</Box> : <InlineLoading />)
        : connectionsError && !list.length ? <Box tone="amber">{connectionsError}</Box>
          : !list.length ? (
            <div>
              <p style={{ marginBottom: 8 }}>登録した Vercel の接続がありません。Vercel のキーを貼って、接続してください。</p>
              <BtnPrimary onClick={() => setDialog("new")}>Vercel に接続する</BtnPrimary>
            </div>
          ) : (
            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))", gap: 14, pointerEvents: linking ? "none" : undefined, opacity: linking ? 0.5 : 1 }}>
              <div data-vercel-pick="connection" style={{ minWidth: 0 }}>
                <p style={label}>接続</p>
                <CustomSelect value={currentId} placeholder="使う接続を選んでください"
                  onChange={v => { if (v === NEW) setDialog("new"); else { setPicked(v); setLinkError(""); } }}
                  options={[...list.map(c => ({ value: c.id, label: `${connectionLabel(c)}${c.state !== "ok" ? "（つなぎ直しが必要）" : ""}` })), { value: NEW, label: "＋ 新しく接続する" }]} />
              </div>
              <div data-vercel-pick="project" style={{ minWidth: 0 }}>
                <p style={label}>Vercel のプロジェクト</p>
                {!conn ? <p style={{ color: "#6B6458" }}>先に、接続を選んでください。</p>
                  : usable && !ready && !projectsError ? <InlineLoading />
                    : found.length || linkedHere ? <CustomSelect value={value} options={projectOptions} onChange={choose} />
                      : usable && !projectsError && <p style={{ color: "#92400E" }}>この接続には、{repo} につながる Vercel のプロジェクトがありません。別の接続を選ぶか、キーの範囲に入っているかを確かめてください。</p>}
              </div>
            </div>
          )}
      {linkedHere && usable && !gone && !linking && (
        <ProtectionSetting key={`${repo} ${vercel!.projectId} ${stamp}`} orgId={orgId} repo={repo} projectName={vercel!.projectName} shared={shared} />
      )}
      {connections && list.length > 0 && <AutoNote auto={infra.vercelAuto} linked={!!vercel} list={list} picked={currentId}
        onPick={id => { setPicked(id); setLinkError(""); }} onNew={() => setDialog("new")} />}
      {conn && conn.state !== "ok" && (
        <div style={{ marginTop: 10 }}><Box tone="red" title="つなぎ直してください">
          {VERCEL_STATE_TEXT[conn.state]}結びつけは残っています。<div style={{ marginTop: 6 }}><SmallBtn onClick={() => setDialog("replace")}>新しいキーを貼る</SmallBtn></div>
        </Box></div>
      )}
      {conn && expiresSoon(conn) && (
        <div style={{ marginTop: 10 }}><Box tone="amber" title="キーの期限が近づいています">
          {day(conn.expiresAt!)} に切れます。<div style={{ marginTop: 6 }}><SmallBtn onClick={() => setDialog("replace")}>キーを入れ替える</SmallBtn></div>
        </Box></div>
      )}
      {usable && projectsError && <div style={{ marginTop: 10 }}><Box tone="red" title="Vercel のプロジェクトを読めませんでした">{projectsError}</Box></div>}
      {linkError && <div style={{ marginTop: 10 }}><Box tone="red" title="結びつけを変えられませんでした">{linkError}</Box></div>}

      {(dialog === "new" || dialog === "replace") && (
        <VercelConnectDialog orgId={orgId} connection={dialog === "replace" && conn ? conn : undefined} onClose={() => setDialog(null)}
          onConnected={async r => {
            toast(`Vercel につながりました（読めるプロジェクトは ${r.projects}件）`);
            await onReload();
            if (dialog === "new" && r.connectionId) setPicked(r.connectionId);
          }} />
      )}
      {dialog === "manage" && <VercelConnectionsDialog orgId={orgId} connections={list} onClose={() => setDialog(null)} onChanged={onReload} />}
      {asking && (
        <ConfirmDialog title={asking.id ? "Vercel の結びつけを変える" : "Vercel の結びつけを外す"} confirmLabel={asking.id ? "変える" : "外す"} hasWarningText={false} zIndex={320}
          // 確認を閉じてから保存を始める（ローディングのモーダルの裏に、確認を開いたままにしない。KAIZEN202612-109）
          message={askText} onConfirm={() => { const id = asking.id; setAsking(null); void link(id); }} onClose={() => setAsking(null)} />
      )}
    </div>
  );
}

/** 保護の範囲（Vercel の deploymentType）の呼び名 */
const PROTECTION_LABEL: Record<string, string> = {
  all: "All Deployments（本番も含めて、すべてを保護）",
  preview: "Only Preview Deployments（プレビューだけを保護）",
  prod_deployment_urls_and_all_previews: "Standard Protection（旧来の形：本番のデプロイの URL とプレビューを保護）",
  [STANDARD_PROTECTION]: "Standard Protection（本番のドメイン以外を保護）",
};

/**
 * dev・stg などの URL を、Vercel にログインしなくても誰でも見られるようにするチェック（KAIZEN202612-087）。
 * 状態は DB に保存せず、開くたびに Vercel から読む（ssoProtection が null なら、付いた状態）。オーナー・管理者にだけ出す
 */
function ProtectionSetting({ orgId, repo, projectName, shared }: { orgId?: string | null; repo: string; projectName: string; shared: string }) {
  const { toast } = useToast();
  const [state, setState] = useState<{ value: VercelProtection } | { error: string } | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // BUG-05
  const [asking, setAsking] = useState(false);
  // 読んでいる間・変えている間は、ローディングのモーダルを出す（KAIZEN202612-109）
  useInfraBusy(!state || busy, busy ? "Vercel の設定を変えています" : "Vercel の保護の設定を読み込んでいます");

  useEffect(() => {
    let alive = true;
    fetchVercelProtection(orgId, repo)
      .then(v => { if (alive) setState({ value: v }); })
      .catch(e => { if (alive) setState({ error: message(e) }); });
    return () => { alive = false; };
  }, [orgId, repo]);

  const change = async (open: boolean) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const v = await setVercelProtection(orgId, { repo, open });
      setState({ value: v });
      toast(open ? "dev・stg などの URL を、Vercel にログインしなくても見られるようにしました" : "dev・stg などの URL を開くと、Vercel のログインを求めるように戻しました");
    } catch (e) {
      setError(message(e));
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const wrap = (node: ReactNode) => <div data-vercel-protection={repo} style={{ marginTop: 14, paddingTop: 12, borderTop: "1px solid #EFEBE6" }}>{node}</div>;
  if (!state) return wrap(<InlineLoading label="Vercel の保護の設定を読んでいます" size={12} />);
  if ("error" in state) return wrap(<Box tone="red" title="Vercel の保護の設定を読めませんでした">{state.error}</Box>);
  const { value } = state;
  const open = !value.sso;
  const other = value.sso && value.deploymentType !== STANDARD_PROTECTION;
  const askText = [
    "URL を知っていれば誰でも、このプロジェクトのプレビュー（dev・stg・作業用のブランチすべて）を開けるようになります。",
    `Vercel の「${projectName}」の設定を変えます。同じ Vercel のプロジェクトを使う、ほかのリポジトリ・プロジェクトにも効きます。${shared}`,
    other
      ? value.deploymentType === "all"
        ? "今は、本番も含めてすべてのデプロイを保護しています（All Deployments）。外すと、本番の保護も外れます。あとでチェックを外しても、元の All Deployments には戻らず、Standard Protection（本番のドメイン以外を保護）になります。"
        : `今の保護の範囲は ${value.deploymentType ? PROTECTION_LABEL[value.deploymentType] ?? value.deploymentType : "分かりません"} です。あとでチェックを外すと、Standard Protection（本番のドメイン以外を保護）になります。`
      : "",
  ].filter(Boolean).join("\n");

  return wrap(<>
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <label style={{ display: "flex", alignItems: "center", gap: 8, width: "fit-content", fontSize: 12.5, fontWeight: 600, color: "#1A1714", cursor: busy ? "progress" : "pointer", opacity: busy ? 0.55 : 1 }}>
        <input type="checkbox" checked={open} disabled={busy}
          onChange={e => { if (e.target.checked) setAsking(true); else void change(false); }}
          style={{ width: 15, height: 15, accentColor: "#15803D", cursor: "inherit" }} />
        dev・stg などの URL を、Vercel にログインしなくても誰でも見られるようにする
      </label>
    </div>
    <p style={{ color: "#6B6458", marginTop: 2 }}>
      {open
        ? "今は、URL を知っていれば誰でも、dev・stg などのプレビューを開けます。チェックを外すと、Vercel のログイン（Standard Protection）を求めるように戻します。"
        : `今は、dev・stg などの URL を開くと、Vercel のログインを求められます（${value.deploymentType ? PROTECTION_LABEL[value.deploymentType] ?? value.deploymentType : "Vercel Authentication"}）。Vercel のチームのメンバーでない人は開けません。`}
    </p>
    {value.password && (
      <div style={{ marginTop: 8 }}><Box tone="amber" title="パスワードでの保護もかかっています">
        このプロジェクトには、パスワードでの保護（Password Protection）もかかっています。チェックを付けても、URL を開くとパスワードを求められます。パスワードでの保護は、このチェックでは変えません。Vercel の画面（Settings ＞ Deployment Protection）で変えてください。
      </Box></div>
    )}
    {error && <div style={{ marginTop: 8 }}><Box tone="red" title="保護の設定を変えられませんでした">{error}</Box></div>}
    {asking && (
      <ConfirmDialog title="Vercel の保護を外す" confirmLabel="外す" confirmColor="#D97706" hasWarningText={false} zIndex={320}
        message={askText} onConfirm={() => { setAsking(false); void change(true); }} onClose={() => setAsking(false)} />
    )}
  </>);
}

/**
 * GitHub のデプロイの記録から Vercel のプロジェクトを探した結果の案内（KAIZEN202612-068）。
 * 自動で結びつけたときは根拠を、結びつけられなかったときは、次にすることを出す
 */
function AutoNote({ auto, linked, list, picked, onPick, onNew }: {
  auto: VercelAuto | null | undefined; linked: boolean; list: VercelConnection[]; picked: string;
  onPick: (connectionId: string) => void; onNew: () => void;
}) {
  if (!auto) return null;
  const where = auto.projectName
    ? `Vercel の${auto.teamName ? `「${auto.teamName}」の` : ""}「${auto.projectName}」`
    : "Vercel";
  const wrap = (node: ReactNode) => <div data-vercel-auto={auto.state} style={{ marginTop: 10 }}>{node}</div>;
  if (auto.state === "linked") return linked ? wrap(<Box tone="green">{auto.basis}（{where}）</Box>) : null;
  if (linked) return null;
  if (auto.state === "many") {
    return wrap(
      <Box tone="amber" title="使う接続を選んでください">
        本番は {where} で動いています（GitHub のデプロイの記録）。このプロジェクトを読める接続が {auto.candidates.length}つあるので、自動では結びつけていません。
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }}>
          {auto.candidates.map(c => {
            const conn = list.find(x => x.id === c.connectionId);
            return conn && (
              <SmallBtn key={c.connectionId} onClick={() => onPick(c.connectionId)} disabled={picked === c.connectionId}>
                {connectionLabel(conn)}{c.projectName ? `（${c.projectName}）` : ""}
              </SmallBtn>
            );
          })}
        </div>
      </Box>,
    );
  }
  if (auto.state === "none") {
    return wrap(
      <Box tone="amber" title="今の接続では、本番の Vercel のプロジェクトを読めません">
        本番は {where} で動いています（GitHub のデプロイの記録）。今の接続のキーでは、このプロジェクトを読めません。読めるキーを［＋ 新しく接続する］で貼ってください。
        <div style={{ marginTop: 6 }}><SmallBtn onClick={onNew}>＋ 新しく接続する</SmallBtn></div>
      </Box>,
    );
  }
  return wrap(
    <Box tone="amber" title="自動では結びつけていません">
      GitHub のデプロイの記録にある本番の {where} は、Vercel の設定でこのリポジトリにつながっていません。使うプロジェクトを選んでください。
    </Box>,
  );
}
