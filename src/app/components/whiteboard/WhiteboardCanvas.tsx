// Excalidraw キャンバス本体（遅延ロードされる重量コンポーネント）。
// useWhiteboardSync でリアルタイム同期し、フロー接続・カーソルチャット・エクスポートの
// 各オーバーレイを重ねる。画像は Storage にアップロードして fileId→URL を Yjs で共有する。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Excalidraw, CaptureUpdateAction } from "@excalidraw/excalidraw";
import "@excalidraw/excalidraw/index.css";
import { useWhiteboardSync, type WbUser } from "@/app/hooks/useWhiteboardSync";
import { uploadWhiteboardImage, type WbAccessEvent } from "@/app/lib/whiteboardService";
import type { WhiteboardShareMember } from "@/app/types";
import { autoConnectLines, foldSelectedConnectors, followTriangleConnections, healBrokenElbowArrows, isConnectableShape, newFoldResizeState, reconnectDraggedConnectors, remapDuplicatedCustomRefs, remapDuplicatedShapeAnchors, repairOpenTriangles, shapeSig, suppressTrianglePointEditing, syncFoldedViasOnResize, unfoldSelectedConnectors, type DupPlan } from "@/app/lib/whiteboardAutoConnect";
import { normalizeBraces } from "@/app/lib/whiteboardBrace";
import { captureFrameChildren, followFrameMoves, reparentDraggedElements } from "@/app/lib/whiteboardFrames";
import { syncTextBoxBgRects } from "@/app/lib/whiteboardTextBoxBg";
import { syncFrameDecorRects } from "@/app/lib/whiteboardFrameBg";
import { healEscapedBoundText } from "@/app/lib/whiteboardBoundText";
import { pinBoundTextColor } from "@/app/lib/whiteboardTextColor";
import { pinCellTextFormat, placeEditingCellText, seedNewCellText } from "@/app/lib/whiteboardCellFormat";
import { isConnectSuppressed } from "@/app/lib/whiteboardNoConnect";
import { isHistoryGestureActive, elementContentChanged } from "@/app/lib/whiteboardHistory";
import { reflowTables, freezeSelectedTable, isPartialTableCellSelection, moveTableCellSelection, type TableArrowDir } from "@/app/lib/whiteboardTable";
import { getEditingTextEl, setEditingTextEl } from "@/app/lib/whiteboardText";
import { reflowBoundTextShapes, freezeSelectedShapeHeights } from "@/app/lib/whiteboardShapeFit";
import { copySelectionAsImage } from "@/app/lib/whiteboardCopySelection";
import { cutFrameSelection, expandSelectionToFrameChildren, hasSelection, writeFrameAwareClipboard, writeFrameAwareClipboardViaApi } from "@/app/lib/whiteboardFrameCopy";
import { hasRichBlocks, htmlToBlocks, looksLikeMarkdown, parseMarkdown } from "@/app/lib/markdown";
import { pasteBlocksToWhiteboard, pastePlainTextToWhiteboard, shouldPastePlainText } from "@/app/lib/whiteboardPasteMarkdown";
import { viewportCenter } from "@/app/lib/whiteboardTableCreate";
import { handleIndentKey, handleIndentSelect } from "@/app/lib/whiteboardIndent";
import { reflowIndentWrap } from "@/app/lib/whiteboardIndentWrap";
import { activateWbInstance, isActiveWbInstance, registerWbInstance, unregisterWbInstance } from "@/app/lib/whiteboardInstance";
import { onWhiteboardFocusRequest } from "@/app/lib/whiteboardFocusBus";
import { focusOnTargets, resolveFocusTargets } from "@/app/lib/whiteboardFocus";
import { buildWhiteboardLink } from "@/app/lib/whiteboardLink";
import { CursorChatLayer } from "./CursorChatLayer";
import { CommentLayer } from "./CommentLayer";
import { FlowConnectOverlay } from "./FlowConnectOverlay";
import { CopyObjectLinkButton } from "./CopyObjectLinkButton";
import { ContextMenuLabels } from "./ContextMenuLabels";
import { FocusPulseLayer } from "./FocusPulseLayer";
import { WhiteboardExportMenu } from "./WhiteboardExportMenu";
import { WhiteboardToolbar } from "./WhiteboardToolbar";
import { TriangleToolButton } from "./TriangleToolButton";
import { BraceToolButton } from "./BraceToolButton";
import { BraceTipHandle } from "./BraceTipHandle";
import { MermaidToolButton } from "./MermaidToolButton";
import { TableToolButton } from "./TableToolButton";
import { TableResizeOverlay } from "./TableResizeOverlay";
import { CornerRotateOverlay } from "./CornerRotateOverlay";
import { TableRowColControls } from "./TableRowColControls";
import { SnapGuideLayer } from "./SnapGuideLayer";
import { TriangleBindHint } from "./TriangleBindHint";
import { FrameHighlightLayer } from "./FrameHighlightLayer";
import { FrameFormatPanel } from "./FrameFormatPanel";
import { TextBoxFormatPanel } from "./TextBoxFormatPanel";
import { TextColorPanel } from "./TextColorPanel";
import { ShapeColorPalette } from "./ShapeColorPalette";
import { ConnectorFormatPanel } from "./ConnectorFormatPanel";
import { ConnectorViaOverlay } from "./ConnectorViaOverlay";
import { HelpButton } from "./HelpButton";
import { FullscreenButton } from "./FullscreenButton";
import { PrivateBadge } from "./PrivateBadge";
import { useOverlayWheel } from "./useOverlayWheel";
import { InlineLoading } from "@/app/components/shared/PageLoader";

// Excalidraw標準のハンバーガーメニュー/ヘルプ(?)/コラボボタンを非表示にする
// （メニューは自前、ヘルプは右上アイコンに一本化、コラボは独自Yjs同期を使うため不要）
const HIDE_EXCALIDRAW_CHROME = `
.excalidraw .main-menu-trigger,
.excalidraw .dropdown-menu-button,
.excalidraw .collab-button,
.excalidraw .default-sidebar-trigger,
.excalidraw .help-icon { display: none !important; }
/* HelpDialog(キーボードショートカット一覧)ヘッダーの外部リンク
   （ドキュメント/公式ブログ/不具合報告(GitHub)/YouTube）を非表示にする（BRU5-061）。
   ショートカット一覧本体は残す。 */
.excalidraw .HelpDialog__header { display: none !important; }
/* Excalidraw標準UI(layer-ui, 既定z-index:4)を、フレーム枠線canvas(z-index:4)や
   ハイライト(5)より前面へ。標準プロパティパネル等が枠線の裏に隠れるのを防ぐ(BRU4-054)。 */
.excalidraw .layer-ui__wrapper { z-index: 6 !important; }
/* 標準の「Arrow type」欄は丸ごと隠す（BRU5-085）。
   線の形（直線/折れ線）は自前パネル(ConnectorFormatPanel)で選ぶ。棒(line)にも効き、
   角丸/角ありも選べるため、矢印にしか出ない標準の Arrow type は役目を終えた。 */
.excalidraw .App-menu__left fieldset:has(input[data-testid="elbow-arrow"]) { display: none !important; }
/* 標準の左パネル(island)を上部ツールバーの下へ下げる（BRU5-084）。
   Excalidraw はツールバーを中央寄せ・左パネルを左上に置くため、ホワイトボードの表示幅が狭いと
   中央のツールバーが左パネルの上に被さる。左パネルの上端をツールバーの高さ分だけ下げて重なりを解消する。 */
.excalidraw .App-menu__left { margin-top: 52px !important; }
`;

// FigJam/Miro風のクリーンな既定スタイル（手描き効果オフ・通常フォント・細線・ソフトな黒）
const SOFT_BLACK = "#343a40"; // 真っ黒(#1e1e1e)より柔らかいダークグレー
const CLEAN_DEFAULTS = {
  appState: {
    currentItemRoughness: 0,     // 0 = クリーンな直線（手描きのいびつさを排除）
    // 既定の角を「角丸」ではなく「角あり(sharp)」に。Excalidrawの既定は round のため上書きする。
    currentItemRoundness: "sharp",   // 四角/ひし形/楕円/線 → 角あり。線を曲げた時も丸めず角ばる
    currentItemArrowType: "sharp",   // 矢印 → 曲げた時に曲線化(round)せず角ばる。elbowは別途選択可
    currentItemFontFamily: 2,    // 2 = Helvetica（通常フォント）。5=Excalifont(手書き)を避ける
    currentItemStrokeWidth: 1,   // 1 = 細（矢じりも線幅に比例して小さくなる）
    currentItemStrokeColor: SOFT_BLACK,
    // 図形の既定背景色は白（透明だと重なった図形が透けるため、既定で不透明の白に）
    currentItemBackgroundColor: "#ffffff",
    // 既定の矢じりを小さめの塗り三角に（"arrow"=固定25に対し "triangle"=15でコンパクト・BRU4-051）
    currentItemEndArrowhead: "triangle",
    // 図形ガイド（ENHA2-022）: 他図形に近づくと整列ガイド線を表示し、
    // 多少の手ブレを吸収してエッジ/中心にスナップさせる。上下左右で発動。
    // updateScene は elements/collaborators のみ渡すため、このフラグはリモート更新で消えない。
    objectsSnapModeEnabled: true,
    // 背景は白（不透明）。フレーム書式の背景/枠線は実要素(rectangle)で描くようになったため
    // （BRU5-063・syncFrameDecorRects）、以前のように透明にして下層canvasで描く必要がなくなった。
    // 白にすることで exportToBlob/Svg・標準の右クリックPNGコピーも白背景で書き出される。
    viewBackgroundColor: "#ffffff",
    // Excalidraw標準のフレーム枠線(グレー)は非表示にする。枠線/背景は装飾矩形で描くため、
    // 標準枠を出すと二重枠になる（BRU5-063）。名前ラベルは残す。ネイティブclipは未使用(frameIdは
    // 使わずwbParentで所属管理)なのでclipも無効にしておく。
    frameRendering: { enabled: true, name: true, outline: false, clip: false },
  },
};

/**
 * 要素の“取りこぼし”防止ガード（BRU5-067）。
 *
 * api.updateScene({elements}) は「渡した配列でシーンを丸ごと置き換える」API。
 * そのため呼び出し側が少しでも古い配列を掴んでいると、その後に生まれた要素——
 * Option/Altドラッグで複製した図形、引き終えたばかりの矢印——が黙って消える。
 * 実際「複製した／矢印を引いた直後、離すと消える」という事故が起きていた。
 *
 * ここで全ての updateScene を包み、「現在のシーンには在るのに渡された配列に無い要素」を
 * 検出して末尾へ復元する。どこか一箇所が古い配列を渡しても、要素が失われることは無くなる。
 * 併せてどの呼び出しが落としかけたかを警告として出す（原因箇所の特定用）。
 * ※本当に削除された要素は getSceneElements() に現れないので、復活してしまうことは無い。
 *
 * ── undo が正しく戻らない問題の根本対策（BRU7-058）───────────────────────────
 * Excalidraw の updateScene は captureUpdate を省略すると CaptureUpdateAction.EVENTUALLY
 * （＝履歴のスナップショットを進めない）になる。履歴の増分は commit 時に
 * 「前回スナップショット ↔ 現在のシーン」を丸ごと差分して作られるため、captureUpdate を
 * 指定しない更新は **次にユーザーが行った操作の履歴エントリへ丸ごと混入する**。
 *
 *   capture(操作A1) → ヘルパー書き込みH1 → capture(操作A2) → …
 *   履歴エントリ(A2) = H1 + A2
 *
 * つまり Ctrl+Z 一回が「直前の操作」だけでなく「その1つ前の操作で走った自動コネクト処理」まで
 * 巻き戻していた。矢印を引いた直後の接続確定（triStart/triEnd の記録・端点の吸着・折れ線の
 * 点列）は必ず描画の capture 後に走るので、次の操作を undo した瞬間にコネクト情報ごと消え、
 * forceAnchor（記録どおりに復元するモード）にも復元材料が無くなる＝接続が永久に失われる。
 *
 * → 自動導出（追従・自動接続・再レイアウト・リモート反映）の更新は履歴に載せてはいけない。
 *   captureUpdate 未指定の更新は NEVER を既定にし、スナップショットだけを進める。
 *   ユーザー操作そのもの（書式パネル・図形追加・折れ点ドラッグの確定など）は
 *   呼び出し側で明示的に IMMEDIATELY を渡し、1操作＝1undo ステップにする。
 *
 * ※【BRU10-044・訂正】Excalidraw 側の filterUncomittedElements は「操作中の要素を守ってくれる」
 *   ものではない。守るどころか、シーンの version がスナップショットより先行している要素を
 *   **記録対象から丸ごと差し戻す**ため、自前オーバーレイのドラッグは確定の IMMEDIATELY を
 *   投げても1ステップも履歴に残らなかった（＝ドラッグ直後の Ctrl+Z が効かない）。
 *   対策は commitSceneToHistory 側の2段階確定。詳細は whiteboardHistory の説明を参照。
 *
 * ※【BRU10-073】さらに手前に落とし穴がある。Excalidraw の変更検知（detectChangedElements）は
 *   要素の中身を見ず **versionNonce の変化だけ** で判断する。版を上げずに書き換えた変更は
 *   IMMEDIATELY を投げても「何も起きていない」と判定され、履歴エントリが1つも作られない
 *   （＝表の行高/列幅の変更が丸ごと undo から消えていた）。
 *   → ドラッグは commitSceneToHistory がベースライン差分で拾って確定時に版を振り直す。
 *     単発の IMMEDIATELY は下の updateScene ラッパが保険として版を振り直す。
 */
function guardApi(api: any): any {
  if (!api || api.__wbGuarded) return api;
  const orig = api.updateScene.bind(api);

  // 「現在のシーンには在るのに渡された配列に無い要素」を末尾へ復元してから適用する（BRU5-067）。
  //
  // 【BRU7-058】削除済み要素（tombstone）も復元対象に含める。
  // 多くのヘルパーはシーンを api.getSceneElements() から組み立てるが、この API は
  // **削除済み要素を含まない**。その配列をそのまま updateScene へ渡すと、削除済み要素が
  // シーンから丸ごと消える＝Excalidraw の履歴スナップショットからも落ちる。
  // すると「図形を削除 → 折れ線化などヘルパーが走る操作 → Ctrl+Z を戻していく」と、
  // 削除した図形が二度と復活しなくなる（復元元の tombstone が失われるため）。
  // ここで拾い直せば全ての呼び出し元をまとめて安全にできる。
  // ※ヘルパー側の削除は必ず isDeleted:true を立てて配列に残す実装なので、
  //   ここで戻しても「消したはずのものが復活する」ことはない。
  const applyGuarded = (data: any) => {
    if (data?.elements) {
      const incoming = new Set<string>(data.elements.map((e: any) => e.id));
      const current = (api.getSceneElementsIncludingDeleted?.() ?? api.getSceneElements()) as any[];
      const missing = current.filter((e) => !incoming.has(e.id));
      if (missing.length) {
        const live = missing.filter((m) => !m.isDeleted);
        if (live.length) {
          console.warn("[WB-LOST] updateScene が要素を落としかけたので復元:", live.map((m) => `${m.type}:${m.id.slice(0, 6)}`).join(", "));
        }
        data = { ...data, elements: [...data.elements, ...missing] };
      }
    }
    return orig(data);
  };

  // ── React #185(Maximum update depth exceeded)対策（BRU7-043）─────────────────
  // Excalidraw は componentDidUpdate の中（＝commitフェーズ）から onChange を同期的に呼ぶ。
  // その onChange 内でヘルパーが api.updateScene を呼ぶと setState→componentDidUpdate→onChange
  // →updateScene… と“同期の入れ子更新”になり、収束に必要な tick 数だけネストが深くなる。
  // 複数図形の Alt 複製では要素数×ヘルパー数ぶん tick が要り、容易に 50 段を超えて React が
  // #185 を投げ、（ErrorBoundary が無いため）画面が真っ白になっていた。
  //
  // → onChange 実行中(__wbSetDefer(true))の updateScene は同期適用せず rAF に集約し、commit の
  //   外で1回だけ適用する。各更新は毎回トップレベルから始まるため React の入れ子にならず、
  //   #185 は原理的に起こらない。収束は同じ tick 数を「ネスト」ではなく「フレーム跨ぎ」で行う。
  //   ※各ヘルパーは1 tickにつき高々1回しか updateScene しない設計（busyゲート）なので、
  //     last-write-wins の集約で更新が失われることはない（未反映分は次tickで再評価される）。
  let deferring = false;
  let pending: any = null;
  let rafId = 0;
  let flushStreak = 0;                 // 自己駆動 flush の連続回数（暴走の保険）
  const MAX_FLUSH_STREAK = 300;

  const flush = () => {
    rafId = 0;
    const data = pending; pending = null;
    if (!data) return;
    if (flushStreak++ > MAX_FLUSH_STREAK) {
      console.warn("[WB-GUARD] onChange 由来の updateScene が収束しないため保留分を破棄しました");
      return; // 保留を捨てて自己駆動ループを止める（次のユーザー/リモート操作で復帰）
    }
    applyGuarded(data);   // ← commitフェーズ外(rAF)で実行。入れ子更新にならず #185 を防ぐ
  };

  api.updateScene = (raw: any) => {
    // captureUpdate 未指定＝自動導出の更新とみなし、履歴には載せない（BRU7-058・上の説明を参照）。
    // ただし自前オーバーレイのドラッグ中だけは EVENTUALLY にする。NEVER でスナップショットを
    // 進めてしまうと、離した時の IMMEDIATELY が差分ゼロになり“そのドラッグが undo できない”。
    // 保留へ積む前に正規化しておく（集約で他の呼び出しの captureUpdate を引き継がないようにする）。
    const gesture = isHistoryGestureActive();
    let data = raw && raw.captureUpdate === undefined
      ? { ...raw, captureUpdate: gesture ? CaptureUpdateAction.EVENTUALLY : CaptureUpdateAction.NEVER }
      : raw;
    // 【BRU10-073】版の上げ忘れに対する保険。
    // Excalidraw の変更検知は versionNonce だけを見るため、中身を書き換えても版が同じなら
    // 「何も起きていない」と判定され、IMMEDIATELY を投げても履歴エントリが作られない
    // （＝その操作が黙って undo から消える。詳細は whiteboardHistory 冒頭）。
    // ユーザー操作そのもの（IMMEDIATELY）に限り、「シーンと versionNonce が同じなのに中身が違う」
    // 要素へ版を振り直してから適用する。既に版を上げている呼び出し（書式パネル各種）は
    // versionNonce が違うので素通り＝挙動不変。自動導出（NEVER）やリモート反映には触れないので、
    // 余計な更新が Yjs へ流れることもない。ドラッグ中（EVENTUALLY）は確定時に
    // commitSceneToHistory がベースラインとの差分で拾うため、ここでは何もしない。
    if (data?.captureUpdate === CaptureUpdateAction.IMMEDIATELY && data?.elements) {
      try {
        const cur = new Map<string, any>(
          ((api.getSceneElementsIncludingDeleted?.() ?? api.getSceneElements()) as any[]).map((e) => [e.id, e]));
        let bumped = false;
        const els = (data.elements as any[]).map((e) => {
          const c = cur.get(e.id);
          if (!c || c.versionNonce !== e.versionNonce || !elementContentChanged(c, e)) return e;
          bumped = true;
          return { ...e, version: (e.version ?? 1) + 1, versionNonce: Math.floor(Math.random() * 0x7fffffff) };
        });
        if (bumped) data = { ...data, elements: els };
      } catch { /* noop */ }
    }
    if (deferring) {
      // onChange(commitフェーズ)内の更新は rAF へ集約（elements/appState を last-write-wins）
      pending = pending ? { ...pending, ...data } : data;
      if (!rafId) rafId = requestAnimationFrame(flush);
      return;
    }
    flushStreak = 0;      // 同期(ユーザー/リモート/オーバーレイ)更新が来たら収束カウンタをリセット
    return applyGuarded(data);
  };

  api.__wbSetDefer = (v: boolean) => { deferring = v; };
  api.__wbGuarded = true;
  return api;
}

interface Props {
  boardId: string;
  title: string;
  user: WbUser;
  canEdit: boolean;
  /** リンク生成に使うプロジェクトslug（/{slug}/whiteboard/{boardId}?element=...） */
  projectSlug: string;
  /** コメントの @メンション候補（projects.members）を引くために使う */
  projectId?: string | null;
  /** プライベートモードのボードか。右上にバッジを出し、見られない人へのコメント通知を止める */
  isPrivate?: boolean;
  /** プライベート中の限定公開先。空 = 作成者だけが見られる */
  sharedWith?: WhiteboardShareMember[];
  /** 自分がこのボードの作成者か（バッジの文言だけに使う） */
  isBoardOwner?: boolean;
  /** ボード作成者の表示名。プライベート中に「通知してよい相手」を決めるのに使う */
  boardOwnerName?: string;
  /** プライベートボードの Realtime チャンネル用トークン（公開ボードは未指定） */
  channelKey?: string | null;
  /** 自分が見ている間にこのボードの公開範囲が変わった（締め出し／鍵の作り直し） */
  onAccessEvent?: (ev: WbAccessEvent) => void;
  /** リンクで指定されたオブジェクト。ロード後にそこへ移動して強調する */
  focusElementId?: string | null;
  /** リンクで指定されたコメント（?comment=&reply=・ENHA2-039）。ピンへ移動して固定表示する */
  focusCommentId?: string | null;
  focusReplyId?: string | null;
  /**
   * フォーカスの成否（false=削除済み等で見つからなかった）。URLの後始末・トースト用。
   * kind でオブジェクト/コメントのどちらの着地かを伝える。
   */
  onFocusResult?: (found: boolean, kind?: "element" | "comment") => void;
  /**
   * 同時に複数のキャンバスが存在し得る（画面＋リンクプレビューパネル）ため、
   * どれが「今の操作対象か」を識別するキー。省略時はページ側。
   */
  instanceKey?: string;
}

// 既定値をモジュール定数にしておく（[] を既定にすると毎レンダー新しい配列になり、
// これを依存に持つ useMemo が毎回作り直しになる）
const EMPTY_SHARES: WhiteboardShareMember[] = [];

const CURSOR_THROTTLE_MS = 30;
const UNDO_GRACE = 300;      // undo/redo 直後に「記録どおりのアンカーへ復元」する猶予(ms)
const UNDO_MAX_GRACE = 3000; // 収束しない時に猶予窓を開きっぱなしにしない絶対上限(ms)
const FOCUS_RETRY_MS = 200;  // リンク着地: 対象が現れるまでの再探索間隔
const FOCUS_RETRY_MAX = 30;  // 同 最大回数（= 約6秒。Yjsの後追い差分を待つ）

export default function WhiteboardCanvas({
  boardId, title, user, canEdit, projectSlug, projectId,
  isPrivate = false, sharedWith = EMPTY_SHARES, isBoardOwner = true, boardOwnerName = "",
  channelKey = null, onAccessEvent,
  focusElementId, focusCommentId, focusReplyId, onFocusResult, instanceKey = "page",
}: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [api, setApi] = useState<any>(null);
  const [pseudoFull, setPseudoFull] = useState(false); // iPad等でネイティブFS非対応時のCSS全画面
  const [copyToast, setCopyToast] = useState<string | null>(null); // 選択コピーの結果トースト
  const copyToastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [pulse, setPulse] = useState<{ ids: string[]; nonce: number } | null>(null); // リンク着地の強調
  const pulseNonce = useRef(0);

  // キャンバス内の簡易トースト（選択コピー・リンクコピーの結果表示）
  const showToast = useCallback((msg: string) => {
    setCopyToast(msg);
    if (copyToastTimer.current) clearTimeout(copyToastTimer.current);
    copyToastTimer.current = setTimeout(() => setCopyToast(null), 1800);
  }, []);
  const [commentMode, setCommentMode] = useState(false); // コメントモード（ENHA2-039・ピンボタン/「c」）
  const [commentListOpen, setCommentListOpen] = useState(false); // コメント一覧ポップアップ
  const [foldMode, setFoldMode] = useState(false); // 折れ矢印モード（トグル・BRU5-064）
  const foldModeRef = useRef(false);               // onChangeから参照する用（stale回避）
  const shiftRef = useRef(false);                  // Shift押下中か
  const foldReqIds = useRef<Set<string>>(new Set()); // 折れ矢印にする要求idの控え
  const prevNewElementId = useRef<string | null>(null); // 直前まで描画中だった要素id（中断の検知用・BRU12-031）
  const lastPointerScene = useRef<{ x: number; y: number } | null>(null); // 直近カーソル(scene座標)
  const undoUntil = useRef(0);                     // undo/redo 直後の猶予期限(ms)。この間は接続を記録どおり復元する（BRU5-066）
  const undoHardUntil = useRef(0);                 // 猶予窓の絶対上限（窓が開きっぱなしになるのを防ぐ・BRU7-058）
  const preDragSig = useRef<Map<string, string>>(new Map()); // pointerdown時点の図形geometry署名（Alt複製の付け替え判定用・BRU5-068）
  const preDragIds = useRef<Set<string>>(new Set());         // pointerdown時点の全要素id（このドラッグで生まれた複製の判別用・BRU7-043）
  const onChangeDepth = useRef(0);                           // onChangeの同期再入深度（#185保険・BRU7-043）
  const pointerUpPending = useRef(false);          // 直前にポインタを離したか（端点ドラッグの繋ぎ直し評価用・BRU5-073）
  const pointerDownNow = useRef(false);            // ポインタを押している最中か（Ctrl抑止をポインタ操作にだけ効かせる・BRU7-056-4）
  const endpointDragId = useRef<string | null>(null); // 端点つまみをドラッグ中／直前にドラッグした線のid（BRU7-056-4）
  const lastCursor = useRef(0);
  const lastViewport = useRef(0);
  const lastVpSig = useRef(""); // 直近に配信したビューポート署名（無変化時の配信抑制）
  const uploadedFiles = useRef<Set<string>>(new Set());
  const addedRemoteFiles = useRef<Set<string>>(new Set());

  const {
    bridgeRef, docRef, registerApi, remoteChats, setCursor, setChat, docLoaded,
    setViewport, snapToFollowed, isApplyingFollow, setEditingElements,
  } = useWhiteboardSync(boardId, user, channelKey, onAccessEvent);

  // プライベート中にコメント通知を飛ばしてよい相手＝そのボードを見られる人（作成者＋共有先）。
  // それ以外へ飛ばしても RLS で開けず「ボードが見つかりませんでした」になるだけなので、
  // 死にリンクを配らないようにここで絞る。
  const privateAllowedNames = useMemo(
    () => (isPrivate ? [boardOwnerName, ...sharedWith.map((m) => m.name)].filter(Boolean) : []),
    [isPrivate, boardOwnerName, sharedWith]);
  // ※他メンバーのカーソル反映は useWhiteboardSync 内で命令的に updateScene するため、ここでは扱わない
  //   （Reactの再レンダーを避け、ドラッグ/複製やExcalidraw内部の動作を妨げないため）

  // UI（コメントピン・ツールバー・パネル）の上でのホイール／ピンチを、キャンバス上と同じ
  // 「ボードの移動／ズーム」にする（BRU12-033・BRU13-048）。これが無いと、横スワイプが
  // ブラウザの「戻る／進む」になり、縦ホイールはページのほうが動き、ピンチは画面全体が拡大する。
  useOverlayWheel(api, containerRef);

  // このキャンバスを「アクティブなインスタンス」として登録する（whiteboardInstance.ts の説明を参照）。
  // リンクプレビューのパネルが開くとキャンバスが2枚になるため、window レベルの処理や
  // 自動レイアウトは最後に触られた1枚だけが担当する。
  useEffect(() => {
    registerWbInstance(instanceKey);
    const el = containerRef.current;
    const onTouch = () => activateWbInstance(instanceKey);
    el?.addEventListener("pointerdown", onTouch, true);
    el?.addEventListener("focusin", onTouch, true);
    return () => {
      el?.removeEventListener("pointerdown", onTouch, true);
      el?.removeEventListener("focusin", onTouch, true);
      unregisterWbInstance(instanceKey);
    };
  }, [instanceKey]);

  // ── リンクで指定されたオブジェクトへの着地（?element= / 同一ボードへのリンククリック）──
  // 対象がまだシーンに無いことがある（Yjsの後追い差分が到着中）ので、見つかるまで再探索する。
  const focusTimer = useRef<ReturnType<typeof setInterval> | null>(null);
  const runFocus = useCallback((elementId: string | null) => {
    if (!api) return;
    if (focusTimer.current) { clearInterval(focusTimer.current); focusTimer.current = null; }
    if (!elementId) { onFocusResult?.(true, "element"); return; } // ボードを開くだけのリンク

    const attempt = () => {
      const targets = resolveFocusTargets(api.getSceneElements() as any[], elementId);
      if (!targets) return false;
      focusOnTargets(api, targets);
      pulseNonce.current += 1;
      setPulse({ ids: targets.elements.map((e: any) => e.id), nonce: pulseNonce.current });
      onFocusResult?.(true, "element");
      return true;
    };

    if (attempt()) return;
    let tries = 0;
    focusTimer.current = setInterval(() => {
      tries++;
      if (attempt()) { clearInterval(focusTimer.current!); focusTimer.current = null; return; }
      if (tries >= FOCUS_RETRY_MAX) {
        clearInterval(focusTimer.current!); focusTimer.current = null;
        onFocusResult?.(false, "element"); // 削除済み・別ボードのリンク
      }
    }, FOCUS_RETRY_MS);
  }, [api, onFocusResult]);

  // コメントのリンク着地（?comment=）。CommentLayer 側が実際の移動と固定表示を担う。
  // 同じリンクを続けて踏んでも再着地させたいので nonce を添える。
  const [commentFocus, setCommentFocus] = useState<{ commentId: string | null; replyId: string | null; nonce: number }>(
    { commentId: focusCommentId ?? null, replyId: focusReplyId ?? null, nonce: 0 },
  );
  useEffect(() => {
    setCommentFocus((p) => ({ commentId: focusCommentId ?? null, replyId: focusReplyId ?? null, nonce: p.nonce + 1 }));
  }, [focusCommentId, focusReplyId]);
  const handleCommentFocusResult = useCallback((found: boolean) => {
    onFocusResult?.(found, "comment");
  }, [onFocusResult]);

  useEffect(() => () => { if (focusTimer.current) clearInterval(focusTimer.current); }, []);

  // URL の ?element= による初回着地
  useEffect(() => {
    if (!api || !docLoaded || !focusElementId) return;
    runFocus(focusElementId);
  }, [api, docLoaded, focusElementId, runFocus]);

  // 同じボードが既に開いている状態でリンクを踏んだ時は、パネルを増やさずその場で移動する。
  // 見えていない（タブモードの非アクティブタブ等）なら処理せず false を返し、呼び出し側に委ねる。
  useEffect(() => onWhiteboardFocusRequest(boardId, (target) => {
    const el = containerRef.current;
    if (!api || !el) return false;
    if (el.closest("[inert]")) return false;
    if (typeof getComputedStyle === "function" && getComputedStyle(el).visibility === "hidden") return false;
    if (target.commentId) setCommentFocus((p) => ({ commentId: target.commentId!, replyId: target.replyId ?? null, nonce: p.nonce + 1 }));
    else runFocus(target.elementId);
    return true;
  }), [boardId, api, runFocus]);

  // 画像ファイルの共有（ローカル→Storage→Yjs files map）
  const syncLocalImages = useCallback(async () => {
    if (!api || !docRef.current) return;
    const files = api.getFiles() as Record<string, any>;
    const fmap = docRef.current.getMap("files");
    for (const id of Object.keys(files)) {
      if (uploadedFiles.current.has(id) || fmap.get(id)) { uploadedFiles.current.add(id); continue; }
      uploadedFiles.current.add(id);
      const f = files[id];
      const url = await uploadWhiteboardImage(boardId, f.dataURL);
      if (url) fmap.set(id, { id, url, mimeType: f.mimeType });
    }
  }, [api, boardId, docRef]);

  // リモートの画像を取得して Excalidraw に投入
  useEffect(() => {
    const doc = docRef.current;
    if (!api || !doc) return;
    const fmap = doc.getMap("files");
    const resolve = async () => {
      const local = api.getFiles() as Record<string, any>;
      fmap.forEach(async (v: any, id: string) => {
        if (local[id] || addedRemoteFiles.current.has(id)) return;
        addedRemoteFiles.current.add(id);
        try {
          const res = await fetch(v.url);
          const blob = await res.blob();
          const dataURL: string = await new Promise((ok, ng) => {
            const fr = new FileReader(); fr.onload = () => ok(fr.result as string); fr.onerror = ng; fr.readAsDataURL(blob);
          });
          api.addFiles([{ id, dataURL, mimeType: v.mimeType || blob.type, created: Date.now() }]);
        } catch { addedRemoteFiles.current.delete(id); }
      });
    };
    resolve();
    fmap.observe(resolve);
    return () => fmap.unobserve(resolve);
  }, [api, docRef]);

  // IME変換確定のEnterでフレーム名/テキスト編集が終わってしまう問題の対策。
  // Excalidrawのフレーム名エディタ等は Enter を commit として扱うが、日本語変換の確定Enterは
  // keydown の isComposing=true（環境により keyCode=229）で来る。編集中の入力欄に対する“確定Enter”は
  // キャプチャ段階で Excalidraw に届く前に止める（IMEの確定自体は composition イベントで行われるため影響なし）。
  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const onKeyDownCapture = (e: KeyboardEvent) => {
      if (e.key !== "Enter") return;
      if (!e.isComposing && (e as any).keyCode !== 229) return;
      const t = e.target as HTMLElement | null;
      const editable = !!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable);
      if (editable) e.stopPropagation(); // Excalidrawの commit ハンドラへ渡さない
    };
    el.addEventListener("keydown", onKeyDownCapture, true); // キャプチャ段階
    return () => el.removeEventListener("keydown", onKeyDownCapture, true);
  }, []);

  // テキスト編集中のインデント操作（BRU9-040）。Tab/Shift+Tab/Ctrl+[ ] で行頭（右揃えなら行末）の
  // 半角スペースを増減し、Enter では直前の行のインデントを引き継ぐ。
  // Backspace/Delete は「インデントを消しに行った時だけ」握り潰す（文字消しで揃えが崩れないように）。
  // Excalidraw 標準にも Tab インデントはあるが「4スペース固定・UI無し・改行で継がない」ため差し替える。
  // エディタの textarea は containerRef の内側に生成され、Excalidraw のハンドラは textarea 自身の
  // onkeydown なので、ここ（祖先の capture）が必ず先に走る。
  // ※上のIME用ハンドラと同じノードに付くため stopPropagation では止まらない。handleIndentKey 側でも
  //   isComposing を自前判定している（stopImmediatePropagation は使わない＝IME対策を壊さない）。
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !api || !canEdit) return;
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (!t?.classList?.contains("excalidraw-wysiwyg")) return;
      // 通常の文字入力でシーンを走査しないよう、関係するキーだけ通す
      const bracket = (e.metaKey || e.ctrlKey) && (e.code === "BracketLeft" || e.code === "BracketRight");
      if (!bracket && e.key !== "Tab" && e.key !== "Enter" && e.key !== "Backspace" && e.key !== "Delete") return;
      try {
        // 揃えの判定は「今シーンにある要素」で行う（editingTextElement は揃えを変えた直後 stale になる）
        const ed = getEditingTextEl() ?? api.getAppState()?.editingTextElement;
        const live = ed?.id ? (api.getSceneElements() as any[]).find((x) => x.id === ed.id) : null;
        handleIndentKey(e, live ?? ed);
      } catch { /* noop */ }
    };
    el.addEventListener("keydown", onKey, true); // キャプチャ段階
    return () => el.removeEventListener("keydown", onKey, true);
  }, [api, canEdit]);

  // インデントを選択させない（BRU9-040 追補2）。全選択（Cmd+A）やドラッグで選択の帯が
  // インデントの空白まで掛かるのを、選択が変わるたびに端から詰める。
  // select は textarea から祖先へ伝播するので、キー処理と同じくここで受ける。
  // setSelectionRange が再び select を起こすが、詰め終わった選択は変化しない＝そこで止まる。
  useEffect(() => {
    const el = containerRef.current;
    if (!el || !api || !canEdit) return;
    const onSelect = (e: Event) => {
      const t = e.target as HTMLElement | null;
      if (!t?.classList?.contains("excalidraw-wysiwyg")) return;
      try {
        const ed = getEditingTextEl() ?? api.getAppState()?.editingTextElement;
        const live = ed?.id ? (api.getSceneElements() as any[]).find((x) => x.id === ed.id) : null;
        handleIndentSelect(t, live ?? ed);
      } catch { /* noop */ }
    };
    el.addEventListener("select", onSelect, true); // キャプチャ段階
    return () => el.removeEventListener("select", onSelect, true);
  }, [api, canEdit]);

  // undo/redo の猶予窓（BRU5-066 / BRU7-058）。
  // 従来は固定 300ms の壁時計だったが、要素数の多い盤面では 300ms（≒18フレーム）以内に
  // 追従処理が収束しきらず、窓が切れた残りの tick が「図形は静止・端点がズレた」分岐に落ちて
  // 繋ぎ替え／接続解除が起きていた。→ 「シーンが静定するまで」延長する方式へ変更する。
  //   ・undo/redo を検知したら UNDO_GRACE だけ窓を開く
  //   ・その間に追従処理が何か直したら、都度 UNDO_GRACE ぶん窓を延長する
  //   ・ただし UNDO_MAX_GRACE を超えては延長しない（収束しない時に開きっぱなしにしない）
  const armUndoGrace = useCallback(() => {
    const now = performance.now();
    undoUntil.current = now + UNDO_GRACE;
    undoHardUntil.current = now + UNDO_MAX_GRACE;
  }, []);
  const extendUndoGrace = useCallback(() => {
    const next = performance.now() + UNDO_GRACE;
    undoUntil.current = Math.max(undoUntil.current, Math.min(next, undoHardUntil.current));
  }, []);

  // 折れ矢印(BRU5-064): Shift押下状態を追跡＋トグル状態をrefへミラー（onChangeから安全に参照する）。
  useEffect(() => { foldModeRef.current = foldMode; }, [foldMode]);
  useEffect(() => {
    const down = (e: KeyboardEvent) => { if (e.key === "Shift") shiftRef.current = true; };
    const up = (e: KeyboardEvent) => { if (e.key === "Shift") shiftRef.current = false; };
    const blur = () => { shiftRef.current = false; };
    window.addEventListener("keydown", down, true);
    window.addEventListener("keyup", up, true);
    window.addEventListener("blur", blur);
    return () => { window.removeEventListener("keydown", down, true); window.removeEventListener("keyup", up, true); window.removeEventListener("blur", blur); };
  }, []);

  // 【一時診断】選択中の線・矢印の内部状態をコンソールから見られるようにする。
  // 「Elbowを押しても変わらない」の原因（elbowedが立っているか/点列が直交か/角丸設定）を実データで特定する用。
  useEffect(() => {
    if (!api) return;
    (window as any).__wbDump = () => {
      const st = api.getAppState();
      const sel = st.selectedElementIds || {};
      const els = (api.getSceneElements() as any[]).filter((e) => sel[e.id]);
      const rows = els.map((e) => ({
        id: e.id.slice(0, 6), type: e.type, elbowed: !!e.elbowed,
        roundness: e.roundness ? `type${e.roundness.type}` : "null(角あり)",
        points: e.points?.length, wbFolded: !!e.customData?.wbFolded,
        triStart: e.customData?.triStart?.id?.slice(0, 6) ?? "-",
        triEnd: e.customData?.triEnd?.id?.slice(0, 6) ?? "-",
        firstSeg: e.points?.length >= 2 ? `${Math.round(e.points[1][0] - e.points[0][0])},${Math.round(e.points[1][1] - e.points[0][1])}` : "-",
      }));
      console.table(rows);
      console.log("leftMenu見つかった =", !!containerRef.current?.querySelector(".App-menu__left"));
      return rows;
    };
  }, [api]);

  // Alt複製の付け替え用（BRU5-068）。ドラッグ開始（＝複製が生まれる前）の図形geometryを控える。
  // capture段階で拾い、Excalidraw が複製を作る前に必ずスナップショットを取る。
  useEffect(() => {
    if (!api) return;
    const onDown = () => {
      if (!isActiveWbInstance(instanceKey)) return; // 非アクティブなキャンバスは走査しない
      pointerDownNow.current = true;
      endpointDragId.current = null; // 新しいポインタ操作の開始（前回の取りこぼしを持ち越さない）
      copiedConnIds.current.clear(); // 前回のコピー操作の控えは持ち越さない（BRU7-056-7）
      dragGroupIds.current.clear();  // 一緒に動かした一群の控えも、新しいポインタ操作では持ち越さない
      const m = new Map<string, string>();
      const ids = new Set<string>();
      for (const el of api.getSceneElements() as any[]) {
        ids.add(el.id);
        if (isConnectableShape(el)) m.set(el.id, shapeSig(el));
      }
      preDragSig.current = m;
      preDragIds.current = ids; // このドラッグで新たに現れた要素＝複製、の判別に使う（BRU7-043）
    };
    // 端点ドラッグを離した合図（BRU5-073）。次の onChange 一回だけ、点編集中の要素も繋ぎ直し評価に通す。
    const onUp = () => { pointerUpPending.current = true; pointerDownNow.current = false; };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("pointerup", onUp, true);
    window.addEventListener("pointercancel", onUp, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("pointerup", onUp, true);
      window.removeEventListener("pointercancel", onUp, true);
    };
  }, [api, instanceKey]);

  // Arrow type の「Elbow」を押したら、ネイティブelbowではなく自前の折れ矢印モードに入る（BRU5-078）。
  //
  // ネイティブelbowは「引いている間だけ角丸で描かれ、離すと自前の折れ矢印へ変換されて角ありになる」という
  // ちらつきを生む（＋角丸固定・移動/複製不可）。そこで Elbow を押した時点で
  //   ・矢印の種類は sharp のまま（＝引いている間もユーザーが選んだ角のまま描かれる）
  //   ・折れ矢印モード(foldMode)をON
  // にして、離した時に自前ルーターで折る。これで描画中と確定後の見た目が完全に一致する。
  useEffect(() => {
    if (!api) return;
    const onClick = (e: MouseEvent) => {
      if (!isActiveWbInstance(instanceKey)) return; // 別キャンバスのツールバー操作を拾わない
      const t = e.target as HTMLElement | null;
      const input = t?.closest?.("label")?.querySelector?.("input[data-testid]") as HTMLInputElement | null;
      const id = input?.getAttribute("data-testid");
      if (id === "elbow-arrow") {
        setFoldMode(true);
        setTimeout(() => {
          try {
            // Excalidraw が currentItemArrowType を elbow にした直後に sharp へ戻す（新規描画をネイティブelbowにしない）
            api.updateScene({ appState: { currentItemArrowType: "sharp" } });
            // 折れ線化は「選択中の線」だけに適用する（BRU5-083）。
            // 以前は foldMode（＝全接続線を一括で折る foldAll）に任せていたため、
            // Elbow を押しただけで盤面上の“関係ない矢印まで”一斉に折れ線化されて壊れていた。
            foldSelectedConnectors(api, api.getAppState());
          } catch { /* noop */ }
        }, 0);
      } else if (id === "sharp-arrow" || id === "round-arrow") {
        setFoldMode(false);
        // 折れ矢印は elbowed:false なので Excalidraw 側は「もうSharp」扱いになり、折れた点列が残る。
        // ＝「Sharpにしたのに折れたまま」。ここで明示的に直線へ戻す（BRU5-080）。
        setTimeout(() => {
          try { unfoldSelectedConnectors(api, api.getAppState(), id === "round-arrow"); } catch { /* noop */ }
        }, 0);
      }
    };
    window.addEventListener("click", onClick, true);
    return () => window.removeEventListener("click", onClick, true);
  }, [api, instanceKey]);

  // undo/redo 検知（BRU5-066）。undo は線の点列だけを巻き戻すことがあり、図形は動いていないため
  // 追従ロジックが「ユーザーが線を動かした」と誤判定して接続を繋ぎ替え/解除してしまう。
  // 直後の数フレームだけ「記録どおりのアンカーへ強制復元」モードに入れる。
  // キーボードとフッターの undo/redo ボタン、両方の経路を拾う。
  //
  // 【BRU7-058】Excalidraw 本体のショートカット定義に合わせる。
  //   undo … Ctrl/Cmd + Z（Shiftなし）
  //   redo … Ctrl/Cmd + Shift + Z ／ Windows は Ctrl + Y も
  // 従来は e.code === "KeyZ" だけを見ていたため、**Windows の Ctrl+Y（redo）で猶予窓が開かず**、
  // redo 直後の追従が「ユーザーが線を動かした」と誤判定して接続を壊していた。
  // 本体は matchKey（英字レイアウトは event.key 優先・非ラテンのみ code へフォールバック）で
  // 判定するので、こちらも key を優先し code は保険として併用する。
  useEffect(() => {
    const isKey = (e: KeyboardEvent, k: "z" | "y") =>
      e.key?.toLowerCase() === k || e.code === (k === "z" ? "KeyZ" : "KeyY");
    const onKey = (e: KeyboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return;
      if (!(e.metaKey || e.ctrlKey)) return;
      // Ctrl/Cmd+Z（undo・Shift付きは redo）と、Windows の Ctrl+Y（redo）
      if (isKey(e, "z") || (!e.shiftKey && isKey(e, "y"))) armUndoGrace();
    };
    const onClick = (e: MouseEvent) => {
      if (!isActiveWbInstance(instanceKey)) return;
      const t = e.target as HTMLElement | null;
      if (t?.closest?.('[data-testid="button-undo"],[data-testid="button-redo"]')) armUndoGrace();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onClick, true);
    return () => { window.removeEventListener("keydown", onKey, true); window.removeEventListener("pointerdown", onClick, true); };
  }, [armUndoGrace, instanceKey]);

  // ロード後に一度だけフレーム装飾矩形を生成する（BRU5-063）。
  // この機能以前に作られた既存フレームは装飾矩形を持たない。初回onChangeはリモート適用中で
  // スキップされるため、無操作でも（右クリックPNGコピー等の前に）装飾が出るよう明示的に一度走らせる。
  useEffect(() => {
    if (!api || !docLoaded || !canEdit) return;
    let raf1 = 0, raf2 = 0;
    raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        try {
          if (!bridgeRef.current?.isApplyingRemote?.()) syncFrameDecorRects(api, api.getAppState(), false);
        } catch { /* noop */ }
      });
    });
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
  }, [api, docLoaded, canEdit, bridgeRef]);

  // ドラッグの後始末（BRU13-050）。onChange の静穏フェーズは「1tick に updateScene は1つだけ」を
  // 守るため、他のヘルパーが反映した tick を飛ばして次tickへ回す。ドラッグ最後の onChange が
  // ちょうどその tick に当たると、フレーム装飾の影矩形(BRU5-063)だけが元の位置に取り残され、
  // 枠が二重に見える（＝フレームが複製されたような表示。次に何か操作するまで直らない）。
  // 指を離したあとに明示的に走らせて必ず収束させる（変化が無ければ内部で何もしない）。
  useEffect(() => {
    if (!api || !docLoaded || !canEdit) return;
    const settle = () => {
      try {
        if (!isActiveWbInstance(instanceKey)) return;
        if (bridgeRef.current?.isApplyingRemote?.()) return;
        // 指を離した後なので、もう何も描いていない。newElement が残っていても
        // 「描画中だから触らない」ガードに引っかからせない（残っていると永久に収束しない）。
        syncFrameDecorRects(api, { ...api.getAppState(), newElement: null }, false);
      } catch { /* noop */ }
    };
    const timers: ReturnType<typeof setTimeout>[] = [];
    const onUp = () => { timers.push(setTimeout(settle, 80), setTimeout(settle, 320)); };
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onUp);
    return () => {
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onUp);
      timers.forEach(clearTimeout);
    };
  }, [api, docLoaded, canEdit, bridgeRef, instanceKey]);

  // Cmd/Ctrl+Shift+C … 選択中の要素を画像でクリップボードへコピー。
  // ブラウザのデベロッパーツール起動を抑止しつつ、選択範囲のみをPNG化してコピーする。
  // ※ブラウザによってはDevToolsショートカットがブラウザ側で先取りされ preventDefault が
  //   効かないことがある（Capacitorネイティブアプリでは競合しないため確実に動作する）。
  useEffect(() => {
    if (!api) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return; // 2枚あるときクリップボードを奪い合わない
      // Cmd(Mac) または Ctrl(Win/Linux) + Shift + C。Altは除外（Cmd+Opt+C等と区別）。
      if (!(e.metaKey || e.ctrlKey) || !e.shiftKey || e.altKey || e.code !== "KeyC") return;
      // テキスト編集中は通常のコピーを妨げない
      const t = e.target as HTMLElement | null;
      const editing = (!!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable))
        || !!containerRef.current?.querySelector(".excalidraw-wysiwyg");
      if (editing) return;
      e.preventDefault();
      e.stopPropagation();
      void copySelectionAsImage(api).then((r) => {
        showToast(r === "copied" ? "画像をコピーしました" : r === "empty" ? "コピーする要素を選択してください" : "コピーに失敗しました");
      });
    };
    // キャプチャ段階かつ window で受けて、DevToolsショートカットより先に握る
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      if (copyToastTimer.current) clearTimeout(copyToastTimer.current);
    };
  }, [api, instanceKey, showToast]);

  // 表のセルを Delete/Backspace で消せないようにする（BRU10-054-1 追補）。
  // セルは普通の矩形なので、列を選んで削除キーを押すとその矩形だけが消えて表が歯抜けになる。
  // 行/列の削除（TableRowColControls）と違って残りのセルは詰められず、崩れたまま直せない。
  // 一部のセルだけを選んでいるときは黙って握り潰す（行・列の削除ボタンから消してもらう）。
  // 表を丸ごと選んでいるとき（クリック1回のグループ選択）は意図が明確なので従来どおり消せる。
  useEffect(() => {
    if (!api || !canEdit) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return;
      if (e.key !== "Delete" && e.key !== "Backspace") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return; // 入力欄は素通し
      if (containerRef.current?.querySelector(".excalidraw-wysiwyg")) return;                      // 文字編集中も素通し
      try {
        if (!isPartialTableCellSelection(api)) return;
      } catch { return; }
      e.preventDefault();
      e.stopPropagation();
    };
    // Excalidraw の削除はバブル段階で処理されるため、window のキャプチャ段階で先に握る
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [api, canEdit, instanceKey]);

  // 表のセルを選んでいる間の矢印キーは「隣のセルへ選択を移す」（BRU10-064）。
  // セルは普通の矩形なので、既定のままだと矢印でそのセルだけが数px動いて表が崩れる。
  // 表を丸ごと選んでいるとき（1クリックのグループ選択）や、表以外を選んでいるときは
  // moveTableCellSelection が false を返し、従来どおり図形の移動／キャンバスのスクロールになる。
  // Shift 付きも同じく1セル移動として扱う（既定の「大きく動かす」は表では崩す操作でしかないため）。
  useEffect(() => {
    if (!api || !canEdit) return;
    const DIRS: Record<string, TableArrowDir> = {
      ArrowUp: "up", ArrowDown: "down", ArrowLeft: "left", ArrowRight: "right",
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return;
      const dir = DIRS[e.key];
      if (!dir || e.metaKey || e.ctrlKey || e.altKey) return; // 修飾キー付きは既定の操作に任せる
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return; // 入力欄はキャレット移動
      if (containerRef.current?.querySelector(".excalidraw-wysiwyg")) return;                      // セルの文字編集中も同様
      try {
        if (!moveTableCellSelection(api, dir)) return;
      } catch { return; }
      e.preventDefault();
      e.stopPropagation();
    };
    // Excalidraw の矢印移動もバブル段階のため、window のキャプチャ段階で先に握る
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [api, canEdit, instanceKey]);

  // ── 書式つき貼り付け（ブラウザで選択コピー / Claude のコピーボタン 等） ──
  // Excalidraw は text/html を一切見ず、text/plain を「1個のテキスト要素」にするだけなので、
  // どちらの経路でも表・見出しがただの文字列になる。そこで
  //   ① text/html があればそれを IR へ（ブラウザ上で選択してコピーした場合はここに書式がある）
  //   ② 無ければ text/plain を Markdown として解釈（コピーボタン・ターミナル由来）
  //   ③ 書式が無いただの文章は、改行を保ったテキストボックス1枚にする（BRU11-037）
  // の順で解釈する。Excalidraw の paste は document のバブル段階(App.pasteFromClipboard)で
  // 処理されるため、window のキャプチャ段階で受ければ必ず先に取れる。
  // 素通しする条件（＝Excalidraw 既定の挙動に任せる）:
  //   閲覧専用 / 入力欄・キャンバスのテキスト編集中 / 画像やExcalidraw独自形式 /
  //   mermaid定義・URLのみ・グラフ化できる表（shouldPastePlainText 参照）/
  //   Shift を押しながらの貼り付け（＝素の文字で貼りたい時の逃げ道）
  useEffect(() => {
    if (!api || !canEdit) return;
    const onPaste = (e: ClipboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return; // 2枚あるとき（プレビューパネル）取り合わない
      if (shiftRef.current) return;
      const dt = e.clipboardData;
      if (!dt) return;
      const t = e.target as HTMLElement | null;
      // 入力欄・リッチエディタ(contentEditable)へ貼っているときは触らない
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      // キャンバス内のどこか、または（フォーカスが無い時の）body 宛て以外は対象外
      const el = containerRef.current;
      if (!(t === document.body || (el && t && el.contains(t)))) return;
      // 図形のテキスト編集中は素通し（テキスト要素は1つの書式しか持てない）
      if (el?.querySelector(".excalidraw-wysiwyg")) return;
      const text = dt.getData("text/plain");
      if (text.includes('"type":"excalidraw')) return;
      const html = dt.getData("text/html");
      // 画像はそのまま Excalidraw に任せる。ただしブラウザから表をコピーすると
      // 「表のHTML＋セル範囲のビットマップ」が同時に載るので、HTMLがあるときは画像を無視する
      // （リッチエディタ側の BRU9-044 と同じ考え方）。
      if (!html && Array.from(dt.items ?? []).some((i) => i.type.startsWith("image/"))) return;

      // ブラウザ上で選択してコピーした場合、書式は text/html 側にしか無い（text/plain は素の文字）。
      // Excalidraw は text/html を一切見ないので、ここで IR へ変換して同じレンダラーへ流す。
      let blocks = html ? htmlToBlocks(html) : [];
      if (!hasRichBlocks(blocks)) {
        // HTML が無い / ただの文章だった場合は、text/plain を Markdown として解釈する
        blocks = text && text.length <= 200_000 && looksLikeMarkdown(text) ? parseMarkdown(text) : [];
      }
      // 書式が無いただの文章は、テキストボックス1枚として自前で組む（BRU11-037）。Excalidraw 既定は
      // 行ごとに要素を作り「貼り付け点を中心に左右中央」かつ「縦の送りが行の高さと噛み合わない」ため、
      // 折り返しの起きる長文だと行同士が重なって崩れる。中身は素のテキストのまま（Markdown 解釈はしない）。
      const plain = !blocks.length && shouldPastePlainText(text) ? text : null;
      if (!blocks.length && !plain) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const at = lastPointerScene.current ?? (() => { const { cx, cy } = viewportCenter(api); return { x: cx - 320, y: cy - 120 }; })();
      if (plain) { pastePlainTextToWhiteboard(api, plain, at); return; }
      void pasteBlocksToWhiteboard(api, blocks, at).then((ok) => {
        if (ok) showToast("書式つきで貼り付けました");
      });
    };
    window.addEventListener("paste", onPaste, true);
    return () => window.removeEventListener("paste", onPaste, true);
  }, [api, canEdit, instanceKey, showToast]);

  // ── コピー/切り取りの横取り ──
  // 目的は2つ。
  //  ① フレームの中身ごと運ぶ（BRU10-063）… Excalidraw はフレームの中身を frameId でしか集めないが、
  //     このボードの所属は customData.wbParent。標準のままでは空のフレームだけがクリップボードに載る。
  //  ② draw.io へ図形として貼れるようにする … text/plain に従来の Excalidraw JSON を載せたまま、
  //     text/html に draw.io の mxGraphModel XML を同時に載せる（whiteboardDrawioExport）。
  //
  // ②のため、横取りは「選択があるとき常に」行う（以前はフレーム選択時だけだった）。Excalidraw 標準の
  // onCopy は navigator.clipboard.writeText を使い、これはクリップボード全体を置き換えてしまうので、
  // 標準を走らせたまま text/html を足すことができない。
  // コピー対象の収集は collectSelectionClosure（束縛テキスト・フレームの中身・影矩形まで面倒を見る）に
  // 任せるので、フレーム以外の選択でも標準より取りこぼしが少ない。
  // 貼り付けは標準に任せる（id の再採番は標準が行い、customData の参照は貼り付け後に
  // remapDuplicatedCustomRefs / captureFrameChildren が直す）。
  useEffect(() => {
    if (!api) return;
    // 横取りしてよい状況か（Excalidraw 標準の onCopy と同じ「ボードにフォーカスがある」条件）。
    // 入力欄・図形のテキスト編集中は通常の文字コピーを妨げない。
    const onCanvas = (t: EventTarget | null) => {
      const el = t as HTMLElement | null;
      if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.isContentEditable)) return false;
      const root = containerRef.current;
      if (!root || root.querySelector(".excalidraw-wysiwyg")) return false;
      // 画面の文字を範囲選択しているなら、その文字のコピーを優先する（コメント本文など）。
      // 図形の選択は canvas 上の状態で DOM の選択にはならないので、これで取り違えない。
      const sel = window.getSelection?.();
      if (sel && !sel.isCollapsed && String(sel).trim()) return false;
      return root.contains(document.activeElement);
    };
    const onClipboard = (cut: boolean) => (e: ClipboardEvent) => {
      if (!isActiveWbInstance(instanceKey)) return; // 2枚あるときクリップボードを奪い合わない
      if (cut && !canEdit) return;
      if (!onCanvas(e.target) || !hasSelection(api)) return;
      if (!writeFrameAwareClipboard(api, e)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      // 標準の cut は選択中の要素しか消さず、フレームだけ消えて中身が取り残される
      if (cut) cutFrameSelection(api);
    };
    const onCopy = onClipboard(false);
    const onCut = onClipboard(true);
    // Ctrl/Cmd+X は Excalidraw が keydown（actionCut）で処理して preventDefault するため、
    // ブラウザの cut イベントまで届かない。キー段階で先に握って自前の切り取りに差し替える。
    // （Ctrl/Cmd+C は Excalidraw 側にショートカット登録が無く copy イベント経由なので上の onCopy で足りる）
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isActiveWbInstance(instanceKey) || !canEdit) return;
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.code !== "KeyX") return;
      if (!onCanvas(e.target) || !hasSelection(api)) return;
      if (!writeFrameAwareClipboardViaApi(api)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      cutFrameSelection(api);
    };
    // 右クリックメニューの「コピー」「切り取り」は ClipboardEvent を通らない（navigator.clipboard
    // 直書き）ので、項目のクリックを React のハンドラ（バブル）より先に握る。握ると項目側の
    // 「メニューを閉じる」も止まるため、閉じる/フォーカスを戻すところまで自分で面倒を見る。
    const onMenuClick = (e: MouseEvent) => {
      if (!isActiveWbInstance(instanceKey)) return;
      const li = (e.target as HTMLElement | null)?.closest?.('li[data-testid="copy"],li[data-testid="cut"]');
      if (!li || !containerRef.current?.contains(li)) return;
      const cut = li.getAttribute("data-testid") === "cut";
      if (cut && !canEdit) return;
      if (!hasSelection(api) || !writeFrameAwareClipboardViaApi(api)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      if (cut) cutFrameSelection(api);
      api.updateScene({ appState: { contextMenu: null } });
      containerRef.current?.querySelector<HTMLElement>(".excalidraw-container")?.focus();
    };
    window.addEventListener("copy", onCopy, true);
    window.addEventListener("cut", onCut, true);       // ブラウザの編集メニュー等、キー以外の経路用
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("click", onMenuClick, true);
    return () => {
      window.removeEventListener("copy", onCopy, true);
      window.removeEventListener("cut", onCut, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("click", onMenuClick, true);
    };
  }, [api, canEdit, instanceKey]);

  // ── フレームの複製（Alt+ドラッグ / Ctrl・Cmd+D）も「中身ごと」（BRU10-063）──
  // 複製は Excalidraw 内部（ポインタ移動中／アクション）で行われ、コピーのように差し替えられない。
  // どちらも複製対象を「選択中の要素 ＋ その frameId の子」から決めるので、複製が走る直前に
  // 選択をフレームの中身まで広げておき、標準の複製処理（id 再採番・グループ/接続の貼り替え）に
  // そのまま乗せる。複製された側の customData 参照は既存の remapDuplicatedCustomRefs が直す。
  useEffect(() => {
    if (!api || !canEdit) return;
    let altPending = false;  // このポインタ操作で Alt 複製用の選択拡張がまだ済んでいない
    let dupResent = false;   // Ctrl/Cmd+D を選択拡張後に投げ直した分か（再入防止）
    const active = () => isActiveWbInstance(instanceKey);

    // Alt+ドラッグ: 複製は「Alt を押しながらの最初のポインタ移動」で走る。選択の拡張(setState)は
    // 現在のイベント処理の後にしか反映されないため、pointerdown（＝Excalidraw が選択を更新した後の
    // バブル段階）で先に広げておく。Alt を後から押した等で間に合わなかった場合の保険として、
    // 最初の移動でも広げ、その1回分だけ移動を握り潰して複製を次の移動へ送る。
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target as Node | null;
      altPending = active() && !!t && !!containerRef.current?.contains(t);
      if (altPending && e.altKey && expandSelectionToFrameChildren(api)) altPending = false;
    };
    const onPointerMove = (e: PointerEvent) => {
      if (!altPending || !e.altKey || !e.buttons) return;
      altPending = false;
      if (!active() || !expandSelectionToFrameChildren(api)) return;
      e.stopImmediatePropagation();
    };
    const onPointerUp = () => { altPending = false; };

    // Ctrl/Cmd+D: Excalidraw の keydown アクションで即座に複製されるため、選択拡張が間に合わない。
    // 一度握り潰して選択を広げ、反映後に同じキー操作を投げ直す。投げ直した分は拡張済みで
    // expandSelectionToFrameChildren が false を返すので、そのまま標準の複製が走る（1回だけ）。
    const onKeyDown = (e: KeyboardEvent) => {
      if (dupResent) { dupResent = false; return; }
      if (!active()) return;
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.code !== "KeyD") return;
      const t = e.target as HTMLElement | null;
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return;
      const root = containerRef.current;
      if (!root || root.querySelector(".excalidraw-wysiwyg") || !root.contains(document.activeElement)) return;
      if (!expandSelectionToFrameChildren(api)) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const target = root.querySelector<HTMLElement>(".excalidraw-container");
      const { ctrlKey, metaKey } = e;
      requestAnimationFrame(() => {
        dupResent = true;
        target?.dispatchEvent(new KeyboardEvent("keydown", {
          key: "d", code: "KeyD", ctrlKey, metaKey, bubbles: true, cancelable: true,
        }));
        dupResent = false;
      });
    };

    window.addEventListener("pointerdown", onPointerDown);        // Excalidraw の選択更新後に読む＝バブル段階
    window.addEventListener("pointermove", onPointerMove, true);  // Excalidraw の複製より先に握る＝キャプチャ段階
    window.addEventListener("pointerup", onPointerUp, true);
    window.addEventListener("pointercancel", onPointerUp, true);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("pointerdown", onPointerDown);
      window.removeEventListener("pointermove", onPointerMove, true);
      window.removeEventListener("pointerup", onPointerUp, true);
      window.removeEventListener("pointercancel", onPointerUp, true);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [api, canEdit, instanceKey]);

  // 全画面(ネイティブ)中は Esc をブラウザ既定の「即・全画面解除」ではなく自前で処理するため、
  // Keyboard Lock API で Esc を横取りする（BRU6-004-2）。これがないと図形にフォーカスがあっても
  // 1回目の Esc で全画面が抜けてしまい、「まずフォーカスを外す」処理を挟めない。
  // Chrome/Edge のみ対応。未対応環境(Safari等)ではネイティブ全画面のEscは既定挙動のまま。
  // ※iPad/Mac(WKWebView)や非対応環境は疑似全画面(pseudoFull)なので Keyboard Lock は不要。
  useEffect(() => {
    const kb = (navigator as any)?.keyboard;
    if (!kb?.lock) return;
    const onFsChange = () => {
      const full = !!(document.fullscreenElement || (document as any).webkitFullscreenElement);
      if (full) { try { kb.lock(["Escape"]).catch(() => {}); } catch { /* noop */ } }
      else { try { kb.unlock?.(); } catch { /* noop */ } }
    };
    document.addEventListener("fullscreenchange", onFsChange);
    document.addEventListener("webkitfullscreenchange", onFsChange as any);
    return () => {
      document.removeEventListener("fullscreenchange", onFsChange);
      document.removeEventListener("webkitfullscreenchange", onFsChange as any);
      try { kb.unlock?.(); } catch { /* noop */ }
    };
  }, []);

  // 全画面中の Esc 挙動（BRU6-004-2）:
  //   ・テキスト編集中／図形選択中／描画ツール選択中など「フォーカス」がある → まずフォーカスを外し、全画面は維持
  //   ・フォーカスが無い → 全画面を解除
  // あわせて「たまに Esc で選択が外れない」不具合の対策として、選択解除を自前でも確実に行う。
  //   （自前オーバーレイのボタン等にDOMフォーカスが移ると Excalidraw のキーボード処理が働かず、
  //     Esc を押しても選択が外れないことがあるため、window キャプチャで確実に拾って解除する。）
  useEffect(() => {
    if (!api) return;
    const isNativeFull = () =>
      !!(document.fullscreenElement || (document as any).webkitFullscreenElement);
    const exitFull = () => {
      if (isNativeFull()) {
        const anyDoc = document as any;
        (document.exitFullscreen || anyDoc.webkitExitFullscreen)?.call(document);
      } else if (pseudoFull) {
        setPseudoFull(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!isActiveWbInstance(instanceKey)) return; // 裏のキャンバスの選択まで解除しない
      const inFull = isNativeFull() || pseudoFull;

      // テキスト編集中（wysiwygオーバーレイ／入力欄）は確定/キャンセルを Excalidraw に任せる。
      // 全画面は維持（ネイティブは Keyboard Lock、疑似は何もしないことで維持）。
      const t = e.target as HTMLElement | null;
      const editingText = !!containerRef.current?.querySelector(".excalidraw-wysiwyg")
        || (!!t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable));
      if (editingText) return;

      const st = api.getAppState?.() || {};
      const sel = st.selectedElementIds || {};
      // 選択・編集中の対象があるか（import した hasSelection と紛らわしくないよう別名にする）
      const selecting = Object.values(sel).some(Boolean)
        || !!st.editingGroupId || !!st.editingLinearElement || !!st.selectedLinearElement;
      const toolType = st.activeTool?.type;
      const toolActive = !!toolType && toolType !== "selection" && toolType !== "hand";

      if (selecting) {
        // 1回目のEsc = フォーカス(選択)を外すだけ。全画面は維持。
        // Excalidraw 本体にも Esc は流す（stopPropagationしない）が、取りこぼし対策で自前でも解除する。
        try {
          api.updateScene({
            appState: { selectedElementIds: {}, selectedGroupIds: {}, selectedLinearElement: null, editingGroupId: null, editingLinearElement: null },
            captureUpdate: CaptureUpdateAction.NEVER,
          });
        } catch { /* noop */ }
        return;
      }
      if (toolActive) {
        // 描画ツール選択中は Excalidraw に選択ツールへ戻させる。全画面は維持。
        return;
      }
      // フォーカスなし → 全画面を解除
      if (inFull) {
        e.preventDefault();
        e.stopPropagation();
        exitFull();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [api, pseudoFull, setPseudoFull, instanceKey]);

  // 表のセル編集中は Excalidraw の onChange が発火しない（＝シーンが確定まで凍結される）ため、
  // onChange 駆動の再レイアウトが編集中は一度も走らず、周囲セルが編集開始時の高さのまま固まって
  // 空白/はみ出しになる。そこで編集中(エディタ textarea が存在する間)だけ rAF で reflow を回し、
  // 周囲セルを編集中セルの実描画高に追従させる（BRU5-042）。編集していない間は onChange 側が担当。
  useEffect(() => {
    if (!api || !canEdit) return;
    let raf = 0;
    const tick = () => {
      raf = requestAnimationFrame(tick);
      // 2枚目のキャンバス（リンクプレビュー）で編集中のテキストを、自分の盤面の編集と
      // 誤認して再レイアウトしないよう、アクティブなインスタンスだけが回す。
      if (!isActiveWbInstance(instanceKey)) return;
      // 生まれたてのセルラベルへ、そのセルに記録された書式・文字色を着せる（BRU10-054-1）。
      // 列を選んで左寄せ等にしても空セルには適用先が無く、あとから入力すると中央・既定色で
      // 生まれてしまうため。再レイアウトの前に着せる（揃え・サイズが行高/列幅に効くため）。
      // 編集していない間は内部で「判定済み」の記憶を畳むので、毎フレーム呼んで良い。
      try { seedNewCellText(api); } catch { /* noop */ }
      if (containerRef.current?.querySelector(".excalidraw-wysiwyg")) {
        try { reflowTables(api, false); } catch { /* noop */ }
        // 編集中のラベルを揃えどおりの位置へ置き直す（BRU10-054-1）。エディタの箱はテキスト要素の
        // x で置かれるため、これが無いと「入力中は中央、確定した瞬間に左へ飛ぶ」になる。
        // 編集中セルの特定は reflowTables が解決した値を使うので、必ずその後で呼ぶ。
        try { placeEditingCellText(api); } catch { /* noop */ }
        // 素の図形のラベル編集中も、改行の増減にライブで高さを追従させる（BRU6-011）。
        try { reflowBoundTextShapes(api, false); } catch { /* noop */ }
      }
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [api, canEdit, instanceKey]);

  const processedLines = useRef<Set<string>>(new Set());
  const knownElementIds = useRef<Set<string>>(new Set());      // これまでに見た要素id（複製された一群の検出用・BRU7-056-5）
  const dupPlan = useRef<DupPlan | null>(null);                // 複製の対応表。反映されるまで毎tick適用し直す（BRU7-056-5）
  const copiedConnIds = useRef<Set<string>>(new Set());        // このポインタ操作でコピーに関わった線・矢印（接続状態を変えない・BRU7-056-7）
  const seededLines = useRef(false);                          // 起動時に盤面へ在った線を「評価済み」にしたか（BRU7-056-3）
  const touchedConnIds = useRef<Set<string>>(new Set());      // このポインタ操作で掴んだ線・矢印（離した時に接続を再判定・BRU7-056-3）
  const dragGroupIds = useRef<Set<string>>(new Set());        // このポインタ操作で一緒に動かした一群（複数選択の移動。一群の中どうしは繋ぎ直さない）
  const prevTriSig = useRef<Map<string, string>>(new Map()); // 前フレームの図形geometry署名（追従/解除判定用）
  const prevFrameSig = useRef<Map<string, string>>(new Map()); // 前回のフレーム矩形署名（グループ化の新規/リサイズ判定用・BRU4-054）
  const prevFramePos = useRef<Map<string, { x: number; y: number; w: number; h: number }>>(new Map()); // 前回のフレーム位置＋サイズ（移動/リサイズ判別用・BRU5-040/BRU5-061）
  const wasDragging = useRef(false); // 前tickでドラッグ中だったか（ドラッグ確定=所属再判定の契機・BRU5-040）
  const wasResizing = useRef(false); // 前tickでリサイズ中だったか（表の角リサイズ確定=サイズ焼き込みの契機・BRU5-042）
  const foldResize = useRef(newFoldResizeState()); // 折れ線のリサイズを折れ点へ焼き直すための控え（BRU12-030）
  const onChange = useCallback((elements: readonly any[], appState?: any) => {
    // #185保険(BRU7-043): Phase1(updateScene遅延)で通常 onChange は再入せず depth=1 だが、
    // 万一 updateScene が同期的に onChange を再入させても、深さで自動処理を打ち切って白画面を防ぐ。
    onChangeDepth.current++;
    const tooDeep = onChangeDepth.current > 8;
    try {
    // 編集中テキスト要素を表の再レイアウトへ渡す（api.getAppState()には入らないことがあるため、
    // editingTextElementが確実に入るこのappStateで捕捉）。編集開始で set・終了(null)でクリアされる。
    // 編集中テキストはモジュール単位の共有値なので、アクティブなキャンバスだけが書き込む
    // （2枚目のキャンバスが null で上書きすると、編集中の表レイアウトが崩れる）。
    if (appState && isActiveWbInstance(instanceKey)) setEditingTextEl(appState.editingTextElement ?? null);
    // 「自分がいま文字を編集している要素」を他メンバーへ知らせる（BRU12-031）。
    // 受け取った側は、その要素の高さフィット/折り返しの再計算を見送る。Excalidraw は編集中
    // onChange を出さないため、他クライアントは1つ前の確定テキストで計算して押し戻してしまう。
    if (appState) {
      const et = appState.editingTextElement;
      setEditingElements(et ? (et.containerId ? [et.id, et.containerId] : [et.id]) : []);
    }
    // 自分のビューポート中心(cx,cy)+ズームを配信（追従される側・ENHA2-031）。
    // canEditガードより前に置き、閲覧専用ユーザーの表示も追従対象にできるようにする。
    if (appState) {
      const now = Date.now();
      if (now - lastViewport.current >= CURSOR_THROTTLE_MS) {
        lastViewport.current = now;
        const zoom = appState.zoom?.value ?? 1;
        const w = appState.width ?? 0;
        const h = appState.height ?? 0;
        const cx = w / 2 / zoom - appState.scrollX;
        const cy = h / 2 / zoom - appState.scrollY;
        // onChangeは要素編集でも多発するため、実際にパン/ズームが変わった時だけ配信する
        const sig = Math.round(cx) + ":" + Math.round(cy) + ":" + zoom;
        if (sig !== lastVpSig.current) {
          lastVpSig.current = sig;
          setViewport(cx, cy, zoom);
        }
      }
    }
    // Arrow type のハイライトを実態に合わせる（BRU5-077）。自前の折れ矢印は内部的に elbowed:false
    // なので標準UIは Sharp を光らせてしまう。選択が変わったのと同じフレームで同期的にクラスを付け外し
    // する（rAFループだと1フレーム遅れ、「Sharpが一瞬光ってからElbowへ動く」ちらつきが見える）。
    try {
      const sel = appState?.selectedElementIds ?? {};
      const conns = elements.filter((e: any) => sel[e.id] && !e.isDeleted && (e.type === "line" || e.type === "arrow"));
      const folded = conns.length > 0
        ? conns.every((e: any) => e.customData?.wbFolded)
        : foldModeRef.current; // 何も選んでいない時は「これから引く矢印」の状態を示す
      containerRef.current?.classList.toggle("wb-folded-arrow", folded);
    } catch { /* noop */ }

    if (!canEdit) return;
    // 折れ矢印(BRU5-064): 矢印/線を「Shift押下」で描いている間、その要素idを控える（描画確定後に
    // autoConnectLines が両端接続時だけ直交ルートへ差し替える）。トグルON時は autoConnect 側で
    // foldAll として常時折るため、ここでの id 追跡には依存しない。新規/多点編集どちらも拾う。
    const drawing = appState?.newElement
      ?? (appState?.editingLinearElement ? elements.find((e) => e.id === appState.editingLinearElement.elementId) : null);
    if (shiftRef.current && drawing && (drawing.type === "arrow" || drawing.type === "line")) {
      foldReqIds.current.add(drawing.id);
    }
    // 描きかけのまま消えた新規要素を Yjs から取り消す（BRU12-031・ExcalidrawYjsBridge.dropIfAbsent）。
    // クリックしただけ／Esc で中断した図形は tombstone を残さずシーンから消えるため、
    // これが無いと共同編集で相手の操作が届くたびに“豆粒図形”が復活する。
    const newElId: string | null = appState?.newElement?.id ?? null;
    if (prevNewElementId.current && prevNewElementId.current !== newElId) {
      try { bridgeRef.current?.dropIfAbsent(prevNewElementId.current); } catch { /* noop */ }
    }
    prevNewElementId.current = newElId;
    // onChange内で例外を投げるとExcalidrawのドラッグ/複製処理が壊れるため必ずcatchする
    // リモート反映(updateScene)由来のonChange、および追従適用中は自動接続/追従を実行しない（二重適用防止）
    const remote = (bridgeRef.current?.isApplyingRemote?.() ?? false) || isApplyingFollow();
    // このブロック内の updateScene は commitフェーズ外(rAF)へ遅延させ、React の入れ子更新を断つ（BRU7-043）
    api?.__wbSetDefer?.(true);
    try {
      // 自動接続・追従・再レイアウトなどの自動処理は、アクティブな1枚だけが担当する
      // （2枚同時に走ると、もう一方の編集状態を見て別ボードを壊しかねない）。
      if (api && !tooDeep && isActiveWbInstance(instanceKey)) {
        // 【BRU7-056-3】自動接続は「今ユーザーが引いた／触った線」だけに効かせる。
        // 起動時点で盤面に在った線・矢印は接続情報(customData)を既に持っているので評価済みとして扱い、
        // 後から無関係な操作をした拍子に近くの図形へ吸着して向きが変わるのを防ぐ。
        if (!seededLines.current && elements.length) {
          seededLines.current = true;
          for (const e of elements) {
            if (!e.isDeleted && (e.type === "line" || e.type === "arrow")) processedLines.current.add(e.id);
          }
        }
        // 三角形・大括弧は「図形」扱い：標準の点編集UIが付いたら外す（テッペン二股化の根本防止・BRU4-051）
        suppressTrianglePointEditing(api, elements, appState);
        // 壊れた elbow arrow（点列が斜めのまま elbowed になった線）を救出する（BRU5-065）。
        // 放置すると Excalidraw 内部の invariant がドラッグ中に毎フレーム throw する。
        // 修復した tick は他ヘルパーを止め、単一 updateScene/tick を保つ（次tickで収束）。
        const elbowHealed = remote ? false : healBrokenElbowArrows(api, elements, appState);
        // 【BRU7-056-5】複製・コピペで生まれた要素の自前 id 参照（接続 triStart/triEnd・所属 wbParent 等）を
        // 複製された側へ貼り替える。Excalidraw は customData を丸ごとコピーするだけで id を貼り替えないため、
        // これが無いとコピーした瞬間に「複製の線がコピー元の図形へ伸びる」「複製の子がコピー元のフレームに
        // 付いていく」＝コピー元がぐちゃぐちゃになる。他のどの追従処理より先に直す必要があるので最初に置く。
        const dupRemapped = remapDuplicatedCustomRefs(api, elements, appState, knownElementIds.current, remote || elbowHealed, dupPlan, processedLines.current);
        // このポインタ操作でコピーに関わった線・矢印を控える（次の pointerdown で破棄）。
        // 対応表は反映が済むと破棄されるが、ポインタを離すのはその後なので別に持つ必要がある。
        if (dupPlan.current) {
          for (const id of dupPlan.current.carried) copiedConnIds.current.add(id);
          for (const id of dupPlan.current.dups) copiedConnIds.current.add(id);
        }
        // このドラッグ操作中に生まれた要素（Alt複製した複製など）。元フレームの移動へ巻き込んで
        // 動かすと二重移動＆署名が毎tick変わって収束しないため、追従対象から除外する（BRU7-043）。
        const draggingNow = !!appState?.selectedElementsAreBeingDragged;
        const bornIds = draggingNow
          ? new Set(elements.filter((e: any) => !e.isDeleted && !preDragIds.current.has(e.id)).map((e: any) => e.id))
          : undefined;
        // フレーム移動時に子（図形・入れ子フレーム）を同じデルタで追従させる（BRU5-040）。
        // remote/リサイズ/新規描画時は追従せず、位置スナップショットのみ更新する。
        const followed = (elbowHealed || dupRemapped) ? false : followFrameMoves(api, elements, appState, prevFramePos.current, remote, bornIds);
        // フレーム新規作成/リサイズ時に内包要素を wbParent で所属させる（BRU4-054 / BRU5-040）。
        const framed = (remote || elbowHealed || dupRemapped || followed) ? false : captureFrameChildren(api, elements, appState, prevFrameSig.current);
        // ドラッグ確定時に、動かした要素の所属を再判定（枠へ入れた/出した/入れ子にした・BRU5-040）。
        // 最新シーンから取り直すため、同tickで followed が updateScene 済みでも安全に上書きできる。
        const dragging = !!appState?.selectedElementsAreBeingDragged;
        const dragEnded = !remote && !elbowHealed && wasDragging.current && !dragging;
        // Alt複製: Excalidrawは「複製を元の位置に残し、元の要素を動かす」ため、そのままだと矢印が
        // コピー側に付いていく。元の位置に残った複製へアンカーを付け替える（BRU5-068）。
        // 複製の対応表が「外部の矢印」を担当している間は、そちらに任せる（BRU7-056-10）。
        // 旧BRU5-068は一度きりの書き換えで、同フレームの追従処理に上書きされると復帰できない。
        // 対応表が矢印を1本も掴んでいない場合（対応付けに失敗した等）は、旧処理を保険として動かす。
        const dupOwnsArrows = !!dupPlan.current && dupPlan.current.external.size > 0;
        const remapped = (!remote && !elbowHealed && !dupRemapped && !dupOwnsArrows && (dragging || dragEnded))
          ? remapDuplicatedShapeAnchors(api, appState, preDragSig.current) : false;
        const reparented = dragEnded && !remapped ? reparentDraggedElements(api, appState) : false;
        // ドラッグ確定時に、一緒に運んだコネクタの端点をアンカー図形へ貼り直しズレを解消（BRU5-061）。
        // コピーで運ばれた線は貼り直さない（離した瞬間に画面を横切って伸びるのを防ぐ・BRU7-056-8）
        const reconnected = dragEnded && !remapped ? reconnectDraggedConnectors(api, appState, copiedConnIds.current) : false;
        wasDragging.current = dragging;
        // 【BRU7-056-3】掴んで動かしている線・矢印を控え、ポインタを離したフレームで「未処理」へ戻す。
        // 自動接続は1要素1回きりになったため、これが無いと「一度どこにも繋がらなかった線を
        // あとから図形へ寄せてもコネクトできない」。逆にドラッグ中は評価しないので、
        // 掴んでいる途中で端点が勝手に辺の中点へ吸われることも無くなる。
        // 【BRU7-056-4】端点つまみのドラッグは「点編集モード(editingLinearElement)」だけで起きるのではない。
        // 線を1つ選んだだけの状態（selectedLinearElement）でも端点は掴んで動かせる——というより
        // 普段のコネクト操作はほぼこちらで、点編集モードには入っていない。従来はこの状態を一切見て
        // いなかったため、「矢印を選んで端点を図形へドラッグ」しても
        //   ・autoConnectLines は「評価済み」のままなので接続を作らない
        //   ・followTriangleConnections は選択中としてスキップし、繋ぎ替えもしない
        // となり、ハイライト（グレー枠と緑の接続予定点）は出るのに離すと何も繋がらなかった。
        // ＝報告された「どうしてもコネクトがスムーズにいかない」の正体。ここで拾って評価対象に戻す。
        const linEd = appState?.editingLinearElement ?? appState?.selectedLinearElement;
        const linDragId: string | undefined = linEd?.isDragging ? linEd.elementId : undefined;
        if (linDragId) endpointDragId.current = linDragId; // 離したフレームで繋ぎ直しを適用するため控える
        // 複数選択して一緒に動かした一群を控える（離したフレームの再判定で使う）。
        // 一群の中は相対位置が変わっていないので、その中の図形へ線を繋ぎ直してはいけない。
        if (dragging) {
          const selIds = appState?.selectedElementIds ?? {};
          for (const id of Object.keys(selIds)) if (selIds[id]) dragGroupIds.current.add(id);
        }
        if (dragging || appState?.isResizing || appState?.editingLinearElement || linDragId) {
          const selIds = appState?.selectedElementIds ?? {};
          const editingId = appState?.editingLinearElement?.elementId;
          for (const e of elements) {
            if (e.isDeleted || (e.type !== "line" && e.type !== "arrow")) continue;
            if (e.customData?.wbFolded) continue; // 折れ線の経路は followTriangleConnections が管理するので触らない
            if (selIds[e.id] || e.id === editingId || e.id === linDragId) touchedConnIds.current.add(e.id);
          }
        }
        if (pointerUpPending.current && touchedConnIds.current.size) {
          for (const id of touchedConnIds.current) {
            // 【BRU7-056-7】コピー操作で運ばれただけの線は接続状態を変えない。
            // ここで未処理へ戻すと、離した瞬間に自動接続が走り、元々どこにも繋がっていなかった
            // 飾り線がコピー先の図形へ勝手に繋がって画面を横切る（複製側と同じ事故）。
            // 「線そのものを掴んで図形へ寄せた」操作は複製を伴わないのでこの除外に入らない。
            if (copiedConnIds.current.has(id)) continue;
            processedLines.current.delete(id);
          }
          touchedConnIds.current.clear();
        }
        const busy = elbowHealed || dupRemapped || remapped || followed || framed || reparented || reconnected;
        // 大括弧の点列を外接矩形から作り直す（リサイズで弧が縦横に引き伸ばされるのを直す・BRU9-042）。
        // 変形の最中は normalizeBraces 側が見送り、指を離したフレームで整える。
        const bracesFixed = remote || busy ? false : normalizeBraces(api, elements, appState);
        // 塗りが透明になるバグの保険的修復（BRU4-051）。万一ループが開いた三角形を閉じ直す。
        const repaired = remote || busy || bracesFixed ? false : repairOpenTriangles(api, elements, appState);
        // 【BRU7-056-4】Ctrl/Cmd を押しながらの操作ではコネクトしない（ハイライトも TriangleBindHint 側で消す）。
        // 「今のポインタ操作」にだけ効かせる（ポインタを押している間＋離した直後の評価フレーム）。
        // こうしないと Ctrl+V / Ctrl+Z など無関係なキー操作の拍子に判定が抑止されてしまう。
        const noConnect = isConnectSuppressed() && (pointerDownNow.current || pointerUpPending.current);
        // 端点つまみを掴んで離した線だけは「今繋がっている図形」を優先せず接続先を選び直す（BRU7-056-4/-6）。
        // それ以外の線まで選び直すと、端点が矩形から少しはみ出しているだけで外枠に吸われて崩れる。
        // 折れ線のサイズ変更を折れ点へ焼き直す（BRU12-030）。これが無いと、選択を外した次のフレームで
        // 追従処理が“昔の折れ点”から経路を引き直し、変更したサイズがまるごと元に戻る。
        // 静止中は「掴む直前の形」を控えるだけなので、反映が抑止されるtickでも毎回呼ぶ。
        const viaResized = syncFoldedViasOnResize(api, elements, appState, foldResize.current, !remote && !busy && !bracesFixed && !repaired);
        const connected = remote || busy || bracesFixed || repaired || viaResized ? false : autoConnectLines(api, elements, appState, processedLines.current, foldReqIds.current, foldModeRef.current, lastPointerScene.current, noConnect, endpointDragId.current ?? undefined, dragGroupIds.current);
        // 三角形コネクトの追従（ステートレス）。remote中やframe/autoConnect/修復反映直後はスキップ。
        // 折れ矢印トグルON時は foldAll を渡し、接続済み直線をこの追従パスで確実に折る（描画タイミング非依存）。
        // undo/redo 直後は forceAnchor: 繋ぎ替え/解除をせず、記録どおりのアンカーへ端点を戻す（BRU5-066）。
        const undoing = !remote && performance.now() < undoUntil.current;
        // 端点ドラッグを離したフレームだけ、点編集中の要素も繋ぎ直し評価に通す（BRU5-073）。
        // これが無いと「端点を別の図形へドラッグしてもコネクトできない」。
        // 選択中の線の端点つまみを離した場合も同じ扱いにする（BRU7-056-4）。
        // 既に接続済みの矢印を別の図形／別の面へ繋ぎ替えるのはこの経路。
        const editApplyId = (!remote && pointerUpPending.current)
          ? (appState?.editingLinearElement?.elementId ?? endpointDragId.current ?? undefined)
          : undefined;
        if (pointerUpPending.current) { pointerUpPending.current = false; endpointDragId.current = null; }
        // 折れ矢印モードは「これから引く線」にだけ効かせる（autoConnectLines 側で処理）。
        // 追従処理に foldAll を渡すと、盤面上の“既存の接続済みの線すべて”が折れ線に作り替えられ、
        // 「Elbowを押しただけで関係ない矢印まで壊れる」事故になる（BRU5-083）。既存の線は
        // 選択して「線の形」から明示的に折る。
        const followedTri = followTriangleConnections(api, elements, appState, prevTriSig.current, !remote && !busy && !bracesFixed && !connected && !repaired && !viaResized, false, undoing, editApplyId, noConnect, dupPlan.current?.pinned);
        // undo/redo の巻き戻しがまだ収束していない間は猶予窓を延長する（BRU7-058）。
        // 盤面が大きいと 300ms では追従が終わらず、窓が切れた残りの tick で接続が繋ぎ替え／解除
        // されていた。「直したものがある＝まだ収束していない」を延長条件にし、静定したら自然に閉じる。
        if (undoing && (busy || bracesFixed || repaired || connected || followedTri)) extendUndoGrace();
        // テキストボックスの背景/枠線を描く「影の背景板(rectangle)」を生成・追従・削除する（BRU5-062）。
        // 画像の上でも背景が透けないよう、DOMオーバーレイでなく実要素でネイティブに背面へ敷く。
        // 他ヘルパーが updateScene 済みの tick はスキップし（1tick遅れて追従・単一updateScene維持）、
        // 最新シーンを内部で取り直して安全に反映する。
        // 静穏フェーズ: フレーム装飾矩形の同期・テキストボックス影矩形の同期・はみ出したバインド
        // テキストの修復（BRU5-063）。単一 updateScene/tick を保つため、先に反映したものが
        // あれば残りは次tickへ回す（各関数は内部で最新シーンを取り直すため1tick遅れで収束する）。
        // 「線」の色変更に巻き込まれた図形ラベルの文字色を、記録した色へ戻す（BRU7-056-2）。
        if (!remote && !busy && !bracesFixed && !connected && !repaired) {
          const frameUpdated = syncFrameDecorRects(api, appState, remote);
          const bgUpdated = frameUpdated || syncTextBoxBgRects(api, appState, remote);
          const textPinned = frameUpdated || bgUpdated || pinBoundTextColor(api, remote, appState);
          // 表セルのラベル書式の記録・伝播（BRU10-054-1）。選択したまま書式を変えた瞬間だけ、
          // その項目を選択中の全セル（まだ文字が無いセルを含む）へ配る。
          const cellFmtPinned = textPinned || pinCellTextFormat(api, remote, appState);
          if (!frameUpdated && !bgUpdated && !textPinned && !cellFmtPinned) healEscapedBoundText(api, remote, appState);
        }
        // 表（BRU5-042）の再レイアウト。移動/リサイズ/テキスト編集中とリモート反映中は避け、
        // 操作確定後に整える。編集や列幅変更が終わるたびに行高・列幅を内容へフィットさせ、隙間なく
        // タイルし直す（セルごとの独立成長で生じるズレ・空白・見切れを解消する）。
        // 角ハンドルでのグループリサイズは isResizing で判定（resizingElement はグループだと null）。
        const resizingNow = !!appState?.isResizing;
        const resizeEnded = !remote && wasResizing.current && !resizingNow;
        wasResizing.current = resizingNow;
        // 角リサイズ確定時、拡大縮小後の寸法を手動値へ焼き込む（reflow に戻されないようにする）。
        const frozen = resizeEnded ? freezeSelectedTable(api) : false;
        // 素の図形も角リサイズ確定時に現在高さを wbBaseH へ焼き込む（それより下へは縮めない・BRU6-011）。
        const shapeFrozen = resizeEnded ? freezeSelectedShapeHeights(api) : false;
        // 移動/リサイズ中とリモート/焼き込み直後はスキップ。テキスト編集中は reflow 内部でエディタ
        // textarea を検出して「ライブモード」で再レイアウトする（入力しながら列幅を可変に・BRU5-042）。
        const hardInteract = !!(appState?.selectedElementsAreBeingDragged || resizingNow || appState?.draggingElement);
        // undoing を渡すのは、履歴に載らない「手動サイズの台帳」(表の cw/rh・図形の wbBaseH)が
        // undo で戻らず、直後の再レイアウトが図形/表をリサイズ後のサイズへ押し戻すのを防ぐため。
        // 猶予窓の間は復元された実寸法を正として台帳のほうを書き直す（BRU10-073）。
        reflowTables(api, remote || hardInteract || frozen || elbowHealed || dupRemapped, undoing);
        // 素の図形のバインドテキスト高さフィット（BRU6-011）。改行を減らすと元の高さへ戻す。
        // 新規作成中(newElement)は触らない（作成中の要素を updateScene で壊さない）。
        reflowBoundTextShapes(api, remote || hardInteract || shapeFrozen || elbowHealed || dupRemapped || !!appState?.newElement, undoing);
        // インデントを入れた行が端で折り返したとき、続きの行も同じインデント位置から始める（BRU9-053）。
        // 表示用の text だけを組み直す（生テキストは触らない）。高さは上の reflowBoundTextShapes が追従。
        reflowIndentWrap(api, remote || hardInteract || shapeFrozen || elbowHealed || dupRemapped || !!appState?.newElement);
      }
    } catch { /* noop */ }
    finally { api?.__wbSetDefer?.(false); } // 遅延スコープを閉じる（以後の updateScene は同期適用へ戻す）
    try { bridgeRef.current?.syncFromExcalidraw(elements); } catch { /* noop */ }
    try { void syncLocalImages(); } catch { /* noop */ }
    } finally { onChangeDepth.current--; }
  }, [canEdit, api, bridgeRef, syncLocalImages, setViewport, isApplyingFollow, extendUndoGrace, instanceKey, setEditingElements]);

  const onPointerUpdate = useCallback((payload: any) => {
    // 折れ矢印(BRU5-064): 実カーソル位置(scene)を常に控える。Shiftの角度スナップで矢印端点が
    // 図形からズレても、離した位置(≒このカーソル)を接続先判定のヒントに使う。
    if (payload?.pointer) lastPointerScene.current = { x: payload.pointer.x, y: payload.pointer.y };
    const now = Date.now();
    if (now - lastCursor.current < CURSOR_THROTTLE_MS) return;
    lastCursor.current = now;
    if (payload?.pointer) setCursor(payload.pointer.x, payload.pointer.y);
  }, [setCursor]);

  return (
    <div
      ref={containerRef}
      style={pseudoFull
        ? { position: "fixed", inset: 0, zIndex: 3000, isolation: "isolate", background: "#fff", width: "100vw", height: "100vh", overscrollBehavior: "contain", touchAction: "none" }
        : { position: "relative", width: "100%", height: "100%", isolation: "isolate", background: "#fff", overscrollBehavior: "contain", touchAction: "none" }}
    >
      <style>{HIDE_EXCALIDRAW_CHROME}</style>
      {/* 永続stateのロード完了後にマウントし、初期要素を initialData で直接描画させる。
          マウント直後の updateScene が Excalidraw の initialData コミットで上書きされ、
          “初回だけ空表示・リロードで表示”になるレースを防ぐ（BRU5-045）。 */}
      {!docLoaded ? (
        <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", color: "#A09790", fontSize: 13 }}>
          <InlineLoading label="ホワイトボードを読み込み中" />
        </div>
      ) : (
      <Excalidraw
        excalidrawAPI={(a: any) => { const g = guardApi(a); setApi(g); registerApi(g); }}
        onChange={onChange}
        onPointerUpdate={onPointerUpdate}
        // 右上コラボレーターアバターのクリックで追従開始/解除（ENHA2-031）。
        // 開始時は即スナップ。解除/自動解除は applyFollow が appState.userToFollow を見て自然に停止する。
        onUserFollow={(payload: any) => { if (payload?.action === "FOLLOW") snapToFollowed(); }}
        viewModeEnabled={!canEdit}
        langCode="ja-JP"
        // 右クリック →「オブジェクトへのリンクをコピー」で作られるURL。
        // 既定実装は window.location.href ベースで、タブモード(MemoryRouter)や
        // ネイティブアプリ(capacitor://)では共有できないURLになるため必ず自前で組む。
        generateLinkForSelection={(id: string) => buildWhiteboardLink(projectSlug, boardId, id)}
        initialData={{ ...CLEAN_DEFAULTS, elements: bridgeRef.current?.currentElements() ?? [] }}
        UIOptions={{ canvasActions: { toggleTheme: false } }}
        renderTopRightUI={() => (api ? (
          // Excalidraw公式の右上スロットに載せる（自前ボタンが標準UIと重ならない）: プライベート · リンク · ヘルプ · エクスポート · 全画面
          // ※左上ではなくここに置くのは、左上はボード一覧の展開ボタン(BoardListToggle)と重なるのと、
          //   このスロットはキャンバス内部なので疑似全画面(zIndex:3000)でもバッジが隠れないため。
          // data-hover="on" … 共通のホバーUI(styles/interactive.css)は Excalidraw の中を
          //   触らない決まりなので、このスロットに載せた自前ボタンだけ効かせ直す。
          <div data-hover="on" style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "nowrap", flexShrink: 0 }}>
            {isPrivate && <PrivateBadge variant="canvas" sharedWith={sharedWith} isOwner={isBoardOwner} />}
            <CopyObjectLinkButton api={api} projectSlug={projectSlug} boardId={boardId} onResult={showToast} />
            <HelpButton api={api} />
            <WhiteboardExportMenu api={api} title={title} containerRef={containerRef} />
            <FullscreenButton targetRef={containerRef} pseudoFull={pseudoFull} setPseudoFull={setPseudoFull} />
          </div>
        ) : null)}
      />
      )}
      {api && (
        <>
          {canEdit && <FrameHighlightLayer api={api} containerRef={containerRef} />}
          {canEdit && <FrameFormatPanel api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <TextBoxFormatPanel api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <TextColorPanel api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <ShapeColorPalette api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <ConnectorViaOverlay api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <ConnectorFormatPanel api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <SnapGuideLayer api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <TriangleBindHint api={api} containerRef={containerRef} canEdit={canEdit} />}
          {/* ツールバーは閲覧のみでも出す（コメント関連だけが並ぶ）。図形系は canEdit で内部的に隠す */}
          <WhiteboardToolbar api={api} canEdit={canEdit} foldMode={foldMode} setFoldMode={setFoldMode}
            commentMode={commentMode} setCommentMode={setCommentMode}
            listOpen={commentListOpen} setListOpen={setCommentListOpen} />
          {canEdit && <TriangleToolButton api={api} containerRef={containerRef} />}
          {canEdit && <BraceToolButton api={api} containerRef={containerRef} />}
          {canEdit && <BraceTipHandle api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <MermaidToolButton api={api} containerRef={containerRef} />}
          {canEdit && <TableToolButton api={api} containerRef={containerRef} />}
          {canEdit && <CornerRotateOverlay api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <TableResizeOverlay api={api} containerRef={containerRef} canEdit={canEdit} />}
          {canEdit && <TableRowColControls api={api} containerRef={containerRef} canEdit={canEdit} />}
          <FlowConnectOverlay api={api} containerRef={containerRef} canEdit={canEdit} />
          <CursorChatLayer api={api} containerRef={containerRef} remoteChats={remoteChats} setChat={setChat} canEdit={canEdit} />
          {/* コメント（ENHA2-039）。図形の編集権限とは切り離し、閲覧のみのメンバーも投稿・返信できる */}
          <CommentLayer
            api={api} containerRef={containerRef} docRef={docRef} user={user}
            projectSlug={projectSlug} projectId={projectId} boardId={boardId} boardTitle={title}
            isPrivate={isPrivate} privateAllowedNames={privateAllowedNames}
            instanceKey={instanceKey}
            commentMode={commentMode} setCommentMode={setCommentMode}
            listOpen={commentListOpen} setListOpen={setCommentListOpen}
            focusCommentId={commentFocus.commentId} focusReplyId={commentFocus.replyId} focusNonce={commentFocus.nonce}
            onFocusResult={handleCommentFocusResult} onToast={showToast}
          />
          {/* リンクで飛んできたオブジェクトを数秒だけ強調する（閲覧のみでも出す） */}
          <FocusPulseLayer api={api} containerRef={containerRef} target={pulse} />
          {/* 右クリックメニューの未翻訳項目（オブジェクトへのリンク系）を日本語にする */}
          <ContextMenuLabels containerRef={containerRef} />
        </>
      )}
      {copyToast && (
        <div style={{ position: "absolute", bottom: 24, left: "50%", transform: "translateX(-50%)", zIndex: 3200,
          background: "rgba(52,58,64,0.94)", color: "#fff", fontSize: 13, fontWeight: 600, padding: "8px 16px",
          borderRadius: 8, boxShadow: "0 6px 20px rgba(0,0,0,0.22)", pointerEvents: "none", whiteSpace: "nowrap" }}>
          {copyToast}
        </div>
      )}
    </div>
  );
}
