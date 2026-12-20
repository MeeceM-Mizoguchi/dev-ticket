// レンタルサーバーの接続先を登録する欄（KAIZEN202612-052）。
import { useEffect, useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { inputCls } from "@/app/lib/helpers";
import {
  DEFAULT_PORT, PROTOCOL_LABEL, saveServerTarget, type Protocol, type ServerEnv, type ServerState, type ServerTarget,
} from "@/app/lib/serverDeploy";
import { submitOnEnter } from "@/app/lib/submitKey";
import { ErrorNote } from "./parts";
import { message } from "./VercelConnectForm";

const label = { display: "block", fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 6 } as const;
export const hintStyle = { fontSize: 11, color: "#6B6458", marginTop: 4, lineHeight: 1.6 } as const;

export function ServerTargetForm({ env, target, onSaved, onCancel, onConflict, onDirtyChange }: {
  env: ServerEnv; target: ServerTarget | null; onSaved: (s: ServerState) => void; onCancel?: () => void;
  /** ほかの人が先に変えていたとき、今の設定を読み直す */
  onConflict: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
}) {
  const first = {
    protocol: target?.protocol ?? "sftp" as Protocol, host: target?.host ?? "", port: String(target?.port ?? DEFAULT_PORT.sftp), username: target?.username ?? "",
    password: "", remoteDir: target?.remoteDir ?? "", sourceDir: target?.sourceDir ?? "",
  };
  const [v, setV] = useState(first);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05
  const set = (p: Partial<typeof v>) => { setV(x => ({ ...x, ...p })); setError(""); };
  const dirty = (Object.keys(first) as (keyof typeof first)[]).some(k => v[k] !== first[k]);
  useEffect(() => { onDirtyChange(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onDirtyChange(false), []); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      onSaved(await saveServerTarget(env, { ...v, port: Number(v.port), before: target?.updatedAt ?? "" }));
    } catch (e) {
      setError(message(e));
      if ((e as { status?: number }).status === 409) await onConflict();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };
  // 標準のポートのままなら、方式に合わせて変える
  const setProtocol = (p: Protocol) => set({ protocol: p, ...(v.port === String(DEFAULT_PORT[v.protocol]) ? { port: String(DEFAULT_PORT[p]) } : {}) });

  const id = `server-${env.repo}-${env.branch}`.replace(/[^\w-]/g, "_");
  const field = (name: "host" | "port" | "username" | "password" | "remoteDir" | "sourceDir", text: string, placeholder: string, hint?: string) => (
    <div>
      <label htmlFor={`${id}-${name}`} style={label}>{text}</label>
      <input id={`${id}-${name}`} className={inputCls} value={v[name]} placeholder={placeholder} disabled={saving} spellCheck={false}
        type={name === "password" ? "password" : "text"} autoComplete={name === "password" ? "new-password" : "off"} inputMode={name === "port" ? "numeric" : undefined}
        onChange={e => set({ [name]: e.target.value })} onKeyDown={submitOnEnter(() => void save(), { enabled: dirty && !saving })} />
      {hint && <p style={hintStyle}>{hint}</p>}
    </div>
  );
  return (
    <div data-server-form="" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div>
        <p style={label}>方式</p>
        <div style={{ maxWidth: 240, pointerEvents: saving ? "none" : undefined }}>
          <CustomSelect value={v.protocol} options={(Object.keys(PROTOCOL_LABEL) as Protocol[]).map(p => ({ value: p, label: PROTOCOL_LABEL[p] }))} onChange={x => setProtocol(x as Protocol)} />
        </div>
        <p style={hintStyle}>暗号化されない FTP は選べません。パスワードとファイルの中身が、そのまま通信に流れるためです。</p>
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 96px", gap: 12 }}>
        {field("host", "サーバー名", "example.sakura.ne.jp")}{field("port", "ポート", String(DEFAULT_PORT[v.protocol]))}
      </div>
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 12 }}>
        {field("username", "ユーザー名", "サーバーのユーザー名")}
        {field("password", "パスワード", target ? "変えるときだけ入力します" : "", target ? "保存したパスワードは、表示しません" : "暗号化して保存し、画面には表示しません")}
      </div>
      {field("remoteDir", "サーバーの置き場所のフォルダ", "/home/ユーザー名/www", "このフォルダの中にだけ、ファイルを置きます")}
      {field("sourceDir", "送る元のフォルダ（リポジトリの中）", "例：public", "空のときは、リポジトリの直下から送ります")}
      {error && <ErrorNote>{error}</ErrorNote>}
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <BtnPrimary onClick={() => void save()} disabled={!dirty && !saving} loading={saving}>接続先を保存する</BtnPrimary>
        {onCancel && <BtnSecondary onClick={onCancel} disabled={saving}>やめる</BtnSecondary>}
      </div>
    </div>
  );
}
