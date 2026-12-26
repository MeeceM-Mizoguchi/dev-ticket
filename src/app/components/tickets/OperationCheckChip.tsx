// 「動作確認待ち」の印（KAIZEN202612-017）。チケット詳細とスプリント一覧の表の行に出す。
//
// 出すのは、親チケットがクローズで、クローズ後に動作確認する印（operation_check_required）が付いていて、
// まだ「動作確認」ボタンを押していない（is_operation_verified が false）とき。
//   ・人が手で進めたチケットは、クローズになったときに DB のトリガーが印を付ける
//   ・AIで実装するチケットは、手順のコピーのときの「クローズ後に動作確認する」のチェックで決まる
//   ・印が null（この機能より前のチケット）は出さない
import { ClipboardCheck } from "lucide-react";
import type { SprintTicket } from "@/app/types";

export function needsOperationCheck(t: Pick<SprintTicket, "status" | "parentId" | "operationCheckRequired" | "isOperationVerified">): boolean {
  return t.status === "released" && !t.parentId && t.operationCheckRequired === true && !t.isOperationVerified;
}

/**
 * 「受入待ち」の絞り込み（スプリント一覧・チケット検索）に入れるか（KAIZEN202612-094）。
 * KAIZEN202612-093 では、ステータスの「動作確認待ち」をクローズ後の印と同じ「動作確認待ち」の絞り込みに入れていた。
 * ステータスを「受入待ち」に呼び直したので、絞り込みも分けた（「動作確認待ち」の絞り込みは、クローズ後の印だけ）。
 * env を渡すと、その環境の受入待ちだけ（"" は環境が空の受入待ち）
 */
export function waitsForAcceptance(t: Pick<SprintTicket, "status" | "parentId" | "acceptEnv">, env?: string): boolean {
  if (t.status !== "verifying" || t.parentId) return false;
  return env === undefined || (t.acceptEnv ?? "") === env;
}

export const OPERATION_CHECK_TITLE = "クローズ後の動作確認がまだです。確認したら、チケット詳細の「動作確認」を押してください";

export function OperationCheckChip({ compact }: { compact?: boolean }) {
  return (
    <span title={OPERATION_CHECK_TITLE} data-operation-check=""
      style={{
        display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, whiteSpace: "nowrap" as const,
        fontSize: compact ? 8 : 9, fontWeight: 700, padding: compact ? "1px 6px" : "2px 7px", borderRadius: 20,
        background: "#FFFBEB", color: "#B45309", border: "1px solid rgba(217,119,6,0.30)",
      }}>
      <ClipboardCheck style={{ width: compact ? 8 : 9, height: compact ? 8 : 9 }} />
      動作確認待ち
    </span>
  );
}
