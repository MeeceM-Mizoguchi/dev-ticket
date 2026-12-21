// 接続先の DB に、どの SQL のファイルまで流したかを確かめる・直すモーダル（KAIZEN202612-054）。オーナー・管理者だけが開ける。
// 接続文字列を登録した直後は「確かめ」として開く。保存するまで、その DB には自動で SQL を流さない。
// 読み込み中は、読み終わったあとと同じ並びのスケルトンを出す（KAIZEN202612-063）。
import { useEffect, useMemo, useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { MemberListSkeleton } from "@/app/components/shared/MemberListSkeleton";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { fetchSqlFiles, markSqlDone, type FlowDbTarget, type SqlFileList, type SqlFileRow } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { C, Chip, MONO, Notice, SmallBtn } from "./parts";

type Filter = "all" | "done" | "todo";
const isDone = (f: SqlFileRow) => f.run?.state === "success" || f.run?.state === "manual";
export const sqlFileName = (path: string) => path.split("/").pop() ?? path;
export const dayTime = (iso: string) => new Date(iso).toLocaleString("ja-JP", { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
const day = (iso: string) => new Date(iso).toLocaleDateString("ja-JP");
const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";

export function SqlDoneDialog({ projectId, repo, targetId, name, onClose, onSaved }: {
  projectId: string; repo: string; targetId: string; name: string;
  onClose: () => void; onSaved: (targets: FlowDbTarget[]) => void;
}) {
  const [list, setList] = useState<SqlFileList | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [done, setDone] = useState<Set<string>>(new Set());
  /** 結果が分からないものを、「まだ流していない」に戻す */
  const [reset, setReset] = useState<Set<string>>(new Set());
  const [word, setWord] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05

  useEffect(() => {
    let alive = true;
    fetchSqlFiles({ projectId, repo, id: targetId }).then(r => {
      if (!alive) return;
      setList(r);
      setDone(new Set(r.files.filter(f => (r.target.confirmed ? isDone(f) : f.inScope)).map(f => f.path)));
    }).catch(e => { if (alive) setLoadError(messageOf(e)); });
    return () => { alive = false; };
  }, [projectId, repo, targetId]);

  const first = !!list && !list.target.confirmed;
  const shown = useMemo(() => {
    const words = word.trim().toLowerCase().split(/\s+/).filter(Boolean);
    return (list?.files ?? []).filter(f => words.every(w => sqlFileName(f.path).toLowerCase().includes(w))
      && (filter === "all" || done.has(f.path) === (filter === "done")));
  }, [list, word, filter, done]);
  const marks = (list?.files ?? []).filter(f => first || done.has(f.path) !== isDone(f) || reset.has(f.path))
    .map(f => ({ path: f.path, hash: f.hash, done: done.has(f.path) }));
  const outside = first && list!.used ? list!.files.filter(f => !f.inScope).length : 0;

  const set = (paths: string[], v: boolean) => {
    setError(null);
    setDone(prev => { const next = new Set(prev); for (const p of paths) { if (v) next.add(p); else next.delete(p); } return next; });
    if (v) setReset(prev => new Set(Array.from(prev).filter(p => !paths.includes(p))));
  };
  const save = async () => {
    if (savingRef.current || !list) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      onSaved((await markSqlDone({ projectId, repo, id: targetId, since: list.target.since, confirm: first, marks })).targets);
    } catch (e) {
      setError(messageOf(e));
      setSaving(false);
    } finally {
      savingRef.current = false;
    }
  };

  const total = list?.files.length ?? 0;
  return (
    <DialogShell title={first ? "どの SQL まで実行済みかを確かめる" : "実行済みの SQL"} onClose={onClose} size="lg" zIndex={325} busy={saving} confirmClose={!!list && (first || marks.length > 0)}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>{first ? "あとで確かめる" : "閉じる"}</BtnSecondary>
        <BtnPrimary onClick={() => void save()} disabled={!list || (!first && !marks.length)} loading={saving}>保存する</BtnPrimary>
      </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5, color: C.text, lineHeight: 1.7 }}>
        {loadError ? <Notice tone="red">{loadError}</Notice> : !list ? <LoadingSkeleton /> : <>
          <p>
            {first
              ? <>「<b>{name}</b>」の DB に、もう流してある SQL に印を付けます。<b>まだ流していないものだけ、印を外して保存してください。</b>印の無いものが、次から自動で流れます。保存するまでは、自動では流れません。</>
              : <>「<b>{name}</b>」の DB に流してある SQL です。手で流したものには、印を付けてください。印の無いものが、次に自動で流れます。</>}
          </p>
          {outside > 0 && (
            <div data-sql-outside=""><Notice tone="amber">
              この DB を使っている環境（{list.scope.join("・")}）に、まだ入っていない SQL が {outside}本あります。流していないはずなので、印を外してあります。もう流してあるときは、印を付けてください。
            </Notice></div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <input className={inputCls} value={word} onChange={e => setWord(e.target.value)} placeholder="ファイル名で絞り込む" aria-label="ファイル名で絞り込む" autoComplete="off" spellCheck={false}
              style={{ flex: "1 1 200px", width: "auto", minWidth: 0 }} />
            <div role="group" aria-label="表示するもの" style={{ display: "flex", gap: 4 }}>
              {([["all", `すべて ${total}`], ["done", `実行済み ${done.size}`], ["todo", `まだ ${total - done.size}`]] as [Filter, string][]).map(([k, label]) => (
                <button key={k} type="button" aria-pressed={filter === k} onClick={() => setFilter(k)} style={{
                  fontSize: 11.5, fontWeight: 600, padding: "5px 10px", borderRadius: 7, cursor: "pointer", whiteSpace: "nowrap",
                  border: `1px solid ${filter === k ? C.green : "rgba(26,23,20,0.15)"}`, background: filter === k ? C.greenBg : C.card, color: filter === k ? C.green : C.text,
                }}>{label}</button>
              ))}
            </div>
          </div>
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 11.5, color: C.sub }}>
            <span style={{ flex: 1, minWidth: 120 }}>追加された順（上が古い）・{shown.length}本を表示</span>
            <SmallBtn onClick={() => set(shown.map(f => f.path), true)} disabled={saving || !shown.length}>表示中をすべて実行済みにする</SmallBtn>
            <SmallBtn onClick={() => set(shown.map(f => f.path), false)} disabled={saving || !shown.length}>表示中の印をすべて外す</SmallBtn>
          </div>
          <div data-sql-list="" style={{ border: `1px solid ${C.line}`, borderRadius: 10, maxHeight: "min(420px, 42vh)", overflowY: "auto" }}>
            {!shown.length && <p style={{ padding: 14, color: C.sub }}>{total ? "当てはまる SQL はありません。" : `「${list.folder}」に .sql のファイルがありません。`}</p>}
            {shown.map((f, i) => <Row key={f.path} f={f} top={i > 0} checked={done.has(f.path)} isReset={reset.has(f.path)} first={first} used={list.used} disabled={saving}
              onCheck={v => set([f.path], v)} onReset={v => setReset(prev => { const n = new Set(prev); if (v) n.add(f.path); else n.delete(f.path); return n; })} />)}
          </div>
          <p style={{ fontSize: 11.5, color: C.sub }}>これは Dev Ticket の中の記録です。DB の中身を見て確かめたものではありません。</p>
        </>}
        {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}
      </div>
    </DialogShell>
  );
}

