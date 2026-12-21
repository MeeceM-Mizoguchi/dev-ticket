// チケット詳細の「ブランチ」（ENHA2-061-8）。どの開発ブランチで実装し、どの親のブランチまで入ったかを出す。
// DB の記録が無いチケットでは GitHub を呼ばない。この欄の読み込みは、ほかの欄（子チケットなど）の表示を待たせない（BUG-04）。
import { useEffect, useState, type CSSProperties, type ReactNode } from "react";
import { ExternalLink, GitBranch } from "lucide-react";
import { useGithubAccess } from "@/app/hooks/useGithubAccess";
import { reachesProd } from "@/app/lib/githubFlow";
import { supabase } from "@/lib/supabase";
import type { TicketStatus } from "@/app/types";
import { C, Code, MONO } from "./parts";
import { useFlowState } from "./useFlowState";
import { InlineLoading } from "@/app/components/shared/PageLoader";

interface Rec { repo: string; ownerId: string }

export function TicketBranchSection({ projectId, projectSlug, ticketId, parentId, status }: {
  projectId: string; projectSlug?: string; ticketId: string; parentId?: string | null; status: TicketStatus;
}) {
  const access = useGithubAccess(projectSlug || projectId);
  const visible = access.linked && !!access.level && access.level !== "none";
  /** null … 読み込み中／"off" … DB の準備がまだ（欄ごと出さない） */
  const [recs, setRecs] = useState<Rec[] | "off" | null>(null);

  useEffect(() => { setRecs(null); }, [ticketId]);
  // ステータスが変わったときも、裏で記録を見直す
  useEffect(() => {
    if (!visible || !supabase) return;
    let alive = true;
    void (async () => {
      // PR を作ったブランチだけ。「AIで実装」で手順をコピーしただけの記録（implemented_at が空）は出さない（KAIZEN202612-072）
      const { data, error } = await supabase!.from("github_flow_branch_tickets")
        .select("ticket_id, branch_id")
        .eq("project_id", projectId).in("ticket_id", parentId ? [ticketId, parentId] : [ticketId])
        .not("implemented_at", "is", null)
        .order("created_at", { ascending: true }).order("branch_id", { ascending: true });
      if (!alive) return;
      if (error) { setRecs(prev => prev ?? "off"); return; }
      const rows = (data ?? []) as { ticket_id: string; branch_id: number }[];
      // 子チケットは親のブランチで実装するので、自分の記録が無ければ親の記録を出す
      const ownerId = rows.some(r => r.ticket_id === ticketId) ? ticketId : parentId ?? ticketId;
      const ids = rows.filter(r => r.ticket_id === ownerId).map(r => r.branch_id);
      if (!ids.length) { setRecs([]); return; }
      const { data: branches, error: branchError } = await supabase!.from("github_flow_branches")
        .select("id, repo").in("id", ids).order("id", { ascending: true });
      if (!alive) return;
      if (branchError) { setRecs(prev => prev ?? "off"); return; }
      setRecs(Array.from(new Set(((branches ?? []) as { repo: string }[]).map(b => b.repo))).map(repo => ({ repo, ownerId })));
    })();
    return () => { alive = false; };
  }, [visible, projectId, ticketId, parentId, status]);

  if (!visible || recs === "off") return null;
  const sub = (t: ReactNode) => <p style={{ fontSize: 12, color: C.sub, lineHeight: 1.7 }}>{t}</p>;
  return (
    <div data-ticket-branch="" style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 12, padding: "14px 16px", background: "#FFF" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8 }}>
        <GitBranch size={13} style={{ color: "#1A1714" }} />
        <p style={{ fontSize: 11, fontWeight: 700, color: "#1A1714" }}>ブランチ</p>
      </div>
      {recs === null ? sub(<InlineLoading />)
        : recs.length === 0 ? sub(status === "todo"
          ? "まだ実装していません（「AIで実装」で、開発ブランチを作るか選んで実装します）。"
          : "ブランチの記録はありません。")
          : recs.map((r, i) => (
            <div key={r.repo} style={i ? { marginTop: 10, paddingTop: 10, borderTop: `1px solid ${C.line}` } : undefined}>
              {recs.length > 1 && <p style={{ fontSize: 11, color: C.sub, fontFamily: MONO, marginBottom: 2 }}>{r.repo}</p>}
              <RepoBranches projectId={projectId} repo={r.repo} ticketId={r.ownerId} fromParent={r.ownerId !== ticketId} />
            </div>
          ))}
    </div>
  );
}

