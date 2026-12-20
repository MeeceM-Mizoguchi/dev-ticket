// KAIZEN202612-012 WBS の行のログ（作業の経過・やり取り）を見る・書くポップアップ。
//
// 行の「項目」セルの右端のボタン（data-wbs-log-btn）の下に開く。下に入りきらないときは上に開く。
// 表の枠（overflow で切る枠）に切られないよう、body の直下に出して position: fixed で置き、
// 画面のスクロール（capture）と大きさの変更で置き直す。
// 外を押す・Esc・✕ で閉じる。「外を押した」の判定には、ポップアップのほかに
// RichEditor の候補の一覧（data-mention-suggestion。body の直下に出る）と、開いたボタン自身を入れない。
// リンクのプレビュー（バックログ・Wiki・議事録・ファイル）はポップアップより手前に開き、
// 開いている間はポップアップを閉じない（プレビューの中を押したり Esc で閉じたりしても、ログに戻れるように）。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { MessageSquare, X } from "lucide-react";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { usePreviewPanel } from "@/app/contexts/PreviewPanelContext";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { RichEditor } from "@/app/components/shared/RichEditor";
import { isBlankRichText } from "@/app/lib/helpers";
import {
  createWbsItemLog, deleteWbsItemLog, loadWbsItemLogs, updateWbsItemLog, wbsWriteFailMessage, type WbsItemLog,
} from "@/app/lib/wbsService";
import { notifyWbsLogMentions, type WbsLogNotifyBase } from "@/app/lib/wbsLogNotify";
import { WBS_COLORS } from "./wbsStyles";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";

/**
 * 重なりの順。モーダル（DialogShell は 300〜）より上、リンクのプレビュー（900〜）とトースト（9999）より下。
 * RichEditor の候補の一覧（9999）はこれより手前に出る
 */
const POPOVER_Z = 800;
const POPOVER_W = 400;
/** ポップアップの高さの上限。中身が多いときは、ログの一覧の部分がスクロールする */
const POPOVER_MAX_H = 520;
/** ボタンとの間 */
const GAP = 4;
/** 画面の端との間 */
const MARGIN = 8;

/** 開いているボタンを探す目印（WbsTable の「項目」セルのログのボタンに付ける） */
export const WBS_LOG_BTN_ATTR = "data-wbs-log-btn";

/** 書きかけの本文。閉じて開き直しても残す（画面を読み直すと消える） */
const drafts = new Map<string, string>();

function pad2(n: number) { return String(n).padStart(2, "0"); }

/** YYYY/MM/DD HH:mm */
function formatLogTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 登録したあとに直したか（同じ登録の中でのずれは数えない） */
function isEdited(log: WbsItemLog): boolean {
  const c = new Date(log.createdAt).getTime();
  const u = new Date(log.updatedAt).getTime();
  return Number.isFinite(c) && Number.isFinite(u) && u - c > 1000;
}

function findAnchor(itemId: string): HTMLElement | null {
  if (typeof document === "undefined") return null;
  const esc = typeof CSS !== "undefined" && CSS.escape ? CSS.escape(itemId) : itemId;
  return document.querySelector<HTMLElement>(`[${WBS_LOG_BTN_ATTR}="${esc}"]`);
}

const smallBtn = {
  height: 24, padding: "0 10px", fontSize: 11, fontWeight: 700, borderRadius: 6, cursor: "pointer",
  border: "1px solid rgba(26,23,20,0.14)", background: "#FFFFFF", color: "#3F3A33",
} as const;

const linkBtn = {
  padding: 0, fontSize: 11, color: WBS_COLORS.subText, background: "transparent", border: "none", cursor: "pointer",
} as const;

