// マージの確認で、マージ先の DB にまだ流していない SQL を見せ、一緒に流す（KAIZEN202612-054）。
//
// マージの確認・まとめてマージ・ブランチ管理のマージの、3つのモーダルで同じものを使う。
// ・チェックは、環境の「マージのときに SQL を自動で流す」がオンならオン、それ以外はオフから始める（KAIZEN202612-060）。
//   オフのとき・流す先が決まらないときは、マージは今までと同じ動きになる
// ・本番の環境・本番の DB … SQL を全部流してからマージする。それ以外 … マージしてから SQL を流す
import { useEffect, useRef, useState, type ReactNode } from "react";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import type { ProgressStep, StepState } from "@/app/components/shared/StepProgress";
import { fetchSqlPlans, fetchSqlText, runSqlFile, type SqlPlan, type SqlPlanFile, type SqlPlanItem } from "@/app/lib/githubFlow";
import { C, Chip, LinkBtn, MONO, Notice, SmallBtn, radioLabel } from "./parts";
import { sqlFileName } from "./SqlDoneDialog";

const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";
const wait = (ms: number) => new Promise(ok => setTimeout(ok, ms));

/** 流した結果の1本。already … ほかの人が先に流していた */
export interface SqlRan { path: string; state: "success" | "already" | "failed" | "unknown" | "stopped"; error: string | null }
/** 環境1つ分の、流している様子 */
export interface SqlStage {
  base: string; target: string; state: StepState; total: number; ran: SqlRan[];
  /** 今流しているファイル */
  current: string | null;
  error: string | null;
}

export interface MergeSql {
  /** 画面に出す一覧・チェック。出すものが無ければ null */
  section: ReactNode;
  /** チェックが入っていて、SQL も流すマージ先 */
  planFor: (base: string) => SqlPlan | null;

  /** 押したときに、もう一度読み直す。開いたときと違っていれば、一覧を新しくして、止める理由を投げる。merged … もうマージしたものがある（まとめてマージの途中） */
  recheck: (item: SqlPlanItem, merged?: boolean) => Promise<SqlPlan>;
  /** 読み直した予定のとおりに流す。全部流れたら true */
  run: (plan: SqlPlan, opts: { numbers?: number[]; reason?: string }) => Promise<boolean>;
  /** マージのあとに流す。マージ先を読み直してから流す */
  runAfterMerge: (plan: SqlPlan) => Promise<boolean>;
  stages: Record<string, SqlStage>;
  /** まだ終わっていないマージ先があるか */
  failed: boolean;
  /** 進み具合の1行（StepProgressPanel に渡す） */
  stepOf: (base: string) => ProgressStep | null;
  /** 流した SQL の一覧と結果 */
  result: ReactNode;
  /** 前に流したときの結果を消す。チェックを外して、SQL を流さずにマージするとき */
  drop: (base: string) => void;
}

/** 上から1本ずつ流す。1本でも流れなければ、そこで止めて false を返す。again … 結果が届かなかったときに押すボタン */
export async function runSqlFiles(
  files: SqlPlanFile[], call: (f: SqlPlanFile) => ReturnType<typeof runSqlFile>, set: (patch: Partial<SqlStage>) => void, again: string, before: SqlRan[] = [],
): Promise<boolean> {
  let ran = before;
  const stop = (r: SqlRan) => { set({ ran: [...ran, r], state: "failed", current: null }); return false; };
  for (const f of files) {
    if (f.stop) return stop({ path: f.path, state: "stopped", error: f.stop });
    set({ current: f.path });
    try {
      const r = await call(f);
      if (r.state === "failed" || r.state === "unknown") return stop({ path: f.path, state: r.state, error: r.error });
      ran = [...ran, { path: f.path, state: r.state, error: r.error }];
      set({ ran });
    } catch (e) {
      // 断られた（流していない）か、応答が届かなかったか。届かなかったときは、流れたかもしれない
      const refused = typeof (e as { status?: number })?.status === "number" && (e as { status: number }).status < 500;
      return stop({ path: f.path, state: refused ? "stopped" : "unknown", error: refused ? messageOf(e) : `応答が届かなかったので、結果が分かりません。少し待ってから［${again}］を押すと、今の状態を読み直します。` });
    }
  }
  set({ state: "done", current: null });
  return true;
}

