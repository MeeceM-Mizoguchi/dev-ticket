import { useEffect, useState, useRef, useCallback } from "react";
import { Plus, X, Trash2, Check } from "lucide-react";
import type { TicketCategory, TicketStatus, Priority, Skill, DevScale } from "@/app/types";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { PROJECTS, SPRINTS, MEMBERS } from "@/app/data/mock";
import { labelCls, inputCls, TICKET_STATUS_OPTIONS, getDefaultProgressForStatus } from "@/app/lib/helpers";
import { mapTicketCategory } from "@/app/lib/mappers";
import { useAuth } from "@/app/contexts/AuthContext";
import { usePreviewPanel } from "@/app/contexts/PreviewPanelContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { RichEditor, clipboardHasTable } from "@/app/components/shared/RichEditor";
import { UploadingNote } from "@/app/components/shared/PageLoader";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { fireSlackNotify, slackTicketLink } from "@/app/utils/slackNotify";
// CustomSelect コンポーネントをインポート
import { CustomSelect, type SelectOption } from "@/app/components/shared/CustomSelect";
// 削除確認UIと同じ統一デザインのモーダルを出すために ConfirmDialog をインポート
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { escStack } from "@/app/lib/escStack";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { emitLinkItemsChanged } from "@/app/lib/linkSuggestSync";
// ENHA2-034 担当者レコメンド（自動アサイン）
import { AssigneeRecommendModal, type RequiredSkill } from "@/app/components/tickets/TicketSkillFields";
import { useToast } from "@/app/contexts/ToastContext";
import { FileAttachments } from "@/app/components/shared/FileAttachments";
import { uploadTicketAttachment, MAX_ATTACHMENT_BYTES } from "@/app/lib/ticketAttachments";
import { fetchSkills } from "@/app/lib/skillsApi";
import { Sparkles } from "lucide-react";
import { isArchivedRow } from "@/app/lib/projectArchive";
import { MODAL_LAYER_POSITION, modalLayerAttrs, TAB_MODAL_TOP } from "@/app/components/shared/ModalLayer";

// 優先度の選択肢と色を定義
const PRIORITY_OPTIONS: SelectOption[] = [
  { value: "high", label: "高", color: "#DC2626", bg: "#FEF2F2" },
  { value: "medium", label: "中", color: "#D97706", bg: "#FFFBEB" },
  { value: "low", label: "低", color: "#0284C7", bg: "#F0F9FF" },
];

const CACHE_KEY_PREFIX = "new_ticket_draft_";


/**
 * 横長の2列（KAIZEN202612-065）。左に本文、右に項目。2列の高さは中身に合わせ、本文全体を1つのスクロールにする。
 * 幅の狭い画面では列の箱を外し（display: contents）、今までと同じ順の1列に並べる
 */
const NT_SPLIT_CSS = `
.nt-split { display: grid; grid-template-columns: minmax(0, 1.55fr) minmax(0, 1fr); gap: 16px 28px; align-items: stretch; align-content: start; }
.nt-col, .nt-body, .nt-fields, .nt-attach { display: flex; flex-direction: column; gap: 16px; min-width: 0; }
.nt-sel:empty { display: none; }
.nt-body, .nt-detail { flex: 1 1 auto; }
.nt-detail { display: flex; flex-direction: column; }
/* 伸ばしたエディタの下のほうを押しても書けるよう、書く欄（.tiptap）を枠いっぱいに広げる */
.nt-detail div:has(> div > .tiptap) { display: flex; flex-direction: column; }
.nt-detail div:has(> .tiptap) { flex: 1 0 auto; display: flex; flex-direction: column; }
@media (max-width: 900px) {
  .nt-split { display: flex; flex-direction: column; align-items: stretch; gap: 16px; }
  .nt-body, .nt-detail { flex: none; }
  .nt-col { display: contents; }
  .nt-sel { order: 0; } .nt-title { order: 1; } .nt-fields { order: 2; } .nt-body { order: 3; } .nt-attach { order: 4; }
}`;
/**
 * 詳細のエディタ。横長の2列では、左の列の残りいっぱいまで伸ばし、右の列（項目と添付）と高さを揃える。
 * 書く欄は 300px より低くせず、長く書いたときは画面の高さまでで止めて、エディタの中をスクロールする
 */
const EDITOR_MAX_HEIGHT = "max(300px, calc(100vh - 382px))";

