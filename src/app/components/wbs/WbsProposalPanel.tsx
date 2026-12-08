// KAIZEN2611-015 AI からの更新の案を開いたときの画面（/:projectSlug/wbs/:sheetId?proposal=<案のid>）。
//
// 案（wbs_proposals）と今の WBS の中身を読み、wbsDiff.ts で新旧を組み立てて WbsDiffView に渡す。
// 「この内容で反映」「取り消す」は、押した人の権限で api/wbs の proposal-apply / proposal-reject を呼ぶ。
// 版の番号（案を作ったときの edit_version）が今と違えば、DB が反映を止める。
//
// KAIZEN202612-005 反映する前に、比べる画面でセルの値を直せる。直した値はこの画面の中だけに持ち（保存しない）、
// 「この内容で反映」で AI の案（ops）に重ねて一緒に反映する（wbsDiff.ts の applyWbsDiffEdits）。
//
// KAIZEN202612-006 「PDFで保存」と「リンク発行」。リンクは見るだけ（ログイン不要・発行から24時間）で、
// 発行した時点の表（直している途中の値を含む）を保存する。発行できるのは、この WBS を編集できる人だけ。
import { useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/app/contexts/ToastContext";
import type { WbsItem, WbsSheet, WbsStatus } from "@/app/types";
import type { WbsTicketRef } from "@/app/components/wbs/WbsTicketLinkDialog";
import { WbsDiffView } from "@/app/components/wbs/WbsDiffView";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { appOrigin } from "@/app/lib/appOrigin";
import { applyWbsDiffEdits, buildWbsDiff, type WbsDiffEditPatch, type WbsDiffEdits } from "@/app/lib/wbsDiff";
import {
  decideWbsProposal, loadWbsEditVersion, loadWbsItemTickets, loadWbsItems, loadWbsProposal, loadWbsStatuses, shareWbsProposal, type WbsProposal,
} from "@/app/lib/wbsService";

function receivedAtText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function WbsProposalPanel({ sheet, proposalId, canEdit, tickets, members, onDecided, onClose }: {
  sheet: WbsSheet;
  proposalId: string;
  canEdit: boolean;
  tickets: WbsTicketRef[];
  /** 担当者の選択肢（プロジェクトのメンバー。KAIZEN202612-005） */
  members: string[];
  /** 反映した（applied = true）・取り消した（false）あと。いつもの表に戻す */
  onDecided: (applied: boolean) => void;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [proposal, setProposal] = useState<WbsProposal | null>(null);
  const [data, setData] = useState<{ items: WbsItem[]; statuses: WbsStatus[]; links: Map<string, string[]>; version: number | null } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // BUG-05 反映・取り消しは await を含むので ref で二重送信を止める
  const busyRef = useRef(false);
  /** KAIZEN202612-005 直した値（行の id → 直した値）。保存せず、反映のときに AI の案へ重ねる */
  const [edits, setEdits] = useState<WbsDiffEdits>({});
  /** 直した値があるまま「閉じる」「取り消す」を押したときの確認 */
  const [confirming, setConfirming] = useState<"close" | "reject" | null>(null);
  /** KAIZEN202612-006 発行したリンク（ダイアログに出す） */
  const [shared, setShared] = useState<{ url: string; expiresAt: string } | null>(null);
  const [sharing, setSharing] = useState(false);
  // BUG-05 発行は await を含むので ref で二重送信を止める
  const sharingRef = useRef(false);

  useEffect(() => {
    let alive = true;
    setProposal(null); setData(null); setLoadError(null); setNotice(null); setEdits({});
    (async () => {
      // 版の番号は画面が持っている値だと古いことがあるので、開いたときに読み直す
      const [p, items, statuses, links, version] = await Promise.all([
        loadWbsProposal(proposalId), loadWbsItems(sheet.id), loadWbsStatuses(sheet.id), loadWbsItemTickets(sheet.id), loadWbsEditVersion(sheet.id),
      ]);
      if (!alive) return;
      if (!p || p.sheetId !== sheet.id) { setLoadError("案が見つかりません（URL が違うか、見られない WBS の案です）"); return; }
      setProposal(p);
      setData({ items, statuses, links, version });
    })().catch(e => { if (alive) setLoadError(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [proposalId, sheet.id]);

  const ticketWbs = useMemo(() => new Map(tickets.map(t => [t.ticket.id, t.ticket.wbs])), [tickets]);
  const hasEdits = Object.keys(edits).length > 0;
  // 直した値を重ねた操作。直していなければ AI の案のまま
  const ops = useMemo(() => (proposal && data ? applyWbsDiffEdits(data.items, proposal.ops, edits) : []), [proposal, data, edits]);
  const model = useMemo(() => (proposal && data
    ? buildWbsDiff({ items: data.items, statuses: data.statuses, levels: sheet.levels, links: data.links, ticketWbs, ops })
    : null), [proposal, data, sheet.levels, ticketWbs, ops]);
  // AI の案だけのときの値。直した値が AI の案と同じに戻ったら、直した印を外すのに使う
  const aiAfter = useMemo(() => (proposal && data
    ? new Map(buildWbsDiff({ items: data.items, statuses: data.statuses, levels: sheet.levels, links: data.links, ticketWbs, ops: proposal.ops }).rows.map(r => [r.id, r.item]))
    : new Map()), [proposal, data, sheet.levels, ticketWbs]);

  const handleEdit = (rowId: string, patch: WbsDiffEditPatch) => {
    setEdits(prev => {
      const base = aiAfter.get(rowId);
      const next: WbsDiffEditPatch = { ...(prev[rowId] ?? {}) };
      for (const [k, v] of Object.entries(patch) as [keyof WbsDiffEditPatch, unknown][]) {
        const ai = base ? (base as Record<string, unknown>)[k] : undefined;
        const same = k === "statusId" ? ((ai as string | null) || null) === ((v as string | null) || null) : String(ai ?? "") === String(v ?? "");
        if (base && same) delete next[k];
        else (next as Record<string, unknown>)[k] = v;
      }
      const out = { ...prev };
      if (Object.keys(next).length > 0) out[rowId] = next; else delete out[rowId];
      return out;
    });
  };

  const decide = async (action: "apply" | "reject") => {
    if (!proposal || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      const edited = action === "apply" && hasEdits;
      const r = await decideWbsProposal(proposal.id, action, edited ? ops : undefined);
      if (r.ok) {
        // KAIZEN202612-015 ログだけの案は行を変えないので、バックアップも作られない
        const logOnly = ops.length === 0;
        toast(action === "apply"
          ? (logOnly
            ? "案のログを書き込みました"
            : edited
              ? "直した値と一緒に、案の内容で WBS を反映しました（反映の前の状態はバックアップに残っています）"
              : "案の内容で WBS を反映しました（反映の前の状態はバックアップに残っています）")
          : "案を取り消しました");
        onDecided(action === "apply");
        return;
      }
      setNotice(r.code === "conflict" ? "案のあとに WBS が変わったため反映できません。AI にもう一度案を作ってもらってください" : r.error);
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const copyUrl = async (url: string, quiet = false) => {
    try {
      await navigator.clipboard.writeText(url);
      if (!quiet) toast("リンクをコピーしました");
      return true;
    } catch {
      if (!quiet) toast("コピーできませんでした。URL を選んでコピーしてください", "error");
      return false;
    }
  };

  const issueShareLink = async (source: string) => {
    if (!proposal || !model || sharingRef.current) return;
    const origin = appOrigin();
    if (!origin) { toast("このアプリではリンクの URL を作れません。ブラウザから発行してください", "error"); return; }
    sharingRef.current = true;
    setSharing(true);
    try {
      const r = await shareWbsProposal(proposal.id, {
        format: 1, model, edits, warnings: proposal.warnings, receivedAt: proposal.createdAt, source,
      });
      if (!r.ok) { toast(r.error, "error"); return; }
      const url = `${origin}/wbs-share/${r.token}`;
      setShared({ url, expiresAt: r.expiresAt });
      // 発行と同時にコピーもしておく（失敗してもダイアログからコピーできる）
      void copyUrl(url, true);
    } finally {
      sharingRef.current = false;
      setSharing(false);
    }
  };

  if (loadError) {
    return (
      <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 12 }}>
        <p style={{ fontSize: 13, color: "#6B6458" }}>{loadError}</p>
        <button type="button" onClick={onClose} style={{ height: 30, padding: "0 12px", fontSize: 12, fontWeight: 600, border: "1px solid rgba(26,23,20,0.12)", borderRadius: 8, background: "#FFF", cursor: "pointer" }}>閉じる</button>
      </div>
    );
  }
  if (!proposal || !model) {
    return <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: "#A09790" }}>案を読み込み中...</div>;
  }

  const decided = proposal.status !== "pending";
  const disabledReason = decided
    ? (proposal.status === "applied" ? "この案はすでに反映されています" : "この案はすでに取り消されています")
    : !canEdit ? "この WBS を編集する権限が無いため、反映・取り消しはできません" : undefined;
  const source = [proposal.apiKeyName && `API連携「${proposal.apiKeyName}」`, proposal.createdByName && `キーの発行者：${proposal.createdByName}`]
    .filter(Boolean).join("・");

  const editable = canEdit && !decided;
  const shareDisabledReason = decided
    ? (proposal.status === "applied" ? "この案はすでに反映されているため、リンクは発行できません" : "この案はすでに取り消されているため、リンクは発行できません")
    : !canEdit ? "この WBS を編集する権限が無いため、リンクは発行できません" : undefined;
  const pdfTitle = `AIからの更新の案（${sheet.name}）`;
  // KAIZEN202612-015 ログだけの案は版の番号を比べずに書き込むので、出さない
  const versionChanged = data?.version !== null && data?.version !== undefined && data.version !== proposal.baseVersion && !decided && ops.length > 0;
  return (
    <>
    <WbsDiffView
      title={decided ? `AIからの更新の案（${proposal.status === "applied" ? "反映済み" : "取り消し済み"}）` : "AIからの更新の案"}
      meta={<>受け取った日時：{receivedAtText(proposal.createdAt)}{source ? `　${source}` : ""}</>}
      model={model}
      warnings={proposal.warnings}
      notice={notice ?? (versionChanged ? "案を作ったあとに WBS が変わっています。このまま反映しようとしても反映されません" : null)}
      logs={proposal.logs}
      canApply={canEdit && !decided}
      disabledReason={disabledReason}
      busy={busy}
      onApply={() => { void decide("apply"); }}
      onReject={() => { if (hasEdits) setConfirming("reject"); else void decide("reject"); }}
      onClose={() => { if (hasEdits) setConfirming("close"); else onClose(); }}
      edit={editable ? { statuses: data?.statuses ?? [], members, edits, onEdit: handleEdit } : undefined}
      printInfo={{
        docTitle: pdfTitle, heading: pdfTitle,
        lines: [`受け取った日時：${receivedAtText(proposal.createdAt)}`, source ? `送った API 連携：${source}` : ""],
      }}
      share={{ onShare: () => { void issueShareLink(source); }, disabledReason: shareDisabledReason, busy: sharing }}
    />
    {shared && (
      <DialogShell title="見るだけのリンクを発行しました" size="md" minHeight={0} onClose={() => setShared(null)}
        footer={<BtnSecondary onClick={() => setShared(null)}>閉じる</BtnSecondary>}>
        <div style={{ display: "flex", gap: 8 }}>
          <input readOnly value={shared.url} onFocus={e => e.currentTarget.select()} aria-label="リンクの URL"
            style={{ flex: 1, minWidth: 0, height: 34, padding: "0 10px", fontSize: 12, border: "1px solid rgba(26,23,20,0.15)", borderRadius: 8, background: "#F8F9FB", color: "#1A1714" }} />
          <button type="button" onClick={() => { void copyUrl(shared.url); }}
            style={{ height: 34, padding: "0 14px", fontSize: 12, fontWeight: 700, color: "#FFFFFF", background: "#7C3AED", border: "none", borderRadius: 8, cursor: "pointer", whiteSpace: "nowrap" }}>
            コピー
          </button>
        </div>
        <p style={{ fontSize: 13, color: "#1A1714", marginTop: 10 }}>有効期限：{receivedAtText(shared.expiresAt)} まで（発行から24時間）</p>
        <ul style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.8, marginTop: 8, paddingLeft: 18, listStyle: "disc" }}>
          <li>リンクを持っている人なら誰でも、ログインしなくても見られます（転送されると、プロジェクトの外の人も見られます）。</li>
          <li>見るだけです。リンクからは反映・取り消し・編集はできません。</li>
          <li>発行した時点の表です。このあと直した値は入りません（入れるときは、もう一度発行してください）。</li>
          <li>案を反映・取り消しすると、リンクは見られなくなります。</li>
        </ul>
      </DialogShell>
    )}
    {confirming && (
      <ConfirmDialog
        title={confirming === "close" ? "閉じる確認" : "取り消す確認"}
        message="直した値は保存されていないため、消えます。よろしいですか？"
        confirmLabel={confirming === "close" ? "閉じる" : "取り消す"}
        hasWarningText={false}
        onConfirm={() => { if (confirming === "close") onClose(); else void decide("reject"); }}
        onClose={() => setConfirming(null)} />
    )}
    </>
  );
}
