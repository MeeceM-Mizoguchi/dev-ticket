// KAIZEN202612-098 Claude Code で、手順書を取りに行く curl のたびに確認が出ないようにする設定の案内。
// 入口の文を貼ると、AI は段階ごとに curl で手順を取りに行く。Claude Code は Bash のコマンドごとに許可を聞くので、
// この Dev Ticket の手順書の URL への curl だけを許可しておく設定を示す（コピーできる）。
import { useState } from "react";
import { Copy, Check } from "lucide-react";
import { HelpPopover } from "@/app/components/shared/HelpPopover";
import { copyText } from "@/lib/clipboard";

/** 許可の設定（.claude/settings.json）。入口の文・各段の curl は URL を先に書くので、URL の頭で絞れる */
export function curlAllowSetting(origin: string): string {
  return JSON.stringify({ permissions: { allow: [`Bash(curl -sS "${origin}/api/v1/runbook:*)`] } }, null, 2);
}

export function CurlAllowHint() {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  const setting = curlAllowSetting(origin);
  const [copied, setCopied] = useState(false);
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "#9E9690", whiteSpace: "nowrap" }}>
      curl の確認を減らす設定
      <HelpPopover title="Claude Code で curl のたびに確認が出るとき" label="curl の確認を減らす設定の説明">
        <p style={{ margin: 0, lineHeight: 1.7 }}>
          AI は手順を段階ごとに curl で取りに行きます。そのたびに確認が出るときは、リポジトリの <code>.claude/settings.json</code>（無ければ作る）に次の設定を足すと、この Dev Ticket の手順書の URL への curl だけは確認なしで進みます。
        </p>
        <pre style={{ margin: "8px 0 6px", padding: "8px 10px", background: "#F7F5F2", borderRadius: 8, fontSize: 11, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>{setting}</pre>
        <button type="button"
          onClick={() => { void copyText(setting).then(ok => { if (ok) { setCopied(true); setTimeout(() => setCopied(false), 2000); } }); }}
          style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 10px", borderRadius: 7, border: "1px solid rgba(26,23,20,0.12)", background: "#FFFFFF", fontSize: 11, fontWeight: 600, cursor: "pointer", color: "#4B4640" }}>
          {copied ? <Check style={{ width: 12, height: 12, color: "#059669" }} /> : <Copy style={{ width: 12, height: 12 }} />}
          {copied ? "コピーしました" : "設定をコピー"}
        </button>
        <p style={{ margin: "6px 0 0", fontSize: 10.5, color: "#9E9690", lineHeight: 1.6 }}>
          手順の中で呼ぶ API（チケットの読み取り・ステータスの更新など）の curl は、今までどおり確認が出ます。
        </p>
      </HelpPopover>
    </span>
  );
}
