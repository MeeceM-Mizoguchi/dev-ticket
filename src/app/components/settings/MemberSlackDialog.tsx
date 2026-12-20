// メンバーの Slack ID の設定（KAIZEN202612-049 で「外部連携」からメンバー管理へ移したもの）。
// 使えるのは canAccessAdminSettings のある人だけ。メンバー管理を開けないロールの人のために、
// プロジェクトの設定の「通知」からも同じものを開ける。
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { MemberSlackSetting } from "./MemberSlackSetting";

export function MemberSlackDialog({ orgId, onClose, zIndex }: { orgId?: string | null; onClose: () => void; zIndex?: number }) {
  return (
    <DialogShell title="メンバーの Slack ID" size="xl" zIndex={zIndex} onClose={onClose}
      footer={<BtnSecondary onClick={onClose}>閉じる</BtnSecondary>}>
      <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>
        各メンバーのSlackメンバーIDを設定します。設定済みのメンバーには通知がメンション付きで届きます。
      </p>
      <MemberSlackSetting orgId={orgId} />
    </DialogShell>
  );
}
