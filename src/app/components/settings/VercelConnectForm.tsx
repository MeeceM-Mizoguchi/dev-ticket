// Vercel のキーを作って貼り、接続を確かめる手順（ENHA2-063-2）。
// 貼ったキーはサーバーで暗号化して保存し、画面には二度と出さない。
import { useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, ExternalLink } from "lucide-react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { useToast } from "@/app/contexts/ToastContext";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { connectVercel, type VercelTeam } from "@/app/lib/vercel";
import { copyText } from "@/lib/clipboard";

const TOKEN_PAGE = "https://vercel.com/account/settings/tokens";
const TOKEN_NAME = "Dev Ticket";
export const NONE = "none";
const EXPIRY = [["30", "30 Days（30日）"], ["60", "60 Days（60日）"], ["90", "90 Days（90日）"], ["180", "180 Days（180日）"], ["365", "1 Year（1年）"], [NONE, "No Expiration（期限なし）"]]
  .map(([value, label]) => ({ value, label }));
/** 期限がこの日数より近くなったら、入れ替えを促す */
export const SOON_DAYS = 14;

const REQUEST_TEXT = `Vercel の管理者の方へ

Dev Ticket と Vercel をつなぐため、Vercel のキー（Access Token）を作っていただけますか。

1. ${TOKEN_PAGE} を開く
2. 名前に「${TOKEN_NAME}」と入れる
3. 範囲（Scope）で、対象のプロジェクトがあるチームだけを選ぶ
4. 期限（Expiration）を選んで、作成する
5. 表示されたキーを、Dev Ticket のプロジェクトの「設定」＞「インフラ」に貼って、［接続を確かめる］を押す

キーはパスワードと同じものです。チャットやメールに貼らないでください。`;

export const message = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";
export const day = (iso: string) => new Date(iso).toLocaleDateString("ja-JP", { year: "numeric", month: "numeric", day: "numeric" });

export function Box({ tone, title, children }: { tone: "red" | "amber" | "green"; title?: string; children?: ReactNode }) {
  const [bg, line, color] = { red: ["#FEF2F2", "rgba(220,38,38,0.25)", "#B91C1C"], amber: ["#FFFBEB", "rgba(217,119,6,0.25)", "#92400E"], green: ["#F0FDF4", "#BBF7D0", "#166534"] }[tone];
  const Icon = tone === "green" ? Check : AlertTriangle;
  return (
    <div role={tone === "red" ? "alert" : undefined} style={{ display: "flex", gap: 10, padding: "12px 14px", borderRadius: 10, background: bg, border: `1px solid ${line}`, color, fontSize: 12, lineHeight: 1.7 }}>
      <Icon style={{ width: 15, height: 15, flexShrink: 0, marginTop: 2 }} />
      <div style={{ minWidth: 0 }}>{title && <p style={{ fontSize: 13, fontWeight: 700 }}>{title}</p>}{children}</div>
    </div>
  );
}

