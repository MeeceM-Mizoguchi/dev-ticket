import type { ReactNode } from "react";
import { ArrowDown, ArrowUpToLine } from "lucide-react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { computeSprintStatus, getSprintStatusMeta, formatDate } from "@/app/lib/helpers";
import type { Sprint } from "@/app/types";

// KAIZEN202612-011: 新規スプリントを、一覧のどこに追加するかを選ぶモーダル。
// 「新規スプリント」を押したとき、作成フォームの前に開く。
// 「下に」は親子ではなく、一覧の並び順の位置（スプリントに親子の関係は無い）。
// 行の見た目は SprintOrderDialog にそろえる。

/** いちばん上に追加するときの afterSprintId */
export const PLACE_AT_TOP = null;

export function SprintPlacementDialog({ sprints, afterSprintId, onSelect, onNext, onClose }: {
  /** いまの表示順（並び順を当てたあと）のスプリント */
  sprints: Sprint[];
  /** 選んでいる行。null は「いちばん上に追加」 */
  afterSprintId: string | null;
  onSelect: (afterSprintId: string | null) => void;
  onNext: () => void;
  onClose: () => void;
}) {
  return (
    <DialogShell
      title="追加する場所を選ぶ"
      onClose={onClose}
      size="lg"
      footer={
        <>
          <BtnSecondary onClick={onClose}>キャンセル</BtnSecondary>
          <BtnPrimary onClick={onNext}>次へ</BtnPrimary>
        </>
      }
    >
      <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7, margin: 0 }}>
        新しいスプリントを、どのスプリントの下に追加するかを選んでください。ここで選んだ位置が、スプリント管理のリスト・ボード・ガントチャートの表示順になります。
      </p>

      <div role="radiogroup" aria-label="追加する場所" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <PlacementRow selected={afterSprintId === PLACE_AT_TOP} onClick={() => onSelect(PLACE_AT_TOP)}>
          <ArrowUpToLine style={{ width: 15, height: 15, color: "#9E9690", flexShrink: 0 }} />
          <span style={{ flex: 1, fontSize: 13, fontWeight: 700, color: "#1A1714" }}>いちばん上に追加</span>
        </PlacementRow>

        {sprints.map((s, i) => {
          const meta = getSprintStatusMeta(computeSprintStatus(s));
          return (
            <PlacementRow key={s.id} selected={afterSprintId === s.id} onClick={() => onSelect(s.id)}>
              <span style={{ width: 22, fontSize: 11, fontWeight: 700, color: "#9E9690", fontFamily: "var(--font-mono)", flexShrink: 0 }}>
                {i + 1}
              </span>
              <span style={{ minWidth: 0, flex: 1 }}>
                <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
                  <span style={{ fontSize: 13, fontWeight: 700, color: "#1A1714", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{s.name}</span>
                  {s.identifier && (
                    <span style={{ fontSize: 9.5, fontFamily: "var(--font-mono)", color: "#9CA3AF", background: "#F3F4F6", padding: "2px 6px", borderRadius: 5, fontWeight: 600, flexShrink: 0 }}>{s.identifier}</span>
                  )}
                </span>
                <span style={{ display: "block", fontSize: 10.5, color: "#9E9690", marginTop: 2 }}>
                  {formatDate(s.startDate)} 〜 {formatDate(s.endDate)} · {s.tickets.length} チケット
                </span>
              </span>
              {afterSprintId === s.id && (
                <span style={{ display: "flex", alignItems: "center", gap: 3, fontSize: 10.5, fontWeight: 700, color: "#059669", flexShrink: 0 }}>
                  <ArrowDown style={{ width: 12, height: 12 }} />この下に追加
                </span>
              )}
              <span style={{ fontSize: 10, fontWeight: 700, color: meta.color, background: meta.bg, padding: "3px 9px", borderRadius: 6, flexShrink: 0 }}>
                {meta.label}
              </span>
            </PlacementRow>
          );
        })}
      </div>
    </DialogShell>
  );
}

function PlacementRow({ selected, onClick, children }: { selected: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onClick}
      style={{
        display: "flex", alignItems: "center", gap: 10, padding: "10px 12px", width: "100%", textAlign: "left",
        background: selected ? "#ECFDF5" : "#FFFFFF",
        border: `1.5px solid ${selected ? "#059669" : "rgba(26,23,20,0.10)"}`,
        borderRadius: 10, cursor: "pointer",
        transition: "background 0.12s, border-color 0.12s",
      }}
    >
      {children}
    </button>
  );
}
