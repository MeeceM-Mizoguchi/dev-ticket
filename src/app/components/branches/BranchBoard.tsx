// スプリント画面の「ブランチ管理」（ENHA2-061-4）。
//
// 左＝マージ元、右＝マージ先の2つの木で、どのチケットがどの親のブランチまで入ったかを見せ、
// 左のブランチを右へドラッグして次の親へマージする。チェックを付けると、複数のブランチをまとめてマージできる（KAIZEN202612-055）。
// 済／未と木の形は GitHub の実際の状態から読む（計算はサーバー）。マージの実行は FlowMergeDialog。
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent as RDragEvent, type ReactNode } from "react";
import { Loader2, RefreshCw } from "lucide-react";
import { VERCEL_STATE_TEXT } from "@/app/lib/vercel";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { useGithubAccess } from "@/app/hooks/useGithubAccess";
import { fetchProjectRepos, mainRepoOf, repoLabel } from "@/app/lib/githubRepos";
import { getTicketStatusMeta, ticketStatusLabel } from "@/app/lib/helpers";
import type { ProjectSettingsItem } from "@/app/lib/projectSettingsLink";
import { flowLines, prevParents, type FlowBranchNode, type FlowKind, type FlowNode, type FlowStopped } from "@/app/lib/githubFlow";
import type { ProjectGithubRepo, SprintTicket } from "@/app/types";
import { FlowMergeDialog, type FlowMergeRequest } from "./FlowMergeDialog";
import { MANY_MAX, type ManyPart } from "./flowMergeMany";
import { C, Chip, LinkBtn, MONO, Notice, PrimaryBtn, SmallBtn, radioLabel } from "./parts";
import { ProdUnknownDialog, prodHelpLabel } from "./ProdUnknownDialog";
import { EnvAddDialog, EnvEditDialog } from "./EnvDialogs";
import { EnvUrlDialog } from "./EnvUrlDialog";
import { ProdChangeDialog } from "./ProdChangeDialog";
import { BranchRenameButton, type BranchRenamed } from "./BranchRenameButton";
import { useFlowState } from "./useFlowState";

/** 左の「まだ dev・stg に入っていない」（名前は、最初に入れられる環境で変わる） */
const NONE = "__none__";
/** まだ実装していないチケットを、最初に出す件数 */
const NOT_YET_MAX = 30;

type DragData = { kind: "branch"; name: string } | { kind: "ticket"; id: string };
type Rule = { ok: true; unit: "none" | "child" | "whole" } | { ok: false; msg: string };
type Side = "left" | "right";

