import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, Check } from "lucide-react";
import { SmallBtn } from "@/app/components/branches/parts";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";
import { useToast } from "@/app/contexts/ToastContext";
import { disconnectGoogle, fetchDestination, startGoogleOAuth, type DestinationState } from "@/app/lib/googleDrive";
import { isSupabaseEnabled } from "@/lib/supabase";
import { DriveDestinationForm, destinationLabel } from "./DriveDestinationForm";
import { ErrorNote, OrgWideNote, ReadOnlyNote } from "./parts";

// プロジェクトの設定の「ファイル保存先」（docs/google-drive-integration-design.md 5.3）。
// 保存先は組織で1つ決め、変えたいプロジェクトだけ「このプロジェクトだけの保存先」にできる（KAIZEN202612-051）。

const GOOGLE_ICON = (
  <svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true">
    <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"/>
    <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 3-2.26 5.54-4.78 7.25l7.73 6c4.51-4.18 7.09-10.36 7.09-17.72z"/>
    <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"/>
    <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"/>
  </svg>
);

interface Props {
  /** 接続の設定を変えられる人か（canAccessAdminSettings）。違えば今の状態だけを見せる */
  isAdmin: boolean;
  projectId: string;
  /** Google の画面から戻す場所（このプロジェクトの設定の「ファイル保存先」） */
  returnPath: string;
  onDirtyChange?: (dirty: boolean) => void;
}

const heading = { fontSize: 13, fontWeight: 700, color: "#1A1714" } as const;

