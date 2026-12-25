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
//
// KAIZEN202612-027 「確認依頼」。編集できる人が、WBS を見られるメンバーを選んで確認を依頼する。
// 依頼した時点の内容（直した値を重ねた操作）は DB に固定して保存し、依頼中はその内容を表に出す（値は直せない・反映も取り消しもできない）。
// 依頼された人には「OK」「差し戻し」、依頼した人には「依頼を取り下げる」を出す。全員の OK での反映は DB の関数が行う。
//
// KAIZEN202612-037 「依頼先が直して OK できる」依頼では、まだ返事をしていない依頼先のうち WBS を編集できる人が、
// 依頼の内容に値を重ねて直し、OK で送れる（依頼の内容が置き換わり、版の番号が1つ上がる）。
// 担当の行がほかの人に直された人は「確認し直し」になり、画面を開くとポップアップで知らせて、その行に印を付ける。
// OK のときは画面が読んだ版の番号を送る。版が変わっていたら、サーバーが「確認し直し」か「ほかの人が先に直した」を返す。
//
// KAIZEN202612-085 反映できるかは、案が変える項目だけを今の値と比べて決める（DB の wbs_proposal_apply_v2）。
// 案を作ったあとに案と関係ない行が直されても止めない。案が変える項目をほかの人が別の値に変えていたら（ぶつかった項目）、
// 反映せずに WbsConflictDialog で項目ごとに「案の値にする／今の値を残す」を選んでもらい、選んだ内容で反映する。
// 確認依頼の全員 OK でぶつかった項目があったときは、依頼した人がこの画面で同じように選んで、依頼の内容を反映する（確認依頼はやり直さない）。
// 前の値を持たない今ある案は、画面を開いたときの版の番号を送る。開いたあとに WBS が変わっていたら、読み直してもらう。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useToast } from "@/app/contexts/ToastContext";
import type { WbsItem, WbsSheet, WbsStatus } from "@/app/types";
import type { WbsTicketRef } from "@/app/components/wbs/WbsTicketLinkDialog";
import { WbsDiffView } from "@/app/components/wbs/WbsDiffView";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { WbsReviewRequestDialog } from "@/app/components/wbs/WbsReviewRequestDialog";
import { WbsConflictDialog } from "@/app/components/wbs/WbsConflictDialog";
import { wbsToolBtn, wbsToolBtnDisabled } from "@/app/components/wbs/wbsStyles";
import { submitOnModEnter } from "@/app/lib/submitKey";
import { appOrigin } from "@/app/lib/appOrigin";
import { applyWbsDiffEdits, buildWbsDiff, type WbsDiffEditPatch, type WbsDiffEdits } from "@/app/lib/wbsDiff";
import {
  decideWbsProposal, loadWbsEditVersion, loadWbsItemTickets, loadWbsItems, loadWbsProposal, loadWbsStatuses, shareWbsProposal, type WbsProposal,
  loadWbsProposalReview, requestWbsProposalReview, answerWbsProposalReview, cancelWbsProposalReview, wbsReviewFailText, type WbsProposalReview,
  buildWbsProposalPath, resolveWbsProposalReview, type WbsProposalConflict, type WbsConflictResolutions,
} from "@/app/lib/wbsService";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";

