// GitHub の無料の枠が尽きて、自動テスト（CI）が始まらなかったときの案内の帯（KAIZEN202612-106）。
//
// 非公開のリポジトリでは Actions に月の無料の枠があり、支払いを登録していないと、使い切ったあとは
// job が始まらずに「失敗」として終わる。見分け方はサーバー（summarizeSha・KAIZEN202612-104）で、
// 画面には「始まらなかった件数（checkNotStarted）」だけが届く。
// 動いて失敗したのではないので、止まった理由と次にすること（手元の AI で進める／枠が戻るまで控える）を出す。
// マージできるかどうかの判定は変えない（判定は KAIZEN202612-104 で扱う）。
//
// チケット詳細の PR の欄・マージの確認・まとめてマージの3つの画面で、この部品を使う。
import { Info } from "lucide-react";

export const GITHUB_BILLING_URL = "https://github.com/settings/billing";

export const CI_NOT_STARTED_MESSAGE =
  "GitHub の無料の枠が無くなり、自動テストが始まりませんでした。Claude Code（手元）の『AIで実装』で進めるか、無料の枠が戻るまで控えてください。無料の枠は毎月の請求の区切りで戻ります（戻る日は GitHub の Billing の画面で確かめられます）。";

/** 始まらなかったチェックを持つ PR が1件でもあるか */
export function hasCiNotStarted(pulls: ReadonlyArray<{ checkNotStarted?: number } | null | undefined>): boolean {
  return pulls.some(p => (p?.checkNotStarted ?? 0) > 0);
}

export function CiNotStartedNotice({ numbers }: {
  /** 始まらなかったチェックがある PR の番号。2件以上のときだけ、どの PR かを添える */
  numbers?: number[];
}) {
  const many = (numbers?.length ?? 0) > 1;
  return (
    <div role="note" style={{ display: "flex", gap: 10, background: "#F0F9FF", border: "1px solid rgba(2,132,199,0.28)", borderRadius: 10, padding: "10px 12px" }}>
      <Info style={{ width: 15, height: 15, color: "#0369A1", flexShrink: 0, marginTop: 2 }} />
      <div style={{ minWidth: 0, flex: 1, color: "#075985" }}>
        <p style={{ fontSize: 12, lineHeight: 1.75 }}>{CI_NOT_STARTED_MESSAGE}</p>
        <p style={{ fontSize: 11, lineHeight: 1.7, marginTop: 4 }}>
          {many && (
            <span style={{ marginRight: 8 }}>
              対象：{numbers!.map(n => `#${n}`).join("・")}
            </span>
          )}
          <a href={GITHUB_BILLING_URL} target="_blank" rel="noopener noreferrer"
            style={{ color: "inherit", fontWeight: 700, textDecoration: "underline" }}>
            GitHub の Billing の画面を開く
          </a>
        </p>
      </div>
    </div>
  );
}
