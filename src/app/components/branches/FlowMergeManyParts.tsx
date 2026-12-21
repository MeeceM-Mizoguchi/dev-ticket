// まとめてマージ（KAIZEN202612-055）の、確認モーダルの中に出す一覧。実行の本体は flowMergeMany.ts。
import type { CSSProperties } from "react";
import { C, Chip, MONO, Notice, SmallBtn, radioLabel } from "./parts";
import { isIn, type ManyLink, type ManyPart } from "./flowMergeMany";

const box: CSSProperties = { border: `1px solid ${C.line}`, borderRadius: 10, maxHeight: 300, overflowY: "auto", fontSize: 12.5, color: C.text, lineHeight: 1.7 };
const rowStyle = (i: number): CSSProperties => ({ display: "flex", gap: 10, padding: "8px 12px", borderTop: i ? `1px solid ${C.line}` : undefined });
const name = (t: string) => <code style={{ fontFamily: MONO, fontWeight: 600, wordBreak: "break-all" }}>{t}</code>;

/** 入れる順番の番号付きの一覧。まとめのブランチを使うときだけ、入れ先も出す */
export function ManyOrder({ links, via, viaMore, wbsOf }: { links: ManyLink[]; via: string; wbsOf: (branch: string) => string[];
  /** まとめのブランチに、前に入れたものがある */
  viaMore: boolean }) {
  return (
    <div data-many-order="" style={box}>
      {links.map((l, i) => {
        const inner = links.filter(x => x.into === l.from).length;
        return (
          <div key={`${l.from}\n${l.into}`} style={rowStyle(i)}>
            <span style={{ width: 20, flexShrink: 0, textAlign: "right", color: C.sub }}>{i + 1}.</span>
            <div style={{ minWidth: 0 }}>
              <div>{name(l.from)}{via && <> → {name(l.into)}</>}</div>
              <div style={{ fontSize: 11.5, color: C.sub, wordBreak: "break-word" }}>{inner ? `上の ${inner}本をまとめたもの${viaMore ? "（前に入れた分も一緒に入ります）" : ""}` : `入るチケット：${wbsOf(l.from).join("・") || "—"}`}</div>
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** まだ PR の無いチケットの注意。ブランチごとに出し、一緒に進めるかもブランチごとに選ぶ */
export function ManyUnfinished({ parts, finish, onFinish }: { parts: ManyPart[]; finish: string[]; onFinish: (branch: string, on: boolean) => void }) {
  const list = parts.filter(p => p.unfinished.length);
  if (!list.length) return null;
  return (
    <div>
      {list.map(p => (
        <Notice key={p.name} tone="amber">
          {name(p.name)}：{p.unfinished.join("・")} は、まだ PR を作っていません（実装中かもしれません）。ブランチに push 済みの変更は、一緒に入ります。
          {p.allUnfinished
            ? " マージすると、実装し終えたものとして進みます。"
            : (
              <label style={{ ...radioLabel, display: "flex", width: "fit-content", marginTop: 6 }}>
                <input type="checkbox" checked={finish.includes(p.name)} onChange={e => onFinish(p.name, e.target.checked)} style={{ accentColor: C.green }} />
                実装し終えているので、このチケットも一緒に進める
              </label>
            )}
        </Notice>
      ))}
    </div>
  );
}

/** 止まったときの、ブランチごとの「マージ済み・止まった・まだ」 */
export function ManyStatus({ links, via, busy, fixingNumber = null, onFix }: {
  links: ManyLink[]; via: boolean; busy: boolean;
  /** KAIZEN202612-069 いま［AI で直す］を待っている PR 番号。そのボタンにぐるぐるを出す */
  fixingNumber?: number | null;
  onFix: (l: ManyLink) => void;
}) {
  return (
    <div data-many-status="" style={box}>
      {links.map((l, i) => (
        <div key={`${l.from}\n${l.into}`} style={{ ...rowStyle(i), alignItems: "flex-start", background: l.stop ? C.redBg : undefined }}>
          <span style={{ width: 92, flexShrink: 0 }}>
            {l.state === "inside" ? <Chip tone="gray">もう入っていた</Chip> : isIn(l) ? <Chip tone="green">マージ済み</Chip> : l.stop ? <Chip tone="amber">止まった</Chip> : <Chip tone="gray">まだ</Chip>}
          </span>
          <div style={{ flex: 1, minWidth: 0 }}>
            <div>
              {name(l.from)}{via && <> → {name(l.into)}</>}
              {l.number && l.url && <a href={l.url} target="_blank" rel="noreferrer" style={{ marginLeft: 8, fontSize: 11.5, color: C.blue, textDecoration: "underline" }}>PR #{l.number}</a>}
            </div>
            {l.stop && <p style={{ fontSize: 12, color: C.red, wordBreak: "break-word" }}>{l.stop.text}</p>}
          </div>
          {l.stop?.fix && l.number && <SmallBtn onClick={() => onFix(l)} disabled={busy} loading={fixingNumber === l.number}>AI で直す</SmallBtn>}
        </div>
      ))}
    </div>
  );
}
