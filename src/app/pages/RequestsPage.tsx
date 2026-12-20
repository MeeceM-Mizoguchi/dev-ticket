// ENHA2-060 依頼リスト。
//
// 人への依頼を登録し、依頼者・依頼先・関連の全員で同じ依頼を見ながら進める。
// 見られるのは依頼者・依頼先・関連の人だけ（DB の権限が決める。オーナー・管理者も例外にしない）。
//
//   ・タブは「自分への依頼」「関連」「自分が出した依頼」。件数は未完了のもの
//   ・完了と取り下げは、ふだんは隠す（「完了・取り下げも表示」で出す）
//   ・/requests?id={依頼のid} で、その依頼の詳細を開く（ベルのお知らせ・コピーしたリンク）
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import { Check, Inbox, Plus, Send, Users } from "lucide-react";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { BtnSpinner, PageLoader } from "@/app/components/shared/PageLoader";
import { BULK_ACTION_BAR_CLEARANCE } from "@/app/components/sprints/BulkActionBar";
import { RequestTable } from "@/app/components/requests/RequestTable";
import { RequestBulkBar } from "@/app/components/requests/RequestBulkBar";
import { RequestCreateDialog } from "@/app/components/requests/RequestCreateDialog";
import { RequestDetailPanel } from "@/app/components/requests/RequestDetailPanel";
import { copyText } from "@/lib/clipboard";
import {
  OTHER_PROJECT_LABEL, bulkRequests, canDelete, canHold, canWithdraw, duplicateEmails, isAssignee, isFinished,
  isRequester, loadRequestOptions, loadRequests, requestUrl,
  type BulkAction, type RequestOptions, type WorkRequest,
} from "@/app/lib/requests";

type Tab = "assigned" | "related" | "requested";

const TABS: { value: Tab; label: string; icon: typeof Inbox; empty: string }[] = [
  { value: "assigned", label: "自分への依頼", icon: Inbox, empty: "自分への依頼はありません" },
  { value: "related", label: "関連", icon: Users, empty: "関連に入っている依頼はありません" },
  { value: "requested", label: "自分が出した依頼", icon: Send, empty: "自分が出した依頼はありません" },
];

const BULK_META: Record<BulkAction, { title: string; verb: string; can: (r: WorkRequest, userId: string) => boolean; reason: string }> = {
  hold: { title: "まとめて保留にする", verb: "保留にします", can: canHold, reason: "依頼者か依頼先で、未対応・対応中の依頼だけが対象です" },
  withdraw: { title: "まとめて取り下げる", verb: "取り下げます", can: canWithdraw, reason: "自分が出した依頼で、完了・取り下げでないものだけが対象です" },
  delete: { title: "まとめて削除", verb: "削除します", can: canDelete, reason: "自分が出した依頼だけが対象です" },
};

/** ほかの人の変更を拾うため、画面を開いている間は読み直す */
const RELOAD_INTERVAL_MS = 60_000;