export function NewTicketDialog({ sprintId, projectId, projectSlug, onClose, onCreated, sprintStartDate, sprintEndDate, parentTicketId, parentWbs, zIndexBase = 300, currentTicketCount }: {
  sprintId?: string; projectId?: string; projectSlug?: string; onClose: () => void; onCreated?: (wbs?: string) => void;
  sprintStartDate?: string; sprintEndDate?: string;
  parentTicketId?: string; parentWbs?: string;
  zIndexBase?: number;
  currentTicketCount?: number;
}) {
  const { userName, userRole, userOrgId } = useAuth();
  const { open: openPreview } = usePreviewPanel();
  const { plan } = usePlan();
  const isChildMode = !!parentTicketId;
  const needsSelection = !sprintId && !isChildMode;

  const contextKey = `${CACHE_KEY_PREFIX}${projectId || "global"}_${sprintId || "global"}_${parentTicketId || "root"}`;

  // --- プロジェクト・スプリント選択 ---
  const [availableProjects, setAvailableProjects] = useState<{ id: string; name: string; slug?: string }[]>([]);
  const [selectedProjectId, setSelectedProjectId] = useState("");
  const [availableSprints, setAvailableSprints] = useState<{ id: string; name: string; startDate?: string; endDate?: string }[]>([]);
  const [selectedSprintId, setSelectedSprintId] = useState("");
  const [projectError, setProjectError] = useState(false);
  const [sprintError, setSprintError] = useState(false);

  const [currentProjectMembers, setCurrentProjectMembers] = useState<string[]>([]);

  const [showCloseConfirm, setShowCloseConfirm] = useState(false);
  const [showClearConfirm, setShowClearConfirm] = useState(false);

  // --- チケット入力フィールド ---
  const [title, setTitle] = useState("");
  const [status, setStatus] = useState<TicketStatus>("todo");
  const [priority, setPriority] = useState<Priority>("medium");
  const [assigneeList, setAssigneeList] = useState<{ id: string; name: string }[]>([]);
  const [assignee, setAssignee] = useState("");
  const [startDate, setStartDate] = useState("");
  const [dueDate, setDueDate] = useState("");
  const [estimatedHours, setEstimatedHours] = useState(0);
  const [description, setDescription] = useState("");
  // KAIZEN202612-095 クローズの条件（何をしたらクローズか）。親チケットだけ
  const [closeCondition, setCloseCondition] = useState("");
  const ticketId = useRef<string>(`T-${Date.now()}`);
  const [images, setImages] = useState<string[]>([]);
  const [imageDragOver, setImageDragOver] = useState(false);
  // 添付ファイル（画像以外）。この時点ではチケット行がまだ無いので、
  // アップロードは作成が成功したあとまで遅らせて手元に持っておく。
  // （下書きキャッシュには載せない＝File は JSON にできないため）
  const [pendingFiles, setPendingFiles] = useState<{ id: string; file: File }[]>([]);
  const { toast } = useToast();
  const [saving, setSaving] = useState(false);
  // BRU10-062: 作成に失敗したときのエラー（下書きは保持され、そのまま再実行できる）
  const [createError, setCreateError] = useState<string | null>(null);
  const [titleError, setTitleError] = useState(false);
  const [limitError, setLimitError] = useState<string | null>(null);
  const [categories, setCategories] = useState<TicketCategory[]>([]);
  const [categoryId, setCategoryId] = useState<string>("");
  // --- ラベル（プレフィックス）---
  // ── ENHA2-034 担当者レコメンド（自動アサイン） ──
  const [skills, setSkills] = useState<Skill[]>([]);
  const [requiredSkills, setRequiredSkills] = useState<RequiredSkill[]>([]);
  const [devScale, setDevScale] = useState<DevScale | null>(null);
  const [showRecommend, setShowRecommend] = useState(false);

  const [prefixes, setPrefixes] = useState<string[]>([]);
  const [allProjectPrefixLabels, setAllProjectPrefixLabels] = useState<string[]>([]);
  const [showPrefixInput, setShowPrefixInput] = useState(false);
  const [prefixInputValue, setPrefixInputValue] = useState("");
  const prefixInputRef = useRef<HTMLInputElement>(null);

  const effectiveSprintId = sprintId || selectedSprintId;
  const effectiveProjectId = projectId || selectedProjectId;
  const effectiveProjectSlug = projectSlug || availableProjects.find(p => p.id === effectiveProjectId)?.slug || "";
  const selectedSprintData = availableSprints.find(s => s.id === selectedSprintId);
  const effectiveSprintStart = sprintStartDate || selectedSprintData?.startDate;
  const effectiveSprintEnd = sprintEndDate || selectedSprintData?.endDate;

  // メンション候補(チケット/バックログ/Wiki/議事録)。
  // 別タブでの作成・改題に追随して再取得される。(BRU5-032)
  const {
    tickets: projectTickets,
    backlogItems: projectBacklogItems,
    wikiItems: projectWikiItems,
    minuteItems: projectMinuteItems,
    fileItems: projectFileItems,
    prefixLabels: fetchedPrefixLabels,
  } = useLinkSuggestions(effectiveProjectId);

  const savedSprintIdRef = useRef<string>("");

  // 下書きデータの復元
  useEffect(() => {
    try {
      const savedDraft = localStorage.getItem(contextKey);
      if (savedDraft) {
        const draft = JSON.parse(savedDraft);
        if (draft.title) setTitle(draft.title);
        if (draft.status) setStatus(draft.status);
        if (draft.priority) setPriority(draft.priority);
        if (draft.categoryId) setCategoryId(draft.categoryId);
        if (draft.assignee) setAssignee(draft.assignee);
        if (draft.startDate) setStartDate(draft.startDate);
        if (draft.dueDate) setDueDate(draft.dueDate);
        if (draft.estimatedHours) setEstimatedHours(draft.estimatedHours);
        if (draft.description) setDescription(draft.description);
        if (draft.images) setImages(draft.images);
        if (Array.isArray(draft.prefixes)) setPrefixes(draft.prefixes);
        if (needsSelection && draft.selectedProjectId) {
          setSelectedProjectId(draft.selectedProjectId);
        }
        if (needsSelection && draft.selectedSprintId) {
          savedSprintIdRef.current = draft.selectedSprintId;
          setSelectedSprintId(draft.selectedSprintId);
        }
      }
    } catch (e) {
      console.error("Failed to restore form draft:", e);
    }
  }, [contextKey, needsSelection]);

  useEffect(() => {
    if (needsSelection && availableSprints.length > 0 && savedSprintIdRef.current) {
      const exists = availableSprints.some(s => s.id === savedSprintIdRef.current);
      if (exists) {
        setSelectedSprintId(savedSprintIdRef.current);
      }
    }
  }, [availableSprints, needsSelection]);

  // 入力変更時のローカルストレージ自動退避
  useEffect(() => {
    if (saving) return;
    const draftPayload = {
      title,
      status,
      priority,
      categoryId,
      assignee,
      startDate,
      dueDate,
      estimatedHours,
      description,
      images,
      prefixes,
      selectedProjectId,
      selectedSprintId
    };
    try {
      localStorage.setItem(contextKey, JSON.stringify(draftPayload));
    } catch (e) {
      console.error("Failed to update form draft:", e);
    }
  }, [title, status, priority, categoryId, assignee, startDate, dueDate, estimatedHours, description, images, prefixes, selectedProjectId, selectedSprintId, contextKey, saving]);

  const handleInterceptClose = useCallback(() => {
    // BRU10-062: 作成処理中は閉じさせない（中断すると採番済みの番号が宙に浮く）
    if (saving) return;
    setShowCloseConfirm(true);
  }, [saving]);

  useEffect(() => {
    escStack.push(handleInterceptClose);
    return () => escStack.pop(handleInterceptClose);
  }, [handleInterceptClose]);

  // 1. プロジェクト一覧と固定プロジェクト時のメンバー取得
  useEffect(() => {
    if (!isSupabaseEnabled) {
      const accessible = userRole === "admin" ? PROJECTS : PROJECTS.filter(p => p.members.includes(userName));
      setAvailableProjects(accessible.map(p => ({ id: p.id, name: p.name, slug: p.slug })));
      if (projectId) {
        const pData = PROJECTS.find(p => p.id === projectId);
        if (pData?.members) setCurrentProjectMembers(pData.members);
      }
      return;
    }

    // archived_at（BRU25-012）は後から足した列なので名指しせず * で読む（列が無い環境でも動くように）
    supabase!.from("projects").select("*").order("name").then(({ data }) => {
      if (data) {
        // BRU25-012 アーカイブしたプロジェクトは選択肢に出さない
        const active = data.filter((p: any) => !isArchivedRow(p));
        const accessible = userRole === "admin"
          ? active
          : active.filter((p: any) => {
            if (!Array.isArray(p.members)) return false;
            return p.members.some((m: any) => m && (m.name === userName || m === userName));
          });

        setAvailableProjects(accessible.map((p: any) => ({ id: p.id, name: p.name, slug: p.slug })));

        if (projectId) {
          const pData = data.find((p: any) => p.id === projectId);
          if (pData?.members) {
            const memberNames = Array.isArray(pData.members)
              ? pData.members.map((m: any) => typeof m === 'object' ? m?.name : m).filter(Boolean)
              : [];
            setCurrentProjectMembers(memberNames);
          }
        }
      }
    });
  }, [needsSelection, userName, userRole, projectId]);

  // 🌟 追加: 分類カテゴリー一覧を再取得してステートを同期する共通関数
  const refreshCategories = useCallback(async () => {
    if (!isSupabaseEnabled || !effectiveProjectId) return;
    const { data } = await supabase!.from("ticket_categories").select("*").eq("project_id", effectiveProjectId).order("created_at");
    if (data) setCategories(data.map(mapTicketCategory));
  }, [effectiveProjectId]);

  // 2. 選択されたプロジェクトに応じたスプリント一覧、メンバー情報の動的更新
  useEffect(() => {
    if (!effectiveProjectId) { setAvailableSprints([]); setSelectedSprintId(""); return; }

    if (!isSupabaseEnabled) {
      const mockSprints = SPRINTS.filter(s => s.projectId === effectiveProjectId).map(s => ({ id: s.id, name: s.name, startDate: s.startDate, endDate: s.endDate }));
      setAvailableSprints(mockSprints);
      if (needsSelection) {
        const pData = PROJECTS.find(p => p.id === effectiveProjectId);
        if (pData?.members) setCurrentProjectMembers(pData.members);
      }
      return;
    }

    supabase!.from("sprints").select("id, name, start_date, end_date").eq("project_id", effectiveProjectId).order("created_at")
      .then(({ data }) => {
        if (data) {
          const dbSprints = data.map((s: any) => ({ id: s.id, name: s.name, startDate: s.start_date, endDate: s.end_date }));
          setAvailableSprints(dbSprints);
        }
      });

    supabase!.from("projects").select("members").eq("id", effectiveProjectId).single().then(({ data }) => {
      if (data?.members) {
        setCurrentProjectMembers(data.members);
      }
    });

  }, [needsSelection, effectiveProjectId, contextKey]);

  // フックが取得したプレフィックスを取り込む。ここで入力しただけでまだ保存していない
  // ラベルが再取得で消えないよう、置き換えではなくマージする。
  useEffect(() => {
    if (!fetchedPrefixLabels.length) return;
    setAllProjectPrefixLabels(prev => {
      const merged = [...new Set([...prev, ...fetchedPrefixLabels])].sort();
      const same = merged.length === prev.length && merged.every((l, i) => l === prev[i]);
      return same ? prev : merged;
    });
  }, [fetchedPrefixLabels]);

  const calcHours = (start: string, due: string) => {
    if (!start || !due) return 0;
    const diffDays = Math.round((new Date(due).getTime() - new Date(start).getTime()) / 86400000);
    return Math.max(0, diffDays + 1) * 8;
  };

  const handleDateChange = (field: "start" | "due", v: string) => {
    const s = field === "start" ? v : startDate;
    const d = field === "due" ? v : dueDate;
    if (field === "start") setStartDate(v); else setDueDate(v);
    setEstimatedHours(calcHours(s, d));
  };

  // 担当者選択肢のフィルタリング
  useEffect(() => {
    const noneOption = { id: "none", name: "担当者なし" };

    if (!isSupabaseEnabled) {
      const filteredMock = MEMBERS.filter(m => currentProjectMembers.includes(m.name));
      const list = filteredMock.map(m => ({ id: m.id, name: m.name }));
      setAssigneeList([noneOption, ...list]);
      if (currentProjectMembers.length > 0) {
        const cached = localStorage.getItem(contextKey);
        if (cached && JSON.parse(cached).assignee) {
          setAssignee(JSON.parse(cached).assignee);
        } else {
          setAssignee(list[0]?.name || "担当者なし");
        }
      }
      return;
    }

    let pq = supabase!.from("profiles").select("id, name").order("name");
    if (userOrgId) pq = pq.eq("organization_id", userOrgId);
    pq.then(({ data }) => {
      if (data) {
        const filtered = data.filter((u: any) => currentProjectMembers.includes(u.name));
        setAssigneeList([noneOption, ...filtered]);
        if (currentProjectMembers.length > 0) {
          const cached = localStorage.getItem(contextKey);
          if (cached && JSON.parse(cached).assignee) {
            setAssignee(JSON.parse(cached).assignee);
          } else {
            const hasMe = filtered.some((u: any) => u.name === userName);
            setAssignee(hasMe ? userName : (filtered[0]?.name || "担当者なし"));
          }
        }
      }
    });
  }, [currentProjectMembers, userName, contextKey]);

  const [wbsPrefix, setWbsPrefix] = useState("T");

  useEffect(() => {
    if (!isSupabaseEnabled || !effectiveProjectId) return;
    refreshCategories(); // 🌟 修正: 共通化された読み込み関数をコール
    supabase!.from("projects").select("wbs_prefix").eq("id", effectiveProjectId).single()
      .then(({ data }) => { if (data?.wbs_prefix) setWbsPrefix(data.wbs_prefix); });
  }, [effectiveProjectId, refreshCategories]);

  useEffect(() => {
    if (!isSupabaseEnabled || !effectiveSprintId) return;
    supabase!.from("sprints").select("identifier").eq("id", effectiveSprintId).single()
      .then(({ data }) => { if (data?.identifier) setWbsPrefix(data.identifier); });
  }, [effectiveSprintId]);

  const executeFormClear = () => {
    savedSprintIdRef.current = "";
    setTitle("");
    setStatus("todo");
    setPriority("medium");
    setAssignee("");
    setStartDate("");
    setDueDate("");
    setEstimatedHours(0);
    setDescription("");
    setCloseCondition("");
    setImages([]);
    setPendingFiles([]);
    setCategoryId("");
    if (needsSelection) {
      setSelectedProjectId("");
      setSelectedSprintId("");
    }
    setTitleError(false);
    setProjectError(false);
    setSprintError(false);
    try {
      localStorage.removeItem(contextKey);
    } catch (e) {
      console.error("Failed to purge form draft cache:", e);
    }
  };

  /** アップロードしている画像の数。置く場所に「アップロードしています」を出す（KAIZEN202612-069） */
  const [uploadingImages, setUploadingImages] = useState(0);
  const addImages = useCallback(async (files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      if (!f.type.startsWith("image/")) continue;
      if (isSupabaseEnabled) {
        setUploadingImages(n => n + 1);
        try {
          const extMap: Record<string, string> = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp' };
          const ext = extMap[f.type] ?? 'png';
          const path = `tickets/${ticketId.current}/detail/${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
          const { data, error } = await supabase!.storage.from("ticket-images").upload(path, f, { upsert: false });
          if (error || !data) { console.error("[image upload] failed:", error); continue; }
          const { data: { publicUrl } } = supabase!.storage.from("ticket-images").getPublicUrl(path);
          setImages(prev => [...prev, publicUrl]);
        } finally { setUploadingImages(n => n - 1); }
      } else {
        const reader = new FileReader();
        reader.onload = e => { if (e.target?.result) setImages(prev => [...prev, e.target!.result as string]); };
        reader.readAsDataURL(f);
      }
    }
  }, []);

  /** 画像以外の添付ファイルを手元に積む（アップロードはチケット作成後） */
  const addPendingFiles = useCallback((files: File[]) => {
    const tooBig = files.filter(f => f.size > MAX_ATTACHMENT_BYTES);
    if (tooBig.length > 0) toast(`${tooBig.map(f => f.name).join("、")} は50MBを超えているため添付できません`);
    const accepted = files.filter(f => f.size <= MAX_ATTACHMENT_BYTES);
    if (accepted.length === 0) return;
    setPendingFiles(prev => [
      ...prev,
      ...accepted.map(f => ({ id: `pf-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, file: f })),
    ]);
  }, [toast]);

  /**
   * チケット作成が成功したあとに添付ファイルを流し込む。
   * チケット自体は既に出来ているので、ここで失敗しても作成は巻き戻さない。
   */
  const uploadPendingFiles = useCallback(async (createdTicketId: string) => {
    if (pendingFiles.length === 0 || !isSupabaseEnabled) return;
    const failed: string[] = [];
    for (const p of pendingFiles) {
      try {
        await uploadTicketAttachment(createdTicketId, p.file, userName);
      } catch (e) {
        console.error("[NewTicketDialog] 添付ファイルのアップロードに失敗:", e);
        failed.push(p.file.name);
      }
    }
    if (failed.length > 0) toast(`${failed.join("、")} の添付に失敗しました。チケット詳細から添付し直してください`);
  }, [pendingFiles, userName, toast]);

  // RichEditor(contenteditable)にフォーカスがあると React onPaste が届かないため
  // document レベルでキャプチャして画像だけ処理する
  useEffect(() => {
    const handler = (e: ClipboardEvent) => {
      // 🌟 BRU9-044: Excel等の表コピーは表HTMLと画像が同時にクリップボードに載るため、
      //   表があれば画像は拾わない（詳細欄に表としてそのまま貼り付けられるようにする）。
      if (clipboardHasTable(e.clipboardData)) return;
      const items = Array.from(e.clipboardData?.items ?? []);
      const imgFiles = items.filter(i => i.type.startsWith("image/")).map(i => i.getAsFile()).filter(Boolean) as File[];
      if (imgFiles.length === 0) return;
      e.preventDefault();
      addImages(imgFiles);
    };
    document.addEventListener("paste", handler);
    return () => document.removeEventListener("paste", handler);
  }, [addImages]);

  // ENHA2-034: 組織のスキルマスタを読む。未登録の組織では入力欄自体が出ない（邪魔をしない）。
  useEffect(() => {
    if (!userOrgId) return;
    fetchSkills(userOrgId).then(setSkills).catch(() => setSkills([]));
  }, [userOrgId]);

  /** ENHA2-034: チケットの必要スキルを保存する。②レコメンドの学習材料にもなる。 */
  const saveRequiredSkills = async (tid: string) => {
    if (!isSupabaseEnabled || requiredSkills.length === 0) return;
    const { error } = await supabase!.from("ticket_required_skills").insert(
      requiredSkills.map(r => ({ ticket_id: tid, skill_id: r.skillId, importance: r.importance })),
    );
    if (error) console.error("[ticket_required_skills] insert failed:", error.message);
  };

  // ⌘(Mac) / Ctrl(Windows) + Enter で「作成する」。保存中の二重送信は弾く
  const submitByShortcut = () => { if (!saving) void handleSave(); };

  const handleSave = async () => {
    let valid = true;
    if (needsSelection && !selectedProjectId) { setProjectError(true); valid = false; }
    if (needsSelection && !selectedSprintId) { setSprintError(true); valid = false; }
    if (!title.trim()) { setTitleError(true); valid = false; }
    if (!valid) return;

    setLimitError(null);
    if (plan.maxTicketsPerSprint !== null) {
      let count = currentTicketCount;
      let targetSprintId = effectiveSprintId;
      if (!targetSprintId && isChildMode && parentTicketId && isSupabaseEnabled) {
        const { data: pRow } = await supabase!.from("sprint_tickets").select("sprint_id").eq("id", parentTicketId).single();
        if (pRow?.sprint_id) targetSprintId = pRow.sprint_id;
      }
      if (count === undefined && isSupabaseEnabled && targetSprintId) {
        const { count: dbCount } = await supabase!
          .from("sprint_tickets")
          .select("id", { count: "exact", head: true })
          .eq("sprint_id", targetSprintId);
        count = dbCount ?? 0;
      }
      if (count !== undefined && count >= plan.maxTicketsPerSprint) {
        setLimitError(`プランの上限数（${plan.maxTicketsPerSprint}件）に達しているため作成できません。`);
        return;
      }
    }

    const finalAssignee = (assignee === "担当者なし" || !assignee) ? "" : assignee;

    const notifyMentions = async (ticketWbs: string) => {
      if (!description || !effectiveProjectSlug) return;
      const stripped = description.replace(/<[^>]*>/g, " ");
      const mentionedNames = currentProjectMembers.filter(name => name !== userName && stripped.includes(`@${name}`));
      for (const name of mentionedNames) {
        const { error } = await supabase!.from("notifications").insert({
          user_name: name,
          type: "mention",
          title: `${userName}さんにメンションされました`,
          body: `${ticketWbs}: ${title}（チケット作成）`,
          ticket_id: ticketId.current,
          ticket_wbs: ticketWbs,
          ticket_title: title,
          project_slug: effectiveProjectSlug,
          is_read: false,
        });
        if (error) console.error("[mention] new ticket insert failed:", error.message);
      }
      if (mentionedNames.length > 0) {
        fireSlackNotify({
          recipientUserNames: mentionedNames,
          projectSlug: effectiveProjectSlug,
          title: `${userName}さんにメンションされました`,
          body: `<${window.location.origin}/${effectiveProjectSlug}/${ticketWbs}|${ticketWbs}: ${title}>（チケット作成）`,
        });
      }
    };

    // BRU11-031: 作成中は「作成する」ボタンの横にぐるぐるが出る。
    setCreateError(null);
    setSaving(true);
    let createdWbs: string | undefined; // 作成成功したチケットのWBS（作成後の一覧スクロール&強調用・BRU5-034）

    try {
    if (isSupabaseEnabled) {
      let wbs: string;
      if (isChildMode && parentTicketId && parentWbs) {
        // 🌟 修正(BRU4-058): 子チケットの枝番はゼロ埋めしていないため、DB側の
        // 文字列ソート(order by wbs)だと "…-9" > "…-10" と誤判定され、子が10個を
        // 超えると連番が10で頭打ちになり重複していた。全子チケットを取得して
        // メモリ上で枝番を数値比較し、最大値+1を次の番号とする。
        const { data: childRows, error: childErr } = await supabase!
          .from("sprint_tickets")
          .select("wbs")
          .eq("parent_id", parentTicketId)
          .like("wbs", `${parentWbs}-%`);
        if (childErr) throw childErr;

        const maxChildNum = (childRows ?? []).reduce((max, row) => {
          const n = parseInt(String(row.wbs).slice(parentWbs.length + 1), 10);
          return Number.isNaN(n) ? max : Math.max(max, n);
        }, 0);
        const nextNum = maxChildNum + 1;

        wbs = `${parentWbs}-${nextNum}`;
        if (!effectiveSprintId) {
          const { data: parentRow } = await supabase!
            .from("sprint_tickets").select("sprint_id").eq("id", parentTicketId).single();
          if (parentRow?.sprint_id) {
            const { error: insErr } = await supabase!.from("sprint_tickets").insert({
              id: ticketId.current, sprint_id: parentRow.sprint_id, wbs,
              title, status, priority, assignee: finalAssignee,
              start_date: startDate || null, due_date: dueDate || null,
              estimated_hours: estimatedHours || 0, progress: getDefaultProgressForStatus(status),
              description: description || null,
              category_id: categoryId || null,
              created_by: userName || null,
              images: images.length ? images : [],
              parent_id: parentTicketId,
              prefixes,
              dev_scale: devScale,
            });
            if (insErr) throw insErr;
            await uploadPendingFiles(ticketId.current);
            // 通知まわりは失敗してもチケット自体は作成済みなので、作成を巻き戻さない
            try {
              await saveRequiredSkills(ticketId.current);
              if (finalAssignee && effectiveProjectSlug) {
                const { error: nErr } = await supabase!.from("notifications").insert({
                  user_name: finalAssignee, type: "assign",
                  title: "チケットが割り当てられました",
                  body: `${wbs}: ${title}`,
                  ticket_id: ticketId.current, ticket_wbs: wbs, ticket_title: title,
                  project_slug: effectiveProjectSlug, is_read: false,
                });
                if (nErr) console.error("[notifications] new ticket (child early) insert failed:", nErr.message);
                fireSlackNotify({ recipientUserNames: [finalAssignee], projectSlug: effectiveProjectSlug, title: "チケットが割り当てられました", body: slackTicketLink(effectiveProjectSlug, wbs, title) });
              }
              await notifyMentions(wbs);
            } catch (e) { console.error("[NewTicketDialog] notify (child early) failed:", e); }
            try { localStorage.removeItem(contextKey); } catch (e) { }
            savedSprintIdRef.current = "";
            setSaving(false);
            emitLinkItemsChanged(effectiveProjectId, "ticket"); // 他タブの # サジェストへ即時反映
            toast(`チケット「${wbs}」を作成しました`);
            onCreated?.(wbs);
            onClose();
            return;
          }
        }
      } else {
        const { data: sprintRows } = await supabase!.from("sprints").select("id, identifier").eq("project_id", effectiveProjectId!);
        const sprintIds = sprintRows?.map(s => s.id) ?? [];
        const currentSprintIdentifier = sprintRows?.find(s => s.id === effectiveSprintId)?.identifier;
        const prefix = currentSprintIdentifier || wbsPrefix || "T";
        let nextNum = 1;
        if (sprintIds.length > 0) {
          const { data: maxRow } = await supabase!
            .from("sprint_tickets")
            .select("wbs")
            .in("sprint_id", sprintIds)
            .like("wbs", `${prefix}-%`)
            .not("wbs", "like", `${prefix}-%-_%`)
            .order("wbs", { ascending: false })
            .limit(1)
            .maybeSingle();
          nextNum = (parseInt(maxRow?.wbs?.slice(prefix.length + 1) ?? "0", 10) || 0) + 1;
        }
        wbs = `${prefix}-${String(nextNum).padStart(3, "0")}`;
      }
      createdWbs = wbs; // 作成後スクロール&強調のため親へ返す（BRU5-034）
      const { error: insErr2 } = await supabase!.from("sprint_tickets").insert({
        id: ticketId.current, sprint_id: effectiveSprintId, wbs,
        title, status, priority, assignee: finalAssignee,
        start_date: startDate || null, due_date: dueDate || null,
        estimated_hours: estimatedHours || 0, progress: getDefaultProgressForStatus(status),
        description: description || null,
        category_id: categoryId || null,
        created_by: userName || null,
        images: images.length ? images : [],
        parent_id: parentTicketId || null,
        prefixes,
        dev_scale: devScale,
        // KAIZEN202612-095 書いたときだけ列を含める（SQL を当てる前でも、書かなければ登録できる）
        ...(!parentTicketId && closeCondition.trim() ? { close_condition: closeCondition.trim() } : {}),
      });
      if (insErr2) throw insErr2;
      await uploadPendingFiles(ticketId.current);
      // 通知まわりは失敗してもチケット自体は作成済みなので、作成を巻き戻さない
      try {
        await saveRequiredSkills(ticketId.current);
        if (finalAssignee && effectiveProjectSlug) {
          const { error: nErr2 } = await supabase!.from("notifications").insert({
            user_name: finalAssignee, type: "assign",
            title: "チケットが割り当てられました",
            body: `${wbs}: ${title}`,
            ticket_id: ticketId.current, ticket_wbs: wbs, ticket_title: title,
            project_slug: effectiveProjectSlug, is_read: false,
          });
          if (nErr2) console.error("[notifications] new ticket insert failed:", nErr2.message);
          fireSlackNotify({ recipientUserNames: [finalAssignee], projectSlug: effectiveProjectSlug, title: "チケットが割り当てられました", body: slackTicketLink(effectiveProjectSlug, wbs, title) });
        }
        await notifyMentions(wbs);
      } catch (e) { console.error("[NewTicketDialog] notify failed:", e); }
      try { localStorage.removeItem(contextKey); } catch (e) { }
      savedSprintIdRef.current = "";
      setSaving(false);
      emitLinkItemsChanged(effectiveProjectId, "ticket"); // 他タブの # サジェストへ即時反映
    } else {
      try { localStorage.removeItem(contextKey); } catch (e) { }
      savedSprintIdRef.current = "";
      setSaving(false);
    }
    } catch (e: any) {
      // BRU10-062: 保存に失敗したら閉じずにエラーを出す。下書きも消さないので再実行できる。
      console.error("[NewTicketDialog] create failed:", e);
      const detail = e?.message ? String(e.message) : "";
      setCreateError(
        `チケットを保存できませんでした。ネットワーク接続を確認してから、もう一度「作成する」を押してください。${detail ? `（${detail}）` : ""}`
      );
      setSaving(false);
      return;
    }
    // BRU11-031: 作成中プログレスの完了画面を廃止したので、完了はトーストで知らせる
    toast(createdWbs ? `チケット「${createdWbs}」を作成しました` : "チケットを作成しました");
    onCreated?.(createdWbs);
    onClose();
  };



  return (
    <>
      <style>{`@keyframes slideInPanel{from{transform:translateX(102%)}to{transform:translateX(0)}}`}</style>
      <div {...modalLayerAttrs()} onClick={handleInterceptClose} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase, background: "rgba(10,14,12,0.30)", backdropFilter: "blur(3px)" }} />
      <div style={{ position: "fixed", top: TAB_MODAL_TOP, right: 0, bottom: 0, width: "min(100vw, max(48vw, 1040px))", background: "#FAFAF8", zIndex: zIndexBase + 1, boxShadow: "-16px 0 60px rgba(0,0,0,0.18)", display: "flex", flexDirection: "column", animation: "slideInPanel 0.28s cubic-bezier(0.16,1,0.3,1)" }}>

        <div style={{ padding: "22px 24px 18px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", flexShrink: 0 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <div>
              <p style={{ fontSize: 10, color: "#B0A9A4", fontWeight: 600, letterSpacing: "0.06em", textTransform: "uppercase", marginBottom: 4 }}>{isChildMode ? "子チケット作成" : "新規チケット"}</p>
              <h2 style={{ fontSize: 18, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.025em" }}>{isChildMode ? `子チケット作成 (${parentWbs})` : "チケット作成"}</h2>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
              <button
                type="button"
                onClick={() => setShowClearConfirm(true)}
                title="入力内容をすべてクリア"
                style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4", display: "flex", alignItems: "center", justifyContent: "center" }}
                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#B0A9A4"; }}>
                <Trash2 style={{ width: 16, height: 16 }} />
              </button>
              <button onClick={handleInterceptClose} style={{ padding: 7, borderRadius: 9, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4" }}
                onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; }}
                onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                <X style={{ width: 16, height: 16 }} />
              </button>
            </div>
          </div>
        </div>

        {/* KAIZEN202612-065: 横長の2列。左に本文（チケット名・詳細）、右に項目（追加先・ステータスなど）と添付。
            幅の狭い画面では、今までと同じ順（追加先 → チケット名 → 項目 → 詳細 → 添付）の1列に並べる（NT_SPLIT_CSS） */}
        <style>{NT_SPLIT_CSS}</style>
        <div className="nt-split" data-new-ticket-split="" style={{ flex: 1, overflowY: "auto", padding: "20px 24px" }}>
          <div className="nt-col" data-new-ticket-main="">
            <div className="nt-title">
              <div>
                <label className={labelCls}>チケット名 <span style={{ color: "#DC2626" }}>*</span></label>
                <input className={inputCls} placeholder="例: ログイン機能の修正" value={title}
                  onChange={e => { setTitle(e.target.value); if (e.target.value.trim()) setTitleError(false); }}
                  style={titleError ? { outline: "2px solid #DC2626", outlineOffset: 1 } : undefined} />
                {titleError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 5 }}>チケット名を入力してください</p>}
              </div>
            </div>
            <div className="nt-body">
              <div className="nt-detail">
                <label className={labelCls}>詳細</label>
                <RichEditor value={description} onChange={setDescription} onSubmit={submitByShortcut} placeholder="チケットの詳細説明、要件、受け入れ条件などを入力" minHeight={300} maxHeight={EDITOR_MAX_HEIGHT} style={{ flex: "1 1 auto" }} members={currentProjectMembers} tickets={projectTickets} backlogItems={projectBacklogItems} wikiItems={projectWikiItems} minuteItems={projectMinuteItems} fileItems={projectFileItems} onBacklogClick={id => openPreview("backlog", id)} onWikiClick={id => openPreview("wiki", id)} onMinuteClick={id => openPreview("minute", id)} onFileClick={id => openPreview("file", id)} />
              </div>
            </div>
          </div>
          <div className="nt-col nt-side" data-new-ticket-side="">
            <div className="nt-sel">
              {/* プロジェクト・スプリント選択 */}
              {needsSelection && (
                <div style={{ background: "#F0FDF8", borderRadius: 12, border: "1px solid rgba(5,150,105,0.18)", padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
                  <p style={{ fontSize: 11, fontWeight: 700, color: "#059669", letterSpacing: "0.04em", textTransform: "uppercase" as const }}>追加先を選択</p>
                  <div>
                    <label className={labelCls}>プロジェクト <span style={{ color: "#DC2626" }}>*</span></label>
                    <div style={projectError ? { outline: "2px solid #DC2626", outlineOffset: 1, borderRadius: 8 } : undefined}>
                      <CustomSelect
                        value={selectedProjectId}
                        options={availableProjects.map(p => ({ value: p.id, label: p.name }))}
                        onChange={v => { setSelectedProjectId(v); setProjectError(false); setSelectedSprintId(""); setSprintError(false); if (!saving) { savedSprintIdRef.current = ""; } }}
                        placeholder="プロジェクトを選択してください"
                      />
                    </div>
                    {projectError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 5 }}>プロジェクトを選択してください</p>}
                  </div>
                  <div>
                    <label className={labelCls}>スプリント <span style={{ color: "#DC2626" }}>*</span></label>
                    <div style={sprintError ? { outline: "2px solid #DC2626", outlineOffset: 1, borderRadius: 8 } : undefined}>
                      <CustomSelect
                        value={selectedSprintId}
                        options={availableSprints.map(s => ({ value: s.id, label: s.name }))}
                        onChange={v => { setSelectedSprintId(v); setSprintError(false); if (!saving) { savedSprintIdRef.current = v; } }}
                        disabled={!selectedProjectId}
                        placeholder={
                          !selectedProjectId
                            ? "先にプロジェクトを選択してください"
                            : availableSprints.length === 0
                              ? "スプリントがありません"
                              : "スプリントを選択してください"
                        }
                      />
                    </div>
                    {sprintError && <p style={{ fontSize: 11, color: "#DC2626", marginTop: 5 }}>スプリントを選択してください</p>}
                  </div>
                </div>
              )}
            </div>
            <div className="nt-fields">
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <div>
                  <label className={labelCls}>ステータス</label>
                  <CustomSelect
                    value={status}
                    options={isChildMode
                      ? [
                        { value: "todo", label: "未着手", color: "#6B7280", bg: "#F3F4F6" },
                        { value: "in-progress", label: "進行中", color: "#D97706", bg: "#FFF7ED" },
                        { value: "closed", label: "対応完了", color: "#059669", bg: "#ECFDF5" },
                      ]
                      // 実装完了・STG完了は選ばせない（KAIZEN202612-091）
                      : TICKET_STATUS_OPTIONS.map(s => ({ value: s.value, label: s.label, color: s.color, bg: s.bg }))}
                    onChange={v => setStatus(v as TicketStatus)}
                  />
                </div>
                <div>
                  <label className={labelCls}>優先度</label>
                  <CustomSelect
                    value={priority}
                    options={PRIORITY_OPTIONS}
                    onChange={v => setPriority(v as Priority)}
                  />
                </div>
              </div>

              {/* 🌟 修正: 0件の初期状態でもインライン追加プルダウンが常に表示されるように条件分岐(categories.length > 0)を排除 */}
              <div>
                <label className={labelCls}>分類</label>
                <CustomSelect
                  value={categoryId}
                  options={[
                    { value: "", label: "分類なし" },
                    ...categories.map(c => ({ value: c.id, label: c.name }))
                  ]}
                  onChange={v => setCategoryId(v)}
                  placeholder="分類なし"
                  // 🌟 追加: 新規追加ボタン押下時に「CAT-タイムスタンプ」フォーマットのIDを自作してインサートする処理
                  onAddOption={async (newLabel) => {
                    if (!isSupabaseEnabled || !effectiveProjectId) return null;

                    const correctIdFormat = `CAT-${Date.now()}`;

                    const { error } = await supabase!
                      .from("ticket_categories")
                      .insert({
                        id: correctIdFormat,
                        project_id: effectiveProjectId,
                        name: newLabel.trim()
                      });

                    if (error) {
                      console.error("カテゴリーの追加に失敗しました:", error.message);
                      return null;
                    }

                    // チケット作成モーダル内のカテゴリー一覧ステートを再取得
                    await refreshCategories();

                    // 作成したIDを返してプルダウンで自動選択
                    return correctIdFormat;
                  }}
                />
              </div>

              {/* ラベル（プレフィックス）: 最大3つ。チケット詳細画面と同じ操作感 */}
              <div>
                <label className={labelCls}>ラベル（最大3つ）</label>
                {(() => {
                  const PREFIX_COLORS = [
                    { color: "#4F46E5", bg: "#EEF2FF" },
                    { color: "#059669", bg: "#ECFDF5" },
                    { color: "#D97706", bg: "#FFFBEB" },
                  ];
                  const filteredSuggestions = allProjectPrefixLabels.filter(
                    l => l.toLowerCase().includes(prefixInputValue.toLowerCase())
                  );
                  const addPrefix = (v: string) => {
                    const trimmed = v.trim();
                    if (!trimmed || prefixes.length >= 3 || prefixes.includes(trimmed)) return;
                    const next = [...prefixes, trimmed];
                    setPrefixes(next);
                    if (!allProjectPrefixLabels.includes(trimmed)) {
                      setAllProjectPrefixLabels(prev => [...prev, trimmed].sort());
                    }
                  };
                  return (
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      {prefixes.map((p, i) => {
                        const { color, bg } = PREFIX_COLORS[i % PREFIX_COLORS.length];
                        return (
                          <span key={i} style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 700, padding: "3px 10px", borderRadius: 20, background: bg, color, border: `1px solid ${color}22` }}>
                            {p}
                            <button
                              type="button"
                              onClick={() => setPrefixes(prefixes.filter((_, j) => j !== i))}
                              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 14, height: 14, borderRadius: "50%", border: "none", background: "transparent", cursor: "pointer", color, padding: 0, lineHeight: 1, fontSize: 13, fontWeight: 700 }}
                              title="削除"
                            >×</button>
                          </span>
                        );
                      })}
                      {showPrefixInput ? (() => {
                        const trimmed = prefixInputValue.trim();
                        const showDropdown = trimmed.length > 0;
                        const exactExists = allProjectPrefixLabels.some(l => l.toLowerCase() === trimmed.toLowerCase());
                        const alreadyAdded = prefixes.some(p => p.toLowerCase() === trimmed.toLowerCase());
                        const canCreate = trimmed.length > 0 && !exactExists && !alreadyAdded;
                        return (
                          <div style={{ position: "relative" }}>
                            <input
                              ref={prefixInputRef}
                              autoFocus
                              value={prefixInputValue}
                              onChange={e => setPrefixInputValue(e.target.value)}
                              onKeyDown={e => {
                                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                                  e.preventDefault();
                                  const addable = filteredSuggestions.find(l => !prefixes.includes(l));
                                  if (addable && !trimmed) {
                                    addPrefix(addable);
                                  } else {
                                    addPrefix(prefixInputValue);
                                  }
                                  setShowPrefixInput(false);
                                  setPrefixInputValue("");
                                } else if (e.key === "Escape") {
                                  setShowPrefixInput(false);
                                  setPrefixInputValue("");
                                }
                              }}
                              onBlur={() => {
                                setTimeout(() => {
                                  setShowPrefixInput(false);
                                  setPrefixInputValue("");
                                }, 150);
                              }}
                              placeholder="ラベル名"
                              style={{ fontSize: 11, fontWeight: 700, padding: "3px 8px", borderRadius: 20, border: "1px solid #4F46E5", outline: "none", background: "#EEF2FF", color: "#4F46E5", width: 96, fontFamily: "inherit" }}
                            />
                            {showDropdown && (() => {
                              const rect = prefixInputRef.current?.getBoundingClientRect();
                              if (filteredSuggestions.length === 0 && !canCreate) return null;
                              return (
                                <div style={{ position: "fixed", top: rect ? rect.bottom + 4 : 0, left: rect ? rect.left : 0, background: "#fff", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.14)", zIndex: zIndexBase + 10, minWidth: 168, maxHeight: 200, overflowY: "auto" }}>
                                  {filteredSuggestions.map(label => {
                                    const isUsed = prefixes.includes(label);
                                    return (
                                      <button
                                        type="button"
                                        key={label}
                                        onMouseDown={e => {
                                          e.preventDefault();
                                          if (!isUsed) {
                                            addPrefix(label);
                                            setShowPrefixInput(false);
                                            setPrefixInputValue("");
                                          }
                                        }}
                                        style={{ display: "flex", alignItems: "center", justifyContent: "space-between", width: "100%", textAlign: "left", padding: "7px 12px", fontSize: 12, fontWeight: 600, color: isUsed ? "#B0A9A4" : "#1A1714", background: "transparent", border: "none", cursor: isUsed ? "default" : "pointer", fontFamily: "inherit" }}
                                        onMouseEnter={e => { if (!isUsed) (e.currentTarget as HTMLElement).style.background = "#F5F3F0"; }}
                                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                                      >
                                        <span>{label}</span>
                                        {isUsed && <Check style={{ width: 12, height: 12, color: "#059669", flexShrink: 0 }} />}
                                      </button>
                                    );
                                  })}
                                  {canCreate && (
                                    <button
                                      type="button"
                                      onMouseDown={e => {
                                        e.preventDefault();
                                        addPrefix(trimmed);
                                        setShowPrefixInput(false);
                                        setPrefixInputValue("");
                                      }}
                                      style={{ display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left", padding: "7px 12px", fontSize: 12, fontWeight: 600, color: "#4F46E5", background: "transparent", border: "none", borderTop: filteredSuggestions.length > 0 ? "1px solid rgba(26,23,20,0.08)" : "none", cursor: "pointer", fontFamily: "inherit" }}
                                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#EEF2FF"; }}
                                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                                    >
                                      <Plus style={{ width: 11, height: 11, flexShrink: 0 }} />
                                      「{trimmed}」を追加
                                    </button>
                                  )}
                                </div>
                              );
                            })()}
                          </div>
                        );
                      })() : (prefixes.length < 3 && (
                        <button
                          type="button"
                          onClick={() => setShowPrefixInput(true)}
                          title="ラベルを追加（最大3つ）"
                          style={{
                            display: "flex", alignItems: "center", gap: 3,
                            padding: "3px 8px", fontSize: 10, fontWeight: 700, borderRadius: 20, cursor: "pointer",
                            border: "1px dashed rgba(26,23,20,0.20)",
                            background: "transparent", color: "#A09690", transition: "all 0.15s"
                          }}
                          onMouseEnter={e => { (e.currentTarget as HTMLElement).style.borderColor = "#4F46E5"; (e.currentTarget as HTMLElement).style.color = "#4F46E5"; }}
                          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.borderColor = "rgba(26,23,20,0.20)"; (e.currentTarget as HTMLElement).style.color = "#A09690"; }}
                        >
                          <Plus style={{ width: 10, height: 10 }} />
                          ラベル
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>

              {/* ENHA2-034: 担当者。右の「自動アサイン」ボタンでレコメンドのモーダルを開く。 */}
              <div>
                <label className={labelCls}>担当者</label>
                <div style={{ display: "flex", gap: 8, alignItems: "stretch" }}>
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <CustomSelect
                      value={assignee}
                      options={assigneeList.map(m => ({ value: m.name, label: m.name }))}
                      onChange={v => setAssignee(v)}
                    />
                  </div>
                  {userOrgId && skills.length > 0 && (
                    <button type="button" onClick={() => setShowRecommend(true)}
                      title="AIにおすすめ担当者を提案してもらう"
                      style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 5, padding: "0 14px", fontSize: 12.5, fontWeight: 600, borderRadius: 10, border: "1px solid rgba(5,150,105,0.35)", background: "#ECFDF5", color: "#059669", cursor: "pointer", whiteSpace: "nowrap" }}
                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#D1FAE5"; }}
                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}>
                      <Sparkles style={{ width: 14, height: 14 }} />自動アサイン
                    </button>
                  )}
                </div>
              </div>

              {showRecommend && userOrgId && (
                <AssigneeRecommendModal
                  orgId={userOrgId}
                  skills={skills}
                  estimatedHours={estimatedHours}
                  priority={priority}
                  candidateNames={currentProjectMembers.length > 0 ? currentProjectMembers : undefined}
                  initialRequired={requiredSkills}
                  initialScale={devScale}
                  ticketTitle={title}
                  ticketDescription={description}
                  ticketPrefixes={prefixes}
                  ticketId={ticketId.current}
                  ticketStartDate={startDate}
                  ticketDueDate={dueDate}
                  onClose={() => setShowRecommend(false)}
                  onPick={(name, req, scale) => {
                    // 選んだ担当者をセットしつつ、モーダルで選んだ必要スキル・開発規模も
                    // チケットに反映する（②レコメンドの学習材料としてDBに保存される）。
                    setAssignee(name);
                    setRequiredSkills(req);
                    setDevScale(scale);
                  }}
                />
              )}

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
                <DatePicker label="開始日" value={startDate}
                  onChange={v => handleDateChange("start", v)}
                  min={effectiveSprintStart} max={effectiveSprintEnd} />
                <DatePicker label="終了日" value={dueDate}
                  onChange={v => handleDateChange("due", v)}
                  min={startDate || effectiveSprintStart} max={effectiveSprintEnd} />
              </div>

              {/* KAIZEN202612-095 クローズの条件。受入待ちの OK ボタンの名前（受入OK・テストOK など）はここで決まる */}
              {!isChildMode && (
                <div data-close-condition="">
                  <label className={labelCls}>クローズの条件</label>
                  <textarea className={inputCls} rows={2} value={closeCondition}
                    placeholder="何をしたらクローズか（例：検証環境で動作確認する／本番でテストする）"
                    onChange={e => setCloseCondition(e.target.value)}
                    style={{ resize: "vertical" as const, lineHeight: 1.6 }} />
                </div>
              )}

              <div>
                <label className={labelCls}>見積工数（開始・終了日から自動計算）</label>
                <div style={{ background: "#F4F5F6", borderRadius: 10, padding: "10px 14px", fontSize: 13, color: "#6B6458" }}>
                  <span style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)" }}>{estimatedHours}</span> h
                  {estimatedHours === 0 && <span style={{ fontSize: 11, color: "#C9C4BB", marginLeft: 8 }}>（開始日・終了日を入力すると自動計算されます）</span>}
                </div>
              </div>
            </div>
            {/* KAIZEN202612-065: 添付は右の列の下に置き、左右の列の高さを揃える（狭い画面ではいちばん下） */}
            <div className="nt-attach">
              <div>
                <label className={labelCls}>添付画像</label>
                <div
                  onDragOver={e => { e.preventDefault(); setImageDragOver(true); }}
                  onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setImageDragOver(false); }}
                  onDrop={e => { e.preventDefault(); setImageDragOver(false); addImages(e.dataTransfer.files); }}
                  style={{ border: `2px dashed ${imageDragOver ? "rgba(5,150,105,0.5)" : "rgba(26,23,20,0.12)"}`, borderRadius: 10, padding: "14px", background: imageDragOver ? "rgba(5,150,105,0.04)" : "#FAFAF8", transition: "border-color 0.15s, background 0.15s" }}>
                  <label style={{ display: "flex", flexDirection: "column" as const, alignItems: "center", gap: 5, cursor: "pointer" }}>
                    <div style={{ width: 36, height: 36, background: imageDragOver ? "rgba(5,150,105,0.10)" : "#F4F5F6", borderRadius: 9, display: "flex", alignItems: "center", justifyContent: "center", transition: "background 0.15s" }}>
                      <Plus style={{ width: 16, height: 16, color: imageDragOver ? "#059669" : "#B0A9A4" }} />
                    </div>
                    <span style={{ fontSize: 12, color: imageDragOver ? "#059669" : "#B0A9A4" }}>
                      {imageDragOver ? "ドロップして追加" : "クリックして選択、Ctrl+V で貼り付け、またはドラッグ&ドロップ"}
                    </span>
                    <span style={{ fontSize: 10, color: "#C9C4BB" }}>PNG, JPG, GIF, WebP 対応</span>
                    <input type="file" accept="image/*" multiple style={{ display: "none" }}
                      onChange={e => { addImages(e.target.files || []); e.target.value = ""; }} />
                  </label>
                  {uploadingImages > 0 && <div style={{ marginTop: 10, textAlign: "center" }}><UploadingNote count={uploadingImages} /></div>}
                  {images.length > 0 && (
                    <div style={{ display: "flex", flexWrap: "wrap" as const, gap: 8, marginTop: 10 }}>
                      {images.map((url, i) => (
                        <div key={i} style={{ position: "relative", width: 68, height: 68 }}>
                          <img src={url} alt="" style={{ width: 68, height: 68, objectFit: "cover" as const, borderRadius: 7, border: "1px solid rgba(26,23,20,0.10)" }} />
                          <button onClick={() => setImages(prev => prev.filter((_, j) => j !== i))}
                            style={{ position: "absolute", top: -5, right: -5, width: 18, height: 18, borderRadius: "50%", background: "#1A1714", border: "none", cursor: "pointer", display: "flex", alignItems: "center", justifyContent: "center" }}>
                            <X style={{ width: 10, height: 10, color: "#fff" }} />
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              <div>
                <label className={labelCls}>添付ファイル</label>
                <FileAttachments
                  items={pendingFiles.map(p => ({ id: p.id, fileName: p.file.name, fileSize: p.file.size }))}
                  onAdd={addPendingFiles}
                  onRemove={id => setPendingFiles(prev => prev.filter(p => p.id !== id))}
                />
                {pendingFiles.length > 0 && (
                  <p style={{ fontSize: 10, color: "#C9C4BB", marginTop: 6 }}>
                    チケットの作成と同時にアップロードされます
                  </p>
                )}
              </div>
            </div>
          </div>
        </div>

        <div style={{ padding: "16px 24px", borderTop: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", flexShrink: 0, display: "flex", gap: 8, alignItems: "center" }}>
          {(() => {
            const errs: string[] = [];
            if (needsSelection && !selectedProjectId) errs.push("プロジェクト");
            if (needsSelection && !selectedSprintId) errs.push("スプリント");
            if (!title.trim()) errs.push("チケット名");
            const isValid = errs.length === 0;
            return (
              <>
                {/* BRU11-031: 作成中はボタンの文字の横にぐるぐるが出る */}
                <BtnPrimary onClick={handleSave} disabled={!isValid} loading={saving}>作成する</BtnPrimary>
                <BtnSecondary onClick={handleInterceptClose}>キャンセル</BtnSecondary>
                {!isValid && (
                  <span style={{ fontSize: 11, color: "#DC2626", marginLeft: 4 }}>
                    {errs.join("・")}を入力してください
                  </span>
                )}
                {limitError && (
                  <span style={{ fontSize: 11, color: "#DC2626", marginLeft: 4 }}>
                    {limitError}
                  </span>
                )}
                {createError && !saving && (
                  <span style={{ fontSize: 11, color: "#DC2626", marginLeft: 4, lineHeight: 1.5 }}>
                    {createError}
                  </span>
                )}
              </>
            );
          })()}
        </div>
      </div>

      {showCloseConfirm && (
        <ConfirmDialog
          title="画面を閉じる確認"
          message="チケットを閉じますか？"
          confirmLabel="閉じる"
          confirmColor="#059669"
          hasWarningText={false}
          zIndex={zIndexBase + 10}
          onConfirm={onClose}
          onClose={() => setShowCloseConfirm(false)}
        />
      )}

      {showClearConfirm && (
        <ConfirmDialog
          title="入力内容のクリア"
          message="入力内容をすべて消去しますか？"
          confirmLabel="消去する"
          confirmColor="#DC2626"
          hasWarningText={false}
          zIndex={zIndexBase + 10}
          onConfirm={executeFormClear}
          onClose={() => setShowClearConfirm(false)}
        />
      )}

    </>
  );
}