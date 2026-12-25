// AIで実装のモーダルの「マージ」の下に出す「SQLも自動で実行する」（KAIZEN202612-054-3）。
//
// 実行先は、入れ先の環境が今見ている DB。コピーしたあとに設定を変えても、API が呼ばれたときの DB に流れる
// （本番の DB かどうかが変わっていたら、API が流さずに止める）。
// 環境ではないブランチ・SQL を流す DB を選んでいない環境では何も出さず、手順書も今までと同じ。
// チェックは、環境の「マージのときに SQL を自動で流す」がオンならオンから始める（KAIZEN202612-060）。
import { useEffect, useState, type ReactNode } from "react";
import { HelpPopover } from "@/app/components/shared/HelpPopover";
import { fetchSqlPlans, type SqlPlan } from "@/app/lib/githubFlow";
import type { ImplementSql } from "@/app/lib/apiImplementPrompt";
import { C, LinkBtn, LoadingField, Notice, radioLabel, useFieldHeight } from "./parts";

/** base … 入れ先のブランチ。enabled … 「マージ」を選んでいるか。外したら、チェックもオフに戻る */
export function useAiSql({ projectId, repo, base, enabled }: { projectId: string; repo: string | null; base: string | null; enabled: boolean }) {
  const key = enabled && projectId && repo && base ? `${repo}|${base}` : "";
  const [loaded, setLoaded] = useState<{ key: string; plan: SqlPlan | null; error: string | null } | null>(null);
  const [on, setOn] = useState(false);
  const [round, setRound] = useState(0);

  useEffect(() => {
    setOn(false);
    if (!key) { setLoaded(null); return; }
    let alive = true;
    fetchSqlPlans({ projectId, repo: repo!, items: [{ base: base! }] })
      .then(r => {
        if (!alive) return;
        const plan = r.plans[0] ?? null;
        setLoaded({ key, plan, error: null });
        if (plan?.auto === true && !plan.reason) setOn(true);
      })
      .catch(e => { if (alive) setLoaded({ key, plan: null, error: (e as Error)?.message || "読み込めませんでした。" }); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId, key, round]);

  const now = key && loaded?.key === key ? loaded : null;
  const plan = now?.plan ?? null;
  const checked = on && !!plan && !plan.reason;
  const sql: ImplementSql | null = checked ? { database: plan!.target!.name, productionDb: plan!.sqlFirst } : null;
  return { loading: !!key && !now, error: now?.error ?? null, plan, checked, setOn, reload: () => { setLoaded(null); setRound(n => n + 1); }, sql, key };
}
export type AiSqlState = ReturnType<typeof useAiSql>;

/** 欄の高さを覚えるキー（リポジトリごと）。入れ先を読み込んでいる間に、同じ高さで場所を取るのにも使う */
export const aiSqlHeightKey = (repo: string) => `ai-sql|${repo}`;

/**
 * 「AIで実装」のモーダルの右の列に出す形（KAIZEN202612-065）。
 * チェックと、危ないときの1行だけを並べ、説明の文は「？」に移す。
 * note … 「？」の中の先頭に出す、どこへマージするかの説明（FlowMergeNote）
 */
export function AiSqlOptionCompact({ s, note }: { s: AiSqlState; note?: ReactNode }) {
  const { plan } = s;
  const box = useFieldHeight(s.key ? `${aiSqlHeightKey(s.key.slice(0, s.key.lastIndexOf("|")))}|compact` : null, !!plan);
  if (s.loading) return <LoadingField label="SQL の実行先を調べています" height={box.height(24)} />;
  if (s.error) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5, color: C.amber, lineHeight: 1.6 }}>
        <span>SQL の実行先を調べられませんでした</span>
        <HelpPopover title="SQL の実行先を調べられませんでした">
          {note}
          <p style={{ marginTop: note ? 6 : 0 }}>{s.error}</p>
          <p style={{ marginTop: 6 }}>このままコピーすると、SQL は自動では流れません。</p>
        </HelpPopover>
        <LinkBtn onClick={s.reload}>もう一度調べる</LinkBtn>
      </div>
    );
  }
  if (!plan) return null;
  const usable = !plan.reason;
  return (
    <div data-ai-sql="" ref={box.ref} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
        <label style={{ ...radioLabel, alignItems: "center", gap: 8, fontSize: 12, fontWeight: 700, color: C.text, opacity: usable ? 1 : 0.55, cursor: usable ? "pointer" : "not-allowed" }}>
          <input type="checkbox" checked={s.checked} disabled={!usable} onChange={e => s.setOn(e.target.checked)}
            style={{ width: 15, height: 15, flexShrink: 0, accentColor: C.green, cursor: usable ? "pointer" : "not-allowed" }} />
          <span>SQLも自動で実行する{plan.target && `（実行先：${plan.target.name}）`}</span>
        </label>
        <HelpPopover title="SQLも自動で実行する">
          {note}
          {plan.reason
            ? <p data-ai-sql-reason={plan.reason.code} style={{ marginTop: note ? 6 : 0, color: C.amber }}>{plan.reason.text}</p>
            : (
              <p style={{ marginTop: note ? 6 : 0 }}>
                {plan.sqlFirst ? "SQL を全部流せたときだけマージします。正しい SQL でなかったときは、流さずに止まり、起票者へコメントで知らせます。" : "マージしたあとに、AI が Dev Ticket の API を呼んで流します。"}
                流すのは Dev Ticket で、AI に接続文字列は渡しません。
              </p>
            )}
          {s.checked && plan.files.length > 0 && <p style={{ marginTop: 6 }}>{plan.base} に入っていて、まだ流していない SQL が {plan.files.length}本あります。これも一緒に流れます。</p>}
          {s.checked && plan.sqlFirst && (
            <p style={{ marginTop: 6, color: C.red }}><b>本番のデータが変わります。</b>{!plan.isProd && `${plan.base} は、本番の DB を見ています。`}SQL はこれから作られるので、中身を見る前に実行されます。</p>
          )}
        </HelpPopover>
      </div>
      {plan.reason && <p style={{ fontSize: 11, color: C.amber, lineHeight: 1.6 }}>使えません（理由は「？」）</p>}
      {s.checked && plan.sqlFirst && (
        <p role="alert" style={{ fontSize: 11.5, fontWeight: 700, color: C.red, lineHeight: 1.6 }}>⚠ 本番のデータが変わります（詳しくは「？」）</p>
      )}
    </div>
  );
}

