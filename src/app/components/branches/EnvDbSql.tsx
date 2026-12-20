// 環境がつなぐ DB を変えるときに、変えた先の DB に入っていない SQL を見せ、流してから切り替える（KAIZEN202612-054-4）。
//
// 比べるのは Dev Ticket の「SQL の実行の記録」で、DB の中身ではない。
// チェックは毎回オフから始める。オフのとき・差を確かめられないときは、切り替えは今までと同じ動きになる。
import { useEffect, useState, type ReactNode } from "react";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { fetchSqlDiff, runSqlDiffFile, type FlowEnvDb, type SqlDiff } from "@/app/lib/githubFlow";
import { runSqlFiles, SQL_MARK_NOTE, SqlFileList, SqlTickets, type SqlStage } from "./MergeSql";
import { C, LinkBtn, MONO, Notice, radioLabel } from "./parts";
import { sqlFileName } from "./SqlDoneDialog";

const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";

export interface EnvDbSql {
  /** 差の一覧とチェック。出すものが無ければ null */
  section: ReactNode;
  /** チェックが入っていて、SQL を流してから切り替える */
  on: boolean;
  /** 流している様子・流した結果 */
  stage: SqlStage | null;
  /** 読み直してから流す。画面で見せたものと違えば、流さずに例外を投げる。全部流れたら true */
  run: (confirmProduction: boolean, onStart: () => void) => Promise<boolean>;
  /** 結果を消して、差を読み直す */
  reset: () => void;
}

/** targetId … 変えた先（空なら Vercel の設定のまま）。active … 差を調べるか（同じ DB のまま・切り替えの途中は調べない） */
export function useEnvDbSql({ projectId, repo, branch, targetId, db, active, disabled }: {
  projectId: string; repo: string; branch: string; targetId: string; db: FlowEnvDb | undefined; active: boolean; disabled: boolean;
}): EnvDbSql {
  const [loaded, setLoaded] = useState<{ key: string; diff: SqlDiff | null; error: string | null } | null>(null);
  const [checked, setChecked] = useState(false);
  const [stage, setStage] = useState<SqlStage | null>(null);
  const [round, setRound] = useState(0);
  const key = `${branch}/${targetId}/${round}`;

  useEffect(() => {
    setChecked(false);
    setLoaded(null);
    if (!active) return;
    let alive = true;
    fetchSqlDiff({ projectId, repo, branch, targetId })
      .then(r => { if (alive) setLoaded({ key, diff: r.diff, error: null }); })
      .catch(e => { if (alive) setLoaded({ key, diff: null, error: messageOf(e) }); });
    return () => { alive = false; };
  }, [projectId, repo, branch, targetId, active, key]);

  const now = active && loaded?.key === key ? loaded : null;
  const diff = now?.diff ?? null;
  const usable = !!diff && !diff.reason && diff.files.length > 0 && diff.files.every(f => !f.stop);

  const run = async (confirmProduction: boolean, onStart: () => void) => {
    const shown = diff!;
    const latest = (await fetchSqlDiff({ projectId, repo, branch, targetId })).diff;
    if (!latest || latest.reason || latest.before?.id !== shown.before?.id
      || latest.files.some(f => f.stop || !shown.files.some(s => s.path === f.path && s.hash === f.hash))) {
      setLoaded({ key, diff: latest, error: null });
      setChecked(false);
      throw new Error("画面を開いたあとに、SQL の差が変わりました。SQL は流していません。つなぐ DB も変えていません。一覧を新しくしたので、確かめてから、もう一度押してください。");
    }
    let s: SqlStage = { base: branch, target: latest.after!.name, state: "running", total: latest.files.length, ran: [], current: null, error: null };
    const set = (patch: Partial<SqlStage>) => { s = { ...s, ...patch }; setStage(s); };
    set({});
    onStart();
    return runSqlFiles(latest.files, f => runSqlDiffFile({
      projectId, repo, branch, targetId, fromId: latest.before?.id ?? "", path: f.path, hash: f.hash, confirmProduction,
    }), set, "選び直す");
  };

  return {
    on: usable && checked, stage, run,
    reset: () => { setStage(null); setRound(n => n + 1); },
    section: !active ? null : !now ? <InlineLoading label="SQL の差を調べています" />
      : now.error ? <Notice tone="amber">SQL の差を調べられませんでした。切り替えは、今までどおりできます。{now.error} <LinkBtn onClick={() => setRound(n => n + 1)}>もう一度調べる</LinkBtn></Notice>
        : diff ? <DiffBox projectId={projectId} repo={repo} diff={diff} db={db} usable={usable} checked={usable && checked} disabled={disabled} onCheck={setChecked} /> : null,
  };
}

