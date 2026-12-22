import { useEffect, useState, useRef } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { connectionNotice, takeGithubReturn, withoutSettingsParams } from "@/app/lib/projectSettingsLink";
import { Search, Plus, FolderKanban, ChevronDown, X, Check, Archive } from "lucide-react";
import { useTabNavigation } from "@/app/hooks/useTabNavigation";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { useOrg } from "@/app/contexts/OrgContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { OrgSelector } from "@/app/components/shared/OrgSelector";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { PROJECTS, CLIENTS } from "@/app/data/mock";
import { mapProject, mapClient, mapSprint } from "@/app/lib/mappers";
import { downloadProjectCsv } from "@/app/lib/csvExport";
import { computeProjectStatus, countTicketBuckets } from "@/app/lib/helpers";
import { writeProjectStatusInDb } from "@/app/lib/syncProjectStatus";
import type { Project, Client } from "@/app/types";
import { ProjectCard } from "@/app/components/projects/ProjectCard";
import { NewProjectDialog } from "@/app/components/projects/NewProjectDialog";
import { EditProjectDialog } from "@/app/components/projects/EditProjectDialog";
import { CategorySettingsModal } from "@/app/components/projects/CategorySettingsModal";
import { ProjectSettingsDialog } from "@/app/components/projects/ProjectSettingsDialog";
import { ProjectTimelineModal } from "@/app/components/projects/ProjectTimelineModal";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { PlanTooltip } from "@/app/components/shared/PlanTooltip";
import { BtnSpinner, PageLoader } from "@/app/components/shared/PageLoader";
import { rememberProjectArchive } from "@/app/lib/projectArchive";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP } from "@/app/components/shared/ModalLayer";

const CACHE_STATUS_KEY = "projects_page_status_filter";
const CACHE_TAGS_KEY = "projects_page_multiple_tags_filter";

