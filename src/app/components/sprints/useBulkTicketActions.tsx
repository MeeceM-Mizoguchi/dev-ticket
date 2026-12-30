// BRU6-002 一括操作の共通ロジック
//
// チケットの複数選択と、それに対する一括アクション（自動アサイン / スプリント移動 /
// リンクコピー / PRのリンクコピー / PR不要 / 受入OK / AIで実装 / エクスポート / 削除）をまとめたフック。もともと SprintListView にだけ実装されていたが、
// スプリント詳細のチケット一覧でも同じ機能を使うため共通化した。
// 選択状態・確認ダイアログ・進捗モーダルはすべてこのフックが持ち、呼び出し側は
// 返り値の ui を描画してチェックボックスを置くだけでよい。

import { useCallback, useMemo, useRef, useState } from "react";
import type { Sprint, SprintTicket, DevScale } from "@/app/types";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { copyText } from "@/lib/clipboard";
import { useAuth } from "@/app/contexts/AuthContext";
import { useAlert } from "@/app/contexts/AlertContext";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BulkActionBar, BULK_ACTION_BAR_CLEARANCE } from "@/app/components/sprints/BulkActionBar";
import { BulkAssignProgress, type BulkAssignPhase } from "@/app/components/sprints/BulkAssignProgress";
import { MoveToSprintDialog } from "@/app/components/sprints/MoveToSprintDialog";
import { bulkDeleteTickets, bulkMoveTickets } from "@/app/lib/bulkTicketOps";
import { exportTicketList, fetchPrLinks, type TicketExportFormat } from "@/app/lib/ticketExport";
import { fetchSkills, fetchBulkRecommendations, logRecommendationAccepted } from "@/app/lib/skillsApi";
import { detectSkillKeywords, ticketSearchText } from "@/app/lib/skills";
import { fireSlackNotify, slackTicketLink } from "@/app/utils/slackNotify";
import { AiImplementDialog } from "@/app/components/tickets/AiImplementDialog";
import { MoveToBacklogDialog } from "@/app/components/tickets/MoveToBacklogDialog";
import type { BulkImplementTicket } from "@/app/lib/apiImplementPrompt";
import { useGithubAccess } from "@/app/hooks/useGithubAccess";
import { acceptOkTicket, insertStatusHistory } from "@/app/lib/releaseAutoClose";

function estimateScale(hours: number): DevScale | null {
  if (!hours || hours <= 0) return null;
  if (hours <= 3) return "S";
  if (hours <= 8) return "M";
  if (hours <= 40) return "L";
  return "XL";
}

/** 選択したチケットの書き出しに必要な情報。渡さないとエクスポートボタンは出ない。 */
export interface BulkExportOptions {
  /** 見出し・ファイル名に使う名前（プロジェクト名など） */
  title: string;
  /** プランで許可されているか。false ならボタンは出るが押せない */
  enabled: boolean;
  getSprintName: (t: SprintTicket) => string;
  getCategoryLabel: (t: SprintTicket) => string;
  /** 出力順に並んだチケット。省略時は tickets の並び（画面の並び替えに追従させたいときに渡す） */
  order?: SprintTicket[];
}

