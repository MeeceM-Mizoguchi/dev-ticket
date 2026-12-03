// KAIZEN202612-006 比べる画面の「PDFで保存」。印刷するあいだだけ、body の直下に印刷用の表を置く。
//
// 画面の表はスクロールする枠の中にあるため、ブラウザの印刷では枠の高さで切れる。そこで印刷のあいだだけ
// 全部の行を持つ table を body の直下に出し、@media print でほかの画面（左メニュー・上の帯・ボタン）を隠す。
//   ・用紙は A4 横。thead はページが変わるたびにブラウザがもう一度出す
//   ・PDF の名前のため、印刷のあいだだけ document.title を変える
//   ・印刷の画面を閉じたら（afterprint）片付けて、呼び出し側へ知らせる
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { WBS_COLORS } from "@/app/components/wbs/wbsStyles";
import { WBS_LEVEL_LABELS } from "@/app/lib/wbsService";
import { wbsDiffCellText, type WbsDiffEdits, type WbsDiffField, type WbsDiffRow } from "@/app/lib/wbsDiff";

const PRINT_ID = "wbs-diff-print";

const COLUMNS: { field: WbsDiffField | "no"; label: string; width: string }[] = [
  { field: "no", label: "No", width: "4%" },
  { field: "name", label: "項目名", width: "21%" },
  { field: "assignee", label: "担当者", width: "9%" },
  { field: "startDate", label: "開始日", width: "8%" },
  { field: "endDate", label: "終了日", width: "8%" },
  { field: "progress", label: "進捗率", width: "6%" },
  { field: "status", label: "ステータス", width: "9%" },
  { field: "tickets", label: "チケット", width: "12%" },
  { field: "note", label: "備考", width: "23%" },
];

/** 直した項目（WbsDiffEdits のキー）→ 表の項目 */
const MARK_FIELD: Record<string, WbsDiffField> = {
  name: "name", assignee: "assignee", startDate: "startDate", endDate: "endDate", progress: "progress", statusId: "status", note: "note",
};

const CSS = `
@media screen { #${PRINT_ID} { display: none !important; } }
@media print {
  @page { size: A4 landscape; margin: 10mm; }
  html, body { height: auto !important; overflow: visible !important; background: #FFFFFF !important; }
  body > *:not(#${PRINT_ID}) { display: none !important; }
  #${PRINT_ID} { display: block; color: ${WBS_COLORS.text}; font-size: 9pt; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
  #${PRINT_ID} h1 { font-size: 14pt; margin: 0 0 4px; }
  #${PRINT_ID} .meta { margin: 0; font-size: 8.5pt; color: #4B4640; line-height: 1.6; }
  #${PRINT_ID} .warn { margin: 6px 0 0; padding: 4px 8px; background: #FFFBEB; border: 1px solid #FDE68A; font-size: 8.5pt; color: #92400E; }
  #${PRINT_ID} table { width: 100%; margin-top: 8px; border-collapse: collapse; table-layout: fixed; }
  #${PRINT_ID} thead { display: table-header-group; }
  #${PRINT_ID} tr { break-inside: avoid; page-break-inside: avoid; }
  #${PRINT_ID} th { background: ${WBS_COLORS.headBg}; color: #FFFFFF; font-weight: 700; text-align: left; }
  #${PRINT_ID} th, #${PRINT_ID} td { border: 1px solid #CBD2DC; padding: 3px 5px; vertical-align: top; word-break: break-all; white-space: pre-wrap; }
  #${PRINT_ID} .old { color: #9E9690; text-decoration: line-through; }
  #${PRINT_ID} .new { background: #EDE9FE; color: #5B21B6; font-weight: 700; padding: 0 3px; }
  #${PRINT_ID} .tag { display: inline-block; font-size: 7.5pt; font-weight: 700; padding: 0 4px; margin-right: 3px; border-radius: 6px; }
}
`;

