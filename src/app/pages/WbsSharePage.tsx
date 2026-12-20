// KAIZEN202612-006 AI からの更新の案の、見るだけのリンクの画面（/wbs-share/:token。ログイン不要）。
//
// リンクを発行した時点の表（画面で直している途中の値を含む）を、比べる画面（WbsDiffView）で見るだけの形で出す。
// 反映・取り消し・編集・閉じるのボタンは出さない。「PDFで保存」は使える。
// 期限切れ・反映済み・取り消し済み・リンクが違うときは、表の代わりに理由を出す。
//
// KAIZEN202612-027 開いたままの画面も、30秒ごとに案の状態を確かめ、反映されたら表を消して「閉じてください」を出す。
// ブラウザの決まりで、利用者が開いたタブをページの側から閉じることはできないため、文言で閉じてもらう。
import { useEffect, useState } from "react";
import { useParams } from "react-router";
import { Eye } from "lucide-react";
import { WbsDiffView } from "@/app/components/wbs/WbsDiffView";
import { checkSharedWbsProposal, loadSharedWbsProposal, type SharedWbsProposal } from "@/app/lib/wbsService";
import { InlineLoading } from "@/app/components/shared/PageLoader";

/** 開いたままの画面が、案の状態を確かめる間隔 */
const CHECK_INTERVAL_MS = 30_000;

function stampText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getMonth() + 1}月${d.getDate()}日 ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

function fullStampText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 表の代わりに出す理由 */
function reasonText(code: string, error: string): string {
  switch (code) {
    case "expired": return "このリンクの有効期限（発行から24時間）が切れています。発行した人に、もう一度リンクを発行してもらってください";
    case "applied": return "この内容はすでに WBS に反映されました。このページを閉じてください";
    case "rejected": return "この案は取り消されたため、見られません";
    case "not_found": return "リンクが見つかりません";
    default: return error || "読み込みに失敗しました";
  }
}

export function WbsSharePage() {
  const { token = "" } = useParams<{ token: string }>();
  const [data, setData] = useState<SharedWbsProposal | null>(null);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setData(null); setFailed(null);
    loadSharedWbsProposal(token).then(r => {
      if (!alive) return;
      if (r.ok) setData(r.data); else setFailed(reasonText(r.code, r.error));
    });
    return () => { alive = false; };
  }, [token]);

  // KAIZEN202612-027 表を出している間だけ、30秒ごとに案の状態を確かめる。反映されたら表を消して文言に切り替える
  // （期限切れ・取り消し・通信の失敗では表示を変えない）
  const showing = !!data;
  useEffect(() => {
    if (!showing) return;
    let alive = true;
    const timer = window.setInterval(() => {
      checkSharedWbsProposal(token).then(r => {
        if (!alive || r.ok || r.code !== "applied") return;
        setData(null);
        setFailed(reasonText("applied", ""));
      });
    }, CHECK_INTERVAL_MS);
    return () => { alive = false; window.clearInterval(timer); };
  }, [token, showing]);

  const place = data ? [data.projectName, data.sheetName].filter(Boolean).join(" / ") : "";
  const pdfTitle = data ? `AIからの更新の案（${data.sheetName}）` : "";

  return (
    <div style={{ height: "100%", minHeight: "100vh", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: 10, padding: 16, background: "#F7F6F3" }}>
      {/* 見出し */}
      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <p style={{ fontSize: 15, fontWeight: 800, color: "#1A1714" }}>{place || "AIからの更新の案"}</p>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, fontWeight: 700, padding: "3px 9px", borderRadius: 20, background: "#E0F2FE", color: "#0369A1" }}>
          <Eye style={{ width: 12, height: 12 }} />見るだけ（反映・取り消し・編集はできません）
        </span>
      </div>
      {data && (
        <p style={{ flexShrink: 0, fontSize: 12, color: "#6B6458" }}>
          {data.createdByName ? `${data.createdByName} さんが ` : ""}{stampText(data.createdAt)} に発行した時点の内容です（有効期限：{stampText(data.expiresAt)} まで）
        </p>
      )}

      {failed ? (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center" }}>
          <p style={{ maxWidth: 560, padding: "20px 24px", fontSize: 13, lineHeight: 1.8, color: "#4B4640", background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.1)", borderRadius: 12, textAlign: "center" }}>
            {failed}
          </p>
        </div>
      ) : !data ? (
        <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: "#A09790" }}><InlineLoading /></div>
      ) : (
        <WbsDiffView
          title="AIからの更新の案"
          meta={<>受け取った日時：{fullStampText(data.snapshot.receivedAt)}{data.snapshot.source ? `　${data.snapshot.source}` : ""}</>}
          model={data.snapshot.model}
          warnings={data.snapshot.warnings ?? []}
          canApply={false}
          busy={false}
          onApply={() => { }}
          onClose={() => { }}
          readOnly
          marks={data.snapshot.edits}
          printInfo={{
            docTitle: pdfTitle, heading: pdfTitle,
            lines: [
              place,
              `受け取った日時：${fullStampText(data.snapshot.receivedAt)}`,
              data.snapshot.source ? `送った API 連携：${data.snapshot.source}` : "",
              `${data.createdByName ? `${data.createdByName} さんが ` : ""}${stampText(data.createdAt)} に発行したリンクの内容（見るだけ）`,
            ],
          }}
        />
      )}
    </div>
  );
}
