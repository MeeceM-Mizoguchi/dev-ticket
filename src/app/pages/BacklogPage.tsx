import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useParams } from "react-router";
import { Plus, GitBranch, ClipboardList, Trash2, Ticket, Search, X, FolderPlus, FolderOpen, Link2, CornerDownRight, KeyRound } from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { useAuth } from "@/app/contexts/AuthContext";
import { usePreviewPanel } from "@/app/contexts/PreviewPanelContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { useToast } from "@/app/contexts/ToastContext";
import { mapProject, mapBacklogItem, mapTicketCategory, mapSprintTicket } from "@/app/lib/mappers";
import { getDefaultProgressForStatus } from "@/app/lib/helpers";
import type { Project, BacklogItem, BacklogAttachment, BacklogStatus, Priority, Sprint, TicketCategory, AccessLevel, UserPermissions, SprintTicket } from "@/app/types";
import { TicketDetailPanel } from "@/app/components/tickets/TicketDetailPanel";
import { ProjectSubNav } from "@/app/components/layout/ProjectSubNav";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { NotFoundView, projectAccessView } from "@/app/components/shared/NotFoundView";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { RichEditor } from "@/app/components/shared/RichEditor";
import { ImageAttachments } from "@/app/components/shared/ImageAttachments";
import { FileAttachments } from "@/app/components/shared/FileAttachments";
import {
  reserveBacklogIds, createBacklogFolder, fetchBacklogAttachments, uploadBacklogAttachment, deleteBacklogAttachment, purgeBacklogAttachments,
} from "@/app/lib/backlogItems";
import { downloadTicketAttachment } from "@/app/lib/ticketAttachments";
import { NewSprintDialog } from "@/app/components/sprints/NewSprintDialog";
import { ApiIntegrationDialog } from "@/app/components/tickets/ApiIntegrationDialog";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { emitLinkItemsChanged } from "@/app/lib/linkSuggestSync";
import { DocTree, FolderMoveModal, buildDocTree, isCyclicMove, type DocTreeNode } from "@/app/components/shared/DocTree";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { useCopyShareLink } from "@/app/hooks/useCopyShareLink";
import { findProjectBySlug } from "@/app/lib/projectResolve";
import { useCanonicalSlugRedirect } from "@/app/hooks/useCanonicalSlugRedirect";

const PRIORITY_META: Record<Priority, { label: string; color: string; bg: string }> = {
  high: { label: "高", color: "#DC2626", bg: "#FEF2F2" },
  medium: { label: "中", color: "#D97706", bg: "#FFF7ED" },
  low: { label: "低", color: "#0284C7", bg: "#F0F9FF" },
};

const STATUS_META: Record<BacklogStatus, { label: string; color: string; bg: string }> = {
  open: { label: "未対応", color: "#6B7280", bg: "#F3F4F6" },
  "in-progress": { label: "対応中", color: "#D97706", bg: "#FFF7ED" },
  converted: { label: "チケット化済", color: "#059669", bg: "#ECFDF5" },
  archived: { label: "アーカイブ", color: "#9CA3AF", bg: "#F4F5F6" },
};

