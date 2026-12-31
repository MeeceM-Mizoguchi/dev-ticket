import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { Archive, ArchiveRestore, Building2, Calendar, CheckCircle2, Circle, Download, GanttChartSquare, Globe, MoreHorizontal, Pencil, Tags, Trash2, Zap } from "lucide-react";
import type { Project } from "@/app/types";
import { calcProgress, formatDate, getStatusMeta } from "@/app/lib/helpers";
import { Avatar } from "@/app/components/shared/Avatar";
import { ProgressBar } from "@/app/components/shared/ProgressBar";
import { ProjectActualHours } from "@/app/components/projects/ProjectActualHours";
import { usePlan } from "@/app/contexts/PlanContext";
import { PlanTooltip } from "@/app/components/shared/PlanTooltip";
import { formatArchivedDate } from "@/app/lib/projectArchive";
import { InlineLoading } from "@/app/components/shared/PageLoader";

export function ProjectCard({
  project, onNavigate, onOpenNewTab, onEdit, onDelete, onArchive, onUnarchive, onCategorySettings, onDownload, onEditTags, onEnvMemo, onTimeline,
  highlight = false, busyLabel = null,
}: {
  /** KAIZEN202612-069 メニューから選んだ操作（アーカイブから戻す・CSV）を待っている間の文言。「…」のボタンの横にぐるぐると出す */
  busyLabel?: string | null;
  project: Project;
  onNavigate: () => void;
  /** 作成直後などに強調表示する。画面外なら自動でスクロールして見せる */
  highlight?: boolean;
  // Mac/iPad のタブモードでのみ渡される。⌘/中/右クリック・長押しで新規タブを開く。
  // 未指定(Web/iPhone)のときは従来どおり通常クリックのみ。
  onOpenNewTab?: () => void;
  onEdit?: () => void;
  onDelete?: () => void;
  /** BRU25-012 アーカイブする（「削除」と同じ人にだけ渡す） */
  onArchive?: () => void;
  /** BRU25-012 アーカイブから戻す（「削除」と同じ人にだけ渡す） */
  onUnarchive?: () => void;
  onCategorySettings?: () => void;
  onDownload?: () => void;
  onEditTags?: () => void;
  onEnvMemo?: () => void;
  /** BRU11-020 プロジェクト推移（ガント）モーダルを開く */
  onTimeline?: () => void;
}) {
  const { plan } = usePlan();
  const lpTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const longPressedRef = useRef(false);
  const progress = calcProgress(project.done, project.inProgress, project.todo);
  const total = project.done + project.inProgress + project.todo;
  const sm = getStatusMeta(project.status);
  const dotColor = project.status === "in-progress" ? "#FB923C" : project.status === "completed" ? "#10B981" : project.status === "on-hold" ? "#F59E0B" : "#C9C4BB";

  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);
  // KAIZEN202612-121 body の直下に出したメニュー（外を押したら閉じる判定に入れる）
  const menuPopRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  // BRU25-012 アーカイブ済みのカードはグレーにし、押してもプロジェクトの中に入らない
  const archived = !!project.archivedAt;

  // 強調表示になったら、画面外でも見えるところまでスクロールする
  useEffect(() => {
    if (!highlight) return;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    cardRef.current?.scrollIntoView({ behavior: reduce ? "auto" : "smooth", block: "center" });
  }, [highlight]);

  useEffect(() => {
    if (!menuOpen) return;
    const h = (e: MouseEvent) => {
      const t = e.target as Node;
      if (menuRef.current?.contains(t) || menuPopRef.current?.contains(t)) return;
      setMenuOpen(false);
    };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [menuOpen]);

  // プロジェクトオブジェクト内のタグ情報を安全に参照
  const projectTags = Array.isArray(project.tags) ? project.tags : [];

  return (
    <div
      ref={cardRef}
      onClick={(e) => {
        if (archived) return;
        if (longPressedRef.current) { longPressedRef.current = false; return; }
        if ((e.metaKey || e.ctrlKey) && onOpenNewTab) onOpenNewTab();
        else onNavigate();
      }}
      onAuxClick={onOpenNewTab && !archived ? (e) => { if (e.button === 1) { e.preventDefault(); onOpenNewTab(); } } : undefined}
      onContextMenu={onOpenNewTab && !archived ? (e) => { e.preventDefault(); onOpenNewTab(); } : undefined}
      onTouchStart={onOpenNewTab && !archived ? () => {
        longPressedRef.current = false;
        if (lpTimer.current) clearTimeout(lpTimer.current);
        lpTimer.current = setTimeout(() => { longPressedRef.current = true; onOpenNewTab(); }, 500);
      } : undefined}
      onTouchEnd={onOpenNewTab && !archived ? () => { if (lpTimer.current) { clearTimeout(lpTimer.current); lpTimer.current = null; } } : undefined}
      onTouchMove={onOpenNewTab && !archived ? () => { if (lpTimer.current) { clearTimeout(lpTimer.current); lpTimer.current = null; } } : undefined}
      style={{
        background: archived ? "#F1F1EF" : highlight ? "#F0FDF4" : "#FFFFFF", borderRadius: 16, cursor: archived ? "default" : "pointer", transition: "all 0.2s",
        boxShadow: "0 1px 2px rgba(0,0,0,0.04), 0 4px 16px rgba(0,0,0,0.06)",
        // ホバー時のハンドラが boxShadow を直接書き換えるので、強調は outline で描く
        outline: highlight ? "3px solid #059669" : "3px solid transparent", outlineOffset: 2,
        display: "flex", flexDirection: "column",
      }}
      onMouseEnter={e => { if (archived) return; (e.currentTarget as HTMLElement).style.boxShadow = "0 8px 28px rgba(26,23,20,0.12)"; (e.currentTarget as HTMLElement).style.transform = "translateY(-3px)"; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.boxShadow = "0 1px 3px rgba(26,23,20,0.06), 0 4px 12px rgba(26,23,20,0.04)"; (e.currentTarget as HTMLElement).style.transform = "none"; }}>
      <div style={{ height: 5, background: archived ? "#C9C4BB" : `linear-gradient(90deg, ${dotColor}, ${dotColor}CC)`, borderRadius: "16px 16px 0 0" }} />

      {archived && (
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 18px", background: "#E7E6E3", fontSize: 11, fontWeight: 600, color: "#6B6458" }}>
          <Archive style={{ width: 12, height: 12, flexShrink: 0 }} />
          <span>アーカイブ済み</span>
          <span style={{ fontWeight: 500, color: "#8A847C", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {formatArchivedDate(project.archivedAt)}{project.archivedBy ? `　${project.archivedBy}` : ""}
          </span>
        </div>
      )}

      <div style={{ padding: "16px 18px 18px", flex: 1, display: "flex", flexDirection: "column" }}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 10 }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 5 }}>
              <span style={{ fontSize: 9, color: "#B0A9A4", fontFamily: "var(--font-mono)" }}>{project.id}</span>
              <span style={{ fontSize: 9, background: project.status === "in-progress" ? "#ECFDF5" : project.status === "completed" ? "#ECFDF5" : project.status === "on-hold" ? "#FFFBEB" : "#F4F5F6", color: project.status === "in-progress" ? "#059669" : project.status === "completed" ? "#059669" : project.status === "on-hold" ? "#D97706" : "#A09790", padding: "2px 7px", borderRadius: 20, fontWeight: 600 }}>{sm.label}</span>
              {project.isManualStatus && (
                <span style={{ fontSize: 9, background: "#FFFBEB", color: "#D97706", border: "1px solid rgba(217,119,6,0.25)", padding: "1px 6px", borderRadius: 20, fontWeight: 600 }}>手動</span>
              )}
            </div>
            <h3 style={{ fontSize: 14, fontWeight: 700, color: "#1A1714", fontFamily: "var(--font-heading)", lineHeight: 1.3, marginBottom: 3 }}>{project.name}</h3>
            <p style={{ fontSize: 11, color: "#B0A9A4", display: "flex", alignItems: "center", gap: 4 }}>
              <Building2 style={{ width: 10, height: 10 }} />{project.client}
            </p>
          </div>

          {busyLabel && (
            <span data-project-busy="" style={{ alignSelf: "center", fontSize: 11, color: "#6B6458", flexShrink: 0, whiteSpace: "nowrap" }}><InlineLoading label={busyLabel} size={11} /></span>
          )}
          {/* Three-dot menu */}
          <div ref={menuRef} style={{ position: "relative", flexShrink: 0 }} onClick={e => e.stopPropagation()}>
            <button onClick={() => setMenuOpen(o => !o)}
              style={{ padding: 6, borderRadius: 7, border: "none", background: menuOpen ? "#F4F5F6" : "transparent", cursor: "pointer", color: menuOpen ? "#1A1714" : "#C9C4BB", display: "flex", alignItems: "center", justifyContent: "center" }}
              onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F4F5F6"; (e.currentTarget as HTMLElement).style.color = "#1A1714"; }}
              onMouseLeave={e => { if (!menuOpen) { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#C9C4BB"; } }}>
              <MoreHorizontal style={{ width: 15, height: 15 }} />
            </button>

            {menuOpen && archived && (
              // BRU25-012 アーカイブ済みは「アーカイブから戻す」と「削除」だけ（どちらも「削除」と同じ人だけ）
              <CardMenu anchorRef={menuRef} popRef={menuPopRef}>
                {onUnarchive && (
                  <MenuItem icon={<ArchiveRestore style={{ width: 12, height: 12 }} />} label="アーカイブから戻す" onClick={() => { setMenuOpen(false); onUnarchive(); }} color="#1A1714" />
                )}
                {onDelete && (
                  <MenuItem icon={<Trash2 style={{ width: 12, height: 12 }} />} label="削除" onClick={() => { setMenuOpen(false); onDelete(); }} color="#DC2626" />
                )}
                {!onUnarchive && !onDelete && (
                  <div style={{ padding: "8px 10px", fontSize: 12, color: "#B0A9A4" }}>操作なし</div>
                )}
              </CardMenu>
            )}
            {menuOpen && !archived && (
              <CardMenu anchorRef={menuRef} popRef={menuPopRef}>
                {onEdit && (
                  <MenuItem icon={<Pencil style={{ width: 12, height: 12 }} />} label="編集" onClick={() => { setMenuOpen(false); onEdit(); }} color="#1A1714" />
                )}
                {/* 🌟 追加: タグ編集メニュー項目 */}
                {onEditTags && (
                  <MenuItem icon={<Tags style={{ width: 12, height: 12 }} />} label="タグ編集" onClick={() => { setMenuOpen(false); onEditTags(); }} color="#0284C7" />
                )}
                {onCategorySettings && (
                  <MenuItem icon={<Tags style={{ width: 12, height: 12 }} />} label="分類設定" onClick={() => { setMenuOpen(false); onCategorySettings(); }} color="#4B5563" />
                )}
                {onEnvMemo && (
                  <MenuItem icon={<Globe style={{ width: 12, height: 12 }} />} label="設定" onClick={() => { setMenuOpen(false); onEnvMemo(); }} color="#0284C7" />
                )}
                {/* 🌟 BRU11-020: プロジェクト推移（ガント）。閲覧のみなので権限ガードなし */}
                {onTimeline && (
                  <MenuItem icon={<GanttChartSquare style={{ width: 12, height: 12 }} />} label="プロジェクト推移" onClick={() => { setMenuOpen(false); onTimeline(); }} color="#7C3AED" />
                )}
                {onDownload && (
                  <MenuItem
                    icon={<Download style={{ width: 12, height: 12 }} />}
                    label="CSVダウンロード"
                    onClick={() => { if (!plan.featureCsvExport) return; setMenuOpen(false); onDownload(); }}
                    color={plan.featureCsvExport ? "#059669" : "#9CA3AF"}
                    disabled={!plan.featureCsvExport}
                    tooltip={!plan.featureCsvExport ? "現在のプランではご利用できません" : undefined}
                    tooltipPlacement="top"
                  />
                )}
                {/* BRU25-012 「削除」のすぐ上に「アーカイブ」 */}
                {onArchive && (
                  <MenuItem icon={<Archive style={{ width: 12, height: 12 }} />} label="アーカイブ" onClick={() => { setMenuOpen(false); onArchive(); }} color="#4B5563" />
                )}
                {onDelete && (
                  <MenuItem icon={<Trash2 style={{ width: 12, height: 12 }} />} label="削除" onClick={() => { setMenuOpen(false); onDelete(); }} color="#DC2626" />
                )}
                {!onEdit && !onDelete && !onArchive && !onCategorySettings && !onDownload && !onEditTags && !onEnvMemo && !onTimeline && (
                  <div style={{ padding: "8px 10px", fontSize: 12, color: "#B0A9A4" }}>操作なし</div>
                )}
              </CardMenu>
            )}
          </div>
        </div>

        {project.description && (
          <p style={{ fontSize: 11, color: "#A09790", lineHeight: 1.6, marginBottom: 14, display: "-webkit-box", WebkitLineClamp: 2, WebkitBoxOrient: "vertical" as const, overflow: "hidden" }}>{project.description}</p>
        )}
        <div style={{ marginBottom: 14, flex: 1 }}>
          <div style={{ display: "flex", justifyContent: "space-between", marginBottom: 6 }}>
            <span style={{ fontSize: 10, color: "#B0A9A4", fontWeight: 600 }}>進捗</span>
            <span style={{ fontSize: 11, fontFamily: "var(--font-mono)", fontWeight: 700, color: "#3D3732" }}>{progress}%</span>
          </div>
          <ProgressBar value={progress} />
          <div style={{ display: "flex", gap: 12, marginTop: 8 }}>
            <span style={{ fontSize: 10, color: "#059669", fontFamily: "var(--font-mono)", display: "flex", alignItems: "center", gap: 4 }}><CheckCircle2 style={{ width: 10, height: 10 }} />{project.done}</span>
            <span style={{ fontSize: 10, color: "#D97706", fontFamily: "var(--font-mono)", display: "flex", alignItems: "center", gap: 4 }}><Zap style={{ width: 10, height: 10 }} />{project.inProgress}</span>
            <span style={{ fontSize: 10, color: "#C9C4BB", fontFamily: "var(--font-mono)", display: "flex", alignItems: "center", gap: 4 }}><Circle style={{ width: 10, height: 10 }} />{project.todo}</span>
            <span style={{ fontSize: 10, color: "#C9C4BB", fontFamily: "var(--font-mono)", marginLeft: "auto" }}>{total}件</span>
          </div>
          {plan.featureActualMonitor && (
            <div style={{ marginTop: 8 }}>
              <ProjectActualHours projectId={project.id} />
            </div>
          )}
        </div>

        {/* フッター外枠ブロック */}
        <div style={{ display: "flex", flexDirection: "column", gap: 8, paddingTop: 12, borderTop: "1px solid rgba(26,23,20,0.05)" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
            <span style={{ fontSize: 10, color: "#B0A9A4", fontFamily: "var(--font-mono)", display: "flex", alignItems: "center", gap: 4 }}>
              <Calendar style={{ width: 10, height: 10 }} />{formatDate(project.startDate)} – {formatDate(project.endDate)}
            </span>
            {/* Member avatar group */}
            <div style={{ display: "flex", alignItems: "center" }}>
              {project.members.slice(0, 4).map((name, i) => (
                <div key={name} style={{ marginLeft: i === 0 ? 0 : -8, border: "2px solid #fff", borderRadius: "50%", zIndex: 4 - i }}>
                  <Avatar name={name} size="xs" />
                </div>
              ))}
              {project.members.length > 4 && (
                <div style={{ marginLeft: -8, width: 24, height: 24, borderRadius: "50%", background: "#F4F5F6", border: "2px solid #fff", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 9, fontWeight: 700, color: "#6B6458" }}>
                  +{project.members.length - 4}
                </div>
              )}
            </div>
          </div>

          {/* 期間とアバター表示の完全に真下に同一枠線内パーツとしてカスタムタグを描画 */}
          {projectTags.length > 0 && (
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4, marginTop: 4 }}>
              {projectTags.map((tag: string, idx: number) => (
                <span
                  key={idx}
                  style={{
                    background: "#F0F9FF",
                    color: "#0284C7",
                    border: "1px solid rgba(2, 132, 199, 0.15)",
                    borderRadius: "6px",
                    padding: "2px 7px",
                    fontSize: "10px",
                    fontWeight: 700,
                    letterSpacing: "0.01em"
                  }}
                >
                  #{tag}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

// KAIZEN202612-121 「…」のメニューの枠。
// カードの中に position: absolute で置くと、いちばん下のカードではページの下にはみ出してスクロールが出る。
// カードはホバーで transform（translateY）が付き、その中では position: fixed が画面基準にならないので、
// body の直下に出して「…」の位置から置く。下に入らなければ上に開く。置き場所の決め方は requests/AnchoredMenu と同じ。
// AnchoredMenu は幅が固定で overflow: hidden（CSVダウンロードの吹き出しが切れる）のため、見た目は今のメニューのままにする。
// 重なりは、モーダルより上、トースト（9999）より下。
const MENU_GAP = 4;
const MENU_MARGIN = 8;
const MENU_Z = 9000;

function CardMenu({ anchorRef, popRef, children }: {
  anchorRef: RefObject<HTMLDivElement | null>;
  popRef: RefObject<HTMLDivElement | null>;
  children: ReactNode;
}) {
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);

  const placeRef = useRef(() => {});
  placeRef.current = () => {
    const anchor = anchorRef.current, menu = popRef.current;
    if (!anchor || !menu) return;
    const r = anchor.getBoundingClientRect();
    const h = menu.offsetHeight, w = menu.offsetWidth;
    const below = window.innerHeight - r.bottom - MENU_GAP - MENU_MARGIN;
    const above = r.top - MENU_GAP - MENU_MARGIN;
    const down = h <= below || below >= above;
    const top = down ? r.bottom + MENU_GAP : Math.max(MENU_MARGIN, r.top - MENU_GAP - h);
    // 右端は「…」の右端にそろえる
    const left = Math.max(MENU_MARGIN, Math.min(r.right - w, window.innerWidth - w - MENU_MARGIN));
    setPos(cur => cur && cur.top === top && cur.left === left ? cur : { top, left });
  };
  // 項目の数が変わる・カードが浮く（ホバー）などで「…」が動くので、描くたびに置き直す
  useLayoutEffect(() => { placeRef.current(); });

  useEffect(() => {
    const place = () => placeRef.current();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    // カードがホバーで浮く動き（transition）の途中で置くと、動き終わったあとに「…」から離れるので置き直す
    window.addEventListener("transitionend", place, true);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      window.removeEventListener("transitionend", place, true);
    };
  }, []);

  // React のイベントはポータル越しでもカードへ伝わる。項目を押してもプロジェクトの中に入らないよう止める
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  return createPortal(
    <div ref={popRef}
      onClick={stop} onMouseDown={stop} onPointerDown={stop} onAuxClick={stop} onContextMenu={stop}
      onTouchStart={stop} onTouchEnd={stop} onTouchMove={stop}
      style={{
        position: "fixed", top: pos?.top ?? 0, left: pos?.left ?? 0, visibility: pos ? "visible" : "hidden", zIndex: MENU_Z,
        background: "#FFF", borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.12), 0 2px 6px rgba(0,0,0,0.06)", border: "1px solid rgba(26,23,20,0.09)", padding: "4px", minWidth: 170,
      }}>
      {children}
    </div>,
    document.body,
  );
}

function MenuItem({ icon, label, onClick, color, disabled, tooltip, tooltipPlacement }: { icon: React.ReactNode; label: string; onClick: () => void; color: string; disabled?: boolean; tooltip?: string; tooltipPlacement?: "top" | "bottom" | "bottom-left" | "bottom-right" }) {
  return (
    <PlanTooltip text={tooltip ?? ""} active={!!tooltip} placement={tooltipPlacement ?? "bottom-left"}>
      <button onClick={onClick}
        style={{ width: "100%", display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", background: "transparent", border: "none", borderRadius: 7, cursor: disabled ? "not-allowed" : "pointer", fontSize: 12, fontWeight: 500, color, textAlign: "left" as const, transition: "background 0.1s", whiteSpace: "nowrap" as const, opacity: disabled ? 0.5 : 1 }}
        onMouseEnter={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = color === "#DC2626" ? "#FEF2F2" : "#F4F5F6"; }}
        onMouseLeave={e => { if (!disabled) (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
        {icon}{label}
      </button>
    </PlanTooltip>
  );
}