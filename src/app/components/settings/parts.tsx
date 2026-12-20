// プロジェクトの設定の各項目で使う、共通の見た目（KAIZEN202612-049）。
import type { ReactNode } from "react";
import { AlertTriangle, Building2, Info, Lock } from "lucide-react";

/** 項目の見出し。save … その項目の保存のしかた */
export function PanelHead({ title, desc, save }: { title: string; desc?: ReactNode; save?: ReactNode }) {
  return (
    <div style={{ marginBottom: 16 }}>
      <p style={{ fontSize: 15, fontWeight: 700, color: "#111827" }}>{title}</p>
      {desc && <p style={{ fontSize: 12, color: "#6B6458", marginTop: 3, lineHeight: 1.7 }}>{desc}</p>}
      {save && (
        <p style={{ display: "flex", alignItems: "flex-start", gap: 5, fontSize: 11.5, color: "#6B6458", marginTop: 6, lineHeight: 1.6 }}>
          <Info style={{ width: 12, height: 12, flexShrink: 0, marginTop: 3, color: "#059669" }} /><span>{save}</span>
        </p>
      )}
    </div>
  );
}

/** 組織で共通の設定に付ける印 */
export function OrgWideNote({ what }: { what?: string }) {
  return (
    <p data-org-wide="" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 12px", marginBottom: 12, borderRadius: 8, background: "#EFF6FF", border: "1px solid #BFDBFE", fontSize: 12, color: "#1E40AF", lineHeight: 1.6 }}>
      <Building2 style={{ width: 13, height: 13, flexShrink: 0, marginTop: 3 }} />
      <span>{what ? `${what}は、` : ""}組織で共通です。ほかのプロジェクトにも効きます</span>
    </p>
  );
}

/** 変える権限が無い人に出す案内 */
export function ReadOnlyNote({ children }: { children: ReactNode }) {
  return (
    <p data-read-only="" style={{ display: "flex", alignItems: "flex-start", gap: 6, padding: "8px 12px", marginBottom: 12, borderRadius: 8, background: "#F4F5F6", fontSize: 12, color: "#6B6458", lineHeight: 1.6 }}>
      <Lock style={{ width: 12, height: 12, flexShrink: 0, marginTop: 3 }} /><span>{children}</span>
    </p>
  );
}

export function ErrorNote({ children }: { children: ReactNode }) {
  return (
    <p role="alert" style={{ display: "flex", alignItems: "flex-start", gap: 6, fontSize: 12, color: "#DC2626", lineHeight: 1.6, marginTop: 8 }}>
      <AlertTriangle style={{ width: 13, height: 13, flexShrink: 0, marginTop: 3 }} /><span>{children}</span>
    </p>
  );
}
