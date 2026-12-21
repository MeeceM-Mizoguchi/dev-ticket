// ホワイトボード画面。左にボード一覧、右にリアルタイム共同編集キャンバス（遅延ロード）。
// 権限は議事録と同型（owner/admin=edit固定、他は project_member_permissions を参照）。
import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useParams, useNavigate, useSearchParams } from "react-router";
import { PenTool } from "lucide-react";
import { isSupabaseEnabled } from "@/lib/supabase";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { ProjectSubNav } from "@/app/components/layout/ProjectSubNav";
import { ErrorBoundary } from "@/app/components/ErrorBoundary";
import { BoardListSidebar } from "@/app/components/whiteboard/BoardListSidebar";
import { BoardListToggle } from "@/app/components/whiteboard/BoardListToggle";
import { PrivateBadge } from "@/app/components/whiteboard/PrivateBadge";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { WhiteboardShareDialog } from "@/app/components/whiteboard/WhiteboardShareDialog";
import { NotFoundView } from "@/app/components/shared/NotFoundView";
import { checkProjectAccess } from "@/app/lib/projectAccess";
import {
  listBoards, createBoard, renameBoard, deleteBoard, resolveProject, loadWhiteboardPerms, wbUserColor,
  setBoardVisibility, broadcastBoardAccess, addBoardShares, removeBoardShare, rotatePrivateKey, reloadBoard,
  setBoardArchived,
  loadShareCandidates, type ShareCandidate, type WbAccessEvent,
} from "@/app/lib/whiteboardService";
import { getWbControl } from "@/app/lib/whiteboardControlBus";
import { COMMENT_LINK_PARAM, ELEMENT_LINK_PARAM, REPLY_LINK_PARAM } from "@/app/lib/whiteboardLink";
import { useCanonicalSlugRedirect } from "@/app/hooks/useCanonicalSlugRedirect";
import type { AccessLevel, Whiteboard, WhiteboardShareMember } from "@/app/types";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";

const WhiteboardCanvas = lazy(() => import("@/app/components/whiteboard/WhiteboardCanvas"));

// ボード一覧をたたんだ状態の保存キー（BRU9-046）。プロジェクト横断の「好み」として1キーで持つ。
const COLLAPSE_LS_KEY = "wb_board_list_collapsed";

interface Perms { whiteboard: AccessLevel; wiki: AccessLevel; backlog: AccessLevel; minutes: AccessLevel }

