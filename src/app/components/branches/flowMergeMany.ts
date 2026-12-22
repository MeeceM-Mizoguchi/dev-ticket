// 選んだ複数のブランチを、1回の操作でまとめてマージする実行の本体（KAIZEN202612-055）。
//
// 順番は「全部の PR を用意する → 全部をその順番で入れられるかを確かめる（試しマージ）→ 1本ずつマージする」。
// 1本でも入れられなければ、1本もマージしない。途中で止まったら、同じ ManyRun を渡し直すと続きから進む。
//
// まとめのブランチを使うときは、入れ先が2つになる（開発ブランチ → まとめのブランチ → マージ先）。
// 「まとめのブランチ → マージ先」の PR は中身が入るまで作れないので、その段の前に、もう一度確かめる。
import type { ProgressStep } from "@/app/components/shared/StepProgress";
import { GithubApiError, mergePullsBulk } from "@/app/lib/github";
import { createFlowBundle, mergeFlowPull, prepareFlowPull, type AiBusyTicket, type FlowKind, type SqlPlan } from "@/app/lib/githubFlow";
import type { GithubMergePrecheckResult } from "@/app/types";
import type { MergeSql } from "./MergeSql";

/** 一度に選べる本数。サーバーの MAX_BULK_MERGE と同じ */
export const MANY_MAX = 20;

/** 選んだブランチ1本 */
export interface ManyPart {
  name: string; kind: FlowKind;
  /** これから入るチケットの番号 */
  wbs: string[];
  /** まだ PR の無いチケットの番号。allUnfinished … 全部のチケットに PR が無い */
  unfinished: string[]; allUnfinished: boolean;
}

export interface ManyLink {
  from: string; into: string;
  /** todo … PR がまだ／ready … PR がある／merged … マージした／inside … もう入っていた */
  state: "todo" | "ready" | "merged" | "inside";
  number?: number; url?: string;
  /** 止まった理由。fix … このブランチだけでもコンフリクトしている（「AI で直す」を出せる） */
  stop?: { text: string; fix: boolean };
}

type ManyAt = { kind: "create" } | { kind: "prepare" | "check" | "merge"; into: string; name?: string } | null;

export interface ManyRun {
  links: ManyLink[];
  /** 最後のマージ先 */
  final: string;
  create: string | null; created: boolean;
  /** 失敗しているチェックを押し切る理由（PR の番号ごと） */
  reasons: Map<number, string>;
  /** SQL を流し終えた */
  sqlDone: boolean;
  /** マージは済んでいて、まだ流し終わっていない SQL */
  sqlAfter?: SqlPlan;
  /** ステータスが進んだチケットの番号 */
  advanced: string[];
  /** 今していること */
  at: ManyAt;
  /** 確かめ終わったマージ先 */
  checked: string[];
}

export type ManyOutcome =
  | { phase: "done" | "conflict" | "sql" }
  | { phase: "reason"; gate: GithubMergePrecheckResult }
  /** aiBusy … AIで実装中のチケットがあるため、main へのマージを止めた（KAIZEN202612-074） */
  | { phase: "error"; error: string; aiBusy?: AiBusyTicket[] };

export interface ManyCtx {
  projectId: string; repo: string;
  /** まだ PR の無いチケットも、一緒に進めるブランチ */
  finish: string[];
  sql: Pick<MergeSql, "planFor" | "recheck" | "run" | "runAfterMerge" | "drop">;
  draw: () => void;
  /** 判定中のときに待つ時間 */
  waitMs?: number;
}

export const isIn = (l: ManyLink) => l.state === "merged" || l.state === "inside";

/** 入れる順番。via … まとめのブランチ。開発ブランチを全部そこに入れてから、マージ先へ1回で入れる */
export function manyLinks(parts: ManyPart[], final: string, via: string): ManyLink[] {
  const link = (from: string, into: string): ManyLink => ({ from, into, state: "todo" });
  const devs = via ? parts.filter(p => p.kind === "dev") : [];
  if (!devs.length) return parts.map(p => link(p.name, final));
  return [
    ...devs.map(p => link(p.name, via)), link(via, final),
    // 選んだ中のまとめのブランチは、マージ先へ直接入れる
    ...parts.filter(p => p.kind !== "dev" && p.name !== via).map(p => link(p.name, final)),
  ];
}

export const newManyRun = (links: ManyLink[], final: string, create: string | null): ManyRun =>
  ({ links, final, create, created: false, reasons: new Map(), sqlDone: false, advanced: [], at: null, checked: [] });

