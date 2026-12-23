// AI系のモーダルの共通の枠とフッター。
//   ・一覧の一括操作から開く「AIで実装」（AiImplementDialog）
//   ・チケット詳細・スプリント・バックログ・高度検索から開く「API連携」（ApiIntegrationDialog）
// どこから開いても、どのタブでも、同じ位置（タブの帯の下の範囲の上下左右の真ん中）・同じ幅・同じ高さにする。
// 高さを中身に合わせると、タブを切り替えるたびに枠が伸び縮みして上下に動くため、決まった高さにする。
// 中身は左右2列（ApiDialogSplit の SplitColumns・AiImplementPanel の split）で、この高さの中に収める。
import type { ReactNode } from "react";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP, modalVh } from "@/app/components/shared/ModalLayer";

/** 枠の幅 */
export const AI_DIALOG_WIDTH = "min(96vw, 1040px)";
/** 枠の高さ。画面が低いときは、タブの帯の下の範囲の 94% まで縮める */
export const AI_DIALOG_HEIGHT = `min(${modalVh(94)}, 700px)`;

/** 幕と枠と見出し。中身（children）は見出しの下に、枠の残りの高さで並べる */
export function AiDialogFrame({ zIndexBase, onClose, icon, title, subtitle, children, frameAttrs }: {
  zIndexBase: number;
  onClose: () => void;
  /** 見出しの左のアイコン */
  icon: ReactNode;
  title: ReactNode;
  subtitle: ReactNode;
  children: ReactNode;
  /** 枠に付ける data 属性（確認用） */
  frameAttrs?: Record<string, string>;
}) {
  return (
    <>
      <div {...modalLayerAttrs()} onClick={onClose} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase, background: "rgba(10,14,12,0.35)", backdropFilter: "blur(3px)" }} />
      <div data-ai-dialog="" {...frameAttrs} style={{
        position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%,-50%)",
        width: AI_DIALOG_WIDTH, height: AI_DIALOG_HEIGHT,
        background: "#FAFAF8", zIndex: zIndexBase + 1, borderRadius: 16,
        boxShadow: "0 24px 80px rgba(0,0,0,0.22)",
        display: "flex", flexDirection: "column", overflow: "hidden",
      }}>
        <div style={{ padding: "18px 24px 14px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
            <div style={{ width: 32, height: 32, borderRadius: 9, background: "#F5F3FF", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
              {icon}
            </div>
            <div style={{ minWidth: 0 }}>
              <p style={{ fontSize: 14, fontWeight: 800, color: "#1A1714", letterSpacing: "-0.01em" }}>{title}</p>
              <p style={{ fontSize: 11, color: "#9E9690", marginTop: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{subtitle}</p>
            </div>
          </div>
          <button type="button" onClick={onClose} aria-label="閉じる"
            style={{ width: 28, height: 28, borderRadius: 8, border: "1px solid rgba(26,23,20,0.10)", background: "#FFFFFF", cursor: "pointer", color: "#9E9690", flexShrink: 0, fontSize: 15, lineHeight: 1 }}>×</button>
        </div>
        {children}
      </div>
    </>
  );
}

/**
 * フッター。左に押せない理由などの文、右に「閉じる」と、タブごとのボタン（手順をコピー など）を並べる。
 * どのタブでも、コピーのボタンは右下に置く
 */
export function AiDialogFooter({ note, noteError = false, onClose, closeLabel = "閉じる", children }: {
  /** 左に出す文（押せない理由など） */
  note?: ReactNode;
  /** 文を赤で出す */
  noteError?: boolean;
  /** 渡さないときは「閉じる」を出さない */
  onClose?: () => void;
  closeLabel?: string;
  /** 右に出すボタン */
  children?: ReactNode;
}) {
  return (
    <div data-aiimpl-footer="" style={{ padding: "12px 24px", borderTop: "1px solid rgba(26,23,20,0.07)", background: "#FFFFFF", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 10, flexWrap: "wrap", flexShrink: 0 }}>
      {note && (
        <div data-copy-blocked="" role="status" style={{ flex: "1 1 240px", minWidth: 0, fontSize: 11, lineHeight: 1.6, color: noteError ? "#DC2626" : "#9E9690" }}>{note}</div>
      )}
      {onClose && (
        <button type="button" onClick={onClose}
          style={{ padding: "9px 16px", fontSize: 12.5, fontWeight: 700, color: "#6B6458", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 9, cursor: "pointer", whiteSpace: "nowrap" }}>
          {closeLabel}
        </button>
      )}
      {children}
    </div>
  );
}