function Row({ f, top, checked, isReset, first, used, disabled, onCheck, onReset }: {
  f: SqlFileRow; top: boolean; checked: boolean; isReset: boolean; first: boolean; used: boolean; disabled: boolean;
  onCheck: (v: boolean) => void; onReset: (v: boolean) => void;
}) {
  const r = first ? null : f.run;
  const info = r && {
    running: "実行中です", failed: "失敗しました（DB は変わっていません）", unknown: "結果が分かりません",
    success: `Dev Ticket で実行（${r.by ?? "不明"}・${dayTime(r.at)}${r.pulls.length ? `・#${r.pulls.join("、#")}` : ""}）`,
    manual: `${r.by ?? "不明"}が実行済みにした（${dayTime(r.at)}）`,
  }[r.state];
  const bad = r?.state === "failed" || r?.state === "unknown";
  return (
    <div data-sql-file={sqlFileName(f.path)} style={{ borderTop: top ? `1px solid ${C.line}` : undefined, padding: "8px 12px" }}>
      <label style={{ display: "flex", gap: 10, alignItems: "flex-start", cursor: disabled ? "default" : "pointer" }}>
        <input type="checkbox" checked={checked} disabled={disabled} onChange={e => onCheck(e.target.checked)} style={{ marginTop: 4, flexShrink: 0 }} />
        <span style={{ flex: 1, minWidth: 0 }}>
          <span style={{ display: "block", fontFamily: MONO, fontSize: 12, fontWeight: 600, wordBreak: "break-all" }}>{sqlFileName(f.path)}</span>
          <span style={{ display: "flex", flexWrap: "wrap", gap: "2px 10px", alignItems: "center", fontSize: 11, color: C.sub }}>
            {f.addedAt && <span>{day(f.addedAt)} に追加{f.pull ? `（#${f.pull}）` : ""}</span>}
            {info && <span style={{ color: bad ? C.red : undefined }}>{info}</span>}
            {r?.changed && <Chip tone="amber">実行したあとに、中身が変わっています</Chip>}
            {used && !f.inScope && <Chip tone="gray">今は {f.branches.join("・")} だけにあります</Chip>}
          </span>
        </span>
      </label>
      {bad && r?.error && <p style={{ margin: "4px 0 0 23px", fontSize: 11.5, color: C.red, wordBreak: "break-word", whiteSpace: "pre-wrap" }}>{r.error}</p>}
      {r?.state === "unknown" && !checked && (
        <div style={{ margin: "4px 0 0 23px" }}>
          <SmallBtn onClick={() => onReset(!isReset)} disabled={disabled}>{isReset ? "戻すのをやめる" : "「まだ流していない」に戻す"}</SmallBtn>
          {isReset && <span style={{ marginLeft: 8, fontSize: 11.5 }}>保存すると、次に自動で流れます</span>}
        </div>
      )}
    </div>
  );
}

