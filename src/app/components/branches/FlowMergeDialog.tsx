// ブランチどうしのマージの確認と実行（ENHA2-061-4・5）。
//
// 1つの操作で、まとめのブランチを作る → PR を作る → マージ、を順に行う（段ごとに PR は1つ）。
// コンフリクトで止まったら「AI で直す」で手順書をコピーし、直ったあと［もう一度マージ］で同じ段から続ける。
// 選んだ複数のブランチをまとめて入れるとき（request.many）の実行は、flowMergeMany.ts で行う（KAIZEN202612-055）。
// main へのマージを、AIで実装中のチケットがあるために止めたときは、そのチケットと「予定を外す」を出す（KAIZEN202612-074）。
import { useReducer, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { StepProgressPanel, type ProgressStep, type StepState } from "@/app/components/shared/StepProgress";
import { CheckGateNotice, REASON_MIN } from "@/app/components/github/CheckGateNotice";
import { branchNameError } from "@/app/components/github/CreateBranchDialog";
import { celebrateMerge } from "@/app/components/github/MergeCelebration";
import { GithubApiError } from "@/app/lib/github";
import {
  buildConflictPrompt, createFlowBundle, mergeFlowPull, prepareFlowFix, prepareFlowPull, reachesProd, releaseFlowReserve,
  type AiBusyTicket, type FlowState, type SqlPlan, type SqlPlanItem,
} from "@/app/lib/githubFlow";
import { submitOnEnter } from "@/app/lib/submitKey";
import { copyText } from "@/lib/clipboard";
import type { GithubMergePrecheckResult } from "@/app/types";
import { afterDrop, dropStopped, droppable, isIn, manyLinks, manySteps, newManyRun, runMany, type ManyLink, type ManyPart, type ManyRun } from "./flowMergeMany";
import { ManyOrder, ManyStatus, ManyUnfinished } from "./FlowMergeManyParts";
import { SqlAfterMerge, useMergeSql } from "./MergeSql";
import { C, MONO, Notice, PrimaryBtn, radioLabel } from "./parts";
import { useModalPortalTarget } from "@/app/components/shared/ModalLayer";

/** 1段のマージ。number … 止まっていた PR をもう一度マージするとき */
export interface FlowLink { from: string; into: string; pullDown?: boolean; number?: number }

export interface FlowMergeRequest {
  links: FlowLink[];
  /** 入るチケットの番号 */
  wbs: string[];
  /** stg へ開発ブランチを入れるとき。入れ方（まとめるか）を選ぶ */
  choose?: boolean;
  /** このブランチで、まだ PR の無いチケットの番号 */
  unfinished?: string[];
  /** 全部のチケットに PR が無い（マージすると、実装し終えたものとして進む） */
  allUnfinished?: boolean;
  /** 直接入れた直しを取り込むとき。環境ごとの、まだ入っていない直し。この中から、取り込む環境を選ぶ（ENHA2-062-4） */
  envs?: { name: string; wbs: string[] }[];
  /** 前にコンフリクトで止まったもの。止まった状態から開く（「AI で直す」を押せる） */
  stopped?: { url: string; message: string | null };
  /** 選んだ複数のブランチを、この順番でまとめて入れるとき。links には、それぞれをマージ先へ入れる段が入る */
  many?: ManyPart[];
}

type Mode = "newBundle" | "bundle" | "direct";
/** sql … SQL が途中で止まった */
type Phase = "confirm" | "running" | "conflict" | "reason" | "error" | "sql" | "done";
/** sqlAfter … マージは済んでいて、まだ流し終わっていない SQL */
interface LinkState { pr: StepState; merge: StepState; number?: number; url?: string; note?: string; sql?: boolean; sqlFirst?: boolean; sqlAfter?: SqlPlan }

/** それぞれのマージで、これから入るもの。前の段で入るブランチの分も数える */
function sqlItemsOf(links: FlowLink[], parents: string[]): SqlPlanItem[] {
  const sources = (i: number): string[] => [links[i].from, ...links.flatMap((l, j) => (j < i && l.into === links[i].from ? sources(j) : []))];
  return links.map((l, i) => (l.number ? { base: l.into, numbers: [l.number] } : { base: l.into, sources: sources(i) })).filter(x => parents.includes(x.base));
}

const code = (t: string) => <code style={{ fontFamily: MONO }}>{t}</code>;

export function FlowMergeDialog({ projectId, repo, flow, request, canCreateBranch, onClose, onChanged }: {
  projectId: string;
  repo: string;
  flow: FlowState;
  request: FlowMergeRequest;
  canCreateBranch: boolean;
  onClose: () => void;
  /** GitHub の状態が変わったとき（画面とチケットを読み直す） */
  onChanged: () => void;
}) {
  // KAIZEN202612-075 body の直下ではなく、このタブの出し先へ出す（別のタブへ移ったら、いっしょに隠れる）
  const modalRoot = useModalPortalTarget();
  const bundles = flow.bundles;
  const pullDown = !!request.links[0].pullDown;
  // 取り込む環境。はじめはどれも選ばない（自動では取り込まない）。main へ戻す分は選ばせず、いつも先に行う
  const envs = request.envs ?? [];
  const [picked, setPicked] = useState<string[]>([]);
  const baseLink = envs.length ? request.links.find(l => !envs.some(e => e.name === l.into)) : undefined;
  const links = envs.length ? request.links.filter(l => l === baseLink || picked.includes(l.into)) : request.links;
  const first = links[0] ?? request.links[0];
  const finalInto = (links[links.length - 1] ?? first).into;

  const [mode, setMode] = useState<Mode>(!request.choose ? "direct" : bundles.length ? "bundle" : canCreateBranch ? "newBundle" : "direct");
  const [bundleSel, setBundleSel] = useState(bundles[0]?.name ?? "");
  const [newBundle, setNewBundle] = useState("");
  const [finish, setFinish] = useState(false);
  const [phase, setPhase] = useState<Phase>(request.stopped ? "conflict" : "confirm");
  const [steps, setSteps] = useState<ProgressStep[]>(() => (request.stopped
    ? [{ key: "merge0", state: "failed", text: `${first.into} にマージできませんでした`, hint: request.stopped.message ?? undefined }] : []));
  const [error, setError] = useState<string | null>(null);
  const [gate, setGate] = useState<GithubMergePrecheckResult | null>(null);
  const [reason, setReason] = useState("");
  const [merged, setMerged] = useState<string[]>([]);
  // 「AI で直す」
  const [fixing, setFixing] = useState(false);
  /** KAIZEN202612-069 ブランチごとの［AI で直す］で、いま直しているブランチの PR 番号。そのボタンにぐるぐるを出す */
  const [fixingNumber, setFixingNumber] = useState<number | null>(null);
  const [fixNote, setFixNote] = useState<{ tone: "ok" | "red"; text: string } | null>(null);
  const [manualPrompt, setManualPrompt] = useState<string | null>(null);
  /** KAIZEN202612-074 main へのマージを止めた、AIで実装中のチケット */
  const [aiBusy, setAiBusy] = useState<AiBusyTicket[] | null>(null);

  const busyRef = useRef(false);
  /** 実行中の段。止まったところから続けるため、描画とは別に持つ */
  const run = useRef<{ links: FlowLink[]; states: LinkState[]; create: string | null; created: boolean } | null>(request.stopped ? {
    links: request.links, create: null, created: false,
    states: request.links.map(l => ({ pr: "done", merge: "failed", number: l.number, url: request.stopped!.url, note: request.stopped!.message ?? undefined })),
  } : null);

  // まとめてマージ。外したブランチ・ブランチごとの「一緒に進める」
  const { many } = request;
  const manyRun = useRef<ManyRun | null>(null);
  /** SQL をマージの前に流すか（進み具合の行の並べ方） */
  const sqlFirst = useRef(false);
  const [, redraw] = useReducer((n: number) => n + 1, 0);
  const [dropped, setDropped] = useState<string[]>([]);
  const [finishOf, setFinishOf] = useState<string[]>([]);
  const parts = (many ?? []).filter(p => !dropped.includes(p.name));
  const partWbs = (p: ManyPart) => (p.allUnfinished || finishOf.includes(p.name) ? p.wbs : p.wbs.filter(w => !p.unfinished.includes(w)));

  const newName = newBundle.trim().replace(/^refs\/heads\//, "");
  const nameTaken = !!newName && (flow.parents.includes(newName) || bundles.some(b => b.name === newName) || flow.live.some(b => b.name === newName));
  const chooseError = !request.choose ? null
    : mode === "newBundle"
      ? !newName ? "まとめのブランチの名前を入れてください。"
        : nameTaken ? "この名前のブランチは既にあります。別の名前にするか、「既にあるまとめのブランチに入れる」を選んでください。"
          : branchNameError(newName)
      : mode === "bundle" && !bundles.some(b => b.name === bundleSel) ? "まとめのブランチを選んでください。" : null;
  const noEnv = envs.length > 0 && !picked.length;
  const via = !request.choose || mode === "direct" ? "" : mode === "newBundle" ? newName : bundleSel;
  const toProd = reachesProd(flow, finalInto) && !pullDown;

  // まだ PR の無いチケットは、一緒に進めると選んだときだけ数える
  const wbs = many ? Array.from(new Set(parts.flatMap(partWbs))) : envs.length ? request.wbs.filter(w => baseLink || envs.some(e => picked.includes(e.name) && e.wbs.includes(w)))
    : request.allUnfinished || finish ? request.wbs : request.wbs.filter(w => !request.unfinished?.includes(w));

  // マージと一緒に流す SQL。新しく作るまとめのブランチは、まだ GitHub に無いので、入れる開発ブランチだけを見る
  const todo: FlowLink[] = via ? [{ from: first.from, into: via }, { from: via, into: finalInto }] : links;
  const sql = useMergeSql({
    projectId, repo, locked: phase === "running" || phase === "done", keep: !!many && phase !== "confirm",
    // まとめて入れるときは、同じマージ先の予定が1つになるように、全部のブランチを1つにして渡す
    items: many ? (flow.parents.includes(finalInto) ? [{ base: finalInto, sources: Array.from(new Set([...(via && mode === "bundle" && parts.some(p => p.kind === "dev") ? [via] : []), ...parts.map(p => p.name)])) }] : [])
      : noEnv ? [] : mode === "newBundle" && request.choose ? sqlItemsOf([{ from: first.from, into: finalInto }], flow.parents) : sqlItemsOf(todo, flow.parents),
  });

  const draw = () => {
    const r = run.current;
    if (!r) return;
    const out: ProgressStep[] = [];
    if (r.create) {
      const running = !r.created;
      out.push({ key: "create", state: running ? "running" : "done",
        text: running ? `${r.create} を ${flow.defaultBranch} から作っています` : `${r.create} を ${flow.defaultBranch} から作りました` });
    }
    r.links.forEach((l, i) => {
      const s = r.states[i];
      const pair = `PR（${l.from} → ${l.into}）`;
      out.push({ key: `pr${i}`, state: s.pr, text: s.pr === "pending" ? `${pair}の作成を待っています`
        : s.pr === "running" ? `${pair}を用意しています`
          : s.pr === "none" ? `${l.from} の変更は、もう ${l.into} に入っています`
            : s.pr === "failed" ? `${pair}を用意できませんでした`
              : l.number ? `PR #${s.number} を使います` : `${pair}を用意しました（#${s.number}）` });
      if (s.pr === "none") return;
      out.push({ key: `merge${i}`, state: s.merge, hint: s.note, text: s.merge === "pending" ? `${l.into} へのマージを待っています`
        : s.merge === "running" ? `${l.from} を ${l.into} にマージしています`
          : s.merge === "failed" ? `${l.into} にマージできませんでした` : `${l.from} を ${l.into} にマージしました` });
    });
    setSteps(out);
  };

  const proceed = async (withReason = "") => {
    if (busyRef.current) return;
    busyRef.current = true;
    const r = run.current!;
    setPhase("running"); setError(null); setGate(null); setFixNote(null); setManualPrompt(null); setAiBusy(null);
    let current = -1;
    try {
      draw();
      if (r.create && !r.created) {
        await createFlowBundle({ projectId, repo, name: r.create, target: finalInto });
        r.created = true;
      }
      for (let i = 0; i < r.links.length; i++) {
        const l = r.links[i], s = r.states[i];
        if (s.sqlAfter) {
          if (!await sql.runAfterMerge(s.sqlAfter)) { setPhase("sql"); return; }
          s.sqlAfter = undefined;
        }
        if (s.merge === "done" || s.pr === "none") continue;
        current = i;
        s.note = undefined;
        // 用意できている PR（止まっていたもの・理由を書き足したもの）は作り直さない
        if (!s.number) {
          s.pr = "running"; draw();
          const p = await prepareFlowPull({ projectId, repo, source: l.from, target: l.into, pullDown: l.pullDown, finish: i === 0 && finish });
          if (p.none) { s.pr = "none"; draw(); continue; }
          s.number = p.number; s.url = p.url;
          if (p.conflict) {
            s.pr = "done"; s.merge = "failed"; s.note = p.message;
            draw(); setPhase("conflict"); return;
          }
        }
        s.pr = "done"; s.merge = "running"; s.sql = false; draw();
        const at = { projectId, repo, number: s.number!, reason: withReason || undefined };
        // SQL も流すとき。実行先と中身を読み直し、開いたときと違えば、何もせずに止める
        const plan = sql.planFor(l.into) ? await sql.recheck({ base: l.into, numbers: [s.number!] }) : null;
        if (!plan) sql.drop(l.into);
        const heads = plan?.heads;
        let m: Awaited<ReturnType<typeof mergeFlowPull>> | null = null;
        if (plan) { s.sql = true; s.sqlFirst = plan.sqlFirst; }
        if (plan?.sqlFirst) {
          // 本番の DB。マージできることを先に確かめ、SQL が全部成功してからマージする
          const c = await mergeFlowPull({ ...at, heads, checkOnly: true });
          if (!c.ok || c.already) m = c;
          else {
            s.merge = "pending"; draw();
            if (!await sql.run(plan, { numbers: [s.number!], reason: withReason })) { setPhase("sql"); return; }
            s.merge = "running"; draw();
          }
        }
        m ??= await mergeFlowPull({ ...at, heads });
        if (!m.ok) {
          s.number = m.number; s.url = m.url; s.merge = "failed"; s.note = m.message; s.sql = false;
          draw(); setPhase("conflict"); return;
        }
        // 理由は、書いたときに止まっていた PR だけに使う
        withReason = "";
        s.merge = "done"; draw();
        setMerged((m.tickets ?? []).map(t => t.wbs));
        // already … 人が先にマージしていた。SQL を先に流せなかったので、ここで流す
        if (plan && (!plan.sqlFirst || m.already)) {
          s.sqlFirst = false; s.sqlAfter = plan;
          if (!await sql.runAfterMerge(plan)) { setPhase("sql"); return; }
          s.sqlAfter = undefined;
        }
      }
      // 全部「もう入っている」だったときは、お祝いを出さない
      if (toProd && r.states.some(s => s.merge === "done")) {
        // SQL も流したときは、閉じずに、流した SQL の結果を見せる
        if (r.states.some(s => s.sql)) setPhase("done");
        else onClose();
        celebrateMerge({ title: `${r.links[0].from} を ${finalInto} にマージ`, sub: `${finalInto} ← ${r.links[r.links.length - 1].from}` });
        return;
      }
      setPhase("done");
    } catch (e) {
      const s = r.states[current];
      if (s) { if (s.pr === "running") s.pr = "failed"; else s.merge = "failed"; }
      draw();
      setError((e as Error)?.message ?? "マージできませんでした。");
      setAiBusy(e instanceof GithubApiError && e.aiBusy?.length ? e.aiBusy : null);
      if (e instanceof GithubApiError && e.precheck?.needsReason) { setGate(e.precheck); setPhase("reason"); }
      else setPhase("error");
    } finally {
      busyRef.current = false;
      onChanged();
    }
  };

  const goMany = async () => {
    if (busyRef.current) return;
    busyRef.current = true;
    const r = manyRun.current!;
    setPhase("running"); setError(null); setGate(null); setFixNote(null); setManualPrompt(null); setAiBusy(null);
    try {
      const out = await runMany(r, { projectId, repo, finish: finishOf, sql, draw: redraw });
      setMerged(r.advanced);
      if (out.phase === "error") { setError(out.error); setAiBusy(out.aiBusy ?? null); }
      if (out.phase === "reason") { setGate(out.gate); setReason(""); }
      setPhase(out.phase);
      const inNow = r.links.filter(l => l.into === finalInto && l.state === "merged");
      if (out.phase === "done" && toProd && inNow.length) {
        celebrateMerge({ title: inNow.length > 1 ? `${inNow.length}本のブランチを ${finalInto} にマージ` : `${inNow[0].from} を ${finalInto} にマージ`, sub: `${finalInto} ← ${inNow.map(l => l.from).join("・")}` });
      }
    } finally {
      busyRef.current = false;
      onChanged();
    }
  };
  const goManyWithReason = () => {
    for (const x of gate?.results ?? []) manyRun.current!.reasons.set(x.number, reason.trim());
    void goMany();
  };
  const dropAndGo = () => {
    if (busyRef.current) return;
    const names = dropStopped(manyRun.current!);
    setDropped(v => [...v, ...names]);
    void goMany();
  };

  const start = () => {
    if (busyRef.current || chooseError || noEnv) return;
    if (many) {
      manyRun.current = newManyRun(manyLinks(parts, finalInto, via), finalInto, mode === "newBundle" && via ? via : null);
      void goMany();
      return;
    }
    run.current = {
      links: todo, create: request.choose && mode === "newBundle" ? newName : null, created: false,
      states: todo.map(l => ({ pr: "pending", merge: "pending", number: l.number })),
    };
    void proceed();
  };

  const fixWithAi = async (link?: ManyLink) => {
    const s = link ?? run.current?.states.find(x => x.merge === "failed");
    if (busyRef.current || !s?.number) return;
    busyRef.current = true;
    setFixing(true); setFixNote(null); setManualPrompt(null);
    setFixingNumber(link ? s.number : null);
    try {
      const r = await prepareFlowFix({ projectId, repo, number: s.number });
      if (!r.conflict) { setFixNote({ tone: "ok", text: "コンフリクトは、もう直っています。［もう一度マージ］を押してください。" }); return; }
      s.number = r.number; s.url = r.url;
      const text = buildConflictPrompt(repo, r);
      if (await copyText(text)) setFixNote({ tone: "ok", text: "手順をコピーしました。AI に貼り付けてください。AI が直し終えたら、［もう一度マージ］を押します。" });
      else { setManualPrompt(text); setFixNote({ tone: "red", text: "自動でコピーできませんでした。下の文を手でコピーして、AI に貼り付けてください。" }); }
    } catch (e) {
      setFixNote({ tone: "red", text: (e as Error)?.message ?? "準備できませんでした。" });
    } finally {
      busyRef.current = false;
      setFixing(false);
      setFixingNumber(null);
    }
  };

  const running = phase === "running";
  const row = (label: string, value: ReactNode) => (
    <div style={{ display: "flex", gap: 12, fontSize: 12.5 }}>
      <span style={{ width: 84, flexShrink: 0, color: "#6B6458" }}>{label}</span>
      <span style={{ color: C.text, minWidth: 0, wordBreak: "break-word" }}>{value}</span>
    </div>
  );
  const radio = (m: Mode, label: ReactNode, body?: ReactNode, disabled = false) => (
    <div>
      <label style={{ ...radioLabel, display: "flex", width: "fit-content", alignItems: "flex-start", fontSize: 12.5, opacity: disabled ? 0.5 : 1, cursor: disabled ? "not-allowed" : "pointer" }}>
        <input type="radio" checked={mode === m} disabled={disabled} onChange={() => setMode(m)} style={{ marginTop: 3, accentColor: C.green }} />
        <span>{label}</span>
      </label>
      {mode === m && body && <div style={{ margin: "6px 0 2px 22px" }}>{body}</div>}
    </div>
  );
  const stoppedAt = run.current?.states.find(s => s.merge === "failed" && s.number);
  const reasonShort = reason.trim().length < REASON_MIN;
  /** マージは済んでいて、SQL だけが止まっている */
  const onlySql = phase === "sql" && (!!run.current?.states.some(s => s.sqlAfter) || !!manyRun.current?.sqlAfter);
  const manyIn = manyRun.current?.links.filter(isIn) ?? [];
  const outs = manyRun.current ? droppable(manyRun.current) : [];
  const manySql = many ? sql.planFor(finalInto) : null;
  if (manySql) sqlFirst.current = manySql.sqlFirst;
  // 外したあとに何も残らないときは、出さない（先に入った分の SQL が残っていれば、それだけを流せる）
  const restOf = manyRun.current ? afterDrop(manyRun.current).filter(l => !isIn(l)) : [];
  const restSql = !restOf.length && manyIn.some(l => l.into === finalInto) && !!manySql;
  const dropBtn = outs.length > 0 && (restOf.length > 0 || restSql) && (
    <BtnSecondary onClick={dropAndGo} disabled={fixing}>{outs.length === 1 ? `${outs[0].from} を` : `止まった ${outs.length}本を`}外して、{restOf.length ? "残りをマージする" : "SQL を流す"}</BtnSecondary>
  );
  // ブランチの名前が長いと1段に入らないので、入らない分は段を分ける（ボタンの中で折り返さない）
  const footRow = { display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: 8 } as const;
  // SQL の行を、マージの行の前（本番の DB）か後ろに入れる
  const shownSteps = manyRun.current ? manySteps(manyRun.current, sql.stepOf(finalInto), sqlFirst.current) : steps.flatMap(x => {
    const i = /^merge(\d+)$/.exec(x.key)?.[1];
    const s = i ? run.current?.states[Number(i)] : undefined;
    const step = s?.sql ? sql.stepOf(run.current!.links[Number(i)].into) : null;
    return step ? (s!.sqlFirst ? [step, x] : [x, step]) : [x];
  });
  const title = phase === "done" ? "マージが終わりました" : onlySql ? "マージは済み・SQL が止まりました" : phase === "conflict" || phase === "reason" || phase === "error" || phase === "sql" ? "マージが止まりました"
    : pullDown ? "下の親に取り込む" : "マージの確認";
  const lead = phase === "done" ? "マージが終わりました。" : running ? "マージを実行しています。"
    : many && phase !== "confirm" && !onlySql
      ? `${phase === "reason" ? "失敗しているチェックがあるため、" : phase === "sql" ? "SQL が途中で止まったので（成功した SQL は、次は流しません）、" : outs.length ? "入れられないブランチがあるので、" : ""}${manyIn.some(l => l.state === "merged") ? "途中で止めました。残りはマージしていません。" : "1本もマージしていません。"}${manyRun.current?.sqlDone ? "SQL は実行済みです（もう一度は流しません）。" : ""}`
    : phase === "conflict" ? "コンフリクトで、マージが止まりました。"
      : phase === "reason" ? "失敗しているチェックがあるため、マージを止めました。"
        : phase === "sql" ? (onlySql ? "SQL が途中で止まりました。止まった環境へのマージは済んでいます。" : "SQL が途中で止まったので、マージしていません。成功した SQL は、次は流しません。")
        : phase === "error" ? "マージが途中で止まりました。"
          : envs.length ? "直接入れた直しを、選んだ環境に取り込みます。"
            : many ? `選んだ ${parts.length}本のブランチを、上から順に ${finalInto} へマージします。1本でも入れられなければ、1本もマージしません。`
            : pullDown ? "直接入れた直しを、下の親のブランチへマージします。" : "以下のブランチをマージします。";

  return createPortal(
    <DialogShell title={title} onClose={onClose} busy={running || fixing} confirmClose={phase !== "done"} minHeight={0}
      footer={phase === "done" ? <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
        : many && (phase === "conflict" || phase === "error") ? <div style={footRow}>
          {dropBtn}
          <BtnSecondary onClick={onClose} disabled={fixing}>閉じる</BtnSecondary>
          <PrimaryBtn onClick={() => void goMany()} disabled={fixing}>{phase === "conflict" ? "もう一度マージ" : "もう一度試す"}</PrimaryBtn>
        </div> : many && phase === "reason" ? <div style={footRow}>
          {dropBtn}
          <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
          <PrimaryBtn onClick={goManyWithReason} disabled={reasonShort}>理由を残してマージする</PrimaryBtn>
        </div> : phase === "conflict" ? <>
          <BtnSecondary onClick={onClose} disabled={fixing}>閉じる</BtnSecondary>
          <BtnSecondary onClick={() => void proceed()} disabled={fixing}>もう一度マージ</BtnSecondary>
          <PrimaryBtn onClick={() => void fixWithAi()} loading={fixing}>AI で直す</PrimaryBtn>
        </> : phase === "reason" ? <>
          <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
          <PrimaryBtn onClick={() => void proceed(reason.trim())} disabled={reasonShort}>理由を残してマージする</PrimaryBtn>
        </> : phase === "error" ? <>
          <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
          <PrimaryBtn onClick={() => void proceed()}>もう一度試す</PrimaryBtn>
        </> : phase === "sql" ? <>
          <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
          <PrimaryBtn onClick={() => void (many ? goMany() : proceed(reason.trim()))}>{onlySql ? "残りを実行" : "残りを実行してマージする"}</PrimaryBtn>
        </> : <>
          <BtnSecondary onClick={onClose} disabled={running}>キャンセル</BtnSecondary>
          <PrimaryBtn onClick={start} disabled={!!chooseError || noEnv} loading={running}>マージする</PrimaryBtn>
        </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
        <p style={{ fontSize: 13, color: C.text }}>{lead}</p>

        {phase !== "done" && (
          <div style={{ background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 7 }}>
            {row("リポジトリ", repo)}
            {many ? <>
              {via && parts.some(p => p.kind === "dev") && row("経由", <>{code(via)}（まとめのブランチ）</>)}
              {row("マージ先", <>{code(finalInto)}{finalInto === flow.prod.branch ? "（本番）" : ""}</>)}
            </> : noEnv ? null : pullDown && links.length > 1
              ? row("マージの順番", links.map((l, i) => <div key={i}>{i + 1}. {code(l.from)} → {code(l.into)}</div>))
              : <>
                {row("マージ元", <>{code(first.from)}{flow.parents.includes(first.from) ? "（丸ごと）" : ""}</>)}
                {via && row("経由", <>{code(via)}（まとめのブランチ）</>)}
                {row("マージ先", <>{code(finalInto)}{finalInto === flow.prod.branch ? "（本番）" : ""}</>)}
              </>}
            {!many && !noEnv && row(pullDown ? "チケット" : "入るチケット", wbs.join("・") || "—")}
          </div>
        )}

        {phase === "confirm" && many && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <p style={{ fontSize: 12.5, fontWeight: 700, color: C.text }}>入れる順番</p>
            <ManyOrder links={manyLinks(parts, finalInto, via)} via={via} wbsOf={b => { const p = parts.find(x => x.name === b); return p ? partWbs(p) : []; }}
              viaMore={mode === "bundle" && !!bundles.find(b => b.name === via)?.ticketIds.length} />
          </div>
        )}

        {phase === "confirm" && envs.length > 0 && (
          <div role="group" aria-label="取り込む環境" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <p style={{ fontSize: 12.5, fontWeight: 700, color: C.text }}>取り込む環境（複数選べます）</p>
            {envs.map(e => (
              <label key={e.name} style={{ ...radioLabel, display: "flex", width: "fit-content", alignItems: "flex-start", fontSize: 12.5 }}>
                <input type="checkbox" checked={picked.includes(e.name)} style={{ marginTop: 3, accentColor: C.green }}
                  onChange={ev => { const on = ev.target.checked; setPicked(v => (on ? [...v, e.name] : v.filter(x => x !== e.name))); }} />
                <span style={{ wordBreak: "break-word" }}>{code(e.name)}<span style={{ color: C.sub }}>（まだ入っていない直し：{e.wbs.join("・") || "—"}）</span></span>
              </label>
            ))}
            {baseLink && <Notice tone="amber">{baseLink.from} に直接入れた直しが {baseLink.into} に入っていないので、先に {baseLink.into} に取り込みます。</Notice>}
            <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7 }}>
              {noEnv ? "取り込む環境を1つ以上選んでください。" : "選ばなかった環境には取り込みません。「入っていません」の表示が残り、あとから取り込めます。"}
            </p>
          </div>
        )}

        {phase === "confirm" && request.choose && (
          <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <p style={{ fontSize: 12.5, fontWeight: 700, color: C.text }}>{finalInto} への入れ方</p>
            {radio("newBundle", <>新しいまとめのブランチを作って、そこに入れる{!canCreateBranch && "（ブランチを作る権限がありません）"}</>, (
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <input value={newBundle} onChange={e => setNewBundle(e.target.value)} placeholder="例：release/2027-01" aria-label="まとめのブランチの名前"
                  onKeyDown={submitOnEnter<HTMLInputElement>(() => (document.activeElement as HTMLElement | null)?.blur())}
                  style={{ width: 220, fontSize: 13, fontFamily: MONO, padding: "7px 10px", borderRadius: 8, border: "1px solid rgba(26,23,20,0.15)", background: "#FFF", color: C.text }} />
                <span style={{ fontSize: 11, color: C.sub }}>（{flow.defaultBranch} の最新から作ります）</span>
              </div>
            ), !canCreateBranch)}
            {radio("bundle", "既にあるまとめのブランチに入れる", bundles.length ? (
              <div style={{ maxWidth: 340 }}>
                <CustomSelect value={bundleSel} onChange={setBundleSel}
                  options={bundles.map(b => ({ value: b.name, label: `${b.name}（${b.ticketIds.length}件）` }))} />
              </div>
            ) : <span style={{ fontSize: 11.5, color: C.sub }}>まとめのブランチはまだありません</span>)}
            {radio("direct", many ? <>まとめずに、1本ずつ {finalInto} に入れる</> : <>まとめずに、この開発ブランチだけを {finalInto} に入れる</>)}
            <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7 }}>
              {many
                ? mode === "direct"
                  ? `選んだブランチを1本ずつ ${finalInto} にマージします（PR とマージは ${parts.length}本分）。次の親へも、それぞれのブランチで入れます。`
                  : `選んだ開発ブランチ ${parts.filter(p => p.kind === "dev").length}本を全部まとめのブランチ${via ? `（${via}）` : ""}にマージし、そのまとめのブランチを ${finalInto} に1回でマージします。次の親へは、まとめのブランチを1本で入れます。${parts.some(p => p.kind !== "dev") ? "選んだ中のまとめのブランチは、そのまま入れます。" : ""}`
                : mode === "direct"
                ? `${first.from} を ${finalInto} にマージします（PR は1つ）。次の親へも、この開発ブランチを1本で入れます。`
                : `${first.from} をまとめのブランチ${via ? `（${via}）` : ""}にマージし、そのまとめのブランチを ${finalInto} にマージします（PR は2つ）。次の親へは、まとめのブランチを1本で入れます。`}
            </p>
            {chooseError && <p role="alert" style={{ fontSize: 11.5, color: C.red }}>{chooseError}</p>}
          </div>
        )}

        {phase === "confirm" && many && (
          <ManyUnfinished parts={parts} finish={finishOf} onFinish={(b, on) => setFinishOf(v => (on ? [...v, b] : v.filter(x => x !== b)))} />
        )}

        {phase === "confirm" && !!request.unfinished?.length && (
          <Notice tone="amber">
            {request.unfinished.join("・")} は、まだ PR を作っていません（実装中かもしれません）。ブランチに push 済みの変更は、一緒に入ります。
            {request.allUnfinished
              ? " マージすると、実装し終えたものとして進みます。"
              : (
                <label style={{ ...radioLabel, display: "flex", width: "fit-content", marginTop: 6 }}>
                  <input type="checkbox" checked={finish} onChange={e => setFinish(e.target.checked)} style={{ accentColor: C.green }} />
                  実装し終えているので、このチケットも一緒に進める
                </label>
              )}
          </Notice>
        )}

        {phase === "confirm" && (
          <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>
            {first.number ? `止まっていた PR #${first.number} をマージします。` : pullDown ? "1段ごとに PR を1つ作ってマージします。もう入っている親は飛ばします。" : many ? "全部の PR を用意し、全部を入れられることを確かめてからマージします。" : request.choose ? "" : "PR を1つ作ってマージします。"}
            マージは取り消せません。
            {toProd ? (flow.layerB ? "本番に入ったチケットはリリース待ちになり、反映を確認できたらクローズに進みます。" : "本番に入ったチケットは、クローズに進みます。") : ""}
          </p>
        )}

        {phase !== "running" && phase !== "done" && !onlySql && sql.section}

        {phase === "done" && (many
          ? <DoneMark links={manyIn} states={manyIn.map(l => ({ pr: "done", merge: l.state === "merged" ? "done" : "none" }))} wbs={wbs} advanced={merged} pullDown={false}
              wbsOf={b => { const p = parts.find(x => x.name === b); return p ? partWbs(p) : null; }} />
          : <DoneMark links={run.current?.links ?? []} states={run.current?.states ?? []} wbs={wbs} advanced={merged} pullDown={pullDown} />)}
        {many && phase === "done" && manyIn.some(l => l.state === "inside") && (
          <p style={{ fontSize: 12, color: C.sub, wordBreak: "break-word" }}>もう入っていたので、飛ばしたブランチ：{manyIn.filter(l => l.state === "inside").map(l => l.from).join("・")}</p>
        )}
        {many && phase === "done" && dropped.length > 0 && (
          <p style={{ fontSize: 12, color: C.sub, wordBreak: "break-word" }}>外したので、マージしていないブランチ：{dropped.join("・")}</p>
        )}
        {manyRun.current && phase !== "confirm" && phase !== "running" && phase !== "done" && !onlySql && (
          <ManyStatus links={manyRun.current.links} via={manyRun.current.links.some(l => l.into !== finalInto)} busy={fixing} fixingNumber={fixingNumber} onFix={l => void fixWithAi(l)} />
        )}
        {manyIn.some(l => l.state === "merged" && l.into === finalInto) && (phase === "conflict" || phase === "error" || phase === "reason") && manySql && !manySql.sqlFirst && !manyRun.current?.sqlDone && (
          <Notice tone="amber">マージ済みのブランチの SQL は、まだ流していません。残りを全部マージしたあとに、まとめて流します。</Notice>
        )}
        {onlySql ? <SqlAfterMerge sql={sql} /> : (phase === "done" || phase === "sql" || phase === "error" || (many && phase !== "confirm" && phase !== "running")) && sql.result}

        {phase !== "confirm" && phase !== "done" && (
          <StepProgressPanel steps={shownSteps} note={running ? "終わるまでこの画面は閉じないでください。"
            : phase === "conflict" && !many ? "PR は開いたままです。「AI で直す」を押すと、AI に渡す手順書をコピーします。AI が直して push したあと、［もう一度マージ］を押してください。" : undefined} />
        )}
        {phase === "conflict" && stoppedAt?.url && (
          <p style={{ fontSize: 12 }}><a href={stoppedAt.url} target="_blank" rel="noreferrer" style={{ color: C.blue, textDecoration: "underline" }}>止まっている PR #{stoppedAt.number} を GitHub で見る</a></p>
        )}
        {fixNote && (
          <p role="status" style={{ fontSize: 12, lineHeight: 1.7, color: fixNote.tone === "ok" ? C.green : C.red, background: fixNote.tone === "ok" ? C.greenBg : C.redBg, borderRadius: 8, padding: "8px 10px" }}>{fixNote.text}</p>
        )}
        {manualPrompt && (
          <textarea readOnly value={manualPrompt} onFocus={e => e.currentTarget.select()} rows={8} aria-label="AI に渡す手順書"
            style={{ width: "100%", boxSizing: "border-box", fontSize: 11, fontFamily: MONO, padding: 10, borderRadius: 8, border: "1px solid rgba(26,23,20,0.15)", color: C.text, background: "#FFF" }} />
        )}
        {phase === "reason" && gate && (
          <CheckGateNotice rows={gate.results} repo={repo} needsReason reason={reason} onReasonChange={setReason} />
        )}
        {phase === "error" && aiBusy && (
          <AiBusyPanel projectId={projectId} repo={repo} base={flow.base} tickets={aiBusy} onReleased={rest => { setAiBusy(rest); onChanged(); }} />
        )}
        {error && phase === "error" && !aiBusy && <Notice tone="red">{error}</Notice>}
      </div>
    </DialogShell>,
    modalRoot,
  );
}