const closed = (t: SprintTicket) => t.status === "closed" || t.status === "released" || t.status === "done";
const when = (at: string | null) => {
  if (!at) return "";
  const d = new Date(at);
  return Number.isNaN(d.getTime()) ? "" : `${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
};

export interface BranchBoardProps {
  projectId: string;
  projectSlug: string;
  tickets: SprintTicket[];
  onOpenTicket: (t: SprintTicket) => void;
  /** まだ実装していないチケットを右へドラッグしたとき。渡さなければドラッグできない */
  onAiImplement?: (t: SprintTicket, at: { repo: string; target: string }) => void;
  /** マージでチケットのステータスが変わったかもしれないとき */
  onUpdated: () => void;
  /** プロジェクトの設定を開く */
  onOpenSettings: (item: ProjectSettingsItem) => void;
}

export function BranchBoard(props: BranchBoardProps) {
  const { projectId } = props;
  const [repos, setRepos] = useState<ProjectGithubRepo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [repoSel, setRepoSel] = useState("");

  useEffect(() => {
    let cancelled = false;
    fetchProjectRepos(projectId)
      .then(list => { if (!cancelled) { setRepos(list); setError(null); } })
      .catch(e => { if (!cancelled) setError((e as Error)?.message ?? "読み込めませんでした"); });
    return () => { cancelled = true; };
  }, [projectId]);

  if (error) return <Notice tone="red">リポジトリを読み込めませんでした（{error}）。</Notice>;
  if (!repos) return <Loading text="リポジトリを読み込んでいます" />;
  const repo = (repos.find(r => r.repoFullName === repoSel) ?? mainRepoOf(repos))?.repoFullName ?? null;
  if (!repo) {
    return <Empty>このプロジェクトには、GitHub のリポジトリが登録されていません。登録すると、ブランチの流れをここで見られます。</Empty>;
  }
  // リポジトリごとに、選んだ親・開いているモーダルを持たせる
  return <RepoBoard key={repo} {...props} repo={repo} repos={repos} onRepo={setRepoSel} />;
}

const Loading = ({ text }: { text: string }) => (
  <p style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "60px 0", fontSize: 12.5, color: C.sub }}>
    <Loader2 className="animate-spin" style={{ width: 16, height: 16, color: "#059669" }} />{text}
  </p>
);
const Empty = ({ children }: { children: ReactNode }) => (
  <div style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 12, padding: "36px 24px", textAlign: "center", fontSize: 12.5, color: C.sub, lineHeight: 1.8 }}>{children}</div>
);

function RepoBoard({ projectId, projectSlug, tickets, onOpenTicket, onAiImplement, onUpdated, onOpenSettings, repo, repos, onRepo }: BranchBoardProps & {
  repo: string; repos: ProjectGithubRepo[]; onRepo: (repo: string) => void;
}) {
  const { toast } = useToast();
  const { flow, status, error, reloading, load, applyUrls, applyRename } = useFlowState(projectId, repo, { auto: true });
  const perms = useGithubAccess(projectSlug).perms;
  const canMerge = perms?.merge === "write" && perms?.pull === "write";
  const canCreateBranch = perms?.branch === "write";
  // 環境を追加・編集できるのは、オーナー・管理者だけ（サーバーでも確かめる）。DB の準備がまだなら入口を出さない
  const { userRole } = useAuth();
  const isAdmin = userRole === "owner" || userRole === "admin";
  const canEditEnvs = isAdmin && !!flow?.envSettings;

  const [left, setLeft] = useState("");
  const [right, setRight] = useState("");
  const [onlyNot, setOnlyNot] = useState(false);
  const [showAllNotYet, setShowAllNotYet] = useState(false);
  const [request, setRequest] = useState<FlowMergeRequest | null>(null);
  /** まとめてマージするために選んだブランチ。at … 選んだときのマージ元とマージ先（変えたら外す） */
  const [picked, setPicked] = useState<{ at: string; names: string[] }>({ at: "", names: [] });
  const [hoverName, setHoverName] = useState<string | null>(null);
  const [line, setLine] = useState<{ d: string; x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);
  const [prodHelp, setProdHelp] = useState(false);
  /** main → production の「内容を確認」 */
  const [peek, setPeek] = useState(false);
  /** 環境の URL を登録・編集しているブランチ */
  const [urlOf, setUrlOf] = useState<string | null>(null);
  const [prodChange, setProdChange] = useState(false);
  const [envDialog, setEnvDialog] = useState<"add" | "edit" | null>(null);
  const boardRef = useRef<HTMLDivElement>(null);

  // 左右の同じブランチの行を曲線でつなぐ（スクロール・大きさの変更で引き直す）
  useLayoutEffect(() => {
    if (!hoverName) { setLine(null); return; }
    const box = boardRef.current;
    if (!box) return;
    const find = (side: Side) => box.querySelector<HTMLElement>(`[data-bside="${side}"][data-bname="${CSS.escape(hoverName)}"]`);
    const draw = () => {
      const a = find("left"), b = find("right");
      if (!a || !b) { setLine(null); return; }
      const o = box.getBoundingClientRect(), ra = a.getBoundingClientRect(), rb = b.getBoundingClientRect();
      const x1 = ra.right - o.left, y1 = ra.top + ra.height / 2 - o.top, x2 = rb.left - o.left, y2 = rb.top + rb.height / 2 - o.top;
      const mx = (x1 + x2) / 2;
      setLine({ d: `M ${x1} ${y1} C ${mx} ${y1}, ${mx} ${y2}, ${x2} ${y2}`, x1, y1, x2, y2 });
    };
    draw();
    window.addEventListener("scroll", draw, true);
    window.addEventListener("resize", draw);
    return () => { window.removeEventListener("scroll", draw, true); window.removeEventListener("resize", draw); };
  }, [hoverName, flow, left, right, onlyNot]);

  const byId = useMemo(() => new Map(tickets.map(t => [t.id, t])), [tickets]);

  /** ブランチの名前を変えたあと。読み直さずに新しい名前で出し、選んでいた親も新しい名前にする（KAIZEN202612-112） */
  const renamed = (r: BranchRenamed) => {
    applyRename(r.from, r.name);
    const swap = (v: string) => (v === r.from ? r.name : v);
    setLeft(swap); setRight(swap);
    setUrlOf(u => (u === null ? u : swap(u)));
    // チケットの「実装完了 (dev)」「受入待ち(dev)」も書き換わっている
    onUpdated();
  };
  // 次の環境にマージしたあとの開発ブランチ・まとめのブランチは、押せない形で出す（KAIZEN202612-116）
  const renameBtn = (name: string) => <BranchRenameButton projectId={projectId} repo={repo} branch={name} locked={!!flow?.rename?.locked?.includes(name)} onRenamed={renamed} />;

  const header = (
    <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <span style={{ fontSize: 12, color: C.sub }}>リポジトリ</span>
      {repos.length > 1 ? (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 2, background: "#F0F0EE", borderRadius: 8, padding: 3 }}>
          {repos.map(r => {
            const on = r.repoFullName === repo;
            return (
              <button key={r.repoFullName} type="button" onClick={() => onRepo(r.repoFullName)} title={r.repoFullName} aria-pressed={on}
                style={{ fontSize: 11.5, fontFamily: MONO, padding: "4px 10px", borderRadius: 6, border: "none", cursor: "pointer",
                  background: on ? "#FFF" : "transparent", color: on ? C.text : C.sub, boxShadow: on ? "0 1px 3px rgba(0,0,0,0.08)" : "none" }}>{repoLabel(r)}</button>
            );
          })}
        </div>
      ) : <span style={{ fontSize: 12, fontFamily: MONO, color: C.text }}>{repo}</span>}
      <SmallBtn onClick={() => void load({ fresh: true })} disabled={reloading} title="GitHub の今の状態を読み直します">
        <RefreshCw className={reloading ? "animate-spin" : undefined} style={{ width: 11, height: 11 }} />{reloading ? "読み直しています" : "読み直す"}
      </SmallBtn>
      {canEditEnvs && <SmallBtn onClick={() => setEnvDialog("add")} title="dev2・qa などの環境を追加します">＋ 環境を追加</SmallBtn>}
      {canEditEnvs && flow.envSettings!.length > 0 && <SmallBtn onClick={() => setEnvDialog("edit")} title="環境の「次に進む先」を変えます・一覧から外します">環境を編集</SmallBtn>}
      <span style={{ flex: 1 }} />
      {flow && (
        <span style={{ fontSize: 12, color: C.text }}>
          親のブランチ：{flowLines(flow).map((l, i) => <span key={l}>{i > 0 && " ／ "}<code style={{ fontFamily: MONO }}>{l}</code></span>)}
          <span style={{ margin: "0 8px", color: "#CFCAC3" }}>|</span>
          本番：{flow.prod.branch
            ? <code style={{ fontFamily: MONO, color: C.prod }}>{flow.prod.branch}</code>
            : <span style={{ color: C.red }}>分かりません</span>}
          <span style={{ fontSize: 11, color: C.sub }}>（{flow.layerB ? "反映の確認あり" : "反映の確認なし"}）</span>
          {isAdmin && flow.vercel?.canChangeProd && <span style={{ marginLeft: 4 }}><SmallBtn onClick={() => setProdChange(true)} title="本番に出すブランチを選びます（Vercel の設定を変えます）">変更する</SmallBtn></span>}
        </span>
      )}
    </div>
  );
  const card = (children: ReactNode) => (
    <div style={{ border: `1px solid ${C.line}`, background: C.card, borderRadius: 10, padding: "10px 14px", marginBottom: 12 }}>{children}</div>
  );

  if (!flow) {
    return (
      <div>
        {card(header)}
        {status === "unavailable" ? <Empty>ブランチ管理の準備（データベースの更新）がまだ終わっていません。管理者にお問い合わせください。</Empty>
          : status === "error" ? <Notice tone="red">ブランチを読み込めませんでした（{error}）。</Notice>
            : <Loading text="GitHub からブランチを読み込んでいます" />}
      </div>
    );
  }

  const { parents, entry, next } = flow;
  const noneLabel = `まだ ${entry.join("・")} に入っていない`;
  // 親が1本だけなら、左は「まだ入っていない」しか選ぶ意味が無い
  const L = left === NONE || parents.includes(left) ? left : flow.simple ? NONE : parents[0];
  const R = parents.includes(right) ? right : (next[L] ?? parents[0] ?? "");
  const prevs = prevParents(flow, R);
  const prev = prevs.join("・");

  const rule: Rule = (() => {
    if (L === R) return { ok: false, msg: `マージ元とマージ先が同じブランチ（${R}）です。別のブランチを選んでください。` };
    // まだ実装していないチケットは、どの親にも入れられる（main・production には一時的なブランチで直接入れる）
    if (L === NONE) return { ok: true, unit: "none" };
    if (next[L] !== R) {
      if (!prev) return { ok: false, msg: `${R} へは、まだどこにも入っていない開発ブランチを入れます。マージ元で「${noneLabel}」を選んでください。` };
      if (entry.includes(R)) return { ok: false, msg: `${R} へは、${prev} の開発ブランチか、まだどこにも入っていない開発ブランチを入れます。` };
      return { ok: false, msg: `${L} から ${R} へは入れられません。${R} へは ${prev} から入れます。` };
    }
    return { ok: true, unit: flow.envs.includes(L) ? "child" : "whole" };
  })();

  const inR = (id: string) => !!flow.tickets[id]?.in.includes(R);
  const allIn = (ids: string[]) => ids.length > 0 && ids.every(inR);
  const known = (ids: string[]) => ids.map(id => byId.get(id)).filter((t): t is SprintTicket => !!t);
  const wbsOf = (ids: string[]) => known(ids).map(t => t.wbs);
  const bundleIds = new Map(flow.bundles.map(b => [b.name, b.ticketIds]));
  // main（flow.base）の木の中では、main に入ったチケットだけを数える。サーバーがそのチケットだけを返す（KAIZEN202612-074）
  const idsOf = (n: FlowBranchNode, into?: string) => (n.kind === "bundle" && into !== flow.base ? bundleIds.get(n.name) ?? n.ticketIds : n.ticketIds);

  // 左の「まだ入っていない」に出すもの
  const placed = new Set(parents.flatMap(p => (flow.trees[p] ?? []).flatMap(n => (n.type === "branch" ? [n.name] : []))));
  const openBundles = flow.bundles.filter(b => !placed.has(b.name));
  const notYet = tickets.filter(t => !t.parentId && !!t.wbs && !flow.tickets[t.id] && !closed(t) && t.status !== "withdrawn" && t.status !== "waiting-release");

  // 止まっているPR。ふだんの開いているPRは出さない（ドラッグすると、その PR を使ってマージする）
  const stopped = flow.stopped.filter(s => s.state === "conflict" || s.head !== s.source || s.pullDown);
  const openPrOf = (name: string) => flow.stopped.find(s => s.source === name && s.state === "open");
  const conflictOf = (name: string) => flow.stopped.find(s => s.source === name && s.state === "conflict");

  /** 1本のブランチで、これから入るチケットと、まだ PR の無いチケット */
  const partOf = (name: string, ids: string[], kind: FlowKind | "env") => {
    const inside = ids.filter(id => flow.tickets[id]?.branch === name);
    const rest = kind === "dev" ? inside.filter(id => !flow.tickets[id].implemented) : [];
    return { wbs: wbsOf(ids.filter(id => !inR(id))), unfinished: wbsOf(rest), allUnfinished: rest.length > 0 && rest.length === inside.length };
  };
  // 開発ブランチを stg（環境を設定したときは、ほかの環境から進んでくる環境も）に入れるときは、まとめ方を選ぶ
  const choosesWay = R === "stg" || (flow.configured && flow.envs.includes(R) && prevs.length > 0);
  const openMerge = (name: string, ids: string[], kind: FlowKind | "env") =>
    setRequest({ links: [{ from: name, into: R }], choose: kind === "dev" && choosesWay, ...partOf(name, ids, kind) });

  // まとめのブランチは、中の開発ブランチが1つ前の環境に入っていれば、次の環境へ入れられる
  const canEnter = (ids: string[], kind: FlowKind) => entry.includes(R)
    || (flow.configured && kind === "bundle" && flow.envs.includes(R) && ids.some(id => prevs.some(p => flow.tickets[id]?.in.includes(p))));
  // 左から選べるブランチ（ドラッグできる行と同じ）。入れる順番に並べる
  // … 左が親のときは、その親に入った順（古い順）。「まだ入っていない」のときは、並んでいる順
  const choices: { name: string; kind: FlowKind; ids: string[] }[] = !canMerge || !rule.ok || rule.unit === "whole" ? []
    : (rule.unit === "none"
      ? [...flow.pending.map(b => ({ name: b.name, kind: "dev" as FlowKind, ids: b.ticketIds })), ...openBundles.map(b => ({ name: b.name, kind: "bundle" as FlowKind, ids: b.ticketIds }))]
        .filter(b => b.ids.length > 0 && canEnter(b.ids, b.kind))
      : (flow.trees[L] ?? []).filter((n): n is FlowBranchNode => n.type === "branch")
        .sort((a, b) => String(a.at ?? "").localeCompare(String(b.at ?? "")) || a.name.localeCompare(b.name))
        .map(n => ({ name: n.name, kind: n.kind, ids: idsOf(n) }))).filter(b => !allIn(b.ids));
  /** 同じマージ先へのマージが、コンフリクトで止まっている */
  const blockedBy = (name: string) => flow.stopped.some(s => s.source === name && s.target === R && s.state === "conflict");
  const free = choices.filter(b => !blockedBy(b.name));
  const pickAt = `${L}\n${R}`;
  const chosen = picked.at === pickAt ? free.filter(b => picked.names.includes(b.name)) : [];
  // マージ元・マージ先を変えた、読み直したらマージ先に入っていた・無くなっていた、ものを選択から外す
  if (picked.names.length !== chosen.length) setPicked({ at: pickAt, names: chosen.map(b => b.name) });
  const pick = (name: string, on: boolean) => setPicked({ at: pickAt, names: [...chosen.map(b => b.name).filter(n => n !== name), ...(on ? [name] : [])] });
  const openMany = () => {
    if (!chosen.length || chosen.length > MANY_MAX) return;
    if (chosen.length === 1) { openMerge(chosen[0].name, chosen[0].ids, chosen[0].kind); return; }
    const many: ManyPart[] = chosen.map(b => ({ name: b.name, kind: b.kind, ...partOf(b.name, b.ids, b.kind) }));
    setRequest({
      links: many.map(p => ({ from: p.name, into: R })), many, wbs: Array.from(new Set(many.flatMap(p => p.wbs))),
      choose: choosesWay && many.some(p => p.kind === "dev"),
    });
  };
  const retry = (s: FlowStopped, fix = false) => setRequest({
    stopped: fix ? { url: s.url, message: s.message } : undefined,
    links: [{ from: s.source, into: s.target, number: s.number, pullDown: s.pullDown }], wbs: wbsOf(s.ticketIds),
  });

  // main・production に直接入れた直しで、下の親（main と環境）にまだ入っていないもの。
  // 上から順に入れる（production → main、main → stg、main → dev）。もう入っている親は飛ばす
  const downLinks = [...parents].reverse().filter(p => flow.pullDown.some(x => x.missing.includes(p)))
    .map(p => ({ from: p === flow.base ? next[p] : flow.base, into: p, pullDown: true }));
  // 環境は、どれに取り込むかをダイアログで選ぶ。main に戻す分だけのときは、選ぶものが無い（ENHA2-062-4）
  const openPullDown = () => setRequest({
    links: downLinks, wbs: wbsOf(flow.pullDown.flatMap(x => x.ticketIds)),
    envs: downLinks.filter(l => flow.envs.includes(l.into)).reverse()
      .map(l => ({ name: l.into, wbs: wbsOf(flow.pullDown.filter(x => x.missing.includes(l.into)).flatMap(x => x.ticketIds)) })),
  });

  // ── ドラッグ＆ドロップ ────────────────────────────────────────
  const startDrag = (e: RDragEvent, data: DragData) => {
    setHoverName(null);
    e.dataTransfer.setData("text/plain", JSON.stringify(data));
    e.dataTransfer.effectAllowed = "move";
  };
  const onDrop = (e: RDragEvent) => {
    e.preventDefault();
    setDragOver(false);
    if (!rule.ok) return;
    let data: DragData;
    try { data = JSON.parse(e.dataTransfer.getData("text/plain")); } catch { return; }
    if (data?.kind === "ticket") {
      const t = byId.get(data.id);
      if (t) onAiImplement?.(t, { repo, target: R });
      return;
    }
    if (data?.kind !== "branch" || !canMerge) return;
    const name = data.name;
    const bundle = flow.bundles.find(b => b.name === name);
    const ids = bundle?.ticketIds ?? flow.live.find(b => b.name === name)?.ticketIds
      ?? (flow.trees[L] ?? []).flatMap(n => (n.type === "branch" && n.name === name ? n.ticketIds : []));
    if (allIn(ids)) { toast(`${name} は、もう ${R} に入っています`); return; }
    openMerge(name, ids, bundle ? "bundle" : "dev");
  };

  // ── 木の部品 ──────────────────────────────────────────────────
  const dragMark = <span aria-hidden="true" style={{ color: "#C9C4BB", fontSize: 12, flexShrink: 0 }}>⋮⋮</span>;

  const statusChip = (t: SprintTicket) => {
    const f = flow.tickets[t.id];
    if (closed(t)) return <Chip tone="gray">クローズ</Chip>;
    if (t.status === "waiting-release") return <Chip tone="prod">リリース待ち</Chip>;
    // 実装中断（コメントあり）は回答待ちなので、どのブランチに入っていても先に出す（KAIZEN202612-091）
    if (t.status === "paused") return <Chip tone="gray">{getTicketStatusMeta(t.status).label}</Chip>;
    // 受入待ち（KAIZEN202612-093 の動作確認待ち）は、確認が済めばクローズできるので、入ったブランチより先に出す。
    // 環境の名前を添えて「受入待ち(dev)」と出す（KAIZEN202612-094）
    if (t.status === "verifying") return <Chip tone="amber">{ticketStatusLabel(t.status, null, t.acceptEnv)}</Chip>;
    if (f) return <Chip tone="blue">実装完了 ({f.in[f.in.length - 1] ?? f.branch})</Chip>;
    return <Chip tone="gray">{getTicketStatusMeta(t.status).label}</Chip>;
  };

  /** 枝の先のチケット（押すと詳細を開く） */
  const ticketLeaf = (t: SprintTicket, side: Side, opts?: { draggable?: boolean; note?: ReactNode }) => {
    const done = side === "left" && L !== NONE && rule.ok && inR(t.id);
    const drag = !!opts?.draggable && rule.ok;
    return (
      <div key={t.id} style={{ position: "relative", paddingLeft: 20, marginBottom: 4, paddingTop: 2 }}>
        <span style={{ position: "absolute", left: 0, top: 17, width: 14, borderTop: `2px solid ${C.line}` }} />
        <span style={{ position: "absolute", left: 10, top: 12, width: 11, height: 11, borderRadius: "50%", background: "#FFF", border: `2px solid ${done ? "#B9B3AA" : side === "right" ? C.green : C.blue}`, boxSizing: "border-box" }} />
        <div draggable={drag} onDragStart={drag ? e => startDrag(e, { kind: "ticket", id: t.id }) : undefined} data-tid={t.id}
          title={drag ? "右へドラッグすると「AIで実装」のモーダルが開きます" : undefined}
          style={{ marginLeft: 8, background: done ? "#F6F5F3" : C.card, border: `1px solid ${C.line}`, borderRadius: 8, padding: "6px 8px", cursor: drag ? "grab" : "default", opacity: done ? 0.65 : 1 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <button type="button" onClick={() => onOpenTicket(t)} title={t.title}
              style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "center", gap: 6, textAlign: "left", background: "none", border: "none", padding: 0, cursor: "pointer" }}>
              <span style={{ fontSize: 11, fontFamily: MONO, color: C.blue, flexShrink: 0 }}>{t.wbs}</span>
              <span style={{ fontSize: 12, color: C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t.title}</span>
            </button>
            {opts?.note}
            {statusChip(t)}
            {drag && dragMark}
          </div>
        </div>
      </div>
    );
  };

  /** ブランチの行（左で、入れられる単位のときだけドラッグできる） */
  const branchRow = (o: { name: string; sub: string; ids: string[]; side: Side; canDrag: boolean; kind: FlowKind | "env"; dashed?: boolean }) => {
    const done = o.side === "left" && L !== NONE && rule.ok && allIn(o.ids);
    const drag = o.canDrag && !done && rule.ok && canMerge;
    const lit = !!line && hoverName === o.name;
    const conflict = o.side === "left" ? conflictOf(o.name) : undefined;
    const check = drag && choices.some(b => b.name === o.name);
    const stuck = check && blockedBy(o.name);
    return (
      <div draggable={drag} onDragStart={drag ? e => startDrag(e, { kind: "branch", name: o.name }) : undefined}
        data-bside={o.side} data-bname={o.name}
        onMouseEnter={() => setHoverName(o.name)} onMouseLeave={() => setHoverName(h => (h === o.name ? null : h))}
        title={drag ? `右へドラッグすると、${R} にマージします` : undefined}
        style={{ marginLeft: 8, background: o.dashed ? "#FFF" : done ? "#F6F5F3" : "#F3F1EE", border: o.dashed ? "1.5px dashed #CFCAC3" : `1px solid ${C.line}`, borderRadius: 8, padding: "5px 8px", cursor: drag ? "grab" : "default", opacity: done && !lit ? 0.7 : 1,
          boxShadow: lit ? `0 0 0 2px ${C.blue}` : "none", transition: "box-shadow .15s, opacity .15s" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          {check && (
            <input type="checkbox" checked={chosen.some(b => b.name === o.name)} disabled={stuck} onChange={e => pick(o.name, e.target.checked)}
              aria-label={`${o.name} をまとめてマージに選ぶ`} title={stuck ? "止まっているマージから進めてください" : "まとめてマージするブランチに選びます"}
              style={{ width: 15, height: 15, margin: 0, flexShrink: 0, accentColor: C.green, cursor: stuck ? "not-allowed" : "pointer" }} />
          )}
          <span style={{ display: "flex", alignItems: "center", gap: "2px 8px", flexWrap: "wrap", flex: 1, minWidth: 0 }}>
          <span style={{ fontSize: 12, fontWeight: 700, fontFamily: MONO, color: C.text, wordBreak: "break-all" }}>┐ {o.name}</span>
          {o.kind === "bundle" ? <Chip tone="teal">まとめ</Chip> : o.kind === "dev" ? <Chip tone="blue">開発</Chip> : null}
          <span style={{ fontSize: 10.5, color: C.sub }}>{o.sub}</span>
          {stuck && <span style={{ fontSize: 10.5, color: C.amber }}>止まっているマージから進めてください</span>}
          </span>
          {conflict && <Chip tone="amber">{conflict.target} へのマージが停止中</Chip>}
          {o.side === "left" && L !== NONE && o.ids.length > 0 && rule.ok && (done ? <Chip tone="gray">{R} に済</Chip> : <Chip tone="amber">{R} に未</Chip>)}
          {/* KAIZEN202612-112 開発ブランチ・まとめのブランチの名前を変える（hotfix と、親を丸ごと入れた行には出さない） */}
          {(o.kind === "dev" || o.kind === "bundle") && flow.rename?.branches && <span style={{ flexShrink: 0, display: "inline-flex" }}>{renameBtn(o.name)}</span>}
          {/* KAIZEN202612-074 main にマージ済みなのに main に未のチケットがある … main へのマージのあとに、GitHub で直接積まれた */}
          {o.side === "left" && L !== NONE && o.ids.length > 0 && rule.ok && !done && R === flow.base && o.kind === "dev" && flow.baseMerge?.[o.name]?.state === "merged" && (
            <span style={{ fontSize: 10.5, color: C.amber, flexShrink: 0 }}>{R} へのマージのあとに積まれたコミットがあります</span>
          )}
          {drag && dragMark}
        </div>
      </div>
    );
  };
  const branchOf = (key: string, row: ReactNode, children: ReactNode, dashed = false) => (
    <div key={key} style={{ position: "relative", paddingLeft: 20, marginBottom: 8 }}>
      <span style={{ position: "absolute", left: 0, top: 15, width: 14, borderTop: `2px ${dashed ? "dashed" : "solid"} ${dashed ? "#CFCAC3" : C.line}` }} />
      {row}
      <div style={{ marginLeft: 22, marginTop: 4, borderLeft: `2px ${dashed ? "dashed" : "solid"} ${dashed ? "#CFCAC3" : C.line}` }}>{children}</div>
    </div>
  );

  /** into の木の中の1本。まとめのブランチなら中に開発ブランチ、開発ブランチなら中にチケット */
  const branchNode = (n: FlowBranchNode, into: string, side: Side, top: boolean, hideDone: boolean): ReactNode => {
    const ids = idsOf(n, into);
    if (hideDone && allIn(ids)) return null;
    const count = known(ids).length;
    return branchOf(`${into}-${n.name}`,
      branchRow({
        name: n.name, ids, side, kind: n.kind, canDrag: side === "left" && top && rule.ok && rule.unit === "child",
        sub: `${n.at ? `${when(n.at)} に ${into} へマージ` : `${into} に入っています`}・${count}件`,
      }),
      n.kind === "bundle"
        ? n.children.map(k => branchNode(k, n.name, side, false, hideDone))
        : known(ids).filter(t => !(hideDone && inR(t.id))).map(t => {
          const f = flow.tickets[t.id];
          const inside = f?.in.includes(into) || f?.bundles.includes(into);
          return ticketLeaf(t, side, { note: inside ? undefined : <span style={{ fontSize: 10.5, color: C.amber, flexShrink: 0 }}>{into} に未マージ</span> });
        }));
  };
  const directNote = (n: Extract<FlowNode, { type: "direct" }>) => (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexShrink: 0 }}>
      <Chip tone="teal">直接入れた</Chip>
      {n.pr && n.url && <a href={n.url} target="_blank" rel="noreferrer" style={{ fontSize: 10.5, color: C.blue, fontFamily: MONO }}>PR #{n.pr}</a>}
      {n.at && <span style={{ fontSize: 10.5, color: C.sub }}>{when(n.at)}</span>}
    </span>
  );
  /** 親のブランチ b に入っているもの（新しい順） */
  const trunkBody = (b: string, side: Side, hideDone = side === "left" && onlyNot && rule.ok) => {
    const items = (flow.trees[b] ?? []).flatMap((n): ReactNode[] => {
      if (n.type === "branch") return [branchNode(n, b, side, true, hideDone)];
      // 一時的なブランチで直接入れたもの。ブランチは消したので、チケットだけを札付きで出す
      if (n.type === "direct") return known(n.ticketIds).filter(t => !(hideDone && inR(t.id))).map(t => ticketLeaf(t, side, { note: directNote(n) }));
      if (hideDone && allIn(n.ticketIds)) return [];
      const list = known(n.ticketIds).filter(t => !(hideDone && inR(t.id)));
      return [branchOf(`whole-${n.pr}`,
        branchRow({ name: n.name, ids: n.ticketIds, side, kind: "env", canDrag: false, sub: `${when(n.at)} に丸ごとマージ・${known(n.ticketIds).length}件` }),
        list.map(t => ticketLeaf(t, side)))];
    }).filter(Boolean);
    if (items.length) return <>{items}</>;
    return <div style={{ fontSize: 11.5, color: C.sub, padding: "4px 20px" }}>{hideDone ? `${R} に未のものはありません` : "まだマージされたブランチはありません"}</div>;
  };

  // main → production：入れる単位が main 丸ごとの1つしか無いので、ドラッグではなくボタンで行う
  const whole = rule.ok && rule.unit === "whole";
  const wholeIds = whole ? Object.keys(flow.tickets).filter(id => flow.tickets[id].in.includes(L) && !inR(id)) : [];
  const wholePanel = () => {
    const has = known(wholeIds).length > 0;
    return (
      <div style={{ marginLeft: 12, border: `1.5px solid ${has ? "#D8C8F8" : C.line}`, background: has ? C.prodBg : "#FFF", borderRadius: 10, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ fontSize: 12.5, color: C.text, lineHeight: 1.7, wordBreak: "break-word" }}>
          {has
            ? <><b>{R} に未のチケット {known(wholeIds).length}件</b><span style={{ color: C.sub, marginLeft: 6 }}>（{wbsOf(wholeIds).join("・")}）</span></>
            : <span style={{ color: C.sub }}>{R} に未のチケットはありません（チケットの記録が無い変更だけがあるときも、マージできます）</span>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <BtnSecondary onClick={() => setPeek(true)} disabled={!has}>内容を確認</BtnSecondary>
          <PrimaryBtn onClick={() => openMerge(L, wholeIds, "env")} disabled={!canMerge}>{R} へマージ</PrimaryBtn>
        </div>
        <p style={{ fontSize: 11, color: C.sub }}><code style={{ fontFamily: MONO }}>{L}</code> を丸ごと <code style={{ fontFamily: MONO }}>{R}</code> にマージします（PR は1つ）。</p>
      </div>
    );
  };

  const subHeading = (t: string) => <div style={{ fontSize: 11.5, fontWeight: 700, color: C.text, margin: "10px 0 6px" }}>{t}</div>;
  const none = <div style={{ fontSize: 11.5, color: C.sub, padding: "0 0 4px 4px" }}>ありません</div>;
  const noneBody = () => {
    const openRow = (name: string, ids: string[], kind: FlowKind) => {
      const pr = openPrOf(name);
      return branchOf(`open-${name}`,
        branchRow({
          name, ids, side: "left", kind, canDrag: ids.length > 0 && canEnter(ids, kind), dashed: true,
          sub: `まだどの親にも入っていない・${known(ids).length}件${pr ? `・PR #${pr.number} が開いています（${pr.target} 行き）` : ""}`,
        }),
        known(ids).map(t => ticketLeaf(t, "left", {
          note: flow.tickets[t.id] && !flow.tickets[t.id].implemented ? <span style={{ fontSize: 10.5, color: C.amber, flexShrink: 0 }}>実装中</span> : undefined,
        })), true);
    };
    return (
      <>
        <p style={{ fontSize: 11, color: C.sub, lineHeight: 1.7 }}>
          開発ブランチは、右が {entry.join("・")} のときに右へドラッグするとマージします。
          {onAiImplement && "まだ実装していないチケットを右へドラッグすると、その入れ先を選んだ状態で「AIで実装」のモーダルが開きます。"}
        </p>
        {subHeading(`開発ブランチ（${noneLabel}）`)}
        {flow.pending.length ? flow.pending.map(b => openRow(b.name, b.ticketIds, "dev")) : none}
        {openBundles.length > 0 && <>
          {subHeading("まとめのブランチ（まだどの親にも入っていない）")}
          {openBundles.map(b => openRow(b.name, b.ticketIds, "bundle"))}
        </>}
        {subHeading("まだ実装していないチケット")}
        {notYet.length ? (showAllNotYet ? notYet : notYet.slice(0, NOT_YET_MAX)).map(t => ticketLeaf(t, "left", { draggable: !!onAiImplement })) : none}
        {notYet.length > NOT_YET_MAX && !showAllNotYet && (
          <div style={{ padding: "4px 0 0 28px" }}><LinkBtn onClick={() => setShowAllNotYet(true)}>ほか {notYet.length - NOT_YET_MAX} 件も表示する</LinkBtn></div>
        )}
      </>
    );
  };

  /** 1本以上選んだときに、一覧の上に出す操作 */
  const pickBar = chosen.length > 0 && (
    <div data-pick-bar="" style={{ background: C.card, border: `1px solid ${C.line}`, borderRadius: 10, padding: "8px 12px", marginBottom: 10 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: C.text, marginRight: 4 }}>{chosen.length}本を選択中</span>
        <SmallBtn onClick={() => setPicked({ at: pickAt, names: free.map(b => b.name) })} disabled={chosen.length === free.length}>すべて選ぶ</SmallBtn>
        <SmallBtn onClick={() => setPicked({ at: pickAt, names: [] })}>選択を外す</SmallBtn>
        <span style={{ flex: 1 }} />
        <PrimaryBtn onClick={openMany} disabled={chosen.length > MANY_MAX}>{R} へまとめてマージ</PrimaryBtn>
      </div>
      {chosen.length > MANY_MAX && <p role="alert" style={{ fontSize: 11.5, color: C.red, marginTop: 6 }}>一度にマージできるのは {MANY_MAX}本までです。{chosen.length - MANY_MAX}本の選択を外してください。</p>}
    </div>
  );

  const parentOptions = parents.map(b => ({ value: b, label: b === flow.prod.branch ? `${b}（本番）` : b }));
  // 環境がつなぐ DB の確認・選択は、プロジェクトの設定の「インフラ」だけで行う（KAIZEN202612-070）
  // Vercel の保護がかかったままなら、Vercel から読み取った環境の URL の横に案内を出す。本番のブランチの URL には出さない（KAIZEN202612-087）
  const needsLogin = (b: string) => !!flow.vercel?.protected && b !== flow.prod.branch && !!flow.vercel.urls[b] && flow.urls[b] === flow.vercel.urls[b];
  const trunk = (b: string, children: ReactNode) => (
    <Trunk name={b} prod={b === flow.prod.branch} url={flow.urls[b]} onEditUrl={flow.envUrls ? () => setUrlOf(b) : undefined}
      rename={flow.rename?.envs ? renameBtn(b) : undefined}
      loginNote={needsLogin(b) ? `Vercel のログインが必要${isAdmin ? "（設定の「インフラ」で外せます）" : "（オーナー・管理者が設定で外せます）"}` : undefined}>{children}</Trunk>
  );

  return (
    <div style={{ paddingBottom: 40 }} data-branch-board="">
      {card(<>
        {header}
        {error && <Notice tone="red">読み直せませんでした（{error}）。前に読んだ内容を出しています。</Notice>}
        {!flow.prod.branch && flow.prod.help && (
          <Notice tone="amber">
            本番に出しているブランチが、GitHub のデプロイの記録から分かりませんでした。既定ブランチ（{flow.releaseBranch}）を本番として扱います。{" "}
            <LinkBtn onClick={() => setProdHelp(true)}>{prodHelpLabel(flow.prod.help)}</LinkBtn>
          </Notice>
        )}
        {flow.prod.pending && (
          <Notice tone="amber">
            本番のブランチは <code style={{ fontFamily: MONO }}>{flow.prod.branch}</code> ですが、まだ反映されていません。今公開されているのは <code style={{ fontFamily: MONO }}>{flow.prod.live}</code> の内容です。
            次に <code style={{ fontFamily: MONO }}>{flow.prod.branch}</code> へ変更が入ったときに、本番へ反映されます。
          </Notice>
        )}
        {flow.vercel && flow.vercel.state !== "ok" && (
          <Notice tone="amber">
            {VERCEL_STATE_TEXT[flow.vercel.state]}
            {isAdmin
              ? <LinkBtn onClick={() => onOpenSettings("infra")}>プロジェクトの設定の「インフラ」で、つなぎ直してください</LinkBtn>
              : "オーナーか管理者に、プロジェクトの設定の「インフラ」でつなぎ直すよう依頼してください。"}
          </Notice>
        )}
        {perms && !canMerge && <Notice tone="amber">ブランチをマージするには、GitHub の「プルリクエストの作成」と「マージ」の権限が必要です。今は見るだけです。</Notice>}
      </>)}

      {flow.pullDown.length > 0 && downLinks.length > 0 && card(
        <div data-pull-down="" style={{ display: "flex", alignItems: "center", gap: 12, fontSize: 12, color: C.text }}>
          <div style={{ flex: 1, minWidth: 0, lineHeight: 1.8 }}>
            <p style={{ fontWeight: 700 }}>直接入れた直しが、下の親に入っていません</p>
            {flow.pullDown.map(x => (
              <p key={x.name} style={{ wordBreak: "break-word" }}>
                {known(x.ticketIds).map((t, i) => <span key={t.id}>{i > 0 && "・"}<LinkBtn onClick={() => onOpenTicket(t)}>{t.wbs}</LinkBtn></span>)}
                （<code style={{ fontFamily: MONO }}>{x.into}</code> に直接入れた <a href={x.url} target="_blank" rel="noreferrer" style={{ color: C.blue }}>PR #{x.number}</a>）：
                <span style={{ color: C.amber }}>{x.missing.join("・")} に入っていません</span>
              </p>
            ))}
            <p style={{ color: C.sub }}>このままだと、次に下から上げたときに、直しが消えたりコンフリクトしたりします。</p>
          </div>
          <SmallBtn onClick={openPullDown} disabled={!canMerge}>下の親に取り込む</SmallBtn>
        </div>,
      )}

      {stopped.length > 0 && card(<>
        <p style={{ fontSize: 12, fontWeight: 700, color: C.text, marginBottom: 4 }}>止まっているマージ</p>
        {stopped.map(s => (
          <div key={s.number} data-stopped={s.number} style={{ display: "flex", alignItems: "center", gap: 10, padding: "6px 0", borderTop: `1px solid ${C.line}`, fontSize: 12, color: C.text }}>
            <span style={{ minWidth: 0, flex: 1, lineHeight: 1.7, wordBreak: "break-word" }}>
              <code style={{ fontFamily: MONO }}>{s.source}</code> → <code style={{ fontFamily: MONO }}>{s.target}</code>
              {"（"}<a href={s.url} target="_blank" rel="noreferrer" style={{ color: C.blue }}>PR #{s.number}</a>{"）"}
              {s.pullDown && <span style={{ marginRight: 6 }}><Chip tone="teal">下の親への取り込み</Chip></span>}
              <span style={{ color: s.state === "conflict" ? C.red : C.sub }}>
                {s.state === "conflict" ? (s.message || "コンフリクトで止まっています。") : "まだマージしていません。直し終えていれば、もう一度マージできます。"}
              </span>
            </span>
            {s.state === "conflict" && <SmallBtn onClick={() => retry(s, true)} disabled={!canMerge}>AI で直す</SmallBtn>}
            <SmallBtn onClick={() => retry(s)} disabled={!canMerge}>もう一度マージ</SmallBtn>
          </div>
        ))}
      </>)}

      <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 10, fontSize: 12 }}>
        <span style={{ color: C.sub }}>左のブランチの行を右へドラッグすると、右のブランチにマージします。{canMerge && "チェックを付けると、複数のブランチをまとめてマージできます。"}チケットを押すと、詳細を開きます。</span>
        <span style={{ flex: 1 }} />
        <label style={{ ...radioLabel, whiteSpace: "nowrap" }}><input type="checkbox" checked={onlyNot} onChange={e => setOnlyNot(e.target.checked)} style={{ accentColor: C.green }} />右に入っていない（未）だけを表示</label>
      </div>

      <style>{"@keyframes bb-draw{to{stroke-dashoffset:0}}@keyframes bb-dot{from{opacity:0}to{opacity:1}}"}</style>
      <div ref={boardRef} style={{ position: "relative" }}>
        {line && (
          <svg key={hoverName ?? ""} data-flow-line="" style={{ position: "absolute", inset: 0, width: "100%", height: "100%", pointerEvents: "none", zIndex: 5, overflow: "visible" }}>
            <circle cx={line.x1} cy={line.y1} r={4} fill={C.blue} />
            <path d={line.d} fill="none" stroke={C.blue} strokeWidth={2} strokeLinecap="round" pathLength={1}
              style={{ strokeDasharray: 1, strokeDashoffset: 1, animation: "bb-draw .5s ease-out forwards" }} />
            <circle cx={line.x2} cy={line.y2} r={4} fill={C.blue} style={{ opacity: 0, animation: "bb-dot .1s linear .45s forwards" }} />
          </svg>
        )}
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) 44px minmax(0,1fr)", alignItems: "stretch" }}>
          <Pane title="マージ元" select={<CustomSelect value={L} options={[{ value: NONE, label: noneLabel }, ...parentOptions]} onChange={setLeft} />}>
            {pickBar}
            {L === NONE ? noneBody() : trunk(L, whole ? wholePanel() : trunkBody(L, "left"))}
          </Pane>

          <div aria-hidden="true" style={{ display: "flex", alignItems: "center", justifyContent: "center", fontSize: 22, color: C.sub, opacity: line ? 0 : 1, transition: "opacity .15s" }}>→</div>

          <Pane title="マージ先" highlight={dragOver} select={<CustomSelect value={R} options={parentOptions} onChange={setRight} />}
            onDragOver={e => { if (!rule.ok || whole) return; e.preventDefault(); e.dataTransfer.dropEffect = "move"; if (!dragOver) setDragOver(true); }}
            onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragOver(false); }}
            onDrop={onDrop}>
            {!rule.ok ? (
              <p role="alert" style={{ fontSize: 12, color: C.red, background: C.redBg, border: "1px solid #F5C2C2", borderRadius: 8, padding: "8px 10px", lineHeight: 1.7 }}>{rule.msg}</p>
            ) : <>
              {!whole && (
                <div style={{ border: `2px dashed ${dragOver ? C.blue : "#D9D5CF"}`, background: dragOver ? C.blueBg : "transparent", borderRadius: 8, padding: "8px 10px", fontSize: 11.5, color: dragOver ? C.blue : C.sub, marginBottom: 10, textAlign: "center" }}>
                  ここにドロップすると {R} に入れます
                </div>
              )}
              {trunk(R, trunkBody(R, "right"))}
            </>}
          </Pane>
        </div>
      </div>

      {peek && whole && (
        <DialogShell title={`${R} にまだ入っていないもの`} onClose={() => setPeek(false)} minHeight={0}
          footer={<BtnSecondary onClick={() => setPeek(false)}>閉じる</BtnSecondary>}>
          <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
            <p style={{ fontSize: 12.5, color: C.text }}>［{R} へマージ］を押すと、次の {known(wholeIds).length} 件が {R} に入ります。</p>
            {trunk(L, trunkBody(L, "left", true))}
          </div>
        </DialogShell>
      )}
      {prodChange && (
        <ProdChangeDialog projectId={projectId} repo={repo} flow={flow} wbsOf={wbsOf} onClose={() => setProdChange(false)}
          onChanged={m => { toast(m); void load({ fresh: true }); }} />
      )}
      {urlOf && flow.envUrls && (
        <EnvUrlDialog projectId={projectId} repo={repo} branch={urlOf} saved={flow.envUrls[urlOf] ?? ""} shown={flow.urls[urlOf] ?? ""} auto={flow.vercel?.urls[urlOf] ?? ""}
          onClose={() => setUrlOf(null)} onSaved={applyUrls} />
      )}
      {envDialog && canEditEnvs && (() => {
        const Dialog = envDialog === "add" ? EnvAddDialog : EnvEditDialog;
        return <Dialog projectId={projectId} repo={repo} flow={flow} onClose={() => setEnvDialog(null)} onSaved={m => { toast(m); void load({ fresh: true }); }} />;
      })()}
      {prodHelp && flow.prod.help && (
        <ProdUnknownDialog repo={repo} help={flow.prod.help} releaseBranch={flow.releaseBranch} reloading={reloading}
          onReload={() => void load({ fresh: true })} onClose={() => setProdHelp(false)} />
      )}
      {request && (
        <FlowMergeDialog projectId={projectId} repo={repo} flow={flow} request={request} canCreateBranch={canCreateBranch}
          onClose={() => setRequest(null)} onChanged={() => { void load(); onUpdated(); }} />
      )}
    </div>
  );
}

/** 左右の枠（上にプルダウン） */
function Pane({ title, select, highlight, children, onDragOver, onDragLeave, onDrop }: {
  title: string; select: ReactNode; highlight?: boolean; children: ReactNode;
  onDragOver?: (e: RDragEvent) => void; onDragLeave?: (e: RDragEvent) => void; onDrop?: (e: RDragEvent) => void;
}) {
  return (
    <div onDragOver={onDragOver} onDragLeave={onDragLeave} onDrop={onDrop} data-pane={title}
      style={{ background: "#F6F7F9", border: `1px solid ${highlight ? C.blue : C.line}`, borderRadius: 12, padding: 12, minHeight: 360, minWidth: 0 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 10, marginBottom: 12 }}>
        <span style={{ fontSize: 12.5, fontWeight: 700, color: C.text, flexShrink: 0 }}>{title}</span>
        <div style={{ flex: 1, maxWidth: 320 }}>{select}</div>
      </div>
      {children}
    </div>
  );
}


/** 親のブランチの幹：上にブランチ名と環境の URL、縦の線に沿って入っているもの */
function Trunk({ name, prod, url, onEditUrl, loginNote, rename, children }: {
  name: string; prod: boolean; url?: string; children: ReactNode;
  /** 名前を変えるボタン（KAIZEN202612-112）。本番のブランチでは、押すと変えられない理由が出る */
  rename?: ReactNode;
  /** 環境の URL の登録・編集。渡さなければ入口を出さない（DB の準備がまだ） */
  onEditUrl?: () => void;
  /** URL を開くと Vercel のログインを求められるときの案内（KAIZEN202612-087） */
  loginNote?: string;
}) {
  return (
    <div>
      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6, minWidth: 0 }}>
        <span style={{ fontSize: 14, fontWeight: 700, fontFamily: MONO, color: prod ? C.prod : C.text, flexShrink: 0 }}>{prod ? "🚀 " : ""}{name}</span>
        {prod && <Chip tone="prod">本番</Chip>}
        {url && (
          <a href={url} target="_blank" rel="noreferrer" title={url}
            style={{ fontSize: 10.5, color: C.blue, fontFamily: MONO, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{url}</a>
        )}
        {url && loginNote && <span data-vercel-login-note={name} style={{ fontSize: 10.5, color: "#92400E", flexShrink: 0, whiteSpace: "nowrap" }}>{loginNote}</span>}
        {onEditUrl && (
          <span style={{ flexShrink: 0, display: "inline-flex" }}>
            <SmallBtn onClick={onEditUrl} title={`${name} の環境の URL を${url ? "編集" : "登録"}します`}>{url ? "編集" : "＋ URL を登録"}</SmallBtn>
          </span>
        )}
        {rename && <span style={{ flexShrink: 0, display: "inline-flex" }}>{rename}</span>}
      </div>
      <div style={{ marginLeft: 6, borderLeft: `2px solid ${prod ? "#D8C8F8" : "#CFCAC3"}`, paddingTop: 4 }}>{children}</div>
    </div>
  );
}