export function RequestsPage() {
  const { userId, userName } = useAuth();
  const { toast } = useToast();
  const [searchParams, setSearchParams] = useSearchParams();
  const openId = searchParams.get("id");

  const [rows, setRows] = useState<WorkRequest[]>([]);
  const [options, setOptions] = useState<RequestOptions | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  /** 一度でも読めたら、読み直しの間も一覧をスピナーで隠さない */
  const initializedRef = useRef(false);
  const rootRef = useRef<HTMLDivElement>(null);

  const [tab, setTab] = useState<Tab>("assigned");
  const [showFinished, setShowFinished] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [creating, setCreating] = useState(false);
  const [bulk, setBulk] = useState<BulkAction | null>(null);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkRef = useRef(false);
  /** URL の id が見られない依頼だったとき */
  const [missingId, setMissingId] = useState<string | null>(null);

  // 選べるプロジェクトと人（API）は、依頼の操作では変わらない。
  // 操作のあとの読み直しでは読まず、開いたときと、戻ってきたとき・一定間隔のときだけ裏で読む（KAIZEN202612-018）
  const optionsRunRef = useRef(0);
  /** 最初の候補の読み込みが終わったか（失敗も含む）。終わるまでは、プロジェクト名が「—」にならないよう一覧を出さない */
  const [optionsTried, setOptionsTried] = useState(false);
  const refreshOptions = useCallback(async () => {
    const run = ++optionsRunRef.current;
    try {
      const opts = await loadRequestOptions();
      if (run === optionsRunRef.current) setOptions(opts);
    } catch {
      // 前に読めた候補のまま使う。読めていなければ、登録を押したときに読み直す
    } finally {
      setOptionsTried(true);
    }
  }, []);

  const loadRunRef = useRef(0);
  /** 一覧を読み直す。操作のあとはこれだけを待つ */
  const load = useCallback(async () => {
    const run = ++loadRunRef.current;
    const [list] = await Promise.allSettled([loadRequests()]);
    if (run !== loadRunRef.current) return null;
    if (list.status === "fulfilled") {
      setRows(list.value);
      setLoadError(null);
      initializedRef.current = true;
    } else if (!initializedRef.current) {
      setLoadError(list.reason instanceof Error ? list.reason.message : "読み込めませんでした");
    }
    setLoading(false);
    return list.status === "fulfilled" ? list.value : null;
  }, []);

  // 一覧と候補は同時に読み始める
  useEffect(() => { load(); void refreshOptions(); }, [load, refreshOptions]);

  // 戻ってきたとき（別のアプリ・タブから）と、開いている間の一定間隔で読み直す
  useEffect(() => {
    const visible = () => document.visibilityState === "visible" && rootRef.current?.offsetParent !== null;
    const onBack = () => { if (visible()) { load(); void refreshOptions(); } };
    const timer = window.setInterval(onBack, RELOAD_INTERVAL_MS);
    document.addEventListener("visibilitychange", onBack);
    window.addEventListener("focus", onBack);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", onBack);
      window.removeEventListener("focus", onBack);
    };
  }, [load, refreshOptions]);

  const projectName = useCallback((id: string | null) => {
    if (!id) return OTHER_PROJECT_LABEL;
    return [...(options?.projects ?? []), ...(options?.otherProjects ?? [])].find(p => p.id === id)?.name ?? "—";
  }, [options]);
  const emails = useMemo(() => duplicateEmails(options?.people ?? [], userName), [options, userName]);

  const inTab = useCallback((r: WorkRequest, t: Tab) =>
    t === "requested" ? isRequester(r, userId)
      : t === "assigned" ? isAssignee(r, userId)
        : r.related.some(p => p.id === userId), [userId]);

  const counts = useMemo(() => Object.fromEntries(TABS.map(t =>
    [t.value, rows.filter(r => inTab(r, t.value) && !isFinished(r)).length])) as Record<Tab, number>, [rows, inTab]);
  const visible = useMemo(() => rows.filter(r => inTab(r, tab) && (showFinished || !isFinished(r))), [rows, tab, showFinished, inTab]);
  const finishedHidden = useMemo(() => rows.filter(r => inTab(r, tab) && isFinished(r)).length, [rows, tab, inTab]);

  // 選んでいるのは、いま見えている依頼だけ（読み直しで消えた・隠れたものは外す）
  const selectedRows = useMemo(() => visible.filter(r => selected.has(r.id)), [visible, selected]);
  const clearSelection = useCallback(() => setSelected(new Set()), []);
  const changeTab = (t: Tab) => { setTab(t); clearSelection(); };

  const toggle = (id: string) => setSelected(cur => {
    const next = new Set(cur);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const toggleAll = () => setSelected(visible.length > 0 && visible.every(r => selected.has(r.id)) ? new Set() : new Set(visible.map(r => r.id)));

  // ── 詳細を開く・閉じる（URL の ?id= に持つ） ──
  const openDetail = (id: string) => setSearchParams(p => { const n = new URLSearchParams(p); n.set("id", id); return n; }, { replace: true });
  const closeDetail = useCallback(() => {
    setMissingId(null);
    setSearchParams(p => { const n = new URLSearchParams(p); n.delete("id"); return n; }, { replace: true });
  }, [setSearchParams]);
  const openRow = openId ? rows.find(r => r.id === openId) ?? null : null;

  // 手元に無い依頼を開こうとしたら、読み直してから「見られない」と判断する（登録されたばかりの依頼など）
  const checkedRef = useRef<string | null>(null);
  useEffect(() => {
    if (!openId || loading || openRow || checkedRef.current === openId) return;
    checkedRef.current = openId;
    (async () => {
      const list = await load();
      if (list && !list.some(r => r.id === openId)) setMissingId(openId);
    })();
  }, [openId, loading, openRow, load]);
  useEffect(() => { if (!openId) checkedRef.current = null; }, [openId]);

  // ── 一括の操作 ──
  const copyLinks = async () => {
    const ok = await copyText(selectedRows.map(r => requestUrl(r.id)).join("\n"));
    toast(ok ? `${selectedRows.length}件のリンクをコピーしました` : "コピーできませんでした", ok ? undefined : "error");
  };
  const bulkTargets = bulk ? selectedRows.filter(r => BULK_META[bulk].can(r, userId)) : [];
  const runBulk = async () => {
    if (!bulk || bulkRef.current || bulkTargets.length === 0) return;
    bulkRef.current = true;
    setBulkBusy(true);
    try {
      const { done, skipped } = await bulkRequests(bulkTargets.map(r => r.id), bulk);
      const skippedAll = skipped + (selectedRows.length - bulkTargets.length);
      const verb = bulk === "hold" ? "保留にしました" : bulk === "withdraw" ? "取り下げました" : "削除しました";
      toast(`${done}件を${verb}${skippedAll > 0 ? `（${skippedAll}件は対象外）` : ""}`);
      setBulk(null);
      clearSelection();
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : "処理に失敗しました", "error");
    } finally {
      bulkRef.current = false;
      setBulkBusy(false);
    }
  };

  const startCreate = () => {
    if (!options) {
      toast("依頼先の候補を読み込めていません。少し待ってから、もう一度お試しください", "error");
      void refreshOptions();
      return;
    }
    setCreating(true);
  };

  if ((loading || !optionsTried) && !initializedRef.current) return <PageLoader label="依頼リストを読み込み中" />;

  return (
    <div ref={rootRef} data-requests-page="" style={{ padding: "24px 24px 40px" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12, marginBottom: 14 }}>
        <div>
          <h1 style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", display: "flex", alignItems: "center", gap: 8, margin: "0 0 4px" }}>
            <Send style={{ width: 18, height: 18, color: "#059669" }} />依頼リスト
          </h1>
          <p style={{ fontSize: 12, color: "#A09790", margin: 0 }}>人への依頼を、依頼者・依頼先・関連の全員で同じ内容を見ながら進めます</p>
        </div>
        <button type="button" onClick={startCreate} data-request-new=""
          style={{ display: "inline-flex", alignItems: "center", gap: 6, padding: "9px 16px", fontSize: 12.5, fontWeight: 700, color: "#FFF", background: "#059669", border: "none", borderRadius: 10, cursor: "pointer", boxShadow: "0 2px 8px rgba(5,150,105,0.25)", flexShrink: 0, fontFamily: "inherit" }}>
          <Plus style={{ width: 14, height: 14 }} />依頼を登録
        </button>
      </div>

      <div style={{ display: "flex", alignItems: "flex-end", gap: 12, borderBottom: "1px solid rgba(26,23,20,0.09)", marginBottom: 14 }}>
        <div style={{ display: "flex", gap: 2 }}>
          {TABS.map(({ value, label, icon: Icon }) => {
            const on = tab === value;
            return (
              <button key={value} type="button" onClick={() => changeTab(value)} data-request-tab={value}
                style={{
                  display: "flex", alignItems: "center", gap: 6, padding: "9px 14px", fontSize: 12.5, fontWeight: on ? 800 : 600,
                  fontFamily: "inherit", border: "none", background: "transparent", cursor: "pointer",
                  color: on ? "#059669" : "#6B6458", borderBottom: on ? "2px solid #059669" : "2px solid transparent", marginBottom: -1,
                }}>
                <Icon style={{ width: 13, height: 13 }} />{label}
                <span data-count="" title="未完了の件数"
                  style={{ fontSize: 10, fontWeight: 700, fontFamily: "var(--font-mono)", borderRadius: 99, padding: "1px 7px", color: on ? "#059669" : "#A09790", background: on ? "#ECFDF5" : "#F4F5F6", border: `1px solid ${on ? "#A7F3D0" : "rgba(26,23,20,0.06)"}` }}>
                  {counts[value]}
                </span>
              </button>
            );
          })}
        </div>
        <button type="button" onClick={() => { setShowFinished(v => !v); clearSelection(); }} data-show-finished=""
          style={{ marginLeft: "auto", marginBottom: 6, display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11.5, fontWeight: 600, color: "#6B6458", cursor: "pointer", padding: "6px 10px", background: "#FFF", border: "1px solid rgba(26,23,20,0.1)", borderRadius: 8, fontFamily: "inherit" }}>
          <span style={{ width: 14, height: 14, borderRadius: 4, display: "flex", alignItems: "center", justifyContent: "center", background: showFinished ? "#059669" : "#FFF", border: showFinished ? "none" : "1.5px solid rgba(26,23,20,0.18)" }}>
            {showFinished && <Check style={{ width: 10, height: 10, color: "#FFF" }} />}
          </span>
          完了・取り下げも表示{!showFinished && finishedHidden > 0 && `（${finishedHidden}件）`}
        </button>
      </div>

      {loadError ? (
        <div style={{ background: "#FFF", border: "1px solid #FECACA", borderRadius: 12, padding: "28px 20px", textAlign: "center" }}>
          <p style={{ fontSize: 13, color: "#DC2626", fontWeight: 700, margin: "0 0 6px" }}>依頼リストを読み込めませんでした</p>
          <p style={{ fontSize: 12, color: "#A09790", margin: "0 0 14px" }}>{loadError}</p>
          <BtnSecondary onClick={() => load()}>もう一度読み込む</BtnSecondary>
        </div>
      ) : visible.length === 0 ? (
        <div style={{ background: "#FFF", border: "1px dashed rgba(26,23,20,0.12)", borderRadius: 12, padding: "56px 20px", textAlign: "center" }}>
          <Send style={{ width: 26, height: 26, color: "#D5D0CB", margin: "0 auto 10px", display: "block" }} />
          <p style={{ fontSize: 13, color: "#6B6458", fontWeight: 600, margin: 0 }}>{TABS.find(t => t.value === tab)!.empty}</p>
          {!showFinished && finishedHidden > 0 && (
            <p style={{ fontSize: 12, color: "#A09790", margin: "6px 0 0" }}>完了・取り下げの依頼が{finishedHidden}件あります</p>
          )}
        </div>
      ) : (
        <RequestTable rows={visible} selected={selected} onToggle={toggle} onToggleAll={toggleAll}
          onOpen={openDetail} openId={openId} projectName={projectName} emails={emails} />
      )}

      {selectedRows.length > 0 && <div style={{ height: BULK_ACTION_BAR_CLEARANCE }} />}
      <RequestBulkBar count={selectedRows.length} disabled={bulkBusy} onCopyLinks={copyLinks}
        onHold={() => setBulk("hold")} onWithdraw={() => setBulk("withdraw")} onDelete={() => setBulk("delete")}
        onClear={clearSelection} />

      {bulk && (
        <DialogShell title={BULK_META[bulk].title} size="sm" busy={bulkBusy} onClose={() => setBulk(null)}
          footer={<>
            <BtnSecondary onClick={() => setBulk(null)} disabled={bulkBusy}>キャンセル</BtnSecondary>
            <button type="button" onClick={runBulk} disabled={bulkBusy || bulkTargets.length === 0} data-bulk-confirm=""
              style={{ padding: "9px 20px", fontSize: 13, fontWeight: 700, color: "#FFF", border: "none", borderRadius: 10, fontFamily: "inherit",
                background: bulkBusy || bulkTargets.length === 0 ? "#D1D5DB" : bulk === "delete" ? "#DC2626" : "#059669",
                cursor: bulkBusy || bulkTargets.length === 0 ? "not-allowed" : "pointer" }}>
              {bulk === "delete" ? "削除する" : bulk === "hold" ? "保留にする" : "取り下げる"}{bulkBusy && <BtnSpinner />}
            </button>
          </>}>
          <div data-bulk-dialog={bulk} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            {bulkTargets.length > 0 ? (
              <p style={{ fontSize: 14, color: "#1A1714", lineHeight: 1.7, margin: 0 }}>{bulkTargets.length}件を{BULK_META[bulk].verb}。</p>
            ) : (
              <p style={{ fontSize: 14, color: "#DC2626", fontWeight: 700, lineHeight: 1.7, margin: 0 }}>選んだ依頼は、すべて対象外です。</p>
            )}
            {bulkTargets.length < selectedRows.length && (
              <p style={{ fontSize: 12.5, color: "#B45309", background: "#FFFBEB", border: "1px solid #FDE68A", borderRadius: 8, padding: "8px 10px", margin: 0, lineHeight: 1.6 }}>
                {selectedRows.length}件中{selectedRows.length - bulkTargets.length}件は対象外です。{BULK_META[bulk].reason}。
              </p>
            )}
            {bulk === "delete" && bulkTargets.length > 0 && (
              <p style={{ fontSize: 12.5, color: "#DC2626", lineHeight: 1.6, margin: 0 }}>削除した依頼は全員のリストから消え、元に戻せません。ログも消えます。</p>
            )}
          </div>
        </DialogShell>
      )}

      {creating && options && (
        <RequestCreateDialog options={options} userName={userName} onClose={() => setCreating(false)}
          onCreated={id => { setCreating(false); changeTab("requested"); load().then(() => openDetail(id)); }} />
      )}

      {openRow && (
        <RequestDetailPanel key={openRow.id} request={openRow} projectName={projectName(openRow.projectId)}
          project={openRow.projectId ? [...(options?.projects ?? []), ...(options?.otherProjects ?? [])].find(p => p.id === openRow.projectId) ?? null : null}
          people={options?.people ?? []} emails={emails} userId={userId}
          onClose={closeDetail} onChanged={load} onDeleted={() => { closeDetail(); load(); }} />
      )}

      {missingId && missingId === openId && (
        <DialogShell title="依頼を開けません" size="sm" minHeight={0} onClose={closeDetail}
          footer={<BtnSecondary onClick={closeDetail}>閉じる</BtnSecondary>}>
          <p data-request-missing="" style={{ fontSize: 14, color: "#1A1714", lineHeight: 1.7, margin: 0 }}>この依頼は見られません。</p>
          <p style={{ fontSize: 12, color: "#A09790", lineHeight: 1.7, margin: 0 }}>削除されたか、依頼者・依頼先・関連のどれにも入っていない依頼です。</p>
        </DialogShell>
      )}
    </div>
  );
}