/**
 * main へのマージを止めた、AIで実装中のチケット（KAIZEN202612-074）。
 * 手順をコピーしただけで PR の無いもの（reserved）は、「予定を外す」でブランチから外せる。外したあと［もう一度試す］でマージできる
 */
function AiBusyPanel({ projectId, repo, base, tickets, onReleased }: {
  projectId: string; repo: string; base: string; tickets: AiBusyTicket[];
  /** 外したあとに残ったチケット */
  onReleased: (rest: AiBusyTicket[]) => void;
}) {
  const [releasing, setReleasing] = useState(false);
  // BUG-05 外す処理は await を含むので ref で二重送信を止める
  const releasingRef = useRef(false);
  const [note, setNote] = useState<{ tone: "ok" | "red"; text: string } | null>(null);
  const reserved = tickets.filter(t => t.reserved);

  const release = async () => {
    if (releasingRef.current || !reserved.length) return;
    releasingRef.current = true;
    setReleasing(true); setNote(null);
    try {
      await releaseFlowReserve({ projectId, repo, items: reserved.map(t => ({ branch: t.branch, ticketId: t.id })) });
      const rest = tickets.filter(t => !t.reserved);
      setNote({ tone: "ok", text: `${reserved.map(t => t.wbs).join("・")} の予定を外しました。${rest.length ? "残りのチケットの実装が終わってからマージしてください。" : "［もう一度試す］を押すと、マージできます。"}外したチケットは、次に「AIで実装」するときに別のブランチを選び直してください。` });
      onReleased(rest);
    } catch (e) {
      setNote({ tone: "red", text: (e as Error)?.message ?? "予定を外せませんでした。" });
    } finally {
      releasingRef.current = false;
      setReleasing(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {tickets.length > 0 && <>
        <Notice tone="red">AIで実装中のチケットがあるため、{code(base)} にマージしていません。実装が終わってからマージしてください。</Notice>
        <div style={{ border: `1px solid ${C.line}`, borderRadius: 10, overflow: "hidden" }}>
          {tickets.map((t, i) => (
            <div key={t.id} style={{ padding: "8px 12px", borderTop: i ? `1px solid ${C.line}` : "none", fontSize: 12.5, color: C.text, lineHeight: 1.6, wordBreak: "break-word" }}>
              <span style={{ fontFamily: MONO, fontWeight: 700, marginRight: 8 }}>{t.wbs}</span>{t.title}
              <span style={{ display: "block", fontSize: 11, color: C.sub }}>
                {t.reserved ? <>「AIで実装」で手順をコピーしたあと、まだ PR がありません（{code(t.branch)}）</> : <>{code(t.branch)} から環境への PR が開いたままです</>}
              </span>
            </div>
          ))}
        </div>
        {reserved.length > 0 && (
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <BtnSecondary onClick={() => void release()} loading={releasing}>予定を外す</BtnSecondary>
            <span style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.6, flex: 1, minWidth: 200 }}>
              使わなくなった予定（{reserved.map(t => t.wbs).join("・")}）をブランチから外します。PR があるチケットは外しません。
            </span>
          </div>
        )}
      </>}
      {note && (
        <p role="status" style={{ fontSize: 12, lineHeight: 1.7, color: note.tone === "ok" ? C.green : C.red, background: note.tone === "ok" ? C.greenBg : C.redBg, borderRadius: 8, padding: "8px 10px" }}>{note.text}</p>
      )}
    </div>
  );
}