/** 番号つきの手順。見た目は GitHub 連携の手順（GithubSetupSteps）に合わせる */
export function Step({ no, title, done = false, waiting = false, last = false, children }: { no: number; title: string; done?: boolean; waiting?: boolean; last?: boolean; children?: ReactNode }) {
  return (
    <div data-vercel-step={no} style={{ display: "flex", gap: 14 }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center" }}>
        <div style={{ width: 24, height: 24, borderRadius: "50%", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: waiting ? "#8A837B" : "#FFF", background: done ? "#059669" : waiting ? "#EDEBE7" : "#1F2328" }}>
          {done ? <Check style={{ width: 12, height: 12 }} /> : no}
        </div>
        {!last && <div style={{ width: 1, flex: 1, background: "rgba(26,23,20,0.12)", margin: "4px 0" }} />}
      </div>
      <div style={{ flex: 1, minWidth: 0, paddingBottom: last ? 0 : 22 }}>
        <p style={{ fontSize: 13, fontWeight: 700, color: waiting ? "#A09790" : "#1A1714", lineHeight: "24px" }}>{title}</p>
        {children && <div style={{ marginTop: 6, fontSize: 12, color: "#374151", lineHeight: 1.8 }}>{children}</div>}
      </div>
    </div>
  );
}

const fieldLabel = { display: "block", fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 6 } as const;
const linkBtn = { display: "inline-flex", alignItems: "center", gap: 5, background: "none", border: "none", padding: 0, color: "#2563EB", fontSize: 12, cursor: "pointer", textDecoration: "underline" } as const;

export function VercelConnectForm({ orgId, connectionId, askName = false, last = true, extra, onConnected, onDirtyChange, onBusyChange }: {
  orgId?: string | null;
  /** キーを入れ替える接続。無ければ新しく接続する */
  connectionId?: string;
  /** 接続に付ける名前も聞く（新しい接続のとき） */
  askName?: boolean;
  /** 手順3で終わりか（続きの手順を出すときは false） */
  last?: boolean;
  /** ［接続を確かめる］の横に出すボタン */
  extra?: (busy: boolean) => ReactNode;
  /** projects … そのキーで読めるプロジェクトの数 */
  onConnected: (r: { projects: number; connectionId?: string }) => void | Promise<void>;
  onDirtyChange?: (dirty: boolean) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState("");
  const [token, setToken] = useState("");
  const [expiry, setExpiry] = useState("");
  const [teams, setTeams] = useState<VercelTeam[]>([]);
  const [teamId, setTeamId] = useState("");
  const [connectError, setConnectError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const busyRef = useRef(false); // BUG-05 連打で二重に送らない
  const dirty = !!token.trim();
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => () => onDirtyChange?.(false), []); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { onBusyChange?.(connecting); }, [connecting]); // eslint-disable-line react-hooks/exhaustive-deps

  const canConnect = !!token.trim() && !!expiry && (!teams.length || !!teamId);
  const copy = async (text: string, done: string) => { toast(await copyText(text) ? done : "コピーできませんでした。文字を選んでコピーしてください。"); };

  const connect = async () => {
    if (busyRef.current || !canConnect) return;
    busyRef.current = true;
    setConnecting(true);
    setConnectError("");
    try {
      const r = await connectVercel(orgId, {
        token: token.trim(), expiresInDays: expiry === NONE ? null : Number(expiry),
        ...(teamId ? { teamId: teamId === NONE ? "" : teamId } : {}),
        ...(connectionId ? { connectionId } : askName ? { name: name.trim() } : {}),
      });
      if (r.teams) { setTeams(r.teams); return; }
      setToken(""); setExpiry(""); setTeams([]); setTeamId(""); setName("");
      await onConnected({ projects: r.projects ?? 0, connectionId: r.connectionId });
    } catch (e) {
      setConnectError(message(e));
    } finally {
      busyRef.current = false;
      setConnecting(false);
    }
  };

  return (
    <>
      <Step no={1} title="Vercel で、キーを作る画面を開く">
        <a href={TOKEN_PAGE} target="_blank" rel="noopener noreferrer"
          style={{ display: "inline-flex", alignItems: "center", gap: 7, padding: "9px 18px", borderRadius: 10, background: "#1F2328", color: "#FFF", fontSize: 13, fontWeight: 700, textDecoration: "none" }}>
          Vercel を開く<ExternalLink style={{ width: 13, height: 13 }} />
        </a>
        <p style={{ marginTop: 8 }}>
          Vercel の権限が無いときは、管理者に依頼してください。{" "}
          <button type="button" onClick={() => void copy(REQUEST_TEXT, "管理者へ送る依頼文をコピーしました")} style={linkBtn}><Copy style={{ width: 12, height: 12 }} />管理者へ送る依頼文をコピー</button>
        </p>
      </Step>
      <Step no={2} title="Vercel の画面で、次のとおりに入れて、キーを作る">
        <div style={{ display: "grid", gridTemplateColumns: "max-content minmax(0,1fr)", gap: "6px 16px", border: "1px solid rgba(26,23,20,0.10)", borderRadius: 10, padding: "12px 14px" }}>
          <span style={{ fontWeight: 600 }}>名前（Name）</span>
          <span style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>{TOKEN_NAME}
            <button type="button" onClick={() => void copy(TOKEN_NAME, "名前をコピーしました")} style={linkBtn}><Copy style={{ width: 12, height: 12 }} />コピー</button></span>
          <span style={{ fontWeight: 600 }}>範囲（Scope）</span><span>対象のプロジェクトがあるチームだけを選ぶ。プロジェクトまで選べるときは、使うプロジェクトだけにする</span>
          <span style={{ fontWeight: 600 }}>期限（Expiration）</span><span>期限を付ける（切れる前に、この画面でお知らせします）</span>
        </div>
        <p style={{ marginTop: 8 }}>キーには、Vercel の設定を変えられる強い権限があります。パスワードと同じように扱い、チャットやメールに貼らないでください。</p>
      </Step>
      <Step no={3} title="できたキーを貼って、接続を確かめる" last={last}>
        <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 560 }}>
          {askName && (
            <div>
              <label htmlFor="vercel-connection-name" style={fieldLabel}>この接続の名前</label>
              <input id="vercel-connection-name" className={inputCls} value={name} maxLength={50} autoComplete="off" placeholder="例：〇〇株式会社の Vercel" disabled={connecting}
                onChange={e => { setName(e.target.value); setConnectError(""); }} onKeyDown={submitOnEnter(() => void connect(), { enabled: canConnect })} />
              <p style={{ fontSize: 11, color: "#8A837B", marginTop: 4 }}>プロジェクトで接続を選ぶときに出ます。空のときは、Vercel のチームの名前を付けます。</p>
            </div>
          )}
          <div>
            <label htmlFor="vercel-token" style={fieldLabel}>Vercel のキー</label>
            <input id="vercel-token" type="password" className={inputCls} value={token} autoComplete="off" spellCheck={false} placeholder="Vercel で作ったキーを貼る" disabled={connecting}
              onChange={e => { setToken(e.target.value); setTeams([]); setTeamId(""); setConnectError(""); }} onKeyDown={submitOnEnter(() => void connect(), { enabled: canConnect })} />
            <p style={{ fontSize: 11, color: "#8A837B", marginTop: 4 }}>暗号化して保存し、画面には二度と出しません。</p>
          </div>
          <div>
            <p style={fieldLabel}>Vercel で選んだ期限</p>
            <CustomSelect value={expiry} options={EXPIRY} onChange={setExpiry} placeholder="Vercel で選んだものと同じ期限を選ぶ" />
          </div>
          {teams.length > 0 && (
            <div data-vercel-teams="">
              <p style={fieldLabel}>対象のチーム</p>
              <CustomSelect value={teamId} options={teams.map(t => ({ value: t.id ?? NONE, label: t.name ?? "個人のアカウント" }))} onChange={setTeamId} placeholder="Dev Ticket とつなぐチームを選ぶ" />
              <p style={{ fontSize: 11, color: "#8A837B", marginTop: 4 }}>このキーで使えるチームが {teams.length}つあります。選んで、もう一度［接続を確かめる］を押してください。</p>
            </div>
          )}
          {connectError && <Box tone="red" title="接続できませんでした">{connectError}</Box>}
          <div style={{ display: "flex", gap: 8 }}>
            <BtnPrimary onClick={() => void connect()} disabled={!canConnect} loading={connecting}>接続を確かめる</BtnPrimary>
            {extra?.(connecting)}
          </div>
        </div>
      </Step>
    </>
  );
}