export function useBulkTicketActions({
  tickets, moveTargets, projectId, projectSlug, projectMembers, onUpdated, onFlash, onMoved, onBeforeMove,
  exportOptions, aiImplement,
}: {
  /** 選択対象になりうるチケット（親・子を含む全件） */
  tickets: SprintTicket[];
  /** スプリント移動の移動先候補（プロジェクト内の全スプリント） */
  moveTargets?: Sprint[];
  projectId?: string | null;
  projectSlug?: string;
  projectMembers?: string[];
  onUpdated?: () => void | Promise<void>;
  /** 一括アサイン後に対象行を強調表示したい場合のコールバック */
  onFlash?: (ticketIds: string[]) => void;
  /**
   * 🌟 BRU10-077: スプリント移動が完了したときのコールバック。
   * 移動後（採番し直し後）のWBSと移動先スプリントIDを渡す。呼び出し側で
   * 移動先までスクロールして強調表示するために使う。
   * 完了ダイアログを閉じた直後に呼ぶ（ダイアログで隠れている間に強調が消えないようにするため）。
   */
  onMoved?: (movedWbs: string[], targetSprintId: string) => void;
  /** 移動先候補を遅延取得したい場合に使う。移動ダイアログを開く前に await される */
  onBeforeMove?: () => void | Promise<void>;
  /** 選択したチケットのエクスポート（CSV/Word/Markdown）。省略するとボタンを出さない */
  exportOptions?: BulkExportOptions;
  /**
   * 選んだチケットを「AIで実装」する手順書のコピー。省略するとボタンを出さない。
   * チケット詳細の「AIで実装」と同じく、編集権限のある人にだけ渡す（プランの制限なし）。
   */
  aiImplement?: { projectName: string };
}) {
  const { userOrgId, userName } = useAuth();
  const { showAlert } = useAlert();

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkAction, setBulkAction] = useState<null | "delete" | "move">(null);
  const [assignState, setAssignState] = useState<{ phase: BulkAssignPhase; current: number; total: number; message?: string } | null>(null);
  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  // 🌟 BRU10-077: 完了ダイアログを閉じたあとに実行する「移動先の強調表示」の予約
  const [pendingMoved, setPendingMoved] = useState<{ wbsList: string[]; targetSprintId: string } | null>(null);
  // 書き出し中はバーを操作できないようにする（Word は生成に少し時間がかかる）
  const [exporting, setExporting] = useState(false);
  const exportingRef = useRef(false); // BUG-05
  // PR不要の書き換え中もバーを押せなくする。state は表示用、二重実行は ref で止める（BUG-05）
  const [waiving, setWaiving] = useState(false);
  const waivingRef = useRef(false);
  // PRのリンクの取得中もバーを押せなくする。二重実行は ref で止める（BUG-05）
  const [copyingPrs, setCopyingPrs] = useState(false);
  const copyingPrsRef = useRef(false);
  // 受入OK（KAIZEN202612-113）。確認のダイアログで見せる件数は、開いた時点の選択で固定する。二重実行は ref で止める（BUG-05）
  const [acceptConfirm, setAcceptConfirm] = useState<{ ids: string[]; others: number } | null>(null);
  const [accepting, setAccepting] = useState(false);
  const acceptingRef = useRef(false);

  // 「PR不要」はチケット詳細のチェックボックスと同じ人だけに出す
  //（リポジトリが紐づいていて、GitHub 権限のマージが「書き込み」）
  const githubAccess = useGithubAccess(projectSlug);
  const canWaivePrLink = githubAccess.linked && githubAccess.perms?.merge === "write";

  const selectedTickets = useMemo(() => tickets.filter(t => selectedIds.has(t.id)), [tickets, selectedIds]);

  const clearSelection = () => setSelectedIds(new Set());
  const toggleTicket = (id: string) => setSelectedIds(prev => {
    const n = new Set(prev); n.has(id) ? n.delete(id) : n.add(id); return n;
  });
  const setSelection = (targets: SprintTicket[], checked: boolean) => setSelectedIds(prev => {
    const n = new Set(prev); targets.forEach(t => { checked ? n.add(t.id) : n.delete(t.id); }); return n;
  });

  // 親を選ぶと子も一緒に削除されるため、確認ダイアログで巻き添え件数を伝える
  const impliedChildCount = useMemo(
    () => tickets.filter(t => t.parentId && selectedIds.has(t.parentId) && !selectedIds.has(t.id)).length,
    [tickets, selectedIds],
  );

  const runBulkDelete = async () => {
    const ids = Array.from(selectedIds);
    const n = selectedTickets.length;
    try {
      await bulkDeleteTickets(ids);
      clearSelection();
      onUpdated?.();
      setSuccessMessage(`${n}件のチケットを削除しました。`);
    } catch (e) {
      showAlert("削除に失敗しました。\n\n" + String(e), "エラー");
    }
  };

  const runBulkCopyLinks = async () => {
    if (!projectSlug) { showAlert("プロジェクト情報が取得できませんでした。", "エラー"); return; }
    const targets = selectedTickets;
    if (targets.length === 0) return;
    const links = targets.map(t => `${window.location.origin}/${projectSlug}/${t.wbs}`).join("\n");
    if (await copyText(links)) {
      setSuccessMessage(`${targets.length}件のチケットのリンクをコピーしました。`);
    } else {
      showAlert("リンクのコピーに失敗しました。", "エラー");
    }
  };

  // BRU24-007 選んだチケットに紐づくPRのURLを1行1件でコピーする。
  // 並びは画面の一覧の順（order が無ければ tickets の順）、同じチケットの中はPR番号の昇順。
  // 選んだチケットだけが対象（親を選んでも、選んでいない子のPRは含めない）。
  // ticket_github_links を1回だけまとめて読む（チケットごとに API を呼ばない）
  const runBulkCopyPrLinks = async () => {
    if (copyingPrsRef.current) return;
    const source = exportOptions?.order ?? tickets;
    const seen = new Set<string>();
    const targets = source.filter(t => selectedIds.has(t.id) && !seen.has(t.id) && (seen.add(t.id), true));
    if (targets.length === 0) return;
    copyingPrsRef.current = true;
    setCopyingPrs(true);
    try {
      const prs = await fetchPrLinks(projectId, targets.map(t => t.id), { throwOnError: true });
      // 同じPRが複数のチケットに紐づいていても1回だけ出す。URL が空の行は外す
      const urls: string[] = [];
      const seenUrl = new Set<string>();
      for (const t of targets) {
        for (const pr of prs.get(t.id) ?? []) {
          const url = pr.url.trim();
          if (!url || seenUrl.has(url)) continue;
          seenUrl.add(url);
          urls.push(url);
        }
      }
      if (urls.length === 0) {
        showAlert("選んだチケットに紐づいているPRがありません。", "お知らせ");
        return;
      }
      if (await copyText(urls.join("\n"))) {
        setSuccessMessage(`${urls.length}件のPRのリンクをコピーしました。`);
      } else {
        showAlert("PRのリンクのコピーに失敗しました。", "エラー");
      }
    } catch (e) {
      showAlert("PRのリンクのコピーに失敗しました。\n\n" + String(e), "エラー");
    } finally {
      copyingPrsRef.current = false;
      setCopyingPrs(false);
    }
  };

  // 選んだチケットだけを書き換える。親を選んでも子は巻き込まない（チケット詳細の setWaived と同じ経路）
  const runBulkPrWaive = async (waived: boolean) => {
    if (waivingRef.current) return;
    const ids = Array.from(selectedIds);
    if (ids.length === 0 || !isSupabaseEnabled) return;
    waivingRef.current = true;
    setWaiving(true);
    try {
      const { error } = await supabase!.from("sprint_tickets").update({ pr_link_waived: waived }).in("id", ids);
      if (error) throw new Error(error.message);
      await onUpdated?.();
      clearSelection();
      setSuccessMessage(waived
        ? `${ids.length}件のチケットをPR不要にしました。`
        : `${ids.length}件のチケットのPR不要を外しました。`);
    } catch (e) {
      showAlert("PR不要の設定に失敗しました。\n\n" + String(e), "エラー");
    } finally {
      waivingRef.current = false;
      setWaiving(false);
    }
  };

  // KAIZEN202612-113 受入OK。選んだうち受入待ちの親チケットだけを対象にし、受入待ちでないもの・子チケットは変えない
  const openBulkAcceptOk = () => {
    const ids = selectedTickets.filter(t => !t.parentId && t.status === "verifying").map(t => t.id);
    const others = selectedTickets.length - ids.length;
    if (ids.length === 0) {
      showAlert("選んだチケットに、受入待ちのチケットがありません。", "お知らせ");
      return;
    }
    setAcceptConfirm({ ids, others });
  };

  // 1件ずつ、チケット詳細の受入OKと同じ処理（acceptOkTicket）をする。本番に入っていればクローズ、まだならリリース待ち
  const runBulkAcceptOk = async (ids: string[]) => {
    if (acceptingRef.current || ids.length === 0 || !isSupabaseEnabled) return;
    acceptingRef.current = true;
    setAccepting(true);
    try {
      const wbsOf = new Map(tickets.map(t => [t.id, t.wbs]));
      let released = 0;
      let waiting = 0;
      const failed: string[] = [];
      for (const id of ids) {
        const r = await acceptOkTicket(id);
        if (!r.ok) { failed.push(`${wbsOf.get(id) ?? id}：${r.reason}`); continue; }
        await insertStatusHistory(id, userName, r.html, r.status);
        if (r.status === "released") released++; else waiting++;
      }
      await onUpdated?.();
      clearSelection();
      const done = released + waiting;
      setSuccessMessage(`${done}件を受入OKにしました（クローズ ${released}件・リリース待ち ${waiting}件）。`
        + (failed.length > 0 ? `\n\n進めなかったチケット（${failed.length}件）：\n${failed.join("\n")}` : ""));
    } catch (e) {
      showAlert("受入OKにできませんでした。\n\n" + String(e), "エラー");
    } finally {
      acceptingRef.current = false;
      setAccepting(false);
    }
  };

  // BRU24-001-3 バックログへ戻す。対象は開いた時点の選択で固定する
  const [moveToBacklogIds, setMoveToBacklogIds] = useState<string[] | null>(null);
  const movedToBacklogRef = useRef(false);
  const closeMoveToBacklog = () => {
    setMoveToBacklogIds(null);
    if (movedToBacklogRef.current) clearSelection();
  };

  // 「AIで実装」の対象。開いた時点の選択で固定する（開いている間に一覧が更新されても手順書が変わらないように）
  const [aiImplementTickets, setAiImplementTickets] = useState<BulkImplementTicket[] | null>(null);
  const closeAiImplement = useCallback(() => setAiImplementTickets(null), []);

  const openBulkAiImplement = () => {
    // 画面に並んでいる順で実装させる（order が無ければ tickets の順）。
    // 親と一緒に選ばれた子は、親の中で実装されるので外す（同じ子を2回実装させない）
    const source = exportOptions?.order ?? tickets;
    const seen = new Set<string>();
    const list = source
      .filter(t => selectedIds.has(t.id) && !seen.has(t.id) && (seen.add(t.id), true))
      .filter(t => !(t.parentId && selectedIds.has(t.parentId)))
      .map(t => ({
        wbs: t.wbs,
        title: t.title,
        isChild: !!t.parentId,
        childCount: t.parentId ? 0 : tickets.filter(c => c.parentId === t.id).length,
      }));
    if (list.length > 0) setAiImplementTickets(list);
  };

  const runBulkExport = async (format: TicketExportFormat) => {
    if (!exportOptions) return;
    // 画面に並んでいる順で書き出す（order が無ければ tickets の順）
    const source = exportOptions.order ?? tickets;
    const seen = new Set<string>();
    const items = source
      .filter(t => selectedIds.has(t.id) && !seen.has(t.id) && (seen.add(t.id), true))
      .map(t => ({ ticket: t, sprintName: exportOptions.getSprintName(t) }));
    if (items.length === 0 || exportingRef.current) return;
    exportingRef.current = true;
    setExporting(true);
    try {
      await exportTicketList({
        format,
        title: exportOptions.title,
        items,
        getCategoryLabel: exportOptions.getCategoryLabel,
        // 関連PR（ticket_github_links）を引くのに使う
        projectId,
      });
    } catch (e) {
      showAlert("エクスポートに失敗しました。\n\n" + String(e), "エラー");
    } finally {
      exportingRef.current = false;
      setExporting(false);
    }
  };

  const runBulkMove = async (targetSprintId: string) => {
    if (!projectId) return;
    const ids = Array.from(selectedIds);
    try {
      const { moved, movedWbs } = await bulkMoveTickets({ ticketIds: ids, targetSprintId, projectId });
      const target = (moveTargets ?? []).find(s => s.id === targetSprintId);
      await onUpdated?.();
      clearSelection();
      setBulkAction(null);
      // 完了ダイアログを閉じた時点で移動先へスクロール＆強調する（BRU10-077）
      if (movedWbs.length > 0) setPendingMoved({ wbsList: movedWbs, targetSprintId });
      setSuccessMessage(`${moved}件のチケットを「${target?.name ?? "スプリント"}」へ移動しました。`);
    } catch (e) {
      showAlert("移動に失敗しました。\n\n" + String(e), "エラー");
    }
  };

  const runBulkAssign = async () => {
    if (!userOrgId) { showAlert("組織情報が取得できませんでした。", "エラー"); return; }
    const targets = selectedTickets.slice();
    if (targets.length === 0) return;

    setAssignState({ phase: "analyzing", current: 0, total: targets.length });
    try {
      const skills = await fetchSkills(userOrgId);

      const ids = targets.map(t => t.id);
      const { data: savedSkills } = isSupabaseEnabled
        ? await supabase!.from("ticket_required_skills").select("ticket_id, skill_id, importance").in("ticket_id", ids)
        : { data: [] as any[] };
      const savedByTicket = new Map<string, { skillId: string; importance: number }[]>();
      for (const r of savedSkills ?? []) {
        const arr = savedByTicket.get(r.ticket_id) ?? [];
        arr.push({ skillId: r.skill_id, importance: r.importance ?? 3 });
        savedByTicket.set(r.ticket_id, arr);
      }

      const resolved = targets.map(t => {
        let required = savedByTicket.get(t.id) ?? [];
        if (required.length === 0) {
          required = detectSkillKeywords(
            ticketSearchText({ title: t.title, description: (t.description ?? "").replace(/<[^>]*>/g, " "), prefixes: t.prefixes ?? [] }),
            skills,
          ).map(id => ({ skillId: id, importance: 3 }));
        }
        const scale = t.devScale ?? estimateScale(t.estimatedHours || 0);
        return { ticket: t, required, scale };
      });

      const { results } = await fetchBulkRecommendations({
        organizationId: userOrgId,
        candidateNames: projectMembers,
        tickets: resolved.map(r => ({
          ticketId: r.ticket.id,
          requiredSkillIds: r.required,
          devScale: r.scale,
          estimatedHours: r.ticket.estimatedHours || 0,
          priority: r.ticket.priority,
          startDate: r.ticket.startDate || null,
          dueDate: r.ticket.dueDate || null,
        })),
      });
      const byTicket = new Map(results.map(r => [r.ticketId, r]));

      setAssignState({ phase: "saving", current: 0, total: targets.length });
      const assignedIds: string[] = [];
      const notifRows: Record<string, unknown>[] = [];
      const handoverComments: Record<string, unknown>[] = [];
      let done = 0;
      for (const r of resolved) {
        const rec = byTicket.get(r.ticket.id);
        const chosen = rec?.chosen ?? null;
        if (chosen && chosen.name && isSupabaseEnabled) {
          const prev = r.ticket.assignee;
          await supabase!.from("sprint_tickets")
            .update({ assignee: chosen.name, assignees: [chosen.name], dev_scale: r.scale })
            .eq("id", r.ticket.id);
          // ★ 自動付与行(source='auto')は消さない ★ 消すと夜間バッチが翌日また生やして
          //   「消したのに戻る」ように見える。人が確定した行だけを入れ替える。
          await supabase!.from("ticket_required_skills")
            .delete().eq("ticket_id", r.ticket.id).eq("source", "manual");
          if (r.required.length > 0) {
            // 同じスキルが自動付与済みのことがあるので upsert（insert だと主キー衝突する）
            await supabase!.from("ticket_required_skills").upsert(
              r.required.map(s => ({ ticket_id: r.ticket.id, skill_id: s.skillId, importance: s.importance, source: "manual" })),
              { onConflict: "ticket_id,skill_id" },
            );
          }
          if (rec) void logRecommendationAccepted({ organizationId: userOrgId, ticketId: r.ticket.id, candidates: rec.candidates, chosen, source: rec.source });
          // すでに担当がいたチケットの付け替えは「引継ぎ」なので、コメントに履歴を残す。
          // 実績の分割は担当区間（DBトリガが記録）からの自動按分に任せる
          //（一括操作なので1件ずつ実績を確認させない。個別に直したいときはチケット詳細から）。
          if (prev && chosen.name !== prev) {
            handoverComments.push({
              id: `CMT-${Date.now()}-${r.ticket.id}`,
              ticket_id: r.ticket.id,
              user_name: userName,
              content: `<p>🔁 担当を <strong>${prev}</strong> から <strong>@${chosen.name}</strong> に引き継ぎました（一括自動アサイン）</p>`
                + `<p>実績は担当していた期間で自動按分します。</p>`,
              ticket_status: r.ticket.status,
              comment_type: "handover",
              images: [],
            });
          }
          if (chosen.name !== prev && projectSlug) {
            notifRows.push({
              user_name: chosen.name, type: "assign", title: "チケットが割り当てられました",
              body: `${r.ticket.wbs}: ${r.ticket.title}（担当: ${prev || "未割り当て"} → ${chosen.name}）`,
              ticket_id: r.ticket.id, ticket_wbs: r.ticket.wbs, ticket_title: r.ticket.title,
              project_slug: projectSlug, is_read: false,
            });
            fireSlackNotify({ recipientUserNames: [chosen.name], projectSlug, title: "チケットが割り当てられました", body: slackTicketLink(projectSlug, r.ticket.wbs, r.ticket.title) });
          }
          assignedIds.push(r.ticket.id);
        }
        done++;
        setAssignState({ phase: "saving", current: done, total: targets.length });
      }
      if (notifRows.length > 0 && isSupabaseEnabled) {
        await supabase!.from("notifications").insert(notifRows);
      }
      if (handoverComments.length > 0 && isSupabaseEnabled) {
        // 引継ぎの履歴が残らなくてもアサインそのものは成立しているので、失敗しても止めない
        const { error } = await supabase!.from("ticket_comments").insert(handoverComments);
        if (error) console.error("[handover] bulk comment insert failed:", error.message);
      }

      setAssignState(null);
      clearSelection();
      onUpdated?.();
      onFlash?.(assignedIds);
      setSuccessMessage(assignedIds.length === 0
        ? "推奨できる担当者が見つかりませんでした。スキルマスタや条件をご確認ください。"
        : `${assignedIds.length}件のチケットに担当者を自動アサインしました。`);
    } catch (e) {
      setAssignState({ phase: "error", current: 0, total: 0, message: String(e) });
    }
  };

  // 完了ダイアログを閉じる。スプリント移動の直後なら、そのタイミングで強調表示を始める。
  const closeSuccess = () => {
    setSuccessMessage(null);
    if (pendingMoved) {
      const { wbsList, targetSprintId } = pendingMoved;
      setPendingMoved(null);
      onMoved?.(wbsList, targetSprintId);
    }
  };

  const ui = (
    <>
      {/* 一番下までスクロールしたとき、最後のチケットが下部バーに隠れないための逃げ */}
      {selectedIds.size > 0 && <div aria-hidden style={{ height: BULK_ACTION_BAR_CLEARANCE, flexShrink: 0 }} />}

      <BulkActionBar
        count={selectedIds.size}
        disabled={!!assignState || exporting || waiving || copyingPrs || accepting}
        working={copyingPrs ? "copyPrs" : waiving ? "waive" : accepting ? "accept" : exporting ? "export" : null}
        onAssign={runBulkAssign}
        onMove={async () => { await onBeforeMove?.(); setBulkAction("move"); }}
        onMoveToBacklog={projectId && isSupabaseEnabled
          ? () => { movedToBacklogRef.current = false; setMoveToBacklogIds(Array.from(selectedIds)); }
          : undefined}
        onCopyLinks={runBulkCopyLinks}
        onCopyPrLinks={projectId && isSupabaseEnabled ? (() => void runBulkCopyPrLinks()) : undefined}
        onPrWaive={canWaivePrLink && isSupabaseEnabled ? (waived => void runBulkPrWaive(waived)) : undefined}
        // 受入OKは「AIで実装」と同じ人（チケットを編集できる人）にだけ出す
        onAcceptOk={aiImplement && projectId && isSupabaseEnabled ? openBulkAcceptOk : undefined}
        onAiImplement={aiImplement && projectId && isSupabaseEnabled ? openBulkAiImplement : undefined}
        onExport={exportOptions ? runBulkExport : undefined}
        exportEnabled={exportOptions?.enabled ?? true}
        onDelete={() => setBulkAction("delete")}
        onClear={clearSelection}
      />

      {bulkAction === "delete" && (
        <ConfirmDialog
          title="チケットの一括削除"
          message={`選択した ${selectedTickets.length}件 のチケットを削除します。`
            + (impliedChildCount > 0 ? `\n（子チケット ${impliedChildCount}件 も一緒に削除されます）` : "")}
          confirmLabel="削除する"
          onConfirm={runBulkDelete}
          onClose={() => setBulkAction(null)}
        />
      )}

      {acceptConfirm && (
        <ConfirmDialog
          title="受入OKの確認"
          message={`受入待ちの ${acceptConfirm.ids.length}件を受入OKにします。`
            + (acceptConfirm.others > 0 ? `（受入待ちでない ${acceptConfirm.others}件はそのままにします）` : "")
            + "\n本番に入っているチケットはクローズ、まだ入っていないチケットはリリース待ちにします。"}
          confirmLabel="受入OKにする"
          confirmColor="#059669"
          hasWarningText={false}
          onConfirm={() => runBulkAcceptOk(acceptConfirm.ids)}
          onClose={() => setAcceptConfirm(null)}
        />
      )}

      {moveToBacklogIds && projectId && (
        <MoveToBacklogDialog
          ticketIds={moveToBacklogIds}
          projectId={projectId}
          projectSlug={projectSlug}
          onMoved={() => { movedToBacklogRef.current = true; return onUpdated?.(); }}
          onClose={closeMoveToBacklog}
        />
      )}

      {aiImplementTickets && aiImplement && projectId && (
        <AiImplementDialog
          tickets={aiImplementTickets}
          projectId={projectId}
          projectName={aiImplement.projectName}
          onClose={closeAiImplement}
        />
      )}

      {bulkAction === "move" && (
        <MoveToSprintDialog
          sprints={moveTargets ?? []}
          count={selectedTickets.length}
          onClose={() => setBulkAction(null)}
          onConfirm={runBulkMove}
        />
      )}

      {assignState && (
        <BulkAssignProgress
          phase={assignState.phase}
          current={assignState.current}
          total={assignState.total}
          message={assignState.message}
          onClose={() => setAssignState(null)}
        />
      )}

      {successMessage && (
        <DialogShell
          title="完了"
          onClose={closeSuccess}
          size="sm"
          footer={<BtnPrimary onClick={closeSuccess}>OK</BtnPrimary>}
        >
          <p style={{ fontSize: 13, color: "#1A1714", margin: 0, lineHeight: 1.5, whiteSpace: "pre-wrap" }}>{successMessage}</p>
        </DialogShell>
      )}
    </>
  );

  return { selectedIds, selectedCount: selectedIds.size, clearSelection, toggleTicket, setSelection, ui };
}
