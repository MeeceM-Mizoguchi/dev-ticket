// プロジェクトの「設定」。左のメニューで、基本・GitHub・インフラ・通知・ファイル保存先 を切り替える（KAIZEN202612-049）。
//
// 以前は「外部連携」の画面とこのモーダルに分かれていた設定を、ここにまとめている。
// 保存は項目ごとに行う（その場で保存するものと［保存する］で保存するものが混ざるため、項目の見出しに書いている）。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useNavigate } from "react-router";
import { Bell, FolderOpen, Github, Server, SlidersHorizontal, X, type LucideIcon } from "lucide-react";
import type { Project } from "@/app/types";
import { useAuth } from "@/app/contexts/AuthContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BasicSetting } from "@/app/components/settings/BasicSetting";
import { GithubIntegrationSetting } from "@/app/components/settings/GithubIntegrationSetting";
import { GoogleDriveSetting } from "@/app/components/settings/GoogleDriveSetting";
import { InfraSetting } from "@/app/components/settings/InfraSetting";
import { MemberSlackDialog } from "@/app/components/settings/MemberSlackDialog";
import { PanelHead } from "@/app/components/settings/parts";
import { SlackNotificationSetting } from "@/app/components/settings/SlackNotificationSetting";
import { useIsMobile } from "@/app/components/ui/use-mobile";
import { projectSettingsPath, type ProjectSettingsItem, type SettingsNotice } from "@/app/lib/projectSettingsLink";

const MENU: { id: ProjectSettingsItem; label: string; icon: LucideIcon }[] = [
  { id: "basic", label: "基本", icon: SlidersHorizontal },
  { id: "github", label: "GitHub", icon: Github },
  { id: "infra", label: "インフラ", icon: Server },
  { id: "notify", label: "通知", icon: Bell },
  { id: "files", label: "ファイル保存先", icon: FolderOpen },
];

const sideBox = { border: "1px solid #E5E7EB", borderRadius: 12, padding: "14px 16px", marginTop: 20 } as const;

