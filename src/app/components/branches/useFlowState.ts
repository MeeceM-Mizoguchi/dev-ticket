// ブランチの流れの今の状態を読む（ENHA2-061-4）。
// 一度読めたら、読み直している間も前の内容を出したままにする（BUG-02／03）。
//
// 読み直すのは、画面を開いたとき・［読み直す］・マージの直後・GitHub から PR の知らせが届いたとき。
// PR の知らせは github_flow_repos.changed_at が進むことで分かる（GitHub は呼ばずに、その1行だけを見る）。
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFlowEnvDb, fetchFlowState, type FlowEnvDb, type FlowState, type FlowUrls } from "@/app/lib/githubFlow";
import { supabase } from "@/lib/supabase";

/** PR の知らせが届いたかを見る間隔 */
const WATCH_MS = 10_000;
/** DB を切り替えたあとの、デプロイの進み具合を見る間隔 */
const DB_WATCH_MS = 6_000;
/** 件数が多くて1回で読み切れないときに、続けて読む回数の上限 */
const MORE_MAX = 10;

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

export function useFlowState(projectId: string, repo: string | null): FlowStateHook {
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [status, setStatus] = useState<FlowStateHook["status"]>("loading");
  const [error, setError] = useState<string | null>(null);
  const [reloading, setReloading] = useState(false);
  const turn = useRef(0);

  const load = useCallback(async (opts?: { fresh?: boolean }) => {
    if (!projectId || !repo) return;
    const mine = ++turn.current;
    setReloading(true);
    try {
      for (let i = 0; i < MORE_MAX; i++) {
        const next = await fetchFlowState(projectId, repo, { reload: i === 0 && opts?.fresh });
        if (mine !== turn.current) return;
        setFlow(next);
        setStatus(next ? "ready" : "unavailable");
        setError(null);
        if (!next?.partial) break;
      }
    } catch (e) {
      if (mine !== turn.current) return;
      setError((e as Error)?.message ?? "読み込めませんでした");
      setStatus(prev => (prev === "ready" ? prev : "error"));
    } finally {
      if (mine === turn.current) setReloading(false);
    }
  }, [projectId, repo]);

  // changedAt も進める。自分の保存を「ほかの人の変更」と見て読み直さないようにする
  const applyUrls = useCallback((next: FlowUrls) => {
    setFlow(prev => prev && { ...prev, urls: next.urls, envUrls: next.envUrls, changedAt: next.changedAt ?? prev.changedAt });
  }, []);

  const applyDb = useCallback((branch: string, db: FlowEnvDb | null) => {
    setFlow(prev => {
      if (!prev?.vercel?.dbs) return prev;
      const { [branch]: _, ...dbs } = prev.vercel.dbs;
      return { ...prev, vercel: { ...prev.vercel, dbs: db ? { ...dbs, [branch]: db } : dbs } };
    });
  }, []);

  useEnvDbWatch(projectId, repo, flow?.vercel?.dbs, applyDb);

  // リポジトリを切り替えたら、前のリポジトリの木を残さない
  useEffect(() => {
    setFlow(null); setStatus("loading"); setError(null);
    void load();
    return () => { turn.current++; };
  }, [load]);

  const seen = flow?.changedAt ?? null;
  const ready = !!flow;
  useEffect(() => {
    if (!ready || !supabase || !repo) return;
    let alive = true;
    const id = window.setInterval(async () => {
      if (document.hidden) return;
      const { data } = await supabase!.from("github_flow_repos").select("changed_at")
        .eq("project_id", projectId).eq("repo", repo).maybeSingle();
      const at = (data as { changed_at?: string } | null)?.changed_at ?? null;
      if (alive && at && at !== seen) void load();
    }, WATCH_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, [ready, seen, projectId, repo, load]);

  return { flow, status, error, reloading, load, applyUrls, applyDb };
}
