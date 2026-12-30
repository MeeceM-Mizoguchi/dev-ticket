// ブランチの流れの今の状態を読む（ENHA2-061-4）。
// 一度読めたら、読み直している間も前の内容を出したままにする（BUG-02／03）。
//
// 読み直すのは、画面を開いたとき・［読み直す］・マージの直後・GitHub から PR の知らせが届いたとき。
// PR の知らせは github_flow_repos.changed_at が進むことで分かる（GitHub は呼ばずに、その1行だけを見る）。
//
// auto を付けると、［読み直す］と同じ取り直し（reload=1）を裏で行う（KAIZEN202612-056）。ブランチ管理だけで使う。
//   ・最初の読み込みのあとに1回
//   ・親のブランチへのマージに気づいたあと、デプロイが終わって環境の URL が新しくなるまで（最大5分）
// 裏の取り直しは、失敗しても前の内容を出したままにし、読み直し中の表示も出さない。
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFlowEnvDb, fetchFlowState, renameInFlow, type FlowEnvDb, type FlowState, type FlowUrls } from "@/app/lib/githubFlow";
import { supabase } from "@/lib/supabase";

/** PR の知らせが届いたかを見る間隔 */
const WATCH_MS = 10_000;
/** DB を切り替えたあとの、デプロイの進み具合を見る間隔 */
const DB_WATCH_MS = 6_000;
/** 件数が多くて1回で読み切れないときに、続けて読む回数の上限 */
const MORE_MAX = 10;
/** マージのあと、環境の URL が新しくなったかを見る間隔と、見続ける時間 */
const URL_WATCH_MS = 30_000;
const URL_WATCH_FOR_MS = 5 * 60_000;

/** URL が新しくなるのを待っている親のブランチ。before … マージの前に出していた URL */
type UrlWatch = Record<string, { before: string | null; until: number }>;

/** その親に、最後に PR でマージした時刻。進んだら、新しいマージがあったと分かる */
const mergedAt = (flow: FlowState, parent: string) =>
  Math.max(0, ...(flow.trees[parent] ?? []).map(n => (n.pr && n.at ? Date.parse(n.at) || 0 : 0)));

export interface FlowStateHook {
  flow: FlowState | null;
  /** loading … まだ1度も読めていない／unavailable … DB の準備がまだ */
  status: "loading" | "ready" | "unavailable" | "error";
  error: string | null;
  reloading: boolean;
  /** fresh … 本番のブランチも GitHub のデプロイの記録から決め直す */
  load: (opts?: { fresh?: boolean }) => Promise<void>;
  /** 環境の URL を保存したあと、GitHub を読み直さずにその場で差し替える */
  applyUrls: (next: FlowUrls) => void;
  /** 環境につなぐ DB を変えたあと、その場で差し替える */
  applyDb: (branch: string, db: FlowEnvDb | null) => void;
  /** ブランチの名前を変えたあと、読み直さずに新しい名前で出し、裏で読み直す（KAIZEN202612-112） */
  applyRename: (from: string, to: string) => void;
}

