// KAIZEN2611-015 WBS の「比べる画面」（帯と表）。
//
// 変更の中身（wbsDiff.ts の buildWbsDiff の結果）と warnings を受け取って、新旧を見比べられる形で出すだけの部品。
// AI からの更新の案（KAIZEN2611-015）と、インポートの「変わったところだけ反映する」（KAIZEN2611-016）で使う。
//   ・変わるセル … 旧の値を取り消し線、→ のあとの新の値を紫の背景
//   ・足す行     … 行ごと薄い緑。「追加・小項目」などの印
//   ・大項目・中項目の行 … No と項目名だけ（いつもの表と同じ）
//   ・「変わる行だけ表示」… 最初からオン。変わる行・足す行と、その上の段の行（薄く）だけを出す
//   ・値を直す（KAIZEN202612-005）… edit を渡したときだけ。小項目は項目名・担当者・日付・進捗率・ステータス・備考、
//     大項目・中項目は項目名だけを直せる。直したセルには「手で修正」の印を付ける。渡さなければ表示だけ
//   ・「PDFで保存」「リンク発行」（KAIZEN202612-006）… printInfo・share を渡したときだけ出す。
//     readOnly のとき（見るだけのリンクの画面）は、反映・取り消し・閉じるを出さない
//   ・確認依頼（KAIZEN202612-027）… actions（反映の左に並べるボタン）と banner（帯の下に出す依頼の状態）を渡す
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, ReactNode } from "react";
import { Sparkles, AlertTriangle } from "lucide-react";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { WbsCellSelect } from "@/app/components/wbs/WbsCellSelect";
import { WbsDiffPrint } from "@/app/components/wbs/WbsDiffPrint";
import { WBS_COLORS, wbsToolBtn, wbsToolBtnDisabled } from "@/app/components/wbs/wbsStyles";
import { WBS_LEVEL_LABELS } from "@/app/lib/wbsService";
import { textColorOn } from "@/app/lib/wbsCalc";
import { submitOnEnter, submitOnModEnter } from "@/app/lib/submitKey";
import type { WbsStatus } from "@/app/types";
import {
  wbsDiffCellText, type WbsDiffEditField, type WbsDiffEditPatch, type WbsDiffEdits, type WbsDiffField, type WbsDiffModel, type WbsDiffRow,
} from "@/app/lib/wbsDiff";
import { BtnSpinner } from "@/app/components/shared/PageLoader";

/** KAIZEN202612-005 値を直すための材料。渡されないときは表示だけ */
export interface WbsDiffEditProps {
  statuses: WbsStatus[];
  /** 担当者の選択肢（プロジェクトのメンバー） */
  members: string[];
  /** 行の id → 直した値（「手で修正」の印に使う） */
  edits: WbsDiffEdits;
  onEdit: (rowId: string, patch: WbsDiffEditPatch) => void;
}

/** 表の項目 → 直せる項目 */
const EDIT_FIELD: Partial<Record<WbsDiffField, WbsDiffEditField>> = {
  name: "name", assignee: "assignee", startDate: "startDate", endDate: "endDate", progress: "progress", status: "statusId", note: "note",
};

const PURPLE = "#7C3AED";
const PURPLE_BG = "#EDE9FE";
const GREEN_BG = "#F0FDF4";
const GREEN = "#16A34A";

const COLUMNS: { field: WbsDiffField | "no"; label: string; width: number | string }[] = [
  { field: "no", label: "No", width: 48 },
  { field: "name", label: "項目名", width: "minmax(220px, 2fr)" },
  { field: "assignee", label: "担当者", width: "minmax(110px, 1fr)" },
  { field: "startDate", label: "開始日", width: 150 },
  { field: "endDate", label: "終了日", width: 150 },
  // KAIZEN202612-014 変わるセルは「旧の値 → 入力欄」を1行に並べるので、そのぶん広くとる
  { field: "progress", label: "進捗率", width: 130 },
  { field: "status", label: "ステータス", width: "minmax(170px, 1fr)" },
  { field: "tickets", label: "チケット", width: "minmax(120px, 1fr)" },
  { field: "note", label: "備考", width: "minmax(140px, 1.4fr)" },
];

const display = wbsDiffCellText;