/** 外せるブランチ（止まったもののうち、選んだブランチ）。まとめのブランチの段は外せない */
export const droppable = (run: ManyRun) => run.links.filter(l => l.stop && !isIn(l) && !run.links.some(x => x.into === l.from));

/** 止まったブランチを外したあとに残る段 */
export function afterDrop(run: ManyRun): ManyLink[] {
  const out = droppable(run);
  const rest = run.links.filter(l => !out.includes(l));
  // まとめのブランチに入れるものが無くなったら、まとめのブランチも入れない
  return rest.filter(l => !out.some(o => o.into === l.from) || rest.some(x => x.into === l.from));
}

/** 止まったブランチを外す。外した名前を返す */
export function dropStopped(run: ManyRun): string[] {
  const names = droppable(run).map(l => l.from);
  run.links = afterDrop(run);
  return names;
}

const precheckOf = (e: unknown) => (e instanceof GithubApiError ? e.precheck : undefined);
const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";

export async function runMany(run: ManyRun, ctx: ManyCtx): Promise<ManyOutcome> {
  try {
    return await go(run, ctx);
  } catch (e) {
    return { phase: "error", error: messageOf(e), ...(e instanceof GithubApiError && e.aiBusy?.length ? { aiBusy: e.aiBusy } : {}) };
  } finally {
    run.at = null;
    ctx.draw();
  }
}

