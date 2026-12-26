import { useState, useEffect, useRef, useCallback } from "react";
import { Search, X, Hash, Layers, FolderKanban, Users, MessageSquare, AlignLeft, BookOpen, FileText, ChevronDown, ChevronUp } from "lucide-react";
import { useNavigate } from "react-router";
import { useAuth } from "@/app/contexts/AuthContext";
import { useOrg } from "@/app/contexts/OrgContext";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { PROJECTS, SPRINTS, MEMBERS } from "@/app/data/mock";
import { htmlToText } from "@/app/lib/helpers";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { isArchivedRow } from "@/app/lib/projectArchive";
import { InlineLoading } from "@/app/components/shared/PageLoader";

interface TicketResult {
  type: "ticket";
  id: string;
  title: string;
  wbs: string;
  status: string;
  projectSlug: string;
  projectName: string;
  sprintId: string;
  sprintName: string;
}
interface SprintResult {
  type: "sprint";
  id: string;
  identifier: string;
  name: string;
  status: string;
  projectSlug: string;
  projectName: string;
}
interface ProjectResult {
  type: "project";
  id: string;
  slug: string;
  name: string;
  client: string;
  status: string;
}
interface MemberResult {
  type: "member";
  id: string;
  name: string;
  email: string;
  role: string;
}
interface CommentResult {
  type: "comment";
  id: string;
  content: string;
  ticketId: string;
  ticketWbs: string;
  ticketTitle: string;
  sprintId: string;
  projectSlug: string;
  projectName: string;
  sprintName: string;
}
interface DescriptionResult {
  type: "description";
  id: string;
  title: string;
  wbs: string;
  status: string;
  sprintId: string;
  sprintName: string;
  projectSlug: string;
  projectName: string;
  snippet: string;
}
interface WikiResult {
  type: "wiki";
  id: string;
  title: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
  snippet: string;
}
interface MinuteResult {
  type: "minute";
  id: string;
  title: string;
  meetingDate: string;
  createdAt: string;
  projectId: string;
  projectSlug: string;
  projectName: string;
}
type SearchResult = TicketResult | SprintResult | ProjectResult | MemberResult | CommentResult | DescriptionResult | WikiResult | MinuteResult;
interface SearchResults {
  tickets: TicketResult[];
  sprints: SprintResult[];
  projects: ProjectResult[];
  members: MemberResult[];
  comments: CommentResult[];
  descriptions: DescriptionResult[];
  wikis: WikiResult[];
  minutes: MinuteResult[];
}

function toMinuteSlug(createdAt: string | null | undefined): string {
  if (!createdAt) return "";
  const m = createdAt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return "";
  return `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}`;
}

const STATUS_LABELS: Record<string, string> = {
  "todo": "未着手", "in-progress": "進行中", "in-review": "レビュー中",
  "review-done": "レビュー完了", "stg-test": "STGテスト", "uat": "UAT", "verifying": "動作確認待ち",
  "implemented": "実装完了", "paused": "実装中断（コメントあり）",
  "done": "完了", "closed": "クローズ", "planning": "計画中",
  "active": "進行中", "completed": "完了", "delayed": "遅延", "on-hold": "保留",
};

const ROLE_LABELS: Record<string, string> = {
  "admin": "管理者", "project-manager": "PM", "developer": "開発者",
  "designer": "デザイナー", "tester": "テスター",
};

