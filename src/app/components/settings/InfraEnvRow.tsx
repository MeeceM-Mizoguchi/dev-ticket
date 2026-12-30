// プロジェクトの設定の「インフラ」の、1つの環境の行（KAIZEN202612-050）。動いている場所と、それに合う設定を出す。
// 「データベース」の欄は、動いている場所が何でも、Vercel に接続していなくても出す（KAIZEN202612-060。InfraDb.tsx）。
import { useEffect, useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { EnvDbLine } from "@/app/components/branches/EnvDbDialog";
import { Chip, MONO, SmallBtn } from "@/app/components/branches/parts";
import { useToast } from "@/app/contexts/ToastContext";
import { envUrlError, saveFlowUrl, saveSqlProdTarget, type FlowUrls } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { MEMO_MAX, PLACE_LABEL, PLACES, saveEnvPlace, type EnvPlaces, type InfraDbTarget, type InfraState, type Place } from "@/app/lib/infra";
import { submitOnEnter } from "@/app/lib/submitKey";
import { InfraDbSection } from "./InfraDb";
import { useInfraBusy } from "./infraBusy";
import type { EnvDeployView } from "./useEnvDeploys";
import { ErrorNote } from "./parts";
import { ServerDeploy } from "./ServerDeploy";
import { message } from "./VercelConnectForm";

const UNSET = "unset";
const fieldLabel = { display: "block", fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 6 } as const;

export function InfraEnvRow({ projectId, infra, branch, canEdit, first, onEditEnv, onChangeProd, deploy, onMakeUrl, onPlaces, onReload, onUrls, onChooseDb, onManageDbs, onSqlProd, onRegisterDb, onConfirmDb, onDirtyChange }: {
  projectId: string; infra: InfraState; branch: string; canEdit: boolean; first: boolean;
  /** 環境（main・production 以外）の「編集」。渡したときだけ出す（オーナー・管理者。KAIZEN202612-118） */
  onEditEnv?: () => void;
  /** 本番のブランチの「変更する」。本番の行で、変えられるときだけ渡す（KAIZEN202612-118） */
  onChangeProd?: () => void;
  /** Vercel にこの環境の画面を作らせている進み具合と、［URL を作る］（オーナー・管理者のときだけ渡す。KAIZEN202612-119） */
  deploy?: EnvDeployView; onMakeUrl?: () => void;
  onPlaces: (p: EnvPlaces) => void; onReload: () => Promise<void>; onUrls: (n: FlowUrls) => void;
  onChooseDb: () => void; onManageDbs: () => void; onSqlProd: (targetId: string | null) => void;
  /** この環境のための DB を登録する／どの SQL まで実行済みかを確かめる（KAIZEN202612-060） */
  onRegisterDb: () => void; onConfirmDb: (t: InfraDbTarget) => void;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const { toast } = useToast();
  const { repo } = infra;
  const now = infra.places[branch];
  const place = now.place;
  const savedUrl = infra.envUrls?.[branch] ?? "";
  const [url, setUrl] = useState(savedUrl);
  const [memo, setMemo] = useState(now.memo);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  // 保存と、そのあとの読み直しが終わるまで、ローディングのモーダルを出す（KAIZEN202612-109。前は欄の横の「保存しています」だった）
  useInfraBusy(busy, "設定を保存して、読み直しています");
  const busyRef = useRef(false); // BUG-05
  /** 変える先（null は未設定に戻す）。undefined なら確認を出していない */
  const [asking, setAsking] = useState<Place | null | undefined>(undefined);

  // 読み直して保存済みの値が変わったら、手を付けていない欄だけ合わせる
  const seen = useRef({ url: savedUrl, memo: now.memo });
  useEffect(() => {
    const prev = seen.current;
    seen.current = { url: savedUrl, memo: now.memo };
    setUrl(v => (v === prev.url ? savedUrl : v));
    setMemo(v => (v === prev.memo ? now.memo : v));
  }, [savedUrl, now.memo]);

  const hasMemo = !!place && place !== "vercel";
  const urlChanged = !!place && !!infra.envUrls && url.trim() !== savedUrl;
  const memoChanged = hasMemo && memo.trim() !== now.memo;
  const changed = canEdit && (urlChanged || memoChanged);
  /** サーバーの接続先の欄に、保存していない入力があるか */
  const [serverDirty, setServerDirty] = useState(false);
  useEffect(() => { onDirtyChange(changed || serverDirty); }, [changed, serverDirty]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try { await fn(); } catch (e) { setError(message(e)); } finally { busyRef.current = false; setBusy(false); }
  };
  const changePlace = (next: Place | null) => run(async () => {
    onPlaces(await saveEnvPlace({ projectId, repo, branch, place: next, memo: now.memo, before: now }));
    toast(next ? `${branch} の動いている場所を「${PLACE_LABEL[next]}」にしました` : `${branch} の動いている場所を、未設定に戻しました`);
    // 本番のブランチ・URL・候補は、場所によって変わる
    await onReload();
  });
  const pick = (v: string) => {
    const next = v === UNSET ? null : v as Place;
    if (next === place) return;
    if (place) setAsking(next); else void changePlace(next);
  };
  const save = () => run(async () => {
    const bad = urlChanged ? envUrlError(url) : null;
    if (bad) throw new Error(bad);
    if (memoChanged) {
      const text = memo.trim();
      const places = await saveEnvPlace({ projectId, repo, branch, place, memo: text, before: now });
      setMemo(places[branch]?.memo ?? text);
      onPlaces(places);
    }
    if (urlChanged) {
      const r = await saveFlowUrl({ projectId, repo, branch, url: url.trim() });
      setUrl(r.envUrls[branch] ?? "");
      onUrls(r);
    }
    toast(`${branch} の設定を保存しました`);
  });

  const isProd = branch === infra.prod.branch;
  // 「データベース」の欄があるときは、そちらで選ぶ（KAIZEN202612-060）
  const sqlProd = isProd && !infra.db ? infra.vercel?.sqlProd : null;
  const sqlTarget = sqlProd?.targets.find(t => t.id === sqlProd.targetId);
  const pickSqlProd = (id: string) => {
    if (id === (sqlProd?.targetId ?? UNSET)) return;
    void run(async () => {
      const r = await saveSqlProdTarget({ projectId, repo, prodTargetId: id === UNSET ? "" : id });
      onSqlProd(r.prodTargetId);
      toast(r.prodTargetId ? "SQLを流す本番DB を保存しました" : "SQLを流す本番DB を、選んでいない状態にしました");
    });
  };
  const shownUrl = infra.urls[branch] ?? "";
  const auto = infra.vercel?.urls[branch];
  /** 登録していないときに、Vercel・デプロイの記録から読み取って使っている URL（KAIZEN202612-107） */
  const readUrl = !savedUrl ? shownUrl : "";
  const id = `infra-${repo}-${branch}`.replace(/[^\w-]/g, "_");
  // ［URL を作る］を出すのは、動いている場所が Vercel・接続が使える・URL が無い・作っている最中ではない・本番のブランチではない、のすべてのとき（KAIZEN202612-119）
  const building = deploy?.state === "building";
  const canMakeUrl = !!onMakeUrl && place === "vercel" && infra.vercel?.state === "ok" && !savedUrl && !shownUrl && !building
    && branch !== infra.prod.branch && branch !== infra.prod.live;
  const deployNote = deploy && (deploy.state === "building"
    ? <p data-infra-deploying={branch} style={{ fontSize: 11.5, color: "#1D4ED8", marginTop: 4, lineHeight: 1.6 }}>{branch} の URL を作っています（Vercel にこの環境の画面を作らせています。数分かかります）</p>
    : <p data-infra-deploy-failed={branch} role="alert" style={{ fontSize: 11.5, color: "#B91C1C", marginTop: 4, lineHeight: 1.6, wordBreak: "break-word" }}>{branch} の URL を自動で作れませんでした。{deploy.message}</p>);
  /** URL の欄が出ていないとき（動いている場所を選ぶ前など）にも、進み具合は出す */
  const urlFieldShown = !!place && canEdit && !!infra.envUrls;
  const askText = asking !== undefined && place ? [
    `${branch} の動いている場所を、「${PLACE_LABEL[place]}」から「${asking ? PLACE_LABEL[asking] : "未設定"}」に変えます。`,
    place === "vercel"
      ? `Vercel の結びつけと、選んだ「つなぐ DB」は消さずに残し、${branch} では使わなくなります。Vercel の設定（環境変数・公開の設定）は変わりません。「Vercel」に戻すと、また使えます。`
      : `登録した URL とメモ${place === "server" ? "・サーバーの接続先・送った記録" : ""}は、消さずに残します。戻すと、また使えます。`,
    place === "vercel" && asking && isProd && infra.vercel?.canChangeProd ? "本番のブランチは、Vercel の設定ではなく、GitHub のデプロイの記録から決めるようになります。" : "",
  ].filter(Boolean).join("\n") : "";

  return (
    <div data-infra-env={branch} style={{ borderTop: first ? undefined : "1px solid rgba(26,23,20,0.10)", padding: "12px 0" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <div style={{ flex: "1 1 160px", minWidth: 0, display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 13.5, fontWeight: 700, fontFamily: MONO, color: "#1A1714", wordBreak: "break-all" }}>{branch}</span>
          {isProd && <Chip tone="prod">本番</Chip>}
          {onChangeProd && <SmallBtn onClick={onChangeProd} title="本番に出すブランチを選びます（Vercel の設定を変えます）">変更する</SmallBtn>}
          {onEditEnv && <SmallBtn onClick={onEditEnv} title="環境の「次に進む先」を変えます・一覧から外します">編集</SmallBtn>}
        </div>
        <div data-infra-place={branch} style={{ flex: "0 1 240px", minWidth: 180, pointerEvents: busy ? "none" : undefined, opacity: busy ? 0.5 : 1 }}>
          {canEdit
            ? <CustomSelect value={place ?? UNSET} onChange={pick} options={[{ value: UNSET, label: "未設定" }, ...PLACES.map(p => ({ value: p, label: PLACE_LABEL[p] }))]} />
            : <p style={{ fontSize: 13, color: place ? "#1A1714" : "#6B6458" }}>{place ? PLACE_LABEL[place] : "未設定"}</p>}
        </div>
      </div>

      {/* GitHub から読み取って自動でセットした環境は、根拠を出す（KAIZEN202612-059） */}
      {place && now.by === "auto" && (
        <p data-infra-auto={branch} style={{ marginTop: 6, fontSize: 11.5, color: "#6B6458", lineHeight: 1.7 }}>
          {now.reason || "GitHub から読み取って自動でセットしました"}。{canEdit && "違っていれば、選び直してください。"}
        </p>
      )}
      {!place && (
        <p data-infra-hint={branch} style={{ marginTop: 8, fontSize: 12, color: now.by === "user" ? "#6B6458" : "#92400E", lineHeight: 1.7 }}>
          {now.by === "user"
            ? (canEdit ? "未設定にしてあります。動いている場所を選ぶと、合う設定が出ます。" : "動いている場所は、未設定にしてあります。")
            : (canEdit ? "動いている場所を GitHub から読み取れなかったので、選んでください。" : "動いている場所を GitHub から読み取れませんでした。オーナー・管理者が選ぶと、合う設定が出ます。")}
        </p>
      )}

      {!urlFieldShown && deployNote}
      {place && (
        <div data-infra-fields={branch} style={{ display: "flex", flexDirection: "column", gap: 12, marginTop: 10 }}>
          {!canEdit ? (
            <div style={{ fontSize: 12, color: "#374151", lineHeight: 1.8, wordBreak: "break-word" }}>
              <p>URL：{shownUrl ? <a href={shownUrl} target="_blank" rel="noreferrer" style={{ color: "#2563EB", wordBreak: "break-all" }}>{shownUrl}</a> : "登録されていません"}</p>
              {hasMemo && <p style={{ whiteSpace: "pre-wrap" }}>メモ：{now.memo || "ありません"}</p>}
            </div>
          ) : <>
            {infra.envUrls && (
              // 読み取った URL は入力欄に入れない（入れて保存すると、登録した URL として固定され、Vercel 側の変更を追いかけなくなる）。
              // 登録していないときは、欄の上に「今の URL」として目立つ形で出す（KAIZEN202612-107）
              <div data-infra-url={branch}>
                {readUrl && (
                  <div data-infra-current-url={branch} style={{ marginBottom: 10 }}>
                    <p style={fieldLabel}>今の URL</p>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      <a href={readUrl} target="_blank" rel="noreferrer" style={{ fontSize: 14, fontWeight: 600, fontFamily: MONO, color: "#2563EB", wordBreak: "break-all" }}>{readUrl}</a>
                      <Chip tone="blue">{auto ? "Vercel から読み取り" : "デプロイの記録から読み取り"}</Chip>
                    </div>
                  </div>
                )}
                <label htmlFor={`${id}-url`} style={fieldLabel}>{readUrl ? "別の URL を使う（任意）" : "環境の URL"}</label>
                <input id={`${id}-url`} className={inputCls} value={url} placeholder={readUrl ? "空のままなら、上の URL を使います" : "https://example.com"} autoComplete="off" spellCheck={false} disabled={busy}
                  onChange={e => { setUrl(e.target.value); setError(""); }} onKeyDown={submitOnEnter(() => void save(), { enabled: changed })} />
                {savedUrl && auto && (
                  <p style={{ fontSize: 11, color: "#8A837B", marginTop: 4, lineHeight: 1.6, wordBreak: "break-all" }}>
                    空にして保存すると、Vercel から読み取った URL（{auto}）に戻ります。
                  </p>
                )}
                {!savedUrl && !shownUrl && !building && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 4 }}>
                    <p style={{ fontSize: 11, color: "#92400E", lineHeight: 1.6 }}>URL がまだ分かりません。登録してください。</p>
                    {canMakeUrl && <SmallBtn onClick={onMakeUrl!} title="Vercel にこの環境の画面を作らせて、できた URL を自動でセットします">URL を作る</SmallBtn>}
                  </div>
                )}
                {!shownUrl && deployNote}
              </div>
            )}
            {hasMemo && (
              <div>
                <label htmlFor={`${id}-memo`} style={fieldLabel}>メモ</label>
                <textarea id={`${id}-memo`} className={inputCls} value={memo} rows={3} maxLength={MEMO_MAX} disabled={busy} style={{ resize: "vertical" }}
                  placeholder="例：サーバーの契約先、リリースの手順、担当者など。パスワードは書かないでください"
                  onChange={e => { setMemo(e.target.value); setError(""); }} />
                <p style={{ fontSize: 11, color: "#8A837B", textAlign: "right" }}>{memo.length} / {MEMO_MAX}文字</p>
              </div>
            )}
            {(infra.envUrls || hasMemo) && <div><BtnPrimary onClick={() => void save()} disabled={!changed} loading={busy && changed}>保存する</BtnPrimary></div>}
          </>}
          {place === "server" && canEdit && <ServerDeploy projectId={projectId} repo={repo} branch={branch} onDirtyChange={setServerDirty} />}
          {place === "vercel" && infra.vercel?.dbs && (branch === infra.prod.branch || branch === infra.prod.live
            ? <p style={{ fontSize: 11.5, color: "#6B6458" }}>つなぐ DB は、本番では Vercel の設定のものを使います（Dev Ticket からは変えられません）。</p>
            : <EnvDbLine branch={branch} db={infra.vercel.dbs[branch]} onChange={canEdit && infra.vercel.state === "ok" ? onChooseDb : undefined} />)}
          {place === "vercel" && sqlProd && (
            <div data-sql-prod={branch} style={{ fontSize: 11.5, color: "#6B6458", lineHeight: 1.7 }}>
              <p style={fieldLabel}>SQLを流す本番DB</p>
              {!canEdit ? <p style={{ fontSize: 13, color: "#1A1714" }}>{sqlTarget?.name ?? "選んでいません"}</p> : sqlProd.targets.length ? (
                <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
                  <div style={{ flex: "0 1 320px", minWidth: 200, pointerEvents: busy ? "none" : undefined, opacity: busy ? 0.5 : 1 }}>
                    <CustomSelect value={sqlProd.targetId ?? UNSET} onChange={pickSqlProd}
                      options={[{ value: UNSET, label: "選んでいない" }, ...sqlProd.targets.map(t => ({ value: t.id, label: t.name }))]} />
                  </div>
                </div>
              ) : <p>「本番の DB」の印が付いた接続先が、まだありません。接続先を登録すると、ここで選べます。</p>}
              {canEdit && sqlTarget && !sqlTarget.registered && <p style={{ color: "#92400E" }}>「{sqlTarget.name}」に、SQLを流すための接続文字列がありません。接続先を編集して登録してください。</p>}
              {canEdit && sqlTarget?.registered && !sqlTarget.confirmed && <p style={{ color: "#92400E" }}>「{sqlTarget.name}」は、どの SQL まで実行済みかを、まだ確かめていません。</p>}
              <p style={{ margin: "4px 0 6px" }}>{branch} へマージするときに、SQL を流す先です。選んでも、Vercel の設定は変わらず、デプロイもしません。</p>
              {canEdit && <SmallBtn onClick={onManageDbs} disabled={busy}>DB の接続先を登録・編集</SmallBtn>}
            </div>
          )}
          {/* Vercel に接続しないと出ない設定。今の状態で次に何をすれば出るかを書く（KAIZEN202612-059） */}
          {place === "vercel" && !infra.vercel && !(isProd && infra.db) && (
            <p data-infra-vercel-next={branch} style={{ fontSize: 11.5, color: "#6B6458", lineHeight: 1.7 }}>
              {isProd ? "SQLを流す本番DB" : infra.db ? "環境がつなぐ DB の切り替え" : "つなぐ DB"}は、Vercel に接続すると選べます。{infra.db && !isProd && "SQL を流す DB は、下の「データベース」で、Vercel に接続しなくても選べます。"}{canEdit
                ? "この下の「Vercel のつなぎ先」で［Vercel に接続する］を押して Vercel のキーを貼り、このリポジトリの Vercel のプロジェクトを選んでください。"
                : "オーナー・管理者に、この画面の「Vercel のつなぎ先」で Vercel に接続するよう依頼してください。"}
            </p>
          )}
          {place === "vercel" && infra.vercel && infra.vercel.state !== "ok" && canEdit && (
            <p data-infra-vercel-next={branch} style={{ fontSize: 11.5, color: "#92400E", lineHeight: 1.7 }}>
              Vercel のキーが使えない状態のため、つなぐ DB を選べません。この下の「Vercel のつなぎ先」で、新しいキーを貼ってつなぎ直してください。
            </p>
          )}
        </div>
      )}
      {infra.db && (
        <div style={{ marginTop: 10 }}>
          <InfraDbSection projectId={projectId} repo={repo} branch={branch} isProd={isProd || branch === infra.prod.live} db={infra.db} canEdit={canEdit}
            onRegister={onRegisterDb} onManage={onManageDbs} onConfirm={onConfirmDb} onReload={onReload} />
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      {asking !== undefined && askText && (
        <ConfirmDialog title="動いている場所を変える" confirmLabel="変える" hasWarningText={false} zIndex={320} message={askText}
          // 確認を閉じてから保存を始める（ローディングのモーダルの裏に、確認を開いたままにしない。KAIZEN202612-109）
          onConfirm={() => { const next = asking; setAsking(undefined); void changePlace(next); }} onClose={() => setAsking(undefined)} />
      )}
    </div>
  );
}
