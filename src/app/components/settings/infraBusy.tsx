// プロジェクトの設定の「インフラ」で、保存と読み直しがすべて終わるまでローディングを出す（KAIZEN202612-109）。
//
// 前は、操作した欄の横に小さな「保存しています」を出すだけで、保存のあとの読み直し（リポジトリのインフラ・Vercel の接続・
// Vercel のプロジェクトの一覧・保護の状態）は裏で続いていた。そのため、しばらく前の内容（未設定・空の欄）が出たあとで、
// 急に最新の内容に変わった。開いたときも、読み込みが終わったものから順に出ていた。
//
// - 読み込み・保存をしている部品は、useInfraBusy(している間 true, 何をしているか) で、ここへ知らせる。
//   知らせは useLayoutEffect で出すので、親の読み込みが終わって子が読み込みを始めるときも、同じ描画の中で入れ替わり、
//   途中で「何もしていない」にならない（ローディングがちらつかない）。
// - 開いたときは、すべての読み込みが終わるまで、中身を隠してローディングを1つだけ出す。
// - そのあとは、何かをしている間、共通の BlockingSpinner（画面の真ん中のローディングのモーダル）を出し、画面を操作できないようにする。
//   一度中身を出したら、もう隠さない（BUG-02／03）。定期の読み直し（useEnvDbWatch）はここへ知らせないので、モーダルは出ない。
// - 長く返らないときも画面が固まったままにならないよう、STUCK_MS を過ぎたらモーダルを閉じる。
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BlockingSpinner } from "@/app/components/shared/BlockingSpinner";
import { InlineLoading } from "@/app/components/shared/PageLoader";

type Busy = { set: (key: object, label: string | null) => void };
const InfraBusyContext = createContext<Busy | null>(null);

/** 何もしていない状態が、これだけ続いたら「終わった」とみなす（開いたときの1回だけ） */
const SETTLE_MS = 150;
/** これを過ぎても終わらないときは、モーダルを閉じて画面を出す */
const STUCK_MS = 60_000;

/** 読み込み・保存をしている間、「インフラ」のローディングを出す。label … モーダルに出す1行（何をしているか） */
export function useInfraBusy(active: boolean, label: string) {
  const busy = useContext(InfraBusyContext);
  const key = useRef({}).current;
  useLayoutEffect(() => {
    if (!busy || !active) return;
    busy.set(key, label);
    return () => busy.set(key, null);
  }, [busy, key, active, label]);
}

export function InfraBusyScope({ children }: { children: ReactNode }) {
  const tasks = useRef(new Map<object, string>());
  const [, setTick] = useState(0);
  const [api] = useState<Busy>(() => ({
    set: (key, label) => {
      if (label === null) tasks.current.delete(key); else tasks.current.set(key, label);
      setTick(t => t + 1);
    },
  }));
  const active = tasks.current.size > 0;
  // 先に始めた処理の文を出す（操作の保存 → そのあとの読み直し、の順に積まれる）
  const label = tasks.current.values().next().value ?? "";

  const [ready, setReady] = useState(false);
  useEffect(() => {
    if (ready || active) return;
    const t = setTimeout(() => setReady(true), SETTLE_MS);
    return () => clearTimeout(t);
  }, [ready, active]);

  const [stuck, setStuck] = useState(false);
  useEffect(() => {
    setStuck(false);
    if (!active) return;
    const t = setTimeout(() => setStuck(true), STUCK_MS);
    return () => clearTimeout(t);
  }, [active]);

  const shown = ready || stuck;
  return (
    <InfraBusyContext.Provider value={api}>
      {!shown && <div data-infra-loading="" style={{ padding: "24px 0" }}><InlineLoading label="インフラの設定を読み込んでいます" /></div>}
      <div style={shown ? undefined : { display: "none" }}>{children}</div>
      {ready && active && !stuck && <BlockingSpinner label={label} text={label} />}
    </InfraBusyContext.Provider>
  );
}
