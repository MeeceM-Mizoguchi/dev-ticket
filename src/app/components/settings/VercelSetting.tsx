// Vercel連携（ENHA2-063-2）。プロジェクトの設定の「インフラ」に出す（KAIZEN202612-049）。
// 番号つきの案内に沿って、①キーを作る画面を開く ②名前・範囲・期限を入れる ③キーを貼って確かめる
// ④リポジトリと Vercel のプロジェクトを結びつける、の順に進める。
// 貼ったキーはサーバーで暗号化して保存し、画面には二度と出さない。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { AlertTriangle, Check, Copy, ExternalLink } from "lucide-react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import {
  VERCEL_STATE_TEXT, connectVercel, disconnectVercel, fetchVercelProjects, fetchVercelStatus, linkVercel,
  type VercelProject, type VercelStatus, type VercelTeam,
} from "@/app/lib/vercel";
import { copyText } from "@/lib/clipboard";

const TOKEN_PAGE = "https://vercel.com/account/settings/tokens";
const TOKEN_NAME = "Dev Ticket";
const NONE = "none";
const EXPIRY = [["30", "30 Days（30日）"], ["60", "60 Days（60日）"], ["90", "90 Days（90日）"], ["180", "180 Days（180日）"], ["365", "1 Year（1年）"], [NONE, "No Expiration（期限なし）"]]
  .map(([value, label]) => ({ value, label }));
/** 期限がこの日数より近くなったら、入れ替えを促す */
const SOON_DAYS = 14;

const REQUEST_TEXT = `Vercel の管理者の方へ

Dev Ticket と Vercel をつなぐため、Vercel のキー（Access Token）を作っていただけますか。

1. ${TOKEN_PAGE} を開く
2. 名前に「${TOKEN_NAME}」と入れる
3. 範囲（Scope）で、対象のプロジェクトがあるチームだけを選ぶ
4. 期限（Expiration）を選んで、作成する
5. 表示されたキーを、Dev Ticket のプロジェクトの「設定」＞「インフラ」に貼って、［接続を確かめる］を押す

キーはパスワードと同じものです。チャットやメールに貼らないでください。`;

const message = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";
const day = (iso: string) => new Date(iso).toLocaleDateString("ja-JP", { year: "numeric", month: "numeric", day: "numeric" });