// モック検索処理（検索上限を拡大）
function searchMock(query: string, userName: string, userRole: string): SearchResults {
  const q = query.toLowerCase();
  const isAdmin = userRole === "admin" || userRole === "project-manager" || userRole === "owner";
  const accessible = isAdmin ? PROJECTS : PROJECTS.filter(p => p.members.includes(userName));
  const accessibleIds = new Set(accessible.map(p => p.id));

  const projects: ProjectResult[] = accessible
    .filter(p => p.name.toLowerCase().includes(q) || p.client.toLowerCase().includes(q))
    .map(p => ({ type: "project", id: p.id, slug: p.slug ?? p.id, name: p.name, client: p.client, status: p.status }));

  const accessibleSprints = SPRINTS.filter(s => accessibleIds.has(s.projectId));
  const sprints: SprintResult[] = accessibleSprints
    .filter(s => s.name.toLowerCase().includes(q) || s.goal.toLowerCase().includes(q))
    .map(s => {
      const proj = PROJECTS.find(p => p.id === s.projectId);
      return { type: "sprint", id: s.id, identifier: s.identifier ?? "", name: s.name, status: s.status, projectSlug: proj?.slug ?? proj?.id ?? "", projectName: proj?.name ?? "" };
    });

  const tickets: TicketResult[] = [];
  for (const s of accessibleSprints) {
    const proj = PROJECTS.find(p => p.id === s.projectId);
    for (const t of s.tickets) {
      if (t.title.toLowerCase().includes(q) || t.wbs.toLowerCase().includes(q)) {
        tickets.push({ type: "ticket", id: t.id, title: t.title, wbs: t.wbs, status: t.status, projectSlug: proj?.slug ?? proj?.id ?? "", projectName: proj?.name ?? "", sprintId: s.id, sprintName: s.name });
      }
    }
  }

  const members: MemberResult[] = MEMBERS
    .filter(m => m.name.toLowerCase().includes(q) || m.email.toLowerCase().includes(q))
    .map(m => ({ type: "member", id: m.id, name: m.name, email: m.email, role: m.role }));

  return { tickets, sprints, projects, members, comments: [], descriptions: [], wikis: [], minutes: [] };
}

const EMPTY: SearchResults = { tickets: [], sprints: [], projects: [], members: [], comments: [], descriptions: [], wikis: [], minutes: [] };

/** 各カテゴリの1行目（チケット名・PJ名・ページ名…）。見切れたらマウスオーバーで全文を出す */
const TITLE_STYLE: React.CSSProperties = { fontSize: 13, color: "#1A1714", fontWeight: 500, flex: 1 };

