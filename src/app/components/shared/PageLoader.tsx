import { Loader2 } from "lucide-react";

// 「...」「…」は、長い文字を切ったときだけに使う。処理中・読み込み中は、文字ではなくぐるぐるで表す（KAIZEN202612-043）。

export function PageLoader({ label = "読み込み中" }: { label?: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "60vh" }}>
      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 12 }}>
        <div style={{ width: 34, height: 34, border: "3px solid rgba(5,150,105,0.15)", borderTop: "3px solid #059669", borderRadius: "50%", animation: "pageloader-spin 0.75s linear infinite" }} />
        <p style={{ fontSize: 12, color: "#A09790" }}>{label}</p>
      </div>
      <style>{`@keyframes pageloader-spin { to { transform: rotate(360deg); } }`}</style>
    </div>
  );
}

/**
 * 処理中のボタンで、文字の横に出すぐるぐる。文字は元のまま（「保存する」）にして、後ろに置く。
 * 色はボタンの文字の色に合わせる。inFlex は、gap を持つ flex の中に置くとき（余白を gap に任せる）
 */
export function BtnSpinner({ size = 13, inFlex = false }: { size?: number; inFlex?: boolean }) {
  return (
    <Loader2 className="animate-spin" aria-hidden="true"
      style={{ display: "inline-block", width: size, height: size, flexShrink: 0, verticalAlign: "-2px", marginLeft: inFlex ? 0 : 6 }} />
  );
}

/**
 * 画像・ファイルをアップロードしている間、置く場所に出す（KAIZEN202612-069）。
 * count … アップロードしている数。2件以上のときだけ数を出す
 */
export function UploadingNote({ count = 1 }: { count?: number }) {
  return (
    <span data-uploading={count} style={{ display: "inline-flex", fontSize: 12, color: "#6B6458" }}>
      <InlineLoading label={`アップロードしています${count > 1 ? `（${count}件）` : ""}`} size={12} />
    </span>
  );
}

/** 画面や欄の中の読み込み中。ぐるぐる＋文字。大きさと色は、置いた所の文字に合わせる */
export function InlineLoading({ label = "読み込み中", size = 13 }: { label?: string; size?: number }) {
  return (
    <span role="status" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
      <BtnSpinner size={size} inFlex />{label}
    </span>
  );
}
