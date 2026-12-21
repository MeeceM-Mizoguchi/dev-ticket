// 「レンタルサーバー」を選んだ環境の、接続先の登録と送信（KAIZEN202612-052）。オーナー・管理者にだけ出す。
import { useCallback, useEffect, useRef, useState } from "react";
import { Chip, SmallBtn } from "@/app/components/branches/parts";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { useToast } from "@/app/contexts/ToastContext";
import {
  checkServer, deleteServerTarget, fetchServerState, PROTOCOL_LABEL, type ServerEnv, type ServerSend, type ServerState,
} from "@/app/lib/serverDeploy";
import { ErrorNote } from "./parts";
import { dateTime, SendResult, ServerSendDialog, short } from "./ServerSendDialog";
import { hintStyle, ServerTargetForm } from "./ServerTargetForm";
import { message } from "./VercelConnectForm";

const STATE: Record<ServerSend["state"], { text: string; tone: "green" | "amber" | "blue" }> = {
  done: { text: "送り終わり", tone: "green" }, running: { text: "送信中", tone: "blue" },
  failed: { text: "失敗あり", tone: "amber" }, stopped: { text: "途中で止まった", tone: "amber" },
};
/** 記録を、はじめに出す件数 */
const RECENT = 3;

export function ServerDeploy({ projectId, repo, branch, onDirtyChange }: ServerEnv & { onDirtyChange: (dirty: boolean) => void }) {
  const env: ServerEnv = { projectId, repo, branch };
  const { toast } = useToast();
  /** undefined は読み込み中、null は DB の準備がまだ */
  const [state, setState] = useState<ServerState | null | undefined>(undefined);
  const [isProd, setIsProd] = useState(false);
  const [error, setError] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState<"check" | "delete" | null>(null);
  const busyRef = useRef(false); // BUG-05
  const [key, setKey] = useState<{ key: string; savedKey: string | null } | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [sending, setSending] = useState<{ resume?: ServerSend } | null>(null);
  const [showAll, setShowAll] = useState(false);

  const turn = useRef(0);
  const load = useCallback(async () => {
    const mine = ++turn.current;
    try {
      const r = await fetchServerState({ projectId, repo, branch });
      if (mine !== turn.current) return;
      setState(r);
      setIsProd(!!r?.isProd);
      setError("");
    } catch (e) {
      if (mine === turn.current) setError(message(e));
    }
  }, [projectId, repo, branch]);
  useEffect(() => { void load(); return () => { turn.current++; }; }, [load]);
  // ［読み直す］を押した間は、押したボタンにぐるぐるを出す（KAIZEN202612-069）
  const [reloading, setReloading] = useState(false);
  const reloadingRef = useRef(false); // BUG-05
  const reload = async () => {
    if (reloadingRef.current) return;
    reloadingRef.current = true;
    setReloading(true);
    try { await load(); } finally { reloadingRef.current = false; setReloading(false); }
  };

  const run = async (what: "check" | "delete", fn: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(what);
    setError("");
    try { await fn(); } catch (e) { setError(message(e)); } finally { busyRef.current = false; setBusy(null); }
  };
  const check = (acceptKey?: string) => run("check", async () => {
    const r = await checkServer(env, acceptKey);
    if (r.ok) { setState(r); toast(`${branch} のサーバーにつながりました`); return; }
    if ("key" in r) setKey(r); else setError(r.error);
  });

  if (state === undefined) return error
    ? <div data-server-deploy={branch}><ErrorNote>{error}</ErrorNote><div style={{ marginTop: 8 }}><SmallBtn onClick={() => void reload()} loading={reloading}>読み直す</SmallBtn></div></div>
    : <InlineLoading />;
  if (state === null) return <p data-server-deploy={branch} style={hintStyle}>サーバーへ送る機能は、準備（データベースの更新）がまだ終わっていません。</p>;

  const { target, sends } = state;
  const checked = !!target?.checkedAt;
  const last = sends.find(s => s.state === "done");
  const now = sends[0];
  const stuck = now && (now.state === "failed" || now.state === "stopped") ? now : null;
  const dt = { color: "#6B6458" } as const;

  return (
    <div data-server-deploy={branch} style={{ border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, padding: "12px 14px", background: "#FCFBFA", display: "flex", flexDirection: "column", gap: 10 }}>
      <div>
        <p style={{ fontSize: 13, fontWeight: 700, color: "#1A1714" }}>サーバーへ送る</p>
        <p style={hintStyle}>{branch} のファイルを、GitHub からサーバーへ送ります。［送る］を押したときだけ送り、マージしても自動では送りません。</p>
      </div>

      {!target || editing ? (
        <ServerTargetForm env={env} target={target} onDirtyChange={onDirtyChange} onCancel={target ? () => setEditing(false) : undefined} onConflict={load}
          onSaved={s => { setState(s); setEditing(false); setError(""); toast(`${branch} の接続先を保存しました`); }} />
      ) : <>
        <dl style={{ display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "4px 14px", fontSize: 12.5, color: "#1A1714", lineHeight: 1.7 }}>
          <dt style={dt}>接続先</dt><dd style={{ wordBreak: "break-all" }}>{PROTOCOL_LABEL[target.protocol]}：{target.username}@{target.host}（ポート {target.port}）</dd>
          <dt style={dt}>置き場所</dt><dd style={{ wordBreak: "break-all" }}>{target.remoteDir}</dd>
          <dt style={dt}>送る元</dt><dd style={{ wordBreak: "break-all" }}>{target.sourceDir || "リポジトリの直下"}</dd>
          <dt style={dt}>接続</dt><dd>{checked ? `確かめました（${dateTime(target.checkedAt)}）` : <span style={{ color: "#B45309" }}>まだ確かめていません</span>}</dd>
          <dt style={dt}>前回送った内容</dt><dd style={{ wordBreak: "break-word" }}>{last ? `${short(last.commit)} ${last.commitMessage}（${dateTime(last.finishedAt)}）` : "まだ送り終えたことはありません"}</dd>
        </dl>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <BtnPrimary onClick={() => setSending({})} disabled={!checked || !!busy || now?.state === "running"}>送る</BtnPrimary>
          <SmallBtn onClick={() => void check()} disabled={!!busy} loading={busy === "check"}>{busy === "check" ? "確かめています" : "接続を確かめる"}</SmallBtn>
          <SmallBtn onClick={() => { setError(""); setEditing(true); }} disabled={!!busy}>接続先を変える</SmallBtn>
          <SmallBtn onClick={() => setDeleting(true)} disabled={!!busy}>接続先を消す</SmallBtn>
        </div>
        {!checked && <p style={hintStyle}>［接続を確かめる］でつながると、送れるようになります。</p>}
      </>}

      {now?.state === "running" && !sending && (
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: "#1E40AF", background: "#EFF6FF", borderRadius: 8, padding: "8px 12px" }}>
          <span style={{ flex: 1, minWidth: 180 }}>{now.by || "ほかの人"}さんが送っています（{now.processed.toLocaleString()} / {now.total.toLocaleString()}件）</span>
          <SmallBtn onClick={() => void reload()} loading={reloading}>読み直す</SmallBtn>
        </div>
      )}
      {stuck && target && !editing && !sending && (
        <div data-send-stuck="" style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 12, color: "#92400E", background: "#FFF7E6", border: "1px solid #F5D9A8", borderRadius: 8, padding: "8px 12px", lineHeight: 1.7 }}>
          <span style={{ flex: 1, minWidth: 180 }}>前回の送信が、途中で止まっています（{stuck.sent.toLocaleString()} / {stuck.total.toLocaleString()}件）。サーバーには、新しいファイルと前のファイルが混ざっているおそれがあります。</span>
          <SmallBtn onClick={() => setSending({ resume: stuck })} disabled={!checked || !!busy}>残りを送る</SmallBtn>
        </div>
      )}
      {error && <ErrorNote>{error}</ErrorNote>}

      {sends.length > 0 && (
        <div data-send-history="">
          <p style={{ fontSize: 12, fontWeight: 700, color: "#374151", marginBottom: 4 }}>送った記録</p>
          <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
            {(showAll ? sends : sends.slice(0, RECENT)).map(s => <HistoryRow key={s.id} send={s} />)}
          </ul>
          {sends.length > RECENT && (
            <div style={{ marginTop: 6 }}><SmallBtn onClick={() => setShowAll(v => !v)}>{showAll ? `新しい${RECENT}件だけにする` : `前の記録も見る（${sends.length - RECENT}件）`}</SmallBtn></div>
          )}
        </div>
      )}

      {key && (
        <ConfirmDialog title={key.savedKey ? "サーバーの鍵が変わっています" : "サーバーの鍵を確かめる"} hasWarningText={false} zIndex={320}
          confirmLabel={key.savedKey ? "新しい鍵でつなぐ" : "このサーバーでよい"} confirmColor={key.savedKey ? "#DC2626" : "#059669"}
          message={key.savedKey
            ? "前に確かめたときと、サーバーの鍵が違います。サーバーの引っ越しや入れ替えの予定が無ければ、別のサーバーにつながっているおそれがあります。サーバー会社の案内を確かめてください。"
            : "初めてつなぐサーバーです。サーバー会社の案内に鍵の指紋があれば、下のものと同じかを確かめてください。次からは、鍵が変わっていたら送らずに止めます。"}
          extra={
            <dl style={{ display: "grid", gap: 4, marginTop: 12, fontSize: 12, color: "#1A1714" }}>
              {key.savedKey && <><dt style={dt}>前に確かめた指紋</dt><dd style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all", marginBottom: 6 }}>{key.savedKey}</dd></>}
              <dt style={dt}>{key.savedKey ? "今の指紋" : "鍵の指紋"}</dt><dd data-fingerprint="" style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>{key.key}</dd>
            </dl>
          }
          onConfirm={() => check(key.key)} onClose={() => setKey(null)} />
      )}
      {deleting && (
        <ConfirmDialog title="接続先を消す" confirmLabel="消す" zIndex={320}
          message={`${branch} の接続先と、保存したパスワードを消します。サーバーのファイルと、送った記録は残ります。`}
          onConfirm={() => run("delete", async () => { setState(await deleteServerTarget(env)); toast(`${branch} の接続先を消しました`); })} onClose={() => setDeleting(false)} />
      )}
      {sending && <ServerSendDialog env={env} resume={sending.resume} isProd={isProd} onClose={() => setSending(null)} onChanged={() => void load()} />}
    </div>
  );
}