/** デプロイし直している環境があれば、終わるまで進み具合を読む */
export function useEnvDbWatch(projectId: string, repo: string | null, dbs: Record<string, FlowEnvDb> | null | undefined, onDone: (branch: string, db: FlowEnvDb) => void) {
  const deploying = Object.entries(dbs ?? {}).filter(([, d]) => d.state === "deploying").map(([b]) => b).join("\n");
  useEffect(() => {
    if (!deploying || !repo) return;
    let alive = true, busy = false;
    const id = window.setInterval(async () => {
      if (document.hidden || busy) return;
      busy = true;
      for (const branch of deploying.split("\n")) {
        try {
          const { db } = await fetchFlowEnvDb({ projectId, repo, branch });
          if (alive && db && db.state !== "deploying") onDone(branch, db);
        } catch { /* 次の回でもう一度読む */ }
      }
      busy = false;
    }, DB_WATCH_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, [deploying, projectId, repo, onDone]);
}

/** auto … 裏での取り直しを使う。指定しなければ、最初の読み込みと PR の知らせだけで読む */
export function useFlowState(projectId: string, repo: string | null, { auto = false }: { auto?: boolean } = {}): FlowStateHook {
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [status, setStatus] = useState<FlowStateHook["status"]>("loading");
  const [error, setError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const [watch, setWatch] = useState<UrlWatch>({});
  const turn = useRef(0);
  /** 今読んでいるもの。quiet … 裏の取り直し */
  const reading = useRef<"load" | "quiet" | null>(null);
  /** 最初の読み込みのあとの取り直しが、まだ済んでいない */
  const needFresh = useRef(false);
  const flowRef = useRef(flow);
  flowRef.current = flow;
  const watchRef = useRef(watch);
  watchRef.current = watch;

  /** 読んだ内容に差し替える。auto のときは、新しいマージがあった親と、URL が新しくなった親も見分ける */
  const receive = useCallback((next: FlowState | null, opts?: { fresh?: boolean; quiet?: boolean }) => {
    const prev = flowRef.current;
    let shown = next;
    if (auto && prev && next) {
      const waiting: UrlWatch = {};
      const urls = { ...next.urls };
      for (const p of next.parents) {
        const before = prev.urls[p];
        const w = watchRef.current[p];
        if (prev.parents.includes(p) && mergedAt(next, p) > mergedAt(prev, p)) {
          waiting[p] = { before: before ?? null, until: Date.now() + URL_WATCH_FOR_MS };
        } else if (w && !(opts?.fresh && urls[p] && urls[p] !== w.before)) waiting[p] = w;
        // デプロイの途中は URL の無い記録が返る。［読み直す］を押したとき以外は、出している URL を消さない
        if (before && !urls[p] && (opts?.quiet || (waiting[p] && !opts?.fresh))) urls[p] = before;
      }
      const same = Object.keys(waiting).length === Object.keys(watchRef.current).length
        && Object.entries(waiting).every(([p, w]) => watchRef.current[p] === w);
      if (!same) { watchRef.current = waiting; setWatch(waiting); }
      shown = { ...next, urls };
    }
    flowRef.current = shown;
    setFlow(shown);
  }, [auto]);

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    if (!projectId || !repo) return;
    const mine = ++turn.current;
    reading.current = "load";
    if (opts?.fresh) needFresh.current = false;
    setReloading(true);
    try {
      for (let i = 0; i < MORE_MAX; i++) {
        const next = await fetchFlowState(projectId, repo, { reload: i === 0 && opts?.fresh });
        if (mine !== turn.current) return;
        receive(next, opts);
        setStatus(next ? "ready" : "unavailable");
        setError(null);
        if (!next?.partial) break;
      }
    } catch (e) {
      if (mine !== turn.current) return;
      setError((e as Error)?.message ?? "読み込めませんでした");
      setStatus(prev => (prev === "ready" ? prev : "error"));
    } finally {
      if (mine === turn.current) { reading.current = null; setReloading(false); }
    }
  }, [projectId, repo, receive]);

  /** 裏で［読み直す］と同じ取り直しをする。ほかに読んでいる間・タブが裏にある間はしない */
  const refresh = useCallback(async () => {
    if (!projectId || !repo || !flowRef.current || reading.current || document.hidden) return;
    const mine = ++turn.current;
    reading.current = "quiet";
    try {
      for (let i = 0; i < MORE_MAX; i++) {
        const next = await fetchFlowState(projectId, repo, { reload: i === 0 });
        if (mine !== turn.current || !next) return;
        receive(next, { fresh: true, quiet: true });
        setStatus("ready");
        setError(null);
        if (!next.partial) break;
      }
    } catch (e) {
      // 前の内容を出したままにする
      console.warn("[branch flow] 自動の取り直しに失敗しました", e);
    } finally {
      // 途中でほかの読み込みに替わったときは、済んでいないままにして、あとで取り直す
      if (mine === turn.current) { reading.current = null; needFresh.current = false; }
    }
  }, [projectId, repo, receive]);

  /** その場で差し替えたあとに、差し替える前に読み始めた裏の取り直しで戻してしまわないようにする */
  const dropQuiet = useCallback(() => {
    if (reading.current !== "quiet") return;
    turn.current++;
    reading.current = null;
    needFresh.current = true;
  }, []);

  // changedAt も進める。自分の保存を「ほかの人の変更」と見て読み直さないようにする
  const applyUrls = useCallback((next: FlowUrls) => {
    dropQuiet();
    setFlow(prev => prev && { ...prev, urls: next.urls, envUrls: next.envUrls, changedAt: next.changedAt ?? prev.changedAt });
  }, [dropQuiet]);

  const applyDb = useCallback((branch: string, db: FlowEnvDb | null) => {
    dropQuiet();
    setFlow(prev => {
      if (!prev?.vercel?.dbs) return prev;
      const { [branch]: _, ...dbs } = prev.vercel.dbs;
      return { ...prev, vercel: { ...prev.vercel, dbs: db ? { ...dbs, [branch]: db } : dbs } };
    });
  }, [dropQuiet]);

  const applyRename = useCallback((from: string, to: string) => {
    dropQuiet();
    setFlow(prev => {
      const next = prev && renameInFlow(prev, from, to);
      flowRef.current = next;
      return next;
    });
    // 名前のほかは変わっていないので、出したまま裏で読み直す（GitHub の名前の変更は、裏で少し時間がかかることがある）
    void load();
  }, [dropQuiet, load]);

  useEnvDbWatch(projectId, repo, flow?.vercel?.dbs, applyDb);

  // リポジトリを切り替えたら、前のリポジトリの木を残さない
  useEffect(() => {
    let alive = true;
    setFlow(null); setStatus("loading"); setError(null); setWatch({});
    flowRef.current = null; watchRef.current = {};
    needFresh.current = auto;
    void load().then(() => { if (alive && needFresh.current) void refresh(); });
    return () => { alive = false; turn.current++; reading.current = null; };
  }, [load, refresh, auto]);

  // マージのあと、デプロイが終わって URL が新しくなるまで、間隔を空けて取り直す
  useEffect(() => {
    if (!Object.keys(watch).length) return;
    const id = window.setInterval(async () => {
      // タブが裏にある間は問い合わせない。5分を過ぎていても、戻ってきたら最後に1回だけ取り直す
      if (document.hidden || reading.current) return;
      const at = Date.now();
      await refresh();
      // 間隔のずれで1回多く読まないよう、1秒の余裕をみる
      setWatch(now => {
        const left = Object.entries(now).filter(([, w]) => w.until > at + 1000);
        return left.length === Object.keys(now).length ? now : Object.fromEntries(left);
      });
    }, URL_WATCH_MS);
    return () => window.clearInterval(id);
  }, [watch, refresh]);

  const seen = flow?.changedAt ?? null;
  const ready = !!flow;
  useEffect(() => {
    if (!ready || !supabase || !repo) return;
    let alive = true;
    // 裏の取り直しを途中でやめさせない。知らせは次の回で見る
    const quiet = () => reading.current === "quiet";
    const id = window.setInterval(async () => {
      if (document.hidden || quiet()) return;
      // 開いたときにタブが裏にあった など、まだ取り直せていないとき
      if (needFresh.current && !reading.current) { void refresh(); return; }
      const { data } = await supabase!.from("github_flow_repos").select("changed_at")
        .eq("project_id", projectId).eq("repo", repo).maybeSingle();
      const at = (data as { changed_at?: string } | null)?.changed_at ?? null;
      if (alive && at && at !== seen && !quiet()) void load();
    }, WATCH_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, [ready, seen, projectId, repo, load, refresh]);

  return { flow, status, error, reloading, load, applyUrls, applyDb, applyRename };
}