const note = { fontSize: 11.5, color: C.sub };

function DiffBox({ projectId, repo, diff, db, usable, checked, disabled, onCheck }: {
  projectId: string; repo: string; diff: SqlDiff; db: FlowEnvDb | undefined; usable: boolean; checked: boolean; disabled: boolean; onCheck: (v: boolean) => void;
}) {
  const { branch, before, after, files, outside, reason } = diff;
  const total = files.length + outside.length;
  const stopAt = files.findIndex(f => f.stop);
  return (
    <section data-sql-diff={branch} aria-label="SQL の差" style={{ border: `1px solid ${C.line}`, borderRadius: 10, padding: "12px 14px", display: "flex", flexDirection: "column", gap: 9, fontSize: 12.5, color: C.text, lineHeight: 1.7 }}>
      {reason ? <p style={{ color: C.amber }}><b>SQL の差を確かめられません。</b>{reason}切り替えは、今までどおりできます。</p> : <>
        <p style={{ fontWeight: 600, wordBreak: "break-word" }}>
          {!total ? "SQL の差はありません"
            : before ? `「${after!.name}」には、「${before.name}」に入っている SQL が ${total}本 入っていません`
              : `「${after!.name}」には、${branch} のブランチにある SQL が ${total}本 入っていません`}
        </p>
        {!before && (
          <p data-sql-diff-unknown="" style={{ fontSize: 12, color: C.amber }}>
            {db?.state === "failed" ? "前回の切り替えに失敗したままで" : db?.stale ? "登録した値が、切り替えたあとに変わっていて" : "今は「Vercel の設定のまま」で"}
            、変える前の DB が分かりません。代わりに、{branch} のブランチにある SQL のファイルと比べています。
          </p>
        )}
        {files.length > 0 && <SqlFileList projectId={projectId} repo={repo} files={files} stopAt={-1} nameOnly />}
        {files.length > 0 && <p style={note}>{SQL_MARK_NOTE}</p>}
        {outside.length > 0 && (
          <div data-sql-outside="">
            <p style={{ fontSize: 12, color: C.amber, marginBottom: 6 }}>次の {outside.length}本は、{branch} のブランチにファイルが無いので、流せません。</p>
            <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, maxHeight: 180, overflowY: "auto" }}>
              {outside.map((f, i) => (
                <div key={f.path} data-sql-outside-file={sqlFileName(f.path)} style={{ borderTop: i ? `1px solid ${C.line}` : undefined, padding: "8px 11px" }}>
                  <p style={{ fontFamily: MONO, fontSize: 12, fontWeight: 600, wordBreak: "break-all" }}>{sqlFileName(f.path)}</p>
                  <SqlTickets f={f} nameOnly />
                </div>
              ))}
            </div>
          </div>
        )}
        <p style={note}>
          比べているのは、Dev Ticket の「SQL の実行の記録」です。DB の中身そのものではありません。手で直接流した SQL は、下の接続先の「実行済みの SQL」で印を付けるまで、「入っていない」と出ます。
        </p>
        {files.length > 0 && (
          <label style={{ ...radioLabel, display: "flex", width: "fit-content", alignItems: "flex-start", gap: 7, fontSize: 13, fontWeight: 600, opacity: usable ? 1 : 0.5, cursor: usable ? "pointer" : "not-allowed" }}>
            <input type="checkbox" checked={checked} disabled={!usable || disabled} onChange={e => onCheck(e.target.checked)} style={{ marginTop: 4, accentColor: C.green }} />
            <span>この {files.length}本を「{after!.name}」に流してから切り替える</span>
          </label>
        )}
        {stopAt >= 0 && (
          <p style={{ fontSize: 12, color: C.amber }}>{sqlFileName(files[stopAt].path)} は自動では流せないので、SQL を流してから切り替えることはできません。手で実行して「実行済み」の印を付けると、使えます。</p>
        )}
        {checked && after!.isProduction && (
          <div role="alert"><Notice tone="red"><b>本番の DB に SQL を流します。本番のデータが変わります。</b>流した SQL は、取り消せません。</Notice></div>
        )}
        {checked && <p style={{ fontSize: 12, color: "#6B6458" }}>上から順に流します。全部成功したら切り替えます。1本でも失敗したら、そこで止めて、切り替えません（成功した分は、流れたままです）。</p>}
      </>}
    </section>
  );
}