// ─── チケット化モーダル ─────────────────────────────────────
// BRU24-001-4 親子・添付ファイル対応:
//   ・親の項目 … まだチケット化していない子の項目も、子チケット（親WBS-1, -2 …）としてまとめて作る
//   ・子の項目 … 親がチケット化済みなら、そのチケットの子チケットとして足す（スプリントは親と同じ）
//               親がまだバックログにあれば「親と一緒にチケット化してください」と出して何も作らない
//   ・添付ファイルは backlog_attachments → ticket_attachments へ行を付け替える（実体は動かさない）
function newTicketId(): string {
  return `TKT-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function ConvertToTicketModal({
  item, parentItem, childItems, project, sprints: initialSprints, onClose, onConverted,
}: {
  item: BacklogItem;
  /** item が子の項目のときの親の項目 */
  parentItem: BacklogItem | null;
  /** item が親の項目のときの、まだチケット化していない子の項目 */
  childItems: BacklogItem[];
  project: Project;
  sprints: Sprint[];
  onClose: () => void;
  onConverted: () => void;
}) {
  const [sprints, setSprints] = useState<Sprint[]>(initialSprints);
  const [sprintId, setSprintId] = useState(initialSprints[0]?.id ?? "");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const [showNewSprint, setShowNewSprint] = useState(false);
  const { userName } = useAuth();
  const { toast } = useToast();

  // 子の項目のとき: 親がチケット化済みなら子チケットとして足す。まだなら止める
  const parentTicketed = !!parentItem && parentItem.status === "converted" && !!parentItem.convertedTicketId;
  const blockedByParent = !!parentItem && !parentTicketed;

  const reloadSprints = useCallback(async () => {
    if (!isSupabaseEnabled) return;
    const { data } = await supabase!
      .from("sprints")
      .select("id, project_id, name, goal, status, start_date, end_date, identifier")
      .eq("project_id", project.id)
      .order("created_at", { ascending: false });
    const mapped: Sprint[] = (data ?? []).map((s: any) => ({
      id: s.id, projectId: s.project_id, name: s.name, goal: s.goal || "",
      status: s.status, startDate: s.start_date, endDate: s.end_date,
      identifier: s.identifier || "", tickets: [],
    }));
    setSprints(mapped);
    if (mapped.length > 0) setSprintId(mapped[0].id);
  }, [project.id]);

  const toTicketRow = (src: BacklogItem, id: string, wbs: string, sprint: string, parentId: string | null) => ({
    id, sprint_id: sprint, wbs, title: src.title, status: "todo",
    priority: src.priority, assignee: src.assignee || "", estimated_hours: src.estimatedHours || 0,
    progress: getDefaultProgressForStatus("todo"), description: src.description || "", created_by: userName || null,
    images: src.images?.length ? src.images : [], category_id: src.categoryId ?? null, parent_id: parentId,
  });

  // 添付ファイルをチケットへ付け替える。失敗してもチケットは作れているので、止めずに知らせる
  const moveAttachments = async (pairs: { itemId: string; ticketId: string }[]) => {
    const itemIds = pairs.map(p => p.itemId);
    const { data: rows, error } = await supabase!.from("backlog_attachments").select("*")
      .eq("project_id", project.id).in("item_id", itemIds)
      .order("created_at", { ascending: true }).order("id", { ascending: true });
    if (error) { console.warn("[BacklogPage] 添付の取得に失敗:", error.message); return; }
    if (!rows || rows.length === 0) return;
    const ticketByItem = new Map(pairs.map(p => [p.itemId, p.ticketId]));
    const { error: insErr } = await supabase!.from("ticket_attachments").insert(rows.map(a => ({
      ticket_id: ticketByItem.get(a.item_id),
      file_name: a.file_name, file_size: a.file_size, file_type: a.file_type,
      file_path: a.file_path, file_url: a.file_url, uploaded_by: a.uploaded_by, created_at: a.created_at,
    })));
    if (insErr) { toast("添付ファイルをチケットへ移せませんでした（バックログに残っています）", "error"); return; }
    await supabase!.from("backlog_attachments").delete().eq("project_id", project.id).in("item_id", itemIds);
  };

  const markConverted = (pairs: { itemId: string; ticketId: string; wbs: string }[]) => Promise.all(pairs.map(p =>
    supabase!.from("backlog_items").update({
      status: "converted", converted_ticket_id: p.ticketId, converted_ticket_wbs: p.wbs,
      updated_at: new Date().toISOString(),
    }).eq("id", p.itemId).eq("project_id", project.id)));

  const handleConvert = async () => {
    if (blockedByParent) return;
    if (savingRef.current) return;
    if (!parentTicketed && !sprintId) { toast("スプリントを選択してください", "error"); return; }
    savingRef.current = true;
    setSaving(true);
    try {
      if (parentTicketed && parentItem?.convertedTicketId) {
        // ── 親チケットの子として足す。枝番は既存の子の続きから（bulkTicketInsert と同じ数え方） ──
        const { data: parentRow } = await supabase!.from("sprint_tickets")
          .select("id, wbs, sprint_id, parent_id").eq("id", parentItem.convertedTicketId).maybeSingle();
        if (!parentRow) { toast("親のチケットが見つかりません", "error"); return; }
        if (parentRow.parent_id) { toast("子チケットの下にさらに子チケットは作れません", "error"); return; }
        const { data: childRows } = await supabase!.from("sprint_tickets").select("wbs")
          .eq("parent_id", parentRow.id).like("wbs", `${parentRow.wbs}-%`);
        const nextChildNum = (childRows ?? []).reduce((max, row) => {
          const n = parseInt(String(row.wbs).slice(String(parentRow.wbs).length + 1), 10);
          return Number.isNaN(n) ? max : Math.max(max, n);
        }, 0) + 1;
        const wbs = `${parentRow.wbs}-${nextChildNum}`;
        const ticketId = newTicketId();
        const { error: insErr } = await supabase!.from("sprint_tickets")
          .insert(toTicketRow(item, ticketId, wbs, parentRow.sprint_id, parentRow.id));
        if (insErr) { toast("チケット作成に失敗しました", "error"); return; }
        await moveAttachments([{ itemId: item.id, ticketId }]);
        await markConverted([{ itemId: item.id, ticketId, wbs }]);
        emitLinkItemsChanged(project.id, "ticket");
        emitLinkItemsChanged(project.id, "backlog");
        toast(`${wbs} として ${parentRow.wbs} の子チケットを作成しました`);
        onConverted();
        return;
      }

      const sprint = sprints.find(s => s.id === sprintId);
      const prefix = sprint?.identifier || project.wbsPrefix || "T";
      const { data: maxRow } = await supabase!
        .from("sprint_tickets").select("wbs").in("sprint_id", sprints.map(s => s.id))
        .like("wbs", `${prefix}-%`).order("wbs", { ascending: false }).limit(1).maybeSingle();
      const nextNum = (parseInt(maxRow?.wbs?.slice(prefix.length + 1) ?? "0", 10) || 0) + 1;
      const wbs = `${prefix}-${String(nextNum).padStart(3, "0")}`;
      const ticketId = newTicketId();

      // 親と子は1回の insert にまとめる（親だけ先に見えて子が遅れて出るのを防ぐ。BUG-04）
      const pairs = [{ itemId: item.id, ticketId, wbs }];
      const rows = [toTicketRow(item, ticketId, wbs, sprintId, null)];
      childItems.forEach((child, i) => {
        const childWbs = `${wbs}-${i + 1}`;
        const childTicketId = newTicketId();
        rows.push(toTicketRow(child, childTicketId, childWbs, sprintId, ticketId));
        pairs.push({ itemId: child.id, ticketId: childTicketId, wbs: childWbs });
      });
      const { error: insErr } = await supabase!.from("sprint_tickets").insert(rows);
      if (insErr) { toast("チケット作成に失敗しました", "error"); return; }

      await moveAttachments(pairs);
      await markConverted(pairs);

      emitLinkItemsChanged(project.id, "ticket"); // 他タブの # サジェストへ即時反映
      emitLinkItemsChanged(project.id, "backlog");

      toast(childItems.length > 0
        ? `${wbs} としてチケットを作成しました（子チケット ${childItems.length}件）`
        : `${wbs} としてチケットを作成しました`);
      onConverted();
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <>
      <DialogShell title={`${item.id} をチケット化`} onClose={onClose} size="sm"
        footer={<>
          <BtnSecondary onClick={onClose} disabled={saving}>{blockedByParent ? "閉じる" : "キャンセル"}</BtnSecondary>
          {!blockedByParent && <button type="button" onClick={handleConvert} disabled={saving}
            style={{ padding: "9px 20px", background: saving ? "#9CA3AF" : "#059669", color: "#fff", fontSize: 13, fontWeight: 700, borderRadius: 10, border: "none", cursor: saving ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 6 }}>
            チケットを作成{saving && <BtnSpinner inFlex />}
          </button>}
        </>}>
        <p style={{ fontSize: 13, color: "#1A1714", margin: 0 }}>{item.title}</p>
        {blockedByParent ? (
          <p style={{ fontSize: 12, color: "#B45309", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 9, padding: "10px 12px", margin: 0, lineHeight: 1.6 }}>
            親の項目（{parentItem?.id}）がまだバックログにあります。親と一緒にチケット化してください。
          </p>
        ) : parentTicketed ? (
          <p style={{ fontSize: 12, color: "#1A1714", margin: 0, lineHeight: 1.6 }}>
            親の項目（{parentItem?.id}）のチケット <strong>{parentItem?.convertedTicketWbs ?? ""}</strong> の子チケットとして追加します（スプリントは親と同じになります）。
          </p>
        ) : (<>
        {childItems.length > 0 && (
          <p style={{ fontSize: 12, color: "#1A1714", background: "#F5F3FF", borderRadius: 9, padding: "8px 12px", margin: 0, lineHeight: 1.6 }}>
            子の項目 {childItems.length}件（{childItems.map(c => c.id).join("、")}）も子チケットとして一緒に作成します。
          </p>
        )}
        <div>
          <label style={{ fontSize: 11, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 5 }}>追加先スプリント</label>
          {sprints.length === 0 ? (
            <p style={{ fontSize: 12, color: "#B0A9A4", margin: 0 }}>スプリントがありません</p>
          ) : (
            <CustomSelect value={sprintId} onChange={setSprintId}
              options={sprints.map(s => ({ value: s.id, label: s.name }))} placeholder="スプリントを選択" />
          )}
          <button
            type="button"
            onClick={() => setShowNewSprint(true)}
            style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 8, padding: "5px 10px", fontSize: 11, fontWeight: 600, color: "#059669", background: "#ECFDF5", border: "1px solid #A7F3D0", borderRadius: 7, cursor: "pointer" }}>
            <Plus style={{ width: 11, height: 11 }} />新規スプリントを作成
          </button>
        </div>
        </>)}
      </DialogShell>

      {showNewSprint && (
        <NewSprintDialog
          projectId={project.id}
          onClose={() => setShowNewSprint(false)}
          onCreated={() => { setShowNewSprint(false); reloadSprints(); }}
          currentSprintCount={sprints.length}
        />
      )}
    </>
  );
}

// ─── 左サイドバー アイテム行の中身 ─────────────────────────────
// ツリー(DocTree)の行と、検索結果の平坦な一覧の両方から使う。
// 行そのもの（選択・ドラッグ・メニュー）は呼び出し側が持つ。
function BacklogRowContent({
  item, isSelected, projectSlug,
}: {
  item: BacklogItem; isSelected: boolean; projectSlug: string;
}) {
  const navigate = useNavigate();
  const pMeta = PRIORITY_META[item.priority];
  const sMeta = STATUS_META[item.status];
  const isConverted = item.status === "converted" && !!(item.convertedTicketWbs || item.convertedTicketId);
  const isDone = item.status === "converted" || item.status === "archived";

  // KAIZEN202612-069 WBS を DB に聞いてから開くときは、待つ間ボタンにぐるぐるを出し、二重に押させない
  const [opening, setOpening] = useState(false);
  const openingRef = useRef(false);
  const handleOpenTicket = async (e: React.MouseEvent) => {
    e.stopPropagation();
    if (item.convertedTicketWbs) {
      navigate(`/${projectSlug}/${item.convertedTicketWbs}`);
      return;
    }
    if (item.convertedTicketId && isSupabaseEnabled) {
      if (openingRef.current) return;
      openingRef.current = true;
      setOpening(true);
      try {
        const { data } = await supabase!.from("sprint_tickets").select("wbs").eq("id", item.convertedTicketId).maybeSingle();
        if (data?.wbs) navigate(`/${projectSlug}/${data.wbs}`);
      } finally {
        openingRef.current = false;
        setOpening(false);
      }
    }
  };

  return (
    <div style={{ flex: 1, minWidth: 0, opacity: isDone ? 0.65 : 1 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 5, marginBottom: 3 }}>
        <span style={{ fontSize: 9, fontWeight: 700, fontFamily: "var(--font-mono)", background: isSelected ? "#A7F3D0" : "#EDE9FE", color: isSelected ? "#065F46" : "#6D28D9", padding: "1px 5px", borderRadius: 4, flexShrink: 0 }}>{item.id}</span>
        <TruncatedText text={item.title || "無題"}
          style={{ flex: 1, minWidth: 0, fontSize: 12, fontWeight: isSelected ? 700 : 500, color: isSelected ? "#059669" : "#1A1714" }} />
      </div>
      <div style={{ display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" }}>
        <span style={{ fontSize: 9, fontWeight: 700, padding: "1px 6px", borderRadius: 8, background: pMeta.bg, color: pMeta.color }}>{pMeta.label}</span>
        <span style={{ fontSize: 9, fontWeight: 700, padding: "1px 6px", borderRadius: 8, background: sMeta.bg, color: sMeta.color }}>{sMeta.label}</span>
        {item.isUserInquiry && (
          <span style={{ fontSize: 9, fontWeight: 700, padding: "1px 6px", borderRadius: 8, background: "#FFF7ED", color: "#D97706" }}>問い合わせ</span>
        )}
        {isConverted && (
          <button
            onClick={handleOpenTicket} disabled={opening}
            title={`チケット ${item.convertedTicketWbs ?? ""} を開く`}
            style={{ display: "inline-flex", alignItems: "center", gap: 2, padding: "1px 5px", fontSize: 9, fontWeight: 700, borderRadius: 8, background: "#F5F3FF", color: "#6D28D9", border: "none", cursor: "pointer" }}>
            {opening ? <BtnSpinner size={9} inFlex /> : <Ticket style={{ width: 9, height: 9 }} />}{item.convertedTicketWbs ?? "開く"}
          </button>
        )}
      </div>
    </div>
  );
}

// ─── メインページ ─────────────────────────────────────────
export function BacklogPage() {
  const { projectSlug, itemId: itemIdParam, folderId: folderIdParam } =
    useParams<{ projectSlug: string; itemId?: string; folderId?: string }>();
  const navigate = useNavigate();
  const { userPermissions, userName, userRole, userId, userOrgId } = useAuth();
  const { plan } = usePlan();
  const { toast } = useToast();

  const [project, setProject] = useState<Project | null>(null);
  const [sprints, setSprints] = useState<Sprint[]>([]);
  const [items, setItems] = useState<BacklogItem[]>([]);
  const [categories, setCategories] = useState<TicketCategory[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // 旧識別子(project_slug_aliases)で着地したときの現行slug。URLを正へ寄せるためだけに使う
  const [aliasCanonicalSlug, setAliasCanonicalSlug] = useState<string | null>(null);
  const [effectiveBacklogPerm, setEffectiveBacklogPerm] = useState<AccessLevel>("view");
  const [effectiveWikiPerm, setEffectiveWikiPerm] = useState<AccessLevel>("view");
  const [effectiveMinutesPerm, setEffectiveMinutesPerm] = useState<AccessLevel>("view");
  const [effectiveWhiteboardPerm, setEffectiveWhiteboardPerm] = useState<AccessLevel>("view");
  // ENHA2-035: 後追い追加のため未設定時は "edit"（既存プロジェクトでも即使える）
  const [permsLoaded, setPermsLoaded] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<BacklogItem | null>(null);
  const [convertTarget, setConvertTarget] = useState<BacklogItem | null>(null);
  const [movingNodeTarget, setMovingNodeTarget] = useState<BacklogItem | null>(null);
  const [isTreeDragOverRoot, setIsTreeDragOverRoot] = useState(false);
  // 作成直後のフォルダ/項目を一時的にハイライトし、そこまでスクロールする（Wikiと同仕様）
  const [highlightIds, setHighlightIds] = useState<string[]>([]);
  const [scrollToId, setScrollToId] = useState<string | null>(null);
  const highlightTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [sidebarSearch, setSidebarSearch] = useState("");
  const [selectedTicket, setSelectedTicket] = useState<SprintTicket | null>(null);
  const [selectedTicketSprintId, setSelectedTicketSprintId] = useState<string | undefined>(undefined);
  // API連携（BRU24-002）。フォルダを選んだ状態で開いたときは、そのフォルダを登録先に固定する
  const [apiDialogFolder, setApiDialogFolder] = useState<{ id: string; name: string } | null | undefined>(undefined);

  const handleSelectTicketByWbs = useCallback(async (wbs: string) => {
    if (!isSupabaseEnabled || !project) {
      setSelectedTicket({
        id: wbs, wbs, title: wbs, status: "todo", priority: "medium", assignee: "", startDate: "", dueDate: "", estimatedHours: 0, progress: 0
      });
      return;
    }
    const { data: sprintRows } = await supabase!
      .from("sprints")
      .select("id")
      .eq("project_id", project.id);
    const sprintIds = sprintRows?.map(s => s.id) ?? [];

    let ticketRow: any = null;
    if (sprintIds.length > 0) {
      const { data } = await supabase!
        .from("sprint_tickets")
        .select("*")
        .in("sprint_id", sprintIds)
        .eq("wbs", wbs)
        .maybeSingle();
      ticketRow = data;
    }

    if (!ticketRow) {
      const { data } = await supabase!
        .from("sprint_tickets")
        .select("*")
        .eq("wbs", wbs)
        .maybeSingle();
      ticketRow = data;
    }

    if (ticketRow) {
      setSelectedTicket(mapSprintTicket(ticketRow));
      setSelectedTicketSprintId(ticketRow.sprint_id);
    } else {
      toast("該当するチケットが見つかりませんでした", "error");
    }
  }, [project, toast]);

  // 右パネル編集ステート
  const [editTitle, setEditTitle] = useState("");
  const [editDescription, setEditDescription] = useState("");
  const [editPriority, setEditPriority] = useState<Priority>("medium");
  const [editStatus, setEditStatus] = useState<BacklogStatus>("open");
  const [editAssignee, setEditAssignee] = useState("");
  const [editHours, setEditHours] = useState(0);
  const [editCategoryId, setEditCategoryId] = useState<string | null>(null);
  const [editImages, setEditImages] = useState<string[]>([]);
  const editImagesRef = useRef<string[]>([]);
  editImagesRef.current = editImages;
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  // 編集欄(title/description/…)がどの項目の中身で埋まっているか。
  // 選択直後はまだ前の項目の値なので、これが selectedId と一致するまで保存しない。
  const hydratedIdRef = useRef<string | null>(null);

  const isAdminRole = userRole === "owner" || userRole === "admin";
  const canEdit = effectiveBacklogPerm === "edit";
  const { open: openPreview } = usePreviewPanel();
  const canCreate = userPermissions.canCreateTicket;

  // $(Wiki/バックログ/議事録) / #(チケット) のサジェスト候補。
  // 別タブでの作成・改題に追随して再取得される。(BRU5-032)
  const suggest = useLinkSuggestions(project?.id);

  const load = useCallback(async () => {
    if (!isSupabaseEnabled || !projectSlug) { setLoading(false); return; }
    // 404画面はリダイレクトせずその場に留まるので、別PJへ移ったときに前回の判定を
    // 引きずらないよう毎回クリアしてから引き直す。
    setNotFound(false);
    const found = await findProjectBySlug(projectSlug);
    if (!found) { setNotFound(true); setLoading(false); return; }
    const p = found.row;
    setAliasCanonicalSlug(found.viaAlias ? found.canonicalSlug : null);
    setProject(mapProject(p));

    const [{ data: itemRows }, { data: sprintRows }, { data: catRows }, { data: permData }] = await Promise.all([
      supabase!.from("backlog_items").select("*").eq("project_id", p.id).order("rank").order("id", { ascending: true }),
      supabase!.from("sprints").select("id, project_id, name, goal, status, start_date, end_date, identifier").eq("project_id", p.id),
      supabase!.from("ticket_categories").select("*").eq("project_id", p.id).order("name"),
      isAdminRole ? Promise.resolve({ data: null }) :
        supabase!.from("project_member_permissions").select("permissions").eq("project_id", p.id).eq("member_id", userId).maybeSingle(),
    ]);
    setItems((itemRows ?? []).map(mapBacklogItem));
    setSprints((sprintRows ?? []).map((s: any) => ({ id: s.id, projectId: s.project_id, name: s.name, goal: s.goal || "", status: s.status, startDate: s.start_date, endDate: s.end_date, identifier: s.identifier || "", tickets: [] })));
    setCategories((catRows ?? []).map(mapTicketCategory));

    if (isAdminRole) {
      setEffectiveBacklogPerm("edit");
      setEffectiveWikiPerm("edit");
      setEffectiveMinutesPerm("edit");
      setEffectiveWhiteboardPerm("edit");
    } else {
      const perms = permData?.permissions as Partial<UserPermissions> | null;
      setEffectiveBacklogPerm((perms?.backlogPermission as AccessLevel | undefined) ?? "none");
      setEffectiveWikiPerm((perms?.wikiPermission as AccessLevel | undefined) ?? "none");
      setEffectiveMinutesPerm((perms?.minutesPermission as AccessLevel | undefined) ?? "none");
      setEffectiveWhiteboardPerm((perms?.whiteboardPermission as AccessLevel | undefined) ?? "none");
    }
    setPermsLoaded(true);
    setLoading(false);
  }, [projectSlug, userId, isAdminRole]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => { load(); }, [load]);

  // 別のタブ・ウィンドウから戻ってきたら読み直す（外部APIから登録された項目を出すため。BRU24-002）。
  // load は loading を true に戻さないので、表示済みの一覧がスピナーに差し替わることはない（BUG-02/03）。
  // focus と visibilitychange は同時に来ることがあるので、続けて来たものは1回にまとめる。
  const lastRevalidateRef = useRef(0);
  useEffect(() => {
    const revalidate = () => {
      if (document.visibilityState !== "visible") return;
      const now = Date.now();
      if (now - lastRevalidateRef.current < 1500) return;
      lastRevalidateRef.current = now;
      void load();
    };
    window.addEventListener("focus", revalidate);
    document.addEventListener("visibilitychange", revalidate);
    return () => {
      window.removeEventListener("focus", revalidate);
      document.removeEventListener("visibilitychange", revalidate);
    };
  }, [load]);

  // 旧識別子で来たURLを現行のものへ置き換える（配布済みリンクの受け皿）
  useCanonicalSlugRedirect(projectSlug, aliasCanonicalSlug);

  // URLパスパラメータからアイテム/フォルダ選択
  useEffect(() => {
    if (items.length === 0) return;
    const wanted = folderIdParam ?? itemIdParam;
    if (!wanted) return;
    const found = items.find(i => i.id === wanted);
    if (found) setSelectedId(found.id);
  }, [itemIdParam, folderIdParam, items]);

  // URLで名指しされた項目/フォルダが実在しないとき（削除済みリンク等）。
  // 以前は黙って一覧が出るだけで、リンクが死んでいることに気づけなかった。
  // PJを跨いで遷移した直後は手元の items がまだ前のPJのものなので、
  // URLのPJと読み込み済みのPJが一致するまで判定しない（一瞬404が出るのを防ぐ）。
  const projectMatchesUrl = !!project && (project.slug === projectSlug || project.id === projectSlug);
  const routeTargetMissing = !loading && projectMatchesUrl && (() => {
    const wanted = folderIdParam ?? itemIdParam;
    if (!wanted) return false;
    return !items.some(i => i.id === wanted);
  })();

  const selectedItem = useMemo(() => items.find(i => i.id === selectedId) ?? null, [items, selectedId]);
  // チケット化済・アーカイブ済の項目は編集不可
  const itemCanEdit = canEdit && selectedItem != null && !selectedItem.isFolder
    && selectedItem.status !== "converted" && selectedItem.status !== "archived";

  const itemById = useMemo(() => new Map(items.map(i => [i.id, i])), [items]);
  const selectedParentItem = selectedItem?.parentItemId ? itemById.get(selectedItem.parentItemId) ?? null : null;
  const itemCount = useMemo(() => items.filter(i => !i.isFolder).length, [items]);

  // ツリー用の並び。各階層で「フォルダ → 未完了 → 完了/アーカイブ」の順、同種内は rank 昇順。
  // buildDocTree はこの配列順をそのまま各階層に引き継ぐ。
  const orderedItems = useMemo(() => {
    const doneRank = (i: BacklogItem) => (i.status === "converted" || i.status === "archived") ? 1 : 0;
    return [...items].sort((a, b) => {
      if (a.isFolder !== b.isFolder) return a.isFolder ? -1 : 1;
      if (a.isFolder) return a.rank - b.rank || a.title.localeCompare(b.title, "ja");
      return doneRank(a) - doneRank(b) || a.rank - b.rank;
    });
  }, [items]);
  // 子の項目（parentItemId）は親の項目の下に1段下げて並べる（BRU24-001）。
  // 親が見つからない／親がフォルダ・子の項目になっている壊れたデータは、フォルダ直下の単独項目として出す。
  const treeItems = useMemo(() => orderedItems.map(i => {
    if (!i.parentItemId || i.isFolder) return i;
    const parent = itemById.get(i.parentItemId);
    return parent && !parent.isFolder && !parent.parentItemId ? { ...i, parentId: parent.id } : i;
  }), [orderedItems, itemById]);
  const tree = useMemo(() => buildDocTree(treeItems), [treeItems]);
  const selectedChildItems = useMemo(
    () => selectedItem && !selectedItem.isFolder ? orderedItems.filter(i => !i.isFolder && i.parentItemId === selectedItem.id) : [],
    [selectedItem, orderedItems]);

  // 親の項目ごとの子の項目（rank 昇順）
  const childItemsOf = useCallback((parentItemId: string) =>
    orderedItems.filter(i => !i.isFolder && i.parentItemId === parentItemId), [orderedItems]);

  // パンくず用：選択中の祖先フォルダ一覧
  const ancestors = useMemo(() => {
    if (!selectedItem) return [];
    const list: BacklogItem[] = [];
    let current: BacklogItem | undefined = selectedItem;
    while (current?.parentId) {
      const parent: BacklogItem | undefined = itemById.get(current.parentId);
      if (!parent) break;
      list.unshift(parent);
      current = parent;
    }
    return list;
  }, [selectedItem, itemById]);

  const gotoItem = useCallback((id: string) => {
    navigate(`/${projectSlug ?? project?.slug}/backlog/${id}`);
  }, [navigate, projectSlug, project?.slug]);

  const gotoFolder = useCallback((id: string) => {
    navigate(`/${projectSlug ?? project?.slug}/backlog/folders/${id}`);
  }, [navigate, projectSlug, project?.slug]);

  // 作成したノードまでスクロールして数秒ハイライトする（Wikiと同仕様）
  const flashCreated = useCallback((ids: string[]) => {
    if (ids.length === 0) return;
    if (highlightTimer.current) clearTimeout(highlightTimer.current);
    setHighlightIds(ids);
    setScrollToId(ids[0]);
    highlightTimer.current = setTimeout(() => { setHighlightIds([]); setScrollToId(null); }, 2400);
  }, []);

  useEffect(() => () => { if (highlightTimer.current) clearTimeout(highlightTimer.current); }, []);

  // 選択アイテムが変わったら編集ステートを同期
  useEffect(() => {
    setEditTitle(selectedItem?.title ?? "");
    setEditDescription(selectedItem?.description ?? "");
    setEditPriority(selectedItem?.priority ?? "medium");
    setEditStatus(selectedItem?.status ?? "open");
    setEditAssignee(selectedItem?.assignee ?? "");
    setEditHours(selectedItem?.estimatedHours ?? 0);
    setEditCategoryId(selectedItem?.categoryId ?? null);
    setEditImages(selectedItem?.images ?? []);
    // ここまで来て初めて編集欄が選択中の項目の中身になる。
    // これ以前の保存要求は前の項目（もしくは空）の値を握っているので捨てる。
    hydratedIdRef.current = selectedItem?.id ?? null;
  }, [selectedItem?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const scheduleSave = useCallback((patch: {
    title?: string; description?: string; priority?: Priority;
    status?: BacklogStatus; assignee?: string; estimatedHours?: number; categoryId?: string | null;
  }, immediate = false) => {
    if (!selectedId) return;
    // 編集欄がまだ選択中の項目の中身になっていない間の保存要求は無視する。
    // 書式エディタは表示のための流し込みでも onChange を出すことがあり、
    // その時点の値は前の項目（初回は空）のものなので、書き込むと中身を壊す。
    if (hydratedIdRef.current !== selectedId) return;
    if (saveTimer.current) clearTimeout(saveTimer.current);
    const titleChanged = patch.title !== undefined && items.find(i => i.id === selectedId)?.title !== patch.title;
    const pid = project?.id;
    const run = async () => {
      const updateData: Record<string, unknown> = { updated_at: new Date().toISOString() };
      if (patch.title !== undefined) updateData.title = patch.title;
      if (patch.description !== undefined) updateData.description = patch.description;
      if (patch.priority !== undefined) updateData.priority = patch.priority;
      if (patch.status !== undefined) updateData.status = patch.status;
      if (patch.assignee !== undefined) updateData.assignee = patch.assignee;
      if (patch.estimatedHours !== undefined) updateData.estimated_hours = patch.estimatedHours;
      if ("categoryId" in patch) updateData.category_id = patch.categoryId ?? null;
      await supabase!.from("backlog_items").update(updateData).eq("id", selectedId).eq("project_id", pid);
      setItems(prev => prev.map(i => i.id === selectedId ? { ...i, ...patch } : i));
      // タイトルが変わったときだけ、他タブのサジェスト表示名を更新させる
      if (titleChanged) emitLinkItemsChanged(pid, "backlog");
    };
    // ⌘/Ctrl + Enter の確定は自動保存(600ms待ち)を待たずに即書き込む
    if (immediate) void run();
    else saveTimer.current = setTimeout(run, 600);
  }, [selectedId, items, project?.id]);

  const handleImagesChange = useCallback(async (next: string[]) => {
    if (!selectedId) return;
    setEditImages(next);
    setItems(prev => prev.map(i => i.id === selectedId ? { ...i, images: next } : i));
    if (isSupabaseEnabled && project) {
      await supabase!.from("backlog_items").update({ images: next, updated_at: new Date().toISOString() }).eq("id", selectedId).eq("project_id", project.id);
    }
  }, [selectedId]);

  // RichEditor上でのペースト・ドロップ画像をImageAttachmentsに追加（インライン挿入しない）
  const onEditorImageUpload = useCallback(async (file: File): Promise<string> => {
    if (!selectedId) return "";
    let url: string;
    if (!isSupabaseEnabled) {
      url = URL.createObjectURL(file);
    } else {
      const extMap: Record<string, string> = { "image/jpeg": "jpg", "image/png": "png", "image/gif": "gif", "image/webp": "webp" };
      const ext = extMap[file.type] ?? "png";
      const path = `backlog/${selectedId}/${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
      const { data, error } = await supabase!.storage.from("ticket-images").upload(path, file, { upsert: true, contentType: file.type || "image/png" });
      if (error || !data) return "";
      url = supabase!.storage.from("ticket-images").getPublicUrl(path).data.publicUrl;
    }
    if (url) {
      const next = [...editImagesRef.current, url];
      editImagesRef.current = next;
      handleImagesChange(next);
    }
    return ""; // インライン挿入を抑制
  }, [selectedId, handleImagesChange]);

  // ── 添付ファイル（BRU24-001。backlog_attachments） ─────────────────────
  const [attachments, setAttachments] = useState<BacklogAttachment[]>([]);
  const [uploadingAttachment, setUploadingAttachment] = useState(false);
  const uploadingAttachmentRef = useRef(false);
  // 読み込み中に別の項目へ切り替わったら、前の項目の結果で上書きしない
  const attachmentsForRef = useRef<string | null>(null);

  useEffect(() => {
    const itemId = selectedItem && !selectedItem.isFolder ? selectedItem.id : null;
    attachmentsForRef.current = itemId;
    setAttachments([]);
    if (!itemId || !project) return;
    void fetchBacklogAttachments(project.id, itemId).then(list => {
      if (attachmentsForRef.current === itemId) setAttachments(list);
    });
  }, [selectedItem?.id, selectedItem?.isFolder, project?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const addBacklogFiles = useCallback(async (files: File[]) => {
    if (!project || !selectedId || files.length === 0) return;
    if (uploadingAttachmentRef.current) return;
    uploadingAttachmentRef.current = true;
    setUploadingAttachment(true);
    const itemId = selectedId;
    try {
      for (const f of files) {
        try {
          const created = await uploadBacklogAttachment(project.id, itemId, f, userName);
          if (attachmentsForRef.current === itemId) {
            setAttachments(prev => prev.some(a => a.id === created.id) ? prev : [...prev, created]);
          }
        } catch (e) {
          console.error("[BacklogPage] 添付のアップロードに失敗:", e);
          toast(e instanceof Error ? e.message : "アップロードに失敗しました", "error");
        }
      }
    } finally {
      uploadingAttachmentRef.current = false;
      setUploadingAttachment(false);
    }
  }, [project, selectedId, userName, toast]);

  const removeBacklogFile = useCallback(async (id: string) => {
    const target = attachments.find(a => a.id === id);
    if (!target) return;
    setAttachments(prev => prev.filter(a => a.id !== id));
    try {
      await deleteBacklogAttachment(target);
    } catch (e) {
      console.error("[BacklogPage] 添付の削除に失敗:", e);
      toast("添付ファイルの削除に失敗しました", "error");
      setAttachments(prev => [...prev, target].sort((a, b) => a.createdAt.localeCompare(b.createdAt)));
    }
  }, [attachments, toast]);

  // 検索中はフォルダ階層をたたんで、一致した項目だけを平らに並べる（Wikiと同仕様）
  const searchMatched = useMemo(() => {
    const q = sidebarSearch.trim().toLowerCase();
    if (!q) return [] as BacklogItem[];
    return orderedItems.filter(i => !i.isFolder
      && (i.title.toLowerCase().includes(q) || (i.description ?? "").toLowerCase().includes(q)));
  }, [orderedItems, sidebarSearch]);

  // parentItem を渡すと、その項目の子の項目として作る（フォルダは親と同じにする）
  // KAIZEN202612-069 新規追加・新しいフォルダ・子を足すを待つ間、押したボタンにぐるぐるを出し、二重に作らない（BUG-05）
  // キーは "item:<フォルダID か root>"・"child:<親の項目ID>"・"folder:<フォルダID か root>"
  const [creating, setCreating] = useState<string | null>(null);
  const creatingRef = useRef(false);
  const withCreating = async (key: string, fn: () => Promise<void>) => {
    if (creatingRef.current) return;
    creatingRef.current = true;
    setCreating(key);
    try { await fn(); } finally {
      creatingRef.current = false;
      setCreating(null);
    }
  };

  const handleAddItem = (parentId: string | null = null, parentItem: BacklogItem | null = null) =>
    withCreating(parentItem ? `child:${parentItem.id}` : `item:${parentId ?? "root"}`, () => addItemNow(parentId, parentItem));
  const addItemNow = async (parentId: string | null, parentItem: BacklogItem | null) => {
    if (!project) return;
    const [id] = await reserveBacklogIds(project.id, 1);
    const { error } = await supabase!.from("backlog_items").insert({
      id, project_id: project.id,
      parent_id: parentItem ? parentItem.parentId : parentId,
      parent_item_id: parentItem?.id ?? null,
      title: parentItem ? "新規子項目" : "新規バックログ項目", description: "", priority: "medium",
      assignee: "", estimated_hours: 0, status: "open", rank: Date.now(), created_by: userName || null,
    });
    if (error) { toast("作成に失敗しました", "error"); return; }
    await load();
    emitLinkItemsChanged(project.id, "backlog"); // 他タブの $ サジェストへ即時反映
    gotoItem(id);
    flashCreated([id]);
  };

  // ── フォルダ（Wikiと同仕様） ─────────────────────────────────
  const handleAddFolder = (parentId: string | null = null) =>
    withCreating(`folder:${parentId ?? "root"}`, () => addFolderNow(parentId));
  const addFolderNow = async (parentId: string | null) => {
    if (!project) return;
    let id: string;
    try {
      id = await createBacklogFolder({
        projectId: project.id, parentId, title: "無題のフォルダ",
        rank: items.filter(i => (i.parentId ?? null) === parentId && i.isFolder).length,
        createdBy: userName,
      });
    } catch (error) {
      console.error("[BacklogPage] folder insert error:", error);
      toast("フォルダの作成に失敗しました", "error");
      return;
    }
    await load();
    gotoFolder(id);
    flashCreated([id]);
  };

  const handleRenameNode = useCallback(async (id: string, nextTitle: string) => {
    if (!project) return;
    setItems(prev => prev.map(i => i.id === id ? { ...i, title: nextTitle } : i));
    if (id === selectedId) setEditTitle(nextTitle);
    const { error } = await supabase!.from("backlog_items")
      .update({ title: nextTitle, updated_at: new Date().toISOString() })
      .eq("id", id).eq("project_id", project.id);
    if (error) {
      console.error("[BacklogPage] rename error:", error);
      toast("名前の変更に失敗しました", "error");
      load();
      return;
    }
    emitLinkItemsChanged(project.id, "backlog"); // 他タブのサジェスト表示名を更新
  }, [project, selectedId, load, toast]);

  const handleMoveNode = useCallback(async (draggedId: string, targetParentId: string | null) => {
    if (!project || draggedId === targetParentId) return;
    const dragged = items.find(i => i.id === draggedId);
    if (!dragged || (dragged.parentId ?? null) === targetParentId) return;
    // 移動先は必ずフォルダ（またはルート）。項目の上へのドロップは並べ替え側で受ける
    if (targetParentId && !items.find(i => i.id === targetParentId)?.isFolder) return;
    // 子の項目は親と同じフォルダに置く。単独では動かさない（BRU24-001）
    if (dragged.parentItemId && items.some(i => i.id === dragged.parentItemId)) {
      toast("子の項目は親の項目と一緒に移動します。親の項目を移動してください", "error");
      return;
    }
    if (isCyclicMove(items, draggedId, targetParentId)) {
      toast("フォルダを自身の子孫フォルダ配下に移動することはできません", "error");
      return;
    }
    // 親の項目を動かすときは子の項目も同じフォルダへ
    const movingIds = [draggedId, ...(dragged.isFolder ? [] : items.filter(i => i.parentItemId === draggedId).map(i => i.id))];
    setItems(prev => prev.map(i => movingIds.includes(i.id) ? { ...i, parentId: targetParentId } : i));
    const { error } = await supabase!.from("backlog_items")
      .update({ parent_id: targetParentId, updated_at: new Date().toISOString() })
      .in("id", movingIds).eq("project_id", project.id);
    if (error) {
      console.error("[BacklogPage] move error:", error);
      toast("移動に失敗しました", "error");
    } else {
      toast("配置を変更しました");
    }
    load();
  }, [items, project, load, toast]);

  // 同じ階層内での並べ替え。別階層の項目へドロップされたら、その階層へ移しつつ位置を合わせる。
  const reorderItems = useCallback(async (fromId: string, toId: string) => {
    if (!project || fromId === toId) return;
    const from = items.find(i => i.id === fromId);
    const to = items.find(i => i.id === toId);
    if (!from || !to || from.isFolder) return;
    // 親子の段をまたぐ並べ替えはしない（子は同じ親の子どうし、親は親どうしでだけ並べ替える）
    if ((from.parentItemId ?? null) !== (to.parentItemId ?? null)) return;
    const targetParentId = to.parentId ?? null;
    // 親の項目をフォルダをまたいで動かすときは、子の項目も同じフォルダへ付いていく
    const followerIds = from.parentItemId || (from.parentId ?? null) === targetParentId
      ? [] : items.filter(i => i.parentItemId === fromId).map(i => i.id);
    const siblings = items
      .filter(i => !i.isFolder && (i.parentId ?? null) === targetParentId && i.id !== fromId
        && (i.parentItemId ?? null) === (from.parentItemId ?? null))
      .sort((a, b) => a.rank - b.rank);
    const toIdx = siblings.findIndex(i => i.id === toId);
    if (toIdx === -1) return;
    const reordered = [...siblings];
    reordered.splice(toIdx, 0, from);
    const newRanks = reordered.map((item, idx) => ({ id: item.id, rank: (idx + 1) * 1000 }));
    setItems(prev => prev.map(i => {
      if (followerIds.includes(i.id)) return { ...i, parentId: targetParentId };
      const r = newRanks.find(u => u.id === i.id);
      if (!r) return i;
      return i.id === fromId ? { ...i, rank: r.rank, parentId: targetParentId } : { ...i, rank: r.rank };
    }));
    await Promise.all([
      ...newRanks.map(({ id, rank }) =>
        supabase!.from("backlog_items")
          .update(id === fromId ? { rank, parent_id: targetParentId } : { rank })
          .eq("id", id).eq("project_id", project.id)),
      ...(followerIds.length > 0
        ? [supabase!.from("backlog_items").update({ parent_id: targetParentId }).in("id", followerIds).eq("project_id", project.id)]
        : []),
    ]);
  }, [items, project]);

  const copyShareLink = useCopyShareLink(projectSlug ?? project?.slug);
  const handleCopyLink = useCallback((node: { id: string; isFolder: boolean }) => {
    void copyShareLink({ kind: node.isFolder ? "backlog-folder" : "backlog", id: node.id });
  }, [copyShareLink]);

  const handleDelete = async (item: BacklogItem) => {
    if (!project) return;
    // backlog_items は複合主キーのため parent_id に FK(on delete cascade) を張れない。
    // フォルダを消すときは配下を再帰的に集めて、ここでまとめて削除する。
    const collectIds = (id: string, acc: string[]): string[] => {
      acc.push(id);
      for (const child of items.filter(i => i.parentId === id)) collectIds(child.id, acc);
      return acc;
    };
    // 親の項目を消すときは子の項目も一緒に消す（parent_item_id にも FK が無いため）
    const baseIds = item.isFolder ? collectIds(item.id, []) : [item.id];
    const targetIds = Array.from(new Set([
      ...baseIds,
      ...items.filter(i => i.parentItemId && baseIds.includes(i.parentItemId)).map(i => i.id),
    ]));
    // 添付は行に FK が無いので、項目より先に行と実体を消す
    await purgeBacklogAttachments(project.id, targetIds.filter(id => !itemById.get(id)?.isFolder));
    const { error } = await supabase!.from("backlog_items")
      .delete().in("id", targetIds).eq("project_id", project.id);
    if (error) {
      console.error("[BacklogPage] delete error:", error);
      toast("削除に失敗しました", "error");
      return;
    }
    emitLinkItemsChanged(project.id, "backlog");
    // 配下もまとめて消えるので、選択中が子孫なら選択を外す
    const isSelectionGone = !!selectedId && targetIds.includes(selectedId);
    if (isSelectionGone) {
      setSelectedId(null);
      navigate(`/${projectSlug ?? project?.slug}/backlog`);
    }
    toast(item.isFolder
      ? `フォルダ「${item.title || "無題のフォルダ"}」を削除しました`
      : `${item.id} を削除しました`);
    load();
  };

  // 黙ってリダイレクトせず、理由と開こうとしたURLを出す（docs/not-found-page-design.md）。
  const accessBlocked = projectAccessView(notFound ? null : project, { userRole, userName, userOrgId });
  if (!loading && accessBlocked) return accessBlocked;
  if (!loading && effectiveBacklogPerm === "none") return <NotFoundView kind="no-permission" label="バックログ" />;
  if (routeTargetMissing) return (
    <NotFoundView kind="resource" label={folderIdParam ? "フォルダ" : "バックログ項目"}
      backTo={{ label: "バックログ一覧へ", to: `/${projectSlug ?? project?.slug}/backlog` }} />
  );

  return (
    <div style={{ padding: "24px 24px 0", minWidth: 900 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 12 }}>
        {/* 🌟 BRU13-047: タブ(ProjectSubNav)は固定幅。幅が足りない時はこの見出し側が先に縮む */}
        <div style={{ minWidth: 0 }}>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.02em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>バックログ</h1>
          <p style={{ fontSize: 12, color: "#A09790", marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{project ? `${project.name} · ${itemCount} 件` : <BtnSpinner size={11} inFlex />}</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
          {/* API連携はチケット側と同じ条件（管理者かつ一括作成が使えるプラン）。CreateTicketMenu の buildCreateTicketDisabled を参照 */}
          {isAdminRole && plan.featureBulkCreate && project && isSupabaseEnabled && (
            <button type="button"
              onClick={() => setApiDialogFolder(selectedItem?.isFolder ? { id: selectedItem.id, name: selectedItem.title || "無題のフォルダ" } : null)}
              title={selectedItem?.isFolder ? `「${selectedItem.title || "無題のフォルダ"}」フォルダへ登録するAPI連携` : "外部システム・AIからバックログへ登録する"}
              style={{ display: "flex", alignItems: "center", gap: 5, padding: "6px 12px", background: "#ECFDF5", color: "#059669", border: "1px solid #A7F3D0", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer", whiteSpace: "nowrap" }}>
              <KeyRound style={{ width: 13, height: 13 }} />API連携
            </button>
          )}
          {permsLoaded && effectiveBacklogPerm === "view" && (
            <span style={{ fontSize: 11, fontWeight: 600, padding: "4px 10px", background: "#FEF3C7", color: "#92400E", borderRadius: 20, border: "1px solid rgba(217,119,6,0.25)" }}>閲覧のみ</span>
          )}
          <ProjectSubNav projectSlug={projectSlug ?? project?.slug ?? ""} active="backlog" marginBottom={0} backlogPerm={effectiveBacklogPerm} wikiPerm={effectiveWikiPerm} minutesPerm={effectiveMinutesPerm} whiteboardPerm={effectiveWhiteboardPerm} />
        </div>
      </div>

      <div style={{ display: "flex", gap: 16, height: "calc(100vh - 175px)", overflow: "hidden" }}>
        {/* ─── 左サイドバー ─── */}
        <div
          onDragOver={e => { if (!canEdit || sidebarSearch) return; e.preventDefault(); setIsTreeDragOverRoot(true); }}
          onDragLeave={() => setIsTreeDragOverRoot(false)}
          onDrop={async e => {
            if (!canEdit || sidebarSearch) return;
            e.preventDefault();
            setIsTreeDragOverRoot(false);
            const draggedId = e.dataTransfer.getData("text/plain");
            if (draggedId) await handleMoveNode(draggedId, null);
          }}
          style={{
            width: 260, flexShrink: 0, background: "#FFFFFF", borderRadius: 14,
            border: isTreeDragOverRoot ? "1px dashed #059669" : "1px solid rgba(26,23,20,0.07)",
            padding: 10, overflowY: "auto", display: "flex", flexDirection: "column", transition: "all 0.15s",
          }}>
          {/* 検索バー */}
          <div style={{ position: "relative", marginBottom: 8 }}>
            <Search style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)", width: 11, height: 11, color: sidebarSearch ? "#059669" : "#C9C4BB", pointerEvents: "none" }} />
            <input
              value={sidebarSearch}
              onChange={e => setSidebarSearch(e.target.value)}
              placeholder="検索"
              style={{ width: "100%", boxSizing: "border-box", padding: "6px 26px 6px 26px", fontSize: 11, background: "#F4F5F6", border: `1px solid ${sidebarSearch ? "rgba(5,150,105,0.25)" : "transparent"}`, borderRadius: 7, outline: "none", fontFamily: "inherit" }}
            />
            {sidebarSearch && (
              <button onClick={() => setSidebarSearch("")} style={{ position: "absolute", right: 6, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", padding: 2, color: "#A09790", display: "flex", alignItems: "center" }}>
                <X style={{ width: 10, height: 10 }} />
              </button>
            )}
          </div>

          {canEdit && (
            <div style={{ display: "flex", gap: 6, marginBottom: 8 }}>
              {canCreate && (
                <button onClick={() => handleAddItem(null)} disabled={creating !== null}
                  style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 5, padding: "7px 8px", background: "#ECFDF5", color: "#059669", border: "1.5px solid #A7F3D0", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
                  <Plus style={{ width: 12, height: 12 }} />新規追加{creating === "item:root" && <BtnSpinner inFlex />}
                </button>
              )}
              <button onClick={() => handleAddFolder(null)} disabled={creating !== null}
                title="新規フォルダ"
                style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 4, padding: "7px 10px", background: "#FFFBEB", color: "#D97706", border: "1.5px solid #FDE68A", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer", flex: canCreate ? "0 0 auto" : 1 }}>
                {creating === "folder:root" ? <BtnSpinner size={13} inFlex /> : <FolderPlus style={{ width: 13, height: 13 }} />}
              </button>
            </div>
          )}

          {loading ? (
            // 読み終わるまで「バックログ項目がありません」を出さない（load は一度読んだら loading を戻さない＝BUG-02/03）
            <div data-backlog-loading="" style={{ padding: "24px 8px", textAlign: "center", fontSize: 12, color: "#6B6458" }}><InlineLoading label="読み込んでいます" /></div>
          ) : items.length === 0 ? (
            <div style={{ padding: "24px 8px", textAlign: "center" }}>
              <ClipboardList style={{ width: 24, height: 24, color: "#D4CEC8", margin: "0 auto 8px" }} />
              <p style={{ fontSize: 11, color: "#B0A9A4", margin: 0 }}>バックログ項目がありません</p>
            </div>
          ) : sidebarSearch ? (
            searchMatched.length === 0 ? (
              <div style={{ padding: "24px 8px", textAlign: "center" }}>
                <p style={{ fontSize: 11, color: "#B0A9A4", margin: 0 }}>「{sidebarSearch}」に一致する項目がありません</p>
              </div>
            ) : (
              searchMatched.map(item => {
                const parent = item.parentId ? itemById.get(item.parentId) : null;
                const isSelected = selectedId === item.id;
                return (
                  <div key={item.id} onClick={() => gotoItem(item.id)}
                    style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 10px", borderRadius: 8, cursor: "pointer", background: isSelected ? "#ECFDF5" : "transparent", marginBottom: 2 }}>
                    <BacklogRowContent item={item} isSelected={isSelected} projectSlug={projectSlug ?? project?.slug ?? ""} />
                    {parent && (
                      <span style={{ fontSize: 9, color: "#B0A9A4", flexShrink: 0, marginTop: 2 }}>{parent.title || "無題のフォルダ"}</span>
                    )}
                  </div>
                );
              })
            )
          ) : (
            <DocTree
              tree={tree}
              selectedId={selectedId}
              canEdit={canEdit}
              onSelect={(node: DocTreeNode) => { if (node.isFolder) gotoFolder(node.id); else gotoItem(node.id); }}
              onAddChild={(parentId, isFolder) => { if (isFolder) handleAddFolder(parentId); else if (canCreate) handleAddItem(parentId); }}
              addItemLabel="バックログ項目を追加"
              onRename={handleRenameNode}
              onDelete={node => { const i = itemById.get(node.id); if (i) setDeleteTarget(i); }}
              onMove={handleMoveNode}
              onReorder={reorderItems}
              onOpenMoveModal={node => { const i = itemById.get(node.id); if (i) setMovingNodeTarget(i); }}
              onCopyLink={handleCopyLink}
              highlightIds={highlightIds}
              scrollToId={scrollToId}
              renderItemRow={(node, isSelected) => {
                const item = itemById.get(node.id);
                if (!item) return null;
                return <BacklogRowContent item={item} isSelected={isSelected} projectSlug={projectSlug ?? project?.slug ?? ""} />;
              }}
            />
          )}
        </div>

        {/* ─── 右パネル ─── */}
        <div style={{ flex: 1, minWidth: 0, background: "#FFFFFF", borderRadius: 14, border: "1px solid rgba(26,23,20,0.07)", display: "flex", flexDirection: "column", minHeight: 0, overflow: "hidden" }}>
          {!selectedItem ? (
            <div style={{ padding: "60px 0", textAlign: "center" }}>
              <ClipboardList style={{ width: 32, height: 32, color: "#D4CEC8", margin: "0 auto 10px" }} />
              <p style={{ fontSize: 12, color: "#B0A9A4", margin: 0 }}>左の一覧から項目を選択するか、新規追加してください</p>
            </div>
          ) : selectedItem.isFolder ? (
            <div style={{ padding: "60px 0", textAlign: "center" }}>
              <FolderOpen style={{ width: 32, height: 32, color: "#FCD34D", margin: "0 auto 10px" }} />
              <p style={{ fontSize: 14, fontWeight: 700, color: "#1A1714", margin: "0 0 6px" }}>{selectedItem.title || "無題のフォルダ"}</p>
              <p style={{ fontSize: 12, color: "#B0A9A4", margin: "0 0 16px" }}>
                {items.filter(i => i.parentId === selectedItem.id).length} 件のアイテム
              </p>
              <div style={{ display: "flex", justifyContent: "center", gap: 8 }}>
                <button onClick={() => handleCopyLink(selectedItem)}
                  style={{ display: "flex", alignItems: "center", gap: 5, padding: "7px 12px", background: "#ECFDF5", color: "#059669", border: "1px solid #A7F3D0", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
                  <Link2 style={{ width: 13, height: 13 }} />リンクをコピー
                </button>
                {canEdit && canCreate && (
                  <button onClick={() => handleAddItem(selectedItem.id)} disabled={creating !== null}
                    style={{ display: "flex", alignItems: "center", gap: 5, padding: "7px 12px", background: "#FFFFFF", color: "#6B6458", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
                    <Plus style={{ width: 13, height: 13 }} />このフォルダに項目を追加{creating === `item:${selectedItem.id}` && <BtnSpinner inFlex />}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              {/* 固定ヘッダー: タイトル + アクションボタン + フィールド行 */}
              <div style={{ padding: "20px 20px 14px", flexShrink: 0, borderBottom: "1px solid rgba(26,23,20,0.06)" }}>
                {ancestors.length > 0 && (
                  <div style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#9E9690", marginBottom: 8, flexWrap: "wrap" }}>
                    <span onClick={() => { setSelectedId(null); navigate(`/${projectSlug ?? project?.slug}/backlog`); }} style={{ color: "#059669", cursor: "pointer", fontWeight: 600 }}>バックログホーム</span>
                    {ancestors.map(folder => (
                      <div key={folder.id} style={{ display: "flex", alignItems: "center", gap: 4 }}>
                        <span>&gt;</span>
                        <span onClick={() => gotoFolder(folder.id)} style={{ color: "#059669", cursor: "pointer", fontWeight: 600 }}>
                          {folder.title || "無題のフォルダ"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
                {selectedParentItem && (
                  <div style={{ display: "flex", alignItems: "center", gap: 5, fontSize: 11, color: "#9E9690", marginBottom: 8 }}>
                    <CornerDownRight style={{ width: 11, height: 11 }} />
                    <span>親：</span>
                    <button type="button" onClick={() => gotoItem(selectedParentItem.id)} title={`${selectedParentItem.id} を開く`}
                      style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: 0, background: "none", border: "none", cursor: "pointer", color: "#059669", fontWeight: 600, fontSize: 11, minWidth: 0 }}>
                      <span style={{ fontFamily: "var(--font-mono)" }}>{selectedParentItem.id}</span>
                      <TruncatedText text={selectedParentItem.title || "無題"} style={{ maxWidth: 360 }} />
                    </button>
                  </div>
                )}
                <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10, marginBottom: 14 }}>
                  <input
                    value={editTitle}
                    disabled={!itemCanEdit}
                    onChange={e => { setEditTitle(e.target.value); scheduleSave({ title: e.target.value }); }}
                    placeholder="バックログ項目のタイトル"
                    style={{ flex: 1, boxSizing: "border-box", border: "none", outline: "none", fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", padding: 0 }} />
                  <div style={{ display: "flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                    <button onClick={() => handleCopyLink(selectedItem)} title="この項目へのリンクをコピー"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 4, display: "flex", alignItems: "center" }}>
                      <Link2 style={{ width: 14, height: 14 }} />
                    </button>
                    {canCreate && selectedItem.status !== "converted" && (
                      <button onClick={() => setConvertTarget(selectedItem)} title="チケット化"
                        style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#EDE9FE", color: "#6D28D9", border: "none", borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: "pointer" }}>
                        <GitBranch style={{ width: 12, height: 12 }} />チケット化
                      </button>
                    )}
                    {selectedItem.status === "converted" && !!(selectedItem.convertedTicketWbs || selectedItem.convertedTicketId) && (
                      <button
                        onClick={async () => {
                          if (selectedItem.convertedTicketWbs) {
                            navigate(`/${projectSlug ?? project?.slug ?? ""}/${selectedItem.convertedTicketWbs}`);
                            return;
                          }
                          if (selectedItem.convertedTicketId && isSupabaseEnabled) {
                            const { data } = await supabase!.from("sprint_tickets").select("wbs").eq("id", selectedItem.convertedTicketId).maybeSingle();
                            if (data?.wbs) navigate(`/${projectSlug ?? project?.slug ?? ""}/${data.wbs}`);
                          }
                        }}
                        title={`チケット ${selectedItem.convertedTicketWbs ?? ""} を開く`}
                        style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 10px", background: "#ECFDF5", color: "#059669", border: "none", borderRadius: 7, fontSize: 11, fontWeight: 600, cursor: "pointer" }}>
                        <Ticket style={{ width: 12, height: 12 }} />{selectedItem.convertedTicketWbs ?? "チケットを開く"}
                      </button>
                    )}
                    {canEdit && (
                      <button onClick={() => setDeleteTarget(selectedItem)} title="削除"
                        style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 4 }}>
                        <Trash2 style={{ width: 14, height: 14 }} />
                      </button>
                    )}
                  </div>
                </div>
                <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
                  <div style={{ minWidth: 160, flex: 1, pointerEvents: itemCanEdit ? "auto" : "none", opacity: itemCanEdit ? 1 : 0.6 }}>
                    <label style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 3 }}>分類</label>
                    <CustomSelect
                      value={editCategoryId ?? ""}
                      onChange={v => { setEditCategoryId(v || null); scheduleSave({ categoryId: v || null }); }}
                      options={[{ value: "", label: "分類なし" }, ...categories.map(c => ({ value: c.id, label: c.name }))]}
                      placeholder="分類なし" />
                  </div>
                  <div style={{ width: 110, pointerEvents: itemCanEdit ? "auto" : "none", opacity: itemCanEdit ? 1 : 0.6 }}>
                    <label style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 3 }}>優先度</label>
                    <CustomSelect
                      value={editPriority}
                      onChange={v => { setEditPriority(v as Priority); scheduleSave({ priority: v as Priority }); }}
                      options={[
                        { value: "high", label: "高", color: PRIORITY_META.high.color },
                        { value: "medium", label: "中", color: PRIORITY_META.medium.color },
                        { value: "low", label: "低", color: PRIORITY_META.low.color },
                      ]} />
                  </div>
                  <div style={{ width: 155, pointerEvents: itemCanEdit ? "auto" : "none", opacity: itemCanEdit ? 1 : 0.6 }}>
                    <label style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 3 }}>状態</label>
                    <CustomSelect
                      value={editStatus}
                      onChange={v => { setEditStatus(v as BacklogStatus); scheduleSave({ status: v as BacklogStatus }); }}
                      options={[
                        { value: "open", label: "未対応", color: STATUS_META.open.color },
                        { value: "in-progress", label: "対応中", color: STATUS_META["in-progress"].color },
                        { value: "converted", label: "チケット化済", color: STATUS_META.converted.color },
                        { value: "archived", label: "アーカイブ", color: STATUS_META.archived.color },
                      ]} />
                  </div>
                  <div style={{ minWidth: 140, pointerEvents: itemCanEdit ? "auto" : "none", opacity: itemCanEdit ? 1 : 0.6 }}>
                    <label style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 3 }}>担当者</label>
                    <CustomSelect
                      value={editAssignee}
                      onChange={v => { setEditAssignee(v); scheduleSave({ assignee: v }); }}
                      options={(project?.members ?? []).map(m => ({ value: m, label: m }))}
                      placeholder="未割当" />
                  </div>
                  <div style={{ width: 90 }}>
                    <label style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 3 }}>見積(h)</label>
                    <input
                      type="number" min={0} value={editHours} disabled={!itemCanEdit}
                      onChange={e => { const v = Number(e.target.value); setEditHours(v); scheduleSave({ estimatedHours: v }); }}
                      style={{ width: "100%", boxSizing: "border-box", padding: "7px 10px", fontSize: 12, border: "1.5px solid rgba(26,23,20,0.12)", borderRadius: 9, outline: "none", fontFamily: "inherit" }} />
                  </div>
                </div>

                {/* 子の項目（親子は1段まで。子の詳細には出さない） */}
                {!selectedItem.parentItemId && (selectedChildItems.length > 0 || (canEdit && canCreate)) && (
                  <div style={{ marginTop: 12 }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                      <p style={{ fontSize: 10, fontWeight: 700, color: "#9E9690", margin: 0 }}>子の項目（{selectedChildItems.length}）</p>
                      {canEdit && canCreate && (
                        <button type="button" onClick={() => handleAddItem(null, selectedItem)} disabled={creating !== null}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 8px", fontSize: 11, fontWeight: 600, color: "#059669", background: "#ECFDF5", border: "1px solid #A7F3D0", borderRadius: 7, cursor: "pointer" }}>
                          <Plus style={{ width: 11, height: 11 }} />子の項目を追加{creating === `child:${selectedItem.id}` && <BtnSpinner size={11} inFlex />}
                        </button>
                      )}
                    </div>
                    {selectedChildItems.length > 0 && (
                      <div style={{ maxHeight: 132, overflowY: "auto", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 9 }}>
                        {selectedChildItems.map(child => (
                          <div key={child.id} onClick={() => gotoItem(child.id)}
                            style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 10px", cursor: "pointer", borderBottom: "1px solid rgba(26,23,20,0.05)" }}>
                            <BacklogRowContent item={child} isSelected={false} projectSlug={projectSlug ?? project?.slug ?? ""} />
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              {/* エディター + 画像添付（エディター内部でスクロール） */}
              <div style={{ flex: 1, minHeight: 0, overflow: "hidden", padding: "12px 20px 16px", display: "flex", flexDirection: "column" }}>
                <RichEditor
                  value={editDescription}
                  readOnly={!itemCanEdit}
                  onChange={v => { setEditDescription(v); scheduleSave({ description: v }); }}
                  onSubmit={() => { if (itemCanEdit) scheduleSave({ description: editDescription }, true); }}
                  placeholder="背景や要件を入力"
                  members={project?.members ?? []}
                  minHeight={120}
                  style={{ flex: 1, minHeight: 0 }}
                  tickets={suggest.tickets}
                  backlogItems={suggest.backlogItems}
                  wikiItems={suggest.wikiItems}
                  minuteItems={suggest.minuteItems}
                  fileItems={suggest.fileItems}
                  onTicketClick={handleSelectTicketByWbs}
                  onBacklogClick={id => openPreview("backlog", id)}
                  onWikiClick={id => openPreview("wiki", id)}
                  onMinuteClick={id => openPreview("minute", id)}
                  onFileClick={id => openPreview("file", id)}
                  onImageUpload={itemCanEdit ? onEditorImageUpload : undefined} />
                <div style={{ marginTop: 16, flexShrink: 0 }}>
                  <ImageAttachments
                    images={editImages}
                    onImagesChange={handleImagesChange}
                    uploadPathPrefix={`backlog/${selectedItem.id}`}
                    readOnly={!itemCanEdit}
                    maxImages={plan.maxImagesPerItem}
                  />
                </div>
                {/* 添付ファイル（画像以外）。閲覧のみの人にも一覧とDLは見せる */}
                {(itemCanEdit || attachments.length > 0) && (
                  <div style={{ marginTop: 12, flexShrink: 0 }}>
                    <p style={{ fontSize: 9, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase", letterSpacing: "0.07em", marginBottom: 6 }}>添付ファイル</p>
                    <FileAttachments
                      items={attachments.map(a => ({ id: a.id, fileName: a.fileName, fileSize: a.fileSize, url: a.fileUrl }))}
                      onAdd={files => { void addBacklogFiles(files); }}
                      onRemove={id => { void removeBacklogFile(id); }}
                      onDownload={id => { const a = attachments.find(x => x.id === id); if (a) void downloadTicketAttachment(a); }}
                      readOnly={!itemCanEdit}
                      uploading={uploadingAttachment}
                    />
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>

      {convertTarget && project && (
        <ConvertToTicketModal item={convertTarget} project={project} sprints={sprints}
          parentItem={convertTarget.parentItemId ? itemById.get(convertTarget.parentItemId) ?? null : null}
          childItems={convertTarget.parentItemId ? [] : childItemsOf(convertTarget.id)
            .filter(c => c.status === "open" || c.status === "in-progress")}
          onClose={() => setConvertTarget(null)}
          onConverted={() => { setConvertTarget(null); load(); }} />
      )}
      {deleteTarget && (
        <ConfirmDialog
          title={deleteTarget.isFolder ? "フォルダの削除" : "バックログ項目の削除"}
          message={deleteTarget.isFolder
            ? `「${deleteTarget.title || "無題のフォルダ"}」を削除します。フォルダ内の項目も一緒に削除されます。`
            : `${deleteTarget.id}「${deleteTarget.title}」を削除します。`
              + (childItemsOf(deleteTarget.id).length > 0
                ? `\n（子の項目 ${childItemsOf(deleteTarget.id).length}件 も一緒に削除されます）` : "")}
          onConfirm={() => handleDelete(deleteTarget)}
          onClose={() => setDeleteTarget(null)} />
      )}

      {/* Googleドライブ風のフォルダ階層一覧選択移動モーダル */}
      {movingNodeTarget && (
        <FolderMoveModal
          node={movingNodeTarget}
          items={items}
          onClose={() => setMovingNodeTarget(null)}
          onConfirm={async targetParentId => {
            await handleMoveNode(movingNodeTarget.id, targetParentId);
            setMovingNodeTarget(null);
          }}
        />
      )}

      {apiDialogFolder !== undefined && project && (
        <ApiIntegrationDialog
          sprintId=""
          sprintName=""
          projectId={project.id}
          projectName={project.name}
          backlog={{ folder: apiDialogFolder }}
          onClose={() => setApiDialogFolder(undefined)}
        />
      )}

      {/* チケット詳細パネル */}
      {selectedTicket && (
        <TicketDetailPanel
          ticket={selectedTicket}
          projectId={project?.id}
          sprintId={selectedTicketSprintId}
          projectSlug={projectSlug}
          onClose={() => setSelectedTicket(null)}
          onUpdated={load}
          onSelectTicket={t => handleSelectTicketByWbs(t.wbs)}
        />
      )}
    </div>
  );
}
