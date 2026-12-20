// ファイルの保存先を選んで保存する欄（KAIZEN202612-051）。組織の設定と、プロジェクトだけの設定の両方で使う。
import { Children, useEffect, useRef, useState, type ReactNode } from "react";
import { FolderOpen, HardDrive, Loader2 } from "lucide-react";
import { SmallBtn } from "@/app/components/branches/parts";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import {
  resolveGoogleFolder, saveDestination, type DestinationState, type DriveDestination, type GoogleDriveMode,
} from "@/app/lib/googleDrive";
import { isPickerConfigured, pickSharedFolder } from "@/app/lib/googlePicker";
import { ErrorNote } from "./parts";

type Scope = "project" | "org";
type Choice = GoogleDriveMode | "inherit";

const MODES: { value: GoogleDriveMode; label: string; desc: string }[] = [
  { value: "off", label: "使わない", desc: "ファイルボックスに「Googleアプリ」ボタンを出しません" },
  { value: "shared_drive", label: "共有ドライブに保存する", desc: "ファイルの所有者が、共有ドライブを持つ組織になります。担当者が退職してもファイルは残ります" },
  { value: "my_drive", label: "各メンバーの個人ドライブに保存する", desc: "Google Workspace が無くても使えますが、作成者のアカウントが削除されると開けなくなります" },
];

/** 保存先の表示。例：共有ドライブの「お客様A」 */
export function destinationLabel(d: DriveDestination): string {
  if (d.mode === "shared_drive") return `共有ドライブの「${d.sharedDriveName ?? "フォルダ未設定"}」`;
  return d.mode === "my_drive" ? "各メンバーの個人ドライブ" : "Googleドライブを使わない";
}

const note = { margin: "8px 0 0", fontSize: 11, color: "#6B6458", lineHeight: 1.7 } as const;

function Option({ name, checked, label, desc, disabled, onPick, children }: {
  name: string; checked: boolean; label: string; desc?: string; disabled?: boolean; onPick: () => void; children?: ReactNode;
}) {
  return (
    <div style={{ borderRadius: 10, background: checked ? "#ECFDF5" : "#FAFAF8", border: `1px solid ${checked ? "#A7F3D0" : "rgba(26,23,20,0.07)"}`, transition: "all 0.15s" }}>
      <label style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "12px 14px", cursor: disabled ? "default" : "pointer" }}>
        <input type="radio" name={name} checked={checked} disabled={disabled} onChange={onPick} style={{ marginTop: 3, accentColor: "#059669" }} />
        <span style={{ minWidth: 0 }}>
          <span style={{ display: "block", fontSize: 13, fontWeight: 600, color: "#1A1714" }}>{label}</span>
          {desc && <span style={{ display: "block", marginTop: 3, fontSize: 11.5, color: "#6B6458", lineHeight: 1.6, wordBreak: "break-all" }}>{desc}</span>}
        </span>
      </label>
      {checked && Children.toArray(children).length > 0 && <div style={{ padding: "0 14px 14px 38px" }}>{children}</div>}
    </div>
  );
}

