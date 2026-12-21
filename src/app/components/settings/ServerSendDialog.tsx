// サーバーへ送る前の確認と、送っている間の進み具合のモーダル（KAIZEN202612-052）。
// 一覧を見て［送る］を押すまでは、サーバーに何も書かない。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Chip, Code, MONO, Notice, PrimaryBtn } from "@/app/components/branches/parts";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { StepProgressPanel } from "@/app/components/shared/StepProgress";
import {
  peekServerSend, planServerSend, resumeServerSend, startServerSend, stepServerSend, stopServerSend, type FailedFile, type SendPlan, type ServerEnv, type ServerSend,
} from "@/app/lib/serverDeploy";
import { ErrorNote } from "./parts";
import { message } from "./VercelConnectForm";

/** 一覧に出す行の上限（それより多い分は件数だけ出す） */
const SHOW = 300;
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
export const dateTime = (iso: string | null) =>
  (iso ? new Date(iso).toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : "—");
export const short = (sha: string) => sha.slice(0, 7);
const count = (n: number) => n.toLocaleString();
const sizeText = (n: number) => (n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)}MB` : `${Math.max(n ? 1 : 0, Math.round(n / 1024))}KB`);

function FileList({ title, tone, rows, max = 220 }: { title: string; tone?: "amber" | "red"; rows: { path: string; right?: ReactNode }[]; max?: number }) {
  if (!rows.length) return null;
  const [edge, head] = tone === "amber" ? ["#F5D9A8", "#FFF7E6"] : tone === "red" ? ["#F5C2C2", "#FEF2F2"] : ["rgba(26,23,20,0.12)", "#F9F8F6"];
  return (
    <div data-file-list={title} style={{ border: `1px solid ${edge}`, borderRadius: 10, overflow: "hidden", flexShrink: 0 }}>
      <p style={{ padding: "8px 12px", fontSize: 12, fontWeight: 700, color: "#374151", background: head }}>{title}（{count(rows.length)}件）</p>
      <ul style={{ maxHeight: max, overflowY: "auto", margin: 0, padding: 0, listStyle: "none" }}>
        {rows.slice(0, SHOW).map(r => (
          <li key={r.path} style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "5px 12px", borderTop: "1px solid rgba(26,23,20,0.06)", fontSize: 12 }}>
            <span style={{ flex: 1, minWidth: 0, fontFamily: MONO, wordBreak: "break-all", lineHeight: 1.6 }}>{r.path}</span>{r.right}
          </li>
        ))}
        {rows.length > SHOW && <li style={{ padding: "6px 12px", borderTop: "1px solid rgba(26,23,20,0.06)", fontSize: 12, color: "#6B6458" }}>ほか {count(rows.length - SHOW)}件</li>}
      </ul>
    </div>
  );
}
const withReason = (list: FailedFile[]) =>
  list.map(f => ({ path: f.p, right: <span style={{ flexShrink: 1, maxWidth: "55%", color: "#6B6458", lineHeight: 1.6 }}>{f.why}</span> }));

/** 送れたもの・送れなかったもの・残りの件数 */
export function SendResult({ send }: { send: ServerSend }) {
  const rest = send.total - send.processed;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <p data-send-counts="" style={{ display: "flex", flexWrap: "wrap", gap: "2px 16px", fontSize: 13, color: "#374151", lineHeight: 1.7 }}>
        <span>送れたもの <b>{count(send.sent)}件</b></span><span>送れなかったもの <b>{count(send.failed.length)}件</b></span>
        {rest > 0 && <span>まだ送っていないもの <b>{count(rest)}件</b></span>}
      </p>
      <FileList title="送れなかったファイル" tone="red" rows={withReason(send.failed)} max={160} />
    </div>
  );
}

export function ServerSendDialog({ env, resume, isProd: isProdEnv, onClose, onChanged }: {
  env: ServerEnv;
  /** 途中で止まった送信を続けるとき、その送信 */
  resume?: ServerSend;
  isProd: boolean;
  onClose: () => void;
  /** 送信の状態が変わった（記録を読み直す） */
  onChanged: () => void;
}) {
  const [all, setAll] = useState(false);
  const [plan, setPlan] = useState<SendPlan | null>(null);
  const [planError, setPlanError] = useState("");
  const [confirmed, setConfirmed] = useState(false);
  const [send, setSend] = useState<ServerSend | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // BUG-05
  const [stopping, setStopping] = useState(false);
  const stoppingRef = useRef(false); // BUG-05
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);

  const turn = useRef(0);
  const loadPlan = useCallback(async (full: boolean) => {
    const mine = ++turn.current;
    setPlan(null);
    setPlanError("");
    try {
      const p = await planServerSend(env, full);
      if (mine === turn.current && alive.current) setPlan(p);
    } catch (e) {
      if (mine === turn.current && alive.current) setPlanError(message(e));
    }
  }, [env.projectId, env.repo, env.branch]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { if (!resume) void loadPlan(all); }, [loadPlan, all]); // eslint-disable-line react-hooks/exhaustive-deps

  /** 終わるまで、続きを送り続ける */
  const drive = async (first: ServerSend) => {
    let now = first;
    let misses = 0;
    while (alive.current && now.state === "running") {
      try {
        const r = await stepServerSend(env, now.id);
        misses = 0;
        now = r.send;
        if (alive.current) setSend(now);
        if (r.busy) await sleep(2000);
      } catch (e) {
        // 通信が一度切れただけなら、続きから送れる
        if (++misses >= 4) throw e;
        await sleep(3000);
      }
    }
  };
  // 続きを送る呼び出しは1回が約10秒かかるので、そのあいだも件数を動かす
  const sendingId = busy && send?.state === "running" ? send.id : null;
  useEffect(() => {
    if (!sendingId) return;
    let on = true;
    void (async () => {
      while (on) {
        await sleep(1500);
        if (!on) return;
        const r = await peekServerSend(env, sendingId).catch(() => null);
        if (on && r) setSend(s => (s?.id === r.send.id && s.state === "running" && r.send.state === "running" && r.send.processed > s.processed ? r.send : s));
      }
    })();
    return () => { on = false; };
  }, [sendingId]); // eslint-disable-line react-hooks/exhaustive-deps

  const go = async (begin: () => Promise<{ send: ServerSend }>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError("");
    try {
      const r = await begin();
      setSend(r.send);
      await drive(r.send);
    } catch (e) {
      if (alive.current) setError(message(e));
    } finally {
      busyRef.current = false;
      stoppingRef.current = false;
      if (alive.current) { setBusy(false); setStopping(false); }
      onChanged();
    }
  };
  const stop = async () => {
    if (!send || stoppingRef.current) return;
    stoppingRef.current = true;
    setStopping(true);
    try { await stopServerSend(env, send.id); } catch (e) { setError(message(e)); stoppingRef.current = false; setStopping(false); }
  };

  const isProd = plan?.isProd ?? isProdEnv;
  const prodCheck = isProd && (
    <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "10px 12px", borderRadius: 10, background: "#FEF2F2", border: "1px solid #FECACA", fontSize: 13, fontWeight: 600, color: "#991B1B", cursor: "pointer", lineHeight: 1.6 }}>
      <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} disabled={busy} style={{ marginTop: 4, accentColor: "#DC2626" }} />
      本番のサーバーの内容が変わります
    </label>
  );
  const title = `${env.branch} をサーバーへ送る`;

  // ── 送っている間・終わったあと ──
  const shown = send ?? resume;
  if (shown) {
    const running = busy && !!send;
    const ok = shown.state === "done";
    const resumeFrom = () => (send?.state === "running" ? Promise.resolve({ send }) : resumeServerSend(env, shown.id, confirmed));
    return (
      <DialogShell title={title} onClose={onClose} busy={busy} zIndex={320} minHeight={0}
        footer={<>
          {running ? <BtnSecondary onClick={() => void stop()} loading={stopping}>{stopping ? "止めています" : "止める"}</BtnSecondary>
            : <BtnSecondary onClick={onClose} disabled={busy}>閉じる</BtnSecondary>}
          {!running && !ok && <PrimaryBtn onClick={() => void go(resumeFrom)} loading={busy} disabled={isProd && !confirmed}>残りを送る</PrimaryBtn>}
        </>}>
        <p style={{ fontSize: 12.5, color: "#6B6458", lineHeight: 1.7, wordBreak: "break-word" }}>コミット <Code>{short(shown.commit)}</Code> {shown.commitMessage}</p>
        {send && (running || ok) && (
          <StepProgressPanel
            steps={[{
              key: "send", state: running ? "running" : "done", percent: shown.total ? Math.floor((shown.processed / shown.total) * 100) : 0,
              text: running ? `ファイルを送っています（${count(shown.processed)} / ${count(shown.total)}件）` : `ファイルを送りました（${count(shown.total)}件）`,
            }]}
            note={running ? "終わるまで、この画面を閉じないでください。途中で閉じても、残りから続けられます。" : undefined} />
        )}

        {!running && ok && (
          <p role="status" style={{ fontSize: 13, color: "#15803D", background: "#ECFDF3", borderRadius: 8, padding: "9px 12px", lineHeight: 1.7 }}>
            送り終わりました。コミット {short(shown.commit)} までの内容が、{env.branch} のサーバーに入っています。
          </p>
        )}
        {!running && !ok && <>
          <div role="alert"><Notice tone={send ? "red" : "amber"}>{shown.message ?? "途中で止まりました。"}［残りを送る］を押すと、送れなかったものと、まだのものだけを送ります。</Notice></div>
          <SendResult send={shown} />
          {prodCheck}
        </>}
        {error && <ErrorNote>{error}</ErrorNote>}
      </DialogShell>
    );
  }

  // ── 送る前 ──
  const total = plan?.files.reduce((n, f) => n + f.size, 0) ?? 0;
  const added = plan?.files.filter(f => f.added).length ?? 0;
  const again = () => { setError(""); setConfirmed(false); void loadPlan(all); };
  return (
    <DialogShell title={title} onClose={onClose} busy={busy} size="lg" zIndex={320}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={busy}>やめる</BtnSecondary>
        {planError || error ? <PrimaryBtn onClick={again} disabled={busy}>一覧を出し直す</PrimaryBtn> : (
          <PrimaryBtn onClick={() => plan && void go(() => startServerSend(env, plan, all, confirmed))} loading={busy} disabled={!plan?.files.length || (isProd && !confirmed)}>
            送る{plan?.files.length ? `（${count(plan.files.length)}件）` : ""}
          </PrimaryBtn>
        )}
      </>}>
      {planError ? <ErrorNote>{planError}</ErrorNote> : !plan ? <div style={{ padding: "30px 0" }}><InlineLoading /></div> : <>
        <dl style={{ display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "6px 16px", fontSize: 13, color: "#1A1714", lineHeight: 1.7 }}>
          <dt style={{ color: "#6B6458" }}>送る内容</dt>
          <dd style={{ wordBreak: "break-word" }}><Code>{env.branch}</Code> の <Code>{short(plan.commit)}</Code> {plan.message} <span style={{ fontSize: 12, color: "#6B6458" }}>（{dateTime(plan.committedAt)}）</span></dd>
          <dt style={{ color: "#6B6458" }}>送り先</dt><dd style={{ wordBreak: "break-all" }}>{plan.to} {isProd && <Chip tone="prod">本番</Chip>}</dd>
          <dt style={{ color: "#6B6458" }}>送る範囲</dt>
          <dd>
            {plan.canDiff ? (
              <span style={{ display: "inline-flex", gap: "4px 16px", flexWrap: "wrap" }}>
                {([[false, "前回との違いだけ"], [true, "全部を送り直す"]] as const).map(([v, text]) => (
                  <label key={text} style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer" }}>
                    <input type="radio" name="send-range" checked={all === v} disabled={busy} onChange={() => { setAll(v); setConfirmed(false); }} style={{ accentColor: "#059669" }} />{text}
                  </label>
                ))}
              </span>
            ) : "全部"}
            {plan.base && <span style={{ display: "block", fontSize: 12, color: "#6B6458" }}>前回：{short(plan.base)}（{dateTime(plan.baseAt)}）</span>}
            {!plan.canDiff && <span style={{ display: "block", fontSize: 12, color: "#6B6458" }}>{plan.baseLost ? "前回送ったコミットが GitHub に無くなっているため、全部を送ります" : "この送り先へは、まだ送り終えたことが無いため、全部を送ります"}</span>}
          </dd>
        </dl>
        {plan.needsBuild && <Notice tone="amber">送る元のフォルダに package.json があります。この機能はビルドをしないので、React などの場合は、動く形ではなく、ソースのままサーバーに置かれます。</Notice>}
        {plan.files.length ? (
          <FileList title={plan.canDiff ? `送るファイル：追加 ${count(added)}件・${all ? "上書き" : "変更"} ${count(plan.files.length - added)}件、${sizeText(total)}` : `送るファイル：${sizeText(total)}`}
            rows={plan.files.map(f => ({
              path: f.path,
              right: (
                <span style={{ flexShrink: 0, display: "inline-flex", alignItems: "center", gap: 8, color: "#6B6458" }}>
                  {plan.canDiff && <Chip tone={f.added ? "green" : "blue"}>{f.added ? "追加" : all ? "上書き" : "変更"}</Chip>}{sizeText(f.size)}
                </span>
              ),
            }))} />
        ) : (
          <p role="status" style={{ fontSize: 13, color: "#374151", background: "#F4F5F6", borderRadius: 8, padding: "10px 12px" }}>
            {plan.canDiff ? "前回送ったあとに、変わったファイルはありません。" : "送るファイルがありません。送る元のフォルダを確かめてください。"}
          </p>
        )}
        <FileList title="GitHub では消えたが、サーバーには残るファイル" tone="amber" rows={plan.left.map(path => ({ path }))} max={130} />
        <FileList title="送れないファイル" tone="amber" rows={withReason(plan.unsendable)} max={130} />
        <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>
          サーバーにしか無いファイルは、消しません。同じ名前のファイルは上書きします。
          {plan.excluded > 0 && `.git・.github・.env で始まるもの・node_modules の ${count(plan.excluded)}件は、送りません。`}
        </p>
        {plan.files.length > 0 && prodCheck}
        {error && <ErrorNote>{error}</ErrorNote>}
      </>}
    </DialogShell>
  );
}
