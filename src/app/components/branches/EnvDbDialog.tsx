// 環境がつなぐ DB を、登録した接続先から選ぶモーダル（ENHA2-063-5）。オーナー・管理者だけが開ける。
// 接続先の登録・編集も同じモーダルの中で行う。登録した値は、画面に二度と出さない（サーバーが返さない）。
// プロジェクトの設定の「インフラ」の「データベース」からも開く（KAIZEN202612-060）。Vercel に接続していないときは、
// 環境変数の欄を出さず、SQL を流すための接続文字列だけで登録できる。
// 種類が「AWS（RDS・Aurora）」のときは、つなぎ方を「AWS の中の中継役を通す」「直接つなぐ」から選べる（KAIZEN202612-061。手順は RelaySetup.tsx）。
// 接続先の登録では、種類ごとに番号つきの手順と開くボタンを出し、接続の情報を項目ごとの欄で入れる（KAIZEN202612-062）。
import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronRight, Copy, ExternalLink, Plus, X } from "lucide-react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { StepProgressPanel, type StepState } from "@/app/components/shared/StepProgress";
import {
  changeFlowEnvDb, checkDbSql, DB_KIND_LABEL, deleteDbTarget, fetchDbTargets, isOnVercel, saveDbTarget, saveSqlFolder, type DbKind, type FlowDbTarget, type FlowEnvDb, type FlowRelay, type FlowState,
} from "@/app/lib/githubFlow";
import { relayFormOf, type RelayForm } from "@/app/lib/relayInput";
import { RelaySetup } from "./RelaySetup";
import {
  AWS_DEFAULT, awsTouched, buildAwsUrl, buildSupabaseUrl, DB_KIND_GUIDE, DB_KINDS, sqlUrlProblem, supabaseTouched, type AwsInput, type BuiltUrl, type SupabaseInput,
} from "@/app/lib/dbKind";
import { Step } from "@/app/components/settings/VercelConnectForm";
import { useToast } from "@/app/contexts/ToastContext";
import { copyText } from "@/lib/clipboard";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { useEnvDbSql } from "./EnvDbSql";
import { sqlStep, StageResult } from "./MergeSql";
import { C, Chip, Code, LinkBtn, MONO, Notice, PrimaryBtn, SmallBtn } from "./parts";
import { dayTime, SqlDoneDialog } from "./SqlDoneDialog";

/** プルダウンの「Vercel の設定のまま」 */
const KEEP = "keep";
const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";

/** 名前だけでは本番の DB と分からないものに、印を付ける */
export const needsProdMark = (t: { name: string | null; isProduction: boolean }) => t.isProduction && !t.name?.includes("本番");

