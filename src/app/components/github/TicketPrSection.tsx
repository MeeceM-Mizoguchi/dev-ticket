// チケット詳細の「関連PR」（docs/github-integration-design.md 8-5）。
//
// view … 一覧の閲覧のみ。merge … 紐付けの追加・解除・PRの作成・マージができる。
// 自動検出の行には根拠（ブランチ名／タイトル）を必ず添える。誤検出を人が判断できるようにするため。
//
// BRU13-013 でチケット側から完結できるようにした：
//  ・ブランチ名に WBS 番号を含む「まだPRが無いブランチ」を候補として出し、その場でPRを作る
//  ・「リリース待ち」以降は、紐付いたPRをこの画面からマージできる
//  ・PRが発生しないチケット（仕様確認・ドキュメント等）は「PR不要」で未紐付けアラートを畳める
//
// BRU13-015：
//  ・紐付いたPRの行からリンクをコピーできるようにした
//
// BRU13-019（チケットが開くのが遅いという指摘への対応）：
//  開いた時点で GitHub を叩くのをやめた。ここで自動で走っていた
//   ・PR作成候補（pending-branches：ブランチ全件の走査を伴う）
//   ・紐付け候補の自動表示（pulls の取得）
//  の2つが、チケット詳細の初回ロードのオーバーレイをそのまま数秒引き延ばしていたため。
//  紐付いたPRの一覧（links）はDBだけで返るので、これだけを待つ。
//  ブランチ探しは「PRを作成」を押してから走らせ、進捗を出す（CreatePullPrepDialog）。
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import { Check, Copy, GitBranch, GitPullRequest, Github, Loader2, Plus, X } from "lucide-react";
import { copyText } from "@/lib/clipboard";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import {
  fetchTicketLinks, fetchPulls, fetchPull, fetchBranches, fetchPendingBranches, fetchTicketBranches,
  linkTicket, unlinkTicket, mergePull, mergePullsBulk, precheckMerge, type MergeSqlOpts, resolveLinkCandidate, GithubApiError,
  isAwaitingChecks,
} from "@/app/lib/github";
import { isPrLinkAlertStatus } from "@/app/lib/prLinkAlert";
import { useGithubAccess } from "@/app/hooks/useGithubAccess";
import { NO_GITHUB_PERMS } from "@/app/lib/githubPerms";
import { CreatePullDialog } from "@/app/components/github/CreatePullDialog";
import { CreateBranchDialog, suggestBranchName } from "@/app/components/github/CreateBranchDialog";
import { CreatePullPrepDialog, type PrepState } from "@/app/components/github/CreatePullPrepDialog";
import { LinkPullDialog, pullKey } from "@/app/components/github/LinkPullDialog";
import { RepoChip, RepoSelect } from "@/app/components/github/RepoSelect";
import { fetchProjectRepos, mainRepoOf } from "@/app/lib/githubRepos";
import { MergeConfirmDialog } from "@/app/components/github/MergeConfirmDialog";
import { BulkMergeDialog } from "@/app/components/github/BulkMergeDialog";
import { BulkMergePromptDialog } from "@/app/components/github/BulkMergePromptDialog";
import { CiNotStartedNotice } from "@/app/components/github/CiNotStartedNotice";
import { MergePrepDialog } from "@/app/components/github/MergePrepDialog";
import type {
  TicketGithubLink, TicketGithubLinkCandidate, TicketGithubBranch, GithubPull, GithubBranch,
  GithubAccessLevel, GithubMergeMethod, GithubPerms, TicketStatus, ProjectGithubRepo,
} from "@/app/types";
import { BtnSpinner, InlineLoading } from "@/app/components/shared/PageLoader";
import { useModalPortalTarget } from "@/app/components/shared/ModalLayer";

const BLACK = "#1F2328";

/**
 * マージを押したとき、CIの完了を待つ上限。
 * これを過ぎたら待つのをやめて、その時点の状態で確認を開く（押し直せば再判定される）
 */
const MERGE_CI_WAIT_MS = 3 * 60 * 1000;
/** CI待ちの間に状態を引き直す間隔 */
const MERGE_CI_POLL_MS = 5000;
/** CIが通ってから GitHub の判定が clean に変わるまでを待つ回数 */
const MERGE_CI_SETTLE_POLLS = 3;
/** CI が始まらなかったかを確かめるオープンなPRの数の上限（KAIZEN202612-106） */
const CI_NOT_STARTED_PROBE_MAX = 3;

/** 同じリポジトリか。どちらかが空（repo 列が無い・SQL 未適用）なら、今までどおり番号だけで同じとみなす */
function sameRepo(a: string | null | undefined, b: string | null | undefined): boolean {
  return !a || !b || a.toLowerCase() === b.toLowerCase();
}

/** 親（チケット詳細）へ渡す状態。リリースノート追加後の案内と離脱確認の判断に使う */
export interface TicketPrState {
  /** どのチケットの状態か。チケットを切り替えた直後に前のチケットの合図を誤って使わないため */
  ticketId: string;
  /**
   * 紐付け一覧が返ってきたか。これがこのセクションの表示が確定した合図でもある。
   * チケット詳細の初回ロード用オーバーレイは、これが立つまで外さない（BRU13-016）。
   * links はDBだけで返るので、本体のクエリと並べても待ち時間はほぼ増えない（BRU13-019）
   */
  loaded: boolean;
  level: GithubAccessLevel;
  /** 紐付いているPRの件数 */
  pullCount: number;
}

