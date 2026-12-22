// AI系の「手順をコピー」ボタン（AIで実装・AIで更新・AIで手直し・WBS の AIで更新）。4つの画面で同じ見た目・同じ動きにする（KAIZEN202612-080）。
//   ・disabled … コピーできない間（読み込み中を含む）。薄い色で押せない
//   ・waiting  … 読み込みを待っているせいで押せない間。コピーの印の代わりにぐるぐるを出し、カーソルを progress にする。
//                印と置き換えるので、ボタンの幅は変わらない（横の理由の文が折り返して高さが変わらないように）
//   ・busy     … 押したあとの処理中（ブランチの記録など）。文字の後ろにぐるぐるを出す
import { Copy } from "lucide-react";
import { BtnSpinner } from "@/app/components/shared/PageLoader";

const GREEN = "#059669";

export function CopyPromptButton({ label, onClick, disabled, waiting = false, busy = false }: {
  label: string;
  onClick: () => void;
  disabled: boolean;
  waiting?: boolean;
  busy?: boolean;
}) {
  const spinning = disabled && waiting;
  return (
    <button type="button" onClick={onClick} disabled={disabled || busy} aria-busy={spinning || busy || undefined}
      data-copy-waiting={spinning ? "" : undefined}
      style={{
        display: "inline-flex", alignItems: "center", gap: 6, padding: "10px 18px",
        fontSize: 12.5, fontWeight: 700, color: "#FFFFFF", background: GREEN, border: "none", borderRadius: 9,
        cursor: spinning ? "progress" : disabled ? "not-allowed" : "pointer", opacity: disabled ? 0.45 : 1, whiteSpace: "nowrap",
      }}>
      {spinning ? <BtnSpinner inFlex /> : <Copy style={{ width: 13, height: 13 }} />}
      {label}{busy && <BtnSpinner inFlex />}
    </button>
  );
}