/** 環境につないでいる DB の接続先と、切り替えの進み具合 */
export function EnvDbLine({ branch, db, onChange }: { branch: string; db?: FlowEnvDb; onChange?: () => void }) {
  const busy = db?.state === "applying" || db?.state === "deploying";
  return (
    <div data-env-db={branch} style={{ marginBottom: 6, fontSize: 11.5, color: C.sub }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span>DB：<span style={{ color: db?.name ? C.text : C.sub, fontWeight: db?.name ? 600 : 400, wordBreak: "break-word" }}>{db?.name ?? "Vercel の設定のまま"}</span></span>
        {db && needsProdMark(db) && <Chip tone="amber">本番の DB</Chip>}
        {busy && <Chip tone="blue">デプロイし直しています</Chip>}
        {db?.state === "failed" && <Chip tone="amber">切り替えに失敗</Chip>}
        {db?.stale && db.state === "ready" && <Chip tone="amber">登録した値が変わりました</Chip>}
        {onChange && <SmallBtn onClick={onChange} title={`${branch} がつなぐ DB を選びます`}>DB を選ぶ</SmallBtn>}
      </div>
      {db?.state === "failed" && db.message && <p style={{ color: C.amber, lineHeight: 1.6, marginTop: 4, wordBreak: "break-word" }}>{db.message}</p>}
    </div>
  );
}

interface VarRow { key: number; name: string; value: string; saved: boolean }

export function EnvDbDialog({ projectId, repo, flow, branch, onClose, onChanged, onTargetsChanged, kindReady = false, register, onRegistered }: {
  projectId: string; repo: string; flow: Pick<FlowState, "parents" | "prod" | "vercel" | "places">;
  /** つなぐ DB を選ぶ環境。null なら、接続先の登録・編集だけ（本番では、つなぐ DB を選べないため） */
  branch: string | null;
  onClose: () => void;
  onChanged: (branch: string, db: FlowEnvDb | null) => void;
  /** 接続先の名前・値が変わった（ほかの環境の表示も読み直す） */
  onTargetsChanged: () => void;
  /** DB の種類を選べるか（データベースの更新が済んでいるか。KAIZEN202612-060） */
  kindReady?: boolean;
  /** 開いてすぐ、この環境のための接続先を登録する。登録して確かめ終わったら（やめたら）閉じる（KAIZEN202612-060） */
  register?: { branch: string; isProd: boolean };
  /** register で新しく登録した接続先を、その環境の SQL を流す DB にする */
  onRegistered?: (id: string) => Promise<void>;
}) {
  const db = branch === null ? undefined : flow.vercel?.dbs?.[branch];
  const [targets, setTargets] = useState<FlowDbTarget[] | null>(null);
  const [sqlFolder, setSqlFolder] = useState<string>();
  /** 中継役を通す準備（データベースの更新）が済んでいるか（KAIZEN202612-061） */
  const [relayReady, setRelayReady] = useState(false);
  /** 実行済みの SQL を見ている接続先 */
  const [sqlOf, setSqlOf] = useState<FlowDbTarget | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [choice, setChoice] = useState(db?.targetId ?? KEEP);
  const [confirmed, setConfirmed] = useState(false);
  /** 上書きになる、Vercel の画面で設定した変数 */
  const [overwrite, setOverwrite] = useState<string[] | null>(null);
  const [overwriteOk, setOverwriteOk] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // BUG-05
  /** このモーダルで切り替えを実行した（進み具合を出す） */
  const [started, setStarted] = useState(false);
  const [form, setForm] = useState<"new" | FlowDbTarget | null>(register ? "new" : null);
  /** register で開いて、まだ途中。終わったら（やめたら）閉じる。環境に結びつけられなかったときは、閉じずに一覧とエラーを出す */
  const [oneShot, setOneShot] = useState(!!register);
  const [deleting, setDeleting] = useState<FlowDbTarget | null>(null);

  useEffect(() => {
    let alive = true;
    fetchDbTargets({ projectId, repo })
      .then(r => { if (alive) { setTargets(r.targets); setSqlFolder(r.sqlFolder); setRelayReady(!!r.relayReady); } })
      .catch(e => { if (alive) setLoadError(messageOf(e)); });
    return () => { alive = false; };
  }, [projectId, repo]);

  const select = (v: string) => { setChoice(v); setConfirmed(false); setOverwrite(null); setOverwriteOk(false); setError(null); };
  /** what … 押したボタン。そのボタンにだけぐるぐるを出す（KAIZEN202612-069。「切り替える」は apply のときだけ） */
  const [running, setRunning] = useState<string | null>(null);
  const run = async (fn: () => Promise<void>, what = "apply") => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setRunning(what);
    setError(null);
    try { await fn(); } catch (e) { setError(messageOf(e)); } finally { busyRef.current = false; setBusy(false); setRunning(null); }
  };

  const target = targets?.find(t => t.id === choice) ?? null;
  const deploying = db?.state === "applying" || db?.state === "deploying";
  const same = choice === (db?.targetId ?? KEEP) && !(db && (db.state === "failed" || db.stale));
  const canRun = !!targets && !same && !deploying && (!target?.isProduction || confirmed) && (!overwrite || overwriteOk);

  // 同じ DB のままのとき・SQL を流す準備（データベースの更新）がまだのときは、差を調べない
  const sql = useEnvDbSql({
    projectId, repo, branch: branch ?? "", targetId: target?.id ?? "", db, disabled: busy,
    active: branch !== null && !!targets && sqlFolder !== undefined && !same && !deploying && !form && !sqlOf && !started,
  });
  const sqlStage = sql.stage;

  const apply = () => run(async () => {
    if (branch === null) return;
    const p = { projectId, repo, branch, targetId: target?.id ?? "", confirmProduction: confirmed, overwrite: overwriteOk };
    const withSql = sql.on;
    if (withSql) {
      // 切り替えられないものに、SQL だけを流してしまわないように、先に確かめる
      const c = await changeFlowEnvDb({ ...p, checkOnly: true });
      if (c.overwrite) { setOverwrite(c.overwrite); return; }
      if (!await sql.run(confirmed, () => setStarted(true))) return;
    }
    setStarted(true);
    try {
      const r = await changeFlowEnvDb(p);
      if (r.overwrite) { setOverwrite(r.overwrite); setStarted(false); sql.reset(); return; }
      onChanged(branch, r.db);
    } catch (e) {
      setStarted(false);
      sql.reset();
      throw withSql ? new Error(`SQL は「${target?.name}」に流し終わりましたが、つなぐ DB は切り替えられませんでした。${messageOf(e)}`) : e;
    }
  });
  const remove = (t: FlowDbTarget) => run(async () => {
    setTargets((await deleteDbTarget({ projectId, repo, id: t.id })).targets);
    if (choice === t.id) select(KEEP);
  }, "remove");
  /** 一覧から外した環境・本番になったブランチ・Vercel ではなくなった環境に残っている設定を外す */
  const release = (b: string) => run(async () => {
    await changeFlowEnvDb({ projectId, repo, branch: b, release: true });
    onChanged(b, null);
    setTargets((await fetchDbTargets({ projectId, repo })).targets);
  }, `release:${b}`);
  const isLeft = (b: string) => !flow.parents.includes(b) || !isOnVercel(flow, b) || b === flow.prod.branch || b === flow.prod.live;

  if (form) {
    if (register && !targets && !loadError) return null;
    return (
      <TargetForm projectId={projectId} repo={repo} target={form === "new" ? null : form} sqlReady={sqlFolder !== undefined || !!register}
        kindReady={kindReady} relayReady={relayReady} showVars={!!flow.vercel}
        onDraft={() => { onTargetsChanged(); fetchDbTargets({ projectId, repo }).then(r => setTargets(r.targets)).catch(() => {}); }}
        defaults={form === "new" && register ? { name: uniqueName(`${register.branch} の DB`, targets ?? []), isProduction: register.isProd } : undefined}
        onBack={() => (oneShot ? onClose() : setForm(null))}
        onSaved={async (list, id) => {
          let linked = true;
          if (form === "new" && register && onRegistered) {
            try { await onRegistered(id); } catch (e) {
              linked = false;
              setOneShot(false);
              setError(`接続先「${list.find(t => t.id === id)?.name ?? ""}」は登録しましたが、${register.branch} の SQL を流す DB にできませんでした。${messageOf(e)}`);
            }
          }
          setTargets(list);
          if (form === "new") select(id);
          setForm(null);
          onTargetsChanged();
          // 接続文字列を登録したら、続けて、どの SQL まで実行済みかを確かめてもらう
          const saved = list.find(t => t.id === id);
          if (saved?.sql?.registered && !saved.sql.checkedAt) setSqlOf(saved);
          else if (oneShot && linked) onClose();
        }} />
    );
  }
  if (sqlOf) {
    return <SqlDoneDialog projectId={projectId} repo={repo} targetId={sqlOf.id} name={sqlOf.name} onClose={() => (oneShot ? onClose() : setSqlOf(null))}
      onSaved={list => { setTargets(list); setSqlOf(null); onTargetsChanged(); if (oneShot) onClose(); }} />;
  }

  if (started && (busy || db || sqlStage)) {
    const sqlFailed = sqlStage?.state === "failed";
    // SQL が止まったときは切り替えていない。前からの状態を、今回の結果として出さない
    const s = sqlFailed ? undefined : db?.state;
    // 失敗の文が「デプロイ」まで進んだものかは、環境変数を設定し終えたかで分かる
    const atDeploy = s === "failed" && !!db?.message?.startsWith("環境変数は設定できましたが");
    const one: StepState = sqlFailed || sqlStage?.state === "running" ? "pending" : busy ? "running" : s === "failed" && !atDeploy ? "failed" : "done";
    const two: StepState = busy ? "pending" : s === "deploying" ? "running" : s === "ready" ? "done" : atDeploy ? "failed" : "pending";
    return (
      <DialogShell title={`${branch} がつなぐ DB を切り替える`} onClose={onClose} minHeight={0} zIndex={320} busy={busy}
        footer={(s === "failed" || sqlFailed) && !busy
          ? <><BtnSecondary onClick={onClose}>閉じる</BtnSecondary><PrimaryBtn onClick={() => { setStarted(false); sql.reset(); }}>選び直す</PrimaryBtn></>
          : <BtnSecondary onClick={onClose} disabled={busy}>閉じる</BtnSecondary>}>
        <StepProgressPanel
          steps={[
            ...(sqlStage ? [sqlStep(sqlStage)] : []),
            { key: "env", text: `${branch} だけの環境変数を Vercel に設定`, state: one },
            { key: "deploy", text: `${branch} をデプロイし直す`, state: two },
          ]}
          note={busy ? "終わるまでこの画面は閉じないでください。" : s === "deploying" ? "デプロイには数分かかることがあります。この画面は閉じても続きます（ブランチ管理に進み具合が出ます）。" : undefined} />
        {!busy && s === "ready" && <p role="status" style={{ fontSize: 12.5, color: C.green, background: C.greenBg, borderRadius: 8, padding: "8px 10px", lineHeight: 1.7 }}>
          切り替わりました。{branch} の画面は、{db?.name ? <>「{db.name}」につながります。</> : "Vercel の設定のとおりの DB につながります。"}
        </p>}
        {!busy && s === "failed" && <div role="alert"><Notice tone="red">{db?.message}</Notice></div>}
        {!busy && sqlFailed && (
          <div role="alert"><Notice tone="red">
            <b>SQL が途中で止まったので、つなぐ DB は切り替えていません。</b>原因を直してから［選び直す］を押すと、残りから流せます。
          </Notice></div>
        )}
        {!busy && sqlStage && <StageResult s={sqlStage} />}
      </DialogShell>
    );
  }

  return (
    <>
      <DialogShell title={branch === null ? "DB の接続先" : `${branch} がつなぐ DB を選ぶ`} onClose={onClose} minHeight={0} zIndex={320} busy={busy}
        footer={branch === null ? <BtnSecondary onClick={onClose} disabled={busy}>閉じる</BtnSecondary> : <>
          <BtnSecondary onClick={onClose} disabled={busy}>キャンセル</BtnSecondary>
          <PrimaryBtn onClick={() => void apply()} disabled={!canRun || busy} loading={running === "apply"}>{sql.on ? "SQL を流してから切り替える" : "切り替えてデプロイし直す"}</PrimaryBtn>
        </>}>
        <div style={{ display: "flex", flexDirection: "column", gap: 14, fontSize: 12.5, color: C.text, lineHeight: 1.8 }}>
          {db?.state === "failed" && db.message && <Notice tone="amber">前回の切り替えは失敗しました。{db.message}</Notice>}
          {db?.stale && db.state === "ready" && <Notice tone="amber">「{db.name}」の登録した値が、切り替えたあとに変わりました。もう一度切り替えると、新しい値になります。</Notice>}
          {deploying && <Notice tone="amber">今、{branch} をデプロイし直しています。終わってから、もう一度お試しください。</Notice>}
          {loadError ? <Notice tone="red">{loadError}</Notice> : !targets ? <InlineLoading label="登録した接続先を読み込んでいます" /> : <>
            {branch !== null && <>
            <div>
              <p style={{ fontSize: 12, fontWeight: 600, marginBottom: 6 }}><Code>{branch}</Code> がつなぐ DB</p>
              <CustomSelect value={choice} onChange={select}
                // 環境変数の無い接続先（SQL を流すためだけのもの）は、つなぐ DB には選べない（KAIZEN202612-060）
                options={[{ value: KEEP, label: "Vercel の設定のまま" }, ...targets.filter(t => t.varNames.length > 0 || t.id === choice).map(t => ({ value: t.id, label: `${t.name}${needsProdMark(t) ? "（本番の DB）" : ""}` }))]} />
            </div>
            {target?.isProduction && (
              <div data-prod-warning=""><Notice tone="red">
                <b>本番の DB です。この環境での操作で、本番のデータが変わります。</b>
                <CheckRow checked={confirmed} onChange={setConfirmed} disabled={busy}>本番のデータが変わることを確かめました</CheckRow>
              </Notice></div>
            )}
            {sql.section}
            {overwrite && (
              <div data-overwrite=""><Notice tone="amber">
                <b>{branch} には、Vercel の画面で設定した {overwrite.join("・")} があります。</b>切り替えると上書きされ、元の値には戻せません（まだ何も変えていません）。
                <CheckRow checked={overwriteOk} onChange={setOverwriteOk} disabled={busy}>上書きしてよいことを確かめました</CheckRow>
              </Notice></div>
            )}
            <p style={{ fontSize: 11.5, color: C.sub }}>
              Vercel に、{branch} だけの環境変数を設定して、{branch} をデプロイし直します。本番と、ほかの環境のつなぎ先は変わりません。
            </p>
            </>}

            <div style={branch === null ? undefined : { borderTop: `1px solid ${C.line}`, paddingTop: 12 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
                <p style={{ fontSize: 12, fontWeight: 600 }}>登録した接続先</p>
                <SmallBtn onClick={() => setForm("new")} disabled={busy}><Plus style={{ width: 11, height: 11 }} />接続先を登録</SmallBtn>
              </div>
              {!targets.length && <p style={{ fontSize: 12, color: C.sub }}>まだありません。「接続先を登録」から、検証用の DB などを登録してください。</p>}
              {targets.map(t => (
                <div key={t.id} data-db-target={t.name} style={{ borderTop: `1px solid ${C.line}`, padding: "8px 0", display: "flex", gap: 10, alignItems: "flex-start" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <p style={{ fontWeight: 600, wordBreak: "break-word" }}>{t.name}{needsProdMark(t) && <span style={{ marginLeft: 6 }}><Chip tone="amber">本番の DB</Chip></span>}</p>
                    {t.kind && <p style={{ fontSize: 11, color: C.sub }}>種類：{DB_KIND_LABEL[t.kind]}{t.relay && "・AWS の中の中継役を通す"}</p>}
                    {t.relay && !t.relay.url && <p style={{ fontSize: 11, color: C.amber }}>中継役の設定が途中です（手順{t.relay.step}まで）。「編集」から続きを進めてください。</p>}
                    {t.varNames.length > 0 && <p style={{ fontSize: 11, color: C.sub, fontFamily: MONO, wordBreak: "break-all" }}>{t.varNames.join("、")}</p>}
                    {t.sql && (
                      <div data-target-sql={t.name} style={{ fontSize: 11, color: C.sub, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                        <span>SQL の自動実行：{!t.sql.registered ? "接続文字列がありません"
                          : t.sql.checkedAt ? `使えます（${t.sql.checkedBy ?? "不明"}が ${dayTime(t.sql.checkedAt)} に、実行済みの SQL を確かめました）` : "実行済みの SQL を、まだ確かめていません"}</span>
                        {t.sql.registered && <SmallBtn onClick={() => setSqlOf(t)} disabled={busy}>{t.sql.checkedAt ? "実行済みの SQL" : "確かめる"}</SmallBtn>}
                      </div>
                    )}
                    {!!t.sqlUsedBy?.length && <p style={{ fontSize: 11, color: C.sub }}>SQL を流す先にしている環境：{t.sqlUsedBy.join("・")}</p>}
                    {t.usedBy.length > 0 && (
                      <div style={{ fontSize: 11, color: C.sub, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 6 }}>
                        <span>使っている環境：{t.usedBy.join("・")}</span>
                        {t.usedBy.filter(isLeft).map(b => (
                          <SmallBtn key={b} onClick={() => void release(b)} disabled={busy} loading={running === `release:${b}`} title={`${b} は、環境の一覧に無いか、今は本番か、Vercel ではない場所で動いています。Vercel に残っている設定を消します（デプロイはしません）`}>{b} に残っている設定を外す</SmallBtn>
                        ))}
                      </div>
                    )}
                  </div>
                  <SmallBtn onClick={() => setForm(t)} disabled={busy}>編集</SmallBtn>
                  <SmallBtn onClick={() => setDeleting(t)} disabled={busy || t.usedBy.length > 0 || !!t.sqlUsedBy?.length} title={t.usedBy.length || t.sqlUsedBy?.length ? "使っている環境があるので、削除できません" : undefined}>削除</SmallBtn>
                </div>
              ))}
              {sqlFolder !== undefined && targets.some(t => t.sql?.registered) && (
                <SqlFolderRow projectId={projectId} repo={repo} folder={sqlFolder} disabled={busy}
                  onSaved={(folder, list) => { setSqlFolder(folder); setTargets(list); onTargetsChanged(); }} />
              )}
            </div>
          </>}
          {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}
        </div>
      </DialogShell>
      {deleting && (
        <ConfirmDialog title="接続先を削除" zIndex={330} message={`「${deleting.name}」の登録を消します。DB そのものは変わりません。`}
          onConfirm={() => remove(deleting)} onClose={() => setDeleting(null)} />
      )}
    </>
  );
}

function CheckRow({ checked, onChange, disabled, children }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; children: string }) {
  return (
    <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, fontWeight: 600, cursor: "pointer" }}>
      <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onChange(e.target.checked)} />{children}
    </label>
  );
}

/** 同じ名前の接続先があれば、後ろに番号を付ける */
function uniqueName(base: string, list: { name: string }[]): string {
  const cut = base.slice(0, 50);
  if (!list.some(t => t.name === cut)) return cut;
  for (let i = 2; ; i++) {
    const name = `${base.slice(0, 46)} ${i}`;
    if (!list.some(t => t.name === name)) return name;
  }
}

/** DB に流す SQL のファイルを置いているフォルダ。変えると、どの接続先も、実行済みの SQL を確かめ直す */
export function SqlFolderRow({ projectId, repo, folder, disabled, onSaved }: {
  projectId: string; repo: string; folder: string; disabled: boolean; onSaved: (folder: string, targets: FlowDbTarget[]) => void;
}) {
  const [text, setText] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05
  const can = !!text?.trim() && text.trim() !== folder;
  const save = async () => {
    if (savingRef.current || !can) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const r = await saveSqlFolder({ projectId, repo, folder: text!.trim() });
      setText(null);
      onSaved(r.sqlFolder, r.targets);
    } catch (e) {
      setError(messageOf(e));
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  return (
    <div data-sql-folder="" style={{ borderTop: `1px solid ${C.line}`, paddingTop: 8, fontSize: 11.5, color: C.sub }}>
      {text === null ? (
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <span>SQL のフォルダ：<Code>{folder}</Code>（直下の .sql のファイル）</span>
          <SmallBtn onClick={() => setText(folder)} disabled={disabled}>変える</SmallBtn>
        </div>
      ) : <>
        <label htmlFor="sql-folder" style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>SQL のフォルダ</label>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <input id="sql-folder" className={inputCls} value={text} maxLength={200} autoFocus autoComplete="off" spellCheck={false} disabled={saving} placeholder="supabase"
            style={{ fontFamily: MONO, flex: 1, minWidth: 0 }} onChange={e => { setText(e.target.value); setError(null); }} onKeyDown={submitOnEnter(() => void save(), { enabled: can })} />
          <SmallBtn onClick={() => void save()} disabled={!can || saving} loading={saving}>{saving ? "保存しています" : "保存"}</SmallBtn>
          <SmallBtn onClick={() => { setText(null); setError(null); }} disabled={saving}>やめる</SmallBtn>
        </div>
        <p style={{ marginTop: 4, lineHeight: 1.7 }}>変えると、どの接続先も、実行済みの SQL を確かめ直すまで、自動では流れなくなります。</p>
        {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}
      </>}
    </div>
  );
}

/**
 * 接続先の登録・編集。編集では、値を空にしておくと登録してある値のまま。
 * kindReady のときは、DB の種類を選び、環境変数は無くてもよい（SQL を流すためだけの接続先も登録できる。KAIZEN202612-060）
 * 種類ごとに番号つきの手順と開くボタンを出し、Supabase・AWS（直接つなぐ）は項目ごとの欄から接続文字列を組み立てる。
 * 環境変数の欄は、いちばん下の折りたたみ。登録するボタンが押せないときは、ボタンの近くに理由を出す（KAIZEN202612-062）
 */
function TargetForm({ projectId, repo, target, sqlReady, kindReady, relayReady, showVars, defaults, onBack, onSaved, onDraft }: {
  projectId: string; repo: string; target: FlowDbTarget | null;
  /** SQL を流す準備（データベースの更新）が済んでいるか。まだなら、接続文字列の欄を出さない */
  sqlReady: boolean;
  kindReady: boolean;
  /** 中継役を通す準備が済んでいるか（KAIZEN202612-061） */
  relayReady: boolean;
  /** 中継役の手順の途中で、接続先を保存した */
  onDraft?: () => void;
  /** Vercel の環境変数の欄を出すか（Vercel に接続していないときは出さない） */
  showVars: boolean;
  defaults?: { name: string; isProduction: boolean };
  onBack: () => void; onSaved: (targets: FlowDbTarget[], id: string) => void | Promise<void>;
}) {
  const { toast } = useToast();
  const nextKey = useRef(0);
  const row = (name = "", saved = false): VarRow => ({ key: nextKey.current++, name, value: "", saved });
  const [name, setName] = useState(target?.name ?? defaults?.name ?? "");
  const [isProduction, setIsProduction] = useState(target?.isProduction ?? defaults?.isProduction ?? false);
  const [kind, setKind] = useState<DbKind | null>(target?.kind ?? null);
  // 環境変数の欄を出さないときも、登録してある変数は名前を送って、そのまま残す
  const [vars, setVars] = useState<VarRow[]>(() => (target?.varNames.length ? target.varNames.map(n => row(n, true)) : showVars ? [row()] : []));
  // 環境変数が登録してある接続先の編集と、環境変数が要る（種類を選べない）ときは、開いて出す
  const [varsOpen, setVarsOpen] = useState(() => !!target?.varNames.length || !kindReady || !sqlReady);
  /** 「その他」と、種類を選べないときの、接続文字列をまるごと貼る欄 */
  const [sqlUrl, setSqlUrl] = useState("");
  const [supa, setSupa] = useState<SupabaseInput>({ url: "", password: "" });
  const [aws, setAws] = useState<AwsInput>(AWS_DEFAULT);
  const [sqlRemove, setSqlRemove] = useState(false);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const [checking, setChecking] = useState(false);
  const sqlSaved = !!target?.sql?.registered && !sqlRemove;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05
  // 中継役（KAIZEN202612-061）。新しく登録するときは「中継役を通す」から始める（AWS の DB は、外からの接続を断っていることが多いため）
  const [conn, setConn] = useState<"relay" | "direct">(target && !target.relay ? "direct" : "relay");
  const [relayForm, setRelayForm] = useState<RelayForm>(() => relayFormOf(target?.relay));
  const [relayId, setRelayId] = useState<string | null>(target?.id ?? null);
  const [relay, setRelay] = useState<FlowRelay | null>(target?.relay ?? null);
  const useRelay = sqlReady && kindReady && relayReady && kind === "aws" && conn === "relay";
  const edit = (key: number, patch: Partial<VarRow>) => { setError(null); setVars(list => list.map(v => (v.key === key ? { ...v, ...patch } : v))); };
  // 登録してある変数の名前を変えたら、値も入れ直してもらう
  const keeps = (v: VarRow) => v.saved && !!target?.varNames.includes(v.name.trim());
  const filled = vars.filter(v => v.name.trim() || v.value.trim());
  const varsOk = filled.every(v => v.name.trim() && (v.value.trim() || keeps(v)));
  /** 種類ごとの欄（KAIZEN202612-062）。「その他」と、種類を選べないときは、接続文字列をまるごと貼る */
  const form = kindReady && kind === "supabase" ? "supabase" : kindReady && kind === "aws" && !useRelay ? "aws" : "url";
  /** 欄に何か入れたか。空なら、登録してある接続文字列のまま */
  const entered = form === "supabase" ? supabaseTouched(supa) : form === "aws" ? awsTouched(aws) : !!sqlUrl.trim();
  /** 欄から組み立てた接続文字列と、その問題（KAIZEN202612-060・062） */
  const built: BuiltUrl = !entered ? { url: "", problem: null }
    : form === "supabase" ? buildSupabaseUrl(supa) : form === "aws" ? buildAwsUrl(aws)
    : { url: sqlUrl.trim(), problem: kindReady ? sqlUrlProblem(kind, sqlUrl) : null };
  const urlProblem = built.problem;
  // 種類を選ぶまでは、接続の情報の欄を出さない。登録してある接続文字列があって種類が無いときは、種類を選んでもらう
  const needKind = kindReady && sqlReady && sqlSaved && !kind;
  const hasSql = entered || sqlSaved;
  const ready = useRelay ? !!name.trim() && varsOk && relay?.step === 5
    : !!name.trim() && varsOk && !urlProblem && !needKind && (kindReady ? filled.length > 0 || hasSql : filled.length > 0);
  /** 登録するボタンが押せない理由（KAIZEN202612-062） */
  const blocked = ready ? null
    : !name.trim() ? "名前を入力してください。"
    : !varsOk ? "環境変数の名前と値を入力してください。"
    : useRelay ? "中継役の手順を最後（手順5）まで進めてください。"
    : needKind ? "種類を選んでください。"
    : urlProblem ? urlProblem
    : !kindReady || !sqlReady ? "環境変数を入力してください。"
    : !kind ? "種類を選んでください。"
    : form === "supabase" ? "接続文字列とパスワードを入れてください。"
    : form === "aws" ? "エンドポイント・ユーザー名・パスワードを入力してください。"
    : "接続文字列を入れてください。";
  /** 中継役の値（パスワードは別に送る） */
  const relayInput = () => {
    const { password: _pw, ...input } = relayForm;
    return input;
  };
  /** 中継役の手順の途中で保存する（手順 2 の「設定ファイルを作る」） */
  const saveDraft = async () => {
    const r = await saveDbTarget({
      projectId, repo, id: relayId ?? undefined, name: name.trim(), isProduction, vars: filled.map(v => ({ name: v.name.trim(), value: v.value })),
      kind: "aws", conn: "relay", relay: relayInput(), sqlPassword: relayForm.password,
    });
    const saved = r.targets.find(t => t.id === r.id)?.relay;
    if (!saved) throw new Error("中継役の設定を保存できませんでした。画面を読み直してください。");
    setRelayId(r.id);
    setRelay(saved);
    setRelayForm(f => ({ ...f, password: "" }));
    onDraft?.();
    return { id: r.id, relay: saved };
  };
  const changed = () => { setCheck(null); setError(null); };

  const checkSql = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setChecking(true);
    setCheck(null);
    try {
      const r = await checkDbSql({ projectId, repo, id: target?.id, sqlUrl: built.url, ...(kindReady && kind ? { kind } : {}) });
      setCheck({
        ok: true, text: `つながりました。テーブルを変えられるユーザーです。${r.notOwned ? `ただし、ほかのユーザーが持ち主のテーブルが ${r.notOwned}件あり、それを変える SQL は失敗することがあります。` : ""}`,
      });
    } catch (e) {
      setCheck({ ok: false, text: messageOf(e) });
    } finally {
      savingRef.current = false;
      setChecking(false);
    }
  };

  const save = async () => {
    if (savingRef.current || !ready) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const r = await saveDbTarget(useRelay
        ? {
          projectId, repo, id: relayId ?? undefined, name: name.trim(), isProduction, vars: filled.map(v => ({ name: v.name.trim(), value: v.value })),
          kind: "aws", conn: "relay", relay: relayInput(), sqlPassword: relayForm.password,
        }
        : {
          projectId, repo, id: relayId ?? target?.id, name: name.trim(), isProduction, vars: filled.map(v => ({ name: v.name.trim(), value: v.value })),
          ...(built.url ? { sqlUrl: built.url } : sqlRemove ? { sqlRemove: true } : {}),
          ...(kindReady && kind ? { kind } : {}),
          // 中継役を通していた接続先を、直接つなぐに変えた（KAIZEN202612-061）
          ...(relay ? { conn: "direct" as const } : {}),
        });
      await onSaved(r.targets, r.id);
    } catch (e) {
      setError(messageOf(e));
      setSaving(false);
    } finally {
      savingRef.current = false;
    }
  };

  const off = saving || checking;
  const savedHint = "登録済み（変えるときだけ入力）";
  /** 接続を確かめる・登録した接続文字列を消す・確かめた結果 */
  const checkRow = (
    <>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", marginTop: 8 }}>
        <SmallBtn onClick={() => void checkSql()} disabled={off || !hasSql || (entered && !!urlProblem) || needKind} loading={checking}>{checking ? "確かめています" : "接続を確かめる"}</SmallBtn>
        {target?.sql?.registered && !entered && (sqlRemove
          ? <span style={{ fontSize: 11.5, color: C.amber }}>保存すると、接続文字列と、実行済みの記録を消します。<LinkBtn onClick={() => setSqlRemove(false)}>やめる</LinkBtn></span>
          : <SmallBtn onClick={() => { setSqlRemove(true); setCheck(null); }} disabled={off}>登録した接続文字列を消す</SmallBtn>)}
      </div>
      {check && (check.ok
        ? <p role="status" style={{ fontSize: 12, color: C.green, background: C.greenBg, borderRadius: 8, padding: "8px 10px", lineHeight: 1.6, marginTop: 8 }}>{check.text}</p>
        : <div role="alert"><Notice tone="red">{check.text}</Notice></div>)}
    </>
  );
  /** 形の誤り（欄が空のときは、ボタンの近くにだけ出す） */
  const problemLine = urlProblem && !built.missing && <p data-sql-url-problem="" role="alert" style={{ fontSize: 11.5, color: C.red, lineHeight: 1.7, marginTop: 4 }}>{urlProblem}</p>;
  /** 接続文字列をまるごと貼る欄（「その他」・種類を選べないとき） */
  const urlField = (
    <input id="db-sql-url" type="password" className={inputCls} value={sqlUrl} maxLength={2000} disabled={off} autoComplete="new-password" spellCheck={false}
      placeholder={sqlSaved ? savedHint : "postgresql://ユーザー名:パスワード@ホスト:5432/postgres"}
      onChange={e => { setSqlUrl(e.target.value); changed(); }} />
  );
  const fieldLabel = { display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4 } as const;
  const setAwsField = (k: keyof AwsInput, v: string) => { setAws(a => ({ ...a, [k]: v })); changed(); };
  const guide = kind ? DB_KIND_GUIDE[kind] : null;

  return (
    <DialogShell title={target ? "接続先を編集" : "接続先を登録"} onClose={onBack} minHeight={0} zIndex={320} busy={saving} confirmClose size={useRelay || (kindReady && kind) ? "lg" : "md"}
      footer={<div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "flex-end", gap: 8, width: "100%" }}>
        {blocked && !saving && <span data-save-blocked="" role="status" style={{ flex: "1 1 200px", fontSize: 11.5, color: C.amber, lineHeight: 1.5 }}>{blocked}</span>}
        <BtnSecondary onClick={onBack} disabled={saving}>戻る</BtnSecondary>
        <BtnPrimary onClick={() => void save()} disabled={!ready || checking} loading={saving}>{useRelay ? "完了する" : target ? "保存する" : "登録する"}</BtnPrimary>
      </div>}>
      <div>
        <label htmlFor="db-name" style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>名前</label>
        <input id="db-name" className={inputCls} value={name} maxLength={50} placeholder="例：検証用の DB" autoFocus autoComplete="off" disabled={saving} onChange={e => { setName(e.target.value); setError(null); }} />
        <label style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 10, fontSize: 12.5, color: C.text, cursor: "pointer" }}>
          <input type="checkbox" checked={isProduction} disabled={saving} onChange={e => setIsProduction(e.target.checked)} />本番の DB（環境に選ぶときに、警告を出します）
        </label>
      </div>
      {kindReady && sqlReady && (
        <div data-db-kind="">
          <p style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>種類</p>
          <div style={{ maxWidth: 320 }}>
            <CustomSelect value={kind ?? ""} placeholder="選んでください" onChange={v => { setKind(v as DbKind); changed(); }}
              options={DB_KINDS.map(k => ({ value: k, label: DB_KIND_LABEL[k] }))} />
          </div>
          {!kind && <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, marginTop: 4 }}>種類を選ぶと、接続の情報の調べ方と、入れる欄が出ます。</p>}
        </div>
      )}
      {sqlReady && kindReady && relayReady && kind === "aws" && (
        <div data-db-conn="" role="radiogroup" aria-label="つなぎ方">
          <p style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>つなぎ方</p>
          {([
            ["relay", "AWS の中の中継役を通す", "DB が外からの接続を断っている（パブリックアクセスが「なし」）とき。DB と同じ AWS の中に中継役を置き、そこから SQL を流します。DB は外に公開しません。"],
            ["direct", "直接つなぐ", "DB を外に公開していて、Dev Ticket から直接つなげるとき。"],
          ] as const).map(([value, title, note]) => (
            <label key={value} style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 6, cursor: saving ? "default" : "pointer" }}>
              <input type="radio" name="db-conn" value={value} checked={conn === value} disabled={saving} style={{ marginTop: 3 }} onChange={() => { setConn(value); changed(); }} />
              <span>
                <span style={{ fontSize: 12.5, fontWeight: 600, color: C.text }}>{title}</span>
                <span style={{ display: "block", fontSize: 11.5, color: C.sub, lineHeight: 1.7 }}>{note}</span>
              </span>
            </label>
          ))}
          {conn === "direct" && relay && <p style={{ fontSize: 11.5, color: C.amber, lineHeight: 1.7, marginTop: 6 }}>保存すると、中継役の設定を消します。AWS の中継役は残るので、要らなければ AWS の CloudFormation でスタック「{relay.name}」を削除してください。</p>}
        </div>
      )}
      {useRelay && (
        <RelaySetup projectId={projectId} repo={repo} id={relayId} saved={relay} form={relayForm} onForm={setRelayForm} disabled={saving}
          notReady={!name.trim() ? "上の「名前」を入力してください。" : !varsOk ? "環境変数の値を入力してください。" : null}
          saveDraft={saveDraft} onProgress={setRelay} />
      )}
      {sqlReady && !useRelay && kindReady && guide && (
        <div data-sql-url="" data-db-guide={kind}>
          <p style={{ fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4 }}>接続の情報</p>
          <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, marginBottom: 12 }}>
            登録すると、マージと一緒に、この DB に SQL を流せるようになります。暗号化して保存し、画面には二度と出しません。{showVars && "Vercel には設定しません。"}
          </p>
          {guide.steps.map((s, i) => {
            const last = i === guide.steps.length - 1;
            return (
              <Step key={s.title} no={i + 1} title={s.title} last={last}>
                {i === 0 && guide.open && <>
                  <a href={guide.open.url} target="_blank" rel="noopener noreferrer" data-db-open={kind}
                    style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "8px 16px", borderRadius: 10, background: "#1F2328", color: "#FFF", fontSize: 12.5, fontWeight: 700, textDecoration: "none" }}>
                    {guide.open.label}<ExternalLink style={{ width: 13, height: 13 }} />
                  </a>
                  {guide.request && <p style={{ marginTop: 8 }}>
                    権限が無いときは、管理者に依頼してください。{" "}
                    <button type="button" onClick={() => void copyText(guide.request!).then(ok => toast(ok ? "管理者へ送る依頼文をコピーしました" : "コピーできませんでした。文字を選んでコピーしてください。"))}
                      style={{ display: "inline-flex", alignItems: "center", gap: 5, background: "none", border: "none", padding: 0, color: C.blue, fontSize: 12, cursor: "pointer", textDecoration: "underline" }}>
                      <Copy style={{ width: 12, height: 12 }} />管理者へ送る依頼文をコピー
                    </button>
                  </p>}
                </>}
                {s.text && <p>{s.text}</p>}
                {last && <div style={{ marginTop: s.text ? 8 : 0 }}>
                  {form === "supabase" && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div>
                        <label htmlFor="db-supa-url" style={fieldLabel}>接続文字列</label>
                        <input id="db-supa-url" className={inputCls} value={supa.url} maxLength={2000} disabled={off} autoComplete="off" spellCheck={false} style={{ fontFamily: MONO }}
                          placeholder={sqlSaved ? savedHint : "postgresql://postgres.〜:[YOUR-PASSWORD]@〜.pooler.supabase.com:5432/postgres"}
                          onChange={e => { setSupa(v => ({ ...v, url: e.target.value })); changed(); }} />
                        <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.7, marginTop: 4 }}><Code>[YOUR-PASSWORD]</Code> の入ったまま貼ってください。下の「パスワード」で置き換えます。</p>
                      </div>
                      <div>
                        <label htmlFor="db-supa-password" style={fieldLabel}>パスワード</label>
                        <input id="db-supa-password" type="password" className={inputCls} value={supa.password} maxLength={500} disabled={off} autoComplete="new-password" spellCheck={false}
                          placeholder={sqlSaved ? savedHint : "DB のパスワード"}
                          onChange={e => { setSupa(v => ({ ...v, password: e.target.value })); changed(); }} />
                      </div>
                    </div>
                  )}
                  {form === "aws" && (
                    <div data-db-aws="" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 220px), 1fr))", gap: 10 }}>
                      {([
                        ["host", "エンドポイント", "mydb.abcdefghijkl.ap-northeast-1.rds.amazonaws.com", true],
                        ["user", "ユーザー名", "postgres", false],
                        ["password", "パスワード", "DB のパスワード", false],
                        ["port", "ポート", "5432", false],
                        ["database", "DB名", "postgres", false],
                      ] as const).map(([k, label, ph, wide]) => (
                        <div key={k} style={wide ? { gridColumn: "1 / -1" } : undefined}>
                          <label htmlFor={`db-aws-${k}`} style={fieldLabel}>{label}</label>
                          <input id={`db-aws-${k}`} className={inputCls} value={aws[k]} disabled={off} spellCheck={false}
                            type={k === "password" ? "password" : "text"} autoComplete={k === "password" ? "new-password" : "off"} inputMode={k === "port" ? "numeric" : undefined}
                            maxLength={k === "host" ? 255 : 500} placeholder={sqlSaved && (k === "host" || k === "user" || k === "password") ? savedHint : ph}
                            style={{ width: "100%", boxSizing: "border-box", fontFamily: k === "password" ? undefined : MONO }}
                            onChange={e => setAwsField(k, e.target.value)} />
                        </div>
                      ))}
                    </div>
                  )}
                  {form === "aws" && sqlSaved && <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.7, marginTop: 4 }}>変えるときは、すべての欄を入れてください。</p>}
                  {form === "url" && <>
                    <label htmlFor="db-sql-url" style={fieldLabel}>接続文字列</label>
                    {urlField}
                    <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.7, marginTop: 4 }}>例：<span style={{ fontFamily: MONO, wordBreak: "break-all" }}>{guide.example}</span></p>
                  </>}
                  {problemLine}
                  {checkRow}
                </div>}
              </Step>
            );
          })}
        </div>
      )}
      {sqlReady && !useRelay && kindReady && !kind && needKind && (
        <p style={{ fontSize: 11.5, color: C.amber, lineHeight: 1.7 }}>接続文字列が登録してあります。上の「種類」を選んでください。</p>
      )}
      {sqlReady && !useRelay && !kindReady && (
        <div data-sql-url="">
          <label htmlFor="db-sql-url" style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4 }}>SQLを流すための接続文字列</label>
          <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, marginBottom: 8 }}>
            登録すると、マージと一緒に、この DB に SQL を流せるようになります。暗号化して保存し、画面には二度と出しません。{showVars && "Vercel には設定しません。"}
          </p>
          {urlField}
          {problemLine}
          <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.7, marginTop: 4 }}>
            Supabase では、画面の上の「Connect」を押して出る「Session pooler」の接続文字列を貼り、<Code>[YOUR-PASSWORD]</Code> を DB のパスワードに置き換えてください。「Direct connection」は IPv6 だけなので、つながらないことがあります。
          </p>
          {checkRow}
        </div>
      )}
      {showVars && (
        <div data-db-vars={varsOpen ? "open" : "closed"} style={{ borderTop: `1px solid ${C.line}`, paddingTop: 12 }}>
          <button type="button" onClick={() => setVarsOpen(o => !o)} aria-expanded={varsOpen} aria-controls="db-vars-body"
            style={{ display: "flex", alignItems: "flex-start", gap: 6, width: "100%", textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer" }}>
            {varsOpen ? <ChevronDown style={{ width: 14, height: 14, marginTop: 2, color: C.sub, flexShrink: 0 }} /> : <ChevronRight style={{ width: 14, height: 14, marginTop: 2, color: C.sub, flexShrink: 0 }} />}
            <span>
              <span style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text }}>環境変数{filled.length > 0 && !varsOpen && `（${filled.length}件）`}</span>
              {kindReady && <span style={{ display: "block", fontSize: 11.5, color: C.sub, lineHeight: 1.7 }}>Vercel で、環境がつなぐ DB を切り替えるときだけ使います（SQL を流すだけなら要りません）</span>}
            </span>
          </button>
          {varsOpen && <div id="db-vars-body" style={{ marginTop: 10 }}>
            <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, marginBottom: 8 }}>
              Vercel のプロジェクトの「Settings」＞「Environment Variables」にある、DB の接続に使っている名前と値（例：<Code>DATABASE_URL</Code>・<Code>VITE_SUPABASE_URL</Code>）を入れてください。
              値は暗号化して保存し、画面には二度と出しません。
              {target && "値を空にしておくと、登録してある値のままです。"}
            </p>
            <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              {vars.map((v, i) => (
                <div key={v.key} data-var-row="" style={{ display: "flex", gap: 8, alignItems: "center" }}>
                  {/* 幅が狭いときは、名前と値を縦に並べる */}
                  <div style={{ flex: 1, minWidth: 0, display: "flex", flexWrap: "wrap", gap: 6 }}>
                    <input className={inputCls} value={v.name} placeholder="名前" aria-label={`環境変数${i + 1}の名前`} autoComplete="off" spellCheck={false} disabled={saving}
                      style={{ fontFamily: MONO, flex: "1 1 220px", width: "auto", minWidth: 0 }} onChange={e => edit(v.key, { name: e.target.value })} />
                    <input type="password" className={inputCls} value={v.value} placeholder={keeps(v) ? savedHint : "値"} aria-label={`環境変数${i + 1}の値`}
                      autoComplete="new-password" spellCheck={false} disabled={saving} style={{ flex: "1 1 220px", width: "auto", minWidth: 0 }} onChange={e => edit(v.key, { value: e.target.value })} />
                  </div>
                  <button type="button" onClick={() => setVars(list => list.filter(x => x.key !== v.key))} disabled={saving || (vars.length === 1 && !kindReady)} aria-label={`環境変数${i + 1}を消す`}
                    style={{ border: "none", background: "none", padding: 4, color: C.sub, cursor: vars.length === 1 && !kindReady ? "default" : "pointer", opacity: vars.length === 1 && !kindReady ? 0.35 : 1, flexShrink: 0 }}>
                    <X style={{ width: 15, height: 15 }} />
                  </button>
                </div>
              ))}
            </div>
            <div style={{ marginTop: 8 }}><SmallBtn onClick={() => setVars(list => [...list, row()])} disabled={saving}><Plus style={{ width: 11, height: 11 }} />環境変数を足す</SmallBtn></div>
          </div>}
        </div>
      )}
      {target && target.usedBy.length > 0 && <Notice tone="amber">{target.usedBy.join("・")} で使っています。値を変えても、環境で切り替え直すまで反映されません。</Notice>}
      {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}
    </DialogShell>
  );
}