export function TicketPrSection({
  projectId, projectSlug, ticketId, wbs, ticketStatus, prLinkWaived, guide,
  onStateChange, onWaiveChange, onLinked,
}: {
  projectId: string;
  /** PR本文にチケットのURLを載せるために使う */
  projectSlug?: string;
  ticketId: string;
  /** 未紐付けのPRから候補を絞る／ブランチ候補を探すために使う */
  wbs?: string;
  /** マージボタンを出すかの判断に使う。「リリース待ち」以降だけ出す */
  ticketStatus?: TicketStatus;
  prLinkWaived?: boolean;
  /** リリースノート追加直後の強調案内を出す */
  guide?: boolean;
  onStateChange?: (state: TicketPrState) => void;
  onWaiveChange?: (waived: boolean) => void;
  /** PRを作成・紐付けした直後。一覧側のアラートを取り直させる */
  onLinked?: () => void;
}) {
  // KAIZEN202612-075 body の直下ではなく、このタブの出し先へ出す（別のタブへ移ったら、いっしょに隠れる）
  const modalRoot = useModalPortalTarget();
  const { userName } = useAuth();
  const { toast } = useToast();
  /** 「PRを見直す」でこのプロジェクトのGitHub画面へ移るために使う（BRU14-007） */
  const navigate = useNavigate();
  /**
   * 「このセクションを出す見込みがあるか」を、取得を待たずに決めるための事前判定（BRU13-023）。
   *
   * チケット詳細の初回オーバーレイはこのセクションを待たなくなったので、
   * 取得中も枠を出しておかないと、あとから生えてきて下の要素を押し下げる。
   * かといって全員に枠を出すと、GitHub未連携のプロジェクトでは出してから消すことになる。
   *
   * useGithubAccess はスラッグ単位で60秒キャッシュされ、プロジェクト画面の
   * ProjectSubNav が既に解決済みなので、ここでは待ち時間なしで返る。
   * スラッグを渡してこない画面（レポート）もあるので、無ければIDで引く
   * （このフックはスラッグでもIDでも解決できる）
   */
  const access = useGithubAccess(projectSlug || projectId);
  const mayHaveSection = access.linked && !!access.level && access.level !== "none";
  const [links, setLinks] = useState<TicketGithubLink[]>([]);
  /** 大文字小文字違いで割れていて、自動紐付けを見送ったPR */
  const [linkCandidates, setLinkCandidates] = useState<TicketGithubLinkCandidate[]>([]);
  const [level, setLevel] = useState<GithubAccessLevel>("none");
  /** サーバーが返した操作ごとの権限（BRU13-054）。受け取るまでは hook の解決結果を使う */
  const [apiPerms, setApiPerms] = useState<GithubPerms | null>(null);
  const [repo, setRepo] = useState("");
  /**
   * プロジェクトに登録したリポジトリ（KAIZEN202612-013）。
   * 2本以上なら、PRの行にリポジトリの表示名を付け、紐付け・PR作成で全リポジトリを扱う
   */
  const [projectRepos, setProjectRepos] = useState<ProjectGithubRepo[]>([]);
  /** PRを作るリポジトリ。空ならチケットのブランチのリポジトリ、無ければメイン（pullRepo） */
  const [createRepoSel, setCreateRepoSel] = useState("");
  const [defaultBranch, setDefaultBranch] = useState("");
  /** Dev Ticket から作った、このチケットのブランチ */
  const [ticketBranches, setTicketBranches] = useState<TicketGithubBranch[]>([]);
  const [branchTarget, setBranchTarget] = useState<{ branches: GithubBranch[]; defaultBranch: string; repo: string } | null>(null);
  const [preparingBranch, setPreparingBranch] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const [available, setAvailable] = useState<GithubPull[] | null>(null);
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  /** 押して待っている操作（"unlink:紐付けのID"／"waive"）。押した所にぐるぐるを出す（KAIZEN202612-069）。BUG-05 は ref で止める */
  const [busyWhat, setBusyWhat] = useState<string | null>(null);
  const busyWhatRef = useRef(false);
  // 紐付け処理中のPR番号。押した行そのものに進捗を出すために持つ（BRU13-017）。
  // 候補の行を押してから完了までは通信2往復（紐付け＋取り直し）あって数秒かかるため、
  // 何も出ないと固まったように見える。
  // 別のリポジトリに同じ番号のPRがあるので、リポジトリと番号の組（pullKey）で持つ（KAIZEN202612-013）
  const [linking, setLinking] = useState<string | null>(null);

  const [createTarget, setCreateTarget] = useState<{ branches: GithubBranch[]; defaultBranch: string; head?: string; repo: string } | null>(null);
  /** PR作成の準備（ブランチ取得＋このチケットのブランチ探し）の進捗。null なら準備していない */
  const [prep, setPrep] = useState<PrepState | null>(null);
  /** 準備の実行回。キャンセル・チケット切り替えのあとに返ってきた結果を捨てる目印 */
  const prepRunRef = useRef(0);
  /** マージ確認を開くために詳細を引いている最中のPR（番号と、行を見分ける pullKey） */
  const [preparingMerge, setPreparingMerge] = useState<{ number: number; key: string } | null>(null);
  /**
   * 準備中の二重実行よけ（BUG-05）。
   * state だけだと、同じレンダーのハンドラが2回走ったときに両方すり抜ける
   */
  const preparingMergeRef = useRef(false);
  /** マージ準備の実行回。キャンセルのあとに返ってきた結果を捨てる目印 */
  const mergeRunRef = useRef(0);
  /** マージ前にCIの完了を待っている間の表示（BRU17-007）。null なら待っていない */
  const [mergeWaitNote, setMergeWaitNote] = useState<string | null>(null);
  const [mergeTarget, setMergeTarget] = useState<GithubPull | null>(null);
  /**
   * 「他のPRとまとめてマージするか」の確認（BRU14-007）。
   * オープンなPRが他にもあるときだけ入る。target は押されたPR
   */
  const [mergePrompt, setMergePrompt] = useState<{ target: GithubPull; pulls: GithubPull[] } | null>(null);
  /** まとめてマージの対象。上のダイアログで「はい」を選んだときだけ入る */
  const [bulkTargets, setBulkTargets] = useState<GithubPull[] | null>(null);

  const pullLinks = useMemo(() => links.filter(l => l.kind === "pull"), [links]);
  /**
   * CI が始まらなかった（GitHub の無料の枠が尽きた）オープンなPRの番号（KAIZEN202612-106）。
   * 紐付けの行には CI の結果が無いので、オープンなPRだけ詳細を裏で引いて決める。
   * 読み直しの間は前の値のまま出しておく（帯がちらつかないように。BUG-02）
   */
  const [ciNotStarted, setCiNotStarted] = useState<number[]>([]);
  /** 詳細を引くオープンなPR。GitHub の呼び出しを増やしすぎないよう、先頭の数件だけ */
  const openPullKey = useMemo(() => pullLinks
    .filter(l => l.state !== "merged" && l.state !== "closed")
    .slice(0, CI_NOT_STARTED_PROBE_MAX)
    .map(l => `${l.repo ?? ""}#${l.number}`)
    .join(","), [pullLinks]);
  /** メインのリポジトリ。表が無い環境・読めなかったときは、サーバーが返したリポジトリ */
  const mainRepo = mainRepoOf(projectRepos)?.repoFullName || repo;
  const multiRepo = projectRepos.length > 1;
  /** PRを作るリポジトリ。選んでいなければ、このチケットで最後に作ったブランチのリポジトリ、無ければメイン */
  const pullRepo = useMemo(() => {
    if (createRepoSel) return createRepoSel;
    const registered = (r: string) => projectRepos.some(p => p.repoFullName.toLowerCase() === r.toLowerCase());
    const latest = [...ticketBranches]
      .filter(b => b.repo && registered(b.repo))
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id - a.id)[0];
    return latest?.repo || mainRepo;
  }, [createRepoSel, ticketBranches, projectRepos, mainRepo]);
  const canMergeHere = (apiPerms ?? access.perms)?.merge === "write"
    && !!ticketStatus && isPrLinkAlertStatus(ticketStatus);

  // サーバー側の検出は大文字に正規化されている。チケットの WBS 番号は
  // プロジェクトが決めた綴りのままなので、突き合わせる前に揃える
  const wbsKey = wbs ? wbs.toUpperCase() : "";

  // 候補は WBS 番号ごとにまとめて出す。「この番号のPRはどれか」を1回で選ばせる
  const candidateGroups = useMemo(() => {
    const m = new Map<string, TicketGithubLinkCandidate[]>();
    for (const c of linkCandidates) m.set(c.wbsKey, [...(m.get(c.wbsKey) ?? []), c]);
    return Array.from(m.entries());
  }, [linkCandidates]);

  const load = useCallback(async () => {
    try {
      // ブランチの紐付けも links と同じくDBだけで返るので、並べても待ち時間はほぼ増えない。
      // 紐付けが取れなくても関連PRの表示は成立するので、失敗しても空で続ける（BRU13-054）
      // 登録したリポジトリも DB だけで返る。読めなければメインの1本として扱う（今までと同じ表示）
      const [r, branchRes, repoList] = await Promise.all([
        fetchTicketLinks(projectId, ticketId),
        fetchTicketBranches(projectId, ticketId).catch(() => null),
        fetchProjectRepos(projectId).catch(() => [] as ProjectGithubRepo[]),
      ]);
      setProjectRepos(repoList);
      setLinks(r.links);
      setLinkCandidates(r.candidates ?? []);
      setLevel(r.level);
      if (r.perms) setApiPerms(r.perms);
      setRepo(r.repo);
      setTicketBranches(branchRes?.branches ?? []);
      if (branchRes?.defaultBranch) setDefaultBranch(branchRes.defaultBranch);
    } catch {
      // リポジトリ未紐付け・権限なしはセクションごと出さない。エラー表示はしない
      setLevel("none");
    } finally {
      setLoaded(true);
    }
  }, [projectId, ticketId]);

  // チケットを切り替えたときは、前のチケットの表示・確定状態をすべて捨ててから読み直す。
  // 残したままだと、前のチケットのPRが一瞬見えるうえ、下の「表示が確定した」合図が
  // 新しいチケットのIDを付けて即座に上がり、親のオーバーレイが待たずに外れてしまう。
  //
  // useEffect ではなくレンダー中に切り替えるのは、副作用だと1フレーム分だけ
  // 前のチケットの値のまま親へ通知が飛ぶため（React の「props に合わせて state を調整する」パターン。
  // この回のレンダー結果は破棄され、更新後の値で描き直されるので副作用は走らない）。
  // 紐付け操作後の load() は再取得だけなので、ここは通らない＝セクションが消えてチカつくこともない
  const shownKey = `${projectId}|${ticketId}`;
  const [loadedKey, setLoadedKey] = useState(shownKey);
  if (loadedKey !== shownKey) {
    setLoadedKey(shownKey);
    setLoaded(false);
    setLinks([]);
    setLinkCandidates([]);
    setLevel("none");
    setTicketBranches([]);
    setProjectRepos([]);
    setCiNotStarted([]);
    setCreateRepoSel("");
    setAvailable(null);
    setPicking(false);
    // マージの確認も前のチケットのPRを指しているので閉じる。
    // 残すと、別のチケットを開いた画面の上に前のPRのマージボタンが乗ったままになる
    setMergeTarget(null);
    setMergePrompt(null);
    setBulkTargets(null);
    // 準備中に別のチケットへ移ったら、その進捗は前のチケットのもの。閉じて結果も捨てる
    prepRunRef.current++;
    setPrep(null);
  }

  // 非同期の完了が「今開いているチケットのものか」を、effect の再実行に左右されずに判定する
  const currentKeyRef = useRef(shownKey);
  currentKeyRef.current = shownKey;

  useEffect(() => { void load(); }, [load]);

  // オープンなPRの CI が始まらなかったかを裏で確かめる（KAIZEN202612-106）。
  // 読めなかったPRは「始まらなかった」に数えない（案内を出さない＝今までと同じ表示）
  useEffect(() => {
    if (!openPullKey) { setCiNotStarted([]); return; }
    const key = currentKeyRef.current;
    let cancelled = false;
    const targets = openPullKey.split(",").map(s => {
      const at = s.lastIndexOf("#");
      return { repo: s.slice(0, at) || undefined, number: Number(s.slice(at + 1)) };
    });
    void Promise.all(targets.map(t =>
      fetchPull(projectId, t.number, t.repo)
        .then(r => ((r.pull.checkNotStarted ?? 0) > 0 ? t.number : null))
        .catch(() => null)))
      .then(found => {
        if (cancelled || currentKeyRef.current !== key) return;
        setCiNotStarted(found.filter((n): n is number => n != null));
      });
    return () => { cancelled = true; };
  }, [openPullKey, projectId]);

  // 親へ状態を上げる。オブジェクトを毎回作ると無限ループになるので、値が変わったときだけ通知する
  const onStateChangeRef = useRef(onStateChange);
  useEffect(() => { onStateChangeRef.current = onStateChange; }, [onStateChange]);
  useEffect(() => {
    onStateChangeRef.current?.({ ticketId, loaded, level, pullCount: pullLinks.length });
  }, [ticketId, loaded, level, pullLinks.length]);

  // 「PRを紐付ける」を押したときだけ走る。開いた時点では叩かない（BRU13-019）
  const openPicker = useCallback(async () => {
    setPicking(true);
    if (available) return;
    const key = currentKeyRef.current;
    try {
      // CI・レビューの状態はこの一覧では使わないので軽い方を叩く。
      // リポジトリが2本以上なら全リポジトリ分を引いて1つに並べる（KAIZEN202612-013）。
      // 1本だけ取れなかったときは、取れた分だけを出して知らせる
      let pulls: GithubPull[];
      if (multiRepo) {
        const results = await Promise.all(projectRepos.map(rp =>
          fetchPulls(projectId, { light: true, repo: rp.repoFullName })
            .then(r => r.pulls.map(p => ({ ...p, repo: rp.repoFullName })))
            .catch((e: unknown) => e)));
        if (currentKeyRef.current !== key) return; // 別チケットに切り替わっていたら捨てる
        const failed = results.filter(r => !Array.isArray(r));
        if (failed.length === results.length) throw failed[0];
        if (failed.length) toast(`${failed.length} 本のリポジトリのPRを取得できませんでした`, "error");
        pulls = results.filter((r): r is GithubPull[] => Array.isArray(r)).flat();
      } else {
        const r = await fetchPulls(projectId, { light: true });
        if (currentKeyRef.current !== key) return; // 別チケットに切り替わっていたら捨てる
        pulls = r.pulls.map(p => ({ ...p, repo: p.repo || r.repo }));
      }
      // WBSが一致するPRを先頭に持ってくる
      setAvailable(wbsKey
        ? [...pulls].sort((a, b) => Number(b.detectedWbs.includes(wbsKey)) - Number(a.detectedWbs.includes(wbsKey)))
        : pulls);
    } catch (e) {
      if (currentKeyRef.current !== key) return;
      toast(e instanceof GithubApiError ? e.message : "PRを取得できませんでした", "error");
      setPicking(false);
    }
  }, [available, projectId, wbsKey, toast, multiRepo, projectRepos]);

  // コピーできたことをその場で返す。行ごとに出し分けたいので対象のリンクIDを持つ
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const copiedTimer = useRef<number | null>(null);
  useEffect(() => () => { if (copiedTimer.current) window.clearTimeout(copiedTimer.current); }, []);

  const handleCopyUrl = async (id: number, url: string) => {
    if (!await copyText(url)) { toast("リンクをコピーできませんでした", "error"); return; }
    setCopiedId(id);
    if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
    copiedTimer.current = window.setTimeout(() => setCopiedId(null), 1600);
  };

  const handleLink = async (pull: GithubPull) => {
    const { number } = pull;
    setBusy(true);
    setLinking(pullKey(pull.repo, number));
    try {
      await linkTicket(projectId, ticketId, "pull", number, pull.repo || undefined);
      await load();
      setPicking(false);
      onLinked?.();
      toast(`#${number} を紐付けました`, "success");
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "紐付けに失敗しました", "error");
    } finally {
      setBusy(false);
      setLinking(null);
    }
  };

  // 大文字小文字違いで割れていた候補から1件を選ぶ。
  // 選ばれなかったPRの自動紐付けはサーバー側で外れ、この候補は二度と出てこない
  const handleChooseCandidate = async (c: TicketGithubLinkCandidate) => {
    const { number } = c;
    setBusy(true);
    setLinking(pullKey(c.repo, number));
    try {
      await resolveLinkCandidate(projectId, ticketId, number, c.repo);
      await load();
      onLinked?.();
      toast(`#${number} を紐付けました`, "success");
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "紐付けに失敗しました", "error");
    } finally {
      setBusy(false);
      setLinking(null);
    }
  };

  const handleUnlink = async (id: number) => {
    if (busyWhatRef.current) return;
    busyWhatRef.current = true;
    setBusyWhat(`unlink:${id}`);
    setBusy(true);
    try {
      await unlinkTicket(projectId, id);
      await load();
      onLinked?.();
    } catch (e) {
      toast(e instanceof GithubApiError ? e.message : "解除に失敗しました", "error");
    } finally {
      busyWhatRef.current = false;
      setBusyWhat(null);
      setBusy(false);
    }
  };

  /**
   * PR作成の準備。「PRを作成」を押してから、必要なものを取りにいく（BRU13-019）。
   *
   *  ・ブランチ一覧（必須）
   *  ・このチケットのWBS番号を含む、まだPRが無いブランチ（head を選択済みにするためだけ）
   *
   * 後者はブランチ全件の走査を伴って遅いので、以前はチケットを開いた時点で先回りしていたが、
   * それがチケットが開くまでの待ち時間そのものになっていた。押してから走らせ、進捗を出す。
   * 失敗しても作成そのものは続けられる（ブランチは作成画面で手で選べる）。
   *
   * 準備中に「キャンセル」やチケット切り替えがあったら、返ってきた結果は捨てる
   */
  const openCreate = async () => {
    if (prep) return;
    const run = ++prepRunRef.current;
    const alive = () => prepRunRef.current === run;
    // 選んだリポジトリに作る（KAIZEN202612-013）。1本だけならメインのまま、指定を送らない
    const target = multiRepo ? pullRepo : "";
    setPrep({ branches: "running", candidates: wbs ? "running" : "skipped" });

    const branchesP = fetchBranches(projectId, target || undefined).then(
      r => { if (alive()) setPrep(p => p && { ...p, branches: "done" }); return r; },
      e => { if (alive()) setPrep(p => p && { ...p, branches: "failed" }); throw e; },
    );

    // ticketId も渡す。Dev Ticket から作ったブランチは名前が自由なので、
    // WBS 番号を含まないものは wbs だけでは見つからない（BRU13-054）
    const headP: Promise<string | undefined> = wbs
      ? fetchPendingBranches(projectId, wbs, ticketId, target || undefined).then(
        r => {
          const upper = wbs.toUpperCase();
          // 紐付けで判明したブランチを優先する。名前に番号が入っていなくても選べるように
          const hit = (r.branches.find(b => b.ticketId === ticketId)
            ?? r.branches.find(b => b.name.toUpperCase().includes(upper)))?.name;
          if (alive()) setPrep(p => p && { ...p, candidates: hit ? "done" : "none" });
          return hit;
        },
        () => { if (alive()) setPrep(p => p && { ...p, candidates: "failed" }); return undefined; },
      )
      : Promise.resolve(undefined);

    try {
      const [r, head] = await Promise.all([branchesP, headP]);
      if (!alive()) return;
      if (!r.branches.length) { toast("ブランチを取得できませんでした", "error"); return; }
      setCreateTarget({ branches: r.branches, defaultBranch: r.defaultBranch || "main", head, repo: r.repo || target || repo });
    } catch (e) {
      if (!alive()) return;
      toast(e instanceof GithubApiError ? e.message : "ブランチを取得できませんでした", "error");
    } finally {
      if (alive()) setPrep(null);
    }
  };

  const cancelPrep = () => { prepRunRef.current++; setPrep(null); };

  /**
   * ブランチ作成（BRU13-054）。分岐元の選択肢が要るのでブランチ一覧だけ先に取る。
   * PR作成の準備と違い「このチケットのブランチ探し」は不要なので、待ち時間は1往復で済む。
   */
  const openCreateBranch = async () => {
    if (preparingBranch) return;
    const key = currentKeyRef.current;
    setPreparingBranch(true);
    try {
      // 最初はメインのリポジトリを開く。ダイアログでリポジトリを選び直すと、そのリポジトリのブランチを引き直す
      const r = await fetchBranches(projectId);
      if (currentKeyRef.current !== key) return;
      setBranchTarget({ branches: r.branches, defaultBranch: r.defaultBranch || defaultBranch || "main", repo: r.repo || mainRepo });
    } catch (e) {
      if (currentKeyRef.current !== key) return;
      toast(e instanceof GithubApiError ? e.message : "ブランチを取得できませんでした", "error");
    } finally {
      if (currentKeyRef.current === key) setPreparingBranch(false);
    }
  };

  // 作成したPRはこのチケットのものと分かっているので、その場で紐付ける。
  // 一覧の取り直し（PR一覧経由の自動検出）を待たせない
  const handleCreated = async (created: { number: number | null; url: string | null }, createdRepo?: string) => {
    if (created.number != null) {
      try {
        await linkTicket(projectId, ticketId, "pull", created.number, createdRepo || undefined);
      } catch {
        // 紐付けに失敗しても作成は済んでいる。取り直しで自動検出に拾わせる
      }
    }
    await load();
    onLinked?.();
    toast(created.number ? `#${created.number} を作成して紐付けました` : "プルリクエストを作成しました", "success");
  };

  /**
   * マージ確認を開く。
   *
   * マージ確認にはCI・レビュー・マージ可否が要る。紐付け行には無いので詳細を引く。
   * あわせてリポジトリのオープンなPR全件も引く（BRU14-007）。
   *
   * チケットから1件だけマージすると、他に溜まっているPRが見えないままマージ先が進み、
   * 次にマージする人がその分のコンフリクトを踏む。他にもPRがあるなら、
   * 何が溜まっているかを出して「まとめて入れるか／単体で入れるか」を先に選ばせる。
   *
   * 一覧は詳細と並行して引くので、待ち時間は重い方（一覧）だけで済む。
   * 一覧が取れなかった場合は、これまでどおり単体のマージ確認へそのまま進む
   * （溜まっているPRの案内が出ないだけで、マージそのものは行える）。
   */
  const openMerge = async (link: TicketGithubLink) => {
    if (preparingMergeRef.current) return;
    preparingMergeRef.current = true;
    const { number } = link;
    // その PR のリポジトリに対して行う（KAIZEN202612-013）。repo が空の行（SQL 未適用）はメイン
    const prRepo = link.repo || undefined;
    const tag = (p: GithubPull, r: string | undefined): GithubPull => ({ ...p, repo: p.repo || r || prRepo || repo });
    const key = currentKeyRef.current;
    const run = ++mergeRunRef.current;
    // 別チケットへの切り替え・キャンセルのあとに返ってきた結果は捨てる
    const alive = () => currentKeyRef.current === key && mergeRunRef.current === run;
    setPreparingMerge({ number, key: pullKey(link.repo, number) });
    try {
      let [detail, list] = await Promise.all([
        fetchPull(projectId, number, prRepo),
        fetchPulls(projectId, { repo: prRepo }).catch(() => null),
      ]);
      if (!alive()) return;

      // PRを作った直後・push した直後は、必須チェック（CI）が走っている間 GitHub が
      // blocked を返す。そのまま確認を開くと「マージできないPR」として除外され、
      // CIが終わってから押し直すと通る、という食い違いになる（BRU17-007）。
      // 押したPRがCI待ちで止まっているだけなら、終わるまで待ってから開く。
      if (isAwaitingChecks(detail.pull)) {
        const deadline = Date.now() + MERGE_CI_WAIT_MS;
        // CIが通ってから GitHub の mergeable_state が clean に変わるまで少し遅れるので、
        // 「CIは成功・まだ blocked」も数回までは待つ
        let settleLeft = MERGE_CI_SETTLE_POLLS;
        while (Date.now() < deadline) {
          const p = detail.pull;
          const waiting = isAwaitingChecks(p)
            || (p.mergeableState === "blocked" && p.checkState === "success" && settleLeft-- > 0);
          if (!waiting) break;
          setMergeWaitNote(p.checkState === "pending" && p.checkSummary ? p.checkSummary : "CIの開始待ち");
          await new Promise(r => setTimeout(r, MERGE_CI_POLL_MS));
          if (!alive()) return;
          detail = await fetchPull(projectId, number, prRepo);
          if (!alive()) return;
        }
        setMergeWaitNote(null);
        // 待っている間に他のPRの状態も変わっている（先にマージされた等）ので引き直す
        list = await fetchPulls(projectId, { repo: prRepo }).catch(() => list);
        if (!alive()) return;
      }

      // まとめてマージの相手は同じリポジトリのPRだけ（一覧はそのリポジトリのものを引いている）
      const target = tag(detail.pull, list?.repo);
      const others = (list?.pulls ?? []).filter(p => p.number !== number).map(p => tag(p, list?.repo));
      if (!others.length) { setMergeTarget(target); return; }
      // 押したPRは一覧側にも入っているが、そちらは可否やCIが省かれていることがある
      //（一覧が実データを引くのは上位15件だけ）。確実に揃っている詳細の方を使う
      setMergePrompt({ target, pulls: [target, ...others] });
    } catch (e) {
      if (!alive()) return;
      toast(e instanceof GithubApiError ? e.message : "PRの詳細を取得できませんでした", "error");
    } finally {
      // キャンセル済みなら、後始末はキャンセル側で済んでいる（押し直した次の回を巻き込まない）。
      // チケットを切り替えた場合も進捗は必ず消す。画面を塞ぐ幕が残ったままになるため
      if (mergeRunRef.current === run) {
        preparingMergeRef.current = false;
        setPreparingMerge(null);
        setMergeWaitNote(null);
      }
    }
  };

  /** マージ準備をやめる。CI待ちは最大3分画面を塞ぐので、途中で抜けられるようにする */
  const cancelMerge = () => {
    mergeRunRef.current++;
    preparingMergeRef.current = false;
    setPreparingMerge(null);
    setMergeWaitNote(null);
  };

  // onMerged は「GitHub 側のマージが終わった」合図。ダイアログの進捗を次の段
  //（この画面の取り直し）へ進めるために呼ぶ
  // reason は「失敗チェックのまま続ける理由」（層A / docs/deploy-verification-design.md）
  const handleMerge = async (method: GithubMergeMethod, onMerged: () => void, reason: string, sql?: MergeSqlOpts) => {
    if (!mergeTarget) return;
    await mergePull(projectId, mergeTarget.number, method, reason, projectSlug, mergeTarget.repo || undefined, sql);
    if (sql?.checkOnly) return;
    onMerged();
    // 完了の知らせはダイアログが全画面で出す（MergeCelebration）。ここでトーストは重ねない
    await load();
    onLinked?.();
  };

  const setWaived = async (waived: boolean) => {
    if (busyWhatRef.current) return;
    busyWhatRef.current = true;
    setBusyWhat("waive");
    setBusy(true);
    try {
      if (isSupabaseEnabled) {
        const { error } = await supabase!.from("sprint_tickets").update({ pr_link_waived: waived }).eq("id", ticketId);
        // 列が無い（マイグレーション未適用）ときに黙って効かないと原因が分からない
        if (error) { toast("設定を保存できませんでした", "error"); return; }
      }
      onWaiveChange?.(waived);
      onLinked?.();
    } finally {
      busyWhatRef.current = false;
      setBusyWhat(null);
      setBusy(false);
    }
  };

  // サーバーが「権限が無い／リポジトリ未紐付け」と答えたらセクションごと出さない
  if (loaded && level === "none") return null;
  // まだ取得中で、出す見込みも無いなら何も置かない。
  // 見込みの判定に access を使うのは、枠を出してから消すのを避けるため（BRU13-023）
  if (!loaded && !mayHaveSection) return null;

  // 「リリース待ち以降なのにPRが無い」なら、開くたびに紐付けを促す。
  // PRを1件でも紐付けるか「PR不要」にすれば消える。
  // 取得前は「PRが無い」と断定できないので出さない（赤枠を出してから引っ込めない）
  const showGuide = loaded && pullLinks.length === 0 && !prLinkWaived
    && !!ticketStatus && isPrLinkAlertStatus(ticketStatus);

  // ヘッダーのボタンの出し分け。取得前は事前に分かっている権限で決める。
  // ここが後から変わるとボタンが増減してヘッダーの見た目が動くため、
  // 取得後もサーバーの答え（perms）に静かに引き継がれるようにしてある
  const shownPerms = apiPerms ?? access.perms ?? NO_GITHUB_PERMS;
  const canCreateBranch = shownPerms.branch === "write";
  const canCreatePull = shownPerms.pull === "write";
  const canEditLinks = shownPerms.merge === "write";

  return (
    <div style={{
      background: "#FFF",
      border: `1px solid ${showGuide ? "rgba(220,38,38,0.35)" : "rgba(26,23,20,0.08)"}`,
      borderRadius: 12,
      padding: "14px 16px",
      boxShadow: showGuide ? "0 0 0 3px rgba(220,38,38,0.08)" : "none",
    }}>
      {/* spin は各画面で個別に定義されているので、ここでも名前をぶつけないよう接頭辞を付けて持つ */}
      <style>{"@keyframes tpr-spin { to { transform: rotate(360deg); } }"}</style>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <Github style={{ width: 13, height: 13, color: BLACK }} />
          <p style={{ fontSize: 11, fontWeight: 700, color: "#1A1714" }}>関連PR</p>
        </div>
        {/* 取得が終わるまでは押させない。repo が未取得のままダイアログを開かせないため */}
        {(canCreateBranch || canCreatePull || canEditLinks) && (
          <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" as const, justifyContent: "flex-end", opacity: loaded ? 1 : 0.5 }}>
            {canCreateBranch && (
              <button onClick={() => void openCreateBranch()} disabled={!loaded || busy || preparingBranch}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: BLACK, cursor: !loaded || busy || preparingBranch ? "default" : "pointer" }}>
                <GitBranch style={{ width: 11, height: 11 }} />
                ブランチを作成{preparingBranch && <BtnSpinner inFlex />}
              </button>
            )}
            {/* PRを作るリポジトリ（KAIZEN202612-013）。登録が2本以上のときだけ出す */}
            {canCreatePull && multiRepo && (
              <RepoSelect repos={projectRepos} value={pullRepo} onChange={setCreateRepoSel}
                disabled={!loaded || busy || !!prep}
                style={{ padding: "3px 6px", fontSize: 11, borderRadius: 7, maxWidth: 200 }} />
            )}
            {canCreatePull && (
              <button onClick={() => void openCreate()} disabled={!loaded || busy || !!prep}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", background: prep ? "#9CA3AF" : BLACK, color: "#FFF", cursor: !loaded || busy || prep ? "default" : "pointer" }}>
                <GitPullRequest style={{ width: 11, height: 11 }} />
                PRを作成{prep && <BtnSpinner inFlex />}
              </button>
            )}
            {canEditLinks && (
              <button onClick={() => void openPicker()} disabled={!loaded || busy}
                style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px", fontSize: 11, fontWeight: 600, borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: BLACK, cursor: !loaded || busy ? "default" : "pointer" }}>
                <Plus style={{ width: 11, height: 11 }} />PRを紐付ける
              </button>
            )}
          </div>
        )}
      </div>

      {/*
        取得が終わるまでの本文（BRU13-023）。
        チケット詳細の初回オーバーレイはこのセクションを待たなくなったので、
        待っているのはここだけになる。

        高さは「PR1行ぶん」に合わせてある。0にすると、出揃った瞬間に
        下のレビューフロー・添付ファイルが押し下げられて見える
      */}
      {!loaded && (
        <div style={{ display: "flex", alignItems: "center", gap: 7, minHeight: 34 }}>
          <Loader2 style={{ width: 12, height: 12, color: "#0284C7", animation: "tpr-spin 1s linear infinite" }} />
          <span style={{ fontSize: 11, color: "#8A837B" }}>関連PRを読み込んでいます</span>
        </div>
      )}

      {showGuide && (
        <div style={{ background: "#FEF2F2", border: "1px solid rgba(220,38,38,0.25)", borderRadius: 9, padding: "10px 12px", marginBottom: 10 }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#B91C1C", lineHeight: 1.7 }}>
            {guide
              ? "リリースノートに追加しました。対応内容のプルリクエストを紐付けてください。"
              : "このチケットにはプルリクエストが紐付いていません。"}
          </p>
          <p style={{ fontSize: 11, color: "#B91C1C", lineHeight: 1.7, marginTop: 3 }}>
            紐付けるまで、チケット一覧・スプリント一覧でこのチケットの行が赤く表示されます。
            プルリクエストが発生しないチケットは、下の「プルリクエスト不要」で外せます。
          </p>
        </div>
      )}

      {/*
        大文字小文字だけが違うブランチのPRが複数あって、自動では決められなかったもの。
        機械が勝手に選ぶと関係の無いPRが混ざるので、ここで人に選ばせる
      */}
      {candidateGroups.map(([key, group]) => (
        <div key={key} style={{ border: "1px solid rgba(217,119,6,0.30)", background: "#FFFBEB", borderRadius: 9, padding: "10px 12px", marginBottom: 10 }}>
          <p style={{ fontSize: 12, fontWeight: 700, color: "#B45309", lineHeight: 1.7 }}>
            {key} のプルリクエストが複数見つかりました。どれを紐付けますか？
          </p>
          <p style={{ fontSize: 11, color: "#B45309", lineHeight: 1.7, marginTop: 3, marginBottom: 8 }}>
            大文字小文字だけが違う書き方（{Array.from(new Set(group.map(c => c.spelling).filter(Boolean))).join(" / ")}）
            が混ざっているため、自動では紐付けていません。選ばなかったPRは紐付きません。
          </p>
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
            {group.map(c => {
              const already = links.some(l => l.kind === c.kind && l.number === c.number && sameRepo(l.repo, c.repo));
              const linkingThis = linking === pullKey(c.repo, c.number);
              return (
                <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" as const, background: "#FFF", border: "1px solid rgba(26,23,20,0.07)", borderRadius: 8, padding: "8px 10px" }}>
                  {multiRepo && <RepoChip repo={c.repo} repos={projectRepos} />}
                  <span style={{ fontSize: 11, fontWeight: 700, color: "#8A837B", fontFamily: "var(--font-mono)", flexShrink: 0 }}>#{c.number}</span>
                  <a href={c.url ?? undefined} target="_blank" rel="noopener noreferrer"
                    style={{ flex: 1, minWidth: 140, fontSize: 12, fontWeight: 600, color: "#1A1714", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                    {c.title ?? `#${c.number}`}
                  </a>
                  {c.spelling && (
                    <span style={{ fontSize: 10, fontWeight: 700, color: "#B45309", fontFamily: "var(--font-mono)", flexShrink: 0 }}>{c.spelling}</span>
                  )}
                  <span style={{ fontSize: 10, color: "#A09790", flexShrink: 0 }}>
                    {c.state === "merged" ? "マージ済み" : c.state === "closed" ? "クローズ" : "オープン"}
                  </span>
                  {already && <span style={{ fontSize: 10, color: "#A09790", flexShrink: 0 }}>紐付け済み</span>}
                  {canEditLinks && (
                    <button onClick={() => handleChooseCandidate(c)} disabled={busy}
                      style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "5px 12px", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", background: busy ? "#9CA3AF" : BLACK, color: "#FFF", cursor: busy ? "default" : "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
                      これを紐付ける{linkingThis && <BtnSpinner inFlex />}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      ))}

      {/*
        このチケットのブランチ（BRU13-054）。
        ブランチ名は自由に決められるので、名前を見ても何のブランチか分からないことがある。
        「Dev Ticket から作った＝このチケットのもの」という事実をここに出しておくと、
        PRを作るときにどれを選べばよいかが一目で分かる
      */}
      {loaded && ticketBranches.length > 0 && (
        <div style={{ marginBottom: 10 }}>
          <p style={{ fontSize: 10, fontWeight: 700, color: "#8A837B", marginBottom: 5, letterSpacing: "0.04em" }}>
            このチケットのブランチ
          </p>
          <div style={{ display: "flex", flexDirection: "column" as const, gap: 5 }}>
            {ticketBranches.map(b => (
              <div key={b.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 10px", background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.06)", borderRadius: 8, flexWrap: "wrap" as const }}>
                <GitBranch style={{ width: 11, height: 11, color: "#6B6458", flexShrink: 0 }} />
                {multiRepo && <RepoChip repo={b.repo} repos={projectRepos} />}
                <a href={(b.repo || repo) ? `https://github.com/${b.repo || repo}/tree/${b.branchName.split("/").map(encodeURIComponent).join("/")}` : undefined}
                  target="_blank" rel="noopener noreferrer"
                  style={{ flex: 1, minWidth: 120, fontSize: 12, fontWeight: 600, color: "#1A1714", fontFamily: "var(--font-mono)", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                  {b.branchName}
                </a>
                {b.baseBranch && (
                  <span style={{ fontSize: 10, color: "#A09790", flexShrink: 0, fontFamily: "var(--font-mono)" }}>
                    {b.baseBranch} から
                  </span>
                )}
                {/* copiedId はPRの紐付けIDと共用なので、ブランチ側は符号を反転させて衝突を避ける */}
                <button onClick={() => void handleCopyUrl(-b.id, b.branchName)} title="ブランチ名をコピー"
                  style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "3px 8px", fontSize: 10, fontWeight: 700, borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: copiedId === -b.id ? "#059669" : BLACK, cursor: "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
                  {copiedId === -b.id
                    ? <><Check style={{ width: 10, height: 10 }} />コピーしました</>
                    : <><Copy style={{ width: 10, height: 10 }} />ブランチ名</>}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* GitHub の無料の枠が尽きて CI が始まらなかったオープンなPRがあるときの案内（KAIZEN202612-106） */}
      {loaded && ciNotStarted.length > 0 && (
        <div style={{ marginBottom: 8 }}>
          <CiNotStartedNotice numbers={ciNotStarted} />
        </div>
      )}

      {!loaded ? null : pullLinks.length === 0 && links.length === 0 ? (
        <p style={{ fontSize: 11, color: "#B0A9A4" }}>紐付いたPRはありません。</p>
      ) : (
        <div style={{ display: "flex", flexDirection: "column" as const, gap: 6 }}>
          {links.map(l => {
            const mergeable = canMergeHere && l.kind === "pull" && l.state !== "merged" && l.state !== "closed";
            return (
              <div key={l.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "7px 10px", background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.06)", borderRadius: 8, flexWrap: "wrap" as const }}>
                <span style={{ fontSize: 12, color: l.state === "merged" ? "#7C3AED" : l.state === "closed" ? "#DC2626" : "#059669", flexShrink: 0 }}>
                  {l.state === "merged" ? "✔" : l.state === "closed" ? "✕" : "●"}
                </span>
                {/* どのリポジトリのPRか（例「フロント #12」）。登録が2本以上のときだけ付ける（KAIZEN202612-013） */}
                {multiRepo && <RepoChip repo={l.repo || mainRepo} repos={projectRepos} />}
                <span style={{ fontSize: 11, fontWeight: 700, color: "#8A837B", fontFamily: "var(--font-mono)", flexShrink: 0 }}>#{l.number}</span>
                <a href={l.url ?? undefined} target="_blank" rel="noopener noreferrer"
                  style={{ flex: 1, minWidth: 120, fontSize: 12, fontWeight: 600, color: "#1A1714", textDecoration: "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>
                  {l.title ?? `#${l.number}`}
                </a>
                <span style={{ fontSize: 10, color: "#A09790", flexShrink: 0 }}>
                  {l.state === "merged" ? "マージ済み" : l.state === "closed" ? "クローズ" : "オープン"}
                </span>
                {l.autoLinked && l.autoReason && (
                  <span style={{ fontSize: 10, color: "#0284C7", flexShrink: 0 }} title="自動検出">
                    自動検出（{l.autoReason}）
                  </span>
                )}
                {/* レビュー依頼やチャットへ貼るため、PRのURLをここからコピーできるようにする */}
                {l.url && (
                  <button onClick={() => void handleCopyUrl(l.id, l.url!)} title="PRのリンクをコピー"
                    style={{ display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 8px", fontSize: 10, fontWeight: 700, borderRadius: 7, border: "1px solid rgba(26,23,20,0.14)", background: "#FFF", color: copiedId === l.id ? "#059669" : BLACK, cursor: "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
                    {copiedId === l.id
                      ? <><Check style={{ width: 11, height: 11 }} />コピーしました</>
                      : <><Copy style={{ width: 11, height: 11 }} />リンクをコピー</>}
                  </button>
                )}
                {/* マージはリリース待ち以降だけ。レビュー前に誤って入れられないようにする */}
                {mergeable && preparingMerge?.key === pullKey(l.repo, l.number) && mergeWaitNote && (
                  <span style={{ fontSize: 10, color: "#8A837B", flexShrink: 0 }}>CI完了待ち（{mergeWaitNote}）</span>
                )}
                {mergeable && (
                  <button onClick={() => openMerge(l)} disabled={busy || preparingMerge !== null}
                    style={{ padding: "4px 12px", fontSize: 11, fontWeight: 700, borderRadius: 7, border: "none", background: busy || preparingMerge !== null ? "#9CA3AF" : BLACK, color: "#FFF", cursor: busy || preparingMerge !== null ? "default" : "pointer", whiteSpace: "nowrap" as const, flexShrink: 0 }}>
                    {/* 詳細に加えてオープンなPR全件も引くので数秒かかる。
                        CI を待っているときは、何を待っているのかをボタンの左に出す（BRU14-007） */}
                    マージする{preparingMerge?.key === pullKey(l.repo, l.number) && <BtnSpinner />}
                  </button>
                )}
                {canEditLinks && (
                  <button onClick={() => handleUnlink(l.id)} disabled={busy} title="紐付けを解除"
                    style={{ width: 20, height: 20, display: "flex", alignItems: "center", justifyContent: "center", background: "transparent", border: "none", cursor: busy ? "default" : "pointer", color: "#B0A9A4", flexShrink: 0 }}>
                    {busyWhat === `unlink:${l.id}` ? <BtnSpinner size={11} inFlex /> : <X style={{ width: 11, height: 11 }} />}
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}

      {/* PRが発生しないチケットの逃げ道。未紐付けアラートだけを畳む。
          PR が要らないと着手前から分かることがあるので、ステータスに関係なく出す（BRU21-003）。
          取得前は「PRが無い」と断定できないので出さない（出してから引っ込めない） */}
      {canEditLinks && loaded && pullLinks.length === 0 && (
        <label style={{ display: "inline-flex", alignItems: "center", gap: 7, marginTop: 10, cursor: busy ? "default" : "pointer" }}>
          <input type="checkbox" checked={!!prLinkWaived} disabled={busy}
            onChange={e => void setWaived(e.target.checked)} />
          <span style={{ fontSize: 11, color: "#6B6458" }}>
            このチケットはプルリクエスト不要（未紐付けのアラートを出さない）
          </span>
          {busyWhat === "waive" && <span data-saving="pr-waived" style={{ fontSize: 11, color: "#6B6458" }}><InlineLoading label="保存しています" size={11} /></span>}
        </label>
      )}

      {/*
        チケット詳細パネルはスライドインのアニメーションで transform が乗るため、
        その内側に置いた position:fixed のダイアログはパネル基準に閉じ込められることがある。
        オーバーレイは body 直下に出す
      */}
      {/*
        マージを押してから確認が開くまで（詳細＋オープンなPR全件の取得、CI待ち）。
        ボタンの文言だけだと処理中なのか分かりにくいので、GitHubタブの更新と同じ大きなリングを出す
      */}
      {preparingMerge !== null && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <MergePrepDialog number={preparingMerge.number} waitNote={mergeWaitNote} onCancel={cancelMerge} />
        </div>, modalRoot)}

      {/* 紐付け候補の選択（BRU20-006）。以前は枠の一番下に一覧を出していて、押しても変化が見えなかった */}
      {picking && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <LinkPullDialog
            pulls={available}
            wbsKey={wbsKey}
            repos={projectRepos}
            isLinked={p => links.some(l => l.kind === "pull" && l.number === p.number && sameRepo(l.repo, p.repo))}
            linking={linking}
            busy={busy}
            onLink={p => void handleLink(p)}
            onClose={() => setPicking(false)}
          />
        </div>, modalRoot)}

      {prep && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <CreatePullPrepDialog state={prep} onCancel={cancelPrep} />
        </div>, modalRoot)}

      {branchTarget && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <CreateBranchDialog
            projectId={projectId}
            repo={branchTarget.repo}
            repos={projectRepos}
            branches={branchTarget.branches}
            defaultBranch={branchTarget.defaultBranch}
            // 初期値はこれまでの運用どおり「プロジェクト識別子/WBS番号」。書き換え自由
            initialName={suggestBranchName(projectSlug, wbs)}
            ticketId={ticketId}
            ticketWbs={wbs}
            onClose={() => setBranchTarget(null)}
            onCreated={async created => {
              toast(`ブランチ「${created.name}」を作成しました`, "success");
              await load();
            }}
          />
        </div>, modalRoot)}

      {createTarget && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <CreatePullDialog
            projectId={projectId}
            projectSlug={projectSlug ?? ""}
            repo={createTarget.repo}
            branches={createTarget.branches}
            defaultBranch={createTarget.defaultBranch}
            initialHead={createTarget.head}
            ticketWbs={wbs}
            onClose={() => setCreateTarget(null)}
            onCreated={created => handleCreated(created, multiRepo ? createTarget.repo : undefined)}
          />
        </div>, modalRoot)}

      {/* 他にもオープンなPRがあったときだけ挟まる確認（BRU14-007）。
          ここで「まとめて／単体」を選び終えてから、実際のマージ確認へ進む */}
      {mergePrompt && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <BulkMergePromptDialog
            target={mergePrompt.target}
            pulls={mergePrompt.pulls}
            repo={mergePrompt.target.repo || repo}
            onClose={() => setMergePrompt(null)}
            onSingle={() => { setMergeTarget(mergePrompt.target); setMergePrompt(null); }}
            onProceed={targets => {
              // 1件しか残らず、それが押したPRそのものなら、まとめてマージを名乗る意味がない。
              // 詳細まで揃っている単体のマージ確認へ回す
              if (targets.length === 1 && targets[0].number === mergePrompt.target.number) {
                setMergeTarget(mergePrompt.target);
              } else {
                setBulkTargets(targets);
              }
              setMergePrompt(null);
            }}
            onReview={() => {
              setMergePrompt(null);
              // 経路はスラッグでもIDでも引き当てられる（findProjectBySlug）
              navigate(`/${projectSlug || projectId}/github`);
            }}
          />
        </div>, modalRoot)}

      {bulkTargets && bulkTargets.length > 0 && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <BulkMergeDialog
            projectId={projectId}
            pulls={bulkTargets}
            repo={bulkTargets[0].repo || repo}
            actorName={userName}
            onClose={() => setBulkTargets(null)}
            onPrecheck={numbers => precheckMerge(projectId, numbers, bulkTargets[0].repo || undefined)}
            onMerge={(numbers, method, reason, runId, sql) =>
              mergePullsBulk(projectId, numbers, method, reason, projectSlug, runId, bulkTargets[0].repo || undefined, sql)}
            onDone={async () => {
              await load();
              onLinked?.();
            }}
          />
        </div>, modalRoot)}

      {mergeTarget && createPortal(
        <div style={{ position: "relative", zIndex: 340 }}>
          <MergeConfirmDialog
            projectId={projectId}
            pull={mergeTarget}
            repo={mergeTarget.repo || repo}
            actorName={userName}
            onClose={() => setMergeTarget(null)}
            onPrecheck={n => precheckMerge(projectId, [n], mergeTarget.repo || undefined)}
            onMerge={handleMerge}
          />
        </div>, modalRoot)}
    </div>
  );
}
