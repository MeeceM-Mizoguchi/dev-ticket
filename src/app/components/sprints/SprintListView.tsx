import { useState, useMemo, useEffect, useLayoutEffect, useRef } from "react";
import { ChevronDown, ChevronRight, Trash2, Plus, Pencil, GitBranch, X, FolderKanban, Save, Download } from "lucide-react";
import type { Sprint, SprintTicket, SortCol } from "@/app/types";
import { acceptStatusLabel } from "@/app/lib/acceptEnv";
import { formatDate, getSprintStatusMeta, sprintProgress, TICKET_STATUSES, getTicketStatusMeta, ticketStatusLabel, computeSprintStatus, sprintHasPending, htmlToText, calcTicketActualHours, formatPersonDays } from "@/app/lib/helpers";
import { SelBox } from "@/app/components/sprints/SelBox";
import { useBulkTicketActions } from "@/app/components/sprints/useBulkTicketActions";
import { Avatar } from "@/app/components/shared/Avatar";
import { ProgressBar } from "@/app/components/shared/ProgressBar";
import { SprintActualHours } from "@/app/components/sprints/SprintActualHours";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { MyFilterModal, addMyFilter, SaveFilterDialog, checkDuplicateFilter } from "@/app/components/sprints/MyFilterModal";
import { useAuth } from "@/app/contexts/AuthContext";
import { usePlan } from "@/app/contexts/PlanContext";
import { PlanTooltip } from "@/app/components/shared/PlanTooltip";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { useInteractiveTip } from "@/app/components/shared/HoverTip";
import { downloadSprintCsv } from "@/app/lib/csvExport";
import { useAlert } from "@/app/contexts/AlertContext";
import { CreateTicketMenu, useCreateTicketMenu, buildCreateTicketDisabled, type BulkCreateMode } from "@/app/components/sprints/CreateTicketMenu";
import { needsPrLink, prLinkAlertTitle } from "@/app/lib/prLinkAlert";
import { PrMissingChip } from "@/app/components/github/PrMissingChip";
import { OperationCheckChip, needsOperationCheck, waitsForAcceptance } from "@/app/components/tickets/OperationCheckChip";
import { AiImplementingChip, isAiImplementing } from "@/app/components/tickets/AiImplementingChip";
// 列見出し（並び替え＋値のチェックボックス）はチケット一覧検索と共通
import { ColumnFilter } from "@/app/components/shared/ColumnFilter";
import { TicketAssigneeCell } from "@/app/components/tickets/TicketAssigneeCell";
import { useAssigneeHistory } from "@/app/hooks/useAssigneeHistory";
import { useUnackedCommentCounts } from "@/app/lib/commentAck";
import { UnackedCommentChip } from "@/app/components/tickets/UnackedCommentChip";

// 🌟 今日の日付（YYYY-MM-DD）を取得するヘルパー
function getTodayString(): string {
  const d = new Date();
  const year = d.getFullYear();
  const month = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

// 🌟 期限日当日以降かつ未完了（Done/Closed/Released/取下以外）か判定する関数
function isOverdueOrToday(dueDate?: string, status?: string): boolean {
  if (!dueDate || !dueDate.trim()) return false;
  if (status === "closed" || status === "done" || status === "released" || status === "withdrawn") {
    return false;
  }
  const today = getTodayString();
  const targetDate = dueDate.slice(0, 10);
  return today >= targetDate;
}

const getClosedDateFromMonitor = (ticket: any): string => {
  if (!ticket) return "";
  const logs = ticket.monitorLogs || ticket.monitor_logs || ticket.ticket_monitor_logs || ticket.actualLogs || [];

  if (Array.isArray(logs) && logs.length > 0) {
    const closedLog = [...logs]
      .reverse()
      .find((log: any) => log && (
        log.process === "リリース" || log.process === "クローズ" ||
        log.status === "リリース" || log.status === "クローズ" ||
        log.phase === "リリース" || log.phase === "クローズ"
      ));

    if (closedLog) {
      return closedLog.completed_at || closedLog.completedAt || closedLog.created_at || closedLog.createdAt || closedLog.date || "";
    }
  }
  return ticket.releasedAt || ticket.released_at || ticket.closedAt || ticket.closed_at || "";
};

const formatClosedMMDD = (isoString: string) => {
  if (!isoString) return "";
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return isoString.slice(0, 5);
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${mm}/${dd}`;
};

const BASE_CATEGORY_MAP: Record<string, string> = {
  "CAT-1780106163889": "バグ",
  "CAT-1780106169442": "仕様確認",
  "CAT-1780106176626": "要望",
  "CAT-1780241120059": "改善",
  "CAT-1780293371590": "新規機能開発"
};

const LOCAL_STORAGE_KEY = "sprint_accordion_states";

// KAIZEN202612-020 スプリントの帯に置く、ボタン1つの絞り込み。
// always が false のものは、当てはまる親チケットがあるとき・押している間だけ出す
type QuickFilterKey = "notClosed" | "notOnHold" | "notWithdrawn" | "unacked" | "accept" | "opCheck" | "aiImpl";
const QUICK_FILTERS: Array<{ key: QuickFilterKey; label: string; always: boolean }> = [
  { key: "notClosed", label: "クローズ以外", always: true },
  { key: "notOnHold", label: "保留以外", always: true },
  { key: "notWithdrawn", label: "取下以外", always: true },
  { key: "unacked", label: "未確認", always: false },
  // KAIZEN202612-094 ステータスの「受入待ち」（環境ごとには、ステータスの列の絞り込みで絞る）。
  // 「動作確認待ち」は、クローズ後の動作確認の印（KAIZEN202612-017）だけ
  { key: "accept", label: "受入待ち", always: false },
  { key: "opCheck", label: "動作確認待ち", always: false },
  { key: "aiImpl", label: "AI実装中", always: false },
];

// KAIZEN202612-099 表の列の幅（px）
const SEL_COL_W = 28;     // チェックボックス
const ARROW_COL_W = 20;   // 子チケットの展開の矢印（押せる所は 20×20px）
const CLOSED_COL_W = 68;  // クローズ日（見出しの「クローズ日」と並び替えの印が収まる幅）
const TAIL_COL_W = 52;    // 見出しの右端（「フィルタ全解除」「保存」の 22px のボタン2つ）
const TITLE_MIN_W = 160;  // チケット名に残す最低の幅

// KAIZEN202612-099 表の No の列には、WBS番号からスプリントの識別子を外した番号だけを出す（KAIZEN202612-098 → 098、子は 098-3）。
// 頭がそのスプリントの識別子と違う番号（移動してきたチケットなど）は、取り違えないよう全文を出す。
// チケット詳細・チケット検索などほかの画面は、今のまま「識別子-番号」で出す
function ticketNoLabel(wbs: string, identifier?: string | null): string {
  if (!identifier) return wbs;
  const head = `${identifier}-`;
  return wbs.startsWith(head) && wbs.length > head.length ? wbs.slice(head.length) : wbs;
}

// No の列の幅は、その表でいちばん長い番号に合わせる（子チケットを閉じていても、開いたときに幅が変わらないよう子も数える）。
// 等幅の 10px の文字を 1字 6.4px とし、右に出る「!」（工数未入力・PR未紐付け）の分を足す。見出しの「NO」と印が入る 40px を下限にする
function noColumnWidth(sprint: Sprint): number {
  let maxLen = 0;
  for (const t of sprint.tickets) maxLen = Math.max(maxLen, ticketNoLabel(t.wbs, sprint.identifier).length);
  return Math.max(40, Math.ceil(maxLen * 6.4) + 14);
}

// KAIZEN202612-100 帯の絞り込みボタンの押した状態を、ブラウザに保存する（開閉の状態 sprint_accordion_states と同じ書き方）。
// 値は「スプリントID → 押したボタンのキーの配列」。列のフィルタ・Myフィルタの保存には混ぜない（KAIZEN202612-020）
const QUICK_FILTER_STORAGE_KEY = "sprint_quick_filters";
const QUICK_FILTER_KEYS = new Set<string>(QUICK_FILTERS.map(f => f.key));

function readQuickFilterStore(): Record<string, unknown> {
  try {
    const saved = localStorage.getItem(QUICK_FILTER_STORAGE_KEY);
    const parsed: unknown = saved ? JSON.parse(saved) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as Record<string, unknown> : {};
  } catch (e) {
    // 壊れた値（JSON でない文字など）は無いものとして扱う
    return {};
  }
}

// 画面を出す前（state の初期値）に読む。知らないキー・配列でない値は捨てる
function loadQuickFilters(): Record<string, Set<QuickFilterKey>> {
  const result: Record<string, Set<QuickFilterKey>> = {};
  for (const [sprintId, keys] of Object.entries(readQuickFilterStore())) {
    if (!Array.isArray(keys)) continue;
    const set = new Set<QuickFilterKey>(keys.filter((k): k is QuickFilterKey => typeof k === "string" && QUICK_FILTER_KEYS.has(k)));
    if (set.size > 0) result[sprintId] = set;
  }
  return result;
}

// 押す・外すたびに、そのスプリントの分だけ書き換える。全部外したスプリントは保存から消す
function saveQuickFilters(sprintId: string, keys: Set<QuickFilterKey>) {
  try {
    const store = readQuickFilterStore();
    if (keys.size > 0) store[sprintId] = Array.from(keys);
    else delete store[sprintId];
    localStorage.setItem(QUICK_FILTER_STORAGE_KEY, JSON.stringify(store));
  } catch (e) { }
}

function SkeletonBlock({ w, h, radius }: { w: number | string; h: number; radius?: number }) {
  return <div className="skeleton-shimmer" style={{ width: w, height: h, borderRadius: radius ?? 6, flexShrink: 0 }} />;
}

function SkeletonSprintCard({ index }: { index: number }) {
  const widths = [160, 200, 140];
  const titleW = widths[index % widths.length];
  return (
    <div style={{ borderRadius: 12, border: "1px solid rgba(26,23,20,0.08)", boxShadow: "0 1px 2px rgba(0,0,0,0.04)", overflow: "hidden", animationDelay: `${index * 0.12}s` }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "14px 16px", background: "#F9F8F6" }}>
        <SkeletonBlock w={13} h={13} radius={3} />
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 8 }}>
            <SkeletonBlock w={titleW} h={15} />
            <SkeletonBlock w={50} h={18} radius={20} />
          </div>
          <SkeletonBlock w="55%" h={4} radius={4} />
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 18, flexShrink: 0, marginLeft: 16 }}>
          {[36, 36, 44, 52].map((w, i) => (
            <div key={i} style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 5 }}>
              <SkeletonBlock w={w} h={18} />
              <SkeletonBlock w={24} h={10} />
            </div>
          ))}
          <SkeletonBlock w={110} h={12} radius={6} />
          <SkeletonBlock w={72} h={28} radius={7} />
          <SkeletonBlock w={58} h={28} radius={7} />
          <SkeletonBlock w={90} h={28} radius={7} />
        </div>
      </div>
    </div>
  );
}

/** KAIZEN2611-028 見出し行のツールチップの中身。空の項目は「未設定」 */
function SprintInfoTip({ sprint }: { sprint: Sprint }) {
  const fullDate = (d: string) => (d ? d.replace(/-/g, "/") : "");
  const status = getSprintStatusMeta(computeSprintStatus(sprint)).label;
  const rows: Array<[string, string]> = [
    ["スプリント名", sprint.name],
    ["識別子", sprint.identifier],
    ["ゴール", sprint.goal],
    ["開始日", fullDate(sprint.startDate)],
    ["終了日", fullDate(sprint.endDate)],
    ["ステータス", `${status}（${sprint.isManualStatus ? "手動で設定" : "自動で設定"}）`],
  ];
  return (
    <div style={{ display: "grid", gridTemplateColumns: "auto 1fr", columnGap: 12, rowGap: 3, minWidth: 220 }}>
      {rows.map(([label, value]) => {
        const empty = !value?.trim();
        return (
          <div key={label} style={{ display: "contents" }}>
            <span style={{ color: "rgba(255,255,255,0.55)", fontWeight: 500, whiteSpace: "nowrap" }}>{label}</span>
            <span style={{ color: empty ? "rgba(255,255,255,0.45)" : "#fff" }}>{empty ? "未設定" : value}</span>
          </div>
        );
      })}
    </div>
  );
}

export function SprintListView({ sprints, loading, onDeleteSprint, onEditSprint, onSelectTicket, onCreateTicket, onBulkCreate, onApiIntegration, targetTicketWbs, targetSprintId, highlightWbsList, onMoved, stickyTop, onUpdated, projectMembers, projectSlug, projectName, prLinkedTicketIds = null, canAiImplement = false }: {
  sprints: Sprint[];
  loading?: boolean;
  onDeleteSprint?: (s: Sprint) => void;
  onEditSprint?: (s: Sprint) => void;
  onSelectTicket?: (t: SprintTicket) => void;
  onCreateTicket?: (sprintId: string) => void;
  onBulkCreate?: (sprintId: string, mode: BulkCreateMode) => void;
  /** 「新規チケット」メニューの「API連携」。未指定なら項目自体を出さない */
  onApiIntegration?: (sprintId: string) => void;
  targetTicketWbs?: string;
  targetSprintId?: string | null;
  /** 一括作成・スプリント移動の直後に強調表示するWBS（複数） */
  highlightWbsList?: string[];
  /** 🌟 BRU10-077: 一括スプリント移動の完了時。移動後のWBS（採番し直し後）を親へ渡す */
  onMoved?: (movedWbs: string[], targetSprintId: string) => void;
  stickyTop?: number;
  onUpdated?: () => void | Promise<void>;
  projectMembers?: string[];
  projectSlug?: string;
  /** エクスポートの見出し・ファイル名に使う。未指定なら projectSlug を使う */
  projectName?: string;
  /**
   * PRが紐付いているチケットIDの集合。「リリース待ち以降なのにPRが無い」行を赤くするために使う。
   * null（未取得・リポジトリ未紐付け）のときはアラートを出さない
   */
  prLinkedTicketIds?: Set<string> | null;
  /** 一括操作の「AIで実装」を出すか（チケット詳細の「AIで実装」と同じく、編集権限のある人だけ） */
  canAiImplement?: boolean;
}) {
  const { userId, userOrgId, userRole, userName } = useAuth();
  const { plan } = usePlan();
  const { showAlert } = useAlert();

  // 「新規チケット」メニューで使えない項目の理由。4ビューで同じルールを使う
  const createDisabled = buildCreateTicketDisabled({
    featureBulkCreate: plan.featureBulkCreate,
    canManageApiKeys: userRole === "admin" || userRole === "owner",
  });

  // 担当を引き継いだチケットは、担当者セルに関わった人を全員（A / B / C）出す。
  // 引継ぎが無いチケットは Map に入らないので、セル側が今までどおり assignee だけを出す
  const allTicketIds = useMemo(() => sprints.flatMap(sp => sp.tickets.map(t => t.id)), [sprints]);
  const assigneeHistory = useAssigneeHistory(allTicketIds);
  // 未確認のコメントの件数（BRU25-002）。一覧の定期更新（sprints が変わる）ときも取り直す
  // ログイン中の人宛てのコメントだけを数える（BRU25-010）
  const unackedCounts = useUnackedCommentCounts(allTicketIds, sprints, userName);

  const [filterCounts, setFilterCounts] = useState<Record<string, number>>({});
  const refreshFilterCount = (sprintId: string) => {
    if (!isSupabaseEnabled || !userId || !sprintId) return;
    supabase!.from("my_filters").select("*", { count: "exact", head: true })
      .eq("sprint_id", sprintId).eq("member_id", userId)
      .then(({ count }) => { setFilterCounts(prev => ({ ...prev, [sprintId]: count ?? 0 })); });
  };

  const [saveFilterTarget, setSaveFilterTarget] = useState<{
    sprintId: string;
    serializedFilters: Record<string, string[]>;
    sortCol: string;
    sortDir: "asc" | "desc";
  } | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);

  const [highlightedTicketIds, setHighlightedTicketIds] = useState<Set<string>>(new Set());

  const createMenu = useCreateTicketMenu();
  // KAIZEN2611-028 見出し行に乗せたときの、スプリントの全項目（文字を選択してコピーできる）
  const sprintTip = useInteractiveTip<string>();
  // 一括作成の直後に強調表示するWBS。毎レンダーで作り直さないよう memo 化する（点滅防止）
  const bulkHighlight = useMemo(() => new Set(highlightWbsList ?? []), [highlightWbsList]);

  useEffect(() => {
    if (!isSupabaseEnabled || !userId || sprints.length === 0) return;
    sprints.forEach(s => {
      supabase!.from("my_filters").select("*", { count: "exact", head: true })
        .eq("sprint_id", s.id).eq("member_id", userId)
        .then(({ count }) => { setFilterCounts(prev => ({ ...prev, [s.id]: count ?? 0 })); });
    });
  }, [sprints, userId]);

  const [expanded, setExpanded] = useState<Set<string>>(() => {
    let savedStates: Record<string, boolean> = {};
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (saved) savedStates = JSON.parse(saved);
    } catch (e) { }

    const initial = new Set<string>();
    sprints.forEach(s => {
      if (savedStates[s.id] !== false) {
        initial.add(s.id);
      }
    });
    return initial;
  });

  useEffect(() => {
    let savedStates: Record<string, boolean> = {};
    try {
      const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
      if (saved) savedStates = JSON.parse(saved);
    } catch (e) { }

    setExpanded(prev => {
      const next = new Set(prev);
      sprints.forEach(s => {
        if (savedStates[s.id] === false) {
          next.delete(s.id);
        } else {
          next.add(s.id);
        }
      });
      return next;
    });
  }, [sprints.map(s => s.id).join(",")]);

  // BRU20-020 開くのは「強調対象が変わったとき」の1回だけ。
  // 詳細を閉じたあとの強調は次の操作まで残るため、毎回開くと、スプリントの削除や
  // 定期更新で一覧が変わるたびに、利用者が閉じたスプリントまで開き直してしまう。
  const expandedForWbs = useRef<string | null>(null);
  useEffect(() => {
    if (!targetTicketWbs) { expandedForWbs.current = null; return; }
    if (expandedForWbs.current === targetTicketWbs) return;
    const sprint = sprints.find(s => s.tickets.some(t => t.wbs === targetTicketWbs));
    if (sprint) {
      expandedForWbs.current = targetTicketWbs;
      setExpanded(prev => {
        const n = new Set(prev);
        if (!n.has(sprint.id)) {
          n.add(sprint.id);
          try {
            const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
            const savedStates = saved ? JSON.parse(saved) : {};
            savedStates[sprint.id] = true;
            localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(savedStates));
          } catch (e) { }
        }
        return n;
      });
    }
  }, [targetTicketWbs, sprints]);

  const scrolledForWbs = useRef<string | null>(null);
  useEffect(() => {
    if (!targetTicketWbs) { scrolledForWbs.current = null; return; }
    if (scrolledForWbs.current === targetTicketWbs) return;
    const el = document.querySelector(`[data-wbs="${targetTicketWbs}"]`);
    if (!el) return;
    scrolledForWbs.current = targetTicketWbs;
    requestAnimationFrame(() => {
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    });
  }, [targetTicketWbs, expanded]);

  const scrolledForSprint = useRef<string | null>(null);
  const [flashSprintId, setFlashSprintId] = useState<string | null>(null);
  useEffect(() => {
    if (!targetSprintId) { scrolledForSprint.current = null; return; }
    if (scrolledForSprint.current === targetSprintId) return;
    const el = document.querySelector(`[data-sprint-id="${targetSprintId}"]`);
    if (!el) return;
    scrolledForSprint.current = targetSprintId;
    requestAnimationFrame(() => { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); });
    setFlashSprintId(targetSprintId);
    const t = setTimeout(() => setFlashSprintId(null), 2500);
    return () => clearTimeout(t);
  }, [targetSprintId, sprints]);

  const [expandedTickets, setExpandedTickets] = useState<Set<string>>(new Set());

  // 一括作成の直後: 対象スプリントと、強調対象の子を持つ親を開いてから先頭のチケットへスクロールする
  const scrolledForBulk = useRef<string | null>(null);
  useEffect(() => {
    const first = highlightWbsList?.[0];
    if (!first) { scrolledForBulk.current = null; return; }

    const sprint = sprints.find(s => s.tickets.some(t => bulkHighlight.has(t.wbs)));
    if (!sprint) return;

    setExpanded(prev => (prev.has(sprint.id) ? prev : new Set(prev).add(sprint.id)));
    const parentIds = sprint.tickets
      .filter(t => t.parentId && bulkHighlight.has(t.wbs))
      .map(t => t.parentId!);
    if (parentIds.length > 0) {
      setExpandedTickets(prev => {
        if (parentIds.every(id => prev.has(id))) return prev;
        const next = new Set(prev);
        parentIds.forEach(id => next.add(id));
        return next;
      });
    }

    if (scrolledForBulk.current === first) return;
    const el = document.querySelector(`[data-wbs="${first}"]`);
    if (!el) return;
    scrolledForBulk.current = first;
    requestAnimationFrame(() => { el.scrollIntoView({ behavior: "smooth", block: "center" }); });
  }, [highlightWbsList, bulkHighlight, sprints, expanded, expandedTickets]);

  const [sprintSorts, setSprintSorts] = useState<Record<string, { col: SortCol | "closedDate" | ""; dir: "asc" | "desc" }>>({});
  const [sprintFilters, setSprintFilters] = useState<Record<string, Record<string, Set<string>>>>({});
  // KAIZEN202612-020 帯のボタンの絞り込み。Myフィルタ（sprintFilters を保存する）に内部のキーが
  // 混ざらないよう、列のフィルタとは別に持つ。スプリントごとに独立
  // KAIZEN202612-100 保存した押した状態を初期値で当てる（表示のあとで切り替えると一覧がちらつくため）
  const [sprintQuickFilters, setSprintQuickFilters] = useState<Record<string, Set<QuickFilterKey>>>(loadQuickFilters);
  const [openCol, setOpenCol] = useState<string>("");

  // KAIZEN202612-021 絞り込み・開閉で表が短くなると画面が上へ流れ、操作したスプリントが見えなくなる。
  // 利用者が操作したスプリントだけを覚えておき、描画の直前に、その頭（帯）が固定の見出しより上に
  // 隠れていれば、見出しのすぐ下に来るようスクロールを戻す。自動の開閉（画面を開いたときなど）は対象外
  const scrollAnchorRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const id = scrollAnchorRef.current;
    if (!id) return;
    scrollAnchorRef.current = null;
    const el = document.querySelector<HTMLElement>(`[data-sprint-id="${id}"]`);
    if (!el) return;
    // スクロールしているのが window か途中の要素かは画面の作りで変わるので、親をたどって探す
    let scroller: HTMLElement | null = el.parentElement;
    while (scroller && scroller !== document.body && scroller !== document.documentElement) {
      const oy = getComputedStyle(scroller).overflowY;
      if (oy === "auto" || oy === "scroll") break;
      scroller = scroller.parentElement;
    }
    const isWindow = !scroller || scroller === document.body || scroller === document.documentElement;
    const viewTop = isWindow ? 0 : scroller!.getBoundingClientRect().top;
    const limit = viewTop + (stickyTop ?? 0);
    const diff = limit - el.getBoundingClientRect().top;
    if (diff <= 0) return; // 頭が見えているときは動かさない
    if (isWindow) window.scrollBy(0, -diff);
    else scroller!.scrollTop -= diff;
  });

  const [myFilterSprintId, setMyFilterSprintId] = useState<string | null>(null);

  const [dbCategories, setDbCategories] = useState<Array<{ id: string; projectId: string; name: string }>>([]);

  useEffect(() => {
    if (!isSupabaseEnabled) return;
    supabase!
      .from("ticket_categories")
      .select("*")
      .then(({ data }) => {
        if (data) setDbCategories(data);
      })
      .catch((err) => console.error("Failed to load category master:", err));
  }, [sprints]);

  const toggle = (id: string) => {
    scrollAnchorRef.current = id;
    setExpanded(prev => {
      const n = new Set(prev);
      const willBeOpen = !n.has(id);

      if (willBeOpen) {
        n.add(id);
      } else {
        n.delete(id);
      }

      try {
        const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
        const savedStates = saved ? JSON.parse(saved) : {};
        savedStates[id] = willBeOpen;
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(savedStates));
      } catch (e) { }

      return n;
    });
  };

  const unifiedCategoryMap = useMemo(() => {
    const registry = { ...BASE_CATEGORY_MAP };
    dbCategories.forEach(c => {
      if (c.id && c.name) {
        registry[c.id] = c.name;
      }
    });
    sprints.flatMap(s => s.tickets).forEach(t => {
      const id = t.categoryId || "";
      const name = (t as any).categoryName || (t as any).category?.name;
      if (id && name && !name.startsWith("CAT-") && !registry[id]) {
        registry[id] = name;
      }
    });
    return registry;
  }, [dbCategories, sprints]);

  const getCategoryLabel = (ticket: SprintTicket): string => {
    const id = ticket.categoryId || "";
    if (unifiedCategoryMap[id]) return unifiedCategoryMap[id];

    const rawName = (ticket as any).categoryName || (ticket as any).category?.name || "";
    if (rawName && !rawName.startsWith("CAT-")) return rawName;
    if (rawName && unifiedCategoryMap[rawName]) return unifiedCategoryMap[rawName];

    return "分類なし";
  };

  const dynamicCategoryColumnWidth = useMemo(() => {
    let maxChars = 4;

    dbCategories.forEach(c => {
      if (c.name && c.name.length > maxChars) maxChars = c.name.length;
    });
    sprints.flatMap(s => s.tickets).forEach(t => {
      const label = getCategoryLabel(t);
      if (label && label.length > maxChars) maxChars = label.length;
    });

    const computedPx = Math.ceil(maxChars * 13.5) + 26;
    return Math.max(80, Math.min(180, computedPx));
  }, [dbCategories, sprints]);

  // 担当者列は既定 110px だが、引継ぎがあると「A / B / C」と横に伸びる。
  // 固定のままだと常に省略表示になって誰に渡ったのか読めないので、分類列と同じく中身に合わせる。
  // 上限を切っているのは、担当が何度も替わったチケット1件のせいで表全体が崩れるのを防ぐため
  //（あふれたぶんはセル側の省略＋ホバーで全文が読める）。
  const dynamicAssigneeColumnWidth = useMemo(() => {
    let maxChars = 6;
    for (const t of sprints.flatMap(sp => sp.tickets)) {
      const names = assigneeHistory.get(t.id);
      const label = names && names.length > 1 ? names.join(" / ") : (t.assignee || "");
      if (label.length > maxChars) maxChars = label.length;
    }
    // 全角想定の文字幅＋アバター(24px)とすき間
    // KAIZEN202612-099 上限は 180px（260px だと、ノートPCでチケット名の列が残らない）
    return Math.max(110, Math.min(180, Math.ceil(maxChars * 11) + 34));
  }, [sprints, assigneeHistory]);

  // KAIZEN202612-099 表の幅を測り、列の幅を px で決める（狭い画面で縮める順番を決めるため。測る前は CSS の minmax で並べる）
  const listRef = useRef<HTMLDivElement>(null);
  const [listW, setListW] = useState(0);
  useLayoutEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const update = () => setListW(el.clientWidth);
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [loading, sprints.length === 0]);

  const getColOptions = (currentSprint: Sprint, col: string): Array<{ value: string; label: string }> => {
    const sprintTickets = currentSprint.tickets || [];

    switch (col) {
      case "wbs":
        // KAIZEN202612-099 候補は番号だけで出す（絞り込みの比べ方は今のまま全文）
        return Array.from(new Set<string>(sprintTickets.map(t => t.wbs))).sort().map(v => ({ value: v, label: ticketNoLabel(v, currentSprint.identifier) }));
      case "title":
        return [...new Set(sprintTickets.map(t => t.title))].sort((a, b) => a.localeCompare(b, "ja")).map(v => ({ value: v, label: v }));
      case "description":
        return [...new Set(sprintTickets.map(t => htmlToText(t.description)).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ja")).map(v => ({ value: v, label: v }));
      case "status": {
        // KAIZEN202612-094 受入待ちは、環境ごとに選べるようにする（値は「verifying:環境名」。環境が空なら「verifying:」）
        const envs = [...new Set(sprintTickets.filter(t => t.status === "verifying").map(t => t.acceptEnv ?? ""))]
          .sort((a, b) => (a === "" ? 1 : b === "" ? -1 : a.localeCompare(b)));
        return TICKET_STATUSES.flatMap(s => s.value !== "verifying"
          ? [{ value: s.value, label: s.label }]
          : (envs.length ? envs : [""]).map(e => ({ value: `verifying:${e}`, label: e ? acceptStatusLabel(e) : "受入待ち（環境なし）" })));
      }
      case "priority":
        return [{ value: "high", label: "高" }, { value: "medium", label: "中" }, { value: "low", label: "低" }];
      case "assignee":
        return [...new Set(sprintTickets.map(t => t.assignee).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ja")).map(v => ({ value: v, label: v }));
      case "startDate": {
        const opts = [...new Set(sprintTickets.map(t => t.startDate || "").filter(Boolean))].sort().map(v => ({ value: v, label: formatDate(v) }));
        if (sprintTickets.some(t => !(t.startDate || ""))) opts.push({ value: "", label: "（空白）" });
        return opts;
      }
      case "dueDate": {
        const opts = [...new Set(sprintTickets.map(t => t.dueDate || "").filter(Boolean))].sort().map(v => ({ value: v, label: formatDate(v) }));
        if (sprintTickets.some(t => !(t.dueDate || ""))) opts.push({ value: "", label: "（空白）" });
        return opts;
      }
      case "closedDate": {
        const opts = [...new Set(sprintTickets.map(t => getClosedDateFromMonitor(t)).filter(Boolean))]
          .sort()
          .map(v => ({ value: v, label: formatClosedMMDD(v) }));
        if (sprintTickets.some(t => !getClosedDateFromMonitor(t))) opts.push({ value: "", label: "（空白）" });
        return opts;
      }
      case "category":
        const optionSet = new Set<string>();
        sprintTickets.forEach(t => optionSet.add(getCategoryLabel(t)));
        return Array.from(optionSet)
          .filter(Boolean)
          .sort((a, b) => a.localeCompare(b, "ja"))
          .map(v => ({ value: v, label: v }));
      default: return [];
    }
  };

  const getSelected = (sprintId: string, col: string): Set<string> => {
    return sprintFilters[sprintId]?.[col] ?? new Set();
  };

  const setColFilter = (sprintId: string, col: string) => (nextSet: Set<string>) => {
    scrollAnchorRef.current = sprintId;
    setSprintFilters(prev => ({
      ...prev,
      [sprintId]: {
        ...(prev[sprintId] || {}),
        [col]: nextSet
      }
    }));
  };

  const toggleCol = (sprintId: string, col: string) => {
    const key = `${sprintId}:${col}`;
    setOpenCol(prev => prev === key ? "" : key);
  };
  const closeCol = () => setOpenCol("");

  const handleSort = (sprintId: string, col: SortCol | "closedDate", dir: "asc" | "desc") => {
    setSprintSorts(prev => ({ ...prev, [sprintId]: { col, dir } }));
  };
  const clearSort = (sprintId: string) => {
    setSprintSorts(prev => {
      const next = { ...prev };
      delete next[sprintId];
      return next;
    });
  };

  // 親チケット自身と子チケットの未確認コメントの合計（親の行の未確認の印と同じ数え方）
  const unackedWithChildren = (t: SprintTicket, tickets: SprintTicket[]) =>
    (unackedCounts.get(t.id) ?? 0) + tickets.reduce((n, c) => n + (c.parentId === t.id ? (unackedCounts.get(c.id) ?? 0) : 0), 0);

  const matchesQuick = (key: QuickFilterKey, t: SprintTicket, tickets: SprintTicket[]): boolean => {
    switch (key) {
      case "notClosed": return t.status !== "released" && t.status !== "closed";
      case "notOnHold": return t.status !== "on-hold";
      case "notWithdrawn": return t.status !== "withdrawn";
      case "unacked": return unackedWithChildren(t, tickets) > 0;
      // KAIZEN202612-094 ステータスの受入待ちは「受入待ち」に分けた。こちらはクローズ後の動作確認の印だけ
      case "accept": return waitsForAcceptance(t);
      case "opCheck": return needsOperationCheck(t);
      case "aiImpl": return isAiImplementing(t);
    }
  };

  const toggleQuick = (sprintId: string, key: QuickFilterKey) => {
    scrollAnchorRef.current = sprintId;
    setSprintQuickFilters(prev => {
      const next = new Set<QuickFilterKey>(prev[sprintId] ?? []);
      if (next.has(key)) next.delete(key); else next.add(key);
      saveQuickFilters(sprintId, next);
      return { ...prev, [sprintId]: next };
    });
  };

  const processTickets = (sprintId: string, tickets: SprintTicket[]) => {
    const parents = tickets.filter(t => !t.parentId);
    const activeFilters = sprintFilters[sprintId] || {};
    const quick = sprintQuickFilters[sprintId];

    const filtered = parents.filter(t => {
      if (quick && quick.size > 0 && ![...quick].every(k => matchesQuick(k, t, tickets))) return false;
      const catName = getCategoryLabel(t);
      const checks: Record<string, string> = {
        wbs: t.wbs,
        title: t.title,
        description: htmlToText(t.description),
        // 受入待ちは環境ごとに絞れるよう、環境の名前を付けた値で比べる（KAIZEN202612-094）
        status: t.status === "verifying" ? `verifying:${t.acceptEnv ?? ""}` : t.status,
        priority: t.priority,
        assignee: t.assignee || "",
        startDate: t.startDate || "",
        dueDate: t.dueDate || "",
        closedDate: getClosedDateFromMonitor(t),
        category: catName
      };

      return Object.keys(activeFilters).every(col => {
        const filterSet = activeFilters[col];
        if (!filterSet || filterSet.size === 0) return true;
        return filterSet.has(checks[col] || "");
      });
    });

    const currentSort = sprintSorts[sprintId];
    if (!currentSort || !currentSort.col) return filtered;
    return [...filtered].sort((a, b) => {
      const dir = currentSort.dir === "asc" ? 1 : -1;
      const col = currentSort.col;
      const getVal = (tick: SprintTicket, c: string) => {
        if (c === "category") return getCategoryLabel(tick);
        if (c === "closedDate") return getClosedDateFromMonitor(tick);
        return tick[c as keyof SprintTicket] ?? "";
      };

      const av = getVal(a, col) as string | number;
      const bv = getVal(b, col) as string | number;

      if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
      return String(av).localeCompare(String(bv), "ja") * dir;
    });
  };

  const allTickets = useMemo(() => sprints.flatMap(s => s.tickets), [sprints]);

  // エクスポートの「スプリント名」列用。チケットは複数スプリントにまたがって選べる
  const sprintNameByTicketId = useMemo(() => {
    const m = new Map<string, string>();
    sprints.forEach(s => s.tickets.forEach(t => m.set(t.id, s.name)));
    return m;
  }, [sprints]);

  const flashTickets = (ids: string[]) => {
    setHighlightedTicketIds(new Set(ids));
    window.setTimeout(() => setHighlightedTicketIds(new Set()), 6000);
  };

  // 一括操作（選択・アサイン・移動・リンクコピー・削除）はスプリント詳細と共通のフック
  const bulk = useBulkTicketActions({
    tickets: allTickets,
    moveTargets: sprints,
    projectId: sprints[0]?.projectId ?? null,
    projectSlug,
    projectMembers,
    onUpdated,
    onFlash: flashTickets,
    onMoved,
    // 選択したチケットの書き出し（CSV/Word/Markdown）。既存のCSVダウンロードと同じプラン判定にそろえる
    exportOptions: {
      title: `${projectName || projectSlug || "チケット"} チケット一覧`,
      enabled: plan.featureCsvExport,
      getSprintName: t => sprintNameByTicketId.get(t.id) ?? "",
      getCategoryLabel,
    },
    aiImplement: canAiImplement ? { projectName: projectName || projectSlug || "" } : undefined,
  });
  const selectedTicketIds = bulk.selectedIds;

  if (loading) return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "13px 18px", marginBottom: 12, background: "#F9F8F6", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 12 }}>
        <div style={{ display: "flex", gap: 5 }}>
          <span className="loading-dot" />
          <span className="loading-dot" />
          <span className="loading-dot" />
        </div>
        <span style={{ fontSize: 12, color: "#A09790", fontWeight: 500 }}>スプリントデータを読み込んでいます</span>
        <div className="loading-bar-track" style={{ flex: 1, height: 5 }}>
          <div className="loading-bar-fill" />
        </div>
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <SkeletonSprintCard index={0} />
        <SkeletonSprintCard index={1} />
        <SkeletonSprintCard index={2} />
      </div>
    </div>
  );

  if (!sprints.length) return (
    <div style={{ padding: "48px 0", textAlign: "center", color: "#C9C4BB", fontSize: 13 }}>スプリントがありません</div>
  );

  const COLS = ["wbs", "title", "description", "category", "status", "priority", "assignee", "startDate", "dueDate", "closedDate"] as const;
  const COL_LABELS = ["No", "チケット名", "チケット詳細", "分類", "ステータス", "優先度", "担当者", "開始日", "期限日", "クローズ日"];
  // KAIZEN202612-099 列は「チェックボックス｜展開の矢印｜No｜チケット名｜チケット詳細｜分類｜ステータス｜優先度｜担当者｜開始日｜期限日｜クローズ日｜実績｜（フィルタのボタン）」。
  // どの画面の大きさでも列は非表示にせず、横スクロールも出さない。幅が足りないときは、
  // 分類・担当者・開始日・期限日が縮み（最小 80・110・56・56px）、次にチケット詳細が 0 まで縮む。チケット名には最低 160px を残す。
  const gridFor = (sprint: Sprint) => {
    const noW = noColumnWidth(sprint);
    const fixed = SEL_COL_W + ARROW_COL_W + noW + 110 + 56 + CLOSED_COL_W + 60 + TAIL_COL_W;
    const flexMin = [80, 110, 56, 56];
    const flexMax = [dynamicCategoryColumnWidth, dynamicAssigneeColumnWidth, 68, 68];
    const tail = (c: number[], detail: string, title: string) =>
      `${SEL_COL_W}px ${ARROW_COL_W}px ${noW}px ${title} ${detail} ${c[0]}px 110px 56px ${c[1]}px ${c[2]}px ${c[3]}px ${CLOSED_COL_W}px 60px ${TAIL_COL_W}px`;
    // 測る前（初回の描画）は、CSS に任せて並べる
    if (!listW) {
      return `${SEL_COL_W}px ${ARROW_COL_W}px ${noW}px minmax(${TITLE_MIN_W}px, 1fr) minmax(0, 1fr) minmax(80px, ${flexMax[0]}px) 110px 56px minmax(110px, ${flexMax[1]}px) minmax(56px, 68px) minmax(56px, 68px) ${CLOSED_COL_W}px 60px ${TAIL_COL_W}px`;
    }
    // 行の中で使える幅＝外枠(1px×2)と行の左右の padding(16px×2)と列のすき間(8px×13)を引いたもの
    const rest = listW - 2 - 32 - 8 * 13 - fixed;
    const minSum = flexMin.reduce((a, b) => a + b, 0);
    const maxSum = flexMax.reduce((a, b) => a + b, 0);
    const textComfort = TITLE_MIN_W * 2;
    if (rest - maxSum >= textComfort) {
      // 広い画面：縮む列は上限のまま。残りをチケット名とチケット詳細で半分ずつ
      const half = Math.floor((rest - maxSum) / 2);
      return tail(flexMax, `${half}px`, "minmax(0, 1fr)");
    }
    if (rest - minSum >= textComfort) {
      // 中くらい：チケット名・チケット詳細は 160px ずつ。縮む列を上限と最小の間で同じ割合で縮める
      const ratio = (rest - textComfort - minSum) / Math.max(1, maxSum - minSum);
      const cols = flexMin.map((mn, i) => Math.floor(mn + (flexMax[i] - mn) * ratio));
      return tail(cols, `${TITLE_MIN_W}px`, "minmax(0, 1fr)");
    }
    // 狭い画面：縮む列は最小。チケット名は 160px を残し、チケット詳細が 0 まで縮む
    const detail = Math.max(0, rest - minSum - TITLE_MIN_W);
    return tail(flexMin, `${detail}px`, `minmax(${TITLE_MIN_W}px, 1fr)`);
  };

  return (
    <div>
      {openCol && <div style={{ position: "fixed", inset: 0, zIndex: 9 }} onClick={closeCol} />}
      {/* 見出し行の外に描く（ポータルでも React のイベントは親へ伝わるため、行の開閉に届かせない） */}
      {(() => {
        const sprint = sprints.find(s => s.id === sprintTip.shownKey);
        return sprint ? sprintTip.render(<SprintInfoTip sprint={sprint} />) : null;
      })()}

      <div ref={listRef} style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        {sprints.map(sprint => {
          const isExp = expanded.has(sprint.id);
          const GRID = gridFor(sprint);
          const computedStatus = computeSprintStatus(sprint);
          const sm = getSprintStatusMeta(computedStatus);
          const showPendingBadge = computedStatus === "completed" && sprintHasPending(sprint);
          const progress = sprintProgress(sprint);
          const terminalStatuses = ["done", "closed", "waiting-release", "released", "withdrawn"];
          const done = sprint.tickets.filter(t => terminalStatuses.includes(t.status)).length;
          const totalHours = sprint.tickets.reduce((s, t) => s + t.estimatedHours, 0);
          const actualHours = Math.round(sprint.tickets.reduce((s, t) => s + calcTicketActualHours(t), 0) * 10) / 10;

          const displayTickets = processTickets(sprint.id, sprint.tickets);
          const sprintParents = sprint.tickets.filter(t => !t.parentId);
          const activeQuick = sprintQuickFilters[sprint.id] ?? new Set<QuickFilterKey>();
          const currentFilters = sprintFilters[sprint.id] || {};
          const hasAnyFilter = Object.values(currentFilters).some(set => set && set.size > 0);

          const sprintSort = sprintSorts[sprint.id] || { col: "", dir: "asc" };

          return (
            <div key={sprint.id} data-sprint-id={sprint.id} style={{ borderRadius: 12, border: flashSprintId === sprint.id ? "1px solid #F59E0B" : "1px solid rgba(26,23,20,0.08)", boxShadow: flashSprintId === sprint.id ? "0 0 0 3px rgba(245,158,11,0.35)" : "0 1px 2px rgba(0,0,0,0.04)", transition: "box-shadow 0.3s, border-color 0.3s" }}>
              <div style={{ position: "sticky", top: stickyTop ?? 0, zIndex: openCol.startsWith(`${sprint.id}:`) ? 100 : 10 }}>
                <div
                  style={{ display: "flex", alignItems: "center", gap: 10, padding: "9px 16px", background: "#F9F8F6", cursor: "pointer", borderBottom: isExp ? "1px solid rgba(26,23,20,0.06)" : "none", borderRadius: isExp ? "12px 12px 0 0" : 12 }}
                  onClick={() => toggle(sprint.id)}>
                  <ChevronDown style={{ width: 13, height: 13, color: "#B0A9A4", transform: isExp ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.2s", flexShrink: 0 }} />
                  {/* KAIZEN202612-099 スプリント名の欄には最低 240px を残す（右側は折り返さずに詰める） */}
                  <div style={{ flex: 1, minWidth: 240 }}>
                  {/* KAIZEN2611-028 ボタンの上で出ると邪魔なので、名前・ゴール・進捗バーの左ブロックだけで反応させる */}
                  <div {...sprintTip.bind(sprint.id)}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 2, minWidth: 0, overflow: "hidden" }}>
                      {/* 全文は上のツールチップで出すので、見切れツールチップ（TruncatedText）は重ねない */}
                      <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 14, fontWeight: 700, color: "#1A1714", fontFamily: "var(--font-heading)" }}>{sprint.name}</span>
                      {/* KAIZEN202612-099 札は折り返さない（2段になると見出しが高くなる）。狭いときはスプリント名の側が「…」で縮む */}
                      <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: sm.bg, color: sm.color, whiteSpace: "nowrap", flexShrink: 0 }}>{sm.label}</span>
                      {sprint.isManualStatus && (
                        <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: "#FFFBEB", color: "#D97706", border: "1px solid rgba(217,119,6,0.25)", whiteSpace: "nowrap" }}>手動</span>
                      )}
                      {showPendingBadge && (
                        <span style={{ fontSize: 10, fontWeight: 700, padding: "2px 8px", borderRadius: 20, background: "#FEF2F2", color: "#DC2626", whiteSpace: "nowrap" }}>保留あり</span>
                      )}
                    </div>
                    {sprint.goal && <p style={{ fontSize: 11, color: "#A09790", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{sprint.goal}</p>}
                    <div style={{ marginTop: 5 }}><ProgressBar value={progress} /></div>
                  </div>
                  {/* KAIZEN202612-020 ボタン1つの絞り込み。ツールチップの範囲の外に置き、押しても開閉しない */}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginTop: 6 }} onClick={e => e.stopPropagation()}>
                    {QUICK_FILTERS.map(({ key, label, always }) => {
                      const on = activeQuick.has(key);
                      const count = sprintParents.filter(t => matchesQuick(key, t, sprint.tickets)).length;
                      if (!always && !on && count === 0) return null;
                      return (
                        <button key={key} type="button" onClick={() => toggleQuick(sprint.id, key)} aria-pressed={on}
                          style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 9px", fontSize: 11, fontWeight: 600, borderRadius: 20, cursor: "pointer", whiteSpace: "nowrap" as const, color: on ? "#FFFFFF" : "#57534E", background: on ? "#059669" : "#FFFFFF", border: `1px solid ${on ? "#059669" : "rgba(26,23,20,0.14)"}` }}>
                          {label}
                          <span style={{ fontSize: 10, fontWeight: 700, fontFamily: "var(--font-mono)", color: on ? "rgba(255,255,255,0.9)" : "#A09790" }}>{count}</span>
                        </button>
                      );
                    })}
                  </div>
                  </div>
                  {/* KAIZEN202612-099 右側は折り返さず1段に収める。狭い画面ほどすき間を詰める（1280px で 10px、1480px 以上で 20px） */}
                  <div style={{ display: "flex", alignItems: "center", gap: "clamp(10px, calc((100vw - 1280px) / 20 + 10px), 20px)", flexShrink: 0, marginLeft: 12, whiteSpace: "nowrap" as const }}>
                    {[{ label: "チケット", value: sprint.tickets.length }, { label: "完了", value: done }, { label: "工数(h)", value: totalHours }, { label: "進捗", value: `${progress}%` }].map(({ label, value }) => (
                      <div key={label} style={{ textAlign: "center" as const }}>
                        <p style={{ fontSize: 16, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.02em" }}>{value}</p>
                        <p style={{ fontSize: 10, color: "#B0A9A4" }}>{label}</p>
                      </div>
                    ))}
                    {plan.featureActualMonitor && <SprintActualHours actualHours={actualHours} />}
                    <span style={{ fontSize: 10, color: "#B0A9A4", fontFamily: "var(--font-mono)", whiteSpace: "nowrap" as const }}>{formatDate(sprint.startDate)}→{formatDate(sprint.endDate)}</span>

                    <button onClick={e => { e.stopPropagation(); setMyFilterSprintId(sprint.id); }}
                      style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 9px", fontSize: 11, fontWeight: 600, color: "#059669", background: "#ECFDF5", border: "1px solid rgba(5,150,105,0.20)", borderRadius: 7, cursor: "pointer", whiteSpace: "nowrap" as const }}
                      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#D1FAE5"; }}
                      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}>
                      <FolderKanban style={{ width: 11, height: 11 }} />Myフィルタ
                    </button>

                    <PlanTooltip text="現在のプランではご利用できません" active={!plan.featureCsvExport} placement="bottom-left">
                      <button onClick={e => { e.stopPropagation(); if (plan.featureCsvExport) void downloadSprintCsv(sprint, displayTickets, getCategoryLabel); }}
                        style={{ display: "flex", alignItems: "center", gap: 5, padding: "5px 9px", fontSize: 11, fontWeight: 600, color: plan.featureCsvExport ? "#059669" : "#9CA3AF", background: plan.featureCsvExport ? "#ECFDF5" : "#F3F4F6", border: `1px solid ${plan.featureCsvExport ? "rgba(5,150,105,0.20)" : "rgba(156,163,175,0.30)"}`, borderRadius: 7, cursor: plan.featureCsvExport ? "pointer" : "not-allowed", whiteSpace: "nowrap" as const }}
                        onMouseEnter={e => { if (plan.featureCsvExport) (e.currentTarget as HTMLElement).style.background = "#D1FAE5"; }}
                        onMouseLeave={e => { if (plan.featureCsvExport) (e.currentTarget as HTMLElement).style.background = "#ECFDF5"; }}>
                        <Download style={{ width: 11, height: 11 }} />CSVダウンロード
                      </button>
                    </PlanTooltip>
                    {/* 「一括作成」ボタンは廃止し、下の「新規チケット」メニューへ集約した */}
                    {onCreateTicket && (() => {
                      const ticketAtLimit = plan.maxTicketsPerSprint !== null && sprint.tickets.length >= plan.maxTicketsPerSprint;
                      return (
                        <PlanTooltip text="現在のプランではこれ以上作成できません" active={ticketAtLimit}>
                          <button onClick={e => { e.stopPropagation(); if (!ticketAtLimit) createMenu.open(sprint.id, e.currentTarget); }}
                            style={{ display: "flex", alignItems: "center", gap: 4, padding: "5px 9px", whiteSpace: "nowrap" as const, fontSize: 11, fontWeight: 600, color: ticketAtLimit ? "#9CA3AF" : "#7C3AED", background: ticketAtLimit ? "#F3F4F6" : "#F5F3FF", border: `1px solid ${ticketAtLimit ? "rgba(156,163,175,0.30)" : "rgba(124,58,237,0.20)"}`, borderRadius: 7, cursor: ticketAtLimit ? "not-allowed" : "pointer" }}
                            onMouseEnter={e => { if (!ticketAtLimit) (e.currentTarget as HTMLElement).style.background = "#EDE9FE"; }}
                            onMouseLeave={e => { if (!ticketAtLimit) (e.currentTarget as HTMLElement).style.background = "#F5F3FF"; }}>
                            <Plus style={{ width: 11, height: 11 }} />新規チケット
                            <ChevronDown style={{ width: 10, height: 10, marginLeft: -1 }} />
                          </button>
                        </PlanTooltip>
                      );
                    })()}
                    {onEditSprint && (
                      <button onClick={e => { e.stopPropagation(); onEditSprint(sprint); }}
                        style={{ padding: 6, borderRadius: 7, border: "none", background: "transparent", cursor: "pointer", color: "#C9C4BB" }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#EFF6FF"; (e.currentTarget as HTMLElement).style.color = "#2563EB"; }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#C9C4BB"; }}>
                        <Pencil style={{ width: 14, height: 14 }} />
                      </button>
                    )}
                    {onDeleteSprint && (
                      <button onClick={e => { e.stopPropagation(); onDeleteSprint(sprint); }}
                        style={{ padding: 6, borderRadius: 7, border: "none", background: "transparent", cursor: "pointer", color: "#C9C4BB" }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#FEF2F2"; (e.currentTarget as HTMLElement).style.color = "#DC2626"; }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#C9C4BB"; }}>
                        <Trash2 style={{ width: 14, height: 14 }} />
                      </button>
                    )}
                  </div>
                </div>
                {isExp && (() => {
                  const visibleIds = displayTickets.map(t => t.id);
                  const allSel = visibleIds.length > 0 && visibleIds.every(id => selectedTicketIds.has(id));
                  const someSel = !allSel && visibleIds.some(id => selectedTicketIds.has(id));
                  return (
                    <div style={{ display: "grid", gridTemplateColumns: GRID, padding: "6px 16px", background: "#F4F5F6", gap: 8, alignItems: "center", borderBottom: "1px solid rgba(26,23,20,0.08)", boxShadow: "0 2px 4px rgba(0,0,0,0.04)" }}>
                      {/* KAIZEN2611-023 押せる範囲を、見出しの行の高さいっぱい・左端までに広げる（行の padding: 6px 16px） */}
                      <SelBox checked={allSel} indeterminate={someSel} hit={{ y: 6, left: 16 }}
                        onClick={e => { e.stopPropagation(); bulk.setSelection(displayTickets, !allSel); }} />
                      {/* KAIZEN202612-099 展開の矢印の列（見出しは空） */}
                      <div />
                      {COLS.map((col, idx) => (
                        <ColumnFilter key={col} col={col}
                          label={COL_LABELS[idx]}
                          sortCol={sprintSort.col as SortCol | "closedDate" | ""}
                          sortDir={sprintSort.dir}
                          onSort={(c, d) => handleSort(sprint.id, c, d)}
                          onClearSort={() => clearSort(sprint.id)}
                          onClose={closeCol}
                          options={getColOptions(sprint, col)}
                          selected={getSelected(sprint.id, col)}
                          onFilterChange={setColFilter(sprint.id, col)}
                          open={openCol === `${sprint.id}:${col}`}
                          onToggle={() => toggleCol(sprint.id, col)}
                          alignRight={idx >= 7}
                        />
                      ))}
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
                        <span style={{ fontSize: 10, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase" as const, letterSpacing: "0.06em" }}>実績</span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 6 }}>
                        {hasAnyFilter && (
                          <button onClick={() => { scrollAnchorRef.current = sprint.id; setSprintFilters(prev => ({ ...prev, [sprint.id]: {} })); }} title="このテーブルのフィルタを全解除" style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, borderRadius: 6, border: "1px solid rgba(220,38,38,0.25)", background: "#FEF2F2", color: "#DC2626", cursor: "pointer", padding: 0, flexShrink: 0 }}>
                            <X style={{ width: 11, height: 11 }} />
                          </button>
                        )}
                        {(hasAnyFilter || sprintSort.col) && (() => {
                          const filterAtLimit = plan.maxFiltersPerSprint !== null && (filterCounts[sprint.id] ?? 0) >= plan.maxFiltersPerSprint;
                          return (
                            <PlanTooltip text="現在のプランではこれ以上作成できません" active={filterAtLimit} placement="bottom-left">
                              <button
                                onClick={filterAtLimit ? undefined : async (e) => {
                                  e.stopPropagation();
                                  const serialized: Record<string, string[]> = {};
                                  Object.entries(currentFilters).forEach(([k, v]) => {
                                    if (v && v.size > 0) serialized[k] = Array.from(v);
                                  });
                                  const dupTitle = await checkDuplicateFilter(sprint.id, userId ?? "", serialized);
                                  if (dupTitle) {
                                    showAlert(`同じ条件のフィルタ「${dupTitle}」がすでに保存されています。`, "重複エラー");
                                    return;
                                  }
                                  setSaveFilterTarget({
                                    sprintId: sprint.id,
                                    serializedFilters: serialized,
                                    sortCol: sprintSort.col,
                                    sortDir: sprintSort.dir as "asc" | "desc",
                                  });
                                }}
                                title={filterAtLimit ? undefined : "現在の絞り込み・並び替えを保存"}
                                style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 22, height: 22, borderRadius: 6, border: `1px solid ${filterAtLimit ? "rgba(156,163,175,0.30)" : "rgba(5,150,105,0.25)"}`, background: filterAtLimit ? "#F3F4F6" : "#ECFDF5", color: filterAtLimit ? "#9CA3AF" : "#059669", cursor: filterAtLimit ? "not-allowed" : "pointer", padding: 0, flexShrink: 0 }}
                              >
                                <Save style={{ width: 11, height: 11 }} />
                              </button>
                            </PlanTooltip>
                          );
                        })()}
                      </div>
                    </div>
                  );
                })()}
              </div>

              {isExp && (
                <div style={{ borderRadius: "0 0 12px 12px", overflow: "hidden", position: "relative", zIndex: 0 }}>
                  {displayTickets.length === 0 ? (
                    <div style={{ padding: "24px 0", textAlign: "center" as const, color: "#C9C4BB", fontSize: 12 }}>
                      {sprint.tickets.filter(t => !t.parentId).length === 0 ? "チケットがありません" : "条件に一致するチケットがありません"}
                    </div>
                  ) : displayTickets.map((t) => {
                    const tsm = getTicketStatusMeta(t.status, t.progress);
                    const priBg = t.priority === "high" ? "#FEF2F2" : t.priority === "medium" ? "#FFFBEB" : "#F0F9FF";
                    const priColor = t.priority === "high" ? "#DC2626" : t.priority === "medium" ? "#D97706" : "#0284C7";
                    const priLabel = t.priority === "high" ? "高" : t.priority === "medium" ? "中" : "低";
                    const children = sprint.tickets.filter(c => c.parentId === t.id);
                    const hasChildren = children.length > 0;
                    const isTicketExpanded = expandedTickets.has(t.id);
                    const toggleTicket = (e: React.MouseEvent) => { e.stopPropagation(); setExpandedTickets(prev => { const n = new Set(prev); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n; }); };

                    const displayCategory = getCategoryLabel(t);
                    const isHighlighted = t.wbs === targetTicketWbs || highlightedTicketIds.has(t.id) || bulkHighlight.has(t.wbs);
                    const baseBg = isHighlighted ? "#FFFBEB" : (t.status === "closed" || t.status === "released" || t.status === "on-hold" || t.status === "withdrawn") ? "#F5F5F4" : "#FFFFFF";
                    const needsHours = t.status === "waiting-release" && (t.actualWorkHours == null);
                    const needsPr = needsPrLink(t, prLinkedTicketIds);
                    // 工数未入力とPR未紐付けは同じ「!」で出す。どちらの理由かは title で読ませる
                    const rowAlert = needsHours || needsPr;
                    const alertTitle = [needsHours ? "工数が未入力です" : "", needsPr ? prLinkAlertTitle() : ""].filter(Boolean).join(" / ");
                    const isSel = selectedTicketIds.has(t.id);

                    // 🌟 期限日当日の赤文字判定
                    const isDueAlert = isOverdueOrToday(t.dueDate, t.status);

                    return (
                      <div key={t.id}>
                        <div onClick={() => onSelectTicket?.(t)}
                          data-wbs={t.wbs}
                          style={{ display: "grid", gridTemplateColumns: GRID, padding: "10px 16px", gap: 8, alignItems: "center", borderTop: "1px solid rgba(26,23,20,0.05)", cursor: onSelectTicket ? "pointer" : "default", background: rowAlert ? "#FFF5F5" : isSel ? "#F0FDF4" : baseBg, transition: "background 0.1s", opacity: (t.status === "closed" || t.status === "released" || t.status === "on-hold" || t.status === "withdrawn") ? 0.65 : 1, outline: rowAlert ? "1.5px solid rgba(239,68,68,0.30)" : "none", outlineOffset: "-1px" }}
                          onMouseEnter={e => { if (onSelectTicket) (e.currentTarget as HTMLElement).style.background = "#ECECEB"; }}
                          onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = rowAlert ? "#FFF5F5" : isSel ? "#F0FDF4" : baseBg; }}>
                          {/* KAIZEN2611-023 行の padding（10px 16px）の分まで押せる。ここを押してもチケット詳細は開かない */}
                          <SelBox checked={isSel} hit={{ y: 10, left: 16 }} onClick={e => { e.stopPropagation(); bulk.toggleTicket(t.id); }} />
                          {/* KAIZEN202612-099 展開の矢印はチェックボックスと別の列。押せる所は 20×20px。子が無い行も列を空けて、番号の始まる位置をそろえる */}
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "center" }}>
                            {hasChildren && (
                              <button onClick={toggleTicket} title={isTicketExpanded ? "子チケットを閉じる" : "子チケットを開く"} aria-expanded={isTicketExpanded}
                                style={{ width: ARROW_COL_W, height: ARROW_COL_W, padding: 0, border: "none", borderRadius: 5, background: "transparent", cursor: "pointer", color: "#B0A9A4", display: "flex", alignItems: "center", justifyContent: "center" }}>
                                {isTicketExpanded ? <ChevronDown style={{ width: 12, height: 12 }} /> : <ChevronRight style={{ width: 12, height: 12 }} />}
                              </button>
                            )}
                          </div>
                          {/* KAIZEN202612-099 番号だけを出す。マウスを乗せると全文（識別子-番号） */}
                          <div style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
                            <span title={t.wbs} style={{ fontSize: 10, color: "#059669", fontFamily: "var(--font-mono)", fontWeight: 700, whiteSpace: "nowrap" }}>{ticketNoLabel(t.wbs, sprint.identifier)}</span>
                            {rowAlert && (
                              <span
                                title={alertTitle}
                                style={{ fontSize: 11, fontWeight: 800, color: "#EF4444", lineHeight: 1, flexShrink: 0, cursor: "default", userSelect: "none" }}
                              >!</span>
                            )}
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
                            <div style={{ width: 4, height: 4, borderRadius: "50%", background: priColor, flexShrink: 0 }} />
                            <TruncatedText text={t.title} style={{ fontSize: 12, fontWeight: 500, color: "#1A1714" }} />
                            {hasChildren && <span style={{ fontSize: 9, color: "#B0A9A4", flexShrink: 0 }}><GitBranch style={{ width: 9, height: 9, display: "inline" }} /> {children.length}</span>}
                            {(() => {
                              // 子の件数も親の行に足す（子を閉じていても気づけるように）
                              const childUnacked = children.reduce((n, ch) => n + (unackedCounts.get(ch.id) ?? 0), 0);
                              return <UnackedCommentChip count={(unackedCounts.get(t.id) ?? 0) + childUnacked} childCount={childUnacked} />;
                            })()}
                            {needsPr && <PrMissingChip />}
                            {needsOperationCheck(t) && <OperationCheckChip />}
                            {isAiImplementing(t) && <AiImplementingChip />}
                          </div>
                          <span style={{ fontSize: 11, color: "#9C9490", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{htmlToText(t.description) || "—"}</span>

                          <div style={{ display: "flex", justifyContent: "start", minWidth: 0, paddingLeft: 4 }}>
                            <TruncatedText text={displayCategory} style={{ fontSize: 11, color: "#4B4744", width: "100%", textAlign: "left" }} />
                          </div>

                          <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 10, fontWeight: 600, padding: "2px 8px", borderRadius: 20, background: tsm.bg, color: tsm.color, width: "fit-content", whiteSpace: "nowrap" as const }}>{ticketStatusLabel(t.status, t.implementedBranch, t.acceptEnv)}</span></div>
                          <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 10, fontWeight: 600, padding: "2px 8px", borderRadius: 20, background: priBg, color: priColor, width: "fit-content" }}>{priLabel}</span></div>
                          <TicketAssigneeCell assignee={t.assignee} history={assigneeHistory.get(t.id)} />
                          <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 10, color: "#B0A9A4", fontFamily: "var(--font-mono)" }}>{formatDate(t.startDate)}</span></div>

                          {/* 🌟 期限日の表示（当日以降かつ未完了なら赤文字・太字 / 未設定は『—』） */}
                          <div style={{ display: "flex", justifyContent: "center" }}>
                            <span style={{
                              fontSize: 10,
                              color: isDueAlert ? "#DC2626" : "#B0A9A4",
                              fontWeight: isDueAlert ? 800 : 400,
                              fontFamily: "var(--font-mono)"
                            }}>
                              {t.dueDate ? formatDate(t.dueDate) : "—"}
                            </span>
                          </div>

                          <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 10, color: "#B0A9A4", fontFamily: "var(--font-mono)" }}>{formatClosedMMDD(getClosedDateFromMonitor(t)) || "—"}</span></div>
                          {(() => { const ah = calcTicketActualHours(t); return <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 10, fontFamily: "var(--font-mono)", fontWeight: 600, color: ah > 0 ? "#059669" : "#B0A9A4" }}>{ah > 0 ? formatPersonDays(ah) : "—"}</span></div>; })()}
                        </div>

                        {/* 子チケット行 */}
                        {hasChildren && isTicketExpanded && children.map(child => {
                          const ctsm = getTicketStatusMeta(child.status, child.progress);
                          const cPriBg = child.priority === "high" ? "#FEF2F2" : child.priority === "medium" ? "#FFFBEB" : "#F0F9FF";
                          const cPriColor = child.priority === "high" ? "#DC2626" : child.priority === "medium" ? "#D97706" : "#0284C7";
                          const cPriLabel = child.priority === "high" ? "高" : child.priority === "medium" ? "中" : "低";
                          const childCategory = getCategoryLabel(child);
                          const isChildHighlighted = child.wbs === targetTicketWbs || highlightedTicketIds.has(child.id) || bulkHighlight.has(child.wbs);
                          const isChildSel = selectedTicketIds.has(child.id);
                          const childNeedsPr = needsPrLink(child, prLinkedTicketIds);
                          const childBaseBg = isChildHighlighted ? "#FFFBEB" : childNeedsPr ? "#FFF5F5" : isChildSel ? "#F0FDF4" : (child.status === "released" || child.status === "on-hold" || child.status === "withdrawn") ? "#F5F5F4" : "#F9F8F6";

                          // 子チケットの期限日赤文字判定
                          const isChildDueAlert = isOverdueOrToday(child.dueDate, child.status);

                          return (
                            <div key={child.id} onClick={() => onSelectTicket?.(child)}
                              data-wbs={child.wbs}
                              style={{ display: "grid", gridTemplateColumns: GRID, padding: "8px 16px", gap: 8, alignItems: "center", borderTop: "1px solid rgba(26,23,20,0.04)", cursor: onSelectTicket ? "pointer" : "default", background: childBaseBg, transition: "background 0.1s", opacity: (child.status === "closed" || child.status === "released" || child.status === "on-hold" || child.status === "withdrawn") ? 0.65 : 1, outline: childNeedsPr ? "1.5px solid rgba(239,68,68,0.30)" : "none", outlineOffset: "-1px" }}
                              onMouseEnter={e => { if (onSelectTicket) (e.currentTarget as HTMLElement).style.background = (child.status === "on-hold" || child.status === "withdrawn") ? "#ECECEB" : "#EEF7F3"; }}
                              onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = childBaseBg; }}>
                              {/* KAIZEN2611-023 子の行の padding（8px 16px）の分まで押せる */}
                              <SelBox checked={isChildSel} hit={{ y: 8, left: 16 }} onClick={e => { e.stopPropagation(); bulk.toggleTicket(child.id); }} />
                              {/* KAIZEN202612-099 展開の矢印の列（子の行は空） */}
                              <div />
                              {/* 「098-3」の形（親の番号と枝番）。マウスを乗せると全文 */}
                              <div style={{ display: "flex", alignItems: "center", minWidth: 0 }}>
                                <span title={child.wbs} style={{ fontSize: 9, color: "#059669", fontFamily: "var(--font-mono)", fontWeight: 700, whiteSpace: "nowrap" }}>{ticketNoLabel(child.wbs, sprint.identifier)}</span>
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, paddingLeft: 12 }}>
                                <div style={{ width: 1, height: 12, background: "rgba(26,23,20,0.15)", flexShrink: 0 }} />
                                <TruncatedText text={child.title} style={{ fontSize: 11, fontWeight: 400, color: "#4B4744" }} />
                                <UnackedCommentChip count={unackedCounts.get(child.id) ?? 0} compact />
                                {childNeedsPr && <PrMissingChip compact />}
                                {isAiImplementing(child) && <AiImplementingChip compact />}
                              </div>
                              <span style={{ fontSize: 11, color: "#9C9490", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{htmlToText(child.description) || "—"}</span>

                              <div style={{ display: "flex", justifyContent: "start", minWidth: 0, paddingLeft: 4 }}>
                                <TruncatedText text={childCategory} style={{ fontSize: 11, color: "#4B4744", width: "100%", textAlign: "left" }} />
                              </div>

                              <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 9, fontWeight: 600, padding: "2px 7px", borderRadius: 20, background: ctsm.bg, color: ctsm.color, width: "fit-content", whiteSpace: "nowrap" as const }}>{ticketStatusLabel(child.status, child.implementedBranch, child.acceptEnv)}</span></div>
                              <div style={{ display: "flex", justifyContent: "center" }}><span style={{ fontSize: 9, fontWeight: 600, padding: "2px 7px", borderRadius: 20, background: cPriBg, color: cPriColor, width: "fit-content" }}>{cPriLabel}</span></div>
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          );
        })}
      </div>

      {myFilterSprintId && (
        <MyFilterModal
          onClose={() => { refreshFilterCount(myFilterSprintId); setMyFilterSprintId(null); }}
          sprintId={myFilterSprintId}
          userId={userId ?? ""}
          cols={COLS.map((col, idx) => ({ col, label: COL_LABELS[idx] }))}
          getColOptions={(col) => getColOptions(sprints.find(s => s.id === myFilterSprintId)!, col)}
          onApply={(filters, sortCol, sortDir) => {
            scrollAnchorRef.current = myFilterSprintId;
            setSprintFilters(prev => ({ ...prev, [myFilterSprintId]: filters }));
            if (sortCol) {
              setSprintSorts(prev => ({ ...prev, [myFilterSprintId]: { col: sortCol, dir: sortDir } }));
            } else {
              clearSort(myFilterSprintId);
            }
            setExpanded(prev => new Set(prev).add(myFilterSprintId));
          }}
        />
      )}

      {saveFilterTarget && (
        <SaveFilterDialog
          onClose={() => setSaveFilterTarget(null)}
          sprintId={saveFilterTarget.sprintId}
          userId={userId ?? ""}
          filters={saveFilterTarget.serializedFilters}
          onSave={async (title) => {
            const sprintId = saveFilterTarget.sprintId;
            const result = await addMyFilter(
              sprintId,
              userId ?? "",
              title,
              saveFilterTarget.serializedFilters,
              saveFilterTarget.sortCol,
              saveFilterTarget.sortDir
            );
            setSaveFilterTarget(null);
            if (result && !result.success) {
              showAlert("保存に失敗しました。\n\nエラー詳細: " + result.error, "エラー");
            } else {
              refreshFilterCount(sprintId);
              setSuccessMessage("フィルタを保存しました。「Myフィルタ」から呼び出せます。");
            }
          }}
        />
      )}

      {successMessage && (
        <DialogShell
          title="保存完了"
          onClose={() => setSuccessMessage(null)}
          size="sm"
          footer={
            <BtnPrimary onClick={() => setSuccessMessage(null)}>OK</BtnPrimary>
          }
        >
          <p style={{ fontSize: 13, color: "#1A1714", margin: 0, lineHeight: 1.5 }}>
            {successMessage}
          </p>
        </DialogShell>
      )}

      {bulk.ui}

      {createMenu.menu && (
        <CreateTicketMenu
          anchorRect={createMenu.menu.rect}
          disabled={createDisabled}
          onClose={createMenu.close}
          onSelect={mode => {
            const sprintId = createMenu.menu!.sprintId;
            if (mode === "single") onCreateTicket?.(sprintId);
            else if (mode === "api") onApiIntegration?.(sprintId);
            else onBulkCreate?.(sprintId, mode);
          }}
        />
      )}
    </div>
  );
}