import { useState, useEffect, useRef, type ElementType } from "react";
import { LayoutDashboard, FolderKanban, Building2, Users, LogOut, CalendarRange, Ticket, UserCog, ClipboardList, Send, FileText, Globe, Megaphone, FileBarChart2 } from "lucide-react";
import { useLocation, useNavigate } from "react-router";
import type { Page, Role, UserPermissions } from "@/app/types";
import { useAuth } from "@/app/contexts/AuthContext";

import { useTabs } from "@/app/contexts/TabContext";
import { escStack } from "@/app/lib/escStack";
import { BtnSpinner } from "@/app/components/shared/PageLoader";

const NAV_ITEMS: { id: Page; label: string; icon: ElementType; roles?: Role[]; permission?: keyof UserPermissions }[] = [
  { id: "dashboard",  label: "ダッシュ",    icon: LayoutDashboard },
  { id: "projects",   label: "PJ一覧",      icon: FolderKanban },
  { id: "my-actions", label: "アクション",  icon: ClipboardList },
  { id: "requests",   label: "依頼リスト",  icon: Send },
  { id: "release-notes", label: "リリースノート", icon: FileText },
  { id: "reports", label: "レポート管理", icon: FileBarChart2, permission: "canAccessReports" },
  { id: "clients", label: "クライアント", icon: Building2, roles: ["admin", "project-manager", "owner"] },
  // メンバー管理はオーナーと管理者だけ（ロール設定の権限では広げない。MembersPage の canManageMembers）
  { id: "members", label: "メンバー", icon: Users, roles: ["admin", "owner"] },
  { id: "permissions", label: "アサイン計画", icon: CalendarRange, permission: "canAccessGroups" },
  { id: "roles", label: "ロール設定", icon: UserCog, permission: "canAccessRoles" },

  { id: "announcement-settings", label: "お知らせ設定", icon: Megaphone, permission: "canUpdateAnnouncement" },
  { id: "organization", label: "組織管理", icon: Globe, permission: "canAccessOrganization" },
];

/** 左メニューの幅（KAIZEN202612-075 モーダルを開いている間に、左メニューの上の部分を暗くする範囲にも使う） */
export const SIDEBAR_WIDTH = 64;