/** 本番以外へのマージの完了。チケットの完了（CompletionOverlay）と同じ丸とチェックを、モーダルの中で小さく出す */
function DoneMark({ links, states, wbs, advanced, pullDown, wbsOf }: { links: FlowLink[]; states: LinkState[]; wbs: string[]; advanced: string[]; pullDown: boolean;
  /** 渡すと、入ったチケットをブランチごとに出す（まとめてマージ） */
  wbsOf?: (branch: string) => string[] | null }) {
  const done = links.filter((_, i) => states[i]?.merge === "done");
  if (!done.length) return <p style={{ fontSize: 12.5, color: C.text }}>変更は、もうすべて入っていました（マージは行っていません）。</p>;
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 14, padding: "14px 16px", background: "#ECFDF5", border: "1px solid #A7F3D0", borderRadius: 10 }}>
      <style>{"@keyframes fmd-circle{from{stroke-dashoffset:283}to{stroke-dashoffset:0}}@keyframes fmd-check{from{stroke-dashoffset:80}to{stroke-dashoffset:0}}@keyframes fmd-in{0%{opacity:0;transform:scale(.6)}65%{transform:scale(1.06)}100%{opacity:1;transform:scale(1)}}@keyframes fmd-rise{from{opacity:0;transform:translateY(8px)}to{opacity:1;transform:none}}"}</style>
      <svg viewBox="0 0 100 100" style={{ width: 56, height: 56, flexShrink: 0, animation: "fmd-in 0.5s ease both" }} aria-hidden="true">
        <circle cx="50" cy="50" r="45" fill="rgba(5,150,105,0.08)" />
        <circle cx="50" cy="50" r="45" fill="none" stroke="#059669" strokeWidth="5" strokeLinecap="round"
          strokeDasharray="283" strokeDashoffset="283" style={{ animation: "fmd-circle 0.9s 0.15s cubic-bezier(0.4,0,0.2,1) forwards" }} />
        <path d="M26 52 L42 68 L74 32" fill="none" stroke="#059669" strokeWidth="7" strokeLinecap="round" strokeLinejoin="round"
          strokeDasharray="80" strokeDashoffset="80" style={{ animation: "fmd-check 0.45s 1.0s ease forwards" }} />
      </svg>
      <div style={{ minWidth: 0, animation: "fmd-rise 0.4s ease-out 0.3s both" }}>
        {done.map((l, i) => (
          <p key={i} style={{ fontSize: 13.5, fontWeight: 700, color: "#065F46", wordBreak: "break-word", lineHeight: 1.6 }}>{code(l.from)} を {code(l.into)} にマージしました
            {wbsOf?.(l.from) && <span style={{ display: "block", fontSize: 12, fontWeight: 400, color: "#047857" }}>入ったチケット：{wbsOf(l.from)!.join("・") || "—"}</span>}
          </p>
        ))}
        {!wbsOf && <p style={{ fontSize: 12, color: "#047857", marginTop: 4 }}>{pullDown ? "取り込んだ直し" : "入ったチケット"}：{wbs.join("・") || "—"}</p>}
        {advanced.length > 0 && <p style={{ fontSize: 12, color: "#047857", marginTop: 2 }}>ステータスが進んだチケット：{advanced.join("・")}</p>}
      </div>
    </div>
  );
}