export function GlobalSearch() {
  const { userName, userRole, userOrgId } = useAuth();
  const { selectedOrgId } = useOrg();
  const navigate = useNavigate();
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<SearchResults>(EMPTY);
  const [isOpen, setIsOpen] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  
  // 各カテゴリごとの「もっと見る（アコーディオン）」開閉ステート
  const [expandedCategories, setExpandedCategories] = useState<Record<string, boolean>>({});

  const inputRef = useRef<HTMLInputElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const isAdmin = userRole === "admin" || userRole === "project-manager" || userRole === "owner";

  const hasResults = results.tickets.length + results.descriptions.length + results.comments.length + results.sprints.length + results.projects.length + results.members.length + results.wikis.length + results.minutes.length > 0;

  const toggleCategory = (categoryKey: string) => {
    setExpandedCategories(prev => ({ ...prev, [categoryKey]: !prev[categoryKey] }));
  };

  const doSearch = useCallback(async (q: string) => {
    if (q.length < 2) {
      setResults(EMPTY);
      setIsOpen(false);
      return;
    }
    setIsLoading(true);
    setIsOpen(true);
    setExpandedCategories({}); // 新規検索時にアコーディオン状態を初期化

    if (!isSupabaseEnabled) {
      setResults(searchMock(q, userName, userRole));
      setIsLoading(false);
      return;
    }

    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      // archived_at（BRU25-012）は後から足した列なので名指しせず * で読む（列が無い環境でも動くように）
      let projQuery = supabase!.from("projects").select("*, sprints(id, name, status, project_id, identifier)");
      if (userRole === "owner") {
        if (selectedOrgId) projQuery = projQuery.eq("organization_id", selectedOrgId);
      } else if (userOrgId) {
        projQuery = projQuery.or(`organization_id.eq.${userOrgId},organization_id.is.null`);
      }
      const { data: rawProjData } = await projQuery as { data: any[] | null };
      // BRU25-012 アーカイブしたプロジェクトは、プロジェクト・スプリント・チケット・Wiki・議事録とも結果に出さない
      const projData = (rawProjData ?? []).filter(p => !isArchivedRow(p));
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const accessible: any[] = isAdmin ? (projData ?? []) : (projData ?? []).filter(p => Array.isArray(p.members) && p.members.includes(userName));
      const sprintIds: string[] = accessible.flatMap(p => (p.sprints ?? []).map((s: { id: string }) => s.id));

      const ql = q.toLowerCase();
      const projectResults: ProjectResult[] = accessible
        .filter(p => p.name.toLowerCase().includes(ql) || (p.client ?? "").toLowerCase().includes(ql))
        .map(p => ({ type: "project", id: p.id, slug: p.slug ?? p.id, name: p.name, client: p.client ?? "", status: p.status }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const sprintMap = new Map<string, { id: string; identifier: string; name: string; status: string; projectSlug: string; projectName: string }>();
      for (const p of accessible) {
        for (const s of (p.sprints ?? [])) {
          sprintMap.set(s.id, { id: s.id, identifier: s.identifier ?? "", name: s.name, status: s.status, projectSlug: p.slug ?? p.id, projectName: p.name });
        }
      }

      const sprintResults: SprintResult[] = Array.from(sprintMap.values())
        .filter(s => s.name.toLowerCase().includes(ql))
        .map(s => ({ type: "sprint" as const, id: s.id, identifier: s.identifier, name: s.name, status: s.status, projectSlug: s.projectSlug, projectName: s.projectName }));

      const accessibleProjectIds = accessible.map(p => p.id);
      const projectLookup = new Map(accessible.map(p => [p.id, { slug: p.slug ?? p.id, name: p.name }]));

      // 🌟 50件まで上限を拡大して検索（ヒット漏れを解消）
      const [ticketResp, memberResp, rawCommentResp, wikiResp, minuteResp] = await Promise.all([
        sprintIds.length > 0
          ? supabase!.from("sprint_tickets").select("id, title, wbs, status, sprint_id, description").or(`title.ilike.%${q}%,wbs.ilike.%${q}%,description.ilike.%${q}%`).in("sprint_id", sprintIds).limit(50)
          : Promise.resolve({ data: [] }),
        (() => {
          let mq = supabase!.from("profiles").select("id, name, email, role").or(`name.ilike.%${q}%,email.ilike.%${q}%`).limit(20);
          if (userRole === "owner") { if (selectedOrgId) mq = mq.eq("organization_id", selectedOrgId); }
          else if (userOrgId) mq = mq.eq("organization_id", userOrgId);
          return mq;
        })(),
        sprintIds.length > 0
          ? supabase!.from("ticket_comments").select("id, content, ticket_id").eq("comment_type", "comment").ilike("content", `%${q}%`).limit(30)
          : Promise.resolve({ data: [] }),
        accessibleProjectIds.length > 0
          ? supabase!.from("wiki_pages").select("id, title, content, project_id").eq("is_folder", false).in("project_id", accessibleProjectIds).or(`title.ilike.%${q}%,content.ilike.%${q}%`).limit(20)
          : Promise.resolve({ data: [] }),
        accessibleProjectIds.length > 0
          ? supabase!.from("meeting_minutes").select("id, title, meeting_date, content, project_id, created_at").eq("is_folder", false).in("project_id", accessibleProjectIds).or(`title.ilike.%${q}%,content.ilike.%${q}%`).limit(20)
          : Promise.resolve({ data: [] }),
      ]);

      const ticketResults: TicketResult[] = [];
      const descriptionResults: DescriptionResult[] = [];
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      for (const t of (ticketResp.data ?? []) as any[]) {
        const sprint = sprintMap.get(t.sprint_id);
        const titleOrWbs = t.title.toLowerCase().includes(ql) || (t.wbs ?? "").toLowerCase().includes(ql);
        if (titleOrWbs) {
          ticketResults.push({ type: "ticket", id: t.id, title: t.title, wbs: t.wbs ?? "", status: t.status, sprintId: t.sprint_id, sprintName: sprint?.name ?? "", projectSlug: sprint?.projectSlug ?? "", projectName: sprint?.projectName ?? "" });
        } else {
          const snippet = htmlToText(t.description ?? "").slice(0, 70);
          descriptionResults.push({ type: "description", id: t.id, title: t.title, wbs: t.wbs ?? "", status: t.status, sprintId: t.sprint_id, sprintName: sprint?.name ?? "", projectSlug: sprint?.projectSlug ?? "", projectName: sprint?.projectName ?? "", snippet });
        }
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const memberResults: MemberResult[] = (memberResp.data ?? []).map((m: any) => ({ type: "member", id: m.id, name: m.name, email: m.email, role: m.role }));

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const rawComments = (rawCommentResp.data ?? []) as any[];
      const commentTicketIds = [...new Set(rawComments.map(c => c.ticket_id).filter(Boolean))];
      let commentResults: CommentResult[] = [];
      if (commentTicketIds.length > 0) {
        const { data: ctData } = await supabase!.from("sprint_tickets").select("id, wbs, title, sprint_id").in("id", commentTicketIds).in("sprint_id", sprintIds);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const ctMap = new Map<string, any>((ctData ?? []).map((t: any) => [t.id, t]));
        commentResults = rawComments
          .filter(c => ctMap.has(c.ticket_id))
          .map(c => {
            const ticket = ctMap.get(c.ticket_id);
            const sprint = sprintMap.get(ticket.sprint_id);
            return { type: "comment" as const, id: c.id, content: c.content, ticketId: c.ticket_id, ticketWbs: ticket.wbs ?? "", ticketTitle: ticket.title ?? "", sprintId: ticket.sprint_id, projectSlug: sprint?.projectSlug ?? "", projectName: sprint?.projectName ?? "", sprintName: sprint?.name ?? "" };
          });
      }

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const wikiResults: WikiResult[] = (wikiResp.data ?? []).map((w: any) => {
        const proj = projectLookup.get(w.project_id);
        const snippet = htmlToText(w.content ?? "").slice(0, 70);
        return { type: "wiki" as const, id: w.id, title: w.title || "無題のページ", projectId: w.project_id, projectSlug: proj?.slug ?? "", projectName: proj?.name ?? "", snippet };
      });

      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const minuteResults: MinuteResult[] = (minuteResp.data ?? []).map((m: any) => {
        const proj = projectLookup.get(m.project_id);
        return { type: "minute" as const, id: m.id, title: m.title || "新規議事録", meetingDate: m.meeting_date ?? "", createdAt: m.created_at ?? "", projectId: m.project_id, projectSlug: proj?.slug ?? "", projectName: proj?.name ?? "" };
      });

      setResults({ tickets: ticketResults, sprints: sprintResults, projects: projectResults, members: memberResults, comments: commentResults, descriptions: descriptionResults, wikis: wikiResults, minutes: minuteResults });
    } catch {
      setResults(EMPTY);
    } finally {
      setIsLoading(false);
    }
  }, [userName, userRole, userOrgId, selectedOrgId, isAdmin]);

  useEffect(() => {
    if (debounceRef.current) clearTimeout(debounceRef.current);
    debounceRef.current = setTimeout(() => doSearch(query), 300);
    return () => { if (debounceRef.current) clearTimeout(debounceRef.current); };
  }, [query, doSearch]);

  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) setIsOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  const clearQuery = () => {
    setQuery("");
    setResults(EMPTY);
    setIsOpen(false);
    inputRef.current?.focus();
  };

  const handleSelect = (result: SearchResult) => {
    setIsOpen(false);
    setQuery("");
    switch (result.type) {
      case "ticket":
        navigate(`/${result.projectSlug}/${result.wbs}`);
        break;
      case "description":
        navigate(`/${result.projectSlug}/${result.wbs}?anchor=description`);
        break;
      case "comment":
        navigate(`/${result.projectSlug}/${result.ticketWbs}?anchor=comment:${result.id}`);
        break;
      case "sprint":
        // チケット一覧(スプリント詳細)画面は廃止したので、スプリント一覧へ送る
        navigate(`/${result.projectSlug}`);
        break;
      case "project":
        navigate(`/${result.slug}`);
        break;
      case "member":
        navigate("/members", { state: { highlightMemberId: result.id } });
        break;
      case "wiki":
        navigate(`/${result.projectSlug}/wiki/${result.id}`);
        break;
      case "minute":
        navigate(`/${result.projectSlug}/minutes/${toMinuteSlug(result.createdAt) || result.id}`);
        break;
    }
  };

  const avatarInitial = (name: string) => name.charAt(0);

  const CategoryHeader = ({ icon, label, color, showBorder, count }: { icon: React.ReactNode; label: string; color: string; showBorder: boolean; count: number }) => (
    <div style={{ padding: "9px 14px 5px", display: "flex", alignItems: "center", justifyContent: "space-between", borderTop: showBorder ? "1px solid rgba(26,23,20,0.07)" : undefined, background: "#FAFAFA" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
        {icon}
        <span style={{ fontSize: 10, fontWeight: 700, color, letterSpacing: "0.06em", textTransform: "uppercase" }}>{label}</span>
      </div>
      <span style={{ fontSize: 10, fontWeight: 600, color: "#9CA3AF" }}>{count}件</span>
    </div>
  );

  const ResultRow = ({ onClick, hoverColor, children }: { onClick: () => void; hoverColor: string; children: React.ReactNode }) => (
    <div
      onClick={onClick}
      style={{ padding: "7px 14px", cursor: "pointer", transition: "background 0.1s", borderTop: "1px solid rgba(26,23,20,0.04)" }}
      onMouseEnter={e => { (e.currentTarget as HTMLElement).style.background = hoverColor; }}
      onMouseLeave={e => { (e.currentTarget as HTMLElement).style.background = "transparent"; }}
    >
      {children}
    </div>
  );

  // 🌟 アコーディオン展開ボタンのコンポーネント
  const MoreButton = ({ totalCount, isExpanded, onToggle }: { totalCount: number; isExpanded: boolean; onToggle: () => void }) => (
    <button
      onClick={onToggle}
      style={{
        width: "100%",
        padding: "6px 14px",
        fontSize: 11,
        fontWeight: 600,
        color: "#059669",
        background: "#F0FDF4",
        border: "none",
        borderTop: "1px solid rgba(5,150,105,0.1)",
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        gap: 4,
        transition: "background 0.15s"
      }}
      onMouseEnter={e => (e.currentTarget.style.background = "#DCFCE7")}
      onMouseLeave={e => (e.currentTarget.style.background = "#F0FDF4")}
    >
      {isExpanded ? (
        <>閉じる <ChevronUp style={{ width: 12, height: 12 }} /></>
      ) : (
        <>もっとみる (全{totalCount}件) <ChevronDown style={{ width: 12, height: 12 }} /></>
      )}
    </button>
  );

  // カテゴリごとのレンダリングヘルパー（初期表示3件 + アコーディオン対応）
  const renderCategoryList = <T,>(
    items: T[],
    categoryKey: string,
    renderItem: (item: T) => React.ReactNode
  ) => {
    const isExpanded = !!expandedCategories[categoryKey];
    const visibleItems = isExpanded ? items : items.slice(0, 3);
    const hasMore = items.length > 3;

    return (
      <div>
        {visibleItems.map(renderItem)}
        {hasMore && (
          <MoreButton
            totalCount={items.length}
            isExpanded={isExpanded}
            onToggle={() => toggleCategory(categoryKey)}
          />
        )}
      </div>
    );
  };

  return (
    <div ref={containerRef} style={{ flex: 1, maxWidth: 440, position: "relative" }}>
      <div style={{ position: "relative" }}>
        <Search style={{ position: "absolute", left: 10, top: "50%", transform: "translateY(-50%)", width: 13, height: 13, color: query ? "#059669" : "#C9C4BB", pointerEvents: "none", transition: "color 0.15s" }} />
        <input
          ref={inputRef}
          value={query}
          onChange={e => setQuery(e.target.value)}
          onFocus={e => {
            e.currentTarget.style.background = "#fff";
            e.currentTarget.style.borderColor = "rgba(5,150,105,0.30)";
            e.currentTarget.style.boxShadow = "0 0 0 3px rgba(5,150,105,0.08)";
            if (query.length >= 2) setIsOpen(true);
          }}
          onBlur={e => {
            e.currentTarget.style.background = "#F4F5F6";
            e.currentTarget.style.borderColor = "transparent";
            e.currentTarget.style.boxShadow = "none";
          }}
          onKeyDown={e => { if (e.key === "Escape") { setIsOpen(false); e.currentTarget.blur(); } }}
          placeholder="チケット・スプリント・プロジェクト・メンバーを検索"
          style={{ width: "100%", background: "#F4F5F6", border: "1px solid transparent", borderRadius: 8, padding: "6px 30px 6px 30px", fontSize: 12, color: "#1A1714", outline: "none", transition: "all 0.15s", boxSizing: "border-box" }}
        />
        {query && (
          <button
            onMouseDown={e => e.preventDefault()}
            onClick={clearQuery}
            style={{ position: "absolute", right: 8, top: "50%", transform: "translateY(-50%)", border: "none", background: "none", cursor: "pointer", padding: 2, color: "#A09790", display: "flex", alignItems: "center", borderRadius: 4 }}
          >
            <X style={{ width: 12, height: 12 }} />
          </button>
        )}
      </div>

      {isOpen && (
        <div
          style={{ position: "absolute", top: "calc(100% + 6px)", left: 0, right: 0, background: "#fff", borderRadius: 12, boxShadow: "0 8px 32px rgba(0,0,0,0.14), 0 2px 8px rgba(0,0,0,0.05)", border: "1px solid rgba(26,23,20,0.08)", zIndex: 9999, overflow: "hidden", maxHeight: 520, overflowY: "auto" }}
        >
          {isLoading ? (
            <div style={{ padding: "22px 16px", textAlign: "center", color: "#A09790", fontSize: 12 }}><InlineLoading label="検索中" /></div>
          ) : hasResults ? (
            <>
              {/* チケット一覧 */}
              {results.tickets.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<Hash style={{ width: 10, height: 10, color: "#059669" }} />}
                    label="チケット"
                    color="#059669"
                    showBorder={false}
                    count={results.tickets.length}
                  />
                  {renderCategoryList(results.tickets, "tickets", t => (
                    <ResultRow key={t.id} onClick={() => handleSelect(t)} hoverColor="#F0FDF8">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "#9E9690", minWidth: 34, flexShrink: 0 }}>{t.wbs}</span>
                        <TruncatedText text={t.title} style={TITLE_STYLE} />
                        <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{STATUS_LABELS[t.status] ?? t.status}</span>
                      </div>
                      <div style={{ marginLeft: 42, fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{t.projectName} / {t.sprintName}</div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* 詳細記載 */}
              {results.descriptions.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<AlignLeft style={{ width: 10, height: 10, color: "#6366F1" }} />}
                    label="詳細記載"
                    color="#6366F1"
                    showBorder={results.tickets.length > 0}
                    count={results.descriptions.length}
                  />
                  {renderCategoryList(results.descriptions, "descriptions", d => (
                    <ResultRow key={d.id} onClick={() => handleSelect(d)} hoverColor="#EEF2FF">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "#9E9690", minWidth: 34, flexShrink: 0 }}>{d.wbs}</span>
                        <TruncatedText text={d.title} style={TITLE_STYLE} />
                        <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{STATUS_LABELS[d.status] ?? d.status}</span>
                      </div>
                      <div style={{ marginLeft: 42, fontSize: 11, color: "#B0A9A4", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{d.snippet}</div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* コメント */}
              {results.comments.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<MessageSquare style={{ width: 10, height: 10, color: "#0891B2" }} />}
                    label="コメント"
                    color="#0891B2"
                    showBorder={results.tickets.length + results.descriptions.length > 0}
                    count={results.comments.length}
                  />
                  {renderCategoryList(results.comments, "comments", c => {
                    const body = htmlToText(c.content);
                    return (
                      <ResultRow key={c.id} onClick={() => handleSelect(c)} hoverColor="#ECFEFF">
                        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                          <span style={{ fontFamily: "var(--font-mono)", fontSize: 10, color: "#9E9690", minWidth: 34, flexShrink: 0 }}>{c.ticketWbs}</span>
                          {/* 60文字で切っているので、続きはマウスオーバーで（コメントは長いので300文字まで） */}
                          <TruncatedText style={TITLE_STYLE} always={body.length > 60}
                            text={body.slice(0, 300) || c.ticketTitle}>
                            {body.slice(0, 60) || c.ticketTitle}
                          </TruncatedText>
                        </div>
                        <div style={{ marginLeft: 42, fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{c.ticketTitle} · {c.projectName} / {c.sprintName}</div>
                      </ResultRow>
                    );
                  })}
                </div>
              )}

              {/* スプリント */}
              {results.sprints.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<Layers style={{ width: 10, height: 10, color: "#7C3AED" }} />}
                    label="スプリント"
                    color="#7C3AED"
                    showBorder={results.tickets.length + results.descriptions.length + results.comments.length > 0}
                    count={results.sprints.length}
                  />
                  {renderCategoryList(results.sprints, "sprints", s => (
                    <ResultRow key={s.id} onClick={() => handleSelect(s)} hoverColor="#F5F3FF">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <TruncatedText text={s.name} style={TITLE_STYLE} />
                        <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{STATUS_LABELS[s.status] ?? s.status}</span>
                      </div>
                      <div style={{ fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{s.projectName}</div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* プロジェクト */}
              {results.projects.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<FolderKanban style={{ width: 10, height: 10, color: "#D97706" }} />}
                    label="プロジェクト"
                    color="#D97706"
                    showBorder={results.tickets.length + results.descriptions.length + results.comments.length + results.sprints.length > 0}
                    count={results.projects.length}
                  />
                  {renderCategoryList(results.projects, "projects", p => (
                    <ResultRow key={p.id} onClick={() => handleSelect(p)} hoverColor="#FFFBEB">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <TruncatedText text={p.name} style={TITLE_STYLE} />
                        <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{STATUS_LABELS[p.status] ?? p.status}</span>
                      </div>
                      <div style={{ fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{p.client}</div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* メンバー */}
              {results.members.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<Users style={{ width: 10, height: 10, color: "#0891B2" }} />}
                    label="メンバー"
                    color="#0891B2"
                    showBorder={results.tickets.length + results.descriptions.length + results.comments.length + results.sprints.length + results.projects.length > 0}
                    count={results.members.length}
                  />
                  {renderCategoryList(results.members, "members", m => (
                    <ResultRow key={m.id} onClick={() => handleSelect(m)} hoverColor="#ECFEFF">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <div style={{ width: 22, height: 22, borderRadius: "50%", background: "#E0F2FE", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11, fontWeight: 700, color: "#0891B2", flexShrink: 0 }}>
                          {avatarInitial(m.name)}
                        </div>
                        <div style={{ flex: 1, minWidth: 0 }}>
                          <div style={{ fontSize: 13, color: "#1A1714", fontWeight: 500 }}>{m.name}</div>
                          <div style={{ fontSize: 11, color: "#B0A9A4" }}>{m.email}</div>
                        </div>
                        <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{ROLE_LABELS[m.role] ?? m.role}</span>
                      </div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* Wiki */}
              {results.wikis.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<BookOpen style={{ width: 10, height: 10, color: "#7C3AED" }} />}
                    label="Wiki"
                    color="#7C3AED"
                    showBorder={results.tickets.length + results.descriptions.length + results.comments.length + results.sprints.length + results.projects.length + results.members.length > 0}
                    count={results.wikis.length}
                  />
                  {renderCategoryList(results.wikis, "wikis", w => (
                    <ResultRow key={w.id} onClick={() => handleSelect(w)} hoverColor="#F5F3FF">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <TruncatedText text={w.title} style={TITLE_STYLE} />
                      </div>
                      {w.snippet && (
                        <div style={{ fontSize: 11, color: "#B0A9A4", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{w.snippet}</div>
                      )}
                      <div style={{ fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{w.projectName}</div>
                    </ResultRow>
                  ))}
                </div>
              )}

              {/* 議事録 */}
              {results.minutes.length > 0 && (
                <div>
                  <CategoryHeader
                    icon={<FileText style={{ width: 10, height: 10, color: "#0891B2" }} />}
                    label="議事録"
                    color="#0891B2"
                    showBorder={results.tickets.length + results.descriptions.length + results.comments.length + results.sprints.length + results.projects.length + results.members.length + results.wikis.length > 0}
                    count={results.minutes.length}
                  />
                  {renderCategoryList(results.minutes, "minutes", m => (
                    <ResultRow key={m.id} onClick={() => handleSelect(m)} hoverColor="#ECFEFF">
                      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                        <TruncatedText text={m.title} style={TITLE_STYLE} />
                        {m.meetingDate && (
                          <span style={{ fontSize: 10, color: "#9E9690", flexShrink: 0 }}>{m.meetingDate}</span>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: "#B0A9A4", marginTop: 1 }}>{m.projectName}</div>
                    </ResultRow>
                  ))}
                </div>
              )}
            </>
          ) : (
            <div style={{ padding: "22px 16px", textAlign: "center" as const }}>
              <p style={{ fontSize: 13, color: "#6B7280", margin: 0 }}>「{query}」に一致する結果がありません</p>
              <p style={{ fontSize: 11, color: "#B0A9A4", marginTop: 4 }}>別のキーワードでお試しください</p>
            </div>
          )}
        </div>
      )}
    </div>
  );
}