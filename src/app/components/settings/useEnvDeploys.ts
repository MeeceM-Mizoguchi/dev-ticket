// 環境の画面を Vercel に作らせたあとの進み具合（KAIZEN202612-119）。
//
// 環境を追加したとき・［URL を作る］を押したときに、作らせた画面を15秒ごとに読み直す（最長5分）。
// URL が取れたら onUrl に渡す（呼び出し側は、読み直さずにその場で「Vercel から読み取り」の URL として出す）。
// 作れなかったとき（Vercel が断った・失敗・取り消し・5分たっても URL が取れない）は、理由を出す。
// 読み直しの間も、画面をスピナーに差し替えない（BUG-02／03）。ここは状態を持つだけで、表示は呼び出し側。
import { useCallback, useEffect, useRef, useState } from "react";
import { readEnvDeploy, startEnvDeploy, type EnvDeploy, type EnvDeployStart } from "@/app/lib/githubFlow";

/** 読み直す間隔と、待つ時間 */
const POLL_MS = 15_000;
const WAIT_MS = 5 * 60_000;
const FALLBACK = "Vercel が画面を作りませんでした。";

/** 画面に出す進み具合。building … 作っている／failed … 作れなかった（message が理由） */
export type EnvDeployView = { state: "building" } | { state: "failed"; message: string };
type Entry = { id: string; until: number; view: EnvDeployView };

export function useEnvDeploys(projectId: string, repo: string, onUrl: (branch: string, url: string) => void) {
  const [map, setMap] = useState<Record<string, Entry>>({});
  /** Vercel に頼んでいる最中のブランチ。連打で二重に頼まない（BUG-05） */
  const sending = useRef(new Set<string>());
  const onUrlRef = useRef(onUrl);
  onUrlRef.current = onUrl;

  const set = (branch: string, e: Entry | null) => setMap(m => {
    if (!e) { const { [branch]: _, ...rest } = m; return rest; }
    return { ...m, [branch]: e };
  });
  const fail = (branch: string, message: string | null | undefined) =>
    set(branch, { id: "", until: 0, view: { state: "failed", message: message || FALLBACK } });
  const follow = (branch: string, d: EnvDeploy) => {
    if (d.state === "failed" || d.state === "canceled" || !d.id) fail(branch, d.message);
    else set(branch, { id: d.id, until: Date.now() + WAIT_MS, view: { state: "building" } });
  };

  /** 環境を追加したときの結果を受け取る */
  const started = useCallback((s: EnvDeployStart) => {
    if (s.deploy) follow(s.branch, s.deploy);
    else if (s.deployError) fail(s.branch, s.deployError);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  /** ［URL を作る］ */
  const make = useCallback(async (branch: string) => {
    if (sending.current.has(branch)) return;
    sending.current.add(branch);
    set(branch, { id: "", until: Date.now() + WAIT_MS, view: { state: "building" } });
    try {
      follow(branch, (await startEnvDeploy({ projectId, repo, branch })).deploy);
    } catch (e) {
      fail(branch, (e as Error)?.message);
    } finally {
      sending.current.delete(branch);
    }
  }, [projectId, repo]); // eslint-disable-line react-hooks/exhaustive-deps

  // 作っている画面を15秒ごとに読み直す
  const watching = Object.entries(map).filter(([, e]) => e.view.state === "building" && e.id).map(([b, e]) => `${b}\t${e.id}\t${e.until}`).join("\n");
  useEffect(() => {
    if (!watching) return;
    let alive = true, busy = false;
    const tick = async () => {
      if (busy || document.hidden) return;
      busy = true;
      for (const line of watching.split("\n")) {
        const [branch, id, until] = line.split("\t");
        try {
          const r = await readEnvDeploy({ projectId, repo, branch, id });
          if (!alive) return;
          if (r.url) { set(branch, null); onUrlRef.current(branch, r.url); continue; }
          if (r.deploy.state === "failed" || r.deploy.state === "canceled") { fail(branch, r.deploy.message); continue; }
        } catch { /* 次の回でもう一度読む */ }
        if (alive && Date.now() > Number(until)) {
          fail(branch, "5分たっても URL を読み取れませんでした。Vercel が画面を作り終えていないか、作った画面の URL を読み取れませんでした。少し待ってから［読み直す］を押すか、もう一度［URL を作る］を押してください。");
        }
      }
      busy = false;
    };
    const id = window.setInterval(() => void tick(), POLL_MS);
    return () => { alive = false; window.clearInterval(id); };
  }, [watching, projectId, repo]);

  return { views: Object.fromEntries(Object.entries(map).map(([b, e]) => [b, e.view])) as Record<string, EnvDeployView>, started, make };
}