async function go(run: ManyRun, ctx: ManyCtx): Promise<ManyOutcome> {
  const { projectId, repo, sql } = ctx;
  const { final } = run;
  const step = (at: ManyAt) => { run.at = at; ctx.draw(); };
  for (const l of run.links) l.stop = undefined;
  run.checked = [];

  const runSqlAfter = async (plan: SqlPlan) => {
    run.sqlAfter = plan; step(null);
    if (!await sql.runAfterMerge(plan)) return false;
    run.sqlAfter = undefined; run.sqlDone = true;
    return true;
  };
  if (run.sqlAfter && !await runSqlAfter(run.sqlAfter)) return { phase: "sql" };

  if (run.create && !run.created) {
    step({ kind: "create" });
    await createFlowBundle({ projectId, repo, name: run.create, target: final });
    run.created = true;
  }

  const left = (into?: string) => run.links.filter(l => !isIn(l) && (!into || l.into === into));
  /** 中身がまだ入っていないまとめのブランチは、PR を作れない */
  const waiting = (l: ManyLink) => run.links.some(x => x.into === l.from && !isIn(x));

  /** PR を用意する。止まったものがあれば false */
  const prepare = async (links: ManyLink[]) => {
    for (const l of links.filter(x => x.state === "todo")) {
      step({ kind: "prepare", into: l.into, name: l.from });
      try {
        const p = await prepareFlowPull({ projectId, repo, source: l.from, target: l.into, finish: ctx.finish.includes(l.from) });
        if (p.none) { l.state = "inside"; continue; }
        l.number = p.number; l.url = p.url;
        if (p.conflict) l.stop = { text: p.message ?? "コンフリクトしています。", fix: true };
        else l.state = "ready";
      } catch (e) {
        // AIで実装中のチケットがあるときは、一覧と「予定を外す」を出すため、ここで止めずに画面へ返す（KAIZEN202612-074）
        if (e instanceof GithubApiError && e.aiBusy?.length) throw e;
        l.stop = { text: messageOf(e), fix: false };
        return false;
      }
    }
    return !links.some(l => l.stop);
  };

  const byNumber = (n: number) => run.links.find(l => l.number === n && !isIn(l));
  const gateOf = (pre: GithubMergePrecheckResult): ManyOutcome => {
    const rows = pre.results.filter(r => r.checkGate?.level === "reason");
    for (const r of rows) { const l = byNumber(r.number); if (l) l.stop = { text: "失敗しているチェックがあります。", fix: false }; }
    return { phase: "reason", gate: { ...pre, results: rows.map(r => ({ ...r, title: byNumber(r.number)?.from ?? r.title })) } };
  };

  /** 全部を、この順番で入れられるかを確かめる。入れられれば null */
  const check = async (links: () => ManyLink[], into: string, heads?: Record<string, string>): Promise<ManyOutcome | null> => {
    for (let tries = 0; ; tries++) {
      const numbers = links().map(l => l.number!);
      if (!numbers.length) return null;
      step({ kind: "check", into });
      const call = (reason: string) => mergePullsBulk(projectId, numbers, "squash", reason, undefined, undefined, repo, { heads, checkOnly: true });
      let pre: GithubMergePrecheckResult | undefined;
      try { await call(""); return null; } catch (e) { pre = precheckOf(e); if (!pre) throw e; }
      if (pre.needsReason) {
        // 理由は、書いたときに見せていたブランチだけに使う。ほかにも失敗があれば、もう一度聞く
        const gated = pre.results.filter(r => r.checkGate?.level === "reason").map(r => r.number);
        if (gated.some(n => !run.reasons.has(n))) return gateOf(pre);
        try { await call(reasonText(run, gated)); return null; } catch (e) { pre = precheckOf(e); if (!pre || pre.needsReason) throw e; }
      }

      let again = false;
      for (const r of pre.results.filter(x => !x.ok)) {
        const l = byNumber(r.number);
        if (!l) continue;
        if (r.conflict || r.conflictAfter?.length) {
          const after = (r.conflictAfter ?? []).map(n => run.links.find(x => x.number === n)?.from ?? `#${n}`);
          l.stop = !r.conflict ? { text: r.reason ?? "確かめられませんでした。", fix: false }
            : after.length ? { text: `${after.map(n => `「${n}」`).join("")}のあとに入れると、コンフリクトします。`, fix: false }
              : { text: `${l.into} の変更とコンフリクトしています。`, fix: true };
          continue;
        }
        l.stop = { text: r.reason ?? "マージできない状態です。", fix: false };
        if (r.checkGate || pre.trial || tries >= 2) continue;
        // 人が先にマージしていた・まだ判定中だった、かもしれない
        try {
          const m = await mergeFlowPull({ projectId, repo, number: r.number, checkOnly: true });
          if (!m.ok) { l.number = m.number; l.url = m.url; l.stop = { text: m.message, fix: true }; continue; }
          if (m.already) entered(l, m.tickets);
          l.stop = undefined; again = true;
        } catch (e) {
          // 閉じられた PR などは、次に PR の用意からやり直す
          l.state = "todo";
          l.stop = { text: messageOf(e), fix: false };
        }
      }
      if (run.links.some(l => l.stop)) return { phase: "conflict" };
      if (!again) throw new Error("マージできるかを確かめられませんでした。時間をおいて、もう一度お試しください。");
    }
  };

  const entered = (l: ManyLink, tickets?: { wbs: string }[]) => {
    l.state = "merged"; l.stop = undefined;
    run.advanced = Array.from(new Set([...run.advanced, ...(tickets ?? []).map(t => t.wbs)]));
  };

  const mergeOne = async (l: ManyLink, heads?: Record<string, string>): Promise<ManyOutcome | null> => {
    step({ kind: "merge", into: l.into, name: l.from });
    for (let tries = 0; ; tries++) {
      try {
        const m = await mergeFlowPull({ projectId, repo, number: l.number!, reason: run.reasons.get(l.number!), heads });
        if (m.ok) { entered(l, m.tickets); return null; }
        l.number = m.number; l.url = m.url; l.stop = { text: m.message, fix: true };
        return { phase: "conflict" };
      } catch (e) {
        if (e instanceof GithubApiError && e.aiBusy?.length) throw e;
        const pre = precheckOf(e);
        // 前のマージでマージ先が進むと、GitHub が計算し直す。終わるまで待つ
        if (pre?.pending && tries < 5) { await new Promise(ok => setTimeout(ok, ctx.waitMs ?? 3000)); continue; }
        if (pre?.needsReason) return gateOf(pre);
        l.stop = { text: messageOf(e), fix: false };
        return { phase: "conflict" };
      }
    }
  };

  if (!await prepare(left().filter(l => !waiting(l)))) return { phase: "conflict" };
  // まとめのブランチを使うとき。先に入れるものをマージする前に、用意できた PR を全部確かめる
  const early = run.links.filter(l => l.into !== final);
  if (early.some(l => !isIn(l))) {
    const bad = await check(() => left().filter(l => l.state === "ready"), early[0].into);
    if (bad) return bad;
    run.checked.push(early[0].into);
    for (const l of early) {
      const stop = isIn(l) ? null : await mergeOne(l);
      if (stop) return stop;
    }
  }

  if (!await prepare(left(final))) return { phase: "conflict" };
  const merged = () => run.links.some(l => l.state === "merged");
  let plan: SqlPlan | null = null;
  if (!run.sqlDone) {
    // 入れるものも、入れたものも無ければ、SQL も流さない
    const any = left(final).length > 0 || run.links.some(l => l.into === final && l.state === "merged");
    if (any && sql.planFor(final)) plan = await sql.recheck({ base: final, numbers: left(final).map(l => l.number!) }, merged());
    else sql.drop(final);
  }
  const bad = await check(() => left(final), final, plan?.heads);
  if (bad) return bad;
  run.checked.push(final);
  if (plan?.sqlFirst) {
    // 本番の DB。全部入れられることを確かめてから SQL を全部流し、成功したらマージする
    step(null);
    const numbers = left(final).map(l => l.number!);
    if (!await sql.run(plan, { numbers, reason: reasonText(run, numbers) })) return { phase: "sql" };
    run.sqlDone = true;
  }
  for (const l of left(final)) {
    const stop = await mergeOne(l, plan?.heads);
    if (stop) return stop;
  }
  if (plan && !plan.sqlFirst && !await runSqlAfter(plan)) return { phase: "sql" };
  return { phase: "done" };
}

