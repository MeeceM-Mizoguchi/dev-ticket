import { History, X } from "lucide-react";
import { useTabs } from "@/app/contexts/TabContext";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { RESTORE_BANNER_HEIGHT } from "@/app/components/shared/ModalLayer";

/**
 * KAIZEN202612-102 新しいブラウザのタブで Dev Ticket を開いたときに、タブの並びの上に出す帯。
 * 「引き継ぐ」… 前回のタブをすべて開く／「閉じる」… 前回のタブの記憶を消す／
 * 「×」… 帯だけを消す（記憶は残し、次に新しいブラウザのタブを開いたときにもう一度出す）
 */
export function RestoreTabsBanner() {
  const tabs = useTabs();
  const offer = tabs?.restoreOffer;
  if (!tabs || !offer) return null;
  return (
    <div
      role="region"
      aria-label="前回のタブの引き継ぎ"
      style={{
        display: "flex",
        alignItems: "center",
        gap: 12,
        height: RESTORE_BANNER_HEIGHT,
        flexShrink: 0,
        padding: "0 8px 0 16px",
        background: "#ECFDF5",
        borderBottom: "1px solid rgba(5,150,105,0.25)",
        boxSizing: "border-box",
      }}
    >
      <History style={{ width: 16, height: 16, color: "#059669", flexShrink: 0 }} aria-hidden />
      <span style={{ fontSize: 13, color: "#1A1714", fontWeight: 600, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", minWidth: 0 }}>
        前回開いていたタブ（{offer.count}件）を引き継ぎますか？
      </span>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexShrink: 0 }}>
        <BtnPrimary size="sm" onClick={tabs.acceptRestore}>引き継ぐ</BtnPrimary>
        <BtnSecondary size="sm" onClick={tabs.discardRestore}>閉じる</BtnSecondary>
      </div>
      <button
        type="button"
        onClick={tabs.dismissRestore}
        aria-label="あとで"
        title="あとで（次に新しいタブを開いたときにまた表示します）"
        style={{
          marginLeft: "auto",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          width: 28,
          height: 28,
          flexShrink: 0,
          border: "none",
          borderRadius: 6,
          background: "transparent",
          color: "#6B6458",
          cursor: "pointer",
        }}
      >
        <X style={{ width: 16, height: 16 }} aria-hidden />
      </button>
    </div>
  );
}
