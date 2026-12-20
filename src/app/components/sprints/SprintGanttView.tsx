import { useState, useRef, useEffect, useMemo } from "react";
import { ChevronDown, ChevronRight, Plus, GitBranch } from "lucide-react";
import type { Sprint, SprintTicket } from "@/app/types";
import { daysBetween, formatDate, getSprintStatusMeta, sprintProgress, getTicketStatusMeta, computeSprintStatus } from "@/app/lib/helpers";
import { usePlan } from "@/app/contexts/PlanContext";
import { PlanTooltip } from "@/app/components/shared/PlanTooltip";
import { EdgeNote } from "@/app/components/shared/EdgeNote";
import { actualSpan, closeDateOf, TERMINAL, type ActualSpan } from "@/app/lib/actualSpan";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { useAuth } from "@/app/contexts/AuthContext";
import { CreateTicketMenu, useCreateTicketMenu, buildCreateTicketDisabled, type BulkCreateMode } from "@/app/components/sprints/CreateTicketMenu";

/** チケットの行の高さ。左の欄と右の線の行で同じ値を使う */
const TICK_ROW_H = 30;
const LOCAL_STORAGE_KEY = "sprint_accordion_states";

/** 一括作成の直後に強調表示する行の背景色 */
const BULK_HL_BG = "#FFFBEB";