export function AiSqlOption({ s }: { s: AiSqlState }) {
  const { plan } = s;
  // 調べている間は、前に調べ終わったときと同じ高さのスケルトンで場所を取る（KAIZEN202612-065）
  const box = useFieldHeight(s.key ? aiSqlHeightKey(s.key.slice(0, s.key.lastIndexOf("|"))) : null, !!plan);
  if (s.loading) return <LoadingField label="SQL の実行先を調べています" height={box.height(64)} />;
  if (s.error) {
    return <p style={{ fontSize: 11, color: C.amber, lineHeight: 1.7 }}>SQL の実行先を調べられませんでした（{s.error}）。このままコピーすると、SQL は自動では流れません。 <LinkBtn onClick={s.reload}>もう一度調べる</LinkBtn></p>;
  }
  if (!plan) return null;
  const usable = !plan.reason;
  return (
    <div data-ai-sql="" ref={box.ref} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <label style={{ ...radioLabel, display: "flex", width: "fit-content", alignItems: "flex-start", gap: 8, fontSize: 12.5, fontWeight: 700, color: C.text, opacity: usable ? 1 : 0.55, cursor: usable ? "pointer" : "not-allowed" }}>
        <input type="checkbox" checked={s.checked} disabled={!usable} onChange={e => s.setOn(e.target.checked)}
          style={{ width: 15, height: 15, marginTop: 3, flexShrink: 0, accentColor: C.green, cursor: usable ? "pointer" : "not-allowed" }} />
        <span>SQLも自動で実行する{plan.target && `（実行先：${plan.target.name}）`}</span>
      </label>
      {plan.reason
        ? <p data-ai-sql-reason={plan.reason.code} style={{ fontSize: 11, color: C.amber, lineHeight: 1.7 }}>{plan.reason.text}</p>
        : (
          <p style={{ fontSize: 11, color: "#9E9690", lineHeight: 1.65 }}>
            {plan.sqlFirst ? "SQL を全部流せたときだけマージします。正しい SQL でなかったときは、流さずに止まり、起票者へコメントで知らせます。" : "マージしたあとに、AI が Dev Ticket の API を呼んで流します。"}
            流すのは Dev Ticket で、AI に接続文字列は渡しません。
          </p>
        )}
      {s.checked && plan.files.length > 0 && <p style={{ fontSize: 11, color: "#9E9690", lineHeight: 1.65 }}>{plan.base} に入っていて、まだ流していない SQL が {plan.files.length}本あります。これも一緒に流れます。</p>}
      {s.checked && plan.sqlFirst && (
        <div role="alert"><Notice tone="red"><b>本番のデータが変わります。</b>{!plan.isProd && `${plan.base} は、本番の DB を見ています。`}SQL はこれから作られるので、中身を見る前に実行されます。</Notice></div>
      )}
    </div>
  );
}
