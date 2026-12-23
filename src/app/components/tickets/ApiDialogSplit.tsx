// 「API連携」（ApiIntegrationDialog）の、「AIで実装」以外のタブを左右2列で出すための部品（KAIZEN202612-079）。
// 「AIで実装」のタブ（AiImplementPanel の split）と同じく、共通の枠（shared/AiDialogFrame）の高さいっぱいに左右2列で並べる。
// 枠の高さはどのタブでも同じなので、右の列の「手順の中身」（PromptFill）を残りの高さいっぱいに広げ、下に空きを作らない。
// 長い一覧（送れる項目の表など）は、ボタンで開く大きな枠（ContentViewer）に出す。
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { FileText, Maximize2 } from "lucide-react";
import { MODAL_LAYER_POSITION, modalLayerAttrs, MODAL_CENTER_TOP, useModalPortalTarget } from "@/app/components/shared/ModalLayer";

const GREEN = "#059669";

/** 幅の狭い画面では、2列をやめて1列に並べ、全体をスクロールさせる（「AIで実装」の SPLIT_CSS と同じ境目） */
const SPLIT_CSS = `@media (max-width: 760px) {
  .apidlg-split { flex-direction: column !important; }
  .apidlg-split > .apidlg-col { flex: none !important; overflow: visible !important; }
  .apidlg-split > .apidlg-right { border-left: none !important; border-top: 1px solid rgba(26,23,20,0.07); }
  .apidlg-right-inner { position: static !important; }
  .apidlg-fill { flex: none !important; height: 300px; }
}`;

/**
 * 左右2列に並べ、枠の残りの高さいっぱいに広げる（「AIで実装」の左右2列と同じ余白・同じ境目の線）。
 * 右の列は高さに数えず、列の高さいっぱいに置く。中の「手順の中身」（PromptFill）やサンプルコード（apidlg-fill）が残りの高さを使う。
 * どちらの列も、中身が入りきらないときだけ、その列の中でスクロールする
 */
export function SplitColumns({ left, right, gap = 16 }: {
  left: ReactNode;
  right: ReactNode;
  gap?: number;
}) {
  const column = { display: "flex", flexDirection: "column", gap } as const;
  return (
    <>
      <style>{SPLIT_CSS}</style>
      <div className="apidlg-split" data-apidlg-split="" style={{ display: "flex", flex: "1 1 auto", minHeight: 0, overflowY: "auto" }}>
        <div className="apidlg-col" data-apidlg-left="" style={{ ...column, flex: "1.15 1 0", minWidth: 0, overflowY: "auto", padding: "16px 22px 16px 24px" }}>{left}</div>
        <div className="apidlg-col apidlg-right" style={{ flex: "1 1 0", minWidth: 0, position: "relative", borderLeft: "1px solid rgba(26,23,20,0.07)" }}>
          <div className="apidlg-right-inner" data-apidlg-right="" style={{ ...column, position: "absolute", inset: 0, overflowY: "auto", padding: "16px 24px 16px 22px" }}>{right}</div>
        </div>
      </div>
    </>
  );
}

/**
 * 手順・プロンプトの中身を、右の列の残りの高さいっぱいに出す。中身は枠の中でスクロールする。
 * 「大きく表示」で、大きな枠（PromptViewer）でも見られる
 */
export function PromptFill({ title, text, onExpand }: { title: string; text: string; onExpand: () => void }) {
  return (
    <div data-prompt-fill="" style={{ display: "flex", flexDirection: "column", flex: "1 1 0", minHeight: 120 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 6 }}>
        <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458", display: "flex", alignItems: "center", gap: 5 }}>
          <FileText style={{ width: 12, height: 12, color: GREEN }} />{title}
        </p>
        <button type="button" onClick={onExpand}
          style={{ display: "inline-flex", alignItems: "center", gap: 4, background: "none", border: "none", padding: 0, cursor: "pointer", fontSize: 11, fontWeight: 700, color: GREEN }}>
          <Maximize2 style={{ width: 11, height: 11 }} />大きく表示
        </button>
      </div>
      <pre className="apidlg-fill" style={{
        flex: "1 1 0", minHeight: 0, margin: 0, padding: "11px 13px", overflow: "auto",
        background: "#F7F6F4", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9,
        fontSize: 10.5, lineHeight: 1.65, fontFamily: "var(--font-mono)",
        color: "#4B4640", whiteSpace: "pre-wrap", wordBreak: "break-word",
      }}>{text}</pre>
    </div>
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