const reasonText = (run: ManyRun, numbers: number[]) => Array.from(new Set(numbers.map(n => run.reasons.get(n)).filter(Boolean))).join(" / ");

/** 進み具合の行。sqlStep … マージ先の SQL の行。sqlFirst … SQL をマージの前に流す */
export function manySteps(run: ManyRun, sqlStep: ProgressStep | null, sqlFirst: boolean): ProgressStep[] {
  const out: ProgressStep[] = [];
  const { at, final } = run;
  const bases = Array.from(new Set(run.links.map(l => l.into)));
  if (run.create) {
    out.push({ key: "create", state: run.created ? "done" : at?.kind === "create" ? "running" : at ? "pending" : "failed",
      text: run.created ? `${run.create} を作りました` : at?.kind === "create" ? `${run.create} を作っています` : `${run.create} を作れませんでした` });
  }
  for (const into of bases) {
    const links = run.links.filter(l => l.into === into), total = links.length;
    const now = (kind: "prepare" | "check" | "merge") => at?.kind === kind && at.into === into;
    const name = at && at.kind !== "create" ? at.name : undefined;
    const nth = links.findIndex(l => l.from === name);
    const percent = Math.round((Math.max(nth, 0) / total) * 100);
    const ready = links.every(l => l.state !== "todo");
    const stopped = links.filter(l => l.stop);
    out.push({ key: `prepare-${into}`, state: now("prepare") ? "running" : ready ? "done" : stopped.some(l => l.state === "todo") ? "failed" : "pending",
      ...(now("prepare") ? { percent, hint: name } : {}),
      text: now("prepare") ? `${into} に入れる PR を用意しています（${total}本中 ${nth + 1}本目）` : ready ? `${into} に入れる PR を用意しました（${total}本）`
        : stopped.some(l => l.state === "todo") ? `${into} に入れる PR を用意できませんでした` : `${into} に入れる PR の用意を待っています` });
    const checked = run.checked.includes(into) || links.every(isIn);
    const checkBad = !checked && stopped.some(l => l.state === "ready");
    out.push({ key: `check-${into}`, state: now("check") ? "running" : checked ? "done" : checkBad ? "failed" : "pending",
      hint: now("check") ? "1本でも入れられなければ、1本もマージしません" : undefined,
      text: now("check") ? "全部をこの順番で入れられるかを確かめています" : checked ? "全部をこの順番で入れられることを確かめました"
        : checkBad ? "入れられないブランチがあります" : "全部を入れられるかの確認を待っています" });
    if (into === final && sqlStep && sqlFirst) out.push(sqlStep);
    const done = links.filter(isIn).length;
    const mergeBad = checked && !!stopped.length;
    out.push({ key: `merge-${into}`, state: now("merge") ? "running" : done === total ? "done" : mergeBad ? "failed" : "pending",
      ...(now("merge") ? { percent, hint: name } : {}),
      text: now("merge") ? `${into} にマージしています（${total}本中 ${nth + 1}本目）` : done === total ? `${into} にマージしました（${total}本）`
        : mergeBad ? `${into} へのマージが、${total}本中 ${done}本で止まりました` : `${into} へのマージを待っています` });
    if (into === final && sqlStep && !sqlFirst) out.push(sqlStep);
  }
  return out;
}
