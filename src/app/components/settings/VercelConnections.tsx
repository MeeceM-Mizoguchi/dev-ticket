// 組織の Vercel の接続（KAIZEN202612-050）。新しく登録するモーダルと、名前・キー・使っている所を管理するモーダル。オーナー・管理者だけが開ける。
import { useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { Chip, SmallBtn } from "@/app/components/branches/parts";
import { useToast } from "@/app/contexts/ToastContext";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { disconnectVercel, linkVercel, renameVercel, VERCEL_STATE_TEXT, type VercelConnection, type VercelUsage } from "@/app/lib/vercel";
import { Box, day, message, SOON_DAYS, VercelConnectForm } from "./VercelConnectForm";

export const connectionLabel = (c: Pick<VercelConnection, "name" | "teamName">) => c.name || c.teamName || "Vercel";
/** キーの期限が近いか */
export const expiresSoon = (c: Pick<VercelConnection, "expiresAt" | "state">) =>
  c.state === "ok" && !!c.expiresAt && new Date(c.expiresAt).getTime() - Date.now() < SOON_DAYS * 86_400_000;

/** Vercel に新しく接続する。connection を渡すと、その接続のキーを入れ替える */
export function VercelConnectDialog({ orgId, connection, zIndex = 320, onClose, onConnected }: {
  orgId?: string | null; connection?: VercelConnection; zIndex?: number; onClose: () => void;
  onConnected: (r: { projects: number; connectionId?: string }) => void | Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  return (
    <DialogShell title={connection ? `「${connectionLabel(connection)}」のキーを入れ替える` : "Vercel に新しく接続する"} size="lg" minHeight={0} zIndex={zIndex}
      busy={busy} confirmClose={dirty} onClose={onClose} footer={<BtnSecondary onClick={onClose} disabled={busy}>キャンセル</BtnSecondary>}>
      <p style={{ fontSize: 12, color: "#374151", lineHeight: 1.8 }}>
        {connection ? "この接続を使っているプロジェクトは、そのまま新しいキーを使います。同じチームのキーを貼ってください。"
          : "登録した接続は、同じ組織のほかのプロジェクトでも選ぶだけで使えます。"}
      </p>
      <div>
        <VercelConnectForm orgId={orgId} connectionId={connection?.id} askName={!connection} onBusyChange={setBusy} onDirtyChange={setDirty}
          onConnected={async r => { await onConnected(r); onClose(); }} />
      </div>
    </DialogShell>
  );
}

const usageText = (u: VercelUsage) => `${u.repo} → ${u.vercelProjectName}（${u.projects.length ? `プロジェクト：${u.projects.join("・")}` : "どのプロジェクトにも登録されていません"}）`;

export function VercelConnectionsDialog({ orgId, connections, onClose, onChanged }: {
  orgId?: string | null; connections: VercelConnection[]; onClose: () => void;
  /** 接続・結びつけが変わった（一覧を読み直す） */
  onChanged: () => void | Promise<void>;
}) {
  const { toast } = useToast();
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const [dialog, setDialog] = useState<"new" | VercelConnection | null>(null);
  const [removing, setRemoving] = useState<VercelConnection | null>(null);
  const [unlinking, setUnlinking] = useState<{ of: string; usage: VercelUsage } | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false); // BUG-05

  /** 終わったら true。読み直しが終わるまで busy のまま（押したボタンのぐるぐるを出し続ける） */
  const run = async (id: string, fn: () => Promise<string>) => {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    setErrors(m => ({ ...m, [id]: "" }));
    let ok = false;
    try { toast(await fn()); ok = true; } catch (e) { setErrors(m => ({ ...m, [id]: message(e) })); }
    try { await onChanged(); } finally { busyRef.current = false; setBusy(false); }
    return ok;
  };
  const rename = async (c: VercelConnection) => {
    const ok = await run(c.id, async () => {
      const { name } = await renameVercel(orgId, { connectionId: c.id, name: renaming!.name.trim() });
      return `接続の名前を「${name}」に変えました`;
    });
    if (ok) setRenaming(null);
  };
  const askRemove = (c: VercelConnection) => {
    if (c.usedBy.length) setErrors(m => ({ ...m, [c.id]: "使っている所があるので、外せません。先に、下の「使っている所」の結びつけを外すか、そのプロジェクトで別の接続に変えてください。" }));
    else setRemoving(c);
  };

  return (
    <>
      <DialogShell title="Vercel の接続" size="lg" minHeight={0} zIndex={320} busy={busy} confirmClose={!!renaming} onClose={onClose}
        footer={<><BtnSecondary onClick={onClose} disabled={busy}>閉じる</BtnSecondary><BtnPrimary onClick={() => setDialog("new")} disabled={busy}>新しく接続する</BtnPrimary></>}>
        <p style={{ fontSize: 12, color: "#374151", lineHeight: 1.8 }}>接続は組織で共通です。ここで変えると、使っているすべてのプロジェクトに効きます。</p>
        {!connections.length && <p style={{ fontSize: 12, color: "#6B6458" }}>登録した接続はありません。</p>}
        {connections.map(c => {
          const edit = renaming?.id === c.id ? renaming : null;
          const canSave = !!edit?.name.trim() && edit.name.trim() !== c.name;
          return (
            <div key={c.id} data-vercel-connection={c.name ?? ""} style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 10, padding: "12px 14px", fontSize: 12, color: "#374151", lineHeight: 1.8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                {edit ? <>
                  <div style={{ flex: "1 1 200px", minWidth: 0 }}>
                    <input className={inputCls} aria-label="接続の名前" value={edit.name} maxLength={50} autoFocus autoComplete="off" disabled={busy}
                      onChange={e => setRenaming({ id: c.id, name: e.target.value })} onKeyDown={submitOnEnter(() => void rename(c), { enabled: canSave })} />
                  </div>
                  <SmallBtn onClick={() => void rename(c)} disabled={!canSave || busy} loading={busy}>保存する</SmallBtn>
                  <SmallBtn onClick={() => setRenaming(null)} disabled={busy}>やめる</SmallBtn>
                </> : <>
                  <p style={{ flex: "1 1 200px", minWidth: 0, fontSize: 13, fontWeight: 700, color: "#1A1714", wordBreak: "break-word" }}>{connectionLabel(c)}</p>
                  <SmallBtn onClick={() => setRenaming({ id: c.id, name: c.name ?? "" })} disabled={busy}>名前を変える</SmallBtn>
                  <SmallBtn onClick={() => setDialog(c)} disabled={busy}>キーを入れ替える</SmallBtn>
                  <SmallBtn onClick={() => askRemove(c)} disabled={busy}>接続を外す</SmallBtn>
                </>}
              </div>
              <p style={{ color: "#6B6458" }}>
                {c.teamName ? `チーム：${c.teamName}　` : ""}キーの期限：{c.expiresAt ? day(c.expiresAt) : "なし"}　接続した人：{c.connectedByName || "不明"}（{day(c.connectedAt)}）{" "}
                {c.state !== "ok" && <Chip tone="amber">つなぎ直しが必要です</Chip>}
                {expiresSoon(c) && <Chip tone="amber">期限が近づいています</Chip>}
              </p>
              {c.state !== "ok" && <p style={{ color: "#B91C1C" }}>{VERCEL_STATE_TEXT[c.state]}［キーを入れ替える］から、新しいキーを貼ってください。</p>}
              {errors[c.id] && <div style={{ margin: "6px 0" }}><Box tone="red">{errors[c.id]}</Box></div>}
              <p style={{ fontWeight: 600, marginTop: 4 }}>使っている所{c.usedBy.length ? "" : "：ありません"}</p>
              {c.usedBy.map(u => (
                <div key={u.repo} data-vercel-usage={u.repo} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", padding: "3px 0" }}>
                  <span style={{ flex: "1 1 220px", minWidth: 0, wordBreak: "break-word" }}>{usageText(u)}</span>
                  <SmallBtn onClick={() => setUnlinking({ of: c.id, usage: u })} disabled={busy}>結びつけを外す</SmallBtn>
                </div>
              ))}
            </div>
          );
        })}
      </DialogShell>

      {dialog && (
        <VercelConnectDialog orgId={orgId} connection={dialog === "new" ? undefined : dialog} zIndex={330} onClose={() => setDialog(null)}
          onConnected={async r => { toast(`Vercel につながりました（読めるプロジェクトは ${r.projects}件）`); await onChanged(); }} />
      )}
      {removing && (
        <ConfirmDialog title="Vercel の接続を外す" confirmLabel="外す" hasWarningText={false} zIndex={340} onClose={() => setRemoving(null)}
          onConfirm={() => run(removing.id, async () => { await disconnectVercel(orgId, removing.id); return `「${connectionLabel(removing)}」を外しました`; })}
          message={`「${connectionLabel(removing)}」の保存したキーを消します。Vercel の設定は変わりません。\nキーそのものは Vercel に残るので、使わないときは Vercel の画面で消してください。`} />
      )}
      {unlinking && (
        <ConfirmDialog title="Vercel のプロジェクトとの結びつけを外す" confirmLabel="外す" hasWarningText={false} zIndex={340} onClose={() => setUnlinking(null)}
          onConfirm={() => run(unlinking.of, async () => {
            await linkVercel(orgId, { repo: unlinking.usage.repo, vercelProjectId: "" });
            return `${unlinking.usage.repo} の結びつけを外しました`;
          })}
          message={`${usageText(unlinking.usage)} の結びつけを外します。\n${unlinking.usage.projects.length ? "このリポジトリを使うすべてのプロジェクトで、Vercel から読み取った本番のブランチ・URL と、つなぐ DB の表示が無くなります。" : ""}Vercel の設定は変わりません。`} />
      )}
    </>
  );
}
