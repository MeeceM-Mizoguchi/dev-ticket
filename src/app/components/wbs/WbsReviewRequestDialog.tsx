// KAIZEN202612-027 AI からの更新の案の「確認依頼」のダイアログ。
//
// 依頼先の候補は、この WBS を見られるプロジェクトのメンバー（api/wbs の proposal-review-candidates）。
// 依頼する本人・WBS を見られない人・他組織の人は、サーバーが候補から外す。
// チェックを付けて「依頼する」を押すと onSubmit を呼ぶ。1人も選んでいないときは押せない。
// KAIZEN202612-037 「依頼先が直して OK できるようにする」（既定は付けない）。付けると、依頼先のうち
// WBS を編集できる人が、案の値を直して OK できる。直した値は、ほかの依頼先にも見え、担当の行が変わった人は確認し直しになる。
import { useEffect, useRef, useState } from "react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { MemberListSkeleton } from "@/app/components/shared/MemberListSkeleton";
import { loadWbsReviewCandidates } from "@/app/lib/wbsService";

export function WbsReviewRequestDialog({ proposalId, onSubmit, onClose }: {
  proposalId: string;
  /** 依頼する。成功したら true（ダイアログは呼び出し側が閉じる） */
  onSubmit: (reviewerIds: string[], allowReviewerEdit: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const [candidates, setCandidates] = useState<{ id: string; name: string }[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [allowEdit, setAllowEdit] = useState(false);
  const [sending, setSending] = useState(false);
  // BUG-05 依頼は await を含むので ref で二重送信を止める
  const sendingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    loadWbsReviewCandidates(proposalId).then(r => {
      if (!alive) return;
      if (r.ok) setCandidates(r.candidates); else setLoadError(r.error);
    });
    return () => { alive = false; };
  }, [proposalId]);

  const toggle = (id: string) => setSelected(prev => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const all = candidates ?? [];
  const allChecked = all.length > 0 && all.every(c => selected.has(c.id));

  const submit = async () => {
    if (sendingRef.current || selected.size === 0) return;
    sendingRef.current = true;
    setSending(true);
    try {
      // 候補の並び順（プロジェクトのメンバーの順）で送る
      await onSubmit(all.filter(c => selected.has(c.id)).map(c => c.id), allowEdit);
    } finally {
      sendingRef.current = false;
      setSending(false);
    }
  };

  return (
    <DialogShell title="確認依頼" size="md" minHeight={0} busy={sending} onClose={onClose}
      footer={<>
        <BtnSecondary onClick={onClose}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => { void submit(); }} disabled={selected.size === 0} loading={sending}>
          {selected.size > 0 ? `${selected.size}人に依頼する` : "依頼する"}
        </BtnPrimary>
      </>}>
      <p style={{ fontSize: 13, color: "#1A1714", lineHeight: 1.7 }}>
        確認してほしい人を選んでください。選んだ全員が OK を押すと、今の画面の内容（直した値を含む）で WBS に自動で反映します。
      </p>
      <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7, marginTop: 4 }}>
        依頼中は「この内容で反映」と値の直しはできません。1人でも差し戻すと、依頼は終わって反映待ちに戻ります。
      </p>

      <div style={{ marginTop: 12, border: "1px solid rgba(26,23,20,0.12)", borderRadius: 10, overflow: "hidden" }}>
        {loadError ? (
          <p style={{ padding: "16px 12px", fontSize: 12, color: "#B91C1C" }}>{loadError}</p>
        ) : !candidates ? (
          <MemberListSkeleton withSelectAll rows={4} rowPadding="8px 12px" boxSize={13} gap={8} lineHeight={18} />
        ) : all.length === 0 ? (
          <p style={{ padding: "16px 12px", fontSize: 12, color: "#6B6458", lineHeight: 1.7 }}>
            依頼できる人がいません（この WBS を見られる、ほかのプロジェクトのメンバーがいません）
          </p>
        ) : (
          <>
            <label style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", fontSize: 12, fontWeight: 700, color: "#4B4640", background: "#F8F9FB", borderBottom: "1px solid rgba(26,23,20,0.08)", cursor: "pointer" }}>
              <input type="checkbox" checked={allChecked}
                onChange={() => setSelected(allChecked ? new Set() : new Set(all.map(c => c.id)))} />
              すべて選ぶ（{all.length}人）
            </label>
            <div style={{ maxHeight: 280, overflowY: "auto" }}>
              {all.map(c => (
                <label key={c.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", fontSize: 13, color: "#1A1714", borderTop: "1px solid rgba(26,23,20,0.05)", cursor: "pointer" }}>
                  <input type="checkbox" checked={selected.has(c.id)} onChange={() => toggle(c.id)} />
                  {c.name || "(名前なし)"}
                </label>
              ))}
            </div>
          </>
        )}
      </div>

      <label style={{ display: "flex", alignItems: "flex-start", gap: 8, marginTop: 12, fontSize: 13, color: "#1A1714", cursor: "pointer", lineHeight: 1.6 }}>
        <input type="checkbox" checked={allowEdit} onChange={e => setAllowEdit(e.target.checked)} style={{ marginTop: 3 }} />
        <span>
          依頼先が直して OK できるようにする
          <span style={{ display: "block", fontSize: 12, color: "#6B6458" }}>
            WBS を編集できる依頼先が、案の値を直して OK できます。担当の行が直された人は、確認し直しになります。
          </span>
        </span>
      </label>
    </DialogShell>
  );
}
