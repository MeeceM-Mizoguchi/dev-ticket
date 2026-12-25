// KAIZEN202612-085 AI の更新の案を反映するときに、案が変える項目をほかの人が別の値に変えていた（ぶつかった）項目を出すダイアログ。
//
// 項目ごとに「案を作ったときの値／今の値／案の値」を並べ、押した人が「案の値にする／今の値を残す」を選んでから反映する。
// 行や親の行が消されていて案を反映できない項目は、選べない（反映しない）ことだけを出す。
// すべての選べる項目を選ぶまで、反映のボタンは押せない。選んだ内容は呼んだ側（WbsProposalPanel）が持つ。
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import type { WbsStatus } from "@/app/types";
import { wbsDiffDateText } from "@/app/lib/wbsDiff";
import type { WbsConflictResolutions, WbsProposalConflict } from "@/app/lib/wbsService";

const FIELD_LABEL: Record<string, string> = {
  name: "項目名", assignee: "担当者", start_date: "開始日", end_date: "終了日", progress: "進捗率",
  status_id: "ステータス", note: "備考", position: "場所（親の行・並び順）", insert: "行の追加", row: "行の変更", log: "ログ",
};

/** 選べない項目（行・親の行が消されている）の説明 */
function lockedText(c: WbsProposalConflict): string {
  if (c.field === "insert") return "親の行が消されているため、この行は追加しません";
  if (c.field === "position") return "移す先の親の行が消されているため、並べ替えはしません";
  if (c.field === "log") return "この行は消されているため、ログは書き込みません";
  return "この行は消されているため、案の変更は反映しません";
}

const cellStyle = { padding: "8px 10px", fontSize: 12, color: "#1A1714", borderTop: "1px solid rgba(26,23,20,0.08)", verticalAlign: "top" as const, lineHeight: 1.6 };
const headStyle = { padding: "6px 10px", fontSize: 11, fontWeight: 700, color: "#6B6458", textAlign: "left" as const, background: "#F8F9FB", whiteSpace: "nowrap" as const };

export function WbsConflictDialog({ conflicts, statuses, rowName, choices, onChoose, onSubmit, onClose, busy }: {
  conflicts: WbsProposalConflict[];
  statuses: WbsStatus[];
  /** 行の id → 項目名（並べ替えの親の行の名前を出すため） */
  rowName: (id: string) => string;
  choices: WbsConflictResolutions;
  onChoose: (c: WbsProposalConflict, choice: "proposal" | "current") => void;
  onSubmit: () => void;
  onClose: () => void;
  busy: boolean;
}) {
  const valueText = (field: string, v: string | null): string => {
    if (field === "position") return v ? `親：${rowName(v) || "(名前なし)"}` : "親なし（大項目）";
    if (v === null || v === "") return "（空）";
    if (field === "start_date" || field === "end_date") return wbsDiffDateText(v.slice(0, 10));
    if (field === "progress") return `${Number(v)}%`;
    if (field === "status_id") return statuses.find(s => s.id.toLowerCase() === v.toLowerCase())?.name ?? "（WBS に無いステータス）";
    return v;
  };
  const left = conflicts.filter(c => c.choosable && !choices[c.key]).length;

  return (
    <DialogShell title="ぶつかった項目があります" size="xl" minHeight={0} busy={busy} onClose={onClose}
      footer={<>
        <BtnSecondary onClick={onClose}>キャンセル</BtnSecondary>
        <span title={left > 0 ? `まだ選んでいない項目が ${left} 件あります` : undefined} style={{ display: "inline-flex" }}>
          <BtnPrimary onClick={onSubmit} disabled={left > 0} loading={busy}>選んだ内容で反映</BtnPrimary>
        </span>
      </>}>
      <p style={{ fontSize: 13, color: "#1A1714", lineHeight: 1.7 }}>
        案を作ったあとに、案が変える項目をほかの人が別の値に変えていました。項目ごとに、どちらの値にするかを選んでください。
        ここに出ていない項目は、案のとおりに反映します（WBS はまだ変えていません）。
      </p>
      <div style={{ border: "1px solid rgba(26,23,20,0.12)", borderRadius: 8, overflowX: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }}>
          <thead>
            <tr>
              <th style={headStyle}>行</th>
              <th style={headStyle}>項目</th>
              <th style={headStyle}>案を作ったときの値</th>
              <th style={headStyle}>今の値</th>
              <th style={headStyle}>案の値</th>
              <th style={headStyle}>どちらにするか</th>
            </tr>
          </thead>
          <tbody>
            {conflicts.map(c => {
              const chosen = choices[c.key]?.choice;
              // 並べ替えで親が同じときは、並び順だけが違う
              const sameParent = c.field === "position" && c.kind === "value" && (c.base ?? "") === (c.current ?? "") && (c.current ?? "") === (c.proposed ?? "");
              return (
                <tr key={c.key}>
                  <td style={{ ...cellStyle, fontWeight: 600, minWidth: 140 }}>{c.name || "(名前なし)"}</td>
                  <td style={{ ...cellStyle, whiteSpace: "nowrap" }}>{FIELD_LABEL[c.field] ?? c.field}</td>
                  {c.choosable ? (
                    <>
                      <td style={{ ...cellStyle, color: "#6B6458", maxWidth: 220, wordBreak: "break-word" }}>{valueText(c.field, c.base)}</td>
                      <td style={{ ...cellStyle, maxWidth: 220, wordBreak: "break-word", fontWeight: 600 }}>
                        {valueText(c.field, c.current)}
                        {sameParent && <div style={{ fontSize: 11, color: "#6B6458", fontWeight: 400 }}>同じ親の中で、並び順が変わっています</div>}
                      </td>
                      <td style={{ ...cellStyle, maxWidth: 220, wordBreak: "break-word", color: "#7C3AED", fontWeight: 600 }}>{valueText(c.field, c.proposed)}</td>
                      <td style={{ ...cellStyle, whiteSpace: "nowrap" }}>
                        <div role="radiogroup" aria-label={`${c.name}の${FIELD_LABEL[c.field] ?? c.field}`} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          {([["proposal", "案の値にする"], ["current", "今の値を残す"]] as const).map(([v, label]) => (
                            <label key={v} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, cursor: busy ? "default" : "pointer" }}>
                              <input type="radio" name={`conflict-${c.key}`} checked={chosen === v} disabled={busy}
                                onChange={() => onChoose(c, v)} />
                              {label}
                            </label>
                          ))}
                        </div>
                      </td>
                    </>
                  ) : (
                    <td colSpan={4} style={{ ...cellStyle, color: "#B91C1C" }}>{lockedText(c)}</td>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: 11, color: "#6B6458", lineHeight: 1.7 }}>
        反映するときに、もう一度今の値と比べます。選んだあとにまた値が変わっていたら、その項目をもう一度選んでもらいます。
        反映の前の状態は、今までどおりバックアップに残ります。
      </p>
    </DialogShell>
  );
}