export function ProjectsPage() {
  const { userRole, userName, userOrgId, userPermissions } = useAuth();
  const { toast } = useToast();
  const { selectedOrgId } = useOrg();
  const { plan } = usePlan();
  const navigate = useNavigate();
  // Mac/iPad のタブモードでは ⌘/中/右クリック・長押しで新規タブを開ける。
  const { isTabMode, openNewTab } = useTabNavigation();
  const [search, setSearch] = useState("");
  // 作成直後のプロジェクト。該当カードを強調表示し、画面外ならそこまでスクロールする
  const [highlightId, setHighlightId] = useState<string | null>(null);

  // 更新維持用の各種フィルターステート
  const [statusFilter, setStatusFilter] = useState(() => localStorage.getItem(CACHE_STATUS_KEY) || "all");
  const [selectedTags, setSelectedTags] = useState<string[]>(() => {
    try {
      const saved = localStorage.getItem(CACHE_TAGS_KEY);
      return saved ? JSON.parse(saved) : [];
    } catch {
      return [];
    }
  });

  const [menuOpen, setMenuOpen] = useState(false);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const [tagSearchQuery, setTagSearchQuery] = useState("");

  const [showDialog, setShowDialog] = useState(false);
  const [projects, setProjects] = useState<Project[]>(isSupabaseEnabled ? [] : PROJECTS);
  const [clients, setClients] = useState<Client[]>(isSupabaseEnabled ? [] : CLIENTS);
  const [deleteTarget, setDeleteTarget] = useState<Project | null>(null);
  // BRU25-012 アーカイブ。確認ダイアログの対象と、「アーカイブ」ボタンで切り替える表示
  const [archiveTarget, setArchiveTarget] = useState<Project | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const archivingRef = useRef(false);
  const [editTarget, setEditTarget] = useState<Project | null>(null);
  const [categoryTarget, setCategoryTarget] = useState<Project | null>(null);
  const [tagsEditTarget, setProjectTagsEditTarget] = useState<Project | null>(null);
  const [envMemoTarget, setEnvMemoTarget] = useState<Project | null>(null);

  // Slack・GitHub の接続から、どのプロジェクトから始めたか分からずに戻ったとき。
  // 控えてあればその設定へ移し、無ければ結果だけを伝える（Google は GoogleLinkReturnHandler が伝える）
  const [searchParams, setSearchParams] = useSearchParams();
  const navigateToReturn = useNavigate();
  useEffect(() => {
    if (!searchParams.has("github") && !searchParams.has("slack")) return;
    const back = searchParams.has("github") ? takeGithubReturn() : null;
    if (back) {
      const [path, qs] = back.split("?");
      const next = new URLSearchParams(qs);
      for (const k of ["github", "message", "repos", "action"]) { const v = searchParams.get(k); if (v) next.set(k, v); }
      navigateToReturn(`${path}?${next}`, { replace: true });
      return;
    }
    const notice = connectionNotice(searchParams);
    if (notice) toast(notice.message, notice.type);
    setSearchParams(withoutSettingsParams(searchParams), { replace: true });
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  // 🌟 BRU11-020: プロジェクト推移（ガント）モーダルの対象
  const [timelineTarget, setTimelineTarget] = useState<Project | null>(null);

  const [loading, setLoading] = useState(isSupabaseEnabled);
  const isOwner = userRole === "owner";

  // 🌟 修正: ハードコーディング（userRole === "project-manager" 等）を廃止し、
  // ロールマスタで設定された canCreateProject フラグを見てボタンを表示する
  const canManage = isOwner || userRole === "admin" || userPermissions?.canCreateProject;

  useEffect(() => {
    localStorage.setItem(CACHE_STATUS_KEY, statusFilter);
  }, [statusFilter]);

  useEffect(() => {
    localStorage.setItem(CACHE_TAGS_KEY, JSON.stringify(selectedTags));
  }, [selectedTags]);

  const injectLocalTags = (projectList: Project[]): Project[] => {
    try {
      const localTagsStore = localStorage.getItem("local_project_tags_map");
      if (!localTagsStore) return projectList;
      const tagMap = JSON.parse(localTagsStore);

      return projectList.map(p => {
        const projectTags = tagMap[p.id] || (p.slug ? tagMap[p.slug] : []) || [];
        return { ...p, tags: projectTags } as any;
      });
    } catch (e) {
      console.error("Failed to parse project tags from localStorage", e);
      return projectList;
    }
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const computeTicketCounts = (sprints: any[]) => {
    const map = new Map<string, { done: number; inProgress: number; todo: number }>();
    for (const sprint of sprints) {
      const pid = sprint.project_id;
      if (!map.has(pid)) map.set(pid, { done: 0, inProgress: 0, todo: 0 });
      const counts = map.get(pid)!;
      const c = countTicketBuckets(sprint.sprint_tickets ?? []);
      counts.done += c.done;
      counts.inProgress += c.inProgress;
      counts.todo += c.todo;
    }
    return map;
  };

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const mergeTicketCounts = (projectRows: any[], counts: Map<string, { done: number; inProgress: number; todo: number }>) =>
    projectRows.map(r => {
      const mapped = mapProject(r);
      const c = counts.get(r.id);
      if (c) { mapped.done = c.done; mapped.inProgress = c.inProgress; mapped.todo = c.todo; }
      // 手動設定OFFのプロジェクトは、チケットの状況からステータスを都度算出する。
      // DBの保存値がズレていれば書き戻して、保存値を直接読む箇所とも揃える。
      const computed = computeProjectStatus(mapped);
      if (computed !== mapped.status) {
        mapped.status = computed;
        void writeProjectStatusInDb(mapped.id, computed);
      }
      return mapped;
    });

  const buildProjectQuery = () => {
    let q = supabase!.from("projects").select("*").order("id");
    if (isOwner) {
      if (selectedOrgId) q = q.eq("organization_id", selectedOrgId);
    } else if (userOrgId) {
      q = q.or(`organization_id.eq.${userOrgId},organization_id.is.null`);
    }
    return q;
  };

  const refreshProjects = () => {
    if (!isSupabaseEnabled) {
      setProjects(injectLocalTags(PROJECTS));
      return;
    }
    Promise.all([
      buildProjectQuery(),
      // 🌟 修正: 取下フラグなどを確実に拾うため、sprint_ticketsの全カラム(*)を取得
      supabase!.from("sprints").select("project_id, sprint_tickets(*)").order("id"),
    ]).then(([{ data: p }, { data: s }]) => {
      if (p) {
        // Supabaseのprojects.tagsカラムから直接タグを取得（mapProject内でマッピング済み）
        const merged = mergeTicketCounts(p, computeTicketCounts(s ?? []));
        setProjects(merged);
        rememberProjectArchive(merged);
      }
    });
  };

  useEffect(() => {
    if (!isSupabaseEnabled) {
      setProjects(injectLocalTags(PROJECTS));
      return;
    }
    setLoading(true);
    Promise.all([
      buildProjectQuery(),
      (() => {
        let q = supabase!.from("clients").select("*").order("id");
        if (isOwner) { if (selectedOrgId) q = q.eq("organization_id", selectedOrgId); }
        else if (userOrgId) q = (q as any).or(`organization_id.eq.${userOrgId},organization_id.is.null`);
        return q;
      })(),
      // 🌟 修正: 取下フラグなどを確実に拾うため、sprint_ticketsの全カラム(*)を取得
      supabase!.from("sprints").select("project_id, sprint_tickets(*)").order("id"),
    ]).then(([{ data: p }, { data: c }, { data: s }]) => {
      if (p) {
        // Supabaseのprojects.tagsカラムから直接タグを取得（mapProject内でマッピング済み）
        const merged = mergeTicketCounts(p, computeTicketCounts(s ?? []));
        setProjects(merged);
        rememberProjectArchive(merged);
      }
      if (c) setClients(c.map(mapClient));
      setLoading(false);
    }).catch(() => setLoading(false));
  }, [isOwner, userOrgId, selectedOrgId]); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    if (!menuOpen) return;
    const clickOutsideHandler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", clickOutsideHandler);
    return () => document.removeEventListener("mousedown", clickOutsideHandler);
  }, [menuOpen]);

  const handleDeleteProject = async (project: Project) => {
    if (isSupabaseEnabled) {
      const { error } = await supabase!.from("projects").delete().eq("id", project.id);
      if (error) { toast("削除に失敗しました", "error"); throw error; }
    }
    setProjects(prev => prev.filter(p => p.id !== project.id));
    toast(`「${project.name}」を削除しました`);
  };

  // BRU25-012 アーカイブする／戻す。ステータス（status）は変えない。
  // 送るのは archived_at / archived_by だけ（新規作成の insert には含めない）。
  /** KAIZEN202612-069 カードのメニューから選んで待っている操作。そのカードにぐるぐると文言を出す */
  const [cardBusy, setCardBusy] = useState<{ id: string; label: string } | null>(null);
  const downloadingRef = useRef(false); // BUG-05

  const setArchived = async (project: Project, archive: boolean) => {
    if (archivingRef.current) return;
    archivingRef.current = true;
    if (!archive) setCardBusy({ id: project.id, label: "アーカイブから戻しています" });
    try {
      const archivedAt = archive ? new Date().toISOString() : null;
      const archivedBy = archive ? (userName || null) : null;
      if (isSupabaseEnabled) {
        const { error } = await supabase!.from("projects")
          .update({ archived_at: archivedAt, archived_by: archivedBy })
          .eq("id", project.id);
        if (error) {
          toast(archive ? "アーカイブに失敗しました" : "アーカイブから戻せませんでした", "error");
          return;
        }
      }
      setProjects(prev => prev.map(p => p.id === project.id ? { ...p, archivedAt, archivedBy } : p));
      rememberProjectArchive([{ ...project, archivedAt, archivedBy }]);
      toast(archive ? `「${project.name}」をアーカイブしました` : `「${project.name}」をアーカイブから戻しました`);
    } finally {
      archivingRef.current = false;
      if (!archive) setCardBusy(null);
    }
  };

  const handleDownloadProject = async (project: Project) => {
    if (!isSupabaseEnabled || downloadingRef.current) return;
    downloadingRef.current = true;
    setCardBusy({ id: project.id, label: "CSV を作っています" });
    try {
      const [{ data: sprintData }, { data: categoryData }] = await Promise.all([
        supabase!.from("sprints").select("*, sprint_tickets(*)").eq("project_id", project.id).order("id"),
        supabase!.from("ticket_categories").select("id, name").eq("project_id", project.id),
      ]);
      const sprints = (sprintData ?? []).map(mapSprint);
      const categories = (categoryData ?? []) as Array<{ id: string; name: string }>;
      await downloadProjectCsv(project.name, sprints, categories);
    } finally {
      downloadingRef.current = false;
      setCardBusy(null);
    }
  };

  const visibleProjects = isOwner
    ? projects
    : projects.filter(p => p.members.includes(userName));

  // BRU25-012 アーカイブ済みは、ふだんの一覧・タブの件数・タグの候補に入れない
  const activeProjects = visibleProjects.filter(p => !p.archivedAt);
  const archivedProjects = visibleProjects.filter(p => !!p.archivedAt);

  // 動的タグ一覧の抽出
  const allUniqueTags = Array.from(
    new Set(activeProjects.flatMap(p => Array.isArray(p.tags) ? p.tags : []))
  ) as string[];

  const filteredTagsInMenu = allUniqueTags.filter(tag => tag.toLowerCase().includes(tagSearchQuery.toLowerCase()));

  const handleToggleTag = (tag: string) => {
    setSelectedTags(prev => prev.includes(tag) ? prev.filter(t => t !== tag) : [...prev, tag]);
  };

  const filtered = (showArchived ? archivedProjects : activeProjects).filter(p => {
    const ms = p.name.includes(search) || p.client.includes(search) || p.id.includes(search);
    // アーカイブの表示は、ステータス・タグの絞り込みを掛けない（名前の検索だけ効かせる）
    if (showArchived) return ms;
    const matchesStatus = statusFilter === "all" || p.status === statusFilter;
    const projectTags = Array.isArray(p.tags) ? p.tags : [];
    const matchesTags = selectedTags.length === 0 || selectedTags.every(t => projectTags.includes(t));
    return ms && matchesStatus && matchesTags;
  });

  // 作成したカードが現在の絞り込みで隠れてしまう場合は、見えるようにフィルターを解除する
  const highlightExists = !!highlightId && visibleProjects.some(p => p.id === highlightId);
  const highlightVisible = !!highlightId && filtered.some(p => p.id === highlightId);
  useEffect(() => {
    if (highlightExists && !highlightVisible) { setSearch(""); setSelectedTags([]); setStatusFilter("all"); setShowArchived(false); }
  }, [highlightExists, highlightVisible]);

  // 強調表示は数秒で解除する（カードが実際に出てから数える）
  useEffect(() => {
    if (!highlightVisible) return;
    const t = setTimeout(() => setHighlightId(null), 3000);
    return () => clearTimeout(t);
  }, [highlightVisible]);

  const statusOpts = [
    { value: "all", label: "すべて", count: activeProjects.length },
    { value: "in-progress", label: "進行中", count: activeProjects.filter(p => p.status === "in-progress").length },
    { value: "planning", label: "計画中", count: activeProjects.filter(p => p.status === "planning").length },
    { value: "on-hold", label: "保留中", count: activeProjects.filter(p => p.status === "on-hold").length },
    { value: "completed", label: "完了", count: activeProjects.filter(p => p.status === "completed").length },
  ];

  const hasActiveTags = selectedTags.length > 0;

  return (
    <div style={{ padding: "24px", minWidth: 900 }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 20 }}>
        <div>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.02em" }}>プロジェクト管理</h1>
          <p style={{ fontSize: 12, color: "#A09790", marginTop: 3 }}>進行中のプロジェクトとスプリント</p>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <OrgSelector />
          {canManage && (() => {
            const atLimit = plan.maxProjects !== null && projects.length >= plan.maxProjects;
            return (
              <PlanTooltip text="現在のプランではこれ以上作成できません" active={atLimit}>
                <button onClick={atLimit ? undefined : () => setShowDialog(true)}
                  style={{ display: "flex", alignItems: "center", gap: 6, padding: "9px 16px", background: atLimit ? "#9CA3AF" : "#059669", color: "#fff", fontSize: 13, fontWeight: 600, borderRadius: 10, border: "none", cursor: atLimit ? "not-allowed" : "pointer", boxShadow: atLimit ? "none" : "0 2px 8px rgba(5,150,105,0.25)", transition: "background 0.15s" }}
                  onMouseEnter={e => { if (!atLimit) (e.currentTarget as HTMLElement).style.background = "#047857"; }}
                  onMouseLeave={e => { if (!atLimit) (e.currentTarget as HTMLElement).style.background = "#059669"; }}>
                  <Plus style={{ width: 15, height: 15 }} />新規プロジェクト
                </button>
              </PlanTooltip>
            );
          })()}
        </div>
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 20, flexWrap: "wrap" }}>
        <div style={{ position: "relative" }}>
          <Search style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", width: 13, height: 13, color: "#B0A9A4" }} />
          <input value={search} onChange={e => setSearch(e.target.value)} placeholder="名前、クライアントで検索"
            style={{ background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.10)", borderRadius: 9, padding: "8px 12px 8px 30px", fontSize: 12, color: "#1A1714", outline: "none", width: 240 }} />
        </div>

        <div style={{ display: "flex", gap: 4, alignItems: "center" }}>
          {statusOpts.map(opt => {
            // アーカイブを表示している間は、どのタブも選ばれていない見た目にする（押すとふだんの一覧に戻る）
            const active = !showArchived && statusFilter === opt.value;
            return (
              <button key={opt.value} onClick={() => { setStatusFilter(opt.value); setShowArchived(false); }}
                style={{ display: "flex", alignItems: "center", gap: 4, padding: "6px 12px", fontSize: 12, fontWeight: 500, borderRadius: 8, border: "1px solid", cursor: "pointer", transition: "all 0.15s", background: active ? "#059669" : "#FFFFFF", color: active ? "#fff" : "#6B6458", borderColor: active ? "#059669" : "rgba(26,23,20,0.10)" }}>
                {opt.label} <span style={{ fontSize: 9, fontFamily: "var(--font-mono)", opacity: 0.7 }}>{opt.count}</span>
              </button>
            );
          })}

          {/* 複数タグ選択対応のマルチセレクトプルダウン */}
          <div ref={dropdownRef} style={{ position: "relative", marginLeft: 6 }}>
            <button type="button" onClick={() => { setMenuOpen(!menuOpen); setTagSearchQuery(""); }}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 4,
                padding: "6px 12px",
                fontSize: 12,
                fontWeight: 500,
                borderRadius: 8,
                border: "1px solid",
                cursor: "pointer",
                transition: "all 0.15s",
                background: hasActiveTags ? "#059669" : "#FFFFFF",
                color: hasActiveTags ? "#FFFFFF" : "#6B6458",
                borderColor: hasActiveTags ? "#059669" : "rgba(26,23,20,0.10)"
              }}>
              {selectedTags.length === 0 ? "すべてのタグ" : selectedTags.length === 1 ? `#${selectedTags[0]}` : `タグ: ${selectedTags.length}`}
              <ChevronDown style={{ width: 12, height: 12, opacity: 0.7, marginLeft: 2 }} />
            </button>

            {/* 🌟 修正: 影の階層、ボーダー、余白をスプリントページのフィルタポップアップ（リッチシャドウ仕様）と完璧に同一化 */}
            {menuOpen && (
              <div style={{
                position: "absolute",
                top: "calc(100% + 4px)",
                left: 0,
                zIndex: 100,
                background: "#FFFFFF",
                borderRadius: 10,
                // スプリントページやパネル等と共通の、柔らかく馴染むクリーンなシャドウ設計
                boxShadow: "0 4px 20px rgba(26,23,20,0.08), 0 2px 6px rgba(26,23,20,0.04)",
                border: "1px solid rgba(26,23,20,0.06)",
                padding: "5px",
                minWidth: 200,
                maxHeight: 280,
                overflowY: "auto",
                display: "flex",
                flexDirection: "column",
                gap: "2px"
              }}>
                {/* 検索窓領域 */}
                <div style={{ position: "relative", marginBottom: "4px", padding: "2px" }} onClick={e => e.stopPropagation()}>
                  <Search style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", width: 11, height: 11, color: "#B0A9A4" }} />
                  <input value={tagSearchQuery} onChange={e => setTagSearchQuery(e.target.value)} placeholder="タグ名で絞り込み"
                    style={{ width: "100%", background: "#F4F5F6", border: "1px solid rgba(26,23,20,0.06)", borderRadius: 6, padding: "5px 8px 5px 24px", fontSize: 11, color: "#1A1714", outline: "none" }} />
                  {tagSearchQuery && <X onClick={() => setTagSearchQuery("")} style={{ position: "absolute", right: 10, top: "50%", transform: "translateY(-50%)", width: 11, height: 11, color: "#B0A9A4", cursor: "pointer" }} />}
                </div>

                {/* すべてのタグをクリア */}
                <button type="button" onClick={() => { setSelectedTags([]); setMenuOpen(false); }}
                  style={{ width: "100%", padding: "7px 10px", fontSize: 11, fontWeight: 500, textAlign: "left", border: "none", borderRadius: 6, cursor: "pointer", background: "transparent", color: "#A09790" }}
                  onMouseEnter={e => e.currentTarget.style.background = "#F4F5F6"}
                  onMouseLeave={e => e.currentTarget.style.background = "transparent"}>
                  すべてのタグをクリア
                </button>

                <div style={{ height: "1px", background: "rgba(26,23,20,0.05)", margin: "2px 4px" }} />

                {/* 複数選択チェック付きタグ項目の一覧 */}
                {filteredTagsInMenu.length === 0 ? (
                  <div style={{ padding: "12px 10px", fontSize: 11, color: "#C9C4BB", textAlign: "center" }}>該当タグなし</div>
                ) : (
                  filteredTagsInMenu.map(tag => {
                    const isChecked = selectedTags.includes(tag);
                    return (
                      <div key={tag} onClick={(e) => { e.preventDefault(); e.stopPropagation(); handleToggleTag(tag); }}
                        style={{
                          width: "100%",
                          padding: "6px 10px",
                          fontSize: 12,
                          fontWeight: isChecked ? 600 : 500,
                          borderRadius: 6,
                          cursor: "pointer",
                          background: isChecked ? "rgba(5,150,105,0.03)" : "transparent",
                          color: isChecked ? "#1A1714" : "#6B6458",
                          display: "flex",
                          alignItems: "center",
                          gap: "10px",
                          transition: "all 0.1s"
                        }}
                        onMouseEnter={e => { e.currentTarget.style.background = isChecked ? "rgba(5,150,105,0.06)" : "#F4F5F6"; }}
                        onMouseLeave={e => { e.currentTarget.style.background = isChecked ? "rgba(5,150,105,0.03)" : "transparent"; }}>
                        <div style={{
                          width: "15px",
                          height: "15px",
                          borderRadius: "4px",
                          border: isChecked ? "1px solid #059669" : "1px solid #C9C4BB",
                          background: isChecked ? "#059669" : "#FFFFFF",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "center",
                          flexShrink: 0,
                          transition: "all 0.1s"
                        }}>
                          {isChecked && <Check style={{ width: 11, height: 11, color: "#FFFFFF", strokeWidth: 3 }} />}
                        </div>
                        <span style={{ fontSize: "12px", fontFamily: "var(--font-sans)", lineHeight: 1 }}>{tag}</span>
                      </div>
                    );
                  })
                )}
              </div>
            )}
          </div>
        </div>

        {/* BRU25-012 絞り込みの列の右端。押すとアーカイブ済みだけを表示し、もう一度押すとふだんの一覧に戻る */}
        <button type="button" onClick={() => setShowArchived(v => !v)}
          style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: 5, padding: "6px 12px", fontSize: 12, fontWeight: 500, borderRadius: 8, border: "1px solid", cursor: "pointer", transition: "all 0.15s", background: showArchived ? "#4B5563" : "#FFFFFF", color: showArchived ? "#FFFFFF" : "#6B6458", borderColor: showArchived ? "#4B5563" : "rgba(26,23,20,0.10)" }}>
          <Archive style={{ width: 12, height: 12 }} />アーカイブ <span style={{ fontSize: 9, fontFamily: "var(--font-mono)", opacity: 0.7 }}>{archivedProjects.length}</span>
        </button>
      </div>

      {showArchived && !loading && (
        <h2 style={{ fontSize: 14, fontWeight: 700, color: "#3D3732", marginBottom: 12, display: "flex", alignItems: "center", gap: 6 }}>
          <Archive style={{ width: 14, height: 14, color: "#6B6458" }} />アーカイブ済みのプロジェクト（{archivedProjects.length}件）
        </h2>
      )}

      {loading ? (
        <PageLoader label="プロジェクトを読み込み中" />
      ) : filtered.length === 0 ? (
        <div style={{ textAlign: "center", padding: "80px 0" }}>
          <div style={{ width: 56, height: 56, background: "#F4F5F6", borderRadius: 16, display: "flex", alignItems: "center", justifyContent: "center", margin: "0 auto 16px" }}>
            <FolderKanban style={{ width: 24, height: 24, color: "#B0A9A4" }} />
          </div>
          <p style={{ fontSize: 14, fontWeight: 600, color: "#3D3732" }}>{showArchived ? "アーカイブ済みのプロジェクトはありません" : "プロジェクトが見つかりません"}</p>
        </div>
      ) : (
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(320px, 1fr))", gap: 16 }}>
          {filtered.map(p => (
            <ProjectCard key={p.id} project={p} highlight={p.id === highlightId} busyLabel={cardBusy?.id === p.id ? cardBusy.label : null}
              onNavigate={() => navigate(p.slug ? `/${p.slug}` : `/${p.id}`)}
              onOpenNewTab={isTabMode ? () => openNewTab(p.slug ? `/${p.slug}` : `/${p.id}`) : undefined}
              onEdit={canManage ? () => setEditTarget(p) : undefined}
              onDelete={canManage ? () => setDeleteTarget(p) : undefined}
              onArchive={canManage ? () => setArchiveTarget(p) : undefined}
              onUnarchive={canManage ? () => { void setArchived(p, false); } : undefined}
              onCategorySettings={canManage ? () => setCategoryTarget(p) : undefined}
              onDownload={() => handleDownloadProject(p)}
              onEditTags={() => setProjectTagsEditTarget(p)}
              onEnvMemo={canManage ? () => setEnvMemoTarget(p) : undefined}
              onTimeline={() => setTimelineTarget(p)}
            />
          ))}
        </div>
      )}

      {showDialog && <NewProjectDialog onClose={() => setShowDialog(false)} clients={clients}
        onCreated={id => { setHighlightId(id); refreshProjects(); }} currentProjectCount={projects.length} />}
      {editTarget && <EditProjectDialog project={editTarget} onClose={() => setEditTarget(null)} onUpdated={() => { refreshProjects(); setEditTarget(null); }} />}
      {deleteTarget && (
        <ConfirmDialog message={`「${deleteTarget.name}」を削除しますか？`} onConfirm={() => handleDeleteProject(deleteTarget)} onClose={() => setDeleteTarget(null)} />
      )}
      {archiveTarget && (
        <ConfirmDialog
          title="アーカイブの確認"
          message={`『${archiveTarget.name}』をアーカイブしますか？一覧に表示されなくなります。アーカイブからいつでも戻せます。`}
          confirmLabel="アーカイブする"
          confirmColor="#4B5563"
          hasWarningText={false}
          onConfirm={() => setArchived(archiveTarget, true)}
          onClose={() => setArchiveTarget(null)} />
      )}
      {categoryTarget && (
        <CategorySettingsModal projectId={categoryTarget.id} projectName={categoryTarget.name} onClose={() => setCategoryTarget(null)} />
      )}

      {/* タグ個別編集用モーダルダイアログ */}
      {tagsEditTarget && (
        <ProjectTagsEditDialog
          project={tagsEditTarget}
          allTags={allUniqueTags}
          onClose={() => setProjectTagsEditTarget(null)}
          onUpdated={() => { refreshProjects(); setProjectTagsEditTarget(null); }}
        />
      )}

      {/* プロジェクト推移（ガント）モーダル */}
      {timelineTarget && (
        <ProjectTimelineModal project={timelineTarget} onClose={() => setTimelineTarget(null)} />
      )}

      {/* 環境メモダイアログ */}
      {envMemoTarget && (
        <ProjectSettingsDialog
          project={envMemoTarget}
          onClose={() => setEnvMemoTarget(null)}
          onUpdated={() => { refreshProjects(); }}
        />
      )}
    </div>
  );
}

