// ブランチの流れの今の状態を読む（ENHA2-061-4）。
// 一度読めたら、読み直している間も前の内容を出したままにする（BUG-02／03）。
import { useCallback, useEffect, useRef, useState } from "react";
import { fetchFlowState, type FlowState } from "@/app/lib/githubFlow";

export interface FlowStateHook {
  flow: FlowState | null;
  /** loading … まだ1度も読めていない／unavailable … DB の準備がまだ */
  status: "loading" | "ready" | "unavailable" | "error";
  error: string | null;
  reloading: boolean;
  /** fresh … 本番のブランチも GitHub のデプロイの記録から決め直す */
  load: (opts?: { fresh?: boolean }) => Promise<void>;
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
      const next = await fetchFlowState(projectId, repo, { reload: opts?.fresh });
      if (mine !== turn.current) return;
      setFlow(next);
      setStatus(next ? "ready" : "unavailable");
      setError(null);
    } catch (e) {
      if (mine !== turn.current) return;
      setError((e as Error)?.message ?? "読み込めませんでした");
      setStatus(prev => (prev === "ready" ? prev : "error"));
    } finally {
      if (mine === turn.current) setReloading(false);
    }
  }, [projectId, repo]);

  // リポジトリを切り替えたら、前のリポジトリの木を残さない
  useEffect(() => {
    setFlow(null); setStatus("loading"); setError(null);
    void load();
    return () => { turn.current++; };
  }, [load]);

  return { flow, status, error, reloading, load };
}