export function WbsItemLogPopover({ projectId, projectSlug, sheetId, sheetName, itemId, itemName, members, onOpenTicket, onCountChange, canEdit, onClose }: {
  projectId: string;
  projectSlug: string;
  sheetId: string;
  sheetName: string;
  itemId: string;
  itemName: string;
  /** メンションの候補（プロジェクトのメンバー） */
  members: string[];
  /** 本文の # チケットのリンクを押したとき。チケットの番号を渡す */
  onOpenTicket: (wbs: string) => void;
  /** 件数が変わったとき（読んだ・登録した・削除した） */
  onCountChange: (itemId: string, count: number) => void;
  /**
   * KAIZEN202612-036 WBS が「編集」の人か。false（閲覧のみ）のときは入力欄と編集・削除のボタンを出さず、読むだけにする
   * （DB の決まりでも、ログを書けるのは WBS を編集できる人だけ）
   */
  canEdit: boolean;
  onClose: () => void;
}) {
  const { userId, userName } = useAuth();
  const { toast } = useToast();
  const { target: previewTarget, open: openPreview } = usePreviewPanel();
  const { tickets, backlogItems, wikiItems, minuteItems, fileItems } = useLinkSuggestions(projectId);

  const [logs, setLogs] = useState<WbsItemLog[] | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [draft, setDraftState] = useState(() => drafts.get(itemId) ?? "");
  const setDraft = useCallback((v: string) => {
    setDraftState(v);
    if (isBlankRichText(v)) drafts.delete(itemId); else drafts.set(itemId, v);
  }, [itemId]);
  // BUG-05 登録・保存・削除は await を含むので ref で二重送信を止める。state はボタンの表示用
  const postingRef = useRef(false);
  const [posting, setPosting] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editDraft, setEditDraft] = useState("");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  const popRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  // 次の描画で一覧を一番下まで送る（開いたとき・登録したとき）
  const stickBottomRef = useRef(true);

  // ── 読み込み ──────────────────────────────────────────────
  useEffect(() => {
    let alive = true;
    loadWbsItemLogs(sheetId, itemId).then(list => {
      if (!alive) return;
      if (list === null) { setLoadError(true); setLogs([]); return; }
      stickBottomRef.current = true;
      setLogs(list);
    });
    return () => { alive = false; };
  }, [sheetId, itemId]);

  useEffect(() => { if (logs && !loadError) onCountChange(itemId, logs.length); }, [logs]); // eslint-disable-line react-hooks/exhaustive-deps

  // 一番下まで送る。本文の表示（RichEditor）は描画のあとに高さが伸びるので、少し待ってからもう一度送る
  useLayoutEffect(() => {
    if (!stickBottomRef.current || !logs) return;
    stickBottomRef.current = false;
    const toBottom = () => { const el = listRef.current; if (el) el.scrollTop = el.scrollHeight; };
    toBottom();
    const raf = requestAnimationFrame(toBottom);
    const timer = window.setTimeout(toBottom, 150);
    return () => { cancelAnimationFrame(raf); window.clearTimeout(timer); };
  }, [logs]);

  // ── 置き場所 ──────────────────────────────────────────────
  // top・left・高さの上限は React の style に入れず、ここで直接書く（描画のたびに上書きされないように）
  const place = useCallback(() => {
    const el = popRef.current;
    if (!el) return;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const width = Math.min(POPOVER_W, vw - MARGIN * 2);
    el.style.width = `${width}px`;
    const anchor = findAnchor(itemId);
    const rect = anchor?.isConnected ? anchor.getBoundingClientRect() : null;
    // 中身に合わせた高さ（上限つき）を測る
    el.style.maxHeight = `${Math.min(POPOVER_MAX_H, vh - MARGIN * 2)}px`;
    const h = el.offsetHeight;
    let top: number;
    let maxH: number;
    let left: number;
    if (!rect) {
      // ボタンが表に無い（絞り込みで隠れている など）ときは、画面の中央に出す
      maxH = Math.min(POPOVER_MAX_H, vh - MARGIN * 2);
      top = Math.max(MARGIN, (vh - Math.min(h, maxH)) / 2);
      left = Math.max(MARGIN, (vw - width) / 2);
    } else {
      const below = vh - rect.bottom - GAP - MARGIN;
      const above = rect.top - GAP - MARGIN;
      if (h <= below || below >= above) {
        maxH = Math.min(POPOVER_MAX_H, Math.max(below, 120));
        top = rect.bottom + GAP;
      } else {
        maxH = Math.min(POPOVER_MAX_H, above);
        top = rect.top - GAP - Math.min(h, maxH);
      }
      // ボタンの右端に揃え、画面の外へ出ないようにする
      left = Math.min(Math.max(MARGIN, rect.right - width), vw - width - MARGIN);
    }
    el.style.maxHeight = `${maxH}px`;
    el.style.top = `${Math.max(MARGIN, top)}px`;
    el.style.left = `${left}px`;
    el.style.visibility = "visible";
  }, [itemId]);

  // 中身が変わるたび（読み込み・入力で高さが伸びたとき）に置き直す
  useLayoutEffect(() => { place(); });

  useEffect(() => {
    const onMove = () => place();
    window.addEventListener("scroll", onMove, true);
    window.addEventListener("resize", onMove);
    return () => {
      window.removeEventListener("scroll", onMove, true);
      window.removeEventListener("resize", onMove);
    };
  }, [place]);

  // ── 閉じる（外を押す・Esc） ────────────────────────────────
  const previewOpenRef = useRef(false);
  previewOpenRef.current = !!previewTarget;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (previewOpenRef.current) return;
      const t = e.target as Node | null;
      if (!t) return;
      if (popRef.current?.contains(t)) return;
      const el = t instanceof Element ? t : t.parentElement;
      // 候補の一覧は body の直下に出るので、ポップアップの中ではない
      if (el?.closest("[data-mention-suggestion]")) return;
      // 開いたボタン自身は、ボタンの側で開閉する
      const anchor = findAnchor(itemId);
      if (anchor && el && anchor.contains(el)) return;
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      // 候補の一覧・プレビューが開いているときは、そちらを先に閉じる
      if (previewOpenRef.current || document.querySelector("[data-mention-suggestion]")) return;
      // 全画面（WbsWorkspace）など、ほかの Esc の処理に渡さない
      e.preventDefault();
      onCloseRef.current();
    };
    document.addEventListener("mousedown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [itemId]);

  // ── 登録・編集・削除 ──────────────────────────────────────
  const notifyBase: WbsLogNotifyBase = { projectSlug, sheetId, sheetName, itemId, itemName, fromUserName: userName };

  const canSubmit = canEdit && !posting && !isBlankRichText(draft) && !!userId && !loadError;
  const handleSubmit = async () => {
    if (!canEdit || postingRef.current || isBlankRichText(draft) || !userId || loadError) return;
    postingRef.current = true;
    setPosting(true);
    try {
      const created = await createWbsItemLog({ sheetId, itemId, body: draft, authorId: userId, authorName: userName });
      if (!created) { toast(wbsWriteFailMessage("ログを登録できませんでした"), "error"); return; }
      stickBottomRef.current = true;
      setLogs(prev => [...(prev ?? []), created]);
      setDraft("");
      void notifyWbsLogMentions(notifyBase, created.body, members);
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  };

  const startEdit = (log: WbsItemLog) => {
    setConfirmDeleteId(null);
    setEditingId(log.id);
    setEditDraft(log.body);
  };

  const handleSaveEdit = async (log: WbsItemLog) => {
    if (postingRef.current || isBlankRichText(editDraft)) return;
    if (editDraft === log.body) { setEditingId(null); return; }
    postingRef.current = true;
    setPosting(true);
    try {
      const updated = await updateWbsItemLog(log.id, editDraft);
      if (!updated) { toast(wbsWriteFailMessage("ログを保存できませんでした"), "error"); return; }
      setLogs(prev => (prev ?? []).map(l => (l.id === log.id ? updated : l)));
      setEditingId(null);
      // 新しく足したメンションの人にだけ知らせる
      void notifyWbsLogMentions(notifyBase, updated.body, members, log.body);
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  };

  const handleDelete = async (log: WbsItemLog) => {
    if (postingRef.current) return;
    postingRef.current = true;
    setPosting(true);
    try {
      const ok = await deleteWbsItemLog(log.id);
      if (!ok) { toast(wbsWriteFailMessage("ログを削除できませんでした"), "error"); return; }
      setLogs(prev => (prev ?? []).filter(l => l.id !== log.id));
      setConfirmDeleteId(null);
      if (editingId === log.id) setEditingId(null);
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  };

  // ── リンクを押したとき（チケットのコメントと同じくプレビューを開く） ──
  const linkHandlers = {
    onTicketClick: (wbs: string) => onOpenTicket(wbs),
    onBacklogClick: (id: string) => openPreview("backlog", id),
    onWikiClick: (id: string) => openPreview("wiki", id),
    onMinuteClick: (id: string) => openPreview("minute", id),
    onFileClick: (id: string) => openPreview("file", id),
  };
  const suggestionProps = { members, tickets, backlogItems, wikiItems, minuteItems, fileItems };

  const title = itemName.trim() || "（名前なし）";

  return createPortal(
    <div ref={popRef} role="dialog" aria-label={`ログ：${title}`}
      style={{
        position: "fixed", top: 0, left: 0, zIndex: POPOVER_Z, visibility: "hidden",
        display: "flex", flexDirection: "column", boxSizing: "border-box",
        background: "#FFFFFF", border: "1px solid rgba(26,23,20,0.12)", borderRadius: 12,
        boxShadow: "0 12px 36px rgba(30,41,58,0.22)", overflow: "hidden",
      }}>
      {/* 見出し */}
      <div style={{ flexShrink: 0, display: "flex", alignItems: "center", gap: 6, padding: "9px 10px 8px 12px", borderBottom: "1px solid #E2E6EC" }}>
        <MessageSquare style={{ width: 13, height: 13, color: "#059669", flexShrink: 0 }} />
        <span title={title} style={{ flex: 1, minWidth: 0, fontSize: 13, fontWeight: 700, color: WBS_COLORS.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {title}
        </span>
        {logs && !loadError && <span style={{ fontSize: 11, color: WBS_COLORS.subText, flexShrink: 0 }}>{logs.length}件</span>}
        <button type="button" onClick={onClose} aria-label="閉じる" title="閉じる"
          style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 24, height: 24, padding: 0, background: "transparent", border: "none", borderRadius: 6, cursor: "pointer", color: WBS_COLORS.subText, flexShrink: 0 }}>
          <X style={{ width: 14, height: 14 }} />
        </button>
      </div>

      {/* ログの一覧（古い順。最新が一番下） */}
      <div ref={listRef} style={{ flex: "1 1 auto", minHeight: 60, overflowY: "auto", padding: "6px 12px" }}>
        {logs === null && <div style={{ padding: "16px 0", textAlign: "center", fontSize: 12, color: WBS_COLORS.subText }}><InlineLoading /></div>}
        {loadError && <div style={{ padding: "16px 0", textAlign: "center", fontSize: 12, color: "#DC2626" }}>ログを読み込めませんでした</div>}
        {logs && !loadError && logs.length === 0 && (
          <div style={{ padding: "16px 0", textAlign: "center", fontSize: 12, color: WBS_COLORS.subText }}>{canEdit ? "まだログはありません。下の欄に書いて登録してください" : "まだログはありません"}</div>
        )}
        {logs && !loadError && logs.map(log => {
          // 編集・削除は自分が書いたログだけ。閲覧のみの人には出さない
          const mine = canEdit && !!userId && log.authorId === userId;
          const editing = editingId === log.id;
          return (
            <div key={log.id} style={{ padding: "8px 0", borderBottom: "1px solid #F0F2F5" }}>
              <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 2 }}>
                <span style={{ fontSize: 12, fontWeight: 700, color: WBS_COLORS.text }}>{log.authorName || "（不明）"}</span>
                <span style={{ fontSize: 11, color: WBS_COLORS.subText }}>{formatLogTime(log.createdAt)}</span>
                {isEdited(log) && <span style={{ fontSize: 11, color: WBS_COLORS.subText }}>（編集済み）</span>}
                <div style={{ flex: 1 }} />
                {mine && !editing && (
                  <>
                    <button type="button" onClick={() => startEdit(log)} disabled={posting} style={linkBtn}>編集</button>
                    <button type="button" onClick={() => { setEditingId(null); setConfirmDeleteId(log.id); }} disabled={posting} style={{ ...linkBtn, color: "#DC2626" }}>削除</button>
                  </>
                )}
              </div>
              {editing ? (
                <div>
                  <RichEditor value={editDraft} onChange={setEditDraft} onSubmit={() => { void handleSaveEdit(log); }} autoFocus
                    toolbar={false} minHeight={48} maxHeight={160} {...suggestionProps} {...linkHandlers} />
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, marginTop: 6 }}>
                    <button type="button" onClick={() => setEditingId(null)} disabled={posting} style={smallBtn}>キャンセル</button>
                    <button type="button" onClick={() => { void handleSaveEdit(log); }} disabled={posting || isBlankRichText(editDraft)}
                      style={{ ...smallBtn, color: "#FFFFFF", background: posting || isBlankRichText(editDraft) ? "#9CA3AF" : "#059669", borderColor: "transparent", cursor: posting || isBlankRichText(editDraft) ? "default" : "pointer" }}>
                      保存{posting && <BtnSpinner />}
                    </button>
                  </div>
                </div>
              ) : (
                <RichEditor value={log.body} readOnly minHeight={20} style={{ border: "none", background: "transparent" }} {...linkHandlers} />
              )}
              {confirmDeleteId === log.id && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 6, padding: "6px 8px", background: "#FEF2F2", borderRadius: 6 }}>
                  <span style={{ flex: 1, fontSize: 12, color: "#991B1B" }}>このログを削除しますか？</span>
                  <button type="button" onClick={() => setConfirmDeleteId(null)} disabled={posting} style={smallBtn}>キャンセル</button>
                  <button type="button" onClick={() => { void handleDelete(log); }} disabled={posting}
                    style={{ ...smallBtn, color: "#FFFFFF", background: "#DC2626", borderColor: "transparent" }}>
                    削除する{posting && <BtnSpinner />}
                  </button>
                </div>
              )}
            </div>
          );
        })}
      </div>

      {/* 入力欄。Enter は改行、Ctrl/⌘+Enter か「登録」で登録する */}
      {!loadError && canEdit && (
        <div style={{ flexShrink: 0, padding: "8px 12px 10px", borderTop: "1px solid #E2E6EC", background: "#FAFBFC" }}>
          <RichEditor value={draft} onChange={setDraft} onSubmit={() => { void handleSubmit(); }}
            placeholder="ログを入力（@ でメンション、% でファイル、$ でバックログ・Wiki・議事録）"
            toolbar={false} minHeight={56} maxHeight={140} {...suggestionProps} {...linkHandlers} />
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 6 }}>
            <span style={{ flex: 1, fontSize: 10, color: WBS_COLORS.subText }}>Ctrl / ⌘ + Enter でも登録できます</span>
            <button type="button" onClick={() => { void handleSubmit(); }} disabled={!canSubmit}
              style={{ ...smallBtn, height: 28, padding: "0 14px", color: "#FFFFFF", background: canSubmit ? "#059669" : "#9CA3AF", borderColor: "transparent", cursor: canSubmit ? "pointer" : "default" }}>
              登録{posting && <BtnSpinner />}
            </button>
          </div>
        </div>
      )}
    </div>,
    document.body,
  );
}