function RepoBranches({ projectId, repo, ticketId, fromParent }: { projectId: string; repo: string; ticketId: string; fromParent: boolean }) {
  const { flow, status, error } = useFlowState(projectId, repo);
  if (status === "error") return <p style={{ fontSize: 12, color: C.red, lineHeight: 1.7 }}>GitHub の状態を読めませんでした（{error}）。</p>;
  if (!flow) return <p style={{ fontSize: 12, color: C.sub, lineHeight: 1.7 }}>{status === "loading" ? <InlineLoading label="GitHub の状態を読み込んでいます" /> : "ブランチの記録はありません。"}</p>;
  const t = flow.tickets[ticketId];
  if (!t) return <p style={{ fontSize: 12, color: C.sub, lineHeight: 1.7 }}>ブランチの記録はありません。</p>;
  const stopped = flow.stopped.filter(s => s.state === "conflict" && !s.pullDown && s.ticketIds.includes(ticketId));
  const muted = (s: string) => <span style={{ color: C.sub }}>{s}</span>;
  return (
    <div style={{ fontSize: 12, color: C.text, lineHeight: 1.9 }}>
      {fromParent && <p style={{ fontSize: 11.5, color: C.sub }}>親チケットのブランチで実装しています。</p>}
      <p>開発ブランチ：{t.kind === "hotfix"
        ? t.direct ? muted("なし（main・production に直接入れたため）") : <><Code>{t.branch}</Code>{muted("（直接入れるための一時的なブランチ。まだ入っていません）")}</>
        : <><Code>{t.branch}</Code>{!t.implemented && muted("（実装中）")}</>}</p>
      {t.bundles.length > 0 && <p>まとめのブランチ：{t.bundles.map((b, i) => <span key={b}>{i > 0 && "・"}<Code>{b}</Code></span>)}</p>}
      {t.direct && (
        <p>
          <Code>{t.direct.into}</Code> に直接入れた（<a href={t.direct.url} target="_blank" rel="noreferrer" style={{ color: C.blue }}>PR #{t.direct.number}</a>。一時的なブランチ <Code>{t.direct.branch}</Code>{t.direct.deleted ? " は消しました" : ""}）
        </p>
      )}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginTop: 4 }}>
        <span style={{ fontSize: 11.5, color: C.sub }}>入っている親のブランチ</span>
        {flow.parents.map(b => {
          const inside = t.in.includes(b), prod = b === flow.prod.branch;
          const url = flow.urls[b];
          const state = inside ? `${b} に入っています` : `${b} には、まだ入っていません`;
          const look: CSSProperties = {
            fontSize: 11.5, lineHeight: 1.6, fontFamily: MONO, padding: "1px 8px", borderRadius: 6,
            border: `1px solid ${inside ? (prod ? C.prod : C.green) : C.line}`,
            background: inside ? (prod ? C.prodBg : C.greenBg) : C.bg, color: inside ? C.text : C.sub,
          };
          const label = <>{inside ? "✓ " : ""}{prod ? "🚀 " : ""}{b}</>;
          // 環境の URL があれば、押すとその環境を開く
          return url ? (
            <a key={b} data-in={inside ? b : undefined} href={url} target="_blank" rel="noreferrer" title={`${state}。押すと環境を開きます（${url}）`}
              style={{ ...look, display: "inline-flex", alignItems: "center", gap: 4, textDecoration: "none" }}>
              <span>{label}</span><ExternalLink aria-hidden="true" style={{ width: 10, height: 10, color: C.blue, flexShrink: 0 }} />
            </a>
          ) : <span key={b} data-in={inside ? b : undefined} title={state} style={look}>{label}</span>;
        })}
      </div>
      {flow.prod.pending && flow.prod.branch && t.in.includes(flow.prod.branch) && !t.in.includes(flow.prod.live ?? "") && (
        <p style={{ fontSize: 11.5, color: C.amber, marginTop: 4 }}>
          まだ本番に反映されていません。次に {flow.prod.branch} へ変更が入ったときに、本番へ反映されます。
        </p>
      )}
      {stopped.map(s => (
        <p key={s.number} style={{ color: C.red, marginTop: 4 }}>
          {s.target} へ入れようとして、コンフリクトで止まっています（<a href={s.url} target="_blank" rel="noreferrer" style={{ color: C.blue }}>PR #{s.number}</a>。「ブランチ管理」の「AI で直す」で直せます）。
        </p>
      ))}
      {!flow.simple && t.kind !== "hotfix" && t.implemented && !t.in.some(b => reachesProd(flow, b)) && (
        <p style={{ fontSize: 11.5, color: C.sub, marginTop: 4 }}>次のブランチへ入れるのは、スプリントの画面の「ブランチ管理」で行います。</p>
      )}
    </div>
  );
}
