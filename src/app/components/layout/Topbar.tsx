import { useState, useEffect, useCallback, useRef } from "react";
import { Bell, Trash2, ClipboardList, Check, Bug, Megaphone, ChevronRight, Fingerprint, ShieldOff, Info, Copy, X, RefreshCw, Unlink } from "lucide-react";
import { useNavigate } from "react-router";
import { useRefresh } from "@/app/contexts/RefreshContext";
import { NOTIFICATIONS as MOCK_NOTIFICATIONS } from "@/app/data/mock";
import { Avatar } from "@/app/components/shared/Avatar";
import { useAuth } from "@/app/contexts/AuthContext";
import { biometricAuth } from "@/lib/biometricAuth";
import { GlobalSearch } from "@/app/components/layout/GlobalSearch";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { mapNotification } from "@/app/lib/mappers";
import { BugReportModal } from "@/app/components/bug-report/BugReportModal";
import { CallButton } from "@/app/components/call/CallButton";
import { AnnouncementModal } from "@/app/components/announcements/AnnouncementModal";
import { APP_VERSION, APP_BUILD_DATE, APP_BUILD_AT_TEXT, formatJstDateTime, formatElapsed } from "@/lib/version";
import { copyText } from "@/lib/clipboard";
import { checkForUpdate } from "@/app/hooks/useVersionCheck";
import { buildWhiteboardPath, parseWhiteboardMentionContext } from "@/app/lib/whiteboardLink";
import { buildFileCommentPath, parseFileMentionContext } from "@/app/lib/fileCommentLink";
import { parseRequestMentionContext } from "@/app/lib/requests";
import { buildWbsLogPath, parseWbsLogMentionContext } from "@/app/lib/wbsLogNotify";
import { buildWbsProposalPath, parseWbsProposalMentionContext } from "@/app/lib/wbsService";
import type { AppNotification, ActionMemoCategory, NotificationType, Announcement, AnnouncementItem } from "@/app/types";
import { useGoogleAccountLink } from "@/app/hooks/useGoogleAccountLink";
import { startGoogleOAuth, disconnectGoogle } from "@/app/lib/googleDrive";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { GoogleGLogo } from "@/app/components/files/GoogleGLogo";
import { useToast } from "@/app/contexts/ToastContext";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";

function notifTypeToCategory(type: NotificationType): ActionMemoCategory {
  if (type === "assign") return "todo";
  if (type === "review_request" || type === "revision_request") return "review";
  if (type === "review_approved") return "test";
  return "memo";
}

