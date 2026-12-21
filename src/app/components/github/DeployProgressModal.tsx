// 本番へマージした人に、デプロイの進み具合を1本の線と％で見せる（KAIZEN202612-058）。
//
// 出すのは、マージを呼んだ画面がサーバーから deploy（＝本番のブランチへのマージ）を受け取ったときだけ
// （lib/deployTracker.ts）。ほかの人の画面、dev・stg へのマージでは出ない。
//
// 工程の切り替わりは、GitHub に届いたデプロイの記録で決める。
//   マージ（完了） → デプロイ開始（記録が届くまで） → 組み立て・公開（記録が成功になるまで）
//   → 画面の更新（Dev Ticket 自身のときだけ）／公開完了（ほかのプロジェクト）
// Vercel からは「何％」が届かないので、組み立て中の％は過去の所要時間から作る目安で、
// 完了が届くまで100％にしない。目安であることは画面の文にも書く。
//
// 状況の確認は、追っている間だけ5秒おきに行い、終わったら止める。閉じても、終わりを知らせるまでは続ける。
// 見た目（色・丸・線）は shared/StepProgress.tsx に、枠は DialogShell に合わせている。
import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ExternalLink, Minus } from "lucide-react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { afterCelebration } from "@/app/components/github/MergeCelebration";
import { useToast } from "@/app/contexts/ToastContext";
import { fetchDeployProgress } from "@/app/lib/github";
import { onDeployTrack, type DeployTrack } from "@/app/lib/deployTracker";
import { checkForUpdate, setUpdateHold } from "@/app/hooks/useVersionCheck";
import { APP_BUILD_TIME } from "@/lib/version";

const GREEN = "#059669";
const AMBER = "#B45309";
const RAIL = "#E7E3DC";
const DOT = 22;
const RAIL_W = 6;

/** 状況を確かめる間隔 */
const POLL_MS = 5000;
/** マージからこの時間がたってもデプロイの記録が届かなければ、待ち続けずに終える（Vercel などを使っていない） */
const NO_RECORD_MS = 150_000;
/** 取り消されたまま、あとのデプロイも見つからないとき、この時間で終える */
const CANCELED_GIVEUP_MS = 90_000;
/** どれだけ待っても終わらないときの上限 */
const GIVE_UP_MS = 20 * 60_000;
/** Dev Ticket 自身の公開のあと、新しい版が配られるのを待つ上限 */
const SELF_WAIT_MS = 60_000;
/** 記録が無いときの目安の秒数（サーバーと同じ） */
const DEFAULT_EXPECT_SEC = 120;

type Phase =
  | "starting"      // デプロイの記録が届くのを待っている
  | "building"      // 組み立て・公開の最中
  | "reloading"     // Dev Ticket 自身の公開が終わり、画面の更新へ渡すところ
  | "done"          // 公開完了
  | "failed"        // デプロイが失敗した
  | "canceled"      // 取り消され、あとのデプロイも見つからない
  | "noRecord"      // デプロイの記録が届かない
  | "noPermission"  // Deployments: Read の権限が無い
  | "error"         // 状況を確かめられなかった
  | "gaveUp";       // 上限の時間を過ぎた

const RUNNING: Phase[] = ["starting", "building", "reloading"];
const isRunning = (p: Phase) => RUNNING.includes(p);

interface Run {
  id: number;
  track: DeployTrack;
  /** 追っているコミット。取り消されてあとのデプロイを追うときは入れ替わる */
  sha: string;
  phase: Phase;
  /** デプロイの記録ができた時刻（組み立ての工程の起点） */
  createdAt: number | null;
  expectedSec: number | null;
  self: boolean | null;
  logUrl: string | null;
  message: string | null;
  /** 各工程に入った時刻（％を0から始めるため） */
  phaseAt: number;
  canceledAt: number | null;
  finishedAt: number | null;
  errors: number;
}

type NodeState = "done" | "running" | "pending" | "failed" | "stopped";

