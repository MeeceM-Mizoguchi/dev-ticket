// チケット詳細の「API連携」（ApiIntegrationDialog）の、「AIで実装」以外のタブを左右2列で出すための部品（KAIZEN202612-079）。
// 「AIで実装」のタブ（AiImplementPanel の split）と同じく、横長の枠に左右2列で並べ、画面の中でスクロールしない高さに収める。
// 長い中身（手順の中身・送れる項目の表など）は、ボタンで開く大きな枠（ContentViewer）に出す。
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { FileText } from "lucide-react";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP, useModalPortalTarget } from "@/app/components/shared/ModalLayer";

const GREEN = "#059669";

/** 幅の狭い画面では、2列をやめて1列に並べる（「AIで実装」の SPLIT_CSS と同じ境目） */
const SPLIT_CSS = `@media (max-width: 760px) {
  .apidlg-split { flex-direction: column !important; }
  .apidlg-split > .apidlg-col { flex: none !important; padding: 0 !important; }
  .apidlg-split > .apidlg-right { border-left: none !important; border-top: 1px solid rgba(26,23,20,0.07); padding-top: 16px !important; margin-top: 16px; }
  .apidlg-right-inner { position: static !important; padding-left: 0 !important; }
  .apidlg-fill { flex: none !important; max-height: 300px; }
}`;

/**
 * 左右2列に並べる。split が false のときは、今までどおり1列（left → right の順）に並べる。
 * fillRight を付けると、右の列は本文の高さに数えない（高さは左の列で決まり、右の列は残りに収める。中の長いものは自分でスクロールさせる）。
 */
export function SplitColumns({ split, left, right, gap = 16, fillRight = false }: {
  split: boolean;
  left: ReactNode;
  right: ReactNode;
  gap?: number;
  fillRight?: boolean;
}) {
  if (!split) {
    return <div style={{ display: "flex", flexDirection: "column", gap }}>{left}{right}</div>;
  }
  const column = { display: "flex", flexDirection: "column", gap } as const;
  return (
    <>
      <style>{SPLIT_CSS}</style>
      <div className="apidlg-split" data-apidlg-split="" style={{ display: "flex", alignItems: "stretch" }}>
        <div className="apidlg-col" data-apidlg-left="" style={{ ...column, flex: "1.15 1 0", minWidth: 0, paddingRight: 22 }}>{left}</div>
        <div className="apidlg-col apidlg-right" style={{ flex: "1 1 0", minWidth: 0, paddingLeft: 22, borderLeft: "1px solid rgba(26,23,20,0.07)", position: fillRight ? "relative" : undefined }}>
          {fillRight
            ? <div className="apidlg-right-inner" data-apidlg-right="" style={{ ...column, position: "absolute", inset: 0, paddingLeft: 22 }}>{right}</div>
            : <div data-apidlg-right="" style={column}>{right}</div>}
        </div>
      </div>
    </>
  );
}

/** 「〜を見る」のボタン（2列のときに、長い中身を大きな枠で開く） */
export function ViewButton({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" onClick={onClick}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "7px 14px", fontSize: 12, fontWeight: 700,
        color: GREEN, background: "#FFFFFF", border: `1px solid ${GREEN}55`, borderRadius: 9, cursor: "pointer", whiteSpace: "nowrap",
      }}>
      <FileText style={{ width: 13, height: 13 }} />{children}
    </button>
  );
}

/** 長い中身を大きな枠で見る（「AIで実装」の「手順の中身を見る」と同じ枠） */
export function ContentViewer({ title, zIndexBase, onClose, children, label }: {
  title: string;
  zIndexBase: number;
  onClose: () => void;
  children: ReactNode;
  /** data 属性の値（確認用） */
  label?: string;
}) {
  const modalRoot = useModalPortalTarget();
  return createPortal(
    <>
      <div {...modalLayerAttrs()} onClick={onClose} style={{ ...MODAL_LAYER_POSITION, zIndex: zIndexBase + 20, background: "rgba(10,14,12,0.35)" }} />
      <div role="dialog" aria-label={title} data-apidlg-viewer={label ?? ""} style={{
        position: "fixed", top: MODAL_CENTER_TOP, left: "50%", transform: "translate(-50%,-50%)",
        width: "min(92vw, 880px)", maxHeight: "82vh", background: "#FFFFFF", zIndex: zIndexBase + 21, borderRadius: 14,
        boxShadow: "0 24px 80px rgba(0,0,0,0.24)", display: "flex", flexDirection: "column", overflow: "hidden",
      }}>
        <div style={{ padding: "14px 20px", borderBottom: "1px solid rgba(26,23,20,0.07)", display: "flex", alignItems: "center", justifyContent: "space-between", flexShrink: 0 }}>
          <p style={{ fontSize: 13.5, fontWeight: 800, color: "#1A1714" }}>{title}</p>
          <button type="button" onClick={onClose} aria-label="閉じる"
            style={{ width: 28, height: 28, borderRadius: 8, border: "1px solid rgba(26,23,20,0.10)", background: "#FFFFFF", cursor: "pointer", color: "#9E9690", fontSize: 15, lineHeight: 1 }}>×</button>
        </div>
        <div style={{ flex: "1 1 auto", minHeight: 0, overflow: "auto", padding: "16px 20px" }}>{children}</div>
      </div>
    </>,
    modalRoot,
  );
}

/** 手順・プロンプトの中身を大きな枠で見る */
export function PromptViewer({ title, text, zIndexBase, onClose }: { title: string; text: string; zIndexBase: number; onClose: () => void }) {
  return (
    <ContentViewer title={title} zIndexBase={zIndexBase} onClose={onClose} label="prompt">
      <pre style={{
        margin: 0, fontSize: 11, lineHeight: 1.7, fontFamily: "var(--font-mono)",
        color: "#4B4640", whiteSpace: "pre-wrap", wordBreak: "break-word",
      }}>{text}</pre>
    </ContentViewer>
  );
}