function stampText(d: Date): string {
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function WbsDiffPrint({ docTitle, heading, lines, counts, warnings, rows, marks, onDone }: {
  /** PDF の名前（印刷のあいだだけ document.title にする） */
  docTitle: string;
  heading: string;
  /** 見出しの下に出す行（受け取った日時・送った人など） */
  lines: string[];
  counts: { changed: number; added: number };
  warnings: string[];
  /** 画面と同じ状態（「変わる行だけ表示」）の行 */
  rows: { row: WbsDiffRow; context: boolean }[];
  /** 直した値（「手で修正」の印） */
  marks?: WbsDiffEdits;
  onDone: () => void;
}) {
  useEffect(() => {
    const prevTitle = document.title;
    document.title = docTitle;
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener("afterprint", finish);
      document.title = prevTitle;
      onDone();
    };
    window.addEventListener("afterprint", finish);
    // 表を body に置いてから印刷の画面を開く
    const timer = window.setTimeout(() => window.print(), 50);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("afterprint", finish);
      document.title = prevTitle;
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const printedAt = stampText(new Date());
  return createPortal(
    <div id={PRINT_ID}>
      <style>{CSS}</style>
      <h1>{heading}</h1>
      {lines.filter(Boolean).map((l, i) => <p key={i} className="meta">{l}</p>)}
      <p className="meta">印刷した日時：{printedAt}</p>
      <p className="meta">変わる行 {counts.changed}・追加 {counts.added}・注意 {warnings.length}</p>
      {warnings.length > 0 && (
        <div className="warn">{warnings.map((w, i) => <div key={i}>⚠ {w}</div>)}</div>
      )}
      <table>
        <colgroup>{COLUMNS.map(c => <col key={c.field} style={{ width: c.width }} />)}</colgroup>
        <thead>
          <tr>{COLUMNS.map(c => <th key={c.field}>{c.label}</th>)}</tr>
        </thead>
        <tbody>
          {rows.length === 0 ? (
            <tr><td colSpan={COLUMNS.length} style={{ textAlign: "center", color: "#A09790" }}>表示する行がありません</td></tr>
          ) : rows.map(({ row, context }) => (
            <PrintRow key={row.id} row={row} context={context} marked={marks?.[row.id]} />
          ))}
        </tbody>
      </table>
    </div>,
    document.body,
  );
}

function PrintRow({ row, context, marked }: { row: WbsDiffRow; context: boolean; marked?: object }) {
  const isAdded = row.kind === "added";
  const markedFields = new Set(Object.keys(marked ?? {}).map(k => MARK_FIELD[k]).filter(Boolean));
  const levelLabel = WBS_LEVEL_LABELS[Math.min(Math.max(row.level, 1), 3) - 1];
  const style = { background: isAdded ? "#F0FDF4" : "#FFFFFF", color: context ? "#A5B2BF" : undefined };
  return (
    <tr style={style}>
      <td>{row.no}</td>
      {COLUMNS.slice(1).map(c => {
        const f = c.field as WbsDiffField;
        if (!row.isLeaf && f !== "name") return <td key={f} />;
        const cell = row.cells[f];
        const before = wbsDiffCellText(f, cell.before);
        const after = wbsDiffCellText(f, cell.after);
        return (
          <td key={f} style={f === "name" ? { paddingLeft: 5 + (row.level - 1) * 10, fontWeight: row.isLeaf ? 400 : 700 } : undefined}>
            {f === "name" && isAdded && <span className="tag" style={{ background: "#DCFCE7", color: "#16A34A" }}>追加・{levelLabel}</span>}
            {f === "name" && row.moved && <span className="tag" style={{ background: "#EDE9FE", color: "#7C3AED" }}>並べ替え</span>}
            {cell.changed ? (
              <><span className="old">{before || "（空）"}</span> → <span className="new">{after || "（空）"}</span></>
            ) : (f === "name" ? (after || "(名前なし)") : after)}
            {markedFields.has(f) && <span className="tag" style={{ background: "#FFEDD5", color: "#C2410C", marginLeft: 3 }}>手で修正</span>}
          </td>
        );
      })}
    </tr>
  );
}