/** items … マージ先と、これから入るもの。中身が変わったら読み直す。keep … マージを始めたあと。ブランチを外して items が減っても、チェックをオフに戻さない */
export function useMergeSql({ projectId, repo, items, locked = false, keep = false }: { projectId: string; repo: string; items: SqlPlanItem[]; locked?: boolean; keep?: boolean }): MergeSql {
  const key = JSON.stringify(items);
  const [loaded, setLoaded] = useState<{ key: string; plans: SqlPlan[]; error: string | null } | null>(null);
  const [on, setOn] = useState<Set<string>>(new Set());
  const [stages, setStages] = useState<Record<string, SqlStage>>({});
  const [round, setRound] = useState(0);
  const stagesRef = useRef(stages);
  /** 画面で見せた一覧。recheck で、これと比べる */
  const shownRef = useRef<Map<string, SqlPlan>>(new Map());
  /** 初めのチェックを付けた items。同じ items を読み直したときは、人が外したチェックを付け直さない */
  const defaultedRef = useRef<string | null>(null);

  useEffect(() => {
    if (!items.length || locked) return;
    let alive = true;
    // ブランチの選び直しの途中で、何度も読まないようにする
    const t = setTimeout(() => {
      fetchSqlPlans({ projectId, repo, items }).then(r => {
        if (!alive) return;
        shownRef.current = new Map(r.plans.map(p => [p.base, p]));
        setLoaded({ key, plans: r.plans, error: null });
        // 環境の「自動で流す」がオンなら、チェックを入れた状態から始める
        if (!keep && defaultedRef.current !== key) {
          defaultedRef.current = key;
          const auto = r.plans.filter(p => p.auto === true && !p.reason && p.files.length > 0 && !p.files[0].stop).map(p => p.base);
          if (auto.length) setOn(new Set(auto));
        }
      }).catch(e => { if (alive) { shownRef.current = new Map(); setLoaded({ key, plans: [], error: messageOf(e) }); } });
    }, loaded ? 250 : 0);
    return () => { alive = false; clearTimeout(t); };
    // locked … 実行中は読み直さない。終わって戻ったときは、残りを読み直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, repo, key, round, locked]);
  // マージするものが変わったら、チェックはオフに戻す
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { if (!keep) setOn(new Set()); }, [key]);

  const ready = !!loaded && loaded.key === key;
  const plans = ready ? loaded!.plans : [];
  const usable = (p: SqlPlan) => !p.reason && p.files.length > 0 && !p.files[0].stop;
  const planFor = (base: string) => plans.find(p => p.base === base && usable(p) && on.has(base)) ?? null;

  const setStage = (base: string, patch: Partial<SqlStage>) => {
    const now = { ...stagesRef.current, [base]: { ...stagesRef.current[base], ...patch } };
    stagesRef.current = now;
    setStages(now);
  };
  const replace = (plan: SqlPlan) => {
    shownRef.current.set(plan.base, plan);
    setLoaded(v => v && { ...v, plans: v.plans.map(p => (p.base === plan.base ? plan : p)) });
  };

  const recheck = async (item: SqlPlanItem, merged = false) => {
    const shown = shownRef.current.get(item.base);
    const now = (await fetchSqlPlans({ projectId, repo, items: [item] })).plans[0];
    const why = !now || !shown ? "SQL を流す DB が決まらなくなりました。"
      : now.reason ? now.reason.text
        : now.target!.id !== shown.target!.id || now.sqlFirst !== shown.sqlFirst ? `${item.base} がつなぐ DB が、画面を開いたあとに「${now.target!.name}」に変わりました。`
          // 先に流し終わったものが減るのはよい。見せていないもの・中身が変わったものが増えたら止める
          : now.files.some(f => !shown.files.some(s => s.path === f.path && s.hash === f.hash)) ? "画面を開いたあとに、流す SQL が変わりました。" : null;
    if (!why) return now;
    if (now) replace(now);
    throw new Error(`${why}SQL は流していません。${merged ? "残りのマージも" : "マージも"}していません。下の一覧を新しくしたので、確かめてから、もう一度押してください。`);
  };

  const run = async (plan: SqlPlan, opts: { numbers?: number[]; reason?: string }) => {
    const { base } = plan;
    const before = stagesRef.current[base]?.ran.filter(r => r.state === "success" || r.state === "already") ?? [];
    setStage(base, { base, target: plan.target!.name, state: "running", total: before.length + plan.files.length, ran: before, current: null, error: null });
    return runSqlFiles(plan.files, f => runSqlFile({
      projectId, repo, base, targetId: plan.target!.id, sqlFirst: plan.sqlFirst, path: f.path, hash: f.hash,
      ...(opts.numbers?.length ? { numbers: opts.numbers, heads: plan.heads, reason: opts.reason || undefined } : {}),
    }), patch => setStage(base, patch), "残りを実行", before);
  };

  const runAfterMerge = async (plan: SqlPlan) => {
    const { base } = plan;
    const prev = stagesRef.current[base];
    setStage(base, { base, target: plan.target!.name, state: "running", total: prev?.total ?? plan.files.length, ran: prev?.ran.filter(r => r.state === "success" || r.state === "already") ?? [], current: null, error: null });
    const stop = (error: string) => { setStage(base, { state: "failed", error }); return false; };
    try {
      for (let i = 0; ; i++) {
        const now = (await fetchSqlPlans({ projectId, repo, items: [{ base }] })).plans[0];
        if (!now) return stop("SQL を流す DB が決まらなくなったので、SQL は流していません。");
        if (now.reason) return stop(`${now.reason.text}SQL は流していません。`);
        if (now.target!.id !== plan.target!.id || now.sqlFirst !== plan.sqlFirst) return stop(`${base} がつなぐ DB が「${now.target!.name}」に変わったので、SQL は流していません。`);
        // マージした直後は、GitHub がまだ前の状態を返すことがある
        const late = plan.files.filter(f => !now.done.includes(f.path) && !now.files.some(x => x.path === f.path));
        if (late.length && i < 5) { await wait(1500); continue; }
        if (late.length) return stop(`マージしたあとの ${sqlFileName(late[0].path)} を、まだ読めません。少し待ってから［残りを実行］を押してください。`);
        const changed = now.files.find(x => plan.files.some(f => f.path === x.path && f.hash !== x.hash));
        if (changed) return stop(`${sqlFileName(changed.path)} の中身が、画面で見せたあとに変わったので、SQL は流していません。画面を開き直して、確かめてください。`);
        // 見せていない SQL が手前に入ったときは、順番を飛ばさずに止める
        const mine = now.files.filter(x => plan.files.some(f => f.path === x.path));
        if (mine.length && now.files.indexOf(mine[mine.length - 1]) !== mine.length - 1) {
          return stop(`画面で見せていない SQL（${now.files.filter(x => !mine.includes(x)).map(x => sqlFileName(x.path)).join("、")}）が、先に入りました。SQL は流していません。画面を開き直して、確かめてください。`);
        }
        return await run({ ...now, files: mine }, {});
      }
    } catch (e) {
      return stop(`SQL の予定を読み直せませんでした。${messageOf(e)}`);
    }
  };

  const stepOf = (base: string): ProgressStep | null => {
    const s = stages[base], plan = planFor(base);
    if (s) return sqlStep(s);
    return plan && { key: `sql-${base}`, state: "pending", text: `「${plan.target!.name}」への SQL の実行を待っています（${plan.files.length}本）` };
  };

  const done = Object.values(stages);
  return {
    planFor, recheck, run, runAfterMerge, stages, stepOf,

    failed: done.some(s => s.state === "failed"),
    drop: base => { const { [base]: _, ...rest } = stagesRef.current; stagesRef.current = rest; setStages(rest); },
    result: done.length ? <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>{done.map(s => <StageResult key={s.base} s={s} />)}</div> : null,
    section: !items.length ? null : !ready
      ? (loaded?.plans.length ? <InlineLoading label="実行する SQL を調べています" /> : null)
      : loaded!.error
        ? <Notice tone="amber">実行する SQL を調べられませんでした。マージは、今までどおりできます（SQL は自動では流れません）。{loaded!.error} <LinkBtn onClick={() => setRound(n => n + 1)}>もう一度調べる</LinkBtn></Notice>
        : plans.length ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
            {plans.map(p => <PlanBox key={p.base} projectId={projectId} repo={repo} plan={p} many={plans.length > 1} checked={!!planFor(p.base)} usable={usable(p)}
              onCheck={v => setOn(prev => { const n = new Set(prev); if (v) n.add(p.base); else n.delete(p.base); return n; })} />)}
          </div>
        ) : null,
  };
}