function Box({ tone, title, children }: { tone: "red" | "amber" | "green"; title?: string; children?: ReactNode }) {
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
function Step({ no, title, done = false, waiting = false, last = false, children }: { no: number; title: string; done?: boolean; waiting?: boolean; last?: boolean; children?: ReactNode }) {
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

export function VercelSetting({ orgId, onDirtyChange }: { orgId?: string | null; onDirtyChange?: (dirty: boolean) => void }) {
  const { userRole } = useAuth();
  const allowed = userRole === "owner" || userRole === "admin";
  const { toast } = useToast();

  const [status, setStatus] = useState<VercelStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [projects, setProjects] = useState<VercelProject[] | null>(null);
  const [projectsError, setProjectsError] = useState("");

  const [replacing, setReplacing] = useState(false);
  const [token, setToken] = useState("");
  const [expiry, setExpiry] = useState("");
  const [teams, setTeams] = useState<VercelTeam[]>([]);
  const [teamId, setTeamId] = useState("");
  const [connectError, setConnectError] = useState("");
  const [connecting, setConnecting] = useState(false);
  const [connectedNow, setConnectedNow] = useState<number | null>(null);

  const [linkingRepo, setLinkingRepo] = useState<string | null>(null);
  const [linkErrors, setLinkErrors] = useState<Record<string, string>>({});
  const [askDisconnect, setAskDisconnect] = useState(false);
  const busyRef = useRef(false); // BUG-05 連打で二重に送らない
  const dirty = !!token.trim();
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps
  // 組織を切り替えたあとに、前の組織の応答を出さない
  const orgRef = useRef(orgId);
  orgRef.current = orgId;

  const load = useCallback(async () => {
    try {
      const s = await fetchVercelStatus(orgId);
      if (orgRef.current !== orgId) return;
      setStatus(s);
      setLoadError("");
      if (s.connection?.state !== "ok") { setProjects(null); return; }
      try {
        const list = await fetchVercelProjects(orgId);
        if (orgRef.current !== orgId) return;
        setProjects(list);
        setProjectsError("");
      } catch (e) {
        if (orgRef.current !== orgId) return;
        setProjectsError(message(e));
        // キーが使えなくなっていれば、その状態に表示を変える
        const again = await fetchVercelStatus(orgId).catch(() => null);
        if (again && orgRef.current === orgId) setStatus(again);
      }
    } catch (e) {
      if (orgRef.current === orgId) setLoadError(message(e));
    }
  }, [orgId]);

  useEffect(() => {
    setStatus(null); setLoadError(""); setProjects(null); setProjectsError(""); setReplacing(false); setToken(""); setExpiry("");
    setTeams([]); setTeamId(""); setConnectError(""); setConnectedNow(null); setLinkErrors({});
    if (allowed) void load();
  }, [allowed, load]);

  if (!allowed) return <Box tone="amber" title="Vercel 連携を設定できるのは、オーナーと管理者だけです">設定が必要なときは、オーナーか管理者に依頼してください。</Box>;
  if (!status) return loadError ? <Box tone="red" title="接続の状態を読めませんでした">{loadError}</Box> : <InlineLoading />;
  if (!status.ready) return <Box tone="amber" title="準備中です">Vercel 連携の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。</Box>;

  const conn = status.connection ?? null;
  const connected = conn?.state === "ok" && !replacing;
  const repos = status.repos ?? [];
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
      });
      if (r.teams) { setTeams(r.teams); return; }
      setToken(""); setExpiry(""); setTeams([]); setTeamId("");
      setConnectedNow(r.projects ?? 0);
      await load();
      setReplacing(false);
    } catch (e) {
      setConnectError(message(e));
    } finally {
      busyRef.current = false;
      setConnecting(false);
    }
  };

  const link = async (repo: string, vercelProjectId: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setLinkingRepo(repo);
    setLinkErrors(m => ({ ...m, [repo]: "" }));
    try {
      const r = await linkVercel(orgId, { repo, vercelProjectId });
      setStatus(s => s && { ...s, repos: s.repos?.map(x => x.repo === repo ? { ...x, vercelProjectId: r.vercelProjectId, vercelProjectName: r.vercelProjectName ?? null } : x) });
      toast(r.vercelProjectId ? `${repo} を Vercel の「${r.vercelProjectName}」に結びつけました` : `${repo} の結びつけを外しました`);
    } catch (e) {
      setLinkErrors(m => ({ ...m, [repo]: message(e) }));
    } finally {
      busyRef.current = false;
      setLinkingRepo(null);
    }
  };

  const disconnect = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    try {
      await disconnectVercel(orgId);
      setConnectedNow(null);
      setReplacing(false);
      toast("Vercel との連携を解除しました");
    } catch (e) {
      toast(message(e), "error");
    } finally {
      busyRef.current = false;
    }
    await load();
  };

  const soon = !!conn?.expiresAt && new Date(conn.expiresAt).getTime() - Date.now() < SOON_DAYS * 86_400_000;

  const linkBody = (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <p>選ぶと、すぐに保存します。プロジェクトは、Vercel の設定でそのリポジトリにつながっているものだけが出ます。</p>
      {projectsError && <Box tone="red" title="Vercel のプロジェクトを読めませんでした">{projectsError}</Box>}
      {!repos.length && <Box tone="amber">プロジェクトに登録した GitHub のリポジトリがありません。先に「GitHub」で、プロジェクトにリポジトリを紐付けてください。</Box>}
      {repos.map(r => {
        const found = (projects ?? []).filter(p => p.repo?.toLowerCase() === r.repo.toLowerCase());
        const gone = !!r.vercelProjectId && !!projects && !found.some(p => p.id === r.vercelProjectId);
        const options = [
          { value: NONE, label: r.vercelProjectId ? "結びつけを外す" : "まだ結びつけていません" },
          ...(gone || (!projects && r.vercelProjectId) ? [{ value: r.vercelProjectId!, label: `${r.vercelProjectName}${gone ? "（Vercel で見つかりません）" : ""}` }] : []),
          ...found.map(p => ({ value: p.id, label: p.name })),
        ];
        return (
          <div key={r.repo} data-vercel-repo={r.repo} style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 10, padding: "12px 14px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 16, flexWrap: "wrap" }}>
              <div style={{ flex: "1 1 220px", minWidth: 0 }}>
                <p style={{ fontSize: 13, fontWeight: 600, color: "#1A1714", wordBreak: "break-all" }}>{r.repo}</p>
                <p style={{ fontSize: 11, color: "#8A837B" }}>使っているプロジェクト：{r.projects.join("・")}</p>
              </div>
              <div style={{ flex: "1 1 240px", minWidth: 0, maxWidth: 360, pointerEvents: linkingRepo ? "none" : undefined, opacity: linkingRepo === r.repo ? 0.5 : 1 }}>
                {!projects && !projectsError ? <InlineLoading />
                  : found.length || r.vercelProjectId
                    ? <CustomSelect value={r.vercelProjectId ?? NONE} options={options} onChange={v => { if (v !== (r.vercelProjectId ?? NONE)) void link(r.repo, v === NONE ? "" : v); }} />
                    : !projectsError && <p style={{ fontSize: 12, color: "#92400E" }}>このリポジトリにつながる Vercel のプロジェクトがありません。Vercel にあるはずのときは、キーの範囲に入っているかを確かめてください。</p>}
              </div>
            </div>
            {linkErrors[r.repo] && <p role="alert" style={{ fontSize: 12, color: "#B91C1C", marginTop: 8 }}>{linkErrors[r.repo]}</p>}
          </div>
        );
      })}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      {loadError && <Box tone="red" title="読み直せませんでした">{loadError}</Box>}
      {conn && conn.state !== "ok" && (
        <Box tone="red" title="つなぎ直してください">{VERCEL_STATE_TEXT[conn.state]}下の手順で新しいキーを作り、貼り直してください。プロジェクトの結びつけは残っています。</Box>
      )}

      {connected ? <>
        {connectedNow !== null && <Box tone="green" title="Vercel につながりました">読めるプロジェクトは {connectedNow}件です。続けて、下でリポジトリと結びつけてください。</Box>}
        {soon && <Box tone="amber" title="キーの期限が近づいています">{day(conn!.expiresAt!)} に切れます。切れる前に、新しいキーに入れ替えてください。</Box>}
        <div data-vercel-connection="" style={{ display: "flex", alignItems: "center", gap: 14, flexWrap: "wrap", border: "1px solid #BBF7D0", background: "#F0FDF4", borderRadius: 12, padding: "14px 16px" }}>
          <div style={{ width: 24, height: 24, borderRadius: "50%", background: "#059669", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}><Check style={{ width: 12, height: 12, color: "#FFF" }} /></div>
          <div style={{ flex: "1 1 260px", minWidth: 0 }}>
            <p style={{ fontSize: 13, fontWeight: 700, color: "#15803D" }}>接続中{conn!.teamName ? `：${conn!.teamName}` : ""}</p>
            <p style={{ fontSize: 12, color: "#166534", lineHeight: 1.7 }}>
              キーの期限：{conn!.expiresAt ? day(conn!.expiresAt) : "なし"}　接続した人：{conn!.connectedByName || "不明"}（{day(conn!.connectedAt)}）
            </p>
          </div>
          <div style={{ display: "flex", gap: 8 }}>
            <BtnSecondary onClick={() => { setReplacing(true); setConnectedNow(null); }}>キーを入れ替える</BtnSecondary>
            <BtnSecondary onClick={() => setAskDisconnect(true)}>連携を解除する</BtnSecondary>
          </div>
        </div>
        <div>
          <p style={{ fontSize: 13, fontWeight: 700, color: "#1A1714", marginBottom: 6 }}>リポジトリと Vercel のプロジェクトを結びつける</p>
          <div style={{ fontSize: 12, color: "#374151", lineHeight: 1.8 }}>{linkBody}</div>
        </div>
      </> : (
        <div>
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
          <Step no={3} title="できたキーを貼って、接続を確かめる">
            <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 560 }}>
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
                {replacing && conn?.state === "ok" && <BtnSecondary onClick={() => { setReplacing(false); setToken(""); setExpiry(""); setTeams([]); setConnectError(""); }} disabled={connecting}>やめる</BtnSecondary>}
                {conn && conn.state !== "ok" && <BtnSecondary onClick={() => setAskDisconnect(true)} disabled={connecting}>連携を解除する</BtnSecondary>}
              </div>
            </div>
          </Step>
          <Step no={4} title="Dev Ticket のリポジトリと、Vercel のプロジェクトを結びつける" waiting last>
            <p style={{ color: "#A09790" }}>{conn ? "前の結びつけは残っています。接続すると、ここで変えられます。" : "接続すると、ここで選べるようになります。"}</p>
          </Step>
        </div>
      )}

      {askDisconnect && (
        <ConfirmDialog title="Vercel との連携を解除" confirmLabel="解除する" hasWarningText={false} onConfirm={disconnect} onClose={() => setAskDisconnect(false)}
          message="保存したキーと、リポジトリの結びつけを消します。Vercel の設定は変わりません（ブランチ管理で環境につないだ DB も、そのままです）。キーそのものは Vercel に残るので、使わないときは Vercel の画面で消してください。" />
      )}
    </div>
  );
}