function formatRelative(ts: string): string {
  if (!ts) return "";
  const diff = Date.now() - new Date(ts).getTime();
  const m = Math.floor(diff / 60000);
  if (m < 1) return "今";
  if (m < 60) return `${m}分前`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}時間前`;
  return `${Math.floor(h / 24)}日前`;
}

const NOTIF_VIEWED_KEY = "notif_last_viewed_at";

export function Topbar() {
  const { userName, userRole, userId, isSystemAdmin } = useAuth();
  const { refreshNonce, refreshing, refresh } = useRefresh();
  const navigate = useNavigate();
  const [showBugReport, setShowBugReport] = useState(false);
  const closeBugReport = useCallback(() => setShowBugReport(false), []);
  const [showNotif, setShowNotif] = useState(false);
  const [hoveredNotifId, setHoveredNotifId] = useState<string | null>(null);
  const [existingActionNotifIds, setExistingActionNotifIds] = useState<Set<string>>(new Set());
  const [justAddedId, setJustAddedId] = useState<string | null>(null);
  const [hoveredActionBtnId, setHoveredActionBtnId] = useState<string | null>(null);

  // 生体認証メニュー
  const [showUserMenu, setShowUserMenu] = useState(false);
  const [bioSupported, setBioSupported] = useState(false);
  const [bioRegistered, setBioRegistered] = useState(false);
  const [bioBusy, setBioBusy] = useState(false);
  const [bioToast, setBioToast] = useState<{ kind: "success" | "error"; text: string } | null>(null);

  // Googleアカウントの紐づけ（BRU17-028）。組織でGoogleドライブ連携が有効なときだけメニューに出す
  const googleLink = useGoogleAccountLink();
  const { toast } = useToast();
  // BUG-05 連携開始は await を含むので ref で二重起動を止める
  const googleLinkingRef = useRef(false);
  const [googleLinking, setGoogleLinking] = useState(false);
  const handleLinkGoogle = useCallback(async () => {
    if (googleLinkingRef.current) return;
    googleLinkingRef.current = true;
    setGoogleLinking(true);
    try {
      // 連携が済むと今の画面へ戻ってくる（後処理は GoogleLinkReturnHandler）
      await startGoogleOAuth();
    } catch (e) {
      toast(e instanceof Error ? e.message : "連携を開始できませんでした", "error");
      googleLinkingRef.current = false;
      setGoogleLinking(false);
    }
  }, [toast]);

  // 紐づけの解除。確認ダイアログを挟む（ConfirmDialog が処理中の二度押しを止める）
  const [confirmGoogleUnlink, setConfirmGoogleUnlink] = useState(false);
  const handleUnlinkGoogle = useCallback(async () => {
    try {
      // Google 側の許可も取り消され、DevTicket に保存していたトークンも消える（api/google の disconnect）
      await disconnectGoogle();
      toast("Googleアカウントの紐づけを解除しました");
    } catch (e) {
      toast(e instanceof Error ? e.message : "紐づけを解除できませんでした", "error");
    }
    await googleLink.reload().catch(() => undefined);
  }, [toast, googleLink]);

  // バージョン情報ポップアップ
  const [showVersion, setShowVersion] = useState(false);
  const [versionCopied, setVersionCopied] = useState(false);
  const [versionHistory, setVersionHistory] = useState<{ version: string; released_at: string }[] | null>(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  // 「最新版を確認して再読み込み」: 確認中 / 最新だった
  const [versionChecking, setVersionChecking] = useState(false);
  const [versionIsLatest, setVersionIsLatest] = useState(false);

  // お知らせ
  const [announcement, setAnnouncement] = useState<Announcement | null>(null);
  const [showAnnouncement, setShowAnnouncement] = useState(false);
  const [announcementAnchorX, setAnnouncementAnchorX] = useState(0);
  const announcementBtnRef = useRef<HTMLButtonElement>(null);
  
  // お知らせの未読状態（光らせるフラグ）
  const [hasUnreadAnnounce, setHasUnreadAnnounce] = useState(false);

  const openVersion = useCallback(() => {
    setShowUserMenu(false);
    setVersionCopied(false);
    setVersionIsLatest(false);
    setShowVersion(true);
    if (isSystemAdmin && isSupabaseEnabled) {
      setHistoryLoading(true);
      setVersionHistory(null);
      supabase!.from("app_version").select("version, released_at").order("released_at", { ascending: false }).limit(50)
        .then(({ data }) => { setVersionHistory(data ?? []); setHistoryLoading(false); });
    }
    // 開いた瞬間に新しい版（公開準備中を含む）が無いか確かめる。履歴には新しい版が出ているのに
    // 定期確認の順番待ちでプログレスが出ない、というすき間を無くすため。
    // 新しい版があればバージョン情報は閉じ、更新のプログレスに任せる。
    void checkForUpdate({ fresh: true }).then(r => { if (r === "updating") setShowVersion(false); });
  }, [isSystemAdmin]);

  // 単なる location.reload() だと、デプロイ中(DBには記録済み・本番はまだ旧版)は旧版が返るだけで
  // 何も変わらなかった。自動更新と同じ確認に乗せ、公開待ち〜リロードまで更新オーバーレイに任せる。
  const versionCheckingRef = useRef(false);
  const handleCheckLatest = useCallback(async () => {
    if (versionCheckingRef.current) return;
    versionCheckingRef.current = true;
    setVersionChecking(true);
    setVersionIsLatest(false);
    try {
      const r = await checkForUpdate({ manual: true });
      if (r === "updating") setShowVersion(false);
      else if (r === "latest") setVersionIsLatest(true);
      else window.location.reload(); // 確認できない環境(dev・オフライン等)は従来どおり再読み込み
    } finally {
      versionCheckingRef.current = false;
      setVersionChecking(false);
    }
  }, []);

  const handleCopyVersion = useCallback(async () => {
    const ok = await copyText(APP_VERSION);
    if (ok) { setVersionCopied(true); setTimeout(() => setVersionCopied(false), 1800); }
  }, []);

  const refreshBioState = useCallback(async () => {
    try {
      const [supported, registered] = await Promise.all([
        biometricAuth.isSupported(),
        biometricAuth.isRegisteredOnThisDevice(),
      ]);
      setBioSupported(supported);
      setBioRegistered(registered);
    } catch { /* noop */ }
  }, []);

  useEffect(() => { void refreshBioState(); }, [refreshBioState]);

  // バージョン情報モーダルは Esc で閉じる
  useEffect(() => {
    if (!showVersion) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setShowVersion(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showVersion]);

  useEffect(() => {
    if (!bioToast) return;
    const t = setTimeout(() => setBioToast(null), 3500);
    return () => clearTimeout(t);
  }, [bioToast]);

  const handleRegisterBio = useCallback(async () => {
    setBioBusy(true);
    try {
      const r = await biometricAuth.register();
      if (r.ok) {
        setBioRegistered(true);
        setBioToast({ kind: "success", text: "生体認証を登録しました。" });
      } else {
        setBioToast({ kind: "error", text: r.error || "生体認証の登録に失敗しました。" });
      }
    } catch (e: any) {
      setBioToast({ kind: "error", text: e?.message || "生体認証の登録に失敗しました。" });
    } finally {
      setBioBusy(false);
      setShowUserMenu(false);
    }
  }, []);

  const handleRemoveBio = useCallback(async () => {
    setBioBusy(true);
    try {
      const r = await biometricAuth.removeCredential();
      if (r.ok) {
        setBioRegistered(false);
        setBioToast({ kind: "success", text: "生体データを削除しました。" });
      } else {
        setBioToast({ kind: "error", text: r.error || "削除に失敗しました。" });
      }
    } catch (e: any) {
      setBioToast({ kind: "error", text: e?.message || "削除に失敗しました。" });
    } finally {
      setBioBusy(false);
      setShowUserMenu(false);
    }
  }, []);

  const [notifications, setNotifications] = useState<AppNotification[]>(
    !isSupabaseEnabled ? MOCK_NOTIFICATIONS : []
  );
  const [lastViewedAt, setLastViewedAt] = useState<string>(
    () => localStorage.getItem(NOTIF_VIEWED_KEY) ?? ""
  );

  const loadAnnouncement = useCallback(async () => {
    if (!isSupabaseEnabled) return;
    const { data } = await supabase!
      .from("announcements")
      .select("*")
      .eq("is_active", true)
      .order("created_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (data) {
      const items: AnnouncementItem[] = Array.isArray(data.items)
        ? data.items.map((r: Record<string, string>) => ({ imageUrl: r.image_url ?? "", description: r.description ?? "" }))
        : [];
      
      setAnnouncement({ id: data.id, orgId: data.org_id, title: data.title ?? "", items, isActive: data.is_active ?? true, createdAt: data.created_at ?? "", updatedAt: data.updated_at ?? "" });
      
      const storageKey = `last_viewed_announcement_id_${userName || "guest"}`;
      const lastViewedId = localStorage.getItem(storageKey);
      
      if (!lastViewedId || lastViewedId !== `${data.id}_${data.updated_at || data.created_at}`) {
        setHasUnreadAnnounce(true);
      } else {
        setHasUnreadAnnounce(false);
      }
    } else {
      setAnnouncement(null);
    }
  }, [userName]);

  useEffect(() => { loadAnnouncement(); }, [loadAnnouncement]);

  const unreadCount = notifications.filter(n => !n.isRead).length;
  const hasNewSinceLastView = !showNotif && notifications.some(
    n => !n.isRead && (!lastViewedAt || n.createdAt > lastViewedAt)
  );

  // 宛先の人の ID が入っている通知は、自分の ID のものだけにする（ENHA2-060-2。
  // 同じ組織の同姓同名の人への通知を出さないため。列が無い環境では今までどおり名前で読む）
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const toMyNotifications = (rows: any[]) =>
    rows.filter(r => !r.recipient_id || r.recipient_id === userId).map(mapNotification);

  const loadNotifications = async () => {
    if (!isSupabaseEnabled || !userName) return;
    const { data, error = null } = await supabase!
      .from("notifications")
      .select("*")
      .eq("user_name", userName)
      .is("hidden_at", null)
      .order("created_at", { ascending: false })
      .limit(20);
    if (error) {
      const { data: d2, error: e2 } = await supabase!
        .from("notifications")
        .select("*")
        .eq("user_name", userName)
        .order("created_at", { ascending: false })
        .limit(20);
      if (e2) { console.error("[notifications] load failed:", e2.message); return; }
      if (d2) setNotifications(toMyNotifications(d2));
      return;
    }
    if (data) setNotifications(toMyNotifications(data));
  };

  const loadExistingActionIds = async () => {
    if (!isSupabaseEnabled || !userName) return;
    const { data, error = null } = await supabase!
      .from("action_memos")
      .select("source_notification_id")
      .eq("user_name", userName)
      .not("source_notification_id", "is", null);
    if (error) {
      console.error("[action_memos] load existing ids failed:", error.message);
      return;
    }
    if (data) {
      setExistingActionNotifIds(new Set(data.map((r: any) => r.source_notification_id).filter(Boolean)));
    }
  };

  useEffect(() => {
    loadNotifications();
    if (!isSupabaseEnabled) return;
    const id = setInterval(loadNotifications, 30000);
    return () => clearInterval(id);
  }, [userName, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  // ソフト更新(ヘッダーの更新ボタン)時に、Topbar 自身が持つ通知/お知らせも再取得する。
  // ページ本体は key 再マウントで再取得されるが、Topbar は再マウントされないためここで拾う。
  const refreshMountedRef = useRef(false);
  useEffect(() => {
    if (!refreshMountedRef.current) { refreshMountedRef.current = true; return; }
    loadNotifications();
    loadAnnouncement();
  }, [refreshNonce]); // eslint-disable-line react-hooks/exhaustive-deps

  const handleOpen = () => {
    const now = new Date().toISOString();
    setShowNotif(true);
    setLastViewedAt(now);
    localStorage.setItem(NOTIF_VIEWED_KEY, now);
    loadExistingActionIds();
  };

  const handleDeleteNotif = async (e: React.MouseEvent, notifId: string) => {
    e.stopPropagation();
    setNotifications(prev => prev.filter(n => n.id !== notifId));
    if (isSupabaseEnabled) {
      const { error } = await supabase!
        .from("notifications")
        .update({ hidden_at: new Date().toISOString() })
        .eq("id", notifId);
      if (error) console.error("[notifications] hide failed:", error.message);
    }
  };

  // KAIZEN202612-069 待っている操作。通知を押した（既読にしてから移る）・アクションに足す・すべて既読
  const [notifOpening, setNotifOpening] = useState(false);
  const [addingActionId, setAddingActionId] = useState<string | null>(null);
  const addingActionRef = useRef(false);
  const [markingAll, setMarkingAll] = useState(false);
  const markingAllRef = useRef(false);

  const handleAddToActionList = async (e: React.MouseEvent, notif: AppNotification) => {
    e.stopPropagation();
    if (existingActionNotifIds.has(notif.id)) return;
    // BUG-05 同じ通知を二重にアクションへ足さない
    if (addingActionRef.current) return;
    addingActionRef.current = true;
    setAddingActionId(notif.id);
    try {
      await addToActionListNow(notif);
    } finally {
      addingActionRef.current = false;
      setAddingActionId(null);
    }
  };
  const addToActionListNow = async (notif: AppNotification) => {
    const category = notifTypeToCategory(notif.type);
    if (isSupabaseEnabled && userName) {
      const { error } = await supabase!.from("action_memos").insert({
        user_name: userName,
        title: notif.title,
        content: notif.body,
        category,
        source_notification_id: notif.id,
        ticket_id: notif.ticketId ?? null,
        ticket_wbs: notif.ticketWbs ?? "",
        ticket_title: notif.ticketTitle ?? "",
        project_slug: notif.projectSlug ?? "",
      });
      if (error) {
        console.error("[action_memos] insert failed:", error.message);
        return;
      }
    }
    setExistingActionNotifIds(prev => new Set([...prev, notif.id]));
    setJustAddedId(notif.id);
    setTimeout(() => setJustAddedId(null), 1800);
  };

  const handleNotifClick = async (notif: AppNotification) => {
    setShowNotif(false);
    if (!notif.isRead && isSupabaseEnabled) {
      // 吹き出しは先に閉じるので、既読にしている間はベルのボタンにぐるぐるを出す
      setNotifOpening(true);
      try {
        await supabase!.from("notifications").update({ is_read: true }).eq("id", notif.id);
      } finally {
        setNotifOpening(false);
      }
      setNotifications(prev => prev.map(n => n.id === notif.id ? { ...n, isRead: true } : n));
    }
    // 依頼リスト宛て（ENHA2-060）。「その他」の依頼は projectSlug が空なので、先に判定する。
    const requestId = parseRequestMentionContext(notif.mentionContext);
    if (requestId) {
      navigate(`/requests?id=${encodeURIComponent(requestId)}`);
      return;
    }
    // 削除したタスク（ENHA2-032）宛ての過去のお知らせ。タスクは ENHA2-060 で依頼リストに置き換えたので、依頼リストを開く。
    if (notif.mentionContext?.startsWith("task:")) {
      navigate("/requests");
      return;
    }
    // ホワイトボードのコメント宛て（ENHA2-039）。チケットではないので専用の飛び先へ。
    const wb = parseWhiteboardMentionContext(notif.mentionContext);
    // ファイルボックスのコメント宛て（BRU12-025）。ファイルボックスでビューアを開いて着地する。
    const fc = parseFileMentionContext(notif.mentionContext);
    // WBS の行のログ宛て（KAIZEN202612-012）。WBS の画面でその行のログを開いて着地する。
    const wl = parseWbsLogMentionContext(notif.mentionContext);
    // WBS の AI からの更新の案の確認依頼宛て（KAIZEN202612-027）。その案の画面を開く。
    const wp = parseWbsProposalMentionContext(notif.mentionContext);
    if (wl && notif.projectSlug) {
      navigate(buildWbsLogPath(notif.projectSlug, wl.sheetId, wl.itemId));
    } else if (wp && notif.projectSlug) {
      navigate(buildWbsProposalPath(notif.projectSlug, wp.sheetId, wp.proposalId));
    } else if (wb && notif.projectSlug) {
      navigate(buildWhiteboardPath(notif.projectSlug, wb.boardId, null, wb.commentId));
    } else if (fc && notif.projectSlug) {
      navigate(buildFileCommentPath(notif.projectSlug, fc.fileId, fc.commentId));
    } else if (notif.projectSlug && notif.ticketWbs) {
      const anchor = notif.mentionContext ? `?anchor=${encodeURIComponent(notif.mentionContext)}` : "";
      navigate(`/${notif.projectSlug}/${notif.ticketWbs}${anchor}`);
    } else if (notif.projectSlug) {
      navigate(`/${notif.projectSlug}`);
    }
  };

  const handleMarkAsReadAndClose = useCallback(() => {
    setShowAnnouncement(false);
    if (announcement) {
      const storageKey = `last_viewed_announcement_id_${userName || "guest"}`;
      localStorage.setItem(storageKey, `${announcement.id}_${announcement.updatedAt || announcement.createdAt}`);
      setHasUnreadAnnounce(false);
    }
  }, [announcement, userName]);

  return (
    <>
    {showBugReport && <BugReportModal onClose={closeBugReport} />}
    {showAnnouncement && announcement && (
      <AnnouncementModal announcement={announcement} onClose={handleMarkAsReadAndClose} anchorX={announcementAnchorX} />
    )}
    {showVersion && (
      <div
        onClick={() => setShowVersion(false)}
        style={{ position: "fixed", inset: 0, zIndex: 400, background: "rgba(26,23,20,0.38)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 }}>
        {/* 縦は flex 1本。上半分（バージョン/更新日時/再読み込み）は固定で、
            あふれた分は「更新履歴」のリストだけがスクロールする。 */}
        <div
          onClick={e => e.stopPropagation()}
          style={{ width: 420, maxWidth: "100%", maxHeight: "80vh", display: "flex", flexDirection: "column", overflow: "hidden", background: "#fff", borderRadius: 16, boxShadow: "0 20px 60px rgba(0,0,0,0.24)", border: "1px solid rgba(26,23,20,0.08)" }}>

          {/* ヘッダー */}
          <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "16px 18px 12px", flexShrink: 0 }}>
            <Info style={{ width: 17, height: 17, color: "#059669", flexShrink: 0 }} />
            <span style={{ fontSize: 14.5, fontWeight: 700, color: "#1A1714" }}>バージョン情報</span>
            <button
              onClick={() => setShowVersion(false)}
              style={{ marginLeft: "auto", display: "flex", alignItems: "center", justifyContent: "center", width: 26, height: 26, borderRadius: 8, border: "none", background: "transparent", cursor: "pointer" }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
              <X style={{ width: 15, height: 15, color: "#6B6458" }} />
            </button>
          </div>

          {/* 稼働中のバージョンと、その更新日時 */}
          <div style={{ margin: "0 18px", padding: "14px 16px", borderRadius: 12, background: "#F7F8F7", border: "1px solid rgba(26,23,20,0.06)", flexShrink: 0 }}>
            <div style={{ fontSize: 11, fontWeight: 700, color: "#A09790", letterSpacing: 0.4 }}>ご利用中のバージョン</div>
            <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
              <span style={{ fontSize: 19, fontWeight: 700, color: "#1A1714", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>{APP_VERSION}</span>
              <button
                onClick={handleCopyVersion}
                title="バージョンをコピー"
                style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 8px", borderRadius: 7, border: "1px solid rgba(26,23,20,0.10)", background: "#fff", cursor: "pointer" }}>
                {versionCopied
                  ? <Check style={{ width: 12, height: 12, color: "#059669" }} />
                  : <Copy style={{ width: 12, height: 12, color: "#6B6458" }} />}
                <span style={{ fontSize: 11, fontWeight: 600, color: versionCopied ? "#059669" : "#6B6458" }}>{versionCopied ? "コピーしました" : "コピー"}</span>
              </button>
            </div>
            <div style={{ height: 1, background: "rgba(26,23,20,0.07)", margin: "12px 0" }} />
            <div style={{ fontSize: 11, fontWeight: 700, color: "#A09790", letterSpacing: 0.4 }}>更新日時</div>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginTop: 5, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, fontWeight: 700, color: "#1A1714" }}>
                {APP_BUILD_AT_TEXT || "不明"}
              </span>
              {APP_BUILD_DATE && (
                <span style={{ fontSize: 11.5, fontWeight: 600, color: "#A09790" }}>（{formatElapsed(APP_BUILD_DATE)}）</span>
              )}
            </div>
            <div style={{ fontSize: 10.5, color: "#A09790", marginTop: 4 }}>日本時間（JST）で表示しています</div>
          </div>

          {/* 更新確認 */}
          <div style={{ padding: "12px 18px 0", flexShrink: 0 }}>
            <button
              onClick={() => { void handleCheckLatest(); }}
              disabled={versionChecking}
              style={{ width: "100%", display: "flex", alignItems: "center", justifyContent: "center", gap: 7, padding: "9px 10px", borderRadius: 9, border: "1px solid rgba(26,23,20,0.10)", background: "#fff", cursor: versionChecking ? "default" : "pointer" }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#fff"; }}>
              <RefreshCw style={{ width: 13, height: 13, color: "#6B6458" }} />
              <span style={{ fontSize: 12.5, fontWeight: 600, color: "#3D3732" }}>最新版を確認して再読み込み{versionChecking && <BtnSpinner />}</span>
            </button>
            {versionIsLatest && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 5, marginTop: 7, fontSize: 11.5, fontWeight: 600, color: "#047857" }}>
                <Check style={{ width: 12, height: 12 }} />
                最新のバージョンをご利用中です
              </div>
            )}
          </div>

          {/* 更新履歴（システム管理会社のみ） */}
          {isSystemAdmin && isSupabaseEnabled && (
            <div style={{ padding: "16px 18px 16px", display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: "#A09790", letterSpacing: 0.4, marginBottom: 6, flexShrink: 0 }}>更新履歴</div>
              {historyLoading ? (
                <div style={{ fontSize: 12, color: "#A09790", padding: "8px 0" }}><InlineLoading /></div>
              ) : !versionHistory || versionHistory.length === 0 ? (
                <div style={{ fontSize: 12, color: "#A09790", padding: "8px 0" }}>履歴はまだありません。</div>
              ) : (
                <div style={{ flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 10 }}>
                  {versionHistory.map((h, i) => (
                    <div key={h.version} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 11px", background: h.version === APP_VERSION ? "#ECFDF5" : "#fff", borderTop: i === 0 ? "none" : "1px solid rgba(26,23,20,0.06)" }}>
                      <span style={{ fontSize: 11.5, fontWeight: 700, color: "#1A1714", fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }}>{h.version}</span>
                      {h.version === APP_VERSION && (
                        <span style={{ fontSize: 10, fontWeight: 700, color: "#047857", background: "rgba(5,150,105,0.12)", borderRadius: 999, padding: "1px 6px" }}>使用中</span>
                      )}
                      <span style={{ marginLeft: "auto", fontSize: 11, color: "#6B6458", whiteSpace: "nowrap" }}>{formatJstDateTime(h.released_at)}</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* 履歴セクションが無い（一般ユーザー）ときの下余白 */}
          {!(isSystemAdmin && isSupabaseEnabled) && <div style={{ height: 16, flexShrink: 0 }} />}
        </div>
      </div>
    )}
    {/* position:relative + zIndex でヘッダー自体を独立したスタッキングコンテキストにし、
        ドロップダウン(通知/ユーザーメニュ)がページ側のsticky見出し(zIndex 100〜200)の裏に隠れないようにする。
        モーダル類(zIndex 300以上)より下に保つことで、全画面ダイアログは従来どおりヘッダーの上に被さる。 */}
    <header style={{ height: 52, background: "#FFFFFF", borderBottom: "1px solid rgba(20,26,22,0.08)", display: "flex", alignItems: "center", padding: "0 20px", gap: 10, flexShrink: 0, position: "relative", zIndex: 250 }}>
      <style>{`
        @keyframes bellGlow { 0%,100%{box-shadow:0 0 0 0 rgba(5,150,105,0.45)} 50%{box-shadow:0 0 0 7px rgba(5,150,105,0)} }
        @keyframes announcementPulse {
          0% { box-shadow: 0 2px 8px rgba(5,150,105,0.35), 0 0 0 0 rgba(5,150,105,0.5), inset 0 1px 0 rgba(255,255,255,0.22); }
          50% { box-shadow: 0 4px 14px rgba(5,150,105,0.50), 0 0 0 8px rgba(5,150,105,0), inset 0 1px 0 rgba(255,255,255,0.22); }
          100% { box-shadow: 0 2px 8px rgba(5,150,105,0.35), 0 0 0 0 rgba(5,150,105,0), inset 0 1px 0 rgba(255,255,255,0.22); }
        }
        /* 🌟 追加: バッジがピコピコと元気に飛び跳ねるアニメーション */
        @keyframes badgeBounce {
          0%, 100%, 20%, 50%, 80% { transform: translateY(0); }
          40% { transform: translateY(-5px); }
          60% { transform: translateY(-2.5px); }
        }
        @keyframes topbarRefreshSpin { to { transform: rotate(360deg); } }
      `}</style>
      <GlobalSearch />

      {/* お知らせバナー */}
      {announcement && (
        <button
          ref={announcementBtnRef}
          onClick={() => {
            if (announcementBtnRef.current) {
              const rect = announcementBtnRef.current.getBoundingClientRect();
              setAnnouncementAnchorX(Math.round(rect.left + rect.width / 2));
            }
            setShowAnnouncement(true);
          }}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 7,
            padding: hasUnreadAnnounce ? "0 13px 0 6px" : "0 13px 0 9px", // バッジの有無で左パディングを微調整
            height: 34,
            borderRadius: 10,
            border: "none",
            background: "linear-gradient(135deg, #34D399 0%, #059669 100%)",
            cursor: "pointer",
            flexShrink: 0,
            maxWidth: 360,
            transition: "opacity 0.15s, box-shadow 0.15s",
            animation: hasUnreadAnnounce ? "announcementPulse 2s infinite ease-in-out" : "none",
            boxShadow: hasUnreadAnnounce ? "none" : "0 2px 8px rgba(5,150,105,0.30), inset 0 1px 0 rgba(255,255,255,0.22)"
          }}
          onMouseEnter={e => {
            if (!hasUnreadAnnounce) e.currentTarget.style.boxShadow = "0 4px 14px rgba(5,150,105,0.45), inset 0 1px 0 rgba(255,255,255,0.22)";
          }}
          onMouseLeave={e => {
            if (!hasUnreadAnnounce) e.currentTarget.style.boxShadow = "0 2px 8px rgba(5,150,105,0.30), inset 0 1px 0 rgba(255,255,255,0.22)";
          }}
        >
          {/* 🌟 改善: 未読のときだけ、左側にピコピコ跳ねる赤い「NEW」バッジを出現させる */}
          {hasUnreadAnnounce ? (
            <span style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              background: "#EF4444",
              color: "#FFFFFF",
              fontSize: "9px",
              fontWeight: 900,
              padding: "1px 5px",
              borderRadius: "6px",
              height: "16px",
              boxShadow: "0 2px 4px rgba(239,68,68,0.3)",
              animation: "badgeBounce 2.5s infinite ease-in-out",
              flexShrink: 0
            }}>
              NEW
            </span>
          ) : (
            <Megaphone style={{ width: 14, height: 14, color: "rgba(255,255,255,0.88)", flexShrink: 0 }} />
          )}

          <span style={{
            fontSize: 13, fontWeight: 700, color: "#fff",
            whiteSpace: "nowrap" as const, overflow: "hidden", textOverflow: "ellipsis",
            maxWidth: 260,
          }}>
            {announcement.title}
          </span>
          {announcement.items.length > 0 && (
            <ChevronRight style={{ width: 13, height: 13, color: "rgba(255,255,255,0.55)", flexShrink: 0 }} />
          )}
        </button>
      )}

      <div style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 4 }}>
        {/* 音声通話ボタン */}
        <CallButton />

        {/* 更新ボタン: フルリロードせず全データを再取得する(通話は切断されない) */}
        <button
          onClick={() => refresh()}
          disabled={refreshing}
          title="最新の状態に更新（通話中でも切断されません）"
          style={{ position: "relative", width: 34, height: 34, borderRadius: 9, border: "none", cursor: refreshing ? "default" : "pointer", display: "flex", alignItems: "center", justifyContent: "center", background: "transparent", transition: "background 0.15s" }}
          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
          <RefreshCw style={{ width: 15, height: 15, color: "#9E9690", animation: refreshing ? "topbarRefreshSpin 0.8s linear infinite" : "none" }} />
        </button>

        {/* バグ報告ボタン */}
        <button
          onClick={() => { setShowBugReport(true); }}
          title="バグ・不具合を報告する"
          style={{ position: "relative", width: 34, height: 34, borderRadius: 9, border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", background: "transparent", transition: "background 0.15s" }}
          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#FEF2F2"; }}
          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
          <Bug style={{ width: 15, height: 15, color: "#9E9690" }} />
        </button>

        <div style={{ position: "relative" }}>
          <button
            onClick={() => { if (showNotif) { setShowNotif(false); setHoveredNotifId(null); } else handleOpen(); }}
            style={{ position: "relative", width: 34, height: 34, borderRadius: 9, border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center", background: showNotif ? "#F4F5F6" : hasNewSinceLastView ? "rgba(5,150,105,0.06)" : "transparent", animation: hasNewSinceLastView ? "bellGlow 1.8s ease-in-out infinite" : "none", transition: "background 0.15s" }}
            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
            onMouseLeave={e => { if (!showNotif) (e.currentTarget as HTMLElement).style.background = hasNewSinceLastView ? "rgba(5,150,105,0.06)" : "transparent"; }}>
            {notifOpening
              ? <span aria-label="通知を開いています" style={{ display: "flex", color: "#6B6458" }}><BtnSpinner size={15} inFlex /></span>
              : <Bell style={{ width: 15, height: 15, color: hasNewSinceLastView ? "#059669" : "#9E9690", transition: "color 0.15s" }} />}
            {unreadCount > 0 && (
              <span style={{ position: "absolute", top: 4, right: 4, minWidth: 14, height: 14, borderRadius: 7, background: "#059669", border: "1.5px solid #FFFFFF", fontSize: 8, color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", fontWeight: 700, padding: "0 2px" }}>
                {unreadCount}
              </span>
            )}
          </button>

          {showNotif && (
            <>
              <div style={{ position: "fixed", inset: 0, zIndex: 40 }} onClick={() => { setShowNotif(false); setHoveredNotifId(null); }} />
              <div style={{ position: "absolute", top: 40, right: 0, width: 340, background: "#fff", borderRadius: 14, boxShadow: "0 8px 32px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.06)", border: "1px solid rgba(26,23,20,0.08)", zIndex: 50, overflow: "hidden" }}>
                <div style={{ padding: "14px 16px 12px", borderBottom: "1px solid rgba(26,23,20,0.06)", display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: "#1A1714", fontFamily: "var(--font-heading)" }}>お知らせ</span>
                  {unreadCount > 0 && <span style={{ fontSize: 10, background: "#ECFDF5", color: "#059669", padding: "2px 8px", borderRadius: 20, fontWeight: 700 }}>{unreadCount}件 未読</span>}
                </div>

                <div style={{ maxHeight: 360, overflowY: "auto" }}>
                  {notifications.length === 0 ? (
                    <div style={{ padding: "32px 16px", textAlign: "center" as const, color: "#B0A9A4", fontSize: 12 }}>お知らせはありません</div>
                  ) : notifications.map(notif => {
                    const isAlreadyAdded = existingActionNotifIds.has(notif.id);
                    const isJustAdded = justAddedId === notif.id;
                    const isActionBtnHovered = hoveredActionBtnId === notif.id;

                    const actionIconColor = isJustAdded
                      ? "#059669"
                      : isAlreadyAdded
                        ? "#B0A9A4"
                        : isActionBtnHovered
                          ? "#059669"
                          : "#C9C4BB";

                    return (
                      <div key={notif.id}
                        onClick={() => handleNotifClick(notif)}
                        style={{ padding: "12px 16px", borderBottom: "1px solid rgba(26,23,20,0.04)", background: hoveredNotifId === notif.id ? "#F4F5F6" : notif.isRead ? "transparent" : "#F0FDF8", cursor: "pointer", transition: "background 0.12s" }}
                        onMouseEnter={() => setHoveredNotifId(notif.id)}
                        onMouseLeave={() => { setHoveredNotifId(null); setHoveredActionBtnId(null); }}>
                        <div style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
                          <div style={{ width: 6, height: 6, borderRadius: "50%", background: notif.isRead ? "transparent" : "#059669", marginTop: 5, flexShrink: 0 }} />
                          <div style={{ flex: 1, minWidth: 0 }}>
                            <p style={{ fontSize: 12, fontWeight: 600, color: "#1A1714", lineHeight: 1.3, marginBottom: 2 }}>{notif.title}</p>
                            <p style={{ fontSize: 11, color: "#A09790", lineHeight: 1.4, marginBottom: 4 }}>{notif.body}</p>
                            <span style={{ fontSize: 10, color: "#C9C4BB", fontFamily: "var(--font-mono)" }}>{formatRelative(notif.createdAt)}</span>
                          </div>

                          <div style={{ display: "flex", flexDirection: "column", gap: 2, flexShrink: 0, marginTop: 1, opacity: hoveredNotifId === notif.id ? 1 : 0, transition: "opacity 0.15s" }}>
                            <div style={{ position: "relative" }}>
                              <button
                                onClick={isAlreadyAdded ? e => e.stopPropagation() : e => handleAddToActionList(e, notif)}
                                onMouseEnter={() => setHoveredActionBtnId(notif.id)}
                                onMouseLeave={() => setHoveredActionBtnId(null)}
                                style={{
                                  background: isJustAdded ? "#ECFDF5" : "none",
                                  border: "none",
                                  cursor: isAlreadyAdded ? "default" : "pointer",
                                  padding: 4, borderRadius: 6,
                                  color: actionIconColor,
                                  transition: "color 0.15s, background 0.15s",
                                  opacity: isAlreadyAdded && !isJustAdded ? 0.45 : 1,
                                  lineHeight: 0,
                                  display: "block",
                                }}
                              >
                                {addingActionId === notif.id ? <BtnSpinner size={13} inFlex /> : isAlreadyAdded ? <Check style={{ width: 13, height: 13 }} /> : <ClipboardList style={{ width: 13, height: 13 }} />}
                              </button>

                              {isAlreadyAdded && !isJustAdded && isActionBtnHovered && (
                                <div style={{
                                  position: "absolute", right: "calc(100% + 8px)", top: "50%",
                                  transform: "translateY(-50%)",
                                  background: "#1A1714", color: "#fff",
                                  fontSize: 10, fontWeight: 600,
                                  padding: "5px 9px", borderRadius: 6,
                                  whiteSpace: "nowrap" as const,
                                  zIndex: 200, pointerEvents: "none",
                                  boxShadow: "0 2px 8px rgba(0,0,0,0.2)",
                                }}>
                                  すでに追加されています
                                  <div style={{ position: "absolute", right: -4, top: "50%", transform: "translateY(-50%)", width: 0, height: 0, borderTop: "4px solid transparent", borderBottom: "4px solid transparent", borderLeft: "5px solid #1A1714" }} />
                                </div>
                              )}

                              {isJustAdded && (
                                <div style={{
                                  position: "absolute", right: "calc(100% + 8px)", top: "50%",
                                  transform: "translateY(-50%)",
                                  background: "#059669", color: "#fff",
                                  fontSize: 10, fontWeight: 600,
                                  padding: "5px 9px", borderRadius: 6,
                                  whiteSpace: "nowrap" as const,
                                  zIndex: 200, pointerEvents: "none",
                                  boxShadow: "0 2px 8px rgba(5,150,105,0.3)",
                                }}>
                                  アクションリストに追加しました
                                  <div style={{ position: "absolute", right: -4, top: "50%", transform: "translateY(-50%)", width: 0, height: 0, borderTop: "4px solid transparent", borderBottom: "4px solid transparent", borderLeft: "5px solid #059669" }} />
                                </div>
                              )}
                            </div>

                            <button
                              onClick={e => handleDeleteNotif(e, notif.id)}
                              style={{ background: "none", border: "none", cursor: "pointer", padding: 4, borderRadius: 6, color: "#C9C4BB", transition: "color 0.15s", lineHeight: 0, display: "block" }}
                              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.color = "#EF4444"; }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.color = "#C9C4BB"; }}>
                              <Trash2 style={{ width: 13, height: 13 }} />
                            </button>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div style={{ padding: "10px 16px", borderTop: "1px solid rgba(26,23,20,0.06)", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <button
                    onClick={async () => {
                      if (!isSupabaseEnabled || !userName || markingAllRef.current) return;
                      markingAllRef.current = true;
                      setMarkingAll(true);
                      try {
                        await supabase!.from("notifications").update({ is_read: true }).eq("user_name", userName).eq("is_read", false);
                        setNotifications(prev => prev.map(n => ({ ...n, isRead: true })));
                      } finally {
                        markingAllRef.current = false;
                        setMarkingAll(false);
                      }
                    }}
                    disabled={markingAll}
                    style={{ display: "inline-flex", alignItems: "center", fontSize: 12, color: "#059669", fontWeight: 600, background: "none", border: "none", cursor: markingAll ? "progress" : "pointer" }}>
                    すべて既読にする{markingAll && <BtnSpinner size={11} />}
                  </button>
                  <button
                    onClick={async () => {
                      setNotifications([]);
                      if (isSupabaseEnabled && userName) {
                        await supabase!.from("notifications").update({ hidden_at: new Date().toISOString() }).eq("user_name", userName).is("hidden_at", null);
                      }
                    }}
                    style={{ fontSize: 12, color: "#EF4444", fontWeight: 600, background: "none", border: "none", cursor: "pointer" }}>
                    すべて削除
                  </button>
                </div>
              </div>
            </>
          )}
        </div>
        <div style={{ width: 1, height: 18, background: "rgba(26,23,20,0.08)", margin: "0 4px" }} />
        <div style={{ position: "relative" }}>
          <button
            onClick={() => {
              if (showUserMenu) { setShowUserMenu(false); return; }
              void refreshBioState();
              // プロジェクトの設定で解除・連携し直した分も拾う
              void googleLink.reload().catch(() => undefined);
              setShowUserMenu(true);
            }}
            style={{ display: "flex", alignItems: "center", gap: 7, padding: "4px 10px 4px 5px", borderRadius: 9999, background: showUserMenu ? "#ECECEC" : "#F4F5F6", border: "none", cursor: "pointer", transition: "background 0.15s" }}
            onMouseEnter={e => { if (!showUserMenu) (e.currentTarget as HTMLElement).style.background = "#ECECEC"; }}
            onMouseLeave={e => { if (!showUserMenu) (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}>
            <Avatar name={userName} size="xs" />
            <span style={{ fontSize: 12, fontWeight: 600, color: "#3D3732" }}>{userName}</span>
          </button>

          {showUserMenu && (
            <>
              <div style={{ position: "fixed", inset: 0, zIndex: 40 }} onClick={() => setShowUserMenu(false)} />
              <div style={{ position: "absolute", top: 40, right: 0, width: 264, background: "#fff", borderRadius: 14, boxShadow: "0 8px 32px rgba(0,0,0,0.16), 0 2px 8px rgba(0,0,0,0.06)", border: "1px solid rgba(26,23,20,0.08)", zIndex: 50, overflow: "hidden", padding: 6 }}>
                {!bioSupported ? (
                  <div style={{ padding: "12px 12px", fontSize: 12, color: "#A09790", lineHeight: 1.5 }}>
                    この端末では生体認証を利用できません。
                  </div>
                ) : !bioRegistered ? (
                  <button
                    onClick={handleRegisterBio}
                    disabled={bioBusy}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 9, border: "none", background: "transparent", cursor: bioBusy ? "default" : "pointer", textAlign: "left", opacity: bioBusy ? 0.6 : 1, transition: "background 0.12s" }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                    <Fingerprint style={{ width: 16, height: 16, color: "#059669", flexShrink: 0 }} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#1A1714" }}>生体認証を登録{bioBusy && <BtnSpinner />}</span>
                  </button>
                ) : (
                  <button
                    onClick={handleRemoveBio}
                    disabled={bioBusy}
                    style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 9, border: "none", background: "transparent", cursor: bioBusy ? "default" : "pointer", textAlign: "left", opacity: bioBusy ? 0.6 : 1, transition: "background 0.12s" }}
                    onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#FEF2F2"; }}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                    <ShieldOff style={{ width: 16, height: 16, color: "#EF4444", flexShrink: 0 }} />
                    <span style={{ fontSize: 13, fontWeight: 600, color: "#EF4444" }}>生体データを削除{bioBusy && <BtnSpinner />}</span>
                  </button>
                )}

                {/* Googleアカウントの紐づけ（BRU17-028） */}
                {googleLink.driveEnabled && googleLink.linked !== null && (
                  <>
                    <div style={{ height: 1, background: "rgba(26,23,20,0.06)", margin: "4px 4px" }} />
                    {googleLink.linked ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 10px" }}>
                        <span style={{ display: "flex", flexShrink: 0 }}><GoogleGLogo size={16} /></span>
                        <div style={{ minWidth: 0, flex: 1 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span style={{ fontSize: 13, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}>Googleアカウント</span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: 3, fontSize: 10, fontWeight: 700, color: "#047857", background: "rgba(5,150,105,0.12)", borderRadius: 999, padding: "1px 7px", whiteSpace: "nowrap" }}>
                              <Check style={{ width: 10, height: 10 }} />紐づけ済み
                            </span>
                          </div>
                          {googleLink.googleEmail && (
                            <div title={googleLink.googleEmail}
                              style={{ fontSize: 11, color: "#A09790", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                              {googleLink.googleEmail}
                            </div>
                          )}
                          {/* 別のアカウントへの変更は紐づけをやり直すだけ（Google の画面でアカウントを選び直す）。
                              前のアカウントの許可はサーバーが取り消す（api/google の oauth-callback） */}
                          <div style={{ display: "flex", gap: 6, marginTop: 8 }}>
                            <button
                              onClick={() => { void handleLinkGoogle(); }}
                              disabled={googleLinking}
                              style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 9px", borderRadius: 7, border: "1px solid rgba(26,23,20,0.12)", background: "#fff", fontSize: 11, fontWeight: 600, color: "#3D3732", cursor: googleLinking ? "default" : "pointer", opacity: googleLinking ? 0.6 : 1, whiteSpace: "nowrap" }}>
                              <RefreshCw style={{ width: 11, height: 11 }} />
                              別のアカウントに変更{googleLinking && <BtnSpinner inFlex />}
                            </button>
                            <button
                              onClick={() => { setShowUserMenu(false); setConfirmGoogleUnlink(true); }}
                              disabled={googleLinking}
                              style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 9px", borderRadius: 7, border: "1px solid rgba(220,38,38,0.25)", background: "#FEF2F2", fontSize: 11, fontWeight: 600, color: "#DC2626", cursor: googleLinking ? "default" : "pointer", opacity: googleLinking ? 0.6 : 1, whiteSpace: "nowrap" }}>
                              <Unlink style={{ width: 11, height: 11 }} />
                              解除
                            </button>
                          </div>
                        </div>
                      </div>
                    ) : (
                      <button
                        onClick={() => { void handleLinkGoogle(); }}
                        disabled={googleLinking}
                        style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 9, border: "none", background: "transparent", cursor: googleLinking ? "default" : "pointer", textAlign: "left", opacity: googleLinking ? 0.6 : 1, transition: "background 0.12s" }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                        <span style={{ display: "flex", flexShrink: 0 }}><GoogleGLogo size={16} /></span>
                        <span style={{ fontSize: 13, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}>
                          Googleアカウントを紐づける{googleLinking && <BtnSpinner />}
                        </span>
                      </button>
                    )}
                  </>
                )}

                <div style={{ height: 1, background: "rgba(26,23,20,0.06)", margin: "4px 4px" }} />

                <button
                  onClick={openVersion}
                  style={{ width: "100%", display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", textAlign: "left", transition: "background 0.12s" }}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                  <Info style={{ width: 16, height: 16, color: "#6B6458", flexShrink: 0 }} />
                  <span style={{ fontSize: 13, fontWeight: 600, color: "#1A1714", whiteSpace: "nowrap" }}>バージョン情報</span>
                  <span style={{ marginLeft: "auto", fontSize: 11, fontWeight: 600, color: "#A09790", whiteSpace: "nowrap", flexShrink: 0 }}>{APP_VERSION}</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>

      {/* Googleアカウントの紐づけ解除の確認 */}
      {confirmGoogleUnlink && (
        <ConfirmDialog
          title="Googleアカウントの紐づけ解除"
          confirmLabel="解除する"
          hasWarningText={false}
          message={[
            `${googleLink.googleEmail ?? "Googleアカウント"} の紐づけを解除しますか？`,
            "",
            "・解除すると、Googleファイルの新規作成・変換・取り込みができなくなります（もう一度紐づければ使えます）",
            "・これまでに共有されたGoogleファイルの権限は、Google側にそのまま残ります",
            // 開く直前の権限付与（ensure-access）は作成者のトークンで行うため
            "・あなたが作成したGoogleファイルを、他のメンバーが開けるようにする処理が失敗することがあります",
            ...(userRole === "admin" || userRole === "owner"
              ? ["・共有ドライブの保存先を設定した管理者が解除すると、他のメンバーのGoogleファイル操作が失敗することがあります"]
              : []),
          ].join("\n")}
          onConfirm={handleUnlinkGoogle}
          onClose={() => setConfirmGoogleUnlink(false)}
        />
      )}

      {/* 生体認証用トースト */}
      {bioToast && (
        <div style={{ 
          position: "fixed", top: 64, right: 20, zIndex: 60, 
          display: "flex", alignItems: "center", gap: 8, 
          padding: "10px 14px", borderRadius: 10, 
          background: bioToast.kind === "success" ? "#ECFDF5" : "#FEF2F2", 
          border: `1px solid ${bioToast.kind === "success" ? "rgba(5,150,105,0.25)" : "rgba(239,68,68,0.25)"}`, 
          boxShadow: "0 8px 24px rgba(0,0,0,0.12)" 
        }}>
          {bioToast.kind === "success"
            ? <Check style={{ width: 15, height: 15, color: "#059669" }} />
            : <ShieldOff style={{ width: 15, height: 15, color: "#EF4444" }} />}
          <span style={{ fontSize: 12.5, fontWeight: 600, color: bioToast.kind === "success" ? "#047857" : "#DC2626" }}>{bioToast.text}</span>
        </div>
      )}
    </header>
    </>
  );
}