export function ProjectSettingsDialog({ project, initialItem = "basic", notice: initialNotice = null, justConnectedGithub = false, onClose, onUpdated }: {
  project: Project;
  /** 最初に開く項目 */
  initialItem?: ProjectSettingsItem;
  /** 接続から戻ったときの結果 */
  notice?: SettingsNotice | null;
  justConnectedGithub?: boolean;
  onClose: () => void;
  /** 保存したものがあるときに、閉じるのに続けて呼ぶ（一覧や URL を新しくするため） */
  onUpdated?: (slug: string) => void;
}) {
  const navigate = useNavigate();
  const { userOrgId, userPermissions } = useAuth();
  const { plan } = usePlan();
  const narrow = useIsMobile();
  const orgId = project.organizationId ?? userOrgId;
  const canEdit = !!userPermissions.canAccessAdminSettings;

  const items = MENU.filter(m =>
    (m.id === "github" || m.id === "infra") ? plan.featureGithub
      : m.id === "notify" ? plan.featureNotifications
        : true);
  const [picked, setPicked] = useState<ProjectSettingsItem>(initialItem);
  const item = items.some(m => m.id === picked) ? picked : "basic";
  // 一度開いた項目は、ほかの項目へ移っても残しておく（入力した内容を消さないため）
  const [opened, setOpened] = useState<ProjectSettingsItem[]>([item]);
  if (!opened.includes(item)) setOpened([...opened, item]);

  const [notice, setNotice] = useState(initialNotice);
  const [slug, setSlug] = useState(project.slug);
  const changedRef = useRef(false);
  const [memberSlack, setMemberSlack] = useState(false);
  /** 「GitHub」の項目で保存した回数。「インフラ」がリポジトリを読み直す */
  const [githubSaves, setGithubSaves] = useState(0);

  // ── 保存していない変更 ────────────────────────────────────
  const [dirty, setDirty] = useState<Partial<Record<ProjectSettingsItem, boolean>>>({});
  const markDirty = useCallback((id: ProjectSettingsItem, v: boolean) => {
    setDirty(prev => (!!prev[id] === v ? prev : { ...prev, [id]: v }));
  }, []);
  const dirtyItems = items.filter(m => dirty[m.id]);
  const hasDirty = dirtyItems.length > 0;
  /** 確認のあとに行うこと */
  const [leaving, setLeaving] = useState<{ path?: string } | null>(null);

  // 接続のために Slack・GitHub などの画面へ移るときも、保存していない変更があれば引き止める
  useEffect(() => {
    if (!hasDirty) return;
    const onBeforeUnload = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasDirty]);

  const leave = (path?: string) => {
    onClose();
    if (path) navigate(path);
    else if (changedRef.current) onUpdated?.(slug);
  };
  const requestLeave = (path?: string) => { if (hasDirty) setLeaving({ path }); else leave(path); };

  const panel = (id: ProjectSettingsItem): ReactNode => {
    switch (id) {
      case "basic": return (
        <BasicSetting projectId={project.id} slug={slug} orgId={orgId} onDirtyChange={v => markDirty("basic", v)}
          onSaved={next => { setSlug(next); changedRef.current = true; }} />
      );
      case "github": return <>
        <PanelHead title="GitHub" save={`②と③は、それぞれの［保存する］を押すと保存します${canEdit ? "。①の接続・切断は、その場で反映します" : ""}`} />
        <GithubIntegrationSetting projectId={project.id} projectSlug={slug} orgId={orgId} isAdmin={canEdit} justConnected={justConnectedGithub}
          onDirtyChange={v => markDirty("github", v)} onSaved={() => { changedRef.current = true; setGithubSaves(n => n + 1); }} onNavigate={path => requestLeave(path)} />
      </>;
      case "infra": return (
        <InfraSetting projectId={project.id} orgId={orgId} reposVersion={githubSaves} onDirtyChange={v => markDirty("infra", v)} onOpenGithub={() => setPicked("github")} />
      );
      case "notify": return <>
        <PanelHead title="通知" desc="このプロジェクトの通知を送る Slack のワークスペースとチャンネルを設定します"
          save={canEdit ? "チャンネルとオンオフは、［保存する］を押すと保存します。接続・切断は、その場で反映します" : undefined} />
        <SlackNotificationSetting projectId={project.id} canEdit={canEdit} onDirtyChange={v => markDirty("notify", v)} />
        <div style={sideBox}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#111827", marginBottom: 6 }}>通知が送られるタイミング</p>
          <p style={{ fontSize: 12, color: "#374151", lineHeight: 1.9 }}>
            🎯 チケットアサイン変更 ・ 🔍 レビュー依頼 ・ ✏️ 修正依頼 ・ ✅ レビュー承認 ・ 🆕 新規チケット作成
          </p>
        </div>
        <div style={{ ...sideBox, marginTop: 10, background: "#F0FDF4", borderColor: "#BBF7D0" }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#15803D", marginBottom: 4 }}>メンション通知</p>
          <p style={{ fontSize: 12, color: "#166534", lineHeight: 1.7 }}>
            メンバーの Slack ID を登録すると、その人への通知がメンション付きで届きます。
            {!canEdit && "登録が必要なときは、管理者に依頼してください。"}
          </p>
          {canEdit && (
            <button type="button" onClick={() => setMemberSlack(true)}
              style={{ marginTop: 8, padding: "6px 14px", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "1px solid #BBF7D0", background: "#FFF", color: "#15803D", cursor: "pointer" }}>
              メンバーの Slack ID を設定
            </button>
          )}
        </div>
      </>;
      case "files": return <>
        <PanelHead title="ファイル保存先" desc="ファイルボックスから作る Googleスプレッドシート／ドキュメント／スライドの保存先を設定します"
          save={canEdit ? "保存先は、［保存する］を押すと保存します" : undefined} />
        <GoogleDriveSetting isAdmin={canEdit} projectId={project.id} returnPath={projectSettingsPath(slug, "files")} onDirtyChange={v => markDirty("files", v)} />
        <div style={{ ...sideBox, background: "#FFFBEB", borderColor: "#FDE68A" }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#92400E", marginBottom: 4 }}>データの置き場所</p>
          <p style={{ fontSize: 12, color: "#92400E", lineHeight: 1.7 }}>
            作成したファイルは Googleドライブ側に保存され、メンバーへ自動で共有されます。Dev Ticket のストレージには実体を持ちません。
          </p>
        </div>
      </>;
    }
  };

  return (
    <>
      <DialogShell title={`設定：${project.name}`} size="xxl" flush onClose={() => requestLeave()}
        footer={<BtnSecondary onClick={() => requestLeave()}>閉じる</BtnSecondary>}>
        {/* 高さは DialogShell の flush で固定（どのタブでも同じ大きさ）。入らないときは右の本文だけがスクロールする（KAIZEN202612-066） */}
        <div data-project-settings="" style={{ display: "flex", flexDirection: narrow ? "column" : "row", flex: "1 1 auto", minHeight: 0 }}>
          <nav aria-label="設定の項目" style={narrow
            ? { display: "flex", flexWrap: "wrap", gap: 4, padding: "10px 12px", borderBottom: "1px solid rgba(26,23,20,0.08)", background: "#F9F8F6", flexShrink: 0 }
            : { width: 184, flexShrink: 0, display: "flex", flexDirection: "column", gap: 2, padding: "16px 10px", borderRight: "1px solid rgba(26,23,20,0.08)", background: "#F9F8F6", overflowY: "auto" }}>
            {items.map(m => {
              const on = m.id === item;
              return (
                <button key={m.id} type="button" aria-current={on ? "page" : undefined} onClick={() => setPicked(m.id)}
                  style={{ display: "flex", alignItems: "center", gap: 8, padding: narrow ? "7px 11px" : "9px 12px", fontSize: 13, fontWeight: on ? 700 : 500, borderRadius: 8, border: "none", textAlign: "left", cursor: "pointer", whiteSpace: "nowrap", background: on ? "#D1FAE5" : "transparent", color: on ? "#065F46" : "#4B4540" }}>
                  <m.icon style={{ width: 14, height: 14, flexShrink: 0 }} />{m.label}
                  {dirty[m.id] && <span title="保存していない変更があります" aria-label="保存していない変更があります" style={{ width: 7, height: 7, borderRadius: "50%", background: "#D97706", flexShrink: 0 }} />}
                </button>
              );
            })}
          </nav>

          <div data-settings-body="" style={{ flex: 1, minWidth: 0, minHeight: 0, overflowY: "auto" }}>
            {items.filter(m => opened.includes(m.id)).map(m => (
              <section key={m.id} data-settings-item={m.id} aria-label={m.label}
                style={{ display: m.id === item ? "block" : "none", padding: narrow ? "16px 14px" : "20px 24px" }}>
                {notice && m.id === initialItem && (
                  <div role="status" style={{ marginBottom: 14, padding: "10px 14px", borderRadius: 8, fontSize: 13, display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, lineHeight: 1.6,
                    background: notice.type === "success" ? "#ECFDF5" : "#FEF2F2", color: notice.type === "success" ? "#047857" : "#B91C1C",
                    border: `1px solid ${notice.type === "success" ? "rgba(5,150,105,0.3)" : "rgba(220,38,38,0.3)"}` }}>
                    <span style={{ minWidth: 0, wordBreak: "break-word" }}>{notice.message}</span>
                    <button type="button" aria-label="お知らせを閉じる" onClick={() => setNotice(null)} style={{ background: "none", border: "none", cursor: "pointer", color: "inherit", padding: 2, flexShrink: 0 }}><X style={{ width: 14, height: 14 }} /></button>
                  </div>
                )}
                {panel(m.id)}
              </section>
            ))}
          </div>
        </div>
      </DialogShell>

      {memberSlack && <MemberSlackDialog orgId={orgId} zIndex={320} onClose={() => setMemberSlack(false)} />}

      {leaving && (
        <ConfirmDialog title="保存していない変更があります" zIndex={320} hasWarningText={false}
          message={`「${dirtyItems.map(m => m.label).join("」「")}」に、保存していない変更があります。\n保存せずに閉じますか？`}
          confirmLabel="保存せずに閉じる" cancelLabel="設定に戻る"
          onConfirm={() => leave(leaving.path)} onClose={() => setLeaving(null)} />
      )}
    </>
  );
}