function receivedAtText(iso: string): string {
  if (!iso) return "";
  const d = new Date(iso);
  return `${d.getFullYear()}/${d.getMonth() + 1}/${d.getDate()} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** 1人ずつの返事の見た目 */
const ANSWER_STYLE: Record<string, { label: string; bg: string; color: string }> = {
  ok: { label: "OK", bg: "#DCFCE7", color: "#15803D" },
  pending: { label: "まだ", bg: "#F4F5F6", color: "#6B6458" },
  returned: { label: "差し戻し", bg: "#FEE2E2", color: "#B91C1C" },
};
/** KAIZEN202612-037 担当の行が直され、確認し直しを待っている人 */
const RECHECK_STYLE = { label: "確認し直し中", bg: "#FEF3C7", color: "#92400E" };

export function WbsProposalPanel({ sheet, proposalId, projectSlug, userId, canEdit, tickets, members, onDecided, onChanged, onClose }: {
  sheet: WbsSheet;
  proposalId: string;
  /** KAIZEN202612-073 確認依頼のあとに出す、案の画面の URL を作るため */
  projectSlug: string;
  /** KAIZEN202612-027 ログイン中の人の id（依頼した人・依頼された人かを見分ける） */
  userId: string;
  canEdit: boolean;
  tickets: WbsTicketRef[];
  /** 担当者の選択肢（プロジェクトのメンバー。KAIZEN202612-005） */
  members: string[];
  /** 反映した（applied = true）・取り消した（false）あと。いつもの表に戻す */
  onDecided: (applied: boolean) => void;
  /** KAIZEN202612-027 確認依頼の状態が変わったあと（帯の「確認依頼中」の印を読み直す） */
  onChanged?: () => void;
  onClose: () => void;
}) {
  const { toast } = useToast();
  const [proposal, setProposal] = useState<WbsProposal | null>(null);
  const [data, setData] = useState<{ items: WbsItem[]; statuses: WbsStatus[]; links: Map<string, string[]>; version: number | null } | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  /** KAIZEN202612-069 押して待っているのが「反映」か「取り消す」か。押したボタンにだけぐるぐるを出す */
  const [deciding, setDeciding] = useState<"apply" | "reject" | null>(null);
  /** KAIZEN202612-069 待っている確認依頼の操作。押したボタンにだけぐるぐるを出す */
  const [reviewWhat, setReviewWhat] = useState<"request" | "cancel" | "ok" | "return" | null>(null);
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
  /** KAIZEN202612-027 いちばん新しい確認依頼（終わったものも含む）。無い・SQL 未適用のときは null */
  const [review, setReview] = useState<WbsProposalReview | null>(null);
  /** 確認依頼のダイアログ */
  const [requesting, setRequesting] = useState(false);
  /** 差し戻しの理由を入れるダイアログ（null なら閉じている） */
  const [returnReason, setReturnReason] = useState<string | null>(null);
  const [reviewBusy, setReviewBusy] = useState(false);
  // BUG-05 依頼・OK・差し戻し・取り下げは await を含むので ref で二重送信を止める
  const reviewBusyRef = useRef(false);
  /** KAIZEN202612-037 「担当の項目が変更されたので、再度確認してください」のポップアップ */
  const [recheckPopup, setRecheckPopup] = useState(false);
  /** KAIZEN202612-037 確認し直しの対象の自分の行（印を付ける） */
  const [recheckRows, setRecheckRows] = useState<Set<string>>(new Set());
  /** KAIZEN202612-037 ポップアップを出した依頼と版（同じ版では1回だけ出す） */
  const recheckShownRef = useRef<string | null>(null);
  /** KAIZEN202612-085 反映のときにぶつかった項目（null ならダイアログを閉じている）と、項目ごとの選択 */
  const [conflicts, setConflicts] = useState<WbsProposalConflict[] | null>(null);
  const [choices, setChoices] = useState<WbsConflictResolutions>({});

  useEffect(() => {
    let alive = true;
    setProposal(null); setData(null); setLoadError(null); setNotice(null); setEdits({}); setReview(null);
    setRecheckPopup(false); setRecheckRows(new Set()); recheckShownRef.current = null;
    setConflicts(null); setChoices({});
    (async () => {
      // 版の番号は画面が持っている値だと古いことがあるので、開いたときに読み直す
      const [p, items, statuses, links, version, rv] = await Promise.all([
        loadWbsProposal(proposalId), loadWbsItems(sheet.id), loadWbsStatuses(sheet.id), loadWbsItemTickets(sheet.id), loadWbsEditVersion(sheet.id),
        loadWbsProposalReview(proposalId),
      ]);
      if (!alive) return;
      if (!p || p.sheetId !== sheet.id) { setLoadError("案が見つかりません（URL が違うか、見られない WBS の案です）"); return; }
      setProposal(p);
      setData({ items, statuses, links, version });
      setReview(rv);
      // 差し戻された・取り下げた・反映できなかった依頼で直していた値は、直して依頼し直せるよう、入れた状態で開く
      // KAIZEN202612-085 ぶつかった項目で自動で反映しなかった依頼は、依頼の内容のまま選んで反映するので、直した値には入れない
      if (rv && p.status === "pending" && rv.status !== "requested" && rv.status !== "applied" && rv.requestedBy === userId
        && !(rv.status === "failed" && rv.failReason === "conflict")) setEdits(rv.edits);
    })().catch(e => { if (alive) setLoadError(String(e?.message ?? e)); });
    return () => { alive = false; };
  }, [proposalId, sheet.id, userId]);

  /** 確認依頼の状態と案を読み直す（返事・取り下げ・ほかの人の操作のあと） */
  const reloadReview = useCallback(async () => {
    const [p, rv] = await Promise.all([loadWbsProposal(proposalId), loadWbsProposalReview(proposalId)]);
    if (p) setProposal(p);
    setReview(rv);
    onChanged?.();
  }, [proposalId, onChanged]);

  /** KAIZEN202612-085 WBS を読み直す（前の値を持たない案で、画面を開いたあとに WBS が変わったとき） */
  const reloadData = useCallback(async () => {
    const [items, statuses, links, version] = await Promise.all([
      loadWbsItems(sheet.id), loadWbsStatuses(sheet.id), loadWbsItemTickets(sheet.id), loadWbsEditVersion(sheet.id),
    ]);
    setData({ items, statuses, links, version });
  }, [sheet.id]);

  const ticketWbs = useMemo(() => new Map(tickets.map(t => [t.ticket.id, t.ticket.wbs])), [tickets]);
  // KAIZEN202612-027 確認依頼中は、依頼した時点の内容（固定した操作と直した値）を出す
  const activeReview = review && review.status === "requested" && proposal?.status === "pending" ? review : null;
  const myAnswer = activeReview?.answers.find(a => a.reviewerId === userId) ?? null;
  // KAIZEN202612-037 依頼先が直せるのは、直せる依頼で、まだ返事をしていない、WBS を編集できる人だけ
  const reviewerEditable = !!activeReview && activeReview.allowReviewerEdit && myAnswer?.answer === "pending" && canEdit;
  // KAIZEN202612-085 確認依頼の全員 OK でぶつかった項目があり、自動で反映しなかった依頼。依頼した人だけが、依頼の内容のまま選んで反映する
  const resolveReview = review && !activeReview && proposal?.status === "pending" && review.status === "failed"
    && review.failReason === "conflict" && review.requestedBy === userId ? review : null;
  const hasEdits = (!activeReview || reviewerEditable) && !resolveReview && Object.keys(edits).length > 0;
  // 直す元の操作。確認依頼中は依頼の今の内容、そうでなければ AI の案
  const baseOps = useMemo(() => (activeReview ? activeReview.ops : proposal?.ops ?? []), [activeReview, proposal]);
  // 直した値を重ねた操作。直していなければ元の操作のまま
  const editedOps = useMemo(() => (proposal && data ? applyWbsDiffEdits(data.items, baseOps, edits) : []), [proposal, data, baseOps, edits]);
  const ops = resolveReview ? resolveReview.ops : activeReview && !reviewerEditable ? activeReview.ops : editedOps;
  const model = useMemo(() => (proposal && data
    ? buildWbsDiff({ items: data.items, statuses: data.statuses, levels: sheet.levels, links: data.links, ticketWbs, ops })
    : null), [proposal, data, sheet.levels, ticketWbs, ops]);
  // 直す元（AI の案・確認依頼中は依頼の今の内容）の値。直した値が元と同じに戻ったら、直した印を外すのに使う
  const aiAfter = useMemo(() => (proposal && data
    ? new Map(buildWbsDiff({ items: data.items, statuses: data.statuses, levels: sheet.levels, links: data.links, ticketWbs, ops: baseOps }).rows.map(r => [r.id, r.item]))
    : new Map()), [proposal, data, sheet.levels, ticketWbs, baseOps]);
  // 「手で修正」の印。確認依頼中は、依頼の内容で直した値に、自分がいま直している値を重ねる
  const marks = useMemo<WbsDiffEdits>(() => {
    if (resolveReview) return resolveReview.edits;
    if (!activeReview) return edits;
    const out: WbsDiffEdits = { ...activeReview.edits };
    for (const [id, patch] of Object.entries(edits) as [string, WbsDiffEditPatch][]) out[id] = { ...(out[id] ?? {}), ...patch };
    return out;
  }, [activeReview, resolveReview, edits]);

  // KAIZEN202612-037 確認し直しの人が開いたら、ポップアップを出して、変わった自分の行に印を付ける（同じ版では1回だけ）
  useEffect(() => {
    if (!activeReview || !myAnswer || myAnswer.answer !== "pending" || !myAnswer.recheck) return;
    const key = `${activeReview.id}:${activeReview.version ?? ""}`;
    if (recheckShownRef.current === key) return;
    recheckShownRef.current = key;
    setRecheckRows(new Set(myAnswer.recheckItems));
    setRecheckPopup(true);
  }, [activeReview, myAnswer]);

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

  // ── KAIZEN202612-027 確認依頼 ─────────────────────────────
  /** await を含む確認依頼の操作を、二重に送らないように包む */
  const runReview = async (fn: () => Promise<void>, what: "request" | "cancel" | "ok" | "return" | null = null) => {
    if (reviewBusyRef.current) return;
    reviewBusyRef.current = true;
    setReviewBusy(true);
    setReviewWhat(what);
    try { await fn(); } finally {
      reviewBusyRef.current = false;
      setReviewBusy(false);
      setReviewWhat(null);
    }
  };

  const submitReviewRequest = async (reviewerIds: string[], allowReviewerEdit: boolean): Promise<boolean> => {
    if (!proposal || reviewBusyRef.current) return false;
    let done = false;
    await runReview(async () => {
      const r = await requestWbsProposalReview(proposal.id, reviewerIds, editedOps, edits, allowReviewerEdit);
      if (!r.ok) {
        toast(r.error, "error");
        if (r.code === "reviewing" || r.code === "decided") { setRequesting(false); await reloadReview(); }
        return;
      }
      done = true;
      // KAIZEN202612-073 ダイアログは閉じず、完了の表示（案の画面の URL）に切り替える。完了はダイアログに出すのでトーストも出さない
      setNotice(null);
      // 依頼の内容に入ったので、手元の直した値は消す（依頼中は依頼の内容を出す）
      setEdits({});
      await reloadReview();
    }, "request");
    return done;
  };

  const cancelReview = () => runReview(async () => {
    if (!activeReview) return;
    const r = await cancelWbsProposalReview(activeReview.id);
    if (!r.ok) { toast(r.error, "error"); await reloadReview(); return; }
    // 依頼の前に直していた値に戻す（もう一度直して依頼し直せるように）
    setEdits(activeReview.edits);
    toast("確認依頼を取り下げました");
    await reloadReview();
  }, "cancel");

  const answerReview = (answer: "ok" | "returned", reason?: string) => runReview(async () => {
    if (!activeReview) return;
    // KAIZEN202612-037 版の番号（SQL 未適用の環境では無い）と、直して OK のときは直した内容を送る。差し戻しでは直した値を送らない
    const edited = answer === "ok" && reviewerEditable && Object.keys(edits).length > 0;
    const opts = activeReview.version !== null
      ? { version: activeReview.version, ...(edited ? { ops: editedOps, edits } : {}) }
      : undefined;
    const r = await answerWbsProposalReview(activeReview.id, answer, reason, opts);
    if (!r.ok) {
      if (r.code === "recheck") {
        // 画面を開いている間に、ほかの人が自分の担当の行を直した（読み直したあとに同じポップアップをもう一度出さない）
        setRecheckRows(new Set(r.items ?? []));
        setRecheckPopup(true);
        recheckShownRef.current = `${activeReview.id}:${r.version ?? ""}`;
        await reloadReview();
        return;
      }
      if (r.code === "version_changed") {
        // 自分も直していて、ほかの人が先に直した。直していた値は消して、最新の内容を出す
        toast(r.error, "error");
        setEdits({});
        await reloadReview();
        return;
      }
      toast(r.error, "error"); await reloadReview(); return;
    }
    setEdits({});
    setRecheckRows(new Set());
    if (answer === "returned") {
      setReturnReason(null);
      toast("差し戻しました。依頼した人に理由を知らせました");
      await reloadReview();
      return;
    }
    if (r.result === "applied") {
      toast("全員が OK したため、WBS に反映しました（反映の前の状態はバックアップに残っています）");
      onDecided(true);
      return;
    }
    if (r.result === "failed" && r.reason === "conflict") {
      // KAIZEN202612-085 ぶつかった項目は、依頼した人が案の画面で選んで反映する
      toast("全員が OK しましたが、ぶつかった項目があるため自動では反映していません。依頼した人が選んで反映できるよう、知らせました", "error");
    } else if (r.result === "failed") {
      toast(`全員が OK しましたが、${r.failText ?? "エラーのため"}反映できませんでした。依頼した人に知らせました`, "error");
    } else {
      toast(edited ? "直した内容で OK を送りました。ほかの人の返事を待っています" : "OK を送りました。ほかの人の返事を待っています");
    }
    await reloadReview();
  }, answer === "ok" ? "ok" : "return");

  const decide = async (action: "apply" | "reject", resolutions?: WbsConflictResolutions) => {
    if (!proposal || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setDeciding(action);
    setNotice(null);
    try {
      const edited = action === "apply" && hasEdits;
      // KAIZEN202612-085 画面を開いたときの版の番号（前の値を持たない案で使う）と、ぶつかった項目の選択を送る。
      // 確認依頼でぶつかった項目があった依頼は、依頼の内容を反映する
      const r = action === "apply" && resolveReview
        ? await resolveWbsProposalReview(resolveReview.id, resolutions ?? {}, data?.version ?? null)
        : await decideWbsProposal(proposal.id, action, edited ? ops : undefined, { expectedVersion: data?.version ?? null, resolutions });
      if (r.ok) {
        setConflicts(null);
        // KAIZEN202612-015 ログだけの案は行を変えないので、バックアップも作られない
        const logOnly = ops.length === 0;
        toast(action === "apply"
          ? (logOnly
            ? "案のログを書き込みました"
            : resolutions && Object.keys(resolutions).length > 0
              ? "ぶつかった項目は選んだ値にして、案の内容で WBS を反映しました（反映の前の状態はバックアップに残っています）"
              : edited
                ? "直した値と一緒に、案の内容で WBS を反映しました（反映の前の状態はバックアップに残っています）"
                : "案の内容で WBS を反映しました（反映の前の状態はバックアップに残っています）")
          : "案を取り消しました");
        onDecided(action === "apply");
        return;
      }
      if (r.code === "conflicts" && r.conflicts && r.conflicts.length > 0) {
        // KAIZEN202612-085 ぶつかった項目を出す。前に選んだもののうち、今の値が変わっていない項目の選択は残す
        const list = r.conflicts;
        setChoices(prev => {
          const next: WbsConflictResolutions = {};
          for (const c of list) if (c.choosable && prev[c.key] && prev[c.key].token === c.token) next[c.key] = prev[c.key];
          return next;
        });
        setConflicts(list);
        if (resolutions) toast("選んだあとに値が変わった項目があります。もう一度選んでください", "error");
        return;
      }
      setConflicts(null);
      if (r.code === "stale") {
        // KAIZEN202612-085 前の値を持たない案で、画面を開いたあとに WBS が変わった。読み直して、もう一度押してもらう
        await reloadData();
        setNotice("画面を開いたあとに WBS が変わったため、反映していません。最新の内容を読み直しました。確かめてから、もう一度「この内容で反映」を押してください");
        return;
      }
      setNotice(r.code === "conflict" ? "案のあとに WBS が変わったため反映できません。AI にもう一度案を作ってもらってください" : r.error);
      // KAIZEN202612-027 ほかの人が確認依頼をしていた
      if (r.code === "reviewing") await reloadReview();
    } finally {
      busyRef.current = false;
      setBusy(false);
      setDeciding(null);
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
        // KAIZEN202612-027 確認依頼中は、依頼した時点に直していた値を印にする
        format: 1, model, edits: marks, warnings: proposal.warnings, receivedAt: proposal.createdAt, source,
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
    return <div style={{ flex: 1, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 12, color: "#A09790" }}><InlineLoading label="案を読み込み中" /></div>;
  }

  const decided = proposal.status !== "pending";
  const reviewing = !!activeReview;
  const disabledReason = decided
    ? (proposal.status === "applied" ? "この案はすでに反映されています" : "この案はすでに取り消されています")
    : reviewing ? "確認依頼中のため、反映・取り消しはできません。依頼した人が取り下げると、操作できるようになります"
    : !canEdit ? "この WBS を編集する権限が無いため、反映・取り消しはできません" : undefined;
  const source = [proposal.apiKeyName && `API連携「${proposal.apiKeyName}」`, proposal.createdByName && `キーの発行者：${proposal.createdByName}`]
    .filter(Boolean).join("・");

  const editable = canEdit && !decided && !reviewing && !resolveReview;
  const shareDisabledReason = decided
    ? (proposal.status === "applied" ? "この案はすでに反映されているため、リンクは発行できません" : "この案はすでに取り消されているため、リンクは発行できません")
    : !canEdit ? "この WBS を編集する権限が無いため、リンクは発行できません" : undefined;
  const pdfTitle = `AIからの更新の案（${sheet.name}）`;
  // KAIZEN202612-015 ログだけの案は版の番号を比べずに書き込むので、出さない
  // KAIZEN202612-085 案が変える項目が変わっていなければ反映できるので、「反映されない」とは出さない
  const versionChanged = data?.version !== null && data?.version !== undefined && data.version !== proposal.baseVersion && !decided && ops.length > 0;

  // ── KAIZEN202612-027 確認依頼のボタンと状態 ──
  const nothing = model.changedCount === 0 && model.addedCount === 0 && proposal.logs.length === 0;
  const isRequester = !!activeReview && activeReview.requestedBy === userId;
  const requestDisabledReason = !canEdit ? "この WBS を編集する権限が無いため、確認依頼はできません"
    : nothing ? "変わるところが無いため、確認依頼はできません" : undefined;
  const reviewBtn = (label: string, onClick: () => void, opts?: { disabledReason?: string; tone?: "primary" | "danger"; loading?: boolean }) => {
    const disabled = !!opts?.disabledReason || reviewBusy || busy;
    const style = disabled ? { ...wbsToolBtnDisabled, pointerEvents: "none" as const }
      : opts?.tone === "primary" ? { ...wbsToolBtn, color: "#FFFFFF", background: "#059669", border: "1px solid #059669" }
      : opts?.tone === "danger" ? { ...wbsToolBtn, color: "#B91C1C" }
      : wbsToolBtn;
    return (
      // 押せないボタンにはマウスを乗せても説明が出ないブラウザがあるので、外側の span に持たせる
      <span key={label} title={opts?.disabledReason} style={{ display: "inline-flex" }}>
        <button type="button" onClick={onClick} disabled={disabled} style={style}>{label}{opts?.loading && <BtnSpinner />}</button>
      </span>
    );
  };
  const actions = decided ? null : !reviewing ? (
    reviewBtn("確認依頼", () => setRequesting(true), { disabledReason: requestDisabledReason })
  ) : (
    <>
      {myAnswer?.answer === "pending" && reviewBtn(hasEdits ? "直して OK" : "OK", () => { void answerReview("ok"); }, { tone: "primary", loading: reviewWhat === "ok" })}
      {myAnswer?.answer === "pending" && reviewBtn("差し戻し", () => setReturnReason(""), { tone: "danger" })}
      {isRequester && reviewBtn("依頼を取り下げる", () => { void cancelReview(); }, { loading: reviewWhat === "cancel" })}
    </>
  );
  const okCount = activeReview ? activeReview.answers.filter(a => a.answer === "ok").length : 0;
  // KAIZEN202612-037 直して OK した依頼先（返事の一覧の順）
  const editedNames = activeReview ? activeReview.answers.filter(a => a.editedAt).map(a => a.reviewerName || "(名前なし)") : [];
  const lastReturned = review && !activeReview && !decided && review.status === "returned"
    ? review.answers.find(a => a.answer === "returned") ?? null : null;
  const banner = activeReview ? (
    <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", padding: "8px 12px", background: "#ECFDF5", border: "1px solid #A7F3D0", borderRadius: 8 }}>
      <span style={{ fontSize: 13, fontWeight: 800, color: "#065F46" }}>
        確認依頼中（{activeReview.answers.length}人中{okCount}人 OK）
      </span>
      <span style={{ fontSize: 11, color: "#4B4640" }}>
        {activeReview.requestedByName || "(名前なし)"} さんが {receivedAtText(activeReview.createdAt)} に依頼
      </span>
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        {activeReview.answers.map(a => {
          // KAIZEN202612-037 確認し直しの人は「確認し直し中」と出す
          const st = a.answer === "pending" && a.recheck ? RECHECK_STYLE : ANSWER_STYLE[a.answer] ?? ANSWER_STYLE.pending;
          return (
            <span key={a.reviewerId} title={a.answeredAt ? `${receivedAtText(a.answeredAt)} に返事` : a.recheck ? "担当の行が直されたため、確認し直しを待っています" : "まだ返事がありません"}
              style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, padding: "2px 8px", borderRadius: 20, background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.08)" }}>
              <span style={{ color: "#1A1714", fontWeight: 600 }}>{a.reviewerName || "(名前なし)"}</span>
              <span style={{ fontWeight: 700, padding: "0 6px", borderRadius: 10, background: st.bg, color: st.color }}>{st.label}</span>
            </span>
          );
        })}
      </div>
      {editedNames.length > 0 && (
        <span style={{ flexBasis: "100%", fontSize: 11, color: "#C2410C", fontWeight: 600 }}>
          {editedNames.map(n => `${n} さんが直しました`).join("・")}
        </span>
      )}
      <span style={{ flexBasis: "100%", fontSize: 11, color: "#6B6458" }}>
        {reviewerEditable
          ? "値を直して OK を押すと、直した内容が依頼の新しい内容になります（担当の行が変わった人は確認し直しになります）。全員が OK すると、自動で WBS に反映します。"
          : activeReview.allowReviewerEdit
            ? "WBS を編集できる依頼先は、返事をする前に値を直せます。全員が OK すると、自動で WBS に反映します。"
            : "依頼した時点の内容で固定しています（値は直せません）。全員が OK すると、自動で WBS に反映します。"}
        {myAnswer?.answer === "pending" ? (myAnswer.recheck ? "担当の項目が変更されたので、再度確認してください。" : "あなたの返事を待っています。") : ""}
      </span>
    </div>
  ) : lastReturned ? (
    <div style={{ flexShrink: 0, padding: "7px 12px", background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 8, fontSize: 12, color: "#991B1B", lineHeight: 1.7 }}>
      確認依頼が差し戻されました（{lastReturned.reviewerName || "(名前なし)"} さん：{lastReturned.reason}）。直して、もう一度依頼できます。
    </div>
  ) : resolveReview ? (
    <div style={{ flexShrink: 0, padding: "7px 12px", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8, fontSize: 12, color: "#92400E", lineHeight: 1.7 }}>
      確認依頼で全員が OK しましたが、案が変える項目をほかの人が別の値に変えていたため、自動では反映していません。
      表は確認依頼の内容（直して OK で直した値を含む）です。「この内容で反映」を押すと、ぶつかった項目を選んで反映できます（確認依頼のやり直しは要りません）。
    </div>
  ) : review && !activeReview && !decided && review.status === "failed" ? (
    <div style={{ flexShrink: 0, padding: "7px 12px", background: "#FEF2F2", border: "1px solid #FECACA", borderRadius: 8, fontSize: 12, color: "#991B1B", lineHeight: 1.7 }}>
      確認依頼で全員が OK しましたが、{wbsReviewFailText(review.failReason)}、WBS に反映できませんでした。案は反映待ちに戻っています。
      {review.failReason === "conflict" && `依頼した人（${review.requestedByName || "(名前なし)"} さん）が、この画面でぶつかった項目を選んで反映できます。`}
    </div>
  ) : null;

  return (
    <>
    <WbsDiffView
      title={decided ? `AIからの更新の案（${proposal.status === "applied" ? "反映済み" : "取り消し済み"}）` : "AIからの更新の案"}
      meta={<>受け取った日時：{receivedAtText(proposal.createdAt)}{source ? `　${source}` : ""}</>}
      model={model}
      warnings={proposal.warnings}
      notice={notice ?? (versionChanged ? "案を作ったあとに WBS が変わっています。案が変える項目がほかの人に変えられていたときは、「この内容で反映」を押したあとに、どちらの値にするかを選べます" : null)}
      logs={proposal.logs}
      canApply={canEdit && !decided && !reviewing}
      disabledReason={disabledReason}
      busy={busy || reviewBusy}
      busyAction={deciding}
      onApply={() => { void decide("apply"); }}
      onReject={() => { if (hasEdits) setConfirming("reject"); else void decide("reject"); }}
      onClose={() => { if (hasEdits) setConfirming("close"); else onClose(); }}
      edit={editable || reviewerEditable ? { statuses: data?.statuses ?? [], members, edits: marks, onEdit: handleEdit } : undefined}
      marks={marks}
      highlights={activeReview && myAnswer?.answer === "pending" && recheckRows.size > 0 ? recheckRows : undefined}
      actions={actions}
      banner={banner}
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
    {requesting && (
      <WbsReviewRequestDialog proposalId={proposal.id} onSubmit={submitReviewRequest} onClose={() => setRequesting(false)}
        requestUrl={appOrigin() && projectSlug ? `${appOrigin()}${buildWbsProposalPath(projectSlug, sheet.id, proposal.id)}` : ""} />
    )}
    {returnReason !== null && (
      <DialogShell title="差し戻し" size="md" minHeight={0} busy={reviewBusy} onClose={() => setReturnReason(null)}
        footer={<>
          <BtnSecondary onClick={() => setReturnReason(null)}>キャンセル</BtnSecondary>
          <BtnPrimary onClick={() => { void answerReview("returned", returnReason.trim()); }} disabled={!returnReason.trim()} loading={reviewWhat === "return"}>差し戻す</BtnPrimary>
        </>}>
        <p style={{ fontSize: 13, color: "#1A1714", lineHeight: 1.7 }}>
          差し戻すと、この確認依頼は終わり、案は反映待ちに戻ります。理由は依頼した人に届きます。
        </p>
        <textarea autoFocus value={returnReason} maxLength={2000} rows={4} aria-label="差し戻しの理由"
          placeholder="差し戻しの理由（必須）"
          onChange={e => setReturnReason(e.target.value)}
          onKeyDown={submitOnModEnter<HTMLTextAreaElement>(() => { void answerReview("returned", returnReason.trim()); }, { enabled: !!returnReason.trim() })}
          title="⌘/Ctrl+Enter で差し戻す"
          style={{ width: "100%", marginTop: 10, padding: "8px 10px", fontSize: 13, lineHeight: 1.6, border: "1px solid rgba(26,23,20,0.15)", borderRadius: 8, boxSizing: "border-box", resize: "vertical", fontFamily: "inherit", outline: "none" }} />
      </DialogShell>
    )}
    {recheckPopup && (
      <DialogShell title="確認し直し" size="sm" minHeight={0} onClose={() => setRecheckPopup(false)}
        footer={<BtnPrimary onClick={() => setRecheckPopup(false)}>OK</BtnPrimary>}>
        <p style={{ fontSize: 13, color: "#1A1714", lineHeight: 1.7 }}>担当の項目が変更されたので、再度確認してください。</p>
        <p style={{ fontSize: 12, color: "#6B6458", lineHeight: 1.7, marginTop: 4 }}>最新の内容を表示しています。変わったあなたの行には「確認し直し」の印が付いています。</p>
      </DialogShell>
    )}
    {conflicts && (
      <WbsConflictDialog conflicts={conflicts} statuses={data?.statuses ?? []} busy={busy}
        rowName={id => data?.items.find(i => i.id === id)?.name
          ?? (ops.find(o => o.t === "insert" && o.id === id) as { name?: string } | undefined)?.name ?? ""}
        choices={choices}
        onChoose={(c, choice) => setChoices(prev => ({ ...prev, [c.key]: { choice, token: c.token } }))}
        onSubmit={() => {
          // 選べない項目（行・親の行が消されている）は「反映しない」として送る
          const res: WbsConflictResolutions = {};
          for (const c of conflicts) {
            if (!c.choosable) res[c.key] = { choice: "current", token: c.token };
            else if (choices[c.key]) res[c.key] = choices[c.key];
          }
          void decide("apply", res);
        }}
        onClose={() => { if (!busy) setConflicts(null); }} />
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