export function Sidebar() {
  const { userRole, userPermissions, logout } = useAuth();

  const location = useLocation();
  const navigate = useNavigate();
  // Mac/iPad のタブモードでは、実URLではなくアクティブタブの現在地で
  // ハイライト・遷移を行う(Web/iPhone では tabs は null)。
  const tabs = useTabs();
  const [hoveredNav, setHoveredNav] = useState<string | null>(null);
  const [showLogoutConfirm, setShowLogoutConfirm] = useState(false);
  // KAIZEN202612-069 ログアウトを待つ間、ボタンにぐるぐるを出し、二重に押させない（BUG-05）
  const [loggingOut, setLoggingOut] = useState(false);
  const loggingOutRef = useRef(false);
  const handleLogout = async () => {
    if (loggingOutRef.current) return;
    loggingOutRef.current = true;
    setLoggingOut(true);
    try {
      await logout();
      window.location.href = "/login";
    } catch {
      // 失敗したら押し直せるように戻す（成功したときは画面ごと移るので戻さない）
      loggingOutRef.current = false;
      setLoggingOut(false);
    }
  };

  useEffect(() => {
    if (!showLogoutConfirm) return;
    const fn = () => setShowLogoutConfirm(false);
    escStack.push(fn);
    return () => escStack.pop(fn);
  }, [showLogoutConfirm]);

  // 🌟【修正ポイント】動的なプロジェクトパス（/:slug や /:slug/:wbs）を正しく「プロジェクト」として検知させるロジックに変更
  const getActivePage = (): Exclude<Page, "login"> => {
    const p = (tabs ? tabs.activePath : location.pathname).split("?")[0];

    // 完全にダッシュボード（ルート）の時
    if (p === "/" || p === "/dashboard") return "dashboard";

    // 既存の固定ルーティング設定
    if (p.startsWith("/projects")) return "projects";
    if (p.startsWith("/clients")) return "clients";
    if (p.startsWith("/members")) return "members";
    if (p.startsWith("/permissions")) return "permissions";
    if (p.startsWith("/roles")) return "roles";

    if (p.startsWith("/announcement-settings")) return "announcement-settings";
    if (p.startsWith("/my-actions")) return "my-actions";
    if (p === "/requests") return "requests";
    if (p.startsWith("/release-notes")) return "release-notes";
    if (p.startsWith("/reports")) return "reports";
    if (p.startsWith("/organization")) return "organization";

    // 上記の固定パスに当てはまらない URL（例: /DevTicket や /DevTicket/TKT-001 など）は、
    // プロジェクト詳細画面やスプリント管理画面を表示しているため「プロジェクト」をハイライトさせる
    return "projects";
  };

  const page = getActivePage();
  const visible = NAV_ITEMS.filter(n => {
    if (n.roles && !n.roles.includes(userRole)) return false;
    if (n.permission && !userPermissions[n.permission]) return false;
    // ownerはメンバーメニューを非表示（組織管理から各組織のメンバーページへ遷移）
    if (n.id === "members" && userRole === "owner") return false;

    return true;
  });

  const TooltipEl = ({ label }: { label: string }) => (
    // サイドバー幅(64px)の外(left:68)へはみ出してページ側に重なるため、
    // ページの sticky 見出し(zIndex 100〜200)より上に出す。Topbar と同じ 250 の階層
    // (sticky より上・モーダル類 300 以上より下)に合わせ、スプリント/チケット一覧の
    // 固定見出しの裏に隠れないようにする。aside 自体は静的配置でスタッキングコンテキストを
    // 作らないため、この zIndex はルートで sticky 見出しと直接競合する。
    <div style={{
      position: "absolute", left: 68, top: "50%", transform: "translateY(-50%)",
      background: "#1A1714", color: "#fff", fontSize: 11, fontWeight: 600,
      padding: "5px 10px", borderRadius: 7, whiteSpace: "nowrap" as const,
      pointerEvents: "none", zIndex: 250, boxShadow: "0 4px 12px rgba(0,0,0,0.25)",
    }}>
      {label}
      <div style={{ position: "absolute", right: "100%", top: "50%", transform: "translateY(-50%)", width: 0, height: 0, borderTop: "5px solid transparent", borderBottom: "5px solid transparent", borderRight: "6px solid #1A1714" }} />
    </div>
  );

  const NavBtn = ({ id, label, Icon }: { id: Page; label: string; Icon: ElementType }) => {
    const active = page === id;
    return (
      <div style={{ position: "relative" }}
        onMouseEnter={() => setHoveredNav(id)}
        onMouseLeave={() => setHoveredNav(null)}>
        <button
          onClick={(e) => {
            const path = `/${id}`;
            if (tabs) {
              // ⌘/Ctrl+クリックは新規タブ、通常クリックはアクティブタブ内で遷移
              if (e.metaKey || e.ctrlKey) tabs.openTab(path);
              else tabs.navigateActive(path);
            } else {
              // Web版は SPA 遷移(フルリロードだと通話中に CallProvider が
              // アンマウントされ通話が切れるため、window.location は使わない)。
              navigate(path);
            }
          }}
          onContextMenu={tabs ? (e) => { e.preventDefault(); tabs.openTab(`/${id}`); } : undefined}
          style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: "11px 0", position: "relative", border: "none", background: "transparent", cursor: "pointer" }}>
          {active && <div style={{ position: "absolute", left: 0, top: 8, bottom: 8, width: 3, borderRadius: "0 99px 99px 0", background: "#059669" }} />}
          <div style={{ width: 40, height: 40, borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "center", background: active ? "#ECFDF5" : "transparent", border: active ? "1px solid rgba(5,150,105,0.18)" : "1px solid transparent", transition: "all 0.15s" }}
            onMouseEnter={e => { if (!active) { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; } }}
            onMouseLeave={e => { if (!active) { (e.currentTarget as HTMLElement).style.background = "transparent"; } }}>
            <Icon style={{ width: 17, height: 17, color: active ? "#059669" : "#9E9690" }} />
          </div>
        </button>
        {hoveredNav === id && <TooltipEl label={label} />}
      </div>
    );
  };

  return (
    <aside style={{ width: SIDEBAR_WIDTH, background: "#FFFFFF", borderRight: "1px solid rgba(26,23,20,0.07)", display: "flex", flexDirection: "column", alignItems: "center", flexShrink: 0 }}>
      <div style={{ padding: "20px 0 10px", display: "flex", flexDirection: "column", alignItems: "center" }}>
        <div title="Dev Ticket" style={{ width: 38, height: 38, borderRadius: 11, background: "linear-gradient(145deg, #34D399, #059669)", display: "flex", alignItems: "center", justifyContent: "center", boxShadow: "0 4px 12px rgba(5,150,105,0.35), inset 0 1px 0 rgba(255,255,255,0.30)" }}>
          <Ticket style={{ width: 17, height: 17, color: "#fff" }} />
        </div>
      </div>
      <div style={{ width: 28, height: 1, background: "rgba(26,23,20,0.06)", margin: "6px 0 4px" }} />
      <nav style={{ flex: 1, width: "100%", display: "flex", flexDirection: "column", paddingTop: 2 }}>
        {visible.map(({ id, label, icon: Icon }) => (
          <NavBtn key={id} id={id} label={label} Icon={Icon} />
        ))}
      </nav>
      <div style={{ width: "100%", paddingBottom: 16 }}>
        <div style={{ width: 28, height: 1, background: "rgba(26,23,20,0.06)", margin: "4px auto 4px" }} />
        <div style={{ position: "relative" }}
          onMouseEnter={() => setHoveredNav("logout")}
          onMouseLeave={() => setHoveredNav(null)}>
          <button onClick={() => setShowLogoutConfirm(true)}
            style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: "11px 0", border: "none", background: "transparent", cursor: "pointer" }}>
            <div style={{ width: 40, height: 40, borderRadius: 12, display: "flex", alignItems: "center", justifyContent: "center", transition: "all 0.15s" }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#FEF2F2"; }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
              <LogOut style={{ width: 16, height: 16, color: "#C9C4BB" }} />
            </div>
          </button>
          {hoveredNav === "logout" && <TooltipEl label="ログアウト" />}
        </div>
        {/* ENHA2-059-5 上の帯（zIndex 250）より上に出し、上の帯も含めて画面全体を暗くする（ほかのモーダルと同じ 300） */}
        {showLogoutConfirm && (
          <div style={{ position: "fixed", inset: 0, background: "rgba(26,23,20,0.45)", zIndex: 300, display: "flex", alignItems: "center", justifyContent: "center" }}
            onClick={() => setShowLogoutConfirm(false)}>
            <div style={{ background: "#FFFFFF", borderRadius: 20, padding: "28px 28px 24px", width: 340, boxShadow: "0 24px 64px rgba(0,0,0,0.18)" }}
              onClick={e => e.stopPropagation()}>
              <div style={{ width: 48, height: 48, borderRadius: 14, background: "#FEF2F2", display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
                <LogOut style={{ width: 22, height: 22, color: "#DC2626" }} />
              </div>
              <p style={{ fontSize: 16, fontWeight: 700, color: "#1A1714", textAlign: "center" as const, marginBottom: 8 }}>ログアウト</p>
              <p style={{ fontSize: 13, color: "#A09790", textAlign: "center" as const, marginBottom: 24, lineHeight: 1.5 }}>本当にログアウトしますか？<br />ログイン画面に戻ります。</p>
              <div style={{ display: "flex", gap: 10 }}>
                <button onClick={() => setShowLogoutConfirm(false)} disabled={loggingOut}
                  style={{ flex: 1, padding: "11px 0", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "1px solid rgba(26,23,20,0.12)", background: "transparent", cursor: "pointer", color: "#6B6458", transition: "background 0.15s" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                  キャンセル
                </button>
                <button onClick={() => { void handleLogout(); }} disabled={loggingOut}
                  style={{ flex: 1, display: "inline-flex", alignItems: "center", justifyContent: "center", padding: "11px 0", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "none", background: "#DC2626", color: "#fff", cursor: "pointer", transition: "background 0.15s" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#B91C1C"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#DC2626"; }}>
                  ログアウト{loggingOut && <BtnSpinner />}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </aside>
  );
}