function ProjectTagsEditDialog({ project, allTags, onClose, onUpdated }: { project: Project; allTags: string[]; onClose: () => void; onUpdated: () => void }) {
  const { toast } = useToast();
  const currentTags = Array.isArray(project.tags) ? project.tags : [];
  const [tagsList, setTagsArray] = useState<string[]>(currentTags);
  const [inputTag, setInputTag] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // 入力中の文字列に部分一致する既存タグをサジェスト（追加済みのものも「追加済み」として表示）
  const trimmedInput = inputTag.trim();
  const suggestions = trimmedInput
    ? allTags
      .filter(t => t.toLowerCase().includes(trimmedInput.toLowerCase()))
      .map(t => ({ tag: t, added: tagsList.includes(t) }))
      .sort((a, b) => Number(a.added) - Number(b.added))
    : [];

  // 既存タグと完全一致するものがあれば、それを優先して適用する（重複登録を防ぐ）
  const addTag = (rawTag: string) => {
    const trimmed = rawTag.trim();
    if (!trimmed) return;
    if (tagsList.includes(trimmed)) {
      setError(`「${trimmed}」は既に追加されているタグです`);
      return;
    }
    // 大文字小文字差を吸収し、既存タグと同名なら既存の表記を採用
    const existing = allTags.find(t => t.toLowerCase() === trimmed.toLowerCase());
    setTagsArray([...tagsList, existing ?? trimmed]);
    setInputTag("");
    setError(null);
  };

  const handleAddTag = () => addTag(inputTag);

  const handleInputChange = (value: string) => {
    setInputTag(value);
    if (error) setError(null);
  };

  const handleRemoveTag = (tagToRemove: string) => {
    setTagsArray(tagsList.filter(t => t !== tagToRemove));
  };

  const handleSaveTags = async () => {
    if (saving) return;
    setSaving(true);

    // Supabase未接続時はローカルストレージにフォールバック保存
    if (!isSupabaseEnabled) {
      try {
        const storeStr = localStorage.getItem("local_project_tags_map") || "{}";
        const currentMap = JSON.parse(storeStr);
        currentMap[project.id] = tagsList;
        if (project.slug) currentMap[project.slug] = tagsList;
        localStorage.setItem("local_project_tags_map", JSON.stringify(currentMap));
        toast("タグを保存しました");
        onUpdated();
      } catch (e) {
        console.error("Failed to save project tags to localStorage", e);
        toast("タグの保存に失敗しました", "error");
      } finally {
        setSaving(false);
      }
      return;
    }

    const { error } = await supabase!.from("projects").update({ tags: tagsList }).eq("id", project.id);
    setSaving(false);
    if (error) {
      console.error("Failed to save project tags", error);
      toast("タグの保存に失敗しました", "error");
      return;
    }
    toast("タグを保存しました");
    onUpdated();
  };

  return (
    <>
      <div {...modalLayerAttrs()} onClick={onClose} style={{ ...MODAL_LAYER_POSITION, zIndex: 300, background: "rgba(10,14,12,0.30)", backdropFilter: "blur(2px)" }} />
      <div style={{ position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%, -50%)", width: "440px", background: "#FFFFFF", borderRadius: "14px", padding: "22px", zIndex: 301, boxShadow: "0 2px 8px rgba(5,150,105,0.25)", transition: "background 0.15s" }}>
        <h3 style={{ fontSize: "15px", fontWeight: 700, color: "#1A1714", marginBottom: "4px" }}>プロジェクトのタグ編集</h3>
        <p style={{ fontSize: "12px", color: "#A09790", marginBottom: "18px" }}>「{project.name}」の属性タグを設定します。</p>

        <div style={{ marginBottom: "16px" }}>
          <label style={{ display: "block", fontSize: "11px", fontWeight: 700, color: "#6B6458", marginBottom: "6px" }}>新しいタグを追加</label>
          <div style={{ display: "flex", gap: "6px", position: "relative" }}>
            <div style={{ flex: 1, position: "relative" }}>
              <input
                type="text"
                value={inputTag}
                onChange={e => handleInputChange(e.target.value)}
                onKeyDown={e => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); handleAddTag(); } }}
                placeholder="例: 重要顧客"
                style={{ width: "100%", padding: "8px 12px", fontSize: "13px", color: "#1A1714", background: "#FFFFFF", border: `1px solid ${error ? "rgba(220,38,38,0.55)" : "rgba(26,23,20,0.15)"}`, borderRadius: "8px", outline: "none" }}
              />

              {/* 既存タグのサジェスト候補 */}
              {suggestions.length > 0 && (
                <div style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, zIndex: 10, background: "#FFFFFF", borderRadius: "8px", boxShadow: "0 4px 20px rgba(26,23,20,0.10), 0 2px 6px rgba(26,23,20,0.05)", border: "1px solid rgba(26,23,20,0.06)", padding: "4px", maxHeight: "180px", overflowY: "auto" }}>
                  <div style={{ padding: "4px 8px 6px", fontSize: "10px", fontWeight: 700, color: "#B0A9A4" }}>既存のタグ</div>
                  {suggestions.map(({ tag, added }) => (
                    <button
                      key={tag}
                      type="button"
                      onMouseDown={e => { e.preventDefault(); addTag(tag); }}
                      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", width: "100%", padding: "7px 8px", fontSize: "12px", fontWeight: 600, color: added ? "#B0A9A4" : "#0284C7", textAlign: "left", background: "transparent", border: "none", borderRadius: "6px", cursor: added ? "default" : "pointer" }}
                      onMouseEnter={e => e.currentTarget.style.background = added ? "transparent" : "#F0F9FF"}
                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
                    >
                      <span>#{tag}</span>
                      {added && <span style={{ fontSize: "10px", fontWeight: 600, color: "#C9C4BB" }}>追加済み</span>}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <button
              type="button"
              onClick={handleAddTag}
              style={{ display: "flex", alignItems: "center", justifyContent: "center", width: "36px", height: "36px", background: "#059669", color: "#FFFFFF", border: "none", borderRadius: "8px", cursor: "pointer", transition: "background 0.15s", flexShrink: 0 }}
              onMouseEnter={e => e.currentTarget.style.background = "#047857"}
              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#059669"; }}
            >
              <Plus style={{ width: 18, height: 18 }} />
            </button>
          </div>

          {/* 重複追加時のバリデーションエラー */}
          {error && (
            <p style={{ marginTop: "6px", fontSize: "11px", fontWeight: 600, color: "#DC2626" }}>{error}</p>
          )}
        </div>

        <div style={{ marginBottom: "22px" }}>
          <label style={{ display: "block", fontSize: "11px", fontWeight: 700, color: "#6B6458", marginBottom: "8px" }}>設定済みのタグ ({tagsList.length})</label>
          {tagsList.length === 0 ? (
            <div style={{ padding: "16px", background: "#FAFAF8", border: "1px dashed rgba(26,23,20,0.08)", borderRadius: "8px", textAlign: "center", fontSize: "11px", color: "#B0A9A4" }}>
              タグが設定されていません。上のフォームから追加してください。
            </div>
          ) : (
            <div style={{ display: "flex", flexWrap: "wrap", gap: "6px", background: "#FAFAF8", padding: "10px", borderRadius: "8px", border: "1px solid rgba(26,23,20,0.04)" }}>
              {tagsList.map(tag => (
                <span
                  key={tag}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                    background: "#F0F9FF",
                    color: "#0284C7",
                    border: "1px solid rgba(2, 132, 199, 0.15)",
                    borderRadius: "6px",
                    padding: "3px 6px 3px 8px",
                    fontSize: "11px",
                    fontWeight: 700
                  }}
                >
                  #{tag}
                  <button
                    type="button"
                    onClick={() => handleRemoveTag(tag)}
                    style={{ background: "none", border: "none", padding: 0, cursor: "pointer", color: "#0284C7", opacity: 0.6, display: "flex", alignItems: "center" }}
                    onMouseEnter={e => e.currentTarget.style.opacity = "1"}
                    onMouseLeave={e => { (e.currentTarget as HTMLElement).style.opacity = "0.6"; }}
                  >
                    <X style={{ width: 12, height: 12 }} />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", borderTop: "1px solid rgba(26,23,20,0.06)", paddingTop: "14px" }}>
          <button type="button" onClick={onClose}
            style={{ padding: "8px 14px", fontSize: "12px", fontWeight: 600, color: "#6B6458", background: "#F4F5F6", border: "none", borderRadius: "8px", cursor: "pointer" }}>
            キャンセル
          </button>
          <button type="button" onClick={handleSaveTags} disabled={saving}
            style={{ padding: "8px 16px", fontSize: "12px", fontWeight: 600, color: "#FFFFFF", background: saving ? "#9CA3AF" : "#059669", border: "none", borderRadius: "8px", cursor: saving ? "not-allowed" : "pointer", boxShadow: "0 2px 4px rgba(5,150,105,0.2)" }}>
            変更を保存{saving && <BtnSpinner />}
          </button>
        </div>
      </div>
    </>
  );
}