export function SprintGanttView({ sprints, onSelectTicket, onCreateTicket, onBulkCreate, onApiIntegration, highlightWbsList, stickyTop }: {
  sprints: Sprint[]; onSelectTicket?: (t: SprintTicket) => void; onCreateTicket?: (sprintId: string) => void;
  onBulkCreate?: (sprintId: string, mode: BulkCreateMode) => void;
  /** 「新規チケット」メニューの「API連携」 */
  onApiIntegration?: (sprintId: string) => void;
  /** 一括作成の直後に強調表示するWBS（複数） */
  highlightWbsList?: string[];
  // 🌟 BRU5-043: 上部固定バーの高さ分だけ sticky ヘッダーを下げるオフセット
  stickyTop?: number;
}) {
  const { plan } = usePlan();
  const { userRole } = useAuth();
  // 「新規チケット」メニューで使えない項目の理由。4ビューで同じルールを使う
  const createDisabled = buildCreateTicketDisabled({
    featureBulkCreate: plan.featureBulkCreate,
    canManageApiKeys: userRole === "admin" || userRole === "owner",
  });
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

  const toggleSprint = (id: string) => {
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

  const [expandedTickets, setExpandedTickets] = useState<Set<string>>(new Set());
  const createMenu = useCreateTicketMenu();
  // 毎レンダーで作り直さないよう memo 化する（点滅防止）
  const bulkHighlight = useMemo(() => new Set(highlightWbsList ?? []), [highlightWbsList]);

  // 一括作成の直後: 対象スプリントと親行を開いてから、左ペインの先頭行へスクロールする
  const scrolledForBulk = useRef<string | null>(null);
  useEffect(() => {
    const first = highlightWbsList?.[0];
    if (!first) { scrolledForBulk.current = null; return; }
    const sprint = sprints.find(s => s.tickets.some(t => bulkHighlight.has(t.wbs)));
    if (!sprint) return;

    setExpanded(prev => {
      if (prev.has(sprint.id)) return prev;
      const next = new Set(prev).add(sprint.id);
      try {
        const saved = localStorage.getItem(LOCAL_STORAGE_KEY);
        const savedStates = saved ? JSON.parse(saved) : {};
        savedStates[sprint.id] = true;
        localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(savedStates));
      } catch (e) { }
      return next;
    });
    const parentIds = sprint.tickets.filter(t => t.parentId && bulkHighlight.has(t.wbs)).map(t => t.parentId!);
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
  const scrollRef = useRef<HTMLDivElement>(null);
  const headerScrollRef = useRef<HTMLDivElement>(null);

  const DAY_W = 20;
  const thisYear = new Date().getFullYear();
  const minDate = `${thisYear}-01-01`;
  const maxDate = `${thisYear + 4}-12-31`;
  const totalDays = daysBetween(minDate, maxDate) + 1;

  const getLeft = (d: string) => Math.max(0, daysBetween(minDate, d)) * DAY_W;
  const getWidth = (s: string, e: string) => Math.max((daysBetween(s, e) + 1) * DAY_W, 2);

  // ② useMemo: 毎レンダーで new Date() を呼ばない
  const todayStr = useMemo(() => new Date().toISOString().split("T")[0], []);
  const todayLeft = getLeft(todayStr);

  useEffect(() => {
    if (scrollRef.current) {
      const targetLeft = todayLeft - scrollRef.current.offsetWidth / 3;
      scrollRef.current.scrollLeft = targetLeft;
      if (headerScrollRef.current) headerScrollRef.current.scrollLeft = targetLeft;
    }
  }, []);  // eslint-disable-line react-hooks/exhaustive-deps

  // ヘッダーとボディの横スクロールを同期
  const handleBodyScroll = () => {
    if (scrollRef.current && headerScrollRef.current) {
      headerScrollRef.current.scrollLeft = scrollRef.current.scrollLeft;
    }
  };

  // ② useMemo: 1825日分のループを初回のみ実行
  const calDays = useMemo(() => {
    const days: { date: string; day: number; month: number; year: number; isFirst: boolean }[] = [];
    const cur = new Date(minDate);
    for (let i = 0; i < totalDays; i++) {
      days.push({ date: cur.toISOString().split("T")[0], day: cur.getDate(), month: cur.getMonth(), year: cur.getFullYear(), isFirst: cur.getDate() === 1 });
      cur.setDate(cur.getDate() + 1);
    }
    return days;
  }, [minDate, totalDays]);

  // ② useMemo: 月スパンも初回のみ
  const months = useMemo(() => {
    const ms: { label: string; left: number; width: number }[] = [];
    let mStart = 0;
    calDays.forEach((d, i) => {
      if (d.isFirst || i === 0) mStart = i;
      const isLast = i === calDays.length - 1 || calDays[i + 1]?.isFirst;
      if (isLast) ms.push({ label: `${d.month + 1}月`, left: mStart * DAY_W, width: (i - mStart + 1) * DAY_W });
    });
    return ms;
  }, [calDays]);

  // ② useMemo: 年スパンも初回のみ
  const years = useMemo(() => {
    const ys: { year: number; left: number; width: number }[] = [];
    calDays.forEach((d, i) => {
      if (i === 0 || calDays[i - 1].year !== d.year) {
        ys.push({ year: d.year, left: i * DAY_W, width: 0 });
      }
      ys[ys.length - 1].width = (i - calDays.findIndex(c => c.year === ys[ys.length - 1].year) + 1) * DAY_W;
    });
    return ys;
  }, [calDays]);

  const LEFT_W = 240, ROW_H = 44;
  const YEAR_H = 22, MON_H = 24, DAY_H = 20;

  return (
    // overflow: clip は borderRadius を維持しつつ position:sticky をブロックしない
    <div style={{ background: "#FFFFFF", borderRadius: 14, border: "1px solid rgba(26,23,20,0.08)", overflow: "clip" as React.CSSProperties["overflow"] }}>

      {/* ヘッダー（sticky固定） — 縦スクロールでここまで来たら固定、上に戻ったら解除 */}
      <div style={{ position: "sticky", top: stickyTop ?? 0, zIndex: 20, display: "flex", boxShadow: "0 1px 0 rgba(26,23,20,0.07)" }}>
        {/* 左パネルヘッダー */}
        <div style={{ width: LEFT_W, flexShrink: 0, borderRight: "1px solid rgba(26,23,20,0.07)", height: YEAR_H + MON_H + DAY_H, background: "#F4F5F6", display: "flex", alignItems: "center", padding: "0 14px" }}>
          <span style={{ fontSize: 10, fontWeight: 700, color: "#B0A9A4", textTransform: "uppercase" as const, letterSpacing: "0.06em" }}>スプリント</span>
        </div>
        {/* カレンダーヘッダー（横スクロールをボディと同期） */}
        <div ref={headerScrollRef} style={{ flex: 1, overflowX: "hidden" }}>
          <div style={{ width: totalDays * DAY_W }}>
            {/* 年行 */}
            <div style={{ height: YEAR_H, background: "#EDEAE5", borderBottom: "1px solid rgba(26,23,20,0.08)", position: "relative" }}>
              {years.map((y, i) => (
                <div key={i} style={{ position: "absolute", left: y.left, width: y.width, height: "100%", display: "flex", alignItems: "center", padding: "0 8px", borderRight: "2px solid rgba(26,23,20,0.12)", boxSizing: "border-box" as const }}>
                  <span style={{ fontSize: 10, fontWeight: 800, color: "#6B6458", letterSpacing: "0.04em" }}>{y.year}</span>
                </div>
              ))}
            </div>
            {/* 月行 */}
            <div style={{ height: MON_H, background: "#F4F5F6", borderBottom: "1px solid rgba(26,23,20,0.07)", position: "relative" }}>
              {months.map((m, i) => (
                <div key={i} style={{ position: "absolute", left: m.left, width: m.width, height: "100%", display: "flex", alignItems: "center", padding: "0 6px", borderRight: "1px solid rgba(26,23,20,0.12)", boxSizing: "border-box" as const }}>
                  <span style={{ fontSize: 10, fontWeight: 600, color: "#9E9690", whiteSpace: "nowrap" as const }}>{m.label}</span>
                </div>
              ))}
            </div>
            {/* 日行 */}
            <div style={{ height: DAY_H, background: "#FAFAF8", borderBottom: "1px solid rgba(26,23,20,0.07)", position: "relative" }}>
              {calDays.map((d, i) => (
                <div key={i} style={{
                  position: "absolute", left: i * DAY_W, width: DAY_W, height: "100%", display: "flex", alignItems: "center", justifyContent: "center",
                  borderLeft: d.isFirst ? "1px solid rgba(26,23,20,0.15)" : "1px solid rgba(26,23,20,0.04)",
                  boxSizing: "border-box" as const,
                  background: d.date === todayStr ? "rgba(5,150,105,0.10)" : "transparent"
                }}>
                  <span style={{ fontSize: 8, color: d.date === todayStr ? "#059669" : "#B0A9A4", fontFamily: "var(--font-mono)", fontWeight: d.date === todayStr ? 700 : 400 }}>
                    {d.day}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>

      {/* ボディ */}
      <div style={{ display: "flex" }}>
        {/* 左パネル */}
        <div style={{ width: LEFT_W, flexShrink: 0, borderRight: "1px solid rgba(26,23,20,0.07)" }}>
          {sprints.map(sprint => {
            const isExp = expanded.has(sprint.id);
            const sm = getSprintStatusMeta(computeSprintStatus(sprint));
            return (
              <div key={sprint.id}>
                <div style={{ height: ROW_H, borderBottom: "1px solid rgba(26,23,20,0.05)", padding: "0 8px 0 10px", display: "flex", alignItems: "center", gap: 6, cursor: "pointer" }}
                  onClick={() => toggleSprint(sprint.id)}
                  onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = "#F9F8F6"; }}
                  onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}>
                  <ChevronDown style={{ width: 11, height: 11, color: "#B0A9A4", transform: isExp ? "rotate(0deg)" : "rotate(-90deg)", transition: "transform 0.2s", flexShrink: 0 }} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TruncatedText as="p" text={sprint.name} style={{ fontSize: 11, fontWeight: 700, color: "#1A1714" }} />
                    <div style={{ display: "flex", alignItems: "center", gap: 5, marginTop: 2 }}>
                      <span style={{ fontSize: 9, fontWeight: 700, padding: "1px 5px", borderRadius: 10, background: sm.bg, color: sm.color }}>{sm.label}</span>
                      <span style={{ fontSize: 9, color: "#B0A9A4", fontFamily: "var(--font-mono)" }}>{sprintProgress(sprint)}%</span>
                    </div>
                  </div>
                  {/* 「一括作成」の＋は廃止し、この＋のメニューへ集約した */}
                  {onCreateTicket && (() => {
                    const ticketAtLimit = plan.maxTicketsPerSprint !== null && sprint.tickets.length >= plan.maxTicketsPerSprint;
                    return (
                      <PlanTooltip text="現在のプランではこれ以上作成できません" active={ticketAtLimit}>
                        <button onClick={e => { e.stopPropagation(); if (!ticketAtLimit) createMenu.open(sprint.id, e.currentTarget); }}
                          title={ticketAtLimit ? undefined : "新規チケット"}
                          style={{ padding: 4, borderRadius: 5, border: "none", background: "transparent", cursor: ticketAtLimit ? "not-allowed" : "pointer", color: ticketAtLimit ? "#9CA3AF" : "#C9C4BB", flexShrink: 0, display: "flex", alignItems: "center", opacity: ticketAtLimit ? 0.5 : 1 }}
                          onMouseEnter={e => { if (!ticketAtLimit) { (e.currentTarget as HTMLElement).style.background = "#F5F3FF"; (e.currentTarget as HTMLElement).style.color = "#7C3AED"; } }}
                          onMouseLeave={e => { if (!ticketAtLimit) { (e.currentTarget as HTMLElement).style.background = "transparent"; (e.currentTarget as HTMLElement).style.color = "#C9C4BB"; } }}>
                          <Plus style={{ width: 11, height: 11 }} />
                          <ChevronDown style={{ width: 8, height: 8 }} />
                        </button>
                      </PlanTooltip>
                    );
                  })()}
                </div>
                {isExp && sprint.tickets.filter(t => !t.parentId).map(t => {
                  const tsm = getTicketStatusMeta(t.status);
                  const children = sprint.tickets.filter(c => c.parentId === t.id);
                  const hasChildren = children.length > 0;
                  const isTicketExpanded = expandedTickets.has(t.id);
                  const needsHours = t.status === "waiting-release" && (t.actualWorkHours == null);
                  const isHl = bulkHighlight.has(t.wbs);
                  const rowBg = isHl ? BULK_HL_BG : needsHours ? "rgba(239,68,68,0.06)" : "rgba(26,23,20,0.012)";
                  return (
                    <div key={t.id}>
                      <div data-wbs={t.wbs} onClick={() => onSelectTicket?.(t)}
                        style={{ height: TICK_ROW_H, borderBottom: "1px solid rgba(26,23,20,0.03)", padding: "0 8px 0 14px", display: "flex", alignItems: "center", gap: 5, background: rowBg, cursor: "pointer", outline: needsHours ? "1px solid rgba(239,68,68,0.25)" : "none", outlineOffset: "-1px" }}
                        onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = isHl ? "#FEF3C7" : needsHours ? "rgba(239,68,68,0.10)" : "#F0F9F5"; }}
                        onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = rowBg; }}>
                        {hasChildren ? (
                          <button onClick={e => { e.stopPropagation(); setExpandedTickets(prev => { const n = new Set(prev); n.has(t.id) ? n.delete(t.id) : n.add(t.id); return n; }); }}
                            style={{ padding: 1, border: "none", background: "transparent", cursor: "pointer", color: "#B0A9A4", display: "flex", alignItems: "center", flexShrink: 0 }}>
                            {isTicketExpanded ? <ChevronDown style={{ width: 9, height: 9 }} /> : <ChevronRight style={{ width: 9, height: 9 }} />}
                          </button>
                        ) : <span style={{ width: 11 }} />}
                        <div style={{ width: 5, height: 5, borderRadius: "50%", background: tsm.color, flexShrink: 0 }} />
                        <TruncatedText text={t.title} style={{ fontSize: 10, color: "#6B6458", flex: 1 }} />
                        {hasChildren && <GitBranch style={{ width: 8, height: 8, color: "#B0A9A4", flexShrink: 0 }} />}
                        <span style={{ fontSize: 8, fontWeight: 700, padding: "1px 5px", borderRadius: 10, background: tsm.bg, color: tsm.color, flexShrink: 0 }}>{tsm.label}</span>
                      </div>
                      {hasChildren && isTicketExpanded && children.map(child => {
                        const ctsm = getTicketStatusMeta(child.status);
                        const isChildHl = bulkHighlight.has(child.wbs);
                        const childRowBg = isChildHl ? BULK_HL_BG : "rgba(5,150,105,0.02)";
                        return (
                          <div key={child.id} data-wbs={child.wbs} onClick={() => onSelectTicket?.(child)}
                            style={{ height: TICK_ROW_H, borderBottom: "1px solid rgba(26,23,20,0.03)", padding: "0 8px 0 30px", display: "flex", alignItems: "center", gap: 5, background: childRowBg, cursor: "pointer" }}
                            onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = isChildHl ? "#FEF3C7" : "#EEF7F3"; }}
                            onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = childRowBg; }}>
                            <div style={{ width: 1, height: 10, background: "rgba(26,23,20,0.15)", flexShrink: 0 }} />
                            <div style={{ width: 4, height: 4, borderRadius: "50%", background: ctsm.color, flexShrink: 0 }} />
                            <TruncatedText text={child.title} style={{ fontSize: 9, color: "#6B6458", flex: 1 }} />
                            <span style={{ fontSize: 7, fontWeight: 700, padding: "1px 4px", borderRadius: 8, background: ctsm.bg, color: ctsm.color, flexShrink: 0 }}>{ctsm.label}</span>
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            );
          })}
        </div>

        {/* カレンダーボディ */}
        <div ref={scrollRef} style={{ flex: 1, overflowX: "auto" }} onScroll={handleBodyScroll}>
          <div style={{ width: totalDays * DAY_W, position: "relative" }}>
            {/* ① 共有グリッド線 */}
            <div style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }}>
              {calDays.map((d, i) => (
                <div key={i} style={{
                  position: "absolute", top: 0, bottom: 0, left: i * DAY_W, width: 1,
                  background: d.isFirst ? "rgba(26,23,20,0.18)" : d.day % 7 === 1 ? "rgba(26,23,20,0.07)" : "rgba(26,23,20,0.03)"
                }} />
              ))}
              <div style={{ position: "absolute", top: 0, bottom: 0, left: todayLeft, width: 2, background: "#059669", opacity: 0.6 }} />
            </div>

            {/* スプリント行 */}
            {sprints.map(sprint => {
              const isExp = expanded.has(sprint.id);
              const sm = getSprintStatusMeta(computeSprintStatus(sprint));
              const barL = sprint.startDate ? getLeft(sprint.startDate) : 0;
              const barW = sprint.startDate && sprint.endDate ? getWidth(sprint.startDate, sprint.endDate) : 0;
              const prog = sprintProgress(sprint);
              return (
                <div key={sprint.id}>
                  <div style={{ height: ROW_H, borderBottom: "1px solid rgba(26,23,20,0.05)", position: "relative" }}>
                    {sprint.startDate && sprint.endDate && (
                      <div style={{ position: "absolute", left: barL, top: "50%", transform: "translateY(-50%)", display: "flex", alignItems: "center", gap: 5, zIndex: 1 }}>
                        <div style={{ width: barW, height: 22, borderRadius: 5, background: sm.barColor + "22", border: `1.5px solid ${sm.barColor}55`, overflow: "hidden", display: "flex", alignItems: "center", position: "relative", flexShrink: 0 }}>
                          <div style={{ position: "absolute", height: "100%", width: `${prog}%`, background: sm.barColor + "55", borderRadius: 4 }} />
                          <span style={{ position: "relative", paddingLeft: 6, fontSize: 9, fontWeight: 700, color: sm.color, whiteSpace: "nowrap" as const }}>
                            {barW > 60 ? (sprint.name.length > 16 ? sprint.name.slice(0, 15) + "…" : sprint.name) : ""}
                          </span>
                        </div>
                        <span style={{ fontSize: 9, fontFamily: "var(--font-mono)", color: sm.color, fontWeight: 600, whiteSpace: "nowrap" as const }}>{formatDate(sprint.endDate)}</span>
                      </div>
                    )}
                  </div>
                  {isExp && sprint.tickets.filter(t => !t.parentId).map(t => {
                    const children = sprint.tickets.filter(c => c.parentId === t.id);
                    const isTicketExpanded = expandedTickets.has(t.id);

                    return (
                      <div key={t.id}>
                        <div style={{ height: TICK_ROW_H, borderBottom: "1px solid rgba(26,23,20,0.03)", position: "relative", display: "flex", alignItems: "center", background: bulkHighlight.has(t.wbs) ? BULK_HL_BG : "rgba(26,23,20,0.012)" }}>
                          <TicketBars t={t} actual={actualSpan(t)} minDate={minDate} dayW={DAY_W} />
                        </div>
                        {children.length > 0 && isTicketExpanded && children.map(child => {
                          return (
                            <div key={child.id} style={{ height: TICK_ROW_H, borderBottom: "1px solid rgba(26,23,20,0.03)", position: "relative", display: "flex", alignItems: "center", background: bulkHighlight.has(child.wbs) ? BULK_HL_BG : "rgba(5,150,105,0.02)" }}>
                              {/* 完了日時が無い子は、親の完了日を使う */}
                              <TicketBars t={child} child actual={actualSpan(child, closeDateOf(t))} minDate={minDate} dayW={DAY_W} />
                            </div>
                          );
                        })}
                      </div>
                    );
                  })}
                </div>
              );
            })}
          </div>
        </div>
      </div>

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

// 親チケット・子チケットの線の見た目。planH2・actualH は、予定と実績を上下2段に並べるときの高さ（タイムラインと同じ）
const BAR_LOOK = {
  ticket: { planH: 12, planH2: 10, actualH: 7, font: 8, date: "#9E9690", bg: "25", border: "50", fill: "55" },
  child: { planH: 9, planH2: 8, actualH: 6, font: 7, date: "#B0A9A4", bg: "20", border: "40", fill: "50" },
} as const;

/** チケット1行の線。予定（開始日〜期限日）と実績（着手〜完了）の両方があれば、上に予定・下に実績の2段にする */
function TicketBars({ t, child = false, actual, minDate, dayW }: {
  t: SprintTicket; child?: boolean; actual: ActualSpan | null;
  /** カレンダーの最初の日 */
  minDate: string; dayW: number;
}) {
  const look = BAR_LOOK[child ? "child" : "ticket"];
  const sm = getTicketStatusMeta(t.status);
  const left = (d: string) => Math.max(0, daysBetween(minDate, d)) * dayW;
  const width = (s: string, e: string) => Math.max((daysBetween(s, e) + 1) * dayW, 2);

  // 実績がすべてカレンダーより前なら、線の代わりに左端の注記を出す
  const before = !!actual && actual.end < minDate;
  // 予定もすべて前のときは、1月に誤った線を出さない（予定だけのチケットは今までどおり）
  const hasPlan = !!(t.startDate && t.dueDate) && !(before && t.dueDate < minDate);
  const two = hasPlan && !!actual;
  const planH = two ? look.planH2 : look.planH;
  const progress = t.status === "on-hold" || t.status === "withdrawn" ? 0 : TERMINAL.includes(t.status) ? 100 : t.progress;
  const mono = { fontSize: look.font, fontFamily: "var(--font-mono)", whiteSpace: "nowrap" } as const;

  return (
    <>
      {hasPlan && (
        <div style={{ position: "absolute", left: left(t.startDate), display: "flex", alignItems: "center", gap: 4, zIndex: 1,
          ...(two ? { top: TICK_ROW_H / 2 - planH - 1, height: planH, lineHeight: 1 } : { top: "50%", transform: "translateY(-50%)" }) }}>
          <div style={{ width: width(t.startDate, t.dueDate), height: planH, borderRadius: 3, background: sm.color + look.bg, border: `1px solid ${sm.color}${look.border}`, overflow: "hidden", flexShrink: 0, position: "relative" }}>
            <div style={{ height: "100%", width: `${progress}%`, background: sm.color + look.fill, borderRadius: 2 }} />
          </div>
          <span style={{ ...mono, color: look.date }}>{formatDate(t.dueDate)}</span>
          {!child && <span style={{ fontSize: 8, fontWeight: 700, padding: "1px 4px", borderRadius: 8, background: sm.bg, color: sm.color, whiteSpace: "nowrap" }}>{sm.label}</span>}
        </div>
      )}
      {actual && !before && (
        <div data-actual="" style={{ position: "absolute", left: left(actual.start), top: two ? TICK_ROW_H / 2 + 1 : (TICK_ROW_H - look.actualH) / 2, height: look.actualH, lineHeight: 1, display: "flex", alignItems: "center", gap: 4, zIndex: 2 }}>
          {/* カレンダーより前から始まるものは、範囲の中だけ線を出す。完了日を親から借りているものは、点線で薄くして区別する */}
          <div style={{ width: width(actual.start < minDate ? minDate : actual.start, actual.end), height: look.actualH, borderRadius: 2, flexShrink: 0,
            background: sm.color + (actual.fallback ? "66" : "CC"), border: `1px ${actual.fallback ? "dotted" : "solid"} ${sm.color}` }} />
          <span style={{ ...mono, color: "#9E9690" }}>実 {formatDate(actual.end)}{actual.fallback ? "（親）" : ""}</span>
        </div>
      )}
      {before && <EdgeNote side="left" offsetY={two ? 8 : 0}>◀ {formatDate(actual.start)} – {formatDate(actual.end)}</EdgeNote>}
      {!hasPlan && !actual && <EdgeNote side="left" italic>日程未設定</EdgeNote>}
    </>
  );
}
