import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type DragEvent, type RefObject } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import {
  FolderKanban, ChevronRight, Search, X, Trash2, Upload, Download, Link2,
  File as FileIcon, FileText, FileSpreadsheet, FileImage, Presentation, Loader2,
  Folder, FolderPlus, FolderUp, FolderInput, Plus, Pencil, Globe, Workflow, Lock, HardDrive, ExternalLink,
} from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { useUploads, isPendingUpload, MAX_UPLOAD_FILE_SIZE } from "@/app/contexts/UploadContext";
import { mapProject, mapProjectFile } from "@/app/lib/mappers";
import type { Project, ProjectFile, AccessLevel, UserPermissions, FileShareMember } from "@/app/types";
import { emitLinkItemsChanged } from "@/app/lib/linkSuggestSync";
import { FILE_COMMENT_PARAM, FILE_REPLY_PARAM } from "@/app/lib/fileCommentLink";
import { FILE_FOLDER_PARAM } from "@/app/lib/shareLink";
import { useCopyShareLink } from "@/app/hooks/useCopyShareLink";
import { findProjectBySlug } from "@/app/lib/projectResolve";
import { useCanonicalSlugRedirect } from "@/app/hooks/useCanonicalSlugRedirect";
import { submitOnEnter } from "@/app/lib/submitKey";
import { ProjectSubNav } from "@/app/components/layout/ProjectSubNav";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { projectAccessView } from "@/app/components/shared/NotFoundView";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { FolderMoveModal, type DocTreeItem } from "@/app/components/shared/DocTree";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { FileViewerModal } from "@/app/components/files/FileViewerModal";
import { FileShareDialog } from "@/app/components/files/FileShareDialog";
import { uploadPercent, isConvertingUpload } from "@/app/components/files/UploadPanel";
import { PRIVATE_BG, PRIVATE_BORDER, PRIVATE_COLOR } from "@/app/components/whiteboard/PrivateBadge";
import {
  fetchSignedUrl, fetchDavUrl, deleteProjectFile,
  officeProtocolUrl, getFileKind, formatFileSize, KIND_COLOR, createProjectFolder,
  downloadProjectFile, renameProjectFile, splitFileName,
  isGoogleFile, googleFileLabel, googleConvertKind, googleExportUrl,
  isEditableInBrowser, GOOGLE_APP_LABEL, OFFICE_APP_LABEL, type GoogleAppKind, type FileKind,
  moveProjectFile, setFileVisibility, addFileShares, removeFileShare, loadFileShareMap, loadFileShareCandidates,
  fetchFileBoxUsage, type FileBoxUsage,
} from "@/app/lib/projectFiles";
import {
  openGoogleFile, openGoogleFileEnsuringAccess, ensureGoogleAccess, renameGoogleFile, setGoogleLinkShare, syncGoogleNames,
  convertExistingFile, exportGoogleToOffice, startGoogleOAuth, DRAWIO_OPEN_HINT, officeOnDriveHint, trashGoogleFiles,
  syncGoogleFileAcl, requestGoogleTextExtract,
  requestDriveMirror, setDriveMirrorEnabled, subscribeDriveMirror, trashDriveMirror,
  type GoogleDriveProjectConfig, type GoogleDriveMode, type TrashResult, type DriveMirrorProgress,
} from "@/app/lib/googleDrive";
import { GoogleAppsButton } from "@/app/components/files/GoogleAppsButton";
import { useGoogleLinkGate } from "@/app/hooks/useGoogleLinkGate";
import { FileKindIcon } from "@/app/components/files/FileKindIcon";
import { BlockingSpinner } from "@/app/components/shared/BlockingSpinner";
import { GoogleGLogo } from "@/app/components/files/GoogleGLogo";
import { OfficeLetterIcon } from "@/app/components/files/OfficeLetterIcon";
import { openPendingTab } from "@/app/lib/pendingTab";
import {
  collectDropEntries, collectInputEntries,
  MAX_UPLOAD_ENTRIES, type UploadEntry,
} from "@/app/lib/folderUpload";

// Office文書に変換できる Googleファイルの種別と、変換先（スプレッドシート → Excel 等）
const OFFICE_EXPORT_KIND: Partial<Record<FileKind, GoogleAppKind>> = {
  gsheet: "spreadsheet",
  gdoc: "document",
  gslide: "presentation",
};
// タブ復帰での Drive 同期を間引く間隔。
// タブを往復するだけの操作で毎回サーバーレス関数を起こさないため。
// Google 側で名前を変える操作はどう急いでもこれより時間がかかるので、取りこぼさない。
// 画面遷移・リロードのときは間引かず必ず同期する。
const DRIVE_SYNC_MIN_INTERVAL_MS = 10_000;
// KAIZEN2611-024 Drive 側で写しが消された・動かされたかを確かめる間隔（Drive のフォルダを1つずつ一覧するので間引く）。
// 画面遷移・リロードのときは間引かず必ず確かめる。操作のあとの写しは、確かめずに差だけを埋める
const DRIVE_MIRROR_VERIFY_INTERVAL_MS = 60_000;
// 「Drive に反映中」を出すまでの待ち。1件だけの写しはすぐ終わるので、一瞬だけ出てチラつかないようにする
const DRIVE_MIRROR_BANNER_DELAY_MS = 1500;
// パンくずのドロップ先を表すキー。ルートは folderId が null なので代わりにこれを使う
const ROOT_CRUMB = "__root__";
const TOO_MANY_MSG =`一度に扱えるのは ${MAX_UPLOAD_ENTRIES} 件までです。先頭の ${MAX_UPLOAD_ENTRIES} 件だけ取り込みます`;

// ── ドラッグ中の上方向の自動スクロール（BRU22-004） ─────────────
// 一覧をスクロールしているのはシェルの <main> で、その上端は固定ヘッダーの裏にある。
// ブラウザ標準の自動スクロールはスクロール領域の端でしか動かないので、上へは実質動かない。
// そこで、掴んだままアップロード欄（上の端〜固定ヘッダーの下の端）に入ったら、こちらで上へ送る。
// 速さは秒速（px）。欄の下の端で最小、上の端で最大。目当てのフォルダで離せるよう中〜遅めにしている
const DRAG_SCROLL_MIN_SPEED = 240;
const DRAG_SCROLL_MAX_SPEED = 720;
// 窓の外へ出たかの判定の猶予。dragover は止まっていても数百ms おきに出るので、それより長くとる
const DRAG_LEAVE_GRACE_MS = 400;
// これより長く dragover が来なければ、ドラッグは終わったものとして扱う
const DRAG_STALE_MS = 1000;

function hasFiles(e: globalThis.DragEvent): boolean {
  return !!e.dataTransfer && Array.from(e.dataTransfer.types).includes("Files");
}

/**
 * パソコンからファイル・フォルダを持ち込んでいる最中か。
 * dragenter / dragleave は子要素を出入りするたびに出るので、dragleave だけで下ろすと途中で外れる。
 * 窓の外へ出たとき（relatedTarget が null）だけ、少し待ってから下ろす（その間に dragover が来れば取り消す）。
 */
function useExternalFileDrag(): boolean {
  const [active, setActive] = useState(false);
  useEffect(() => {
    let lastSeen = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const clearTimer = () => { if (timer) { clearTimeout(timer); timer = null; } };
    const onEnterOrOver = (e: globalThis.DragEvent) => {
      if (!hasFiles(e)) return;
      lastSeen = performance.now();
      clearTimer();
      setActive(true);
    };
    const onLeave = (e: globalThis.DragEvent) => {
      if (e.relatedTarget !== null) return;
      const leftAt = performance.now();
      clearTimer();
      timer = setTimeout(() => { timer = null; if (lastSeen < leftAt) setActive(false); }, DRAG_LEAVE_GRACE_MS);
    };
    const onEnd = () => { clearTimer(); setActive(false); };
    window.addEventListener("dragenter", onEnterOrOver, true);
    window.addEventListener("dragover", onEnterOrOver, true);
    window.addEventListener("dragleave", onLeave, true);
    window.addEventListener("drop", onEnd, true);
    window.addEventListener("dragend", onEnd, true);
    return () => {
      clearTimer();
      window.removeEventListener("dragenter", onEnterOrOver, true);
      window.removeEventListener("dragover", onEnterOrOver, true);
      window.removeEventListener("dragleave", onLeave, true);
      window.removeEventListener("drop", onEnd, true);
      window.removeEventListener("dragend", onEnd, true);
    };
  }, []);
  return active;
}

/**
 * ドラッグ中、カーソルがアップロード欄の範囲（上の端〜固定ヘッダーの下の端）にある間だけ、<main> を上へスクロールする。
 * 位置は毎回測る（容量バーの有無などでヘッダーの高さが変わるため、数字で決め打ちしない）。
 * ドラッグ中にホイール・トラックパッドの操作が届くブラウザでは、その分 <main> をスクロールする。
 */
function useDragAutoScrollUp(
  active: boolean,
  headerRef: RefObject<HTMLDivElement | null>,
  uploadRef: RefObject<HTMLDivElement | null>,
) {
  useEffect(() => {
    if (!active) return;
    const main = headerRef.current?.closest("main") as HTMLElement | null;
    if (!main) return;
    let cursorY: number | null = null;
    let lastOverAt = 0;
    let raf = 0;
    let lastTime = 0;
    let carry = 0; // 1px 未満の端数（scrollTop は整数に丸められることがあるため貯めて送る）
    // 直近に dragover が来ているか。掴んだ行が消えて dragend が来ないまま目印が残っても、
    // ふだんのスクロールやホイールを横取りしないため
    const dragging = (now: number) => cursorY !== null && now - lastOverAt < DRAG_STALE_MS;

    const onOver = (e: globalThis.DragEvent) => { cursorY = e.clientY; lastOverAt = performance.now(); };
    const onWheel = (e: WheelEvent) => {
      if (!dragging(performance.now())) return;
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? main.clientHeight : 1;
      e.preventDefault();
      main.scrollBy(0, e.deltaY * unit);
    };
    const tick = (now: number) => {
      // タブが裏に回った等で間が空いても、一度に大きく飛ばない
      const dt = lastTime ? Math.min(now - lastTime, 50) : 0;
      lastTime = now;
      const header = headerRef.current;
      const upload = uploadRef.current;
      if (cursorY !== null && dragging(now) && header && upload && main.scrollTop > 0) {
        const top = upload.getBoundingClientRect().top;
        const bottom = header.getBoundingClientRect().bottom;
        if (cursorY >= top && cursorY <= bottom) {
          const depth = (bottom - cursorY) / Math.max(1, bottom - top);
          carry += (DRAG_SCROLL_MIN_SPEED + (DRAG_SCROLL_MAX_SPEED - DRAG_SCROLL_MIN_SPEED) * depth) * dt / 1000;
          const step = Math.floor(carry);
          if (step > 0) { carry -= step; main.scrollBy(0, -step); }
        } else carry = 0;
      } else carry = 0;
      raf = requestAnimationFrame(tick);
    };

    window.addEventListener("dragover", onOver, true);
    window.addEventListener("wheel", onWheel, { capture: true, passive: false });
    raf = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("dragover", onOver, true);
      window.removeEventListener("wheel", onWheel, true);
    };
  }, [active, headerRef, uploadRef]);
}

// 何十件も並べるとトーストが画面を埋めるので、先頭数件だけ出して残りは件数で伝える
function summarize(items: string[], head = 3): string {
  return items.length <= head
    ? items.join("、")
    : `${items.slice(0, head).join("、")} ほか ${items.length - head} 件`;
}

/**
 * 同じファイル（の別の版）か。版は「同じフォルダにある同名の行」で束ねる。
 * 名前だけで見ると、別フォルダにある同名の別ファイルまで1つにまとまってしまう。
 */
function isSameFile(a: ProjectFile, b: ProjectFile): boolean {
  return a.fileName === b.fileName && (a.parentId ?? null) === (b.parentId ?? null);
}

/**
 * フォルダ配下（入れ子のフォルダの中まで）の行を集める。
 * 削除の確認ダイアログの件数と、削除後の一覧の整理に使う。
 * （サーバー側はフォルダの行を1つ消せば子孫もDBのカスケードで消えるが、
 *   画面側の files にはその子孫が残るため、ここで同じ範囲を割り出す）
 */
function collectDescendants(files: ProjectFile[], folderId: string): ProjectFile[] {
  const out: ProjectFile[] = [];
  const visited = new Set<string>();
  const stack = [folderId];
  while (stack.length) {
    const current = stack.pop() as string;
    if (visited.has(current)) continue; // 万一 parentId が循環していても止まる
    visited.add(current);
    for (const f of files) {
      if ((f.parentId ?? null) !== current) continue;
      out.push(f);
      if (f.isFolder) stack.push(f.id);
    }
  }
  return out;
}

const KIND_ICON = {
  pdf: FileText, excel: FileSpreadsheet, word: FileText,
  powerpoint: Presentation, image: FileImage, text: FileText, other: FileIcon,
  // Googleドライブ上のファイル（別タブで開く）
  gsheet: FileSpreadsheet, gdoc: FileText, gslide: Presentation, drawio: Workflow,
  // Googleドライブのフォルダ（リンクとして追加したもの。KAIZEN2611-007）
  gfolder: Folder,
} as const;

function formatDateTime(d: string) {
  if (!d) return "";
  return new Date(d).toLocaleString("ja-JP", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

// BRU10-055 読み込み中の表示。
// 素のスピナー1個だとカードの左端に取り残されて見えるので、
// 実際の一覧と同じ骨格（アイコン・ファイル名・メタ情報・操作ボタン）を
// アプリ共通のスケルトン(.skeleton-shimmer)で出す。
function Sk({ w, h, radius }: { w: number | string; h: number; radius?: number }) {
  return <div className="skeleton-shimmer" style={{ width: w, height: h, borderRadius: radius ?? 6, flexShrink: 0 }} />;
}

/**
 * 容量の使用状況（組織全体の合計と、プランの上限）。
 * 上限なしのプランではバーを出さず、使用量だけを出す。
 * @param usage undefined は取得中。高さだけ確保して、届いたときに一覧が下へずれないようにする
 */
function StorageUsageBar({ usage }: { usage: FileBoxUsage | undefined }) {
  const row: CSSProperties = { display: "flex", alignItems: "center", gap: 10, height: 18, marginBottom: 10 };
  if (!usage) return <div style={row} aria-hidden="true" />;

  const { usedBytes, limitBytes } = usage;
  if (limitBytes === null) {
    return (
      <div style={row}>
        <HardDrive style={{ width: 13, height: 13, color: "#B0A9A4", flexShrink: 0 }} />
        <span style={{ fontSize: 11, color: "#6B6458" }}>
          使用中 <b style={{ color: "#1A1714" }}>{formatFileSize(usedBytes)}</b>（組織全体・上限なし）
        </span>
      </div>
    );
  }

  const ratio = limitBytes > 0 ? usedBytes / limitBytes : 1;
  // 小数第1位まで出す。整数に丸めると、10GB のうち 20MB のような使い始めが「0%」になる。
  // 切り捨てにしているのは、上限に届く前に「100.0%」と出さないため。
  // 少しでも使っていれば 0.1% を下限にする（0.1% 未満も 0.1% と出す）。
  const percent = usedBytes <= 0 ? 0 : Math.min(100, Math.max(0.1, Math.floor(ratio * 1000) / 10));
  const full = usedBytes >= limitBytes;
  const color = ratio >= 0.95 ? "#DC2626" : ratio >= 0.8 ? "#D97706" : "#059669";
  return (
    <div style={row}>
      <HardDrive style={{ width: 13, height: 13, color, flexShrink: 0 }} />
      <div role="progressbar" aria-label="ファイルボックスの使用容量" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
        style={{ flex: 1, minWidth: 80, height: 6, borderRadius: 3, background: "#EFEDE9", overflow: "hidden" }}>
        <div style={{ width: `${percent}%`, minWidth: usedBytes > 0 ? 4 : 0, height: "100%", borderRadius: 3, background: color, transition: "width 0.3s, background 0.3s" }} />
      </div>
      <span style={{ fontSize: 11, color: "#6B6458", whiteSpace: "nowrap", flexShrink: 0 }}>
        <b style={{ color: ratio >= 0.8 ? color : "#1A1714" }}>{formatFileSize(usedBytes)}</b>
        {" / "}{formatFileSize(limitBytes)} 使用中（{percent.toFixed(1)}%・組織全体）
        {full && <span style={{ color, fontWeight: 700 }}>　上限に達しています。不要なファイルを削除してください</span>}
      </span>
    </div>
  );
}

/**
 * KAIZEN2611-024 Googleドライブ（共有ドライブ）への写しの進み具合。
 * 反映中は「Googleドライブに反映中 ◯／◯件」、終わって反映できなかったものがあれば件数と理由を出す。
 * すぐ終わる写し（操作のあとの1件など）では出さない（DRIVE_MIRROR_BANNER_DELAY_MS）。
 */
function DriveMirrorBanner({ progress }: { progress: DriveMirrorProgress }) {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    if (!progress.running) { setShown(false); return; }
    const t = setTimeout(() => setShown(true), DRIVE_MIRROR_BANNER_DELAY_MS);
    return () => clearTimeout(t);
  }, [progress.running]);

  const box: CSSProperties = {
    display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", marginBottom: 8,
    borderRadius: 7, fontSize: 11, lineHeight: 1.5,
  };
  if (progress.running) {
    if (!shown || progress.total === 0) return null;
    return (
      <div role="status" style={{ ...box, background: "#F3F7FE", border: "1px solid #D6E4FB", color: "#2B4C7E" }}>
        <span className="loading-dot" /><span className="loading-dot" /><span className="loading-dot" />
        <span>
          Googleドライブに反映中{progress.total !== null && ` ${progress.done}／${progress.total}件`}
          <span style={{ color: "#6B7FA0" }}>（このまま使えます）</span>
        </span>
      </div>
    );
  }
  const message = progress.note
    ?? (progress.failed.length > 0
      ? `Googleドライブに反映できなかったものがあります（${progress.failed.length}件）。次にファイルボックスを開いたときにもう一度試します`
      : null);
  if (!message) return null;
  return (
    <div role="status" style={{ ...box, background: "#FFF8EB", border: "1px solid #F5DFB3", color: "#7A5A14" }}
      title={progress.failed.map(f => `${f.name}：${f.reason}`).join("\n") || undefined}>
      <span>{message}</span>
    </div>
  );
}

function FileListSkeleton() {
  const nameW = ["58%", "42%", "66%", "36%", "50%"];
  return (
    <div aria-busy="true" aria-label="ファイルを読み込み中">
      <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 10px 10px" }}>
        <span className="loading-dot" /><span className="loading-dot" /><span className="loading-dot" />
        <span style={{ fontSize: 11, color: "#A09790" }}>ファイルを読み込み中…</span>
      </div>
      {nameW.map((w, i) => (
        <div key={i} style={{ display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderBottom: "1px solid rgba(26,23,20,0.05)", opacity: 1 - i * 0.15 }}>
          <Sk w={30} h={30} radius={7} />
          <div style={{ flex: 1, minWidth: 0 }}>
            <Sk w={w} h={13} />
            <div style={{ height: 6 }} />
            <Sk w="26%" h={10} />
          </div>
          {/* 実際の操作ボタン(padding:5)と同じ位置に合わせる */}
          {[0, 1, 2, 3].map(k => (
            <span key={k} style={{ padding: 5, display: "flex", flexShrink: 0 }}><Sk w={13} h={13} radius={4} /></span>
          ))}
        </div>
      ))}
    </div>
  );
}

export function FileBoxPage() {
  const { projectSlug } = useParams<{ projectSlug: string }>();
  const [searchParams, setSearchParams] = useSearchParams();
  const navigate = useNavigate();
  const { userName, userRole, userId, userOrgId } = useAuth();
  const { toast } = useToast();

  const [project, setProject] = useState<Project | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  // 容量の使用状況。undefined=取得中 / null=確認できない（表示しない）
  const [usage, setUsage] = useState<FileBoxUsage | null | undefined>(undefined);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  // 旧識別子(project_slug_aliases)で着地したときの現行slug。URLを正へ寄せるためだけに使う
  const [aliasCanonicalSlug, setAliasCanonicalSlug] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [dragOver, setDragOver] = useState(false);
  // アップロードはアプリ全体の UploadContext が受け持つ（画面を移っても続く。BRU20-010）
  const uploads = useUploads();
  const [deleteTarget, setDeleteTarget] = useState<ProjectFile | null>(null);
  // 削除のとき Googleドライブ上の実体もゴミ箱へ入れるか。
  // 既定は false（＝Drive には残す）。取り込んだファイルが利用者の原本のことがあり、
  // 既定で消すと巻き添えになるため、毎回この画面で選んでもらう。
  const [deleteFromDrive, setDeleteFromDrive] = useState(false);
  // BUG-05 削除も await を含むので ref で二重起動を止める
  const deletingRef = useRef(false);
  const [previewTarget, setPreviewTarget] = useState<ProjectFile | null>(null);
  // コメントのリンクから開かれた時の着地先（BRU12-025）
  const [focusComment, setFocusComment] = useState<{ commentId: string | null; replyId: string | null } | null>(null);

  // 開いているフォルダは URL(?folder=<id>) が持つ。state に持たせると履歴に残らず、
  // ブラウザの戻る/進むで階層を行き来できないため、URL を唯一の出どころにする。
  // 共有リンク(shareLink の "file-folder")と同じパラメータなので、
  // 深い階層のURLをそのまま人に渡せる。
  // 空文字は「指定なし＝ルート」に寄せる（手書きの ?folder= で空一覧にしない）
  const currentFolderId = searchParams.get(FILE_FOLDER_PARAM) || null;
  const [showFolderModal, setShowFolderModal] = useState(false);
  const [newFolderName, setNewFolderName] = useState("");
  const [creatingFolder, setCreatingFolder] = useState(false);

  // 改名ダイアログはフォルダ・ファイル共用。ファイルのときは拡張子を除いた部分だけを編集する。
  const [renameTarget, setRenameTarget] = useState<ProjectFile | null>(null);
  const [renameName, setRenameName] = useState("");
  const [renaming, setRenaming] = useState(false);

  const [dragOverFolderId, setDragOverFolderId] = useState<string | null>(null);
  const [draggingFile, setDraggingFile] = useState<ProjectFile | null>(null);
  // パンくずのどれにドラッグ中か。ルート（ファイルボックス）は ROOT_CRUMB で表す
  const [dragOverCrumb, setDragOverCrumb] = useState<string | null>(null);
  // 「移動」ボタンから開く移動先選択の対象（BRU22-001。ドラッグできない・届かないとき用）
  const [moveTarget, setMoveTarget] = useState<ProjectFile | null>(null);

  // BRU22-004 掴んだまま上へ持っていったら一覧を上へスクロールする。
  // 一覧の行を掴んだとき（draggingFile）と、パソコンから持ち込んだときの両方が対象
  const stickyHeaderRef = useRef<HTMLDivElement>(null);
  const uploadAreaRef = useRef<HTMLDivElement>(null);
  const externalDragging = useExternalFileDrag();
  useDragAutoScrollUp(!!draggingFile || externalDragging, stickyHeaderRef, uploadAreaRef);

  // Googleドライブ連携の設定。null なら「Googleアプリ」ボタンを出さない。
  // 一覧と同じ read で取るので、ボタンだけ遅れて出ることがない（load() 参照）。
  const [googleDrive, setGoogleDrive] = useState<GoogleDriveProjectConfig | null>(null);

  // KAIZEN2611-024 共有ドライブへの写しの進み具合（「Googleドライブに反映中 ◯／◯件」）
  const [driveMirror, setDriveMirror] = useState<DriveMirrorProgress | null>(null);
  const lastMirrorVerifyRef = useRef(0);
  const lastMirrorRequestRef = useRef(0);
  const mirrorProjectId = project?.id;
  useEffect(() => {
    if (!mirrorProjectId) return;
    return subscribeDriveMirror(mirrorProjectId, setDriveMirror);
  }, [mirrorProjectId]);

  // Drive 上に見つからなかった Googleファイル（project_files の id）。
  // 行は消さず、一覧に「Driveで削除済み」と出して気づけるようにする。
  const [missingGoogleIds, setMissingGoogleIds] = useState<Set<string>>(new Set());

  // Office文書を入れられたときの「そのまま / Google形式に変換」の確認待ち
  const [convertPrompt, setConvertPrompt] = useState<
    { entries: UploadEntry[]; targetFolderId?: string | null; names: string[] } | null>(null);
  // どちらが適切かは利用者の用途次第なので、推奨も初期選択も置かない。
  // 未選択(null)の間は保存ボタンを押せないようにして、必ず自分で選ばせる。
  // （どちらかを初期選択にすると、それ自体が暗黙の推奨になる。変換は元に戻せないので、
  //   うっかり既定のまま進めてしまう形も避けたい）
  const [convertChoice, setConvertChoice] = useState<"keep" | "convert" | null>(null);

  // 限定公開の共有先（aclId ごと）。一覧と同じ束で取る（load() 参照）
  const [shareMap, setShareMap] = useState<Record<string, FileShareMember[]>>({});
  // 自分のものでないファイルも削除できるか（オーナー、またはアサイン計画の「ファイルの削除」）。
  // 削除ボタンの出し分けに使うだけで、実際に止めているのはサーバー側（api/project-files の delete）。
  const [canDeleteAny, setCanDeleteAny] = useState(false);
  // 公開範囲ダイアログの対象
  const [shareTarget, setShareTarget] = useState<ProjectFile | null>(null);
  const [shareCandidates, setShareCandidates] = useState<FileShareMember[]>([]);
  const [loadingCandidates, setLoadingCandidates] = useState(false);
  // BUG-05 公開範囲の変更は Drive への往復を含むことがあるので ref で二重起動を止める
  const sharingRef = useRef(false);

  const [effectiveWikiPerm, setEffectiveWikiPerm] = useState<AccessLevel>("edit");
  const [effectiveBacklogPerm, setEffectiveBacklogPerm] = useState<AccessLevel>("edit");
  const [effectiveMinutesPerm, setEffectiveMinutesPerm] = useState<AccessLevel>("edit");
  const [effectiveWhiteboardPerm, setEffectiveWhiteboardPerm] = useState<AccessLevel>("edit");

  const isAdminRole = userRole === "owner" || userRole === "admin";

  // BRU17-028 Googleアカウントを紐づけていない人には、Googleファイルを開く前に紐づけるかを尋ねる
  const googleLinkGate = useGoogleLinkGate();
  const guardGoogleOpen = googleLinkGate.guard;

  // ── Drive 側の変更の取り込み ─────────────────────────────
  // Google の画面で名前を変えても DevTicket は気づけないので、こちらから取りに行く。
  // （設計書 9.1 のとおり、同期は DevTicket → Google の一方通行のままで、
  //   名前と存在だけをこの経路で拾う。フォルダ移動は追わない）
  const lastDriveSyncRef = useRef(0);
  const syncFromDrive = useCallback(async (projectId: string, force: boolean) => {
    if (!force && Date.now() - lastDriveSyncRef.current < DRIVE_SYNC_MIN_INTERVAL_MS) return;
    lastDriveSyncRef.current = Date.now();
    try {
      const res = await syncGoogleNames(projectId);
      if (res.skipped) return;
      setMissingGoogleIds(new Set(res.missing));
      if (res.renamed.length === 0) return;

      // BUG-02/03 変わったときだけ引き直す。loading は触らない（スピナーへ戻さない）
      const { data } = await supabase!.from("project_files")
        .select("*").eq("project_id", projectId).order("created_at", { ascending: false });
      if (data) setFiles(data.map(mapProjectFile));
      toast(`Googleドライブ側の名前の変更を取り込みました：${summarize(res.renamed.map(r => `「${r.before}」→「${r.after}」`))}`);
    } catch (e) {
      // 取り込めなくてもファイルボックス自体は使えるので、画面は止めない
      console.warn("[FileBox] Drive の変更を取り込めませんでした", e);
    }
  }, [toast]);

  /**
   * @param forceDriveSync Drive 側の変更の取り込みを間引かずに行う。
   *   画面遷移・リロードのときは true。タブ復帰のときは false（短時間の往復で叩かない）。
   * @param fromFocus タブ復帰からの読み直し。KAIZEN2611-024 の Drive への写しを間引くのに使う
   *   （操作のあとの読み直しは間引かない。操作の反映が遅れるため）
   */
  const load = useCallback(async (forceDriveSync = false, fromFocus = false) => {
    if (!isSupabaseEnabled || !projectSlug) { setLoading(false); return; }
    // 404画面はリダイレクトせずその場に留まるので、別PJへ移ったときに前回の判定を
    // 引きずらないよう毎回クリアしてから引き直す。
    setNotFound(false);
    const found = await findProjectBySlug(projectSlug);
    if (!found) { setNotFound(true); setLoading(false); return; }
    const p = found.row;
    setAliasCanonicalSlug(found.viaAlias ? found.canonicalSlug : null);
    setProject(mapProject(p));

    // Googleドライブ連携の設定も、一覧と同じこの束で取る。
    // 別の useEffect で project.id を待ってから取りに行くと
    // 「プロジェクト解決 → 一覧取得 → 連携状態」と往復が数珠つなぎになり、
    // 一覧が描かれてから「Googleアプリ」ボタンだけ遅れて生えてくる（BUG-04 と同じ）。
    // 組織はプロジェクトの所属で引く（owner が他組織のPJを開いたときも正しくなる）。
    // 権限の行は admin でも読む。「ファイルの削除」はオーナー以外、ロールに関係なく
    // アサイン計画で付けてもらう権限なので（admin だから消せる、とはしない）。
    const [{ data }, permResult, orgResult, shares] = await Promise.all([
      supabase!.from("project_files").select("*").eq("project_id", p.id).order("created_at", { ascending: false }),
      userRole === "owner" ? Promise.resolve({ data: null }) :
        supabase!.from("project_member_permissions").select("permissions").eq("project_id", p.id).eq("member_id", userId).maybeSingle(),
      p.organization_id
        ? supabase!.from("organizations")
          .select("google_drive_mode, google_shared_drive_name").eq("id", p.organization_id).maybeSingle()
        : Promise.resolve({ data: null }),
      loadFileShareMap(p.id),
    ]);
    setFiles((data ?? []).map(mapProjectFile));
    setShareMap(shares);
    // 容量は一覧と一緒に取り直す（アップロード・削除・アプリ側での保存のあとも load を通る）。
    // await しないのは、サーバーレス関数の往復で一覧の描画を待たせないため。
    void fetchFileBoxUsage(p.id).then(setUsage);
    const perms = permResult.data?.permissions as Partial<UserPermissions> | null;
    setCanDeleteAny(userRole === "owner" || perms?.canDeleteFiles === true);

    // 読めなかったとき(null)は連携なしに倒す。ボタンを出してから消すとチラつくため。
    const driveMode = (orgResult.data?.google_drive_mode ?? "off") as GoogleDriveMode;
    setGoogleDrive(driveMode === "off" ? null : {
      mode: driveMode,
      folderName: orgResult.data?.google_shared_drive_name ?? null,
    });

    // KAIZEN2611-024 共有ドライブ運用なら、ファイルボックスの今の形を Drive に写す（結果は待たない）。
    // load は開いたとき・タブに戻ったとき・各操作のあとに通るので、ここで頼めば操作の反映と入れ直しの両方になる。
    // Drive 側で写しが消されたかを確かめるのは、開いたときと、前に確かめてから時間が経ったときだけ
    // タブ復帰（fromFocus）は短い間の往復で何度も呼ばないよう、Drive の同期と同じ間隔で間引く
    const mirrorOn = driveMode === "shared_drive";
    setDriveMirrorEnabled(p.id, mirrorOn);
    if (mirrorOn && !(fromFocus && Date.now() - lastMirrorRequestRef.current < DRIVE_SYNC_MIN_INTERVAL_MS)) {
      const verify = forceDriveSync || Date.now() - lastMirrorVerifyRef.current >= DRIVE_MIRROR_VERIFY_INTERVAL_MS;
      if (verify) lastMirrorVerifyRef.current = Date.now();
      lastMirrorRequestRef.current = Date.now();
      requestDriveMirror(p.id, verify);
    }

    if (isAdminRole) {
      setEffectiveWikiPerm("edit"); setEffectiveBacklogPerm("edit");
      setEffectiveMinutesPerm("edit"); setEffectiveWhiteboardPerm("edit");
    } else {
      // ここで読むのはサブナビに出す他ページの権限のみ。
      // ファイルボックス自身はプロジェクトメンバーであれば常に利用できる
      setEffectiveWikiPerm((perms?.wikiPermission as AccessLevel | undefined) ?? "none");
      setEffectiveBacklogPerm((perms?.backlogPermission as AccessLevel | undefined) ?? "none");
      setEffectiveMinutesPerm((perms?.minutesPermission as AccessLevel | undefined) ?? "none");
      setEffectiveWhiteboardPerm((perms?.whiteboardPermission as AccessLevel | undefined) ?? "none");
    }
    setLoading(false);

    // Googleファイルが1件も無ければ問い合わせる意味が無いので、そこで打ち切る。
    // await しないのは、Drive への往復で一覧の描画を待たせないため。
    if ((data ?? []).some(r => r.external_provider === "google")) {
      void syncFromDrive(p.id, forceDriveSync);
    }
  }, [projectSlug, userId, userRole, isAdminRole, syncFromDrive]);

  // 画面遷移・リロードのときは間引かずに同期する（タブ復帰だけ間引く）
  useEffect(() => { load(true); }, [load]);

  // 旧識別子で来たURLを現行のものへ置き換える（配布済みリンクの受け皿）
  useCanonicalSlugRedirect(projectSlug, aliasCanonicalSlug);

  // アプリ側(Excel/Word)での保存はブラウザの外で起きるため、この画面は気づけない。
  // タブに戻ってきたタイミングで一覧を取り直し、新しいバージョンを反映する。
  useEffect(() => {
    const refresh = () => { if (!document.hidden) load(false, true); };
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [load]);

  // 共有リンク(?file=...)で開かれたら、そのファイルのプレビューを直接開く。
  // URLに残った版が古くても、同名の最新版に読み替える。
  // コメントのリンク(?file=..&comment=..[&reply=..], BRU12-025)なら、その付随情報も
  // ビューアへ渡して該当ピンへ着地させる。
  const googleLinked = googleLinkGate.linked;
  useEffect(() => {
    const wanted = searchParams.get("file");
    if (!wanted || files.length === 0) return;
    const base = files.find(f => f.id === wanted);
    const newest = base
      ? files.reduce<ProjectFile | null>((best, f) =>
        isSameFile(f, base) && (!best || f.version > best.version) ? f : best, null)
      : null;
    // Googleファイルは、紐づけの有無が分かるまで待つ（未紐づけなら先に確認を出すため。BRU17-028）
    if (newest && isGoogleFile(newest) && googleLinked === null) return;
    if (newest && isGoogleFile(newest)) {
      // ENHA2-056 開いた人の権限で、中の文字を取り出し直す（高度検索の対象にする。結果は待たない）
      requestGoogleTextExtract(newest.id);
      // Googleファイルはビューアを持たない。共有リンクで来たら、そのタブのまま Google へ送る。
      //
      // ★ window.open（別タブ）を使ってはいけない。ここはページ読み込み後の処理で、
      //   クリック直後ではないため、ポップアップブロックで黙って弾かれる
      //   （noopener 付きだと成否に関係なく null が返るので、失敗にも気づけない）。
      //   結果、一覧だけが表示されて「リンクが壊れている」ように見えていた。
      //   同じタブの移動はブロックされないので、そちらで送る。
      //
      // ★ href ではなく replace で移動する。href だと履歴に ?file= 付きの一覧が残り、
      //   「戻る」でここへ戻る → また Google へ送られる、を繰り返して抜けられなくなる。
      //
      // ★ 未紐づけのときは確認を挟むので、先にクエリを落としてから（下の共通処理）確認を出す。
      //   同じタブの移動なので、確認の「紐づけずに開く」から送ってもブロックされない。
      if (newest.externalUrl) {
        const url = newest.externalUrl;
        // 元ファイルのまま追加したもの（BRU20-002）は権限を付けずにそのまま送る。開けるかは Drive 側の共有で決まる
        if (newest.externalLinked) {
          window.location.replace(url);
          return;
        }
        if (googleLinked) {
          // 紐づけたGoogleアカウントに権限が無ければ、付けてから送る（同じタブの移動なので await の後でもブロックされない）。
          // 付けられなくても送る（共有ドライブのメンバーなど、付与しなくても開ける人がいるため）
          const fileId = newest.id;
          void ensureGoogleAccess(fileId).catch(() => undefined)
            .finally(() => window.location.replace(url));
          return;
        }
        guardGoogleOpen(() => window.location.replace(url));
      } else toast("このファイルのURLが見つかりません", "error");
    } else if (newest) {
      setPreviewTarget(newest);
      setFocusComment({
        commentId: searchParams.get(FILE_COMMENT_PARAM),
        replyId: searchParams.get(FILE_REPLY_PARAM),
      });
    } else toast("リンク先のファイルが見つかりません", "error");
    // 一度開いたらクエリを落とす（閉じた後に再度開いてしまわないように）
    searchParams.delete("file");
    searchParams.delete(FILE_COMMENT_PARAM);
    searchParams.delete(FILE_REPLY_PARAM);
    setSearchParams(searchParams, { replace: true });
  }, [files, searchParams, setSearchParams, toast, googleLinked, guardGoogleOpen]);

  /**
   * 開くフォルダを URL に反映する。既定では履歴に積むので、
   * ブラウザの戻る/進むでそのまま階層を行き来できる。
   * @param replace 履歴に積まずに置き換える（不正なURLの後始末など、
   *   「戻る」で壊れた状態に戻ってほしくないとき）
   */
  const goToFolder = useCallback((folderId: string | null, replace = false) => {
    setSearchParams(prev => {
      const next = new URLSearchParams(prev);
      if (folderId) next.set(FILE_FOLDER_PARAM, folderId);
      else next.delete(FILE_FOLDER_PARAM);
      return next;
    }, { replace });
  }, [setSearchParams]);

  // パンくずは parent_id を根までたどって毎回組み立てる。
  // state に積まないので、URLでいきなり深い階層へ来ても・戻る/進むで飛んでも・
  // 途中のフォルダ名が変わっても、表示が実体とズレない。
  const breadcrumbs = useMemo(() => {
    if (!currentFolderId) return [];
    const chain: { id: string; name: string }[] = [];
    const seen = new Set<string>();
    let cur: ProjectFile | undefined = files.find(f => f.id === currentFolderId && f.isFolder);
    while (cur && !seen.has(cur.id)) {
      seen.add(cur.id);
      chain.unshift({ id: cur.id, name: cur.fileName });
      const parentId: string | null = cur.parentId ?? null;
      cur = parentId ? files.find(f => f.id === parentId && f.isFolder) : undefined;
    }
    return chain;
  }, [files, currentFolderId]);

  // URL のフォルダが実在しないとき（消された・別プロジェクトのリンク）はルートへ戻す。
  // 読み込みが終わるまでは判定しない（読み込み中は「無い」ように見えるため）。
  useEffect(() => {
    if (!currentFolderId || loading || notFound) return;
    if (files.some(f => f.id === currentFolderId && f.isFolder)) return;
    toast("リンク先のフォルダが見つかりません", "error");
    goToFolder(null, true);
  }, [currentFolderId, files, loading, notFound, toast, goToFolder]);

  // ビューアを開いたまま保存された場合、表示中の行は古い版のままになる。
  // 一覧が更新されたら、同じファイルの最新版へ差し替える。
  useEffect(() => {
    if (!previewTarget) return;
    const newest = files.reduce<ProjectFile | null>((best, f) =>
      isSameFile(f, previewTarget) && (!best || f.version > best.version) ? f : best, null);
    if (newest && newest.id !== previewTarget.id) setPreviewTarget(newest);
  }, [files, previewTarget]);

  // ── アップロード ────────────────────────────────────────────
  // 保存キーの採番・DB登録・版番号はすべてサーバー(api/project-files)側で行う。
  // ブラウザは署名付きアップロードURLへ直接送るだけなので storage のRLS設定が不要。
  //
  // 受け取るのは File ではなく UploadEntry（＝ファイル＋元の所属フォルダ）。
  // フォルダをドロップされたら、同じ階層をファイルボックス側にも作ってから入れる。
  // フォルダ自身を File として送ると net::ERR_ACCESS_DENIED になるため、
  // 展開は必ず folderUpload.ts 側で済ませておくこと。
  //
  // 送信そのもの（フォルダ作成・同名改名・Google形式への変換・結果の集計）は UploadContext が行う。
  // 画面からは送る一覧を渡すだけ。送信中に渡されたものはキューの最後に足される。
  // @param convert Office文書をGoogle形式へ変換して取り込む（アップロード前に選ばせる）。
  //   変換すると元の .xlsx 等は DevTicket に残らないため、既定では false。
  const { enqueue: enqueueUploads, onFinished: onUploadsFinished } = uploads;
  const uploadEntries = useCallback((
    entries: UploadEntry[], targetFolderId?: string | null, convert = false,
  ) => {
    if (!project || entries.length === 0) return;
    const folderId = targetFolderId !== undefined ? targetFolderId : currentFolderId;
    enqueueUploads({ projectId: project.id, folderId, entries, convert, userName });
  }, [project, currentFolderId, userName, enqueueUploads]);

  // 送信が終わったら、このプロジェクトの分なら一覧を読み直す（別の画面にいる間に終わったものは、開いたときの load で拾う）
  const projectId = project?.id;
  useEffect(() => onUploadsFinished(id => {
    if (id === projectId) load();
  }), [onUploadsFinished, projectId, load]);

  // 点線枠の表示。右下のパネルと同じキューから、このプロジェクトの分だけを出す
  const myUploads = uploads.items.filter(it => it.projectId === projectId);
  const uploading = myUploads.some(isPendingUpload);
  const currentUpload = myUploads.find(it => it.status === "uploading");
  const uploadFinished = myUploads.filter(it => !isPendingUpload(it)).length;
  // Google形式への変換は Drive との往復があり数秒以上かかるので、大きなぐるぐるを出す
  const convertingUpload = !!currentUpload && currentUpload.convert && !!googleConvertKind(currentUpload.file.name);

  /**
   * 取り込み方を選ばせてからアップロードする。
   * Office文書が混ざっていて、かつ組織がGoogle連携を有効にしているときだけ確認を挟む。
   * フォルダごとのアップロードは件数が多く、1件ずつ判断させる意味が薄いので対象外。
   */
  const startUpload = useCallback((entries: UploadEntry[], targetFolderId?: string | null) => {
    if (entries.length === 0) return;
    const isFolderUpload = entries.some(e => e.dirPath.length > 0);
    const convertible = entries.filter(e => googleConvertKind(e.file.name));
    if (googleDrive && !isFolderUpload && convertible.length > 0) {
      // 前回の選択を引きずらず、毎回まっさらな状態から選ばせる
      setConvertChoice(null);
      setConvertPrompt({ entries, targetFolderId, names: convertible.map(e => e.file.name) });
      return;
    }
    uploadEntries(entries, targetFolderId);
  }, [googleDrive, uploadEntries]);

  /** <input type="file"> から。フォルダ選択(webkitdirectory)なら階層も引き継がれる */
  const uploadFiles = useCallback((incoming: FileList | File[], targetFolderId?: string | null) => {
    const entries = collectInputEntries(incoming);
    if (entries.length >= MAX_UPLOAD_ENTRIES) toast(TOO_MANY_MSG, "error");
    startUpload(entries, targetFolderId);
  }, [startUpload, toast]);

  /**
   * ドロップされたものを取り込む。
   * DataTransfer はイベントを抜けると空になるため、collectDropEntries は
   * await を挟まずここで同期的に呼ぶこと（folderUpload.ts の先頭コメント参照）。
   */
  const handleDropUpload = useCallback((e: DragEvent<HTMLElement>, targetFolderId?: string | null) => {
    collectDropEntries(e.dataTransfer).then(entries => {
      if (entries.length === 0) return;
      if (entries.length >= MAX_UPLOAD_ENTRIES) toast(TOO_MANY_MSG, "error");
      startUpload(entries, targetFolderId);
    }).catch(err => {
      console.error("[FileBox] drop read error:", err);
      toast("ドロップされたフォルダを読み取れませんでした", "error");
    });
  }, [startUpload, toast]);

  const movingRef = useRef(false);
  const [moving, setMoving] = useState(false);
  /** @returns 移動できたら true（移動先選択のダイアログを閉じるかの判断に使う） */
  const handleMoveFile = useCallback(async (file: ProjectFile, targetFolderId: string | null): Promise<boolean> => {
    if (!project) return false;
    if (movingRef.current) return false; // BUG-05 移動中に重ねて落とされても1回だけ動かす
    if (file.isFolder && file.id === targetFolderId) return false;
    const fromFolderId = file.parentId ?? null;
    if (fromFolderId === targetFolderId) return false;
    // 同じフォルダの同名＝同じファイルの版という作りなので、移動先に同名があると
    // 2つのファイルが1つに合体してしまう。改名してから移してもらう。
    if (files.some(o => o.id !== file.id && o.fileName === file.fileName && (o.parentId ?? null) === targetFolderId)) {
      toast(`移動先に同じ名前の${file.isFolder ? "フォルダ" : "ファイル"}「${file.fileName}」があるため移動できません。名前を変更してから移動してください`, "error");
      return false;
    }
    // BRU20-019 移動は数秒かかることがあり、その間なにも出ないと「移動できていない」と思われて
    // 何度も落とし直される。一覧を引き直して元の場所から消えるまで、ぐるぐるを出しておく。
    movingRef.current = true;
    setMoving(true);
    try {
      // 移動はサーバー側で行う。上の重複チェックは画面に見えているファイルしか見られないが、
      // 移動先に自分からは見えない限定公開の同名ファイルがあると版が混ざるので、サーバーで確かめ直す。
      await moveProjectFile(file.id, targetFolderId);
      await load();
      const targetFolder = files.find(f => f.id === targetFolderId);
      toast(`「${file.fileName}」を「${targetFolder?.fileName ?? "ファイルボックス（ルート）"}」へ移動しました`);
      return true;
    } catch (e) {
      toast(e instanceof Error ? e.message : "ファイルの移動に失敗しました", "error");
      return false;
    } finally {
      movingRef.current = false;
      setMoving(false);
    }
  }, [project, files, toast, load]);

  const handleCreateFolder = useCallback(async () => {
    if (!project || !newFolderName.trim()) return;
    const inputName = newFolderName.trim();
    setCreatingFolder(true);
    try {
      const createdName = await createProjectFolder(project.id, inputName, currentFolderId, userName);
      if (createdName !== inputName) {
        toast(`同名のフォルダがあるため名前を変更しました：「${inputName}」→「${createdName}」`);
      }
      toast(`フォルダ「${createdName}」を作成しました`);
      setNewFolderName("");
      setShowFolderModal(false);
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : "フォルダ作成に失敗しました", "error");
    } finally {
      setCreatingFolder(false);
    }
  }, [project, newFolderName, currentFolderId, userName, toast, load]);

  // 改名ダイアログを開く。ファイルは拡張子を触らせないので、編集対象は拡張子を除いた部分だけ。
  const openRename = useCallback((f: ProjectFile) => {
    setRenameTarget(f);
    setRenameName(f.isFolder ? f.fileName : splitFileName(f.fileName).base);
  }, []);

  const handleRename = useCallback(async () => {
    if (!project || !renameTarget || !renameName.trim()) return;
    const isFolder = renameTarget.isFolder;
    const inputName = isFolder ? renameName.trim() : `${renameName.trim()}${splitFileName(renameTarget.fileName).ext}`;
    if (inputName === renameTarget.fileName) { setRenameTarget(null); setRenameName(""); return; }
    setRenaming(true);
    try {
      let finalName: string;
      if (isFolder) {
        // フォルダ名は同じ階層の中だけで重複を避ければよい（版もコメントも持たない）
        const targetParentId = renameTarget.parentId ?? null;
        let query = supabase!
          .from("project_files")
          .select("file_name")
          .eq("project_id", project.id)
          .neq("id", renameTarget.id);

        if (targetParentId === null) {
          query = query.is("parent_id", null);
        } else {
          query = query.eq("parent_id", targetParentId);
        }

        const { data: existingItems } = await query;
        const existingNames = new Set((existingItems ?? []).map(item => item.file_name));

        finalName = inputName;
        if (existingNames.has(finalName)) {
          let counter = 1;
          while (existingNames.has(`${inputName} (${counter})`)) {
            counter++;
          }
          finalName = `${inputName} (${counter})`;
        }

        const { error } = await supabase!
          .from("project_files")
          .update({ file_name: finalName })
          .eq("id", renameTarget.id);
        if (error) throw error;
      } else {
        // ファイル名は版・コメント・WebDAV の引き当てキーなので、
        // 同名の全バージョンとコメントをまとめて付け替えるサーバー側に任せる。
        finalName = await renameProjectFile(renameTarget.id, inputName);

        // Drive 側の名前も合わせる。片方だけ変わると、DevTicketとDriveで
        // 同じファイルが別名に見えて追えなくなる。
        // (api/ 配下のルートファイル同士は import し合わない方針のため2回に分けて呼ぶ)
        if (isGoogleFile(renameTarget)) {
          try {
            await renameGoogleFile(renameTarget.id, finalName);
          } catch (e) {
            // DevTicket側は既に変わっている。ここで失敗しても巻き戻さず、ズレたことだけ伝える
            console.error("[FileBox] google rename failed:", e);
            toast("Googleドライブ側の名前は変更できませんでした", "error");
          }
        }
      }

      if (finalName !== inputName) {
        toast(`同名の${isFolder ? "フォルダ" : "ファイル"}があるため名前を変更しました：「${inputName}」→「${finalName}」`);
      }
      toast(`${isFolder ? "フォルダ名" : "ファイル名"}を「${finalName}」に変更しました`);
      setRenameTarget(null);
      setRenameName("");
      if (!isFolder) emitLinkItemsChanged(project.id, "file"); // 他タブの %サジェストへ即時反映
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : `${isFolder ? "フォルダ" : "ファイル"}名の変更に失敗しました`, "error");
    } finally {
      setRenaming(false);
    }
  }, [project, renameTarget, renameName, toast, load]);

  const handleOpenFolder = useCallback((folder: ProjectFile) => {
    goToFolder(folder.id);
  }, [goToFolder]);

  /** index < 0 は「ファイルボックス」＝ルート */
  const handleNavigateBreadcrumb = useCallback((index: number) => {
    goToFolder(index < 0 ? null : breadcrumbs[index].id);
  }, [breadcrumbs, goToFolder]);

  // ── 各アクション ────────────────────────────────────────────
  const handleDownload = useCallback(async (file: ProjectFile) => {
    try {
      // 🌟 projectFiles.ts のデコード対応ダウンロード関数を呼び出す
      await downloadProjectFile(file.id, file.fileName);
    } catch (e) {
      toast(e instanceof Error ? e.message : "ダウンロードに失敗しました", "error");
    }
  }, [toast]);

  const handleOpenInApp = useCallback(async (file: ProjectFile) => {
    try {
      // WebDAV URL で開くと Office 側の Ctrl+S がそのまま DevTicket に反映される。
      // (署名付きURLは読み取り専用なので、そちらで開くと「読み取り専用」になってしまう)
      const url = await fetchDavUrl(file.id);
      const proto = officeProtocolUrl(file.fileName, url);
      if (!proto) { toast("この形式はアプリで開けません", "error"); return; }
      window.location.href = proto;
      // アプリに処理が移るので、ビューアは閉じて一覧へ戻す
      setPreviewTarget(null);
      toast(`「${file.fileName}」をアプリで開いています。保存すると新しいバージョンとして反映されます`);
    } catch (e) {
      toast(e instanceof Error ? e.message : "アプリの起動に失敗しました", "error");
    }
  }, [toast]);

  // Googleファイルを開く。ビューアは持たず、Google上の編集画面へ送る
  const handleOpenGoogle = useCallback((file: ProjectFile, missing = false) => {
    // Google の「ファイルが見つかりません」に飛ばすより、こちらで理由を伝える
    if (missing) {
      toast(`「${file.fileName}」はGoogleドライブ上で削除されているため開けません`, "error");
      return;
    }
    if (!file.externalUrl) { toast("このファイルのURLが見つかりません", "error"); return; }
    // ENHA2-056 開いた人の権限で、中の文字を取り出し直す（高度検索の対象にする。結果は待たず、開く動きを遅くしない）
    requestGoogleTextExtract(file.id);
    const opened = (r: { opened: boolean; warning?: string }) => {
      if (!r.opened) { toast("別タブを開けませんでした。ブラウザのポップアップの設定を確認してください", "error"); return; }
      if (r.warning) toast(r.warning, "error");
      // draw.io の図は Googleドライブのファイル画面が開くので、そこからの操作を案内する
      if (getFileKind(file.fileName, file.fileType) === "drawio") { toast(DRAWIO_OPEN_HINT, "info"); return; }
      // Office文書も同じくプレビュー画面が開く。編集したい人向けに、その先を案内する
      const office = googleConvertKind(file.fileName);
      if (office) toast(officeOnDriveHint(GOOGLE_APP_LABEL[office]), "info");
    };
    // 元ファイルのまま追加したもの（BRU20-002）は、権限を付けずにそのまま開く。
    // 開けるかどうかは Googleドライブ側の共有で決まる（共有されていない人は Google の「アクセス権が必要です」になる）
    if (file.externalLinked) { opened({ opened: openGoogleFile(file) }); return; }
    // 未紐づけなら先に紐づけるかを尋ねる（BRU17-028）。「紐づけずに開く」を選んだときもここから開く
    guardGoogleOpen(() => {
      // 紐づけたGoogleアカウントに権限が無ければ、付けてから開く（後から紐づけた・後から参加した人向け）
      void openGoogleFileEnsuringAccess(file, googleLinked).then(opened);
    });
  }, [toast, guardGoogleOpen, googleLinked]);

  // GoogleファイルをOffice形式で書き出す。
  // 閲覧者自身のGoogleログインで直接落とすので、サーバーを経由しない。
  // Excel / Word / PowerPoint を Google形式にコピーして、別タブで開く。
  // 元のファイルは残り、Google形式のコピーが同じフォルダに1行増える。
  // クリックのたびに、その時点の最新版から新しくコピーを作る（古いコピーを開き直すと中身が古いため）。
  const convertOpenRef = useRef(false); // BUG-05 連打で何個もコピーを作らせない
  const [convertingOpen, setConvertingOpen] = useState(false);
  const handleOpenAsGoogle = useCallback(async (file: ProjectFile) => {
    const kind = googleConvertKind(file.fileName);
    if (!kind || !project) return;
    if (convertOpenRef.current) return;
    convertOpenRef.current = true;

    // 空タブはクリックと同じ実行の中で確保する（await の後だとポップアップブロックに当たる。pendingTab.ts 参照）
    const appName = `Google${GOOGLE_APP_LABEL[kind]}`;
    const tab = openPendingTab(
      `${appName}で開いています`,
      `「${file.fileName}」を${appName}にコピーして開きます。元のファイルはそのまま残ります。`,
    );
    setConvertingOpen(true);
    try {
      const res = await convertExistingFile(file.id);
      if (tab) tab.location.href = res.url;
      else toast("別タブを開けませんでした。一覧に追加されたファイルをクリックして開いてください", "error");

      // 元のファイルとは別物であることを必ず伝える（片方を編集してももう片方には反映されない）
      toast(`「${res.fileName}」として${appName}にコピーしました。元の「${file.fileName}」とは別のファイルです`);
      if (res.failed.length > 0) {
        toast(`${res.failed.length} 人に共有できませんでした（${summarize(res.failed.map(f => f.name))}）。Googleアカウントをお持ちか確認してください`, "error");
      }
      emitLinkItemsChanged(project.id, "file");
      load();
    } catch (e) {
      try { tab?.close(); } catch { /* 既に閉じられている場合は無視 */ }
      const err = e as Error & { status?: number };
      // 428 = Googleアカウント未連携 / 連携切れ。エラーで終わらせず連携へ誘導する
      if (err?.status === 428) {
        toast("Googleアカウントの連携が必要です。連携画面へ移動します");
        try { await startGoogleOAuth(); } catch { toast("連携を開始できませんでした", "error"); }
        return;
      }
      toast(err?.message || `${appName}で開けませんでした`, "error");
    } finally {
      convertOpenRef.current = false;
      setConvertingOpen(false);
    }
  }, [project, toast, load]);

  // Googleスプレッドシート / ドキュメント / スライドを Excel / Word / PowerPoint に変換する（handleOpenAsGoogle の逆向き）。
  // 元の Googleファイルは残り、通常のファイルとして Office文書が同じフォルダに1行増える。
  // 増えた行は普通にアップロードしたファイルと同じなので、クリックでビュワー → アプリで開く・画面で編集ができる。
  const exportOfficeRef = useRef(false); // BUG-05 連打で何個も作らせない
  const [exportingOffice, setExportingOffice] = useState<GoogleAppKind | null>(null);
  const handleExportAsOffice = useCallback(async (file: ProjectFile) => {
    const kind = OFFICE_EXPORT_KIND[getFileKind(file.fileName, file.fileType)];
    if (!kind || !project) return;
    if (exportOfficeRef.current) return;
    exportOfficeRef.current = true;
    setExportingOffice(kind);
    try {
      const res = await exportGoogleToOffice(file.id);
      // 元のファイルとは別物であることを必ず伝える（片方を編集してももう片方には反映されない）
      toast(`「${res.fileName}」として${OFFICE_APP_LABEL[kind]}に変換しました。元の「${file.fileName}」とは別のファイルです`);
      emitLinkItemsChanged(project.id, "file");
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : `${OFFICE_APP_LABEL[kind]}に変換できませんでした`, "error");
    } finally {
      exportOfficeRef.current = false;
      setExportingOffice(null);
    }
  }, [project, toast, load]);

  const handleExportGoogle = useCallback((file: ProjectFile) => {
    const url = googleExportUrl(file);
    if (!url) { toast("この形式は書き出せません", "error"); return; }
    window.open(url, "_blank", "noopener,noreferrer");
  }, [toast]);

  // リンクを知っている全員が編集できる状態にする / やめる。
  // URLが実質のパスワードになるため既定はオフ。ここから明示的に入れてもらう。
  const linkSharingRef = useRef(false);
  const handleToggleLinkShare = useCallback(async (file: ProjectFile) => {
    // BUG-05 連打ガード。Drive への往復があるので state だけでは抜ける
    if (linkSharingRef.current) return;
    linkSharingRef.current = true;
    const next = !file.linkShared;
    try {
      await setGoogleLinkShare(file.id, next);
      toast(next
        ? `「${file.fileName}」をリンクを知っている全員が編集できる状態にしました`
        : `「${file.fileName}」のリンク共有を解除しました`);
      load();
    } catch (e) {
      toast(e instanceof Error ? e.message : "リンク共有の変更に失敗しました", "error");
    } finally {
      linkSharingRef.current = false;
    }
  }, [toast, load]);

  // ── 公開範囲（限定公開） ─────────────────────────────────
  // 設定できるのは所有者（最初にアップロードした人）だけ。判定はサーバー側が行う。
  useEffect(() => {
    if (!shareTarget || !project) return;
    let cancelled = false;
    setLoadingCandidates(true);
    void loadFileShareCandidates(project.id, userOrgId, userId).then(list => {
      if (cancelled) return;
      setShareCandidates(list);
      setLoadingCandidates(false);
    });
    return () => { cancelled = true; };
  }, [shareTarget?.id, project?.id, userOrgId, userId]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * 公開範囲の変更を1つ実行する。DevTicket 側を変えた後、Googleドライブ上のファイルなら
   * Drive 側の編集者も合わせる（api/ 配下のルートファイル同士は import し合わない方針のため2回に分けて呼ぶ）。
   */
  const changeShare = useCallback(async (file: ProjectFile, change: () => Promise<unknown>, done: string) => {
    if (sharingRef.current) return;
    sharingRef.current = true;
    try {
      await change();
      // 元ファイルのまま追加したもの（BRU20-002）は一覧で隠すだけ。Googleドライブ側の権限は変えない
      if (isGoogleFile(file) && !file.externalLinked) {
        try {
          const r = await syncGoogleFileAcl(file.id);
          if (r.failed.length > 0) {
            toast(`Googleドライブ側で権限を変更できなかった相手がいます：${summarize(r.failed.map(f => f.name))}`, "error");
          }
        } catch (e) {
          // DevTicket 側は既に変わっている。巻き戻さず、ズレたことだけ伝える
          console.error("[FileBox] google acl sync failed:", e);
          toast(`Googleドライブ側の権限は変更できませんでした（${e instanceof Error ? e.message : "不明なエラー"}）。ファイルボックス上の公開範囲は変更されています`, "error");
        }
      }
      toast(done);
      emitLinkItemsChanged(file.projectId, "file"); // 他タブの %サジェストへ即時反映
      await load();
    } catch (e) {
      toast(e instanceof Error ? e.message : "公開範囲の変更に失敗しました", "error");
    } finally {
      sharingRef.current = false;
    }
  }, [toast, load]);

  // モーダルの onClose は escStack に積まれるため、毎レンダーで作り直さないよう固定する
  const closeShare = useCallback(() => setShareTarget(null), []);
  const closePreview = useCallback(() => { setPreviewTarget(null); setFocusComment(null); }, []);
  const closeDelete = useCallback(() => { setDeleteTarget(null); setDeleteFromDrive(false); }, []);

  // 共有用リンク。Slack やメールに貼ると、開いた人はそのままプレビュー（フォルダなら
  // そのフォルダを開いた状態）で着地する。
  // （DevTicket内の本文に貼る場合は %メンションの方が画面遷移せず戻れるので推奨）
  const copyShareLink = useCopyShareLink(projectSlug ?? project?.slug);
  const handleCopyLink = useCallback((file: ProjectFile) => {
    void copyShareLink({ kind: file.isFolder ? "file-folder" : "file", id: file.id });
  }, [copyShareLink]);

  /**
   * @param alsoDrive  Googleドライブ上の実体もゴミ箱へ入れる（確認ダイアログのチェック）
   * @param googleCount 対象に含まれる Googleドライブ上のファイルの件数（文言の出し分け用）
   */
  const handleDelete = useCallback(async (file: ProjectFile, alsoDrive: boolean, googleCount: number) => {
    // BUG-05 await を含むので ref で二重起動を止める。
    // ダイアログは閉じずに「処理中...」を出したままにするので、state だけでは素通りしうる。
    if (deletingRef.current) return;
    deletingRef.current = true;
    try {
      // ★ Drive 側が先。DevTicket の行を消すと、実体を指す external_id ごと消えて
      //   「どのファイルを消せばいいか」が分からなくなる。
      //   消せないものがあっても DevTicket 側の削除は続ける（結果はトーストで伝える）。
      let drive: TrashResult | null = null;
      let driveError: string | null = null;
      if (alsoDrive) {
        try {
          drive = await trashGoogleFiles(file.isFolder ? { folderId: file.id } : { fileId: file.id });
        } catch (e) {
          driveError = e instanceof Error ? e.message : "Googleドライブ側で削除できませんでした";
        }
      }

      // KAIZEN2611-024 共有ドライブの写し（フォルダ・ファイル）も、行を消す前にゴミ箱へ入れる。
      // Googleのファイルの実体は上の trashGoogleFiles が受け持つので、ここでは触らない。
      // 元ファイルのまま追加したものは、写しのフォルダに置いたショートカットだけをゴミ箱へ入れる（参照先には触らない。KAIZEN2611-025）。
      // フォルダで「Drive には残す」を選んだときは、中の Googleのファイルをプロジェクトのフォルダへ出してから入れる。
      // 入れられなくても Dev Ticket の削除は続ける（結果はトーストで伝える）
      let mirrorError: string | null = null;
      if (googleDrive?.mode === "shared_drive" && (!isGoogleFile(file) || file.externalLinked)) {
        try {
          const r = await trashDriveMirror(file.id, !alsoDrive);
          if (r.failed.length > 0) mirrorError = summarize(r.failed.map(f => `${f.name}（${f.reason}）`));
        } catch (e) {
          mirrorError = e instanceof Error ? e.message : "Googleドライブの写しをゴミ箱へ入れられませんでした";
        }
      }

      try {
        await deleteProjectFile(file.id);
      } catch (e) {
        toast(e instanceof Error ? e.message : "削除に失敗しました", "error");
        return;
      }

      toast(!alsoDrive && (googleCount > 0 || file.externalLinked)
        ? `「${file.fileName}」をファイルボックスから削除しました。Googleドライブ上のファイルは残っています`
        : `「${file.fileName}」を削除しました`);
      if (mirrorError) {
        toast(`Googleドライブの写しをゴミ箱へ入れられませんでした：${mirrorError}。Googleドライブには残っています`, "error");
      }

      // Drive 側の結果は別のトーストで伝える。消せなかったものに必ず気づけるようにする
      if (alsoDrive) {
        if (driveError) {
          toast(`Googleドライブ上のファイルは削除できませんでした（${driveError}）。Googleドライブには残っています`, "error");
        } else if (drive && drive.failed.length > 0) {
          toast(`Googleドライブ上のファイル ${drive.failed.length} 件を削除できませんでした：`
            + `${summarize(drive.failed.map(f => f.name))}。Googleドライブには残っています`, "error");
        } else if (drive && drive.trashed > 0) {
          toast(drive.trashed > 1
            ? `Googleドライブ上のファイル ${drive.trashed} 件をゴミ箱へ移動しました`
            : "Googleドライブ上のファイルをゴミ箱へ移動しました");
        }
      }

      if (file.isFolder) {
        // フォルダの行を消すと子孫の行もDBのカスケードで消える。画面側も同じ範囲を落とす
        // （残すと、検索したときだけ消えたはずのファイルが出てくる）
        const gone = new Set([file.id, ...collectDescendants(files, file.id).map(f => f.id)]);
        setFiles(prev => prev.filter(f => !gone.has(f.id)));
      } else if (isGoogleFile(file)) {
        // Googleドライブ上のファイルはサーバー側も id で1行だけ消す（同名＝別バージョンではない）
        setFiles(prev => prev.filter(f => f.id !== file.id));
      } else {
        // サーバー側は同じフォルダの同名の全バージョンを消すので、画面側も同じ粒度で消す
        setFiles(prev => prev.filter(f => !isSameFile(f, file)));
      }
      emitLinkItemsChanged(file.projectId, "file");
    } finally {
      deletingRef.current = false;
    }
  }, [toast, files, googleDrive]);

  // 保存や差し替えのたびに版が増えるので、一覧は同名ファイルの最新版だけを見せる。
  // (files は created_at 降順で取得済み。同じフォルダの同名なら version が大きい方を残す)
  const latestOnly = files.filter(f =>
    !files.some(o => isSameFile(o, f) && o.version > f.version));

  const currentLevelItems = search
    ? latestOnly.filter(f => f.fileName.toLowerCase().includes(search.toLowerCase()) || f.uploadedBy.toLowerCase().includes(search.toLowerCase()))
    : latestOnly.filter(f => (f.parentId ?? null) === currentFolderId);

  const visible = currentLevelItems;

  // 「移動」ボタンの移動先の候補（フォルダだけ）。自分自身と自分の中のフォルダは FolderMoveModal 側で除く
  const moveFolderItems = useMemo<DocTreeItem[]>(() => files
    .filter(f => f.isFolder)
    .map(f => ({ id: f.id, parentId: f.parentId ?? null, title: f.fileName, isFolder: true })), [files]);
  const closeMove = useCallback(() => setMoveTarget(null), []);

  // パンくずをドロップ先にする。上の階層へ戻すのにフォルダ行は使えないので、
  // 一覧の行を掴んでパンくずで離せば、その階層へ移動できるようにする。
  // 外から来たファイル/フォルダはフォルダ行と同じく、その階層へアップロードする。
  const crumbDropProps = (targetFolderId: string | null) => {
    const key = targetFolderId ?? ROOT_CRUMB;
    // 今いる場所へ落としても何も変わらないので、ドロップ先として扱わない
    const isSameFolder = !!draggingFile && (draggingFile.parentId ?? null) === targetFolderId;
    return {
      onDragOver: (e: DragEvent<HTMLElement>) => {
        // 何もしない場所でも preventDefault しないとブラウザがファイルを開いてしまう
        e.preventDefault();
        e.stopPropagation();
        const isExternal = e.dataTransfer.types.includes("Files");
        if (!isExternal && (!draggingFile || isSameFolder)) {
          e.dataTransfer.dropEffect = "none";
          return;
        }
        e.dataTransfer.dropEffect = isExternal ? "copy" : "move";
        if (dragOverCrumb !== key) setDragOverCrumb(key);
      },
      onDragLeave: (e: DragEvent<HTMLElement>) => {
        if (e.currentTarget.contains(e.relatedTarget as Node)) return;
        setDragOverCrumb(prev => (prev === key ? null : prev));
      },
      onDrop: (e: DragEvent<HTMLElement>) => {
        e.preventDefault();
        e.stopPropagation();
        setDragOverCrumb(null);
        if (e.dataTransfer.types.includes("Files")) {
          handleDropUpload(e, targetFolderId);
        } else if (draggingFile && !isSameFolder) {
          handleMoveFile(draggingFile, targetFolderId);
          setDraggingFile(null);
        }
      },
    };
  };

  const crumbStyle = (targetFolderId: string | null, isCurrent: boolean): CSSProperties => {
    const isHover = dragOverCrumb === (targetFolderId ?? ROOT_CRUMB);
    return {
      background: isHover ? "#FEF3C7" : "none",
      border: "none",
      outline: isHover ? "2px dashed #D97706" : "none",
      outlineOffset: -2,
      borderRadius: 6,
      cursor: "pointer",
      color: isHover ? "#B45309" : isCurrent ? "#1A1714" : "#059669",
      fontWeight: isCurrent ? 700 : 600,
      // ドラッグで狙いやすいよう当たり判定を広げる（見た目の位置は margin で打ち消す）
      padding: "3px 6px",
      margin: "-3px -6px",
      fontSize: 12,
      transition: "background 0.15s",
    };
  };

  // ── ガード ─────────────────────────────────────────────────
  // 黙ってリダイレクトせず、理由と開こうとしたURLを出す（docs/not-found-page-design.md）。
  const accessBlocked = projectAccessView(notFound ? null : project, { userRole, userName, userOrgId });
  if (!loading && accessBlocked) return accessBlocked;

  return (
    <div style={{ padding: "24px 24px 0", minWidth: 900 }}>
      {/* 🌟 パンくず〜アップロード欄までを画面上部に固定する。
          ファイルが増えると下スクロールでタブ・検索・パンくずが見切れ、
          他画面へ移動することも、フォルダを辿ることもできなくなっていた。
          カードは「固定する上半分」と「スクロールする一覧」に分けて、
          角丸と枠線をつなぎ合わせて1枚のカードに見せている。
          margin の -24px は外側の padding を打ち消すため（背景を左右いっぱいに敷く） */}
      <div ref={stickyHeaderRef} style={{ position: "sticky", top: 0, zIndex: 200, background: "#F5F6F8", margin: "-24px -24px 0", padding: "24px 24px 0" }}>
        {/* パンくず・見出し・サブナビの並びは他のプロジェクト配下の画面（議事録／ナレッジノート等）と揃える。
            ここだけパンくずが無く、見出しから始まっていたので全体が上にずれていた */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 18, fontSize: 12 }}>
          <button onClick={() => navigate("/projects")}
            style={{ color: "#059669", fontWeight: 600, background: "none", border: "none", cursor: "pointer", fontSize: 12, display: "flex", alignItems: "center", gap: 4 }}>
            <FolderKanban style={{ width: 12, height: 12 }} /> プロジェクト
          </button>
          <ChevronRight style={{ width: 10, height: 10, color: "#C9C4BB" }} />
          <span style={{ color: "#1A1714", fontWeight: 600 }}>{project?.name ?? projectSlug ?? ""}</span>
        </div>

        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", marginBottom: 12 }}>
          {/* 🌟 BRU13-047: タブ(ProjectSubNav)は固定幅。幅が足りない時はこの見出し側が先に縮む */}
          <div style={{ minWidth: 0 }}>
            <h1 style={{ fontSize: 20, fontWeight: 800, color: "#1A1714", fontFamily: "var(--font-heading)", letterSpacing: "-0.02em", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>ファイルボックス</h1>
            {/* 読み込み中に「0 件」と出てから件数が入れ替わるのを避ける */}
            <p style={{ fontSize: 12, color: "#A09790", marginTop: 3, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {!project ? "..." : loading ? project.name : `${project.name} · ${latestOnly.length} 件`}
            </p>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0 }}>
            <ProjectSubNav projectSlug={projectSlug ?? project?.slug ?? ""} active="files" marginBottom={0}
              minutesPerm={effectiveMinutesPerm} wikiPerm={effectiveWikiPerm}
              backlogPerm={effectiveBacklogPerm} whiteboardPerm={effectiveWhiteboardPerm} />
          </div>
        </div>
        {/* カードの上半分。ここまでが固定側。下の一覧カードと枠線をつなげるため
            下辺の枠線と角丸は持たせない */}
        <div style={{ background: "#FFFFFF", borderRadius: "14px 14px 0 0", border: "1px solid rgba(26,23,20,0.07)", borderBottom: "none", padding: "14px 14px 14px" }}>
        {/* 検索・フォルダ作成・パンくず */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 12, flexWrap: "wrap" }}>
          <div style={{ position: "relative", width: 320 }}>
            <Search style={{ position: "absolute", left: 9, top: "50%", transform: "translateY(-50%)", width: 12, height: 12, color: search ? "#059669" : "#C9C4BB", pointerEvents: "none" }} />
            <input value={search} onChange={e => setSearch(e.target.value)} placeholder="ファイル名・アップロード者で検索..."
              style={{ width: "100%", boxSizing: "border-box", padding: "7px 28px", fontSize: 12, background: "#F4F5F6", border: `1px solid ${search ? "rgba(5,150,105,0.25)" : "transparent"}`, borderRadius: 8, outline: "none", fontFamily: "inherit" }} />
            {search && (
              <button onClick={() => setSearch("")} style={{ position: "absolute", right: 7, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", cursor: "pointer", padding: 2, color: "#A09790", display: "flex", alignItems: "center" }}>
                <X style={{ width: 11, height: 11 }} />
              </button>
            )}
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            {/* Googleアプリ（スプレッドシート/ドキュメント/スライド）を新規作成する。
                組織設定がオフのときは出さない */}
            {project && googleDrive && (
              <GoogleAppsButton
                projectId={project.id}
                parentId={currentFolderId}
                drive={googleDrive}
                userId={userId}
                onCreated={load}
                toast={toast}
              />
            )}
            {/* フォルダをそのまま上げる。ドラッグ&ドロップでも同じことができるが、
                クリックからも選べるようにしておく（ドロップできない環境向け） */}
            <label style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 12px", background: "#FFFBEB", color: "#D97706", border: "1px solid #FDE68A", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
              <FolderUp style={{ width: 14, height: 14 }} /> フォルダをアップロード
              {/* 送信中に選ばれたものは、断らずにキューの最後に足す */}
              <input type="file" style={{ display: "none" }}
                // React の型に無い属性。フォルダ選択ダイアログにするために必要。
                {...({ webkitdirectory: "", directory: "" } as Record<string, string>)}
                onChange={e => { uploadFiles(e.target.files || []); e.target.value = ""; }} />
            </label>
            <button onClick={() => setShowFolderModal(true)}
              style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 12px", background: "#ECFDF5", color: "#059669", border: "1px solid #A7F3D0", borderRadius: 8, fontSize: 12, fontWeight: 600, cursor: "pointer" }}>
              <FolderPlus style={{ width: 14, height: 14 }} /> フォルダ作成
            </button>
          </div>
        </div>

        {/* パンくずナビゲーション */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 12, fontSize: 12, flexWrap: "wrap" }}>
          <button onClick={() => handleNavigateBreadcrumb(-1)}
            {...crumbDropProps(null)}
            style={crumbStyle(null, breadcrumbs.length === 0)}>
            ファイルボックス
          </button>
          {breadcrumbs.map((b, idx) => (
            <div key={b.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <ChevronRight style={{ width: 10, height: 10, color: "#C9C4BB" }} />
              <button onClick={() => handleNavigateBreadcrumb(idx)}
                {...crumbDropProps(b.id)}
                style={crumbStyle(b.id, idx === breadcrumbs.length - 1)}>
                {b.name}
              </button>
            </div>
          ))}
          {draggingFile && (
            <span style={{ marginLeft: 8, fontSize: 11, color: "#B0A9A4" }}>
              パンくずで離すとその階層へ移動します
            </span>
          )}
        </div>

        {/* 容量（組織全体の使用量 / プランの上限） */}
        {usage !== null && <StorageUsageBar usage={usage} />}
        {googleDrive?.mode === "shared_drive" && driveMirror && <DriveMirrorBanner progress={driveMirror} />}

        {/* アップロード */}
        <div ref={uploadAreaRef}
          onDragOver={e => { e.preventDefault(); setDragOver(true); }}
          onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node)) setDragOver(false); }}
          onDrop={e => { e.preventDefault(); setDragOver(false); handleDropUpload(e); }}
          style={{ marginBottom: 0 }}>
          <label style={{ display: "flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "16px 12px", border: `1.5px dashed ${dragOver ? "rgba(5,150,105,0.5)" : "rgba(26,23,20,0.12)"}`, borderRadius: 10, cursor: "pointer", background: dragOver ? "rgba(5,150,105,0.04)" : "#FAFAF8", transition: "border-color 0.15s, background 0.15s" }}>
            {uploading && !dragOver
              ? <Loader2 style={{ width: 14, height: 14, color: "#059669", animation: "spin 1s linear infinite", flexShrink: 0 }} />
              : <Upload style={{ width: 14, height: 14, color: dragOver ? "#059669" : "#B0A9A4", flexShrink: 0 }} />}
            <span style={{ fontSize: 12, color: dragOver || uploading ? "#059669" : "#B0A9A4", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {dragOver ? (uploading ? "ドロップしてアップロード待ちに追加" : "ドロップして追加")
                : uploading
                ? `アップロード中...${myUploads.length > 1 ? `（${Math.min(uploadFinished + 1, myUploads.length)} / ${myUploads.length}）` : ""}`
                  + (currentUpload
                    ? isConvertingUpload(currentUpload)
                      ? `「${currentUpload.file.name}」Google形式に変換中`
                      : `「${currentUpload.file.name}」${uploadPercent(currentUpload)}%（${formatFileSize(currentUpload.loaded)} / ${formatFileSize(currentUpload.file.size)}）`
                    : "")
                : `クリックしてファイルを追加、またはドラッグ&ドロップ（フォルダごと可・1ファイル ${formatFileSize(MAX_UPLOAD_FILE_SIZE)} まで）`}
            </span>
            {/* 送信中に選ばれたものは、断らずにキューの最後に足す */}
            <input type="file" multiple style={{ display: "none" }}
              onChange={e => { uploadFiles(e.target.files || []); e.target.value = ""; }} />
          </label>
        </div>
        </div>{/* カードの上半分ここまで */}
      </div>{/* 固定ヘッダーここまで */}

      {/* 一覧。ここだけがスクロールする。上のカードと枠線をつなげるため、
          上辺の枠線と角丸は持たせない */}
      <div style={{ background: "#FFFFFF", borderRadius: "0 0 14px 14px", border: "1px solid rgba(26,23,20,0.07)", borderTop: "none", padding: "0 14px 14px" }}>
        {/* 一覧 */}
        {loading ? (
          <FileListSkeleton />
        ) : visible.length === 0 ? (
          <div style={{ padding: "50px 0", textAlign: "center" }}>
            <FileIcon style={{ width: 30, height: 30, color: "#D4CEC8", margin: "0 auto 10px" }} />
            <p style={{ fontSize: 12, color: "#B0A9A4", margin: 0 }}>
              {search ? `「${search}」に一致するファイルがありません` : "ファイルがありません"}
            </p>
          </div>
        ) : (
          <div>
            {visible.map(f => {
              if (f.isFolder) {
                const isFolderHover = dragOverFolderId === f.id;
                return (
                  <div key={f.id} onClick={() => handleOpenFolder(f)}
                    onDragOver={e => { e.preventDefault(); e.stopPropagation(); setDragOverFolderId(f.id); }}
                    onDragLeave={e => { e.preventDefault(); e.stopPropagation(); setDragOverFolderId(null); }}
                    onDrop={e => {
                      e.preventDefault();
                      e.stopPropagation();
                      setDragOverFolderId(null);
                      // 外から来たファイル/フォルダか、画面内の行を掴んだ移動かを見分ける。
                      // 行の移動は text/plain しか持たないので types に "Files" は入らない。
                      if (e.dataTransfer.types.includes("Files")) {
                        handleDropUpload(e, f.id);
                      } else if (draggingFile) {
                        handleMoveFile(draggingFile, f.id);
                        setDraggingFile(null);
                      }
                    }}
                    style={{
                      display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 8, cursor: "pointer", borderBottom: "1px solid rgba(26,23,20,0.05)",
                      background: isFolderHover ? "#FEF3C7" : "transparent",
                      outline: isFolderHover ? "2px dashed #D97706" : "none",
                      outlineOffset: -2,
                      transition: "background 0.15s",
                    }}>
                    <span style={{ width: 30, height: 30, borderRadius: 7, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "#FEF3C7" }}>
                      <Folder style={{ width: 15, height: 15, color: "#D97706" }} />
                    </span>
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <TruncatedText as="p" text={f.fileName}
                        style={{ margin: 0, fontSize: 13, fontWeight: 700, color: "#1A1714" }}>
                        {f.fileName}
                        {isFolderHover && (
                          <span style={{ marginLeft: 8, fontSize: 11, fontWeight: 600, color: "#D97706" }}>ここへ追加・移動</span>
                        )}
                      </TruncatedText>
                      <p style={{ margin: "2px 0 0", fontSize: 11, color: "#A09790" }}>
                        フォルダ · {f.uploadedBy || "不明"} · {formatDateTime(f.createdAt)}
                      </p>
                    </div>
                    <button onClick={e => { e.stopPropagation(); handleCopyLink(f); }} title="リンクをコピー"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Link2 style={{ width: 13, height: 13 }} />
                    </button>
                    {/* ドラッグせずに、移動先のフォルダを選んで移す（BRU22-001） */}
                    <button onClick={e => { e.stopPropagation(); setMoveTarget(f); }} title="移動" aria-label="移動"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <FolderInput style={{ width: 13, height: 13 }} />
                    </button>
                    <button onClick={e => { e.stopPropagation(); openRename(f); }} title="名前を変更"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Pencil style={{ width: 13, height: 13 }} />
                    </button>
                    {/* 中身に他の人のファイルが入っているかはサーバーが確かめる（消せないときは理由が返る） */}
                    {(canDeleteAny || f.ownerId === userId) && (
                      <button onClick={e => { e.stopPropagation(); setDeleteTarget(f); }} title="削除"
                        style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                        <Trash2 style={{ width: 13, height: 13 }} />
                      </button>
                    )}
                  </div>
                );
              }

              // Googleファイルは拡張子を持たないので、種別は file_type(MIME)で見る
              const kind = getFileKind(f.fileName, f.fileType);
              const Icon = KIND_ICON[kind];
              const isGoogle = isGoogleFile(f);
              const isMissing = isGoogle && missingGoogleIds.has(f.id);
              // 所有者 = 最初にアップロードした人。公開範囲を変えられるのは所有者だけ
              const isMine = !!f.ownerId && f.ownerId === userId;
              const sharedWith = f.aclId ? (shareMap[f.aclId] ?? []) : [];
              return (
                <div key={f.id} onClick={() => isGoogle ? handleOpenGoogle(f, isMissing) : setPreviewTarget(f)}
                  draggable
                  onDragStart={e => {
                    setDraggingFile(f);
                    e.dataTransfer.setData("text/plain", f.id);
                  }}
                  onDragEnd={() => { setDraggingFile(null); setDragOverCrumb(null); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 10, padding: "10px 10px", borderRadius: 8, cursor: "grab", borderBottom: "1px solid rgba(26,23,20,0.05)",
                    opacity: draggingFile?.id === f.id ? 0.4 : 1,
                  }}>
                  {/* Office と Google は色が近いので、形で見分けられるアイコンにする */}
                  <FileKindIcon kind={kind} fallback={Icon} fallbackColor={KIND_COLOR[kind]} />
                  <div style={{ flex: 1, minWidth: 0 }}>
                    <TruncatedText as="p" text={f.fileName}
                      style={{ margin: 0, fontSize: 13, fontWeight: 600, color: "#1A1714" }}>
                      {f.fileName}
                      {/* Googleファイルに版の概念は無い（常に v1）ので出さない */}
                      {!isGoogle && f.version > 1 && (
                        <span style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#EEF2FF", color: "#4F46E5" }}>v{f.version}</span>
                      )}
                      {/* 限定公開。プロジェクト全員には見えていないことを一覧で分かるようにする */}
                      {f.aclId && (
                        <span title={sharedWith.length === 0
                          ? "限定公開: 追加した人だけが見られます"
                          : `限定公開: 追加した人と ${sharedWith.map(m => m.name || "（不明なユーザー）").join("、")} だけが見られます`}
                          style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: PRIVATE_BG, color: PRIVATE_COLOR, border: `1px solid ${PRIVATE_BORDER}`, display: "inline-flex", alignItems: "center", gap: 3 }}>
                          <Lock style={{ width: 9, height: 9 }} />
                          {sharedWith.length === 0 ? (isMine ? "自分のみ" : "限定公開") : `${sharedWith.length}人に共有`}
                        </span>
                      )}
                      {/* リンク共有は「URLを知っていれば誰でも編集できる」状態。
                          気づかないまま放置されないよう、一覧で常に見えるようにする */}
                      {f.linkShared && (
                        <span title="リンクを知っている全員が編集できます"
                          style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#FEF3C7", color: "#B45309", display: "inline-flex", alignItems: "center", gap: 3 }}>
                          <Globe style={{ width: 9, height: 9 }} />リンク公開中
                        </span>
                      )}
                      {/* コピーせず元ファイルのまま追加したもの（BRU20-002）。開けるかどうかは Drive 側の共有で決まる */}
                      {f.externalLinked && (
                        <span title="Googleドライブ上の元のファイルをそのまま開きます。開けるかどうかは Googleドライブ側の共有設定で決まります"
                          style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#EFF6FF", color: "#1D4ED8", display: "inline-flex", alignItems: "center", gap: 3 }}>
                          <ExternalLink style={{ width: 9, height: 9 }} />元ファイル
                        </span>
                      )}
                      {/* Drive 側で消された行。DevTicket 側は消さずに、開けないことだけ伝える */}
                      {isMissing && (
                        <span title="Googleドライブ上で削除されているため開けません"
                          style={{ marginLeft: 6, fontSize: 10, fontWeight: 700, padding: "1px 6px", borderRadius: 10, background: "#FEF2F2", color: "#DC2626" }}>
                          Driveで削除済み
                        </span>
                      )}
                    </TruncatedText>
                    <p style={{ margin: "2px 0 0", fontSize: 11, color: "#A09790" }}>
                      {/* Googleドライブ上のファイルは種別を出す（拡張子が無く、名前だけでは何か分からないため）。
                          サイズは行の右側に出す */}
                      {isGoogle && `${googleFileLabel(f)} · `}{f.uploadedBy || "不明"} · {formatDateTime(f.createdAt)}
                    </p>
                  </div>
                  {/* サイズ（最新版のもの）。Google形式はサイズを持たないので空欄にする */}
                  <span style={{ width: 72, flexShrink: 0, textAlign: "right", fontSize: 11, color: "#6B6458", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums" }}>
                    {!isGoogle || f.fileSize > 0 ? formatFileSize(f.fileSize) : ""}
                  </span>
                  <button onClick={e => { e.stopPropagation(); handleCopyLink(f); }} title="リンクをコピー"
                    style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                    <Link2 style={{ width: 13, height: 13 }} />
                  </button>
                  {/* 公開範囲。変更できるのは所有者だけ。限定公開のファイルは、
                      共有された人とオーナーも「誰に共有されているか」を見られる（読み取り専用） */}
                  {(isMine || f.aclId) && (
                    <button onClick={e => { e.stopPropagation(); setShareTarget(f); }}
                      title={!f.aclId ? "公開範囲を設定する（限定公開にする）"
                        : isMine ? "公開範囲（限定公開）を変更する" : "公開範囲（限定公開）を確認する"}
                      style={{ background: "none", border: "none", cursor: "pointer", color: f.aclId ? PRIVATE_COLOR : "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Lock style={{ width: 13, height: 13 }} />
                    </button>
                  )}
                  {/* 元ファイルのまま追加したものの共有は、Googleドライブ側の持ち主が決める */}
                  {isGoogle && !f.externalLinked && (
                    <button onClick={e => { e.stopPropagation(); handleToggleLinkShare(f); }}
                      title={f.linkShared ? "リンク共有を解除する" : "リンクを知っている全員が編集できるようにする"}
                      style={{ background: "none", border: "none", cursor: "pointer", color: f.linkShared ? "#D97706" : "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Globe style={{ width: 13, height: 13 }} />
                    </button>
                  )}
                  {/* Excel / Word / PowerPoint を Google形式にコピーして開く。
                      連携が有効な組織で、変換できる拡張子のときだけ（.xlsm は対象外） */}
                  {!isGoogle && googleDrive && googleConvertKind(f.fileName) && (() => {
                    const gk = googleConvertKind(f.fileName)!;
                    const label = `Google${GOOGLE_APP_LABEL[gk]}で開く（コピーを作成）`;
                    return (
                      <button onClick={e => { e.stopPropagation(); void handleOpenAsGoogle(f); }}
                        title={label} aria-label={label} disabled={convertingOpen}
                        style={{ background: "none", border: "none", cursor: convertingOpen ? "wait" : "pointer", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                        <GoogleGLogo size={13} />
                      </button>
                    );
                  })()}
                  {/* 上の逆向き。スプレッドシート / ドキュメント / スライドを Excel / Word / PowerPoint に変換する。
                      Drive で削除済みのものは中身を読めないので出さない。元ファイルのまま追加したものにも出さない */}
                  {isGoogle && !isMissing && !f.externalLinked && googleDrive && OFFICE_EXPORT_KIND[kind] && (() => {
                    const ok = OFFICE_EXPORT_KIND[kind]!;
                    const label = `${OFFICE_APP_LABEL[ok]}に変換（コピーを作成）`;
                    return (
                      <button onClick={e => { e.stopPropagation(); void handleExportAsOffice(f); }}
                        title={label} aria-label={label} disabled={exportingOffice !== null}
                        style={{ background: "none", border: "none", cursor: exportingOffice ? "wait" : "pointer", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                        <OfficeLetterIcon kind={ok} size={13} />
                      </button>
                    );
                  })()}
                  {/* Googleドライブ上のファイルは storage に実体が無いので、Drive から直接落とす。
                      Google形式だけは元の形式が無いため Office形式へ書き出す。
                      Googleドライブのフォルダはファイルとして落とせないので出さない（KAIZEN2611-007） */}
                  {kind !== "gfolder" && (
                    <button onClick={e => { e.stopPropagation(); isGoogle ? handleExportGoogle(f) : handleDownload(f); }}
                      title={kind === "gsheet" || kind === "gdoc" || kind === "gslide"
                        ? "Office形式でダウンロード" : "ダウンロード"}
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Download style={{ width: 13, height: 13 }} />
                    </button>
                  )}
                  {/* ドラッグせずに、移動先のフォルダを選んで移す（BRU22-001） */}
                  <button onClick={e => { e.stopPropagation(); setMoveTarget(f); }} title="移動" aria-label="移動"
                    style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                    <FolderInput style={{ width: 13, height: 13 }} />
                  </button>
                  {/* 元ファイルのまま追加したものの名前は Googleドライブ側で変える（変更は一覧に取り込まれる） */}
                  {!f.externalLinked && (
                    <button onClick={e => { e.stopPropagation(); openRename(f); }} title="名前を変更"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Pencil style={{ width: 13, height: 13 }} />
                    </button>
                  )}
                  {/* 削除できるのは 所有者 / オーナー / 「ファイルの削除」権限を持つ人 */}
                  {(canDeleteAny || isMine) && (
                    <button onClick={e => { e.stopPropagation(); setDeleteTarget(f); }} title="削除"
                      style={{ background: "none", border: "none", cursor: "pointer", color: "#C9C4BB", padding: 5, display: "flex", alignItems: "center", flexShrink: 0 }}>
                      <Trash2 style={{ width: 13, height: 13 }} />
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {convertingUpload && <BlockingSpinner label="Google形式に変換してアップロードしています" />}
      {moving && <BlockingSpinner label="ファイルを移動しています" />}
      {convertingOpen && <BlockingSpinner label="Google形式にコピーしています" />}
      {exportingOffice && <BlockingSpinner label={`${OFFICE_APP_LABEL[exportingOffice]}に変換しています`} />}
      {googleLinkGate.dialog}
      {previewTarget && (
        <FileViewerModal file={previewTarget} onClose={closePreview}
          onDownload={handleDownload} onOpenInApp={handleOpenInApp}
          focusCommentId={focusComment?.commentId ?? null}
          focusReplyId={focusComment?.replyId ?? null}
          versions={files.filter(f => isSameFile(f, previewTarget))}
          onRestored={() => {
            toast(`「${previewTarget.fileName}」を過去のバージョンに戻しました`);
            load(); if (project) emitLinkItemsChanged(project.id, "file");
          }}
          onSaved={() => { load(); if (project) emitLinkItemsChanged(project.id, "file"); }} />
      )}
      {shareTarget && (() => {
        // 設定を変えるたびに一覧を引き直すので、開いた時点の行ではなく最新の行を見せる
        const current = files.find(f => f.id === shareTarget.id) ?? shareTarget;
        const name = current.fileName;
        return (
          <FileShareDialog
            file={current}
            shares={current.aclId ? (shareMap[current.aclId] ?? []) : []}
            canManage={!!current.ownerId && current.ownerId === userId}
            candidates={shareCandidates}
            loadingCandidates={loadingCandidates}
            onMakePrivate={() => changeShare(current, () => setFileVisibility(current.id, true),
              `「${name}」を限定公開にしました。いまはあなただけが見られます`)}
            onMakePublic={() => changeShare(current, () => setFileVisibility(current.id, false),
              `「${name}」の限定公開を解除しました。プロジェクトのメンバー全員が見られます`)}
            onAdd={ids => changeShare(current, () => addFileShares(current.id, ids),
              `「${name}」を ${ids.length} 人に共有しました`)}
            onRemove={m => changeShare(current, () => removeFileShare(current.id, m.id),
              `${m.name || "メンバー"} さんへの共有を解除しました`)}
            onClose={closeShare}
          />
        );
      })()}
      {moveTarget && (
        <FolderMoveModal
          node={{ id: moveTarget.id, parentId: moveTarget.parentId ?? null, title: moveTarget.fileName, isFolder: !!moveTarget.isFolder }}
          items={moveFolderItems}
          onClose={closeMove}
          onConfirm={async targetFolderId => {
            // 今と同じ場所では何も変わらないので、閉じずに選び直してもらう
            if ((moveTarget.parentId ?? null) === targetFolderId) {
              toast("今と同じ場所です。別の移動先を選んでください", "info");
              return;
            }
            // 失敗したとき（同名がある等）は開いたままにして、別の移動先を選べるようにする
            if (await handleMoveFile(moveTarget, targetFolderId)) setMoveTarget(null);
          }}
        />
      )}
      {deleteTarget && (() => {
        // Googleドライブ上のファイルの実体は Drive 側にある。どちらにするかは毎回選んでもらう。
        // フォルダは配下（入れ子のフォルダの中まで）をまとめて数え、
        // 「中身もすべて Drive から消す／Drive 上はすべて残す」を1つのチェックで選ばせる。
        // 元ファイルのまま追加したもの（BRU20-002）は一覧から外すだけなので、ゴミ箱へ移す対象に数えない
        const trashable = (f: ProjectFile) => isGoogleFile(f) && !f.externalLinked;
        const googleCount = deleteTarget.isFolder
          ? collectDescendants(files, deleteTarget.id).filter(f => !f.isFolder && trashable(f)).length
          : (trashable(deleteTarget) ? 1 : 0);
        // チェックが付いていても、Googleドライブ上のファイルが無ければ Drive へは行かない
        const alsoDrive = deleteFromDrive && googleCount > 0;

        const message = deleteTarget.isFolder
          ? `フォルダ「${deleteTarget.fileName}」を削除します。フォルダ内のフォルダとファイルもすべて削除されます。`
            + (googleCount > 0 ? `\nこのフォルダには Googleドライブ上のファイルが ${googleCount} 件あります。` : "")
          : deleteTarget.version > 1 && !isGoogleFile(deleteTarget)
            ? `「${deleteTarget.fileName}」を削除します。過去バージョン（v1〜v${deleteTarget.version}）もすべて削除されます。`
            : deleteTarget.externalLinked
              ? `「${deleteTarget.fileName}」をファイルボックスの一覧から外します。Googleドライブ上の元のファイルは残ります。`
              : `「${deleteTarget.fileName}」を削除します。`;

        return (
          <ConfirmDialog
            title={deleteTarget.isFolder ? "フォルダを削除" : "ファイルを削除"}
            message={message}
            extra={googleCount > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 13, color: "#1A1714", cursor: "pointer" }}>
                  <input type="checkbox" checked={deleteFromDrive}
                    onChange={e => setDeleteFromDrive(e.target.checked)}
                    style={{ width: 14, height: 14, accentColor: "#059669", cursor: "pointer", flexShrink: 0 }} />
                  {deleteTarget.isFolder
                    ? `Googleドライブ上のファイル ${googleCount} 件もすべてゴミ箱へ移動する`
                    : "Googleドライブ上のファイルもゴミ箱へ移動する"}
                </label>
                <p style={{ margin: 0, fontSize: 12, color: "#6B6458", lineHeight: 1.6 }}>
                  {deleteFromDrive
                    // 完全削除ではなくゴミ箱なので、取り違えても Drive 側から戻せることを伝える
                    ? "Googleドライブのゴミ箱に入ります。取り消したいときは Googleドライブのゴミ箱から元に戻せます。"
                    : "チェックしない場合はファイルボックスから削除するだけで、Googleドライブ上のファイルは残ります。"}
                </p>
              </div>
            ) : undefined}
            confirmLabel="削除する"
            onConfirm={() => handleDelete(deleteTarget, alsoDrive, googleCount)}
            onClose={closeDelete}
          />
        );
      })()}
      {convertPrompt && (() => {
        // 変換すると元の .xlsx 等は DevTicket に残らない。既定は「そのまま」。
        const many = convertPrompt.names.length > 1;
        const close = () => setConvertPrompt(null);
        const go = () => {
          if (!convertChoice) return; // 未選択では進ませない
          const convert = convertChoice === "convert";
          setConvertPrompt(null);
          uploadEntries(convertPrompt.entries, convertPrompt.targetFolderId, convert);
        };

        // 入れられたものが1種類なら、その種別に合わせて文言を具体的にする
        // （Excel→スプレッドシート / Word→ドキュメント / PowerPoint→スライド）。
        // 複数種が混ざっているときだけ「Google形式」とまとめる。
        const kinds = convertPrompt.names
          .map(n => googleConvertKind(n)).filter((k): k is GoogleAppKind => k !== null);
        const only: GoogleAppKind | null =
          kinds.length > 0 && kinds.every(k => k === kinds[0]) ? kinds[0] : null;
        const googleLabel = only ? `Google${GOOGLE_APP_LABEL[only]}` : "Google形式";
        const officeLabel = only ? OFFICE_APP_LABEL[only] : "Excel / Word / PowerPoint";
        // 画面内エディタで開けるのは xlsx / xlsm / docx だけ。開けないものに案内しない
        const inAppEditable = convertPrompt.names.every(n => isEditableInBrowser(n));

        const OPTIONS = [
          {
            value: "keep" as const,
            label: "そのまま保存",
            desc: `書式もマクロもそのまま保ちます。${inAppEditable ? "画面内のエディタと" : ""}デスクトップの ${officeLabel} で編集できます。`,
            accent: "#059669", bg: "#ECFDF5", border: "#A7F3D0", head: "#065F46", body: "#047857",
          },
          {
            value: "convert" as const,
            label: `${googleLabel}に変換して保存`,
            desc: `複数人で同時に編集できます。ファイルは1つだけで、元の ${officeLabel} ファイルは残りません。`,
            warn: "マクロ・一部の書式・ピボットテーブルなどは失われることがあります。",
            accent: "#2563EB", bg: "#EFF6FF", border: "#BFDBFE", head: "#1E40AF", body: "#1D4ED8",
          },
        ];

        return (
          <DialogShell title="保存形式を選択" onClose={close} size="md" minHeight={0}
            footer={<>
              <button type="button" onClick={close}
                style={{ padding: "8px 16px", background: "#F4F5F6", color: "#1A1714", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "none", cursor: "pointer" }}>
                キャンセル
              </button>
              <button type="button" onClick={go} disabled={!convertChoice}
                title={convertChoice ? undefined : "保存形式を選択してください"}
                style={{ padding: "8px 16px", background: convertChoice ? "#059669" : "#9CA3AF", color: "#fff", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: convertChoice ? "pointer" : "not-allowed" }}>
                この形式で保存
              </button>
            </>}>
            <p style={{ margin: 0, fontSize: 12.5, color: "#1A1714", lineHeight: 1.85 }}>
              {many
                ? `${convertPrompt.names.length} 件の ${officeLabel} ファイルが含まれています（${summarize(convertPrompt.names)}）。どちらで保存しますか？`
                : `「${convertPrompt.names[0]}」をどちらで保存しますか？`}
            </p>
            <div role="radiogroup" aria-label="保存形式" style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 4 }}>
              {OPTIONS.map(o => {
                const on = convertChoice === o.value;
                return (
                  <label key={o.value}
                    style={{ display: "flex", alignItems: "flex-start", gap: 10, padding: "12px 14px", borderRadius: 10, cursor: "pointer", transition: "all 0.15s",
                      background: on ? o.bg : "#FAFAF8",
                      border: `1px solid ${on ? o.border : "rgba(26,23,20,0.08)"}` }}>
                    <input type="radio" name="upload-format" value={o.value} checked={on}
                      onChange={() => setConvertChoice(o.value)}
                      style={{ marginTop: 2, accentColor: o.accent, cursor: "pointer", flexShrink: 0 }} />
                    <div style={{ minWidth: 0 }}>
                      <p style={{ margin: 0, fontSize: 12.5, fontWeight: 700, color: on ? o.head : "#1A1714" }}>{o.label}</p>
                      <p style={{ margin: "4px 0 0", fontSize: 11.5, color: on ? o.body : "#A09790", lineHeight: 1.75 }}>
                        {o.desc}
                        {o.warn && <><br /><strong>{o.warn}</strong></>}
                      </p>
                    </div>
                  </label>
                );
              })}
            </div>
            <p style={{ margin: "2px 0 0", fontSize: 11, color: "#B0A9A4", lineHeight: 1.7 }}>
              変換後も、ダウンロードボタンから {officeLabel} 形式で書き出せます。
              マクロ付き（.xlsm）は変換の対象外で、常にそのまま保存されます。
            </p>
          </DialogShell>
        );
      })()}
      {showFolderModal && (
        <DialogShell title="新規フォルダ作成" onClose={() => setShowFolderModal(false)} size="sm"
          footer={<>
            <button type="button" onClick={() => setShowFolderModal(false)} disabled={creatingFolder}
              style={{ padding: "8px 16px", background: "#F4F5F6", color: "#1A1714", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "none", cursor: "pointer" }}>
              キャンセル
            </button>
            <button type="button" onClick={handleCreateFolder} disabled={creatingFolder || !newFolderName.trim()}
              style={{ padding: "8px 16px", background: creatingFolder || !newFolderName.trim() ? "#9CA3AF" : "#059669", color: "#fff", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: creatingFolder || !newFolderName.trim() ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 6 }}>
              {creatingFolder ? "作成中..." : "作成"}
            </button>
          </>}>
          <div style={{ padding: "8px 0" }}>
            <label style={{ fontSize: 11, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 6 }}>フォルダ名</label>
            <input
              type="text"
              value={newFolderName}
              onChange={e => setNewFolderName(e.target.value)}
              placeholder="新しいフォルダ名"
              autoFocus
              onKeyDown={submitOnEnter(handleCreateFolder, { enabled: !creatingFolder && !!newFolderName.trim(), onCancel: () => setShowFolderModal(false) })}
              style={{ width: "100%", boxSizing: "border-box", padding: "8px 12px", fontSize: 13, border: "1px solid rgba(26,23,20,0.15)", borderRadius: 8, outline: "none", fontFamily: "inherit" }}
            />
          </div>
        </DialogShell>
      )}
      {renameTarget && (() => {
        // 拡張子はビューアの種別判定・アプリ起動の要なので、入力欄の外に固定表示して触らせない
        const renameExt = renameTarget.isFolder ? "" : splitFileName(renameTarget.fileName).ext;
        const label = renameTarget.isFolder ? "フォルダ名" : "ファイル名";
        const disabled = renaming || !renameName.trim();
        return (
          <DialogShell title={`${label}の変更`} onClose={() => setRenameTarget(null)} size="sm"
            footer={<>
              <button type="button" onClick={() => setRenameTarget(null)} disabled={renaming}
                style={{ padding: "8px 16px", background: "#F4F5F6", color: "#1A1714", fontSize: 12, fontWeight: 600, borderRadius: 8, border: "none", cursor: "pointer" }}>
                キャンセル
              </button>
              <button type="button" onClick={handleRename} disabled={disabled}
                style={{ padding: "8px 16px", background: disabled ? "#9CA3AF" : "#059669", color: "#fff", fontSize: 12, fontWeight: 700, borderRadius: 8, border: "none", cursor: disabled ? "not-allowed" : "pointer", display: "flex", alignItems: "center", gap: 6 }}>
                {renaming ? "保存中..." : "保存"}
              </button>
            </>}>
            <div style={{ padding: "8px 0" }}>
              <label style={{ fontSize: 11, fontWeight: 700, color: "#9E9690", display: "block", marginBottom: 6 }}>{label}</label>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <input
                  type="text"
                  value={renameName}
                  onChange={e => setRenameName(e.target.value)}
                  placeholder={`${label}を入力`}
                  autoFocus
                  onKeyDown={submitOnEnter(handleRename, { enabled: !disabled, onCancel: () => setRenameTarget(null) })}
                  style={{ flex: 1, minWidth: 0, boxSizing: "border-box", padding: "8px 12px", fontSize: 13, border: "1px solid rgba(26,23,20,0.15)", borderRadius: 8, outline: "none", fontFamily: "inherit" }}
                />
                {renameExt && (
                  <span style={{ fontSize: 13, fontWeight: 700, color: "#A09790", flexShrink: 0 }}>{renameExt}</span>
                )}
              </div>
              <p style={{ margin: "8px 0 0", fontSize: 11, color: "#B0A9A4", lineHeight: 1.6 }}>
                {renameExt
                  ? `拡張子（${renameExt}）は変更できません。過去バージョンとコメントも一緒に新しい名前へ引き継がれます。`
                  : "フォルダの中身はそのまま引き継がれます。"}
              </p>
            </div>
          </DialogShell>
        );
      })()}
    </div>
  );
}