/** 読み込み中。説明の文・絞り込みの欄・一覧の枠を、読み終わったあとと同じ並びで出す（KAIZEN202612-063） */
function LoadingSkeleton() {
  const bar = (width: number | string, height: number, radius = 5) => <div className="skeleton-shimmer" style={{ width, height, borderRadius: radius, flexShrink: 0 }} />;
  return (
    <div data-sql-loading="" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      <InlineLoading label="GitHub から SQL のファイルを読み込んでいます" />
      <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "4px 0" }}>{bar("94%", 12)}{bar("70%", 12)}</div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
        <div style={{ flex: "1 1 200px", minWidth: 0 }}>{bar("100%", 38, 10)}</div>
        <div style={{ display: "flex", gap: 4 }}>{bar(64, 28, 7)}{bar(76, 28, 7)}{bar(58, 28, 7)}</div>
      </div>
      <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 120 }}>{bar(180, 11)}</div>{bar(150, 26, 7)}{bar(132, 26, 7)}
      </div>
      <div style={{ maxHeight: "min(420px, 42vh)", overflow: "hidden" }}>
        <MemberListSkeleton framed rows={7} rowPadding="8px 12px" boxSize={13} gap={10} lineHeight={36} />
      </div>
      {bar(280, 11)}
    </div>
  );
}