function HistoryRow({ send }: { send: ServerSend }) {
  const [open, setOpen] = useState(false);
  const s = STATE[send.state];
  const detail = send.state === "failed" || send.state === "stopped";
  return (
    <li data-send-row={send.state} style={{ borderTop: "1px solid rgba(26,23,20,0.08)", padding: "7px 0", fontSize: 12, color: "#374151", lineHeight: 1.7 }}>
      <div style={{ display: "flex", alignItems: "center", gap: "2px 10px", flexWrap: "wrap" }}>
        <Chip tone={s.tone}>{s.text}</Chip>
        <span>{dateTime(send.startedAt)}</span><span>{send.by || "—"}</span>
        <span style={{ fontFamily: "var(--font-mono)" }}>{short(send.commit)}</span>
        <span>{send.state === "done" ? "" : `${send.sent.toLocaleString()} / `}{send.total.toLocaleString()}件（{send.base ? "違いだけ" : "全部"}）</span>
        {detail && <SmallBtn onClick={() => setOpen(v => !v)}>{open ? "閉じる" : "内容を見る"}</SmallBtn>}
      </div>
      {open && detail && (
        <div style={{ marginTop: 6 }}>
          {send.message && <p style={{ color: "#92400E", marginBottom: 4 }}>{send.message}</p>}
          <SendResult send={send} />
        </div>
      )}
    </li>
  );
}
