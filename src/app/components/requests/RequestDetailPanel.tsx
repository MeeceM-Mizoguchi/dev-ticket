// 依頼の詳細（右側に開くパネル）。
// ENHA2-060-5 では、一覧から開いて中身を読めるところまで。編集・ステータス・ログは ENHA2-060-6 で足す。
import { useEffect } from "react";
import { X } from "lucide-react";
import { RichEditor } from "@/app/components/shared/RichEditor";
import { escStack } from "@/app/lib/escStack";
import { REQUEST_PRIORITY, REQUEST_STATUS, slashDate, type WorkRequest } from "@/app/lib/requests";
import { PeopleBoxes } from "./PeopleBoxes";

const noop = () => {};
const NO_SCOPE = { keys: null };

export function RequestDetailPanel({ request, projectName, emails, onClose }: {
  request: WorkRequest;
  projectName: string;
  emails: Map<string, string>;
  onClose: () => void;
}) {
  useEffect(() => {
    escStack.push(onClose);
    return () => escStack.pop(onClose);
  }, [onClose]);

  const st = REQUEST_STATUS[request.status];
  const pr = REQUEST_PRIORITY[request.priority];
  return (
    <>
      <style>{"@keyframes requestPanelIn{from{transform:translateX(102%)}to{transform:translateX(0)}}"}</style>
      <div onClick={onClose} style={{ position: "fixed", inset: 0, zIndex: 300, background: "rgba(10,14,12,0.30)", backdropFilter: "blur(3px)" }} />
      <div data-request-detail={request.id}
        style={{ position: "fixed", top: 0, right: 0, bottom: 0, width: "56%", minWidth: 520, background: "#FAFAF8", zIndex: 301, boxShadow: "-16px 0 60px rgba(0,0,0,0.18)", display: "flex", flexDirection: "column", animation: "requestPanelIn 0.28s cubic-bezier(0.16,1,0.3,1)" }}>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", padding: "14px 20px", borderBottom: "1px solid rgba(26,23,20,0.07)", background: "#FFF" }}>
          <span style={{ fontSize: 12, color: "#A09790", fontWeight: 600 }}>依頼リスト / {projectName}</span>
          <button type="button" onClick={onClose} aria-label="閉じる"
            style={{ display: "flex", padding: 6, border: "none", borderRadius: 8, background: "transparent", color: "#A09790", cursor: "pointer" }}>
            <X style={{ width: 16, height: 16 }} />
          </button>
        </div>
        <div style={{ flex: 1, overflowY: "auto", padding: "18px 24px 32px", display: "flex", flexDirection: "column", gap: 14 }}>
          <div style={{ display: "flex", gap: 6 }}>
            <span style={{ fontSize: 11, fontWeight: 700, color: st.color, background: st.bg, border: `1px solid ${st.border}`, borderRadius: 99, padding: "2px 10px" }}>{st.label}</span>
            <span style={{ fontSize: 11, fontWeight: 700, color: pr.color, background: pr.bg, border: `1px solid ${pr.border}`, borderRadius: 99, padding: "2px 10px" }}>優先度 {pr.label}</span>
          </div>
          <h2 style={{ fontSize: 19, fontWeight: 800, color: "#1A1714", margin: 0, overflowWrap: "anywhere" }}>{request.title}</h2>
          <p style={{ fontSize: 12, color: "#6B6458", margin: 0 }}>依頼者 {request.requesterName}　期限 {request.dueDate ? slashDate(request.dueDate) : "なし"}</p>
          <PeopleBoxes layout="rows" value={{ assignees: request.assignees, related: request.related }} candidates={[]} emails={emails}
            editable={false} onChange={noop} />
          <RichEditor value={request.body} readOnly toolbar={false} minHeight={60} linkScope={NO_SCOPE}
            onInternalLinkClick={noop} onTicketClick={noop} />
        </div>
      </div>
    </>
  );
}
