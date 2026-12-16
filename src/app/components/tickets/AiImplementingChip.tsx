// 「AI実装中」の印（KAIZEN202612-019）。チケット詳細とスプリント一覧の表の行に出す。
//
// AI が API（POST /api/v1/ticket-status）で進行中にしたチケットには、その時刻（ai_implementing_since）が入る。
// 進行中から別のステータスへ変わると DB のトリガーが消すので、出すのは「時刻が入っていて進行中」のときだけ。
import { Sparkles } from "lucide-react";
import type { SprintTicket } from "@/app/types";

export function isAiImplementing(t: Pick<SprintTicket, "status" | "aiImplementingSince">): boolean {
  return t.status === "in-progress" && !!t.aiImplementingSince;
}

export const AI_IMPLEMENTING_TITLE = "AIが実装しています（「AIで実装」の手順で、AIが進行中にしました）";

export function AiImplementingChip({ compact }: { compact?: boolean }) {
  return (
    <span title={AI_IMPLEMENTING_TITLE} data-ai-implementing=""
      style={{
        display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, whiteSpace: "nowrap" as const,
        fontSize: compact ? 8 : 9, fontWeight: 700, padding: compact ? "1px 6px" : "2px 7px", borderRadius: 20,
        background: "#F5F3FF", color: "#7C3AED", border: "1px solid rgba(124,58,237,0.28)",
      }}>
      <Sparkles style={{ width: compact ? 8 : 9, height: compact ? 8 : 9 }} />
      AI実装中
    </span>
  );
}