const sleep = (ms: number) => new Promise(r => window.setTimeout(r, ms));

/** 今配られている Dev Ticket の版 */
async function liveBuild(): Promise<{ buildTime: string; commit: string | null } | null> {
  try {
    const res = await fetch(`/build-info.json?_=${Date.now()}`, { cache: "no-store" });
    if (!res.ok) return null;
    const j = await res.json();
    return { buildTime: String(j?.buildTime ?? ""), commit: typeof j?.commit === "string" ? j.commit : null };
  } catch {
    return null;
  }
}

/** 終わりが分からない工程の％。少しずつ進み、94％を超えない */
function creeping(sinceMs: number, tau: number) {
  const t = Math.max(0, sinceMs) / 1000;
  return Math.min(94, Math.round(94 * (1 - Math.exp(-t / tau))));
}

function mmss(ms: number) {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

export function DeployProgressHost() {
  const { toast } = useToast();
  const [run, setRun] = useState<Run | null>(null);
  const [open, setOpen] = useState(false);
  const runRef = useRef<Run | null>(null);
  const openRef = useRef(false);
  const seqRef = useRef(0);
  /** 1秒ごとに描き直す（経過時間と％の目安） */
  const [, setTick] = useState(0);

  const update = useCallback((patch: Partial<Run>) => {
    const cur = runRef.current;
    if (!cur) return;
    const next = { ...cur, ...patch };
    runRef.current = next;
    setRun(next);
  }, []);

  /** 終わったとき。閉じていたら知らせを出す */
  const finish = useCallback((phase: Phase, patch: Partial<Run> = {}) => {
    const cur = runRef.current;
    if (!cur) return;
    update({ ...patch, phase, phaseAt: Date.now(), finishedAt: Date.now() });
    setUpdateHold(false);
    if (openRef.current) return;
    const label = cur.track.label;
    if (phase === "done") toast(`本番への反映が完了しました（${label}）`, "success");
    else if (phase === "failed") toast(`本番のデプロイに失敗しました（${label}）`, "error");
    else if (phase === "canceled") toast(`本番のデプロイが取り消されました（${label}）`, "info");
    else if (phase === "noRecord") toast(`マージは完了しました。デプロイの記録は見つかりません（${label}）`, "info");
    else if (phase === "noPermission") toast("デプロイの記録を読む権限が無いため、反映の進み具合を確かめられませんでした", "info");
    else toast(`デプロイの状況を確かめられませんでした（${label}）`, "error");
  }, [toast, update]);

  /** 公開が終わったとき。Dev Ticket 自身なら、画面の更新へ渡す */
  const onSuccess = useCallback(async (id: number) => {
    const cur = runRef.current;
    if (!cur || cur.id !== id) return;
    let self = cur.self;
    if (self === null) {
      // サーバーが分からないとき。今配られている版のコミットが、追っているコミットと同じなら自分自身
      const live = await liveBuild();
      self = !!live?.commit && live.commit.toLowerCase() === cur.sha.toLowerCase();
    }
    if (runRef.current?.id !== id) return;
    if (!self) { finish("done"); return; }

    update({ phase: "reloading", phaseAt: Date.now(), self: true });
    if (!openRef.current) {
      // 閉じているときは、いつもの更新の確認に任せる
      setUpdateHold(false);
      toast("本番への反映が完了しました。画面は新しい版に更新されます。", "success");
      update({ finishedAt: Date.now() });
      return;
    }
    // 新しい版が配られるのを待ってから、今の再読み込みの処理へ渡す
    const until = Date.now() + SELF_WAIT_MS;
    while (Date.now() < until) {
      const live = await liveBuild();
      if (runRef.current?.id !== id) return;
      if (live?.buildTime && live.buildTime !== APP_BUILD_TIME) break;
      await sleep(3000);
    }
    if (runRef.current?.id !== id) return;
    setUpdateHold(false);
    const wasOpen = openRef.current;
    openRef.current = false;
    setOpen(false);
    runRef.current = null;
    setRun(null);
    if (wasOpen) void checkForUpdate({ manual: true });
    else toast("本番への反映が完了しました。画面は新しい版に更新されます。", "success");
  }, [finish, toast, update]);

  const poll = useCallback(async (id: number) => {
    const cur = runRef.current;
    if (!cur || cur.id !== id || !isRunning(cur.phase) || cur.phase === "reloading") return;
    const now = Date.now();
    if (now - cur.track.at > GIVE_UP_MS) { finish("gaveUp"); return; }

    try {
      const p = await fetchDeployProgress(cur.track.projectId, cur.track.repo, cur.sha, cur.expectedSec == null);
      if (runRef.current?.id !== id) return;
      const patch: Partial<Run> = { errors: 0 };
      if (p.self !== null && p.self !== undefined) patch.self = p.self;
      // ほかのプロジェクトと分かったら、更新の確認は止めない（止めるのは Dev Ticket 自身のときだけ）
      if (p.self === false) setUpdateHold(false);
      if (p.expectedSec) patch.expectedSec = p.expectedSec;
      if (!p.permission) { finish("noPermission", patch); return; }
      if (!p.found) {
        if (Date.now() - cur.track.at > NO_RECORD_MS) { finish("noRecord", patch); return; }
        update(patch);
      } else {
        if (p.followedSha) patch.sha = p.followedSha;
        if (p.logUrl) patch.logUrl = p.logUrl;
        const created = p.createdAt ? Date.parse(p.createdAt) : NaN;
        if (Number.isFinite(created)) patch.createdAt = created;
        if (cur.phase === "starting") { patch.phase = "building"; patch.phaseAt = Date.now(); }
        if (p.state === "success") {
          update(patch);
          await onSuccess(id);
          return;
        }
        if (p.state === "failure") { finish("failed", { ...patch, message: p.description || null }); return; }
        if (p.state === "canceled") {
          // 続けてマージしたときの取り消しは失敗と出さず、あとのデプロイが届くのを待つ
          const since = cur.canceledAt ?? Date.now();
          if (Date.now() - since > CANCELED_GIVEUP_MS) { finish("canceled", patch); return; }
          patch.canceledAt = since;
        } else {
          patch.canceledAt = null;
        }
        update(patch);
      }
    } catch (e) {
      if (runRef.current?.id !== id) return;
      const errors = (runRef.current?.errors ?? 0) + 1;
      // 一時的な失敗は続けて確かめる。3回続いたらやめる
      if (errors >= 3) { finish("error", { message: (e as Error)?.message ?? null }); return; }
      update({ errors });
    }
    window.setTimeout(() => { void poll(id); }, POLL_MS);
  }, [finish, onSuccess, update]);

  // マージを呼んだ画面からの合図を受ける。続けてマージしたら、新しい方を追う
  useEffect(() => onDeployTrack(track => {
    const id = ++seqRef.current;
    void (async () => {
      // 「マージ完了」の全画面の表示と重ねない。表示が始まるのを少し待ち、閉じてから出す
      await sleep(700);
      await afterCelebration();
      if (seqRef.current !== id) return;
      const next: Run = {
        id, track, sha: track.sha, phase: "starting", createdAt: null, expectedSec: null, self: null,
        logUrl: null, message: null, phaseAt: Date.now(), canceledAt: null, finishedAt: null, errors: 0,
      };
      runRef.current = next;
      setRun(next);
      openRef.current = true;
      setOpen(true);
      // 出している間は、更新のモーダルを出さない（Dev Ticket 自身のデプロイで二重に出さないため）
      setUpdateHold(true);
      void poll(id);
    })();
  }), [poll]);

  // 経過時間と％の目安を動かす。追っている間だけ
  const running = !!run && isRunning(run.phase) && run.finishedAt == null;
  useEffect(() => {
    if (!running || !open) return;
    const t = window.setInterval(() => setTick(n => n + 1), 1000);
    return () => window.clearInterval(t);
  }, [running, open]);

  // 画面を離れるときは止めておく（ほかの更新の確認を止めたままにしない）
  useEffect(() => () => setUpdateHold(false), []);

  const close = useCallback(() => {
    openRef.current = false;
    setOpen(false);
    setUpdateHold(false);
    const cur = runRef.current;
    // 終わっていれば片付ける。途中なら、終わりを知らせるまで裏で確かめ続ける
    if (cur && (!isRunning(cur.phase) || cur.finishedAt != null)) {
      runRef.current = null;
      setRun(null);
    }
  }, []);

  if (!run || !open) return null;
  return <DeployProgressDialog run={run} onClose={close} />;
}

function DeployProgressDialog({ run, onClose }: { run: Run; onClose: () => void }) {
  const now = Date.now();
  const { phase } = run;
  const expected = run.expectedSec ?? DEFAULT_EXPECT_SEC;
  const buildElapsed = run.createdAt ? Math.max(0, now - run.createdAt, now - run.phaseAt) : now - run.phaseAt;
  const stopped: Phase[] = ["noRecord", "noPermission", "error", "gaveUp"];

  // 工程ごとの状態
  const startState: NodeState = phase === "starting" ? "running"
    : stopped.includes(phase) && !run.createdAt ? "stopped" : "done";
  const buildState: NodeState = phase === "building" ? "running"
    : phase === "reloading" || phase === "done" ? "done"
      : phase === "failed" ? "failed"
        : phase === "canceled" || (stopped.includes(phase) && !!run.createdAt) ? "stopped" : "pending";
  const endState: NodeState = phase === "reloading" ? (run.finishedAt != null ? "done" : "running")
    : phase === "done" ? "done" : "pending";

  // 走っている工程の％。工程が変わると0から始まる。完了が届くまで100％にしない
  // 失敗したときは、止まった位置で線を止める
  const failedAt = run.createdAt && run.finishedAt ? Math.max(0, run.finishedAt - run.createdAt) : 0;
  const pct = phase === "starting" ? creeping(now - run.phaseAt, 10)
    : phase === "building" ? Math.min(95, Math.floor((buildElapsed / 1000) / expected * 100))
      : phase === "reloading" ? creeping(now - run.phaseAt, 4)
        : phase === "failed" ? Math.max(8, Math.min(95, Math.floor((failedAt / 1000) / expected * 100))) : 0;

  const nodes: { key: string; label: string; state: NodeState }[] = [
    { key: "merge", label: "マージ", state: "done" },
    { key: "start", label: "デプロイ開始", state: startState },
    { key: "build", label: "組み立て・公開", state: buildState },
    { key: "end", label: run.self ? "画面の更新" : "公開完了", state: endState },
  ];

  const remaining = phase === "building" ? Math.ceil((expected * 1000 - buildElapsed) / 1000)
    : phase === "starting" ? expected : null;
  const remainingText = remaining == null ? null
    : remaining > 0 ? `残り およそ${Math.max(5, Math.ceil(remaining / 5) * 5)}秒` : "まもなく完了の見込み";

  const title = isRunning(phase) ? "本番に反映しています"
    : phase === "done" ? "本番への反映が完了しました"
      : phase === "failed" ? "デプロイに失敗しました"
        : phase === "canceled" ? "デプロイが取り消されました"
          : phase === "noRecord" || phase === "noPermission" ? "マージは完了しました"
            : "デプロイの状況を確かめられませんでした";

  const elapsedMs = (run.finishedAt ?? now) - run.track.at;
  const running = isRunning(phase) && run.finishedAt == null;

  return (
    <DialogShell title={title} onClose={onClose} size="md" minHeight={0} zIndex={9000}
      footer={running
        ? <BtnSecondary onClick={onClose}>閉じて作業を続ける</BtnSecondary>
        : <BtnPrimary onClick={onClose}>閉じる</BtnPrimary>}>
      <style>{`@keyframes dpm-pulse { 0%, 100% { box-shadow: 0 0 0 4px rgba(5,150,105,0.16); } 50% { box-shadow: 0 0 0 9px rgba(5,150,105,0.04); } }`}</style>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, marginBottom: 18 }}>
        <p style={{ fontSize: 14, fontWeight: 700, color: "#1A1714" }}>
          {running ? (phase === "reloading" ? "新しい版に切り替えています" : "デプロイの進み具合") : "デプロイの結果"}
        </p>
        {running && remainingText && (
          <p style={{ fontSize: 13, fontWeight: 700, color: "#4B4540", fontVariantNumeric: "tabular-nums" }}>{remainingText}</p>
        )}
      </div>

      <ProgressLine nodes={nodes} pct={pct} />

      <div style={{ display: "flex", justifyContent: "space-between", gap: 12, flexWrap: "wrap" as const, marginTop: 20, fontSize: 12, color: "#6B6458" }}>
        <span style={{ minWidth: 0, wordBreak: "break-word" as const }}>{run.track.label}</span>
        <span style={{ fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>経過 {mmss(elapsedMs)}</span>
      </div>

      <ResultNote run={run} />

      {running && phase !== "reloading" && (
        <p style={{ fontSize: 12, color: "#A09790", lineHeight: 1.7, marginTop: 14 }}>
          ％と残り時間は、これまでのデプロイにかかった時間から出した目安です（デプロイの仕組みからは、何％まで進んだかは届きません）。
          閉じてもデプロイは止まりません。終わったら知らせます。
        </p>
      )}
    </DialogShell>
  );
}

/** 終わったとき・止まったときの説明 */
function ResultNote({ run }: { run: Run }) {
  const link = run.logUrl && (
    <a href={run.logUrl} target="_blank" rel="noopener noreferrer"
      style={{ display: "inline-flex", alignItems: "center", gap: 4, marginTop: 8, fontSize: 13, fontWeight: 600, color: "#047857", textDecoration: "underline" }}>
      デプロイの記録を開く <ExternalLink style={{ width: 12, height: 12 }} />
    </a>
  );
  const box = (color: string, bg: string, text: string, withLink: boolean) => (
    <div style={{ marginTop: 16, padding: "12px 14px", borderRadius: 10, background: bg, border: `1px solid ${color}33` }}>
      <p style={{ fontSize: 13, color, lineHeight: 1.7, fontWeight: 600 }}>{text}</p>
      {withLink && link}
    </div>
  );
  switch (run.phase) {
    case "done":
      return box(GREEN, "#F0FDF4", "公開が完了しました。", !!run.logUrl);
    case "failed":
      return box(AMBER, "#FFFBEB", `デプロイに失敗しました。${run.message ? `（${run.message}）` : ""}デプロイの記録で原因を確かめてください。`, true);
    case "canceled":
      return box("#6B6458", "#F9FAFB", "このデプロイは途中で取り消されました。あとのデプロイも見つかりませんでした。", !!run.logUrl);
    case "noRecord":
      return box("#6B6458", "#F9FAFB", "マージは完了しました。デプロイの記録は見つかりません（このリポジトリには、GitHub へデプロイの記録を届ける仕組みが無い可能性があります）。", false);
    case "noPermission":
      return box("#6B6458", "#F9FAFB", "マージは完了しました。GitHub App に「Deployments: Read」の権限が無いため、デプロイの記録を読めません。進み具合を見るには、管理者にプロジェクトの設定の「GitHub」から権限の承認を依頼してください。", false);
    case "error":
      return box(AMBER, "#FFFBEB", `マージは完了しています。デプロイの状況を確かめられませんでした${run.message ? `（${run.message}）` : ""}。`, !!run.logUrl);
    case "gaveUp":
      return box(AMBER, "#FFFBEB", "長い時間たっても終わらないため、確かめるのをやめました。デプロイの記録で状況を確かめてください。", !!run.logUrl);
    default:
      return null;
  }
}

/**
 * 左から右へ進む1本の線。丸は工程の区切りで、走っている工程の線が右へ伸びる。
 * 工程は同じ幅の列に置き、名前は丸の真下の列に収める（狭い画面でも名前どうしが重ならない）。
 */
function ProgressLine({ nodes, pct }: { nodes: { key: string; label: string; state: NodeState }[]; pct: number }) {
  const n = nodes.length;
  // 丸 i から丸 i+1 への線の埋まり方
  const segs = nodes.slice(0, -1).map((node, i) => {
    const next = nodes[i + 1];
    if (next.state === "done" || next.state === "running" || next.state === "failed") return { fill: 100, color: GREEN };
    if (node.state === "running") return { fill: pct, color: GREEN };
    if (node.state === "failed") return { fill: pct, color: AMBER };
    return { fill: 0, color: GREEN };
  });

  return (
    <div style={{ position: "relative" }}>
      {segs.map((s, i) => (
        <div key={i} style={{
          position: "absolute", top: DOT / 2 - RAIL_W / 2, height: RAIL_W, borderRadius: RAIL_W / 2,
          left: `calc(${((i + 0.5) / n) * 100}% + ${DOT / 2 + 3}px)`,
          width: `calc(${100 / n}% - ${DOT + 6}px)`,
          background: RAIL, overflow: "hidden",
        }}>
          <div style={{ width: `${s.fill}%`, height: "100%", background: s.color, transition: "width .8s ease, background .3s ease" }} />
        </div>
      ))}
      <div style={{ display: "grid", gridTemplateColumns: `repeat(${n}, minmax(0, 1fr))` }}>
        {nodes.map(node => (
          <div key={node.key} style={{ display: "flex", flexDirection: "column", alignItems: "center", textAlign: "center", minWidth: 0, padding: "0 2px" }}>
            <Dot state={node.state} />
            <p style={{ marginTop: 8, fontSize: 12, lineHeight: 1.4, fontWeight: node.state === "running" ? 700 : 600, wordBreak: "break-word" as const,
              color: node.state === "running" ? "#1A1714" : node.state === "failed" ? AMBER : node.state === "pending" ? "#B0A9A4" : "#6B6458" }}>
              {node.label}
            </p>
            <p style={{ marginTop: 2, fontSize: 11, lineHeight: 1.4, fontVariantNumeric: "tabular-nums",
              color: node.state === "running" ? GREEN : node.state === "failed" ? AMBER : "#A09790", fontWeight: node.state === "running" ? 700 : 500 }}>
              {node.state === "done" ? "完了"
                : node.state === "running" ? `いまここ ${pct}%`
                  : node.state === "failed" ? "失敗"
                    : node.state === "stopped" ? "確かめられず" : "待機中"}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
}

function Dot({ state }: { state: NodeState }) {
  const finished = state === "done" || state === "failed" || state === "stopped";
  const color = state === "failed" ? AMBER : state === "stopped" ? "#C9C4BB" : GREEN;
  return (
    <div style={{
      position: "relative", zIndex: 1, width: DOT, height: DOT, borderRadius: "50%", boxSizing: "border-box" as const,
      display: "flex", alignItems: "center", justifyContent: "center",
      background: finished ? color : "#FFF",
      border: finished ? "none" : `2.5px solid ${state === "running" ? GREEN : "#DDD8D0"}`,
      animation: state === "running" ? "dpm-pulse 1.6s ease-in-out infinite" : undefined,
      transition: "background .3s ease, border-color .3s ease",
    }}>
      {state === "done" && <Check style={{ width: 14, height: 14, color: "#FFF" }} strokeWidth={3.5} />}
      {(state === "failed" || state === "stopped") && <Minus style={{ width: 14, height: 14, color: "#FFF" }} strokeWidth={3.5} />}
      {state === "running" && <span style={{ width: 8, height: 8, borderRadius: "50%", background: GREEN }} />}
    </div>
  );
}