/**
 * KAIZEN202612-014 進捗率・ステータスの入力欄は、セルの右端の決まった幅の枠に置く。
 * 変わる行（左に「旧の値 →」が並ぶ）とほかの行で、入力欄・プルダウンの位置と幅をそろえ、
 * 「旧 → 新」が2段に折り返さないようにするため
 */
const FIXED_EDITOR_WIDTH: Partial<Record<WbsDiffEditField, number>> = { progress: 52, statusId: 92 };

export function WbsDiffView({
  title, meta, model, warnings, notice, canApply, disabledReason, busy, busyAction, onApply, onReject, onClose, applyLabel = "この内容で反映", edit,
  printInfo, share, readOnly, marks: marksProp, logs = [], actions, banner, highlights,
}: {
  title: string;
  /** 受け取った日時・送った人など、帯の2行目に出すもの */
  meta?: ReactNode;
  model: WbsDiffModel;
  warnings: string[];
  /** 反映できなかった理由など、帯の下に赤く出す文 */
  notice?: string | null;
  canApply: boolean;
  /** 押せないときの理由（マウスを乗せると出す） */
  disabledReason?: string;
  busy: boolean;
  /**
   * KAIZEN202612-069 どのボタンを押して待っているか。ぐるぐるは押したボタンにだけ出す。
   * 渡さなければ、これまでどおり busy の間「反映」のボタンに出す。null なら、どちらにも出さない（ほかの操作を待っている）
   */
  busyAction?: "apply" | "reject" | null;
  onApply: () => void;
  /** 「取り消す」。無ければ出さない */
  onReject?: () => void;
  onClose: () => void;
  applyLabel?: string;
  /** KAIZEN202612-005 値を直せるようにするときに渡す */
  edit?: WbsDiffEditProps;
  /** KAIZEN202612-006 渡すと「PDFで保存」を出す。docTitle は PDF の名前、heading は印刷の見出し、lines は見出しの下の行 */
  printInfo?: { docTitle: string; heading: string; lines: string[] };
  /** KAIZEN202612-006 渡すと「リンク発行」を出す。disabledReason があれば押せない（マウスを乗せると理由を出す） */
  share?: { onShare: () => void; disabledReason?: string; busy?: boolean };
  /** KAIZEN202612-006 見るだけ。反映・取り消し・閉じるを出さない */
  readOnly?: boolean;
  /** 「手で修正」の印を付ける値（edit を渡さないとき。見るだけのリンクの画面） */
  marks?: WbsDiffEdits;
  /** KAIZEN202612-015 反映したときに書き込む行のログ（AI からの更新の案）。あれば表の上に一覧で出す */
  logs?: { itemId: string; name: string; text: string }[];
  /** KAIZEN202612-027 「この内容で反映」の左に並べるボタン（確認依頼・OK・差し戻し など）。readOnly のときは出さない */
  actions?: ReactNode;
  /** KAIZEN202612-027 帯のすぐ下に出すもの（確認依頼の状態） */
  banner?: ReactNode;
  /** KAIZEN202612-037 確認し直しの対象の行（自分の担当の行で、ほかの人が直した行）。印を付け、「変わる行だけ」でも出す */
  highlights?: Set<string>;
}) {
  const [onlyChanged, setOnlyChanged] = useState(true);
  const [printing, setPrinting] = useState(false);
  const edits = edit?.edits ?? marksProp;

  // 変わる行・足す行と、その上の段の行（どこの行か分かるように薄く出す）
  const visible = useMemo(() => {
    if (!onlyChanged) return model.rows.map(r => ({ row: r, context: false }));
    const byId = new Map(model.rows.map(r => [r.id, r]));
    const keep = new Set<string>();
    const ctx = new Set<string>();
    for (const r of model.rows) {
      // 直した行は、今の値に戻して「変わる」でなくなっても、直している途中で消えないよう残す
      if (r.kind === "same" && !edits?.[r.id] && !highlights?.has(r.id)) continue;
      keep.add(r.id);
      for (let p = r.parentId; p; p = byId.get(p)?.parentId ?? null) ctx.add(p);
    }
    return model.rows
      .filter(r => keep.has(r.id) || ctx.has(r.id))
      .map(r => ({ row: r, context: !keep.has(r.id) }));
  }, [model.rows, onlyChanged, edits, highlights]);

  // KAIZEN202612-015 ログだけの案も反映できる
  const nothing = model.changedCount === 0 && model.addedCount === 0 && logs.length === 0;
  const gridTemplateColumns = COLUMNS.map(c => (typeof c.width === "number" ? `${c.width}px` : c.width)).join(" ");

  const applyDisabled = !canApply || busy || nothing;
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 8 }}>
      {/* 帯 */}
      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 12, padding: "9px 12px", background: "#F5F3FF", border: `1px solid ${PURPLE}33`, borderRadius: 10, flexWrap: "wrap" }}>
        <Sparkles style={{ width: 15, height: 15, color: PURPLE, flexShrink: 0 }} />
        <div style={{ minWidth: 0 }}>
          <p style={{ fontSize: 13, fontWeight: 800, color: "#3B0764" }}>{title}</p>
          {meta && <p style={{ fontSize: 11, color: "#6B6458", marginTop: 2 }}>{meta}</p>}
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, fontWeight: 700 }}>
          <span style={{ padding: "2px 8px", borderRadius: 20, background: PURPLE_BG, color: PURPLE }}>変わる行 {model.changedCount}</span>
          <span style={{ padding: "2px 8px", borderRadius: 20, background: "#DCFCE7", color: GREEN }}>追加 {model.addedCount}</span>
          {logs.length > 0 && <span style={{ padding: "2px 8px", borderRadius: 20, background: "#E0F2FE", color: "#0369A1" }}>ログ {logs.length}</span>}
          <span style={{ padding: "2px 8px", borderRadius: 20, background: warnings.length ? "#FEF3C7" : "#F4F5F6", color: warnings.length ? "#B45309" : "#9E9690" }}>注意 {warnings.length}</span>
        </div>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, color: "#4B4640", cursor: "pointer", whiteSpace: "nowrap" }}>
          <input type="checkbox" checked={onlyChanged} onChange={e => setOnlyChanged(e.target.checked)} />
          変わる行だけ表示
        </label>
        <div style={{ flex: 1 }} />
        {printInfo && (
          <button type="button" onClick={() => setPrinting(true)} disabled={printing}
            title="ブラウザの印刷の画面で、保存先に「PDF に保存」を選ぶと PDF になります" style={printing ? wbsToolBtnDisabled : wbsToolBtn}>
            PDFで保存
          </button>
        )}
        {share && (
          <span title={share.disabledReason} style={{ display: "inline-flex" }}>
            <button type="button" onClick={share.onShare} disabled={!!share.disabledReason || share.busy}
              style={share.disabledReason || share.busy ? { ...wbsToolBtnDisabled, pointerEvents: "none" } : wbsToolBtn}>
              リンク発行{share.busy && <BtnSpinner />}
            </button>
          </span>
        )}
        {!readOnly && (<>
        {actions}
        {/* 押せないボタンにはマウスを乗せても説明が出ないブラウザがあるので、外側の span に持たせる */}
        <span title={applyDisabled && disabledReason ? disabledReason : undefined} style={{ display: "inline-flex" }}>
          <button type="button" onClick={onApply} disabled={applyDisabled}
            style={applyDisabled ? { ...wbsToolBtnDisabled, pointerEvents: "none" } : { ...wbsToolBtn, color: "#FFFFFF", background: PURPLE, border: `1px solid ${PURPLE}` }}>
            {applyLabel}{(busyAction === undefined ? busy : busyAction === "apply") && <BtnSpinner />}
          </button>
        </span>
        {onReject && (
          <span title={!canApply && disabledReason ? disabledReason : undefined} style={{ display: "inline-flex" }}>
            <button type="button" onClick={onReject} disabled={!canApply || busy}
              style={!canApply || busy ? { ...wbsToolBtnDisabled, pointerEvents: "none" } : { ...wbsToolBtn, color: "#B91C1C" }}>
              取り消す{busyAction === "reject" && <BtnSpinner />}
            </button>
          </span>
        )}
        <button type="button" onClick={onClose} disabled={busy} style={busy ? wbsToolBtnDisabled : wbsToolBtn}>閉じる</button>
        </>)}
      </div>

      {banner}

      {printing && printInfo && (
        <WbsDiffPrint docTitle={printInfo.docTitle} heading={printInfo.heading} lines={printInfo.lines}
          counts={{ changed: model.changedCount, added: model.addedCount }} warnings={warnings}
          rows={visible} marks={edits} onDone={() => setPrinting(false)} />
      )}

      {notice && (
        <div style={{ flexShrink: 0, padding: "7px 12px", background: WBS_COLORS.delayBg, color: WBS_COLORS.delayText, borderRadius: 8, fontSize: 12, fontWeight: 600 }}>
          {notice}
        </div>
      )}

      {warnings.length > 0 && (
        <div style={{ flexShrink: 0, maxHeight: 120, overflowY: "auto", padding: "7px 12px", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8 }}>
          {warnings.map((w, i) => (
            <p key={i} style={{ fontSize: 12, color: "#92400E", lineHeight: 1.7, display: "flex", gap: 6 }}>
              <AlertTriangle style={{ width: 12, height: 12, flexShrink: 0, marginTop: 4 }} />{w}
            </p>
          ))}
        </div>
      )}

      {/* KAIZEN202612-015 反映したときに書き込むログ。行の名前と本文（送られた文字のまま） */}
      {logs.length > 0 && (
        <div style={{ flexShrink: 0, maxHeight: 200, overflowY: "auto", padding: "7px 12px", background: "#F0F9FF", border: "1px solid #BAE6FD", borderRadius: 8 }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#0369A1", marginBottom: 4 }}>ログを追加（{logs.length}件）</p>
          {logs.map((l, i) => (
            <div key={i} style={{ display: "flex", gap: 8, fontSize: 12, lineHeight: 1.7, padding: "3px 0", borderTop: i ? "1px solid #E0F2FE" : undefined }}>
              <span style={{ flexShrink: 0, maxWidth: 240, fontWeight: 700, color: WBS_COLORS.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={l.name}>
                「{l.name || "(名前なし)"}」
              </span>
              <span style={{ flex: 1, minWidth: 0, color: WBS_COLORS.text, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{l.text}</span>
            </div>
          ))}
        </div>
      )}

      {/* 表 */}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto", background: "#FFFFFF", border: `1px solid ${WBS_COLORS.border}`, borderRadius: 10 }}>
        <div style={{ display: "grid", gridTemplateColumns, minWidth: 1240 }}>
          {COLUMNS.map(c => (
            <div key={c.field} style={{ position: "sticky", top: 0, zIndex: 1, background: WBS_COLORS.headBg, color: WBS_COLORS.headText, fontSize: 11, fontWeight: 700, padding: "7px 8px", whiteSpace: "nowrap" }}>
              {c.label}
            </div>
          ))}
          {visible.length === 0 ? (
            <div style={{ gridColumn: "1 / -1", padding: "32px 0", textAlign: "center", fontSize: 13, color: "#A09790" }}>
              {nothing ? "変わるところはありません"
                : model.changedCount === 0 && model.addedCount === 0 ? "変わる行はありません（ログの追加だけです）" : "表示する行がありません"}
            </div>
          ) : visible.map(({ row, context }) => (
            <DiffRow key={row.id} row={row} context={context} edit={edit} marks={edits} recheck={!!highlights?.has(row.id)} />
          ))}
        </div>
      </div>
    </div>
  );
}

function DiffRow({ row, context, edit, marks, recheck }: { row: WbsDiffRow; context: boolean; edit?: WbsDiffEditProps; marks?: WbsDiffEdits; recheck?: boolean }) {
  const isAdded = row.kind === "added";
  // KAIZEN202612-037 確認し直しの行は薄い黄色にする
  const bg = recheck ? "#FEF9C3" : isAdded ? GREEN_BG : "#FFFFFF";
  const cellBase = {
    padding: "6px 8px", fontSize: 12, color: WBS_COLORS.text, borderBottom: `1px solid ${WBS_COLORS.border}`,
    background: bg, opacity: context ? 0.45 : 1, minWidth: 0, display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" as const,
  };
  const levelLabel = WBS_LEVEL_LABELS[Math.min(Math.max(row.level, 1), 3) - 1];
  const rowEdits = marks?.[row.id];
  return (
    <>
      <div style={{ ...cellBase, color: WBS_COLORS.subText, fontFamily: "var(--font-mono)" }}>{row.no}</div>
      {COLUMNS.slice(1).map(c => {
        const f = c.field as WbsDiffField;
        // 上の段の行は、いつもの表と同じく項目名だけ
        if (!row.isLeaf && f !== "name") return <div key={f} style={cellBase} />;
        const cell = row.cells[f];
        // KAIZEN202612-005 直せるセル（チケットの列は直せない）
        const ef = EDIT_FIELD[f];
        const manual = !!(ef && rowEdits && ef in rowEdits);
        const editor = ef && edit ? <CellEditor field={ef} row={row} edit={edit} highlight={cell.changed} /> : null;
        const mark = manual && (
          <span title="AI の案の値を、この画面で直しました"
            style={{ fontSize: 9.5, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#FFEDD5", color: "#C2410C", flexShrink: 0, whiteSpace: "nowrap" }}>手で修正</span>
        );
        if (f === "name") {
          return (
            <div key={f} style={{ ...cellBase, paddingLeft: 8 + (row.level - 1) * 16, flexWrap: "nowrap" }}>
              {isAdded && (
                <span style={{ fontSize: 9.5, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#DCFCE7", color: GREEN, flexShrink: 0 }}>追加・{levelLabel}</span>
              )}
              {recheck && (
                <span title="あなたの担当の行が、ほかの人に直されました。確認してください"
                  style={{ fontSize: 9.5, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#FDE68A", color: "#92400E", flexShrink: 0, whiteSpace: "nowrap" }}>確認し直し</span>
              )}
              {row.moved && (
                <span style={{ fontSize: 9.5, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: PURPLE_BG, color: PURPLE, flexShrink: 0 }}>並べ替え</span>
              )}
              {cell.changed ? <Changed field={f} cell={cell} editor={editor} /> : (editor ?? (
                <TruncatedText text={cell.after || "(名前なし)"} style={{ fontWeight: row.isLeaf ? 500 : 700, minWidth: 0 }} />
              ))}
              {mark}
            </div>
          );
        }
        // KAIZEN202612-014 進捗率・ステータスの入力欄は右端にそろえる（変わらない行も同じ位置）
        const fixed = !!(editor && ef && FIXED_EDITOR_WIDTH[ef]);
        return (
          <div key={f} style={fixed ? { ...cellBase, justifyContent: "flex-end" } : cellBase}>
            {cell.changed ? <Changed field={f} cell={cell} editor={editor} fixed={fixed} /> : (editor ?? <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{display(f, cell.after)}</span>)}
            {/* 入力欄の右に並べると入力欄の位置がずれるので、進捗率・ステータスでは下の行に出す */}
            {fixed && mark ? <span style={{ flexBasis: "100%", display: "flex", justifyContent: "flex-end" }}>{mark}</span> : mark}
          </div>
        );
      })}
    </>
  );
}

/**
 * 変わるセル。旧の値（取り消し線） → 新の値。値を直せるときは、新の値のところが入力欄になる。
 * fixed（KAIZEN202612-014 進捗率・ステータスの入力欄）… 折り返さずに1行に並べ、入力欄は右端の決まった幅の枠に置く。
 * 旧の値が長いときは「…」で切り、マウスを乗せると全文を出す
 */
function Changed({ field, cell, editor, fixed }: { field: WbsDiffField; cell: { before: string; after: string }; editor?: ReactNode; fixed?: boolean }) {
  const before = display(field, cell.before);
  const after = display(field, cell.after);
  if (editor && fixed) {
    return (
      <span style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0 }}>
        <s title={before || "（空）"} style={{ color: "#9E9690", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{before || "（空）"}</s>
        <span style={{ color: "#9E9690", flexShrink: 0 }}>→</span>
        <span style={{ flex: 1 }} />
        {editor}
      </span>
    );
  }
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap", minWidth: 0, flex: editor ? 1 : undefined }}>
      <s style={{ color: "#9E9690" }}>{before || "（空）"}</s>
      <span style={{ color: "#9E9690" }}>→</span>
      {editor ? <span style={{ flex: "1 1 90px", minWidth: 0, display: "flex" }}>{editor}</span> : (
        <span style={{ background: PURPLE_BG, color: "#5B21B6", fontWeight: 700, padding: "0 5px", borderRadius: 4, wordBreak: "break-all" }}>{after || "（空）"}</span>
      )}
    </span>
  );
}

// ── KAIZEN202612-005 値を直す入力欄 ───────────────────────────────

const cellSelectStyle: CSSProperties = {
  width: "100%", height: 22, fontSize: 12, color: WBS_COLORS.text, background: "transparent",
  border: "none", borderRadius: 4, outline: "none", padding: 0, cursor: "pointer", textOverflow: "ellipsis",
};

function CellEditor({ field, row, edit, highlight }: { field: WbsDiffEditField; row: WbsDiffRow; edit: WbsDiffEditProps; highlight: boolean }) {
  const it = row.item;
  const set = (patch: WbsDiffEditPatch) => edit.onEdit(row.id, patch);
  // AI が変えた値（と直した値）は、表示だけのときと同じく紫の背景で見分ける
  // KAIZEN202612-014 進捗率・ステータスは決まった幅の枠にし、紫の背景が入力欄から横にはみ出さないようにする
  const fixedWidth = FIXED_EDITOR_WIDTH[field];
  const wrap: CSSProperties = {
    flex: fixedWidth ? `0 0 ${fixedWidth}px` : 1, width: fixedWidth, boxSizing: "border-box",
    minWidth: 0, display: "flex", alignItems: "center", borderRadius: 4,
    background: highlight ? PURPLE_BG : undefined, padding: highlight || fixedWidth ? "0 3px" : undefined,
  };
  switch (field) {
    case "name":
    case "note":
      return (
        <span style={wrap}>
          <EditableText value={it[field]} multiline={field === "note"} highlight={highlight}
            placeholder={field === "name" ? "(名前なし)" : ""} bold={field === "name" && !row.isLeaf}
            onCommit={v => set({ [field]: v })} />
        </span>
      );
    case "assignee": {
      // プロジェクトから外れた人が担当のままでも、選択肢から消えて空に見えないようにする
      const options = it.assignee && !edit.members.includes(it.assignee) ? [...edit.members, it.assignee] : edit.members;
      return (
        <span style={wrap}>
          <WbsCellSelect value={it.assignee}
            options={[{ value: "", label: "—" }, ...options.map(m => ({ value: m, label: m }))]}
            onChange={v => set({ assignee: v })}
            style={{ ...cellSelectStyle, color: it.assignee ? (highlight ? "#5B21B6" : WBS_COLORS.text) : "#C9CED6", fontWeight: highlight ? 700 : 400 }} />
        </span>
      );
    }
    case "startDate":
    case "endDate":
      return (
        <span style={wrap}>
          <DatePicker variant="cell" value={it[field]} placeholder="年/月/日"
            onChange={v => set({ [field]: v })}
            cellStyle={{ fontSize: 12, color: it[field] ? (highlight ? "#5B21B6" : WBS_COLORS.text) : "#C9CED6", fontWeight: highlight ? 700 : 400 }} />
        </span>
      );
    case "progress":
      return (
        <span style={wrap}>
          <ProgressEditor value={Number(it.progress ?? 0)} onCommit={v => set({ progress: v })} />
        </span>
      );
    case "statusId": {
      // status_id が空の行は、先頭のステータスとして扱う（いつもの表と同じ）
      const current = edit.statuses.find(s => s.id === it.statusId) ?? edit.statuses[0];
      if (!current) return null;
      const onDark = textColorOn(current.color) === "#FFFFFF";
      return (
        <span style={wrap}>
          <WbsCellSelect value={current.id} align="center"
            options={edit.statuses.map(s => ({ value: s.id, label: s.name, color: s.color }))}
            onChange={v => set({ statusId: v })}
            style={{
              ...cellSelectStyle, background: current.color, color: textColorOn(current.color), fontSize: 11, fontWeight: 700, height: 20, padding: "0 4px",
              boxShadow: `inset 0 0 0 1px ${onDark ? "rgba(255,255,255,0.28)" : "rgba(30,41,58,0.16)"}`,
            }} />
        </span>
      );
    }
  }
}

/**
 * 項目名・備考。押すと複数行の入力欄になり、全文が見える（入力に合わせて高さが伸びる）。
 *   項目名 … Enter で確定（改行は入れない。貼り付けた改行は空白にする）
 *   備考   … Enter で改行、⌘/Ctrl+Enter か欄の外を押すと確定
 *   どちらも Esc で取り消す
 */
function EditableText({ value, multiline, highlight, placeholder, bold, onCommit }: {
  value: string; multiline: boolean; highlight: boolean; placeholder: string; bold: boolean; onCommit: (v: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(value);
  const ref = useRef<HTMLTextAreaElement>(null);
  // Enter で確定した直後に、入力欄が消えることで blur がもう一度来る。二重に確定しないための印
  const doneRef = useRef(false);

  // 中身に合わせて高さを伸ばす
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${el.scrollHeight}px`;
  }, [draft, editing]);

  const start = () => { setDraft(value); doneRef.current = false; setEditing(true); };
  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    setEditing(false);
    const v = multiline ? draft.trim() : draft.replace(/\r?\n/g, " ").trim();
    if (v !== value) onCommit(v);
  };
  const cancel = () => { if (doneRef.current) return; doneRef.current = true; setEditing(false); };

  if (editing) {
    const onKeyDown = multiline
      ? (e: KeyboardEvent<HTMLTextAreaElement>) => {
        if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cancel(); return; }
        submitOnModEnter<HTMLTextAreaElement>(commit)(e);
      }
      : submitOnEnter<HTMLTextAreaElement>(commit, { onCancel: cancel });
    return (
      <textarea ref={ref} autoFocus rows={1} value={draft} maxLength={200}
        onChange={e => setDraft(multiline ? e.target.value : e.target.value.replace(/\r?\n/g, " "))}
        onFocus={e => { const n = e.currentTarget.value.length; e.currentTarget.setSelectionRange(n, n); }}
        onBlur={commit} onKeyDown={onKeyDown}
        title={multiline ? "Enter で改行、⌘/Ctrl+Enter で確定、Esc で取り消し" : "Enter で確定、Esc で取り消し"}
        style={{
          width: "100%", minHeight: 22, padding: "2px 4px", fontSize: 12, lineHeight: 1.5, color: WBS_COLORS.text, background: "#FFFFFF",
          border: "1px solid #059669", borderRadius: 4, outline: "none", boxSizing: "border-box", resize: "none", overflow: "hidden",
          fontFamily: "inherit", fontWeight: bold ? 700 : 400, whiteSpace: "pre-wrap", wordBreak: "break-all",
        }} />
    );
  }
  return (
    <div onClick={start} title={value ? undefined : "押して入力"}
      style={{ flex: 1, width: "100%", minWidth: 0, minHeight: 18, cursor: "text" }}>
      <TruncatedText as="div" text={value}
        style={{ fontWeight: bold || highlight ? 700 : 400, color: value ? (highlight ? "#5B21B6" : WBS_COLORS.text) : "#C9CED6" }}>
        {value || (highlight ? "（空）" : placeholder)}
      </TruncatedText>
    </div>
  );
}

/** 進捗率（0〜100 の整数）。それ以外は入力させない。Enter か欄の外を押すと確定 */
function ProgressEditor({ value, onCommit }: { value: number; onCommit: (v: number) => void }) {
  const [draft, setDraft] = useState(String(value));
  useEffect(() => { setDraft(String(value)); }, [value]);
  const commit = () => {
    const n = draft === "" ? 0 : Number(draft);
    setDraft(String(n));
    if (n !== value) onCommit(n);
  };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 1 }}>
      <input value={draft} inputMode="numeric" aria-label="進捗率"
        onChange={e => {
          const v = e.target.value;
          if (v === "" || (/^\d{1,3}$/.test(v) && Number(v) <= 100)) setDraft(v);
        }}
        onFocus={e => e.target.select()}
        onBlur={commit}
        // Enter は欄から抜けるだけ。確定は blur 側の1か所で行う（二重に反映しないため）
        onKeyDown={submitOnEnter(() => (document.activeElement as HTMLElement | null)?.blur())}
        style={{ width: 34, height: 22, textAlign: "right", fontSize: 12, color: WBS_COLORS.text, background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.18)", borderRadius: 4, outline: "none", padding: "0 3px", boxSizing: "border-box" }} />
      <span style={{ fontSize: 11, color: WBS_COLORS.subText }}>%</span>
    </span>
  );
}