/** 進み具合の1行 */
export function sqlStep(s: SqlStage): ProgressStep {
  const n = s.ran.filter(r => r.state === "success" || r.state === "already").length;
  return {
    key: `sql-${s.base}`, state: s.state,
    text: s.state === "running" ? (s.current ? `SQL を実行しています（${s.total}本中 ${n + 1}本目）` : `「${s.target}」に流す SQL を確かめています`)
      : s.state === "done" ? `「${s.target}」で SQL を ${n}本 実行しました` : `「${s.target}」の SQL が ${s.total}本中 ${n}本 で止まりました`,
    hint: s.current ? `${s.target}：${sqlFileName(s.current)}` : undefined,
    ...(s.state === "running" && s.total ? { percent: Math.round((n / s.total) * 100) } : {}),
  };
}

/** マージ先1つ分の、SQL の一覧とチェック */
function PlanBox({ projectId, repo, plan, many, checked, usable, onCheck }: {
  projectId: string; repo: string; plan: SqlPlan; many: boolean; checked: boolean; usable: boolean; onCheck: (v: boolean) => void;
}) {
  const { files, target, reason } = plan;
  const stopAt = files.findIndex(f => f.stop);
  const prodDb = plan.isProd || !!target?.isProduction;
  return (
    <section data-merge-sql={plan.base} aria-label={`${plan.base} の SQL`} style={{ border: `1px solid ${C.line}`, borderRadius: 10, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 9, fontSize: 12.5, color: C.text, lineHeight: 1.7 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <b>SQL{many && <>（<span style={{ fontFamily: MONO }}>{plan.base}</span>）</>}</b>
        {target && <span style={{ color: "#6B6458" }}>実行先：<b style={{ color: C.text }}>{target.name}</b></span>}
        {prodDb && target && <Chip tone="prod">本番の DB</Chip>}
        {!reason && <span style={{ color: "#6B6458" }}>{files.length ? `まだ流していない SQL が ${files.length}本あります` : "流していない SQL はありません"}</span>}
      </div>
      {files.length > 0 && (
        <SqlFileList projectId={projectId} repo={repo} files={files} stopAt={stopAt} />
      )}
      {files.length > 0 && <p style={{ fontSize: 11.5, color: C.sub }}>上から順に流します。{SQL_MARK_NOTE}</p>}
      {plan.changed.length > 0 && <p style={{ fontSize: 11.5, color: C.amber }}>流したあとに、中身が変わっています（もう一度は流しません）：{plan.changed.map(sqlFileName).join("、")}</p>}
      {(files.length > 0 || reason) && (
        <label style={{ ...radioLabel, display: "flex", width: "fit-content", alignItems: "flex-start", gap: 7, fontSize: 13, fontWeight: 600, opacity: usable ? 1 : 0.5, cursor: usable ? "pointer" : "not-allowed" }}>
          <input type="checkbox" checked={checked} disabled={!usable} onChange={e => onCheck(e.target.checked)} style={{ marginTop: 4, accentColor: C.green }} />
          SQLも自動で実行する
        </label>
      )}
      {reason && <p data-sql-reason={reason.code} style={{ fontSize: 12, color: C.amber }}>{reason.text}</p>}
      {!reason && stopAt >= 0 && (
        <p style={{ fontSize: 12, color: C.amber }}>
          {sqlFileName(files[stopAt].path)} は自動では流せないので、{stopAt ? `その手前の ${stopAt}本で止まります${plan.sqlFirst ? "（マージもしません）" : ""}。` : "SQL を自動で実行できません。"}
          手で実行したら、プロジェクトの「設定」の「インフラ」で、オーナーか管理者が「実行済み」の印を付けてください。
        </p>
      )}
      {checked && prodDb && (
        <div role="alert"><Notice tone="red"><b>本番のデータが変わります。</b>{!plan.isProd && `${plan.base} は、本番の DB「${target!.name}」を見ています。`}流した SQL は、取り消せません。</Notice></div>
      )}
      {checked && (
        <p style={{ fontSize: 12, color: "#6B6458" }}>
          {plan.sqlFirst ? "先に SQL を流します。全部成功したらマージします。1本でも失敗したら、そこで止めて、マージしません。" : "マージしてから、SQL を流します。途中で失敗しても、マージは済んだままです。"}
        </p>
      )}
    </section>
  );
}

export const SQL_MARK_NOTE = "赤い印は、データや列を消す・書き換える文を、文字の検索で見つけたものです。見つけられないこともあるので、中身も確かめてください。";

/** SQL の一覧。stopAt … 自動では流せないファイルの位置（そこから先を薄くする。無ければ -1）。nameOnly … チケットが分からないものは、ファイル名だけを出す */
export function SqlFileList({ projectId, repo, files, stopAt, nameOnly }: { projectId: string; repo: string; files: SqlPlanFile[]; stopAt: number; nameOnly?: boolean }) {
  return (
    <div data-sql-plan="" style={{ border: `1px solid ${C.line}`, borderRadius: 8, maxHeight: 240, overflowY: "auto" }}>
      {files.map((f, i) => <FileRow key={f.path} projectId={projectId} repo={repo} f={f} top={i > 0} after={stopAt >= 0 && i > stopAt} nameOnly={nameOnly} />)}
    </div>
  );
}

/** どのチケットの対応か。分からなければ、追加した PR */
export function SqlTickets({ f, nameOnly }: { f: Pick<SqlPlanFile, "tickets" | "pull">; nameOnly?: boolean }) {
  if (nameOnly && !f.tickets.length) return null;
  return (
    <div style={{ fontSize: 11.5, color: C.sub }}>
      {f.tickets.length ? f.tickets.map(t => <div key={t.wbs}>{t.wbs} {t.title}</div>) : f.pull ? `#${f.pull} で追加` : "チケットは分かりません"}
    </div>
  );
}

function FileRow({ projectId, repo, f, top, after, nameOnly }: { projectId: string; repo: string; f: SqlPlanFile; top: boolean; after: boolean; nameOnly?: boolean }) {
  const [open, setOpen] = useState(false);
  const [body, setBody] = useState<{ text: string; marks: { start: number; end: number; word: string }[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toggle = () => {
    setOpen(!open);
    if (open || body) return;
    setError(null);
    fetchSqlText({ projectId, repo, path: f.path, hash: f.hash, sha: f.sha }).then(setBody).catch(e => setError(messageOf(e)));
  };
  return (
    <div data-sql-plan-file={sqlFileName(f.path)} style={{ borderTop: top ? `1px solid ${C.line}` : undefined, padding: "8px 11px" }}>
      <div style={{ display: "flex", gap: 10, alignItems: "flex-start", opacity: after ? 0.5 : 1 }}>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ display: "flex", gap: "3px 8px", flexWrap: "wrap", alignItems: "center" }}>
            <span style={{ fontFamily: MONO, fontSize: 12, fontWeight: 600, wordBreak: "break-all" }}>{sqlFileName(f.path)}</span>
            {f.danger.map(w => <span key={w} style={{ fontSize: 10.5, fontWeight: 700, background: C.redBg, color: C.red, borderRadius: 999, padding: "2px 8px", whiteSpace: "nowrap" }}>{w}</span>)}
          </div>
          <SqlTickets f={f} nameOnly={nameOnly} />
          {f.stop && <p style={{ fontSize: 11.5, color: C.amber }}>{f.stop}</p>}
          {!f.stop && f.raw && <p style={{ fontSize: 11.5, color: C.amber }}>{f.raw}途中の文で失敗すると、それより前の文は DB に残ります。</p>}
          {f.failed && <p style={{ fontSize: 11.5, color: C.red, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>前に失敗しました：{f.failed}</p>}
        </div>
        <SmallBtn onClick={toggle}>{open ? "閉じる" : "中身を見る"}</SmallBtn>
      </div>
      {open && (error ? <Notice tone="red">{error}</Notice> : !body ? <InlineLoading label="読み込んでいます" /> : (
        <pre data-sql-text="" tabIndex={0} style={{ margin: "8px 0 2px", padding: 10, background: "#F9FAFB", border: `1px solid ${C.line}`, borderRadius: 8, fontFamily: MONO, fontSize: 11.5, lineHeight: 1.6, maxHeight: 260, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{painted(body.text, body.marks)}</pre>
      ))}
    </div>
  );
}

function painted(text: string, marks: { start: number; end: number; word: string }[]): ReactNode[] {
  const out: ReactNode[] = [];
  let at = 0;
  for (const m of marks) {
    out.push(text.slice(at, m.start), <mark key={m.start} title={m.word} style={{ background: "#FECACA", color: C.red, fontWeight: 700, borderRadius: 3, padding: "0 2px" }}>{text.slice(m.start, m.end)}</mark>);
    at = m.end;
  }
  out.push(text.slice(at));
  return out;
}

/** マージのあとの画面。SQL が途中で止まっていれば、残りの流し方も出す */
export function SqlAfterMerge({ sql, children }: { sql: MergeSql; children?: ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      {children}
      {sql.failed && (
        <div role="alert"><Notice tone="red">
          <b>マージは済んでいます。SQL が途中で止まりました。</b>原因を直してから［残りを実行］を押してください。
          手で実行したときは、プロジェクトの「設定」の「インフラ」で、オーナーか管理者が「実行済み」の印を付けてください。
        </Notice></div>
      )}
      {sql.result}
    </div>
  );
}

const RAN: Record<SqlRan["state"], [string, string, string]> = {
  success: ["✔", C.green, "成功"], already: ["✔", C.green, "もう流れていました"], failed: ["✕", C.red, "失敗（この1本は取り消しました）"], unknown: ["？", C.red, "結果が分かりません"], stopped: ["—", C.amber, "流していません"],
};
/** 環境1つ分の、流した結果 */
export function StageResult({ s }: { s: SqlStage }) {
  const n = s.ran.filter(r => r.state === "success" || r.state === "already").length;
  return (
    <div data-sql-result={s.base} style={{ border: `1px solid ${C.line}`, borderRadius: 10, overflow: "hidden", fontSize: 12.5, color: C.text, lineHeight: 1.7 }}>
      <p style={{ padding: "9px 13px", background: s.state === "failed" ? C.redBg : "#F9FAFB" }}>
        <b>{s.target}</b>（{s.base}）：{s.state === "failed" ? <>SQL は {s.total}本中 <b>{n}本</b> で止まりました</> : `SQL を ${n}本 実行しました`}
      </p>
      {s.error && <p style={{ padding: "8px 13px", color: C.red }}>{s.error}</p>}
      <div style={{ maxHeight: 220, overflowY: "auto" }}>
        {s.ran.map(r => (
          <div key={r.path} style={{ display: "flex", gap: 9, padding: "7px 13px", borderTop: `1px solid ${C.line}` }}>
            <span style={{ color: RAN[r.state][1], width: 14, flexShrink: 0 }}>{RAN[r.state][0]}</span>
            <div style={{ minWidth: 0 }}>
              <span style={{ fontFamily: MONO, fontSize: 12, wordBreak: "break-all" }}>{sqlFileName(r.path)}</span>
              <span style={{ fontSize: 11.5, color: RAN[r.state][1], marginLeft: 8 }}>{RAN[r.state][2]}</span>
              {r.error && <p style={{ fontSize: 11.5, color: C.red, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{r.error}</p>}
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