export function DriveDestinationForm({ scope, projectId, state, connected, onSaved, onReload, onDirtyChange, onCancel }: {
  scope: Scope; projectId: string; state: DestinationState; connected: boolean;
  onSaved: (next: DestinationState) => void;
  /** 保存できなかったとき、今の設定を読み直す */
  onReload: () => Promise<void>;
  onDirtyChange: (dirty: boolean) => void;
  onCancel?: () => void;
}) {
  const saved = scope === "org" ? state.org : state.project;
  const savedChoice: Choice = saved?.mode ?? "inherit";
  const [choice, setChoice] = useState<Choice>(savedChoice);
  const [folder, setFolder] = useState<{ id: string; name: string } | null>(
    saved?.sharedFolderId ? { id: saved.sharedFolderId, name: saved.sharedDriveName ?? "" } : null);
  const [picking, setPicking] = useState(false);
  const [saving, setSaving] = useState(false);
  const [asking, setAsking] = useState(false);
  const [error, setError] = useState("");
  const savingRef = useRef(false); // BUG-05 保存は Drive への往復を挟む

  // 保存済みの設定が変わったら（保存した・読み直した）、欄も合わせる
  const savedKey = `${savedChoice}:${saved?.sharedFolderId ?? ""}`;
  const seen = useRef(savedKey);
  useEffect(() => {
    if (seen.current === savedKey) return;
    seen.current = savedKey;
    setChoice(savedChoice);
    setFolder(saved?.sharedFolderId ? { id: saved.sharedFolderId, name: saved.sharedDriveName ?? "" } : null);
  }, [savedKey]); // eslint-disable-line react-hooks/exhaustive-deps

  const dirty = choice !== savedChoice || (choice === "shared_drive" && (folder?.id ?? "") !== (saved?.sharedFolderId ?? ""));
  useEffect(() => { onDirtyChange(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onDirtyChange(false), []); // eslint-disable-line react-hooks/exhaustive-deps

  const needsFolder = choice === "shared_drive" && !folder;
  // 共有ドライブのフォルダを選ぶ・試すには、自分の Googleアカウントの連携が要る
  const needsAccount = choice === "shared_drive" && !connected;
  const canSave = dirty && !needsFolder && !needsAccount && !saving;

  const pick = (v: Choice) => { setChoice(v); setError(""); };
  const pickFolder = async () => {
    setError("");
    setPicking(true);
    try {
      const picked = await pickSharedFolder();
      if (!picked) return; // キャンセル
      // Picker が返すのはIDと名前だけ。フォルダかどうか・どの共有ドライブかはサーバーで確かめる
      const info = await resolveGoogleFolder(picked.id);
      setFolder({ id: info.id, name: info.name });
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存先フォルダを選択できませんでした");
    } finally {
      setPicking(false);
    }
  };
  const save = async () => {
    if (savingRef.current) return;
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      onSaved(await saveDestination(projectId, {
        scope, mode: choice, folderId: choice === "shared_drive" ? folder?.id : null, before: saved,
      }));
    } catch (e) {
      setError(e instanceof Error ? e.message : "保存に失敗しました");
      if ((e as { status?: number }).status === 409) await onReload();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  const inheritLabel = `組織の設定（${destinationLabel(state.org)}）`;
  const nextLabel = choice === "inherit" ? inheritLabel
    : destinationLabel({ mode: choice, sharedDriveId: null, sharedFolderId: folder?.id ?? null, sharedDriveName: folder?.name ?? null });
  const reset = () => {
    setChoice(savedChoice);
    setFolder(saved?.sharedFolderId ? { id: saved.sharedFolderId, name: saved.sharedDriveName ?? "" } : null);
    setError("");
  };
  const radio = `drive-${scope}`;

  const modes = (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {MODES.map(m => (
        <Option key={m.value} name={`${radio}-mode`} checked={choice === m.value} label={m.label} desc={m.desc} disabled={saving} onPick={() => pick(m.value)}>
          {m.value === "shared_drive" && <>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <button type="button" onClick={() => void pickFolder()} disabled={picking || saving || !connected || !isPickerConfigured()}
                style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 14px", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "1px solid rgba(26,23,20,0.12)", background: "#fff", color: "#1A1714", cursor: picking ? "wait" : connected ? "pointer" : "not-allowed", opacity: connected ? 1 : 0.5 }}>
                {picking ? <Loader2 className="animate-spin" style={{ width: 13, height: 13 }} /> : <FolderOpen style={{ width: 13, height: 13 }} />}
                保存先フォルダを選択
              </button>
              {folder && <span style={{ fontSize: 12, color: "#059669", fontWeight: 600, wordBreak: "break-all" }}>選択中: {folder.name}</span>}
            </div>
            {!connected && <p style={{ ...note, color: "#B45309" }}>フォルダを選ぶには、上の［Googleに接続する］で、Googleアカウントを連携してください。</p>}
            {!isPickerConfigured() && (
              <p style={{ ...note, color: "#B45309" }}><code style={{ fontFamily: "var(--font-mono)" }}>VITE_GOOGLE_API_KEY</code> が未設定のため、フォルダを選択できません。</p>
            )}
            {/* 共有ドライブそのものは Picker で選択できない（ViewId に SHARED_DRIVES が無い）。
                ドライブのタイルを選んでも Select が有効にならないので、操作を明示する */}
            <p style={{ ...note, background: "#F4F5F6", borderRadius: 8, padding: "8px 10px" }}>
              「Shared drives」から<strong>共有ドライブをダブルクリックで開き、中のフォルダを選んで</strong>ください。
              共有ドライブ自体は選択できません（Select ボタンが押せません）。
              フォルダが1つも無い場合は、先にGoogleドライブ側でフォルダを1つ作成してください。
            </p>
            {/* 共有ドライブは「中の特定ファイルだけ隠す」ことが原理的にできない。粒度が粗くなることを設定時に伝える */}
            <p style={note}>共有ドライブのメンバーは、そのプロジェクトに参加していなくても、Googleドライブ側ではファイルを開けます。</p>
          </>}
          {m.value === "my_drive" && (
            <p style={{ ...note, marginTop: 0, color: "#B45309", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8, padding: "8px 10px" }}>
              作成者のGoogleアカウントが削除・無効化されると、ファイルボックスからも開けなくなります。作成時にも同じ注意を表示します。
            </p>
          )}
        </Option>
      ))}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {scope === "org" ? modes : <>
        <Option name={radio} checked={choice === "inherit"} label="組織の設定を使う" desc={`今の組織の保存先：${destinationLabel(state.org)}`} disabled={saving} onPick={() => pick("inherit")} />
        <Option name={radio} checked={choice !== "inherit"} label="このプロジェクトだけの保存先にする" desc="お客様ごとに、保存先のドライブを分けたいときに選びます" disabled={saving}
          onPick={() => { if (choice === "inherit") pick(saved?.mode ?? "shared_drive"); }}>{modes}</Option>
      </>}

      {choice !== "off" && choice !== "inherit" && (
        <div style={{ display: "flex", gap: 9, padding: "10px 12px", background: "#F4F5F6", borderRadius: 10 }}>
          <HardDrive style={{ width: 14, height: 14, color: "#A09790", flexShrink: 0, marginTop: 2 }} />
          <p style={{ margin: 0, fontSize: 11, color: "#6B6458", lineHeight: 1.8, wordBreak: "break-all" }}>
            ファイルは <code style={{ fontFamily: "var(--font-mono)" }}>{choice === "shared_drive" ? folder?.name ?? "選択したフォルダ" : "マイドライブ/DevTicket"}/&lt;プロジェクト名&gt;/</code> に作成されます。<br />
            ファイルボックスから削除しても、Googleドライブ上のファイルは残ります（削除のときに、Googleドライブのゴミ箱へ移すことも選べます）。
          </p>
        </div>
      )}

      {error && <ErrorNote>{error}</ErrorNote>}

      <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10, flexWrap: "wrap" }}>
        {needsFolder && !needsAccount && <span style={{ fontSize: 11.5, color: "#6B6458" }}>保存先フォルダを選択すると保存できます</span>}
        {onCancel ? <BtnSecondary onClick={onCancel} disabled={saving}>やめる</BtnSecondary>
          : dirty && <SmallBtn onClick={reset} disabled={saving}>元に戻す</SmallBtn>}
        <BtnPrimary onClick={() => setAsking(true)} disabled={!canSave && !saving} loading={saving}>保存する</BtnPrimary>
      </div>

      {asking && (
        <ConfirmDialog title={scope === "org" ? "組織の保存先を変える" : "このプロジェクトの保存先を変える"} confirmLabel="変える" confirmColor="#059669"
          hasWarningText={false} zIndex={320} onClose={() => setAsking(false)} onConfirm={save}
          message={[
            `今：${saved ? destinationLabel(saved) : inheritLabel}`,
            `変えたあと：${nextLabel}`,
            "",
            choice === "off" || (choice === "inherit" && state.org.mode === "off")
              ? "これからは、Googleのファイルを新しく作れなくなります。今あるファイルは動きません。"
              : "これから追加するファイルだけが新しい保存先に入ります。今あるファイルは動きません。",
            scope === "org" && state.ready ? `組織の設定を使っている ${state.inheriting}件のプロジェクトに効きます。` : "",
          ].filter((x, i) => x || i === 2).join("\n")} />
      )}
    </div>
  );
}