export function GoogleDriveSetting({ isAdmin, projectId, returnPath, onDirtyChange }: Props) {
  const { toast } = useToast();
  const [state, setState] = useState<DestinationState | null>(null);
  const [connected, setConnected] = useState(false);
  const [googleEmail, setGoogleEmail] = useState<string | null>(null);
  const [configured, setConfigured] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const [error, setError] = useState("");
  /** 組織の保存先を変える欄を開いているか */
  const [editOrg, setEditOrg] = useState(false);
  const [dirty, setDirty] = useState({ project: false, org: false });
  useEffect(() => { onDirtyChange?.(dirty.project || dirty.org); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  const turn = useRef(0);
  const reload = useCallback(async () => {
    if (!isSupabaseEnabled) return;
    const mine = ++turn.current;
    try {
      const r = await fetchDestination(projectId);
      if (mine !== turn.current) return;
      setState(r);
      setConnected(r.connected);
      setGoogleEmail(r.googleEmail);
      setConfigured(r.configured);
      setError("");
    } catch (e) {
      if (mine === turn.current) setError(e instanceof Error ? e.message : "保存先を読めませんでした");
    }
  }, [projectId]);
  useEffect(() => { void reload(); return () => { turn.current++; }; }, [reload]);

  const handleDisconnect = async () => {
    setDisconnecting(true);
    try {
      await disconnectGoogle();
      await reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "連携を解除できませんでした");
    } finally {
      setDisconnecting(false);
    }
  };

  // 押してから待つ間は、押したボタンにぐるぐるを出す（KAIZEN202612-069）
  const [retrying, setRetrying] = useState(false);
  const [starting, setStarting] = useState(false);
  const pendingRef = useRef(false); // BUG-05
  const retry = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setRetrying(true);
    try { await reload(); } finally { pendingRef.current = false; setRetrying(false); }
  };
  const connect = async () => {
    if (pendingRef.current) return;
    pendingRef.current = true;
    setStarting(true);
    setError("");
    // うまくいけば Google の画面へ移るので、ぐるぐるは出したままにする
    try { await startGoogleOAuth(returnPath); } catch (e) {
      setError(e instanceof Error ? e.message : "Google への接続を始められませんでした");
      pendingRef.current = false;
      setStarting(false);
    }
  };

  if (!isSupabaseEnabled) return <p style={{ fontSize: 12, color: "#A09790" }}>Supabase未接続のため利用できません。</p>;
  if (!state) return error
    ? <div><ErrorNote>{error}</ErrorNote><div style={{ margin: "8px 0 16px" }}><SmallBtn onClick={() => void retry()} loading={retrying}>読み直す</SmallBtn></div></div>
    : <div style={{ padding: "4px 0 16px" }}><InlineLoading /></div>;

  if (!isAdmin) {
    const now = state.project ?? state.org;
    return (
      <div>
        <ReadOnlyNote>ファイルの保存先を変える権限がありません。変更が必要なときは、管理者に依頼してください。</ReadOnlyNote>
        <dl style={{ display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "8px 18px", fontSize: 13, color: "#1A1714" }}>
          <dt style={{ color: "#6B6458" }}>設定</dt><dd>{state.project ? "このプロジェクトだけの保存先" : "組織の設定を使う"}</dd>
          <dt style={{ color: "#6B6458" }}>保存先</dt><dd style={{ wordBreak: "break-all" }}>{destinationLabel(now)}</dd>
        </dl>
      </div>
    );
  }

  // サーバー側の環境変数が未設定なら、設定してもらうまで何も操作させない
  if (!configured) {
    return (
      <div style={{ background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 12, padding: "18px 20px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
          <AlertTriangle style={{ width: 15, height: 15, color: "#D97706" }} />
          <p style={{ fontSize: 13, fontWeight: 700, color: "#92400E" }}>Googleドライブ連携はまだ有効化されていません</p>
        </div>
        <p style={{ fontSize: 12, color: "#B45309", lineHeight: 1.8 }}>
          サーバー側に <code style={{ fontFamily: "var(--font-mono)" }}>GOOGLE_CLIENT_ID</code> /
          {" "}<code style={{ fontFamily: "var(--font-mono)" }}>GOOGLE_CLIENT_SECRET</code> が設定されていません。<br />
          設定手順は <code style={{ fontFamily: "var(--font-mono)" }}>docs/google-drive-integration-design.md</code> の「10. セットアップ」を参照してください。
        </p>
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 20, paddingBottom: 4 }}>

      {/* Googleアカウントの連携状態 */}
      {connected ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "11px 14px", background: "#F0FDF4", border: "1px solid #BBF7D0", borderRadius: 10 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#059669", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              <Check style={{ width: 11, height: 11, color: "#fff" }} />
            </div>
            <div>
              <span style={{ fontSize: 13, fontWeight: 600, color: "#15803D" }}>Googleアカウント連携済み</span>
              {googleEmail && <span style={{ fontSize: 12, color: "#166534", marginLeft: 8 }}>{googleEmail}</span>}
            </div>
          </div>
          <button onClick={handleDisconnect} disabled={disconnecting}
            style={{ flexShrink: 0, whiteSpace: "nowrap", padding: "5px 12px", fontSize: 12, fontWeight: 500, borderRadius: 7, border: "1px solid rgba(220,38,38,0.25)", background: "#FEF2F2", color: "#DC2626", cursor: disconnecting ? "default" : "pointer", opacity: disconnecting ? 0.6 : 1 }}>
            連携を解除{disconnecting && <BtnSpinner />}
          </button>
        </div>
      ) : (
        <div style={{ background: "#FAFAF8", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 14, padding: "26px 24px", display: "flex", flexDirection: "column", alignItems: "center" }}>
          <div style={{ width: 52, height: 52, borderRadius: 14, background: "#fff", border: "1px solid rgba(26,23,20,0.08)", display: "flex", alignItems: "center", justifyContent: "center", marginBottom: 14 }}>
            {GOOGLE_ICON}
          </div>
          <p style={{ fontSize: 15, fontWeight: 700, color: "#1A1714", marginBottom: 5, fontFamily: "var(--font-heading)", letterSpacing: "-0.02em" }}>
            Googleアカウントを連携する
          </p>
          <p style={{ fontSize: 12, color: "#6B6458", marginBottom: 20, lineHeight: 1.7, textAlign: "center" }}>
            共有ドライブの選択と設定の保存には、Googleアカウントの連携が必要です。<br />
            DevTicket が作成したファイルのみにアクセスします（他のファイルは見えません）。
          </p>
          <button onClick={() => void connect()} disabled={starting} aria-busy={starting || undefined}
            style={{ display: "inline-flex", alignItems: "center", gap: 9, padding: "11px 26px", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "1px solid rgba(26,23,20,0.12)", cursor: starting ? "progress" : "pointer", background: "#fff", color: "#1A1714" }}>
            {GOOGLE_ICON} Googleに接続する{starting && <BtnSpinner inFlex />}
          </button>
        </div>
      )}

      {error && <ErrorNote>{error}</ErrorNote>}

      {state.ready && (
        <section data-destination="project">
          <p style={{ ...heading, marginBottom: 8 }}>このプロジェクトの保存先</p>
          <DriveDestinationForm scope="project" projectId={projectId} state={state} connected={connected}
            onSaved={next => { setState(next); toast("このプロジェクトの保存先を保存しました"); }}
            onReload={reload} onDirtyChange={v => setDirty(d => (d.project === v ? d : { ...d, project: v }))} />
        </section>
      )}

      {state.hasOrg && (
        <section data-destination="org" style={state.ready ? { borderTop: "1px solid rgba(26,23,20,0.10)", paddingTop: 16 } : undefined}>
          <p style={{ ...heading, marginBottom: 8 }}>組織の保存先</p>
          <OrgWideNote what="この設定" />
          {state.ready && !editOrg ? (
            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
              <p style={{ flex: "1 1 220px", minWidth: 0, fontSize: 12.5, color: "#374151", lineHeight: 1.7, wordBreak: "break-all" }}>
                今：{destinationLabel(state.org)}<br />
                <span style={{ fontSize: 12, color: "#6B6458" }}>{state.inheriting}件のプロジェクトが、この設定を使っています</span>
              </p>
              <SmallBtn onClick={() => setEditOrg(true)}>組織の保存先を変える</SmallBtn>
            </div>
          ) : (
            <DriveDestinationForm scope="org" projectId={projectId} state={state} connected={connected}
              onSaved={next => { setState(next); setEditOrg(false); toast("組織の保存先を保存しました"); }}
              onReload={reload} onDirtyChange={v => setDirty(d => (d.org === v ? d : { ...d, org: v }))}
              onCancel={state.ready ? () => setEditOrg(false) : undefined} />
          )}
        </section>
      )}
    </div>
  );
}