export function WhiteboardPage() {
  const { projectSlug, boardId } = useParams();
  const navigate = useNavigate();
  const [searchParams, setSearchParams] = useSearchParams();
  const { toast } = useToast();
  const { userId, userName, userRole, userOrgId } = useAuth();
  const isAdminRole = userRole === "owner" || userRole === "admin";
  // オブジェクトへのディープリンク（?element=）。着地したら消費して URL から取り除く
  // （残すとボードを切り替えたりリロードするたびに再フォーカスが暴発するため・FileBoxPageと同型）。
  const focusElementId = searchParams.get(ELEMENT_LINK_PARAM);
  // コメントへのディープリンク（?comment=&reply=・ENHA2-039）。同じく着地したら URL から消す。
  const focusCommentId = searchParams.get(COMMENT_LINK_PARAM);
  const focusReplyId = searchParams.get(REPLY_LINK_PARAM);

  const [projectId, setProjectId] = useState<string | null>(null);
  const [projectName, setProjectName] = useState("");
  // 権限なし画面の文言を出し分けるためだけに持つ（未アサインか、権限が無いだけか）。
  const [projectAccessInfo, setProjectAccessInfo] =
    useState<{ members: string[]; organizationId: string | null } | null>(null);
  const [boards, setBoards] = useState<Whiteboard[]>([]);
  const [perms, setPerms] = useState<Perms>({ whiteboard: "view", wiki: "view", backlog: "view", minutes: "view" });
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // 旧識別子(project_slug_aliases)で着地したときの現行slug。URLを正へ寄せるためだけに使う
  const [aliasCanonicalSlug, setAliasCanonicalSlug] = useState<string | null>(null);
  // 初期値は useState 初期化関数で同期的に読む。useEffect で後から反映すると
  // リロード時にサイドバーが一瞬出て消える（チカチカ）ため。
  const [collapsed, setCollapsed] = useState(() => {
    try { return localStorage.getItem(COLLAPSE_LS_KEY) === "1"; } catch { return false; }
  });
  // プライベート解除の確認（公開する側だけ確認する。プライベート化は取り返しがつくので即実行）
  const [unprivateTarget, setUnprivateTarget] = useState<Whiteboard | null>(null);
  // 限定公開（共有するメンバー）のダイアログ。開いた時に候補メンバーを引く
  const [shareTargetId, setShareTargetId] = useState<string | null>(null);
  const [shareCandidates, setShareCandidates] = useState<ShareCandidate[] | null>(null);

  const load = useCallback(async () => {
    if (!isSupabaseEnabled || !projectSlug) { setLoading(false); return; }
    // 404画面はリダイレクトせずその場に留まるので、別PJへ移ったときに前回の判定を
    // 引きずらないよう毎回クリアしてから引き直す。
    setNotFound(false);
    setShareCandidates(null);   // 別PJへ移ったら共有先の候補は引き直す
    const p = await resolveProject(projectSlug);
    if (!p) { setNotFound(true); setLoading(false); return; }
    setAliasCanonicalSlug(p.viaAlias ? p.slug : null);
    setProjectId(p.id);
    setProjectName(p.name);
    setProjectAccessInfo({ members: p.members ?? [], organizationId: p.organizationId });

    // 権限判定はリンクプレビュー（WhiteboardLinkPreview）と共通の関数に集約している。
    // whiteboards の RLS は authenticated 全許可なので、ここがアクセス制御の実体。
    const [boardRows, nextPerms] = await Promise.all([
      listBoards(p.id),
      loadWhiteboardPerms(p.id, userId, isAdminRole),
    ]);
    setBoards(boardRows);
    setPerms(nextPerms);
    setLoading(false);
  }, [projectSlug, isAdminRole, userId]);

  useEffect(() => { void load(); }, [load]);

  // 旧識別子で来たURLを現行のものへ置き換える（配布済みリンクの受け皿）
  useCanonicalSlugRedirect(projectSlug, aliasCanonicalSlug);

  const canEdit = perms.whiteboard === "edit";

  const toggleCollapsed = useCallback(() => {
    setCollapsed((v) => {
      const next = !v;
      try { localStorage.setItem(COLLAPSE_LS_KEY, next ? "1" : "0"); } catch { /* プライベートモード等では保存だけ諦める */ }
      return next;
    });
  }, []);

  // KAIZEN202612-069 一覧の操作（新規・アーカイブ・削除・プライベート）を待つ間、押した所にぐるぐるを出す。
  // 二重に走らせないよう ref でも止める（BUG-05）
  const [boardPending, setBoardPending] = useState<{ id: string | null; label: string } | null>(null);
  const boardPendingRef = useRef(false);
  const withBoardPending = useCallback(async (id: string | null, label: string, fn: () => Promise<void>) => {
    if (boardPendingRef.current) return;
    boardPendingRef.current = true;
    setBoardPending({ id, label });
    try { await fn(); } finally {
      boardPendingRef.current = false;
      setBoardPending(null);
    }
  }, []);

  const handleCreate = useCallback(() => withBoardPending(null, "作っています", async () => {
    if (!projectId) return;
    const b = await createBoard(projectId, "無題のボード", userId);
    if (b) { setBoards((prev) => [b, ...prev]); navigate(`/${projectSlug}/whiteboard/${b.id}`); }
  }), [projectId, userId, projectSlug, navigate, withBoardPending]);

  const handleRename = useCallback(async (id: string, title: string) => {
    await renameBoard(id, title, userId);
    setBoards((prev) => prev.map((b) => (b.id === id ? { ...b, title } : b)));
  }, [userId]);

  // リンク着地の結果。見つからなければ理由を伝え、いずれにせよ着地パラメータは URL から消す。
  const handleFocusResult = useCallback((found: boolean, kind: "element" | "comment" = "element") => {
    if (!found) {
      toast(kind === "comment"
        ? "リンク先のコメントが見つかりませんでした（削除された可能性があります）"
        : "リンク先のオブジェクトが見つかりませんでした（削除された可能性があります）", "info");
    }
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      if (kind === "comment") { next.delete(COMMENT_LINK_PARAM); next.delete(REPLY_LINK_PARAM); }
      else next.delete(ELEMENT_LINK_PARAM);
      return next;
    }, { replace: true });
  }, [toast, setSearchParams]);

  // ── プライベートモードの切替 ───────────────────────────────
  // 実際の可否は DB 側（whiteboards_guard_ownership トリガー）が決める。作成者以外が叩くと失敗する。
  const applyVisibility = useCallback(async (board: Whiteboard, makePrivate: boolean) => {
    // 1) 保存デバウンス(1.5s)の取りこぼしを吐き出す。この直後にチャンネル名が変わり、
    //    キャンバスが張り直って doc_state を読み直すため、待たせたままだとその分が消える。
    const control = getWbControl(board.id);
    await control?.flushSave();
    // 2) 今このボードを開いている他メンバーに知らせる。
    //    自分がそのボードを開いていれば張ってあるチャンネルから、開いていなければ単発で送る。
    const notify = async (p: { targets: string[] | null; reason: "private" | "rekey" }) => {
      if (control) await control.broadcastAccess(p);
      else await broadcastBoardAccess(board.id, userId, p);
    };
    // プライベート化は「更新の前」に送って全員を退去させる（targets:null = 送信者以外の全員）。
    // 放置すると編集はできるのに保存だけ RLS に弾かれ、書いた内容が黙って消える。
    if (makePrivate) await notify({ targets: null, reason: "private" });

    const next = await setBoardVisibility(board, makePrivate, userId);
    if (!next) {
      toast("切り替えできませんでした（ボードの作成者のみ変更できます）", "error");
      return;
    }
    // 解除は誰も締め出さないが、チャンネル名（秘密トークン）が消えるので張り直させる
    // （targets:[] = 該当者なし＝全員 refresh）。放置すると旧チャンネルのまま同期が止まる。
    // こちらは「更新の後」に送る。先に送ると、受け取った側が古い行を読み直してしまう。
    if (!makePrivate) await notify({ targets: [], reason: "rekey" });
    setBoards((prev) => prev.map((b) => (b.id === next.id ? next : b)));
    toast(makePrivate
      ? "プライベートモードにしました。このボードはあなただけが見られます"
      : "プライベートモードを解除しました。プロジェクトのメンバーが見られます", "success");
  }, [userId, toast]);

  // ── 限定公開（共有するメンバーの付け外し） ─────────────────
  // 共有先の候補はダイアログを開いた時に一度だけ引く（PJメンバー＝ほぼ変わらないため）。
  useEffect(() => {
    if (!shareTargetId || !projectId || shareCandidates) return;
    let cancelled = false;
    void (async () => {
      const list = await loadShareCandidates(projectId, userOrgId, userId);
      if (!cancelled) setShareCandidates(list);
    })();
    return () => { cancelled = true; };
  }, [shareTargetId, projectId, shareCandidates, userOrgId, userId]);

  const handleAddShares = useCallback(async (board: Whiteboard, memberIds: string[]) => {
    if (!await addBoardShares(board.id, memberIds, userId)) {
      toast("共有できませんでした（ボードの作成者のみ変更できます）", "error");
      return;
    }
    // 追加する側は鍵の作り直しが要らない（相手はこれからボード行ごと private_key を読める）。
    const next = await reloadBoard(board.id);
    if (next) setBoards((prev) => prev.map((b) => (b.id === next.id ? next : b)));
    toast(`${memberIds.length}人に共有しました`, "success");
  }, [userId, toast]);

  const handleRemoveShare = useCallback(async (board: Whiteboard, member: WhiteboardShareMember) => {
    // 1) 鍵を作り直すとキャンバスが張り直る（DBから読み直す）ので、先にデバウンス保存を吐き出す
    const control = getWbControl(board.id);
    await control?.flushSave();
    if (!await removeBoardShare(board.id, member.id)) {
      toast("共有を解除できませんでした（ボードの作成者のみ変更できます）", "error");
      return;
    }
    // 2) Realtime チャンネルの秘密トークンを作り直す。
    //    外された人はチャンネル名を覚えているので、鍵を替えないと Broadcast に居座って
    //    同期内容を覗き続けられる（RLS はテーブルしか守らない）。
    const rotated = await rotatePrivateKey(board.id, userId) ?? await reloadBoard(board.id);
    // 3) 外した本人は退去、残っているメンバーは新しい鍵で張り直し。鍵を替えた後に送る。
    const payload = { targets: [member.id], reason: "unshare" as const };
    if (control) await control.broadcastAccess(payload);
    else await broadcastBoardAccess(board.id, userId, payload);
    if (rotated) setBoards((prev) => prev.map((b) => (b.id === rotated.id ? rotated : b)));
    toast(`${member.name || "メンバー"}さんへの共有を解除しました`, "success");
  }, [userId, toast]);

  const handleOpenShare = useCallback((id: string) => setShareTargetId(id), []);

  const handleTogglePrivate = useCallback((id: string) => {
    const board = boards.find((b) => b.id === id);
    if (!board) return;
    if (board.visibility === "private") setUnprivateTarget(board);  // 公開に戻すので確認する
    else void withBoardPending(board.id, "保存しています", () => applyVisibility(board, true));
  }, [boards, applyVisibility, withBoardPending]);

  // 開いている最中に、そのボードの公開範囲が変わった。
  //   evicted = 自分が締め出された（プライベート化・共有解除）→ 一覧へ戻す
  //   refresh = 誰かの共有が外れて鍵が作り直された → ボード行を読み直して新しいチャンネルへ張り直す
  //             （キャンバスの key に privateKey を入れてあるので、行が変われば自動でリマウントされる）
  const handleAccessEvent = useCallback((ev: WbAccessEvent) => {
    if (ev.kind === "refresh") { void load(); return; }
    toast(ev.reason === "unshare"
      ? "このボードの共有が解除されました"
      : "このボードはプライベートモードに変更されました", "info");
    navigate(`/${projectSlug}/whiteboard`);
    void load();
  }, [toast, navigate, projectSlug, load]);

  // ── アーカイブ（片付け） ───────────────────────────────
  // 削除ではないので中身は残り、いつでも戻せる。開いているボードを畳んでも追い出さない
  // （畳んだ直後に画面が飛ぶと「消えた」ように見えるため）。
  const handleToggleArchive = useCallback(async (id: string) => {
    const board = boards.find((b) => b.id === id);
    if (!board) return;
    const archive = !board.archivedAt;
    await withBoardPending(id, archive ? "アーカイブしています" : "戻しています", async () => {
      const next = await setBoardArchived(id, archive, userId);
      if (!next) {
        toast("アーカイブを変更できませんでした", "error");
        return;
      }
      setBoards((prev) => prev.map((b) => (b.id === next.id ? next : b)));
      toast(archive
        ? `「${next.title}」をアーカイブしました。一覧の「アーカイブ済み」からいつでも戻せます`
        : `「${next.title}」をアーカイブから戻しました`, "success");
    });
  }, [boards, userId, toast, withBoardPending]);

  const handleDelete = useCallback((id: string) => withBoardPending(id, "削除しています", async () => {
    await deleteBoard(id);
    setBoards((prev) => prev.filter((b) => b.id !== id));
    if (boardId === id) navigate(`/${projectSlug}/whiteboard`);
  }), [boardId, projectSlug, navigate, withBoardPending]);

  // 黙ってリダイレクトせず、理由と開こうとしたURLを出す（docs/not-found-page-design.md）。
  if (!loading && notFound) return <NotFoundView kind="project" />;
  // 権限が無いときの理由を出し分ける（アクセスできる範囲は従来どおり。文言だけを正確にする）。
  // 未アサインなら「権限が無い」ではなく「アサインされていない」と伝えたほうが次の行動につながる。
  if (!loading && perms.whiteboard === "none") {
    const access = checkProjectAccess(projectAccessInfo, { userRole, userName, userOrgId });
    if (access === "not-found") return <NotFoundView kind="project" />;   // 別組織は存在を明かさない
    return access === "no-access"
      ? <NotFoundView kind="no-access" projectLabel={projectName} />
      : <NotFoundView kind="no-permission" label="ホワイトボード" />;
  }
  // ボード単体が見つからない場合は、ボード一覧を残したまま右ペインに
  // 「ボードが見つかりませんでした」を出す既存の作りをそのまま使う（下の JSX）。

  const user = { id: userId, name: userName || "匿名", color: wbUserColor(userId || "anon") };
  const currentBoard = boardId ? boards.find((b) => b.id === boardId) ?? null : null;
  const currentIsPrivate = currentBoard?.visibility === "private";
  const currentIsOwner = !!currentBoard && !!userId && currentBoard.createdBy === userId;
  // 見出しの件数は現役のボードだけを数える（片付けたものまで足すと減った実感が出ない）
  const activeCount = boards.filter((b) => !b.archivedAt).length;
  const shareBoard = shareTargetId ? boards.find((b) => b.id === shareTargetId) ?? null : null;

  // ボード選択状態にかかわらず、collapsed が true のときはサイドバーを折りたたむ
  // （折りたたんだ状態でも再展開用のボタン BoardListToggle が表示されるため展開可能）
  const sidebarHidden = collapsed;

  return (
    <div style={{ padding: "24px 24px 0", minWidth: 900 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 12 }}>
        {/* 🌟 BRU13-047: タブ(ProjectSubNav)は固定幅。幅が足りない時はこの見出し側が先に縮む */}
        <div style={{ minWidth: 0 }}>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.02em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>ホワイトボード</h1>
          <p style={{ fontSize: 12, color: "#A09790", marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{projectName ? `${projectName} · ${activeCount} 件` : <BtnSpinner size={11} inFlex />}</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          {!loading && currentIsPrivate && currentBoard && (
            <PrivateBadge sharedWith={currentBoard.sharedWith} isOwner={currentIsOwner} />
          )}
          {/* 畳んだボードも開けるので、今どちらを見ているのかを明示する（編集は普通にできる） */}
          {!loading && currentBoard?.archivedAt && (
            <span title="アーカイブ済みのボードです。編集はできますが、一覧では「アーカイブ済み」に入っています"
              style={{ fontSize: 11, fontWeight: 600, padding: "4px 10px", background: "#F4F5F6", color: "#6B6560", borderRadius: 20, border: "1px solid rgba(26,23,20,0.12)" }}>アーカイブ済み</span>
          )}
          {!loading && perms.whiteboard === "view" && (
            <span style={{ fontSize: 11, fontWeight: 600, padding: "4px 10px", background: "#FEF3C7", color: "#92400E", borderRadius: 20, border: "1px solid rgba(217,119,6,0.25)" }}>閲覧のみ</span>
          )}
          <ProjectSubNav projectSlug={projectSlug ?? ""} active="whiteboard" marginBottom={0}
            whiteboardPerm={perms.whiteboard} wikiPerm={perms.wiki} backlogPerm={perms.backlog} minutesPerm={perms.minutes} />
        </div>
      </div>

      <div style={{ display: "flex", gap: 16, height: "calc(100vh - 175px)", overflow: "hidden" }}>
        {/* たたんだ時は width:0 で残さず外す（非表示の検索inputにTabフォーカスが入るのを防ぐ）。
            アニメーションは付けない: transition 中に Excalidraw の ResizeObserver が毎フレーム
            発火してcanvas再描画がジャンクするため、即時切替にする（BRU9-046）。 */}
        {!sidebarHidden && (
          <BoardListSidebar
            boards={boards} selectedId={boardId ?? null} canEdit={canEdit} loading={loading} userId={userId}
            isPlatformOwner={userRole === "owner"}
            onSelect={(id) => navigate(`/${projectSlug}/whiteboard/${id}`)}
            onCreate={handleCreate} onRename={handleRename} onDelete={handleDelete}
            onTogglePrivate={handleTogglePrivate}
            onToggleArchive={handleToggleArchive}
            onOpenShare={handleOpenShare}
            onCollapse={toggleCollapsed}
            pending={boardPending}
          />
        )}
        <div style={{ position: "relative", flex: 1, background: "#FFFFFF", borderRadius: 14, border: "1px solid rgba(26,23,20,0.07)", overflow: "hidden" }}>
          {!boardId ? (
            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", height: "100%", color: "#A09790", gap: 10 }}>
              <PenTool style={{ width: 34, height: 34, color: "#D8D3CC" }} />
              <span style={{ fontSize: 13 }}>ボードを選択または作成してください</span>
            </div>
          ) : loading || !currentBoard ? (
            // ボード行が揃うまでキャンバスをマウントしない。
            // プライベートボードは行に入っている private_key がチャンネル名の一部なので、
            // 先にマウントすると一瞬だけ公開チャンネル(wb:{id})へ繋がり、そこへ図形を配信してしまう。
            <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#A09790", fontSize: 13 }}>
              {loading ? <InlineLoading label="ホワイトボードを読み込み中" /> : "ボードが見つかりませんでした"}
            </div>
          ) : (
            // ボード切替時は resetKeys で境界を自動リセットし、前ボードの例外を持ち越さない（BRU7-043）。
            <ErrorBoundary resetKeys={[boardId]}>
              <Suspense fallback={<div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#A09790", fontSize: 13 }}><InlineLoading label="ホワイトボードを読み込み中" /></div>}>
                <WhiteboardCanvas
                  // プライベート切替や共有解除（＝秘密トークンの作り直し）でチャンネル名が変わるので、
                  // キーに含めて丸ごと張り直す（中途半端に生き残ったオーバーレイが古い api を掴むのを避ける）。
                  key={`${boardId}:${currentBoard.visibility}:${currentBoard.privateKey}`}
                  boardId={boardId}
                  title={currentBoard.title}
                  user={user}
                  canEdit={canEdit}
                  projectSlug={projectSlug ?? ""}
                  projectId={projectId}
                  isPrivate={currentIsPrivate}
                  sharedWith={currentBoard.sharedWith}
                  isBoardOwner={currentIsOwner}
                  boardOwnerName={currentBoard.createdByName}
                  channelKey={currentBoard.privateKey || null}
                  onAccessEvent={handleAccessEvent}
                  focusElementId={focusElementId}
                  focusCommentId={focusCommentId}
                  focusReplyId={focusReplyId}
                  onFocusResult={handleFocusResult}
                />
              </Suspense>
            </ErrorBoundary>
          )}
          {/* たたんだ状態の展開ボタン。キャンバス左上（Excalidraw標準ハンバーガーはCSSで非表示・
              左プロパティ島は margin-top:52px）に浮かせる。Canvasルートは isolation:isolate なので
              zIndex:1 で十分に前面へ出るうえ、疑似全画面(zIndex:3000)時は自動的に隠れる。 */}
          {sidebarHidden && (
            <BoardListToggle collapsed onToggle={toggleCollapsed} variant="floating" />
          )}
        </div>
      </div>

      {shareBoard && (
        <WhiteboardShareDialog
          board={shareBoard}
          candidates={shareCandidates ?? []}
          loadingCandidates={shareCandidates === null}
          onAdd={(ids) => handleAddShares(shareBoard, ids)}
          onRemove={(m) => handleRemoveShare(shareBoard, m)}
          // 付け外しできるのは作成者だけ。オーナーが他の人のボードを開いたときは確認のみ
          readOnly={shareBoard.createdBy !== userId}
          onClose={() => setShareTargetId(null)} />
      )}

      {unprivateTarget && (
        <ConfirmDialog
          title="プライベートモードの解除"
          message={`「${unprivateTarget.title}」をプロジェクトのメンバー全員が見られる状態に戻します。${
            unprivateTarget.sharedWith.length > 0 ? "いま設定している共有メンバーの指定も解除されます。" : ""}`}
          confirmLabel="解除する"
          confirmColor="#059669"
          hasWarningText={false}
          onConfirm={() => applyVisibility(unprivateTarget, false)}
          onClose={() => setUnprivateTarget(null)} />
      )}
    </div>
  );
}
