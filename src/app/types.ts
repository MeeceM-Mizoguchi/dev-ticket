export type Page = "login" | "dashboard" | "projects" | "clients" | "members" | "sprint" | "permissions" | "roles" | "my-actions" | "requests" | "release-notes" | "organization" | "announcement-settings" | "reports";

export interface AnnouncementItem {
  imageUrl: string;
  description: string;
}

export interface Announcement {
  id: string;
  orgId: string;
  title: string;
  items: AnnouncementItem[];
  isActive: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface Organization {
  id: string;
  name: string;
  createdAt: string;
  representativeName?: string;
  contactName?: string;
  phone?: string;
  websiteUrl?: string;
  address?: string;
  industry?: string;
  description?: string;
  isSystemAdmin?: boolean;   // システム管理会社(Meece)フラグ
}
export type ActionMemoCategory = "todo" | "review" | "test" | "memo";
export interface ActionMemo {
  id: string;
  userName: string;
  title: string;
  content: string;
  category: ActionMemoCategory;
  sourceNotificationId: string | null;
  ticketId: string | null;
  ticketWbs: string;
  ticketTitle: string;
  projectSlug: string;
  projectId: string;
  sprintId: string;
  isDone: boolean;
  createdAt: string;
  updatedAt: string;
}
export type PermissionType = "none" | "view" | "edit" | "admin";
export type Role = string;
export interface RoleDefinition {
  id: number;
  name: string;
  label: string;
  base_permissions: UserPermissions;
  organization_id?: string | null;
  organizationId?: string | null;
}
export type ProjectStatus = "planning" | "in-progress" | "completed" | "on-hold";
// implemented … 実装完了（本番でない親のブランチに入ったとき自動で付く。入ったブランチ名は implementedBranch）
// paused … 実装中断（コメントあり）（AI が質問して止まったときなど）。KAIZEN202612-091
// verifying … 受入待ち（マージは済んだが、受入条件の確認だけが残っている。まだクローズしていない）。KAIZEN202612-093 の「動作確認待ち」を
//             KAIZEN202612-094 で「受入待ち」に呼び直した。反映された環境の名前は acceptEnv（「受入待ち(dev)」のように出す）
export type TicketStatus = "todo" | "in-progress" | "implemented" | "paused" | "in-review" | "review-done" | "stg-test" | "uat" | "verifying" | "done" | "closed" | "waiting-release" | "released" | "on-hold" | "withdrawn";
export type Priority = "low" | "medium" | "high";
export type MemberStatus = "active" | "inactive" | "invited";
export type NotificationType = "mention" | "assign" | "review_request" | "review_withdrawn" | "revision_request" | "review_approved" | "status" | "comment";

export interface AppNotification {
  id: string;
  userName: string;
  type: NotificationType;
  title: string;
  body: string;
  ticketId: string | null;
  ticketWbs: string;
  ticketTitle: string;
  projectSlug: string;
  mentionContext: string;
  isRead: boolean;
  createdAt: string;
}
export type SprintStatus = "planning" | "active" | "completed" | "delayed";
export type SprintView = "list" | "board" | "gantt" | "branches";
export type SortCol = "wbs" | "title" | "description" | "status" | "priority" | "assignee" | "startDate" | "dueDate" | "estimatedHours" | "progress" | "category";

export interface TicketCategory {
  id: string;
  projectId: string;
  name: string;
}

export interface SprintTicket {
  id: string; wbs: string; title: string; status: TicketStatus;
  priority: Priority; assignee: string; startDate: string; dueDate: string;
  estimatedHours: number; progress: number;
  description?: string; reviewerName?: string; reviewRound?: number;
  images?: string[]; categoryId?: string | null;
  createdBy?: string; createdAt?: string;
  // 子チケットの親ID。null = 親チケット、文字列 = 子チケット。現在は1階層のみ。将来的に孫チケット対応を実装予定。
  parentId?: string | null;
  // 実績モニタ用マイルストーンタイムスタンプ
  startedAt?: string | null;
  reviewRequestedAt?: string | null;
  reviewApprovedAt?: string | null;
  stgCompletedAt?: string | null;
  uatCompletedAt?: string | null;
  releasedAt?: string | null;
  // クローズ日時。mapSprintTicket が closed_at から詰めている（完了とみなす日時は closedAt || releasedAt）
  closedAt?: string | null;
  // リリースノート用フィールド
  releaseDate?: string | null;
  isReleaseDateUndecided?: boolean;
  // 対応完了時の手動工数入力
  actualWorkHours?: number | null;
  // 動作確認チェック
  isOperationVerified?: boolean;
  // クローズ後に動作確認するか（KAIZEN202612-017）。true でクローズ済み・未確認なら「動作確認待ち」を出す。null は未決定（過去のチケット）
  operationCheckRequired?: boolean | null;
  // AI が API で進行中にした時刻（KAIZEN202612-019）。進行中から変わると DB のトリガーが消す。入っていて進行中なら「AI実装中」を出す
  aiImplementingSince?: string | null;
  // 実装完了のときに入ったブランチ名（KAIZEN202612-091）。「実装完了 (dev)」のように出す。実装完了から変わると DB のトリガーが消す
  implementedBranch?: string | null;
  // 受入待ち（verifying）のときの、反映された環境の名前（KAIZEN202612-094）。空は環境が分からない受入待ち。受入待ちから変わると DB のトリガーが消す
  acceptEnv?: string | null;
  // KAIZEN202612-095 クローズの条件（何をしたらクローズか）。受入待ちの OK ボタンの名前を決める。親チケットだけ
  closeCondition?: string | null;
  // KAIZEN202612-095 最後のブランチ（本番に出るブランチ）にマージした日時。受入待ちでもリリースノートに出す目印
  lastMergedAt?: string | null;
  // PR未紐付けアラートを出さない（PR不要と人が確定したチケット）。
  // アラート自体は「リリース待ち以降 かつ 関連PR0件」から導出するので、この値は抑止だけを担う
  prLinkWaived?: boolean;
  // リリース不要（作業のみ）。付けた時点でクローズにし、リリースノートに出さない（KAIZEN2611-006）。
  // PR不要は兼ねない（PR未紐付けのアラートは prLinkWaived だけで判定する）
  releaseNotRequired?: boolean;
  // チケットプレフィックス（最大3つ）
  prefixes?: string[];
  // 開発規模。工数(時間)とは別軸の「難易度・広がり」。レコメンドの特徴量に使う。
  devScale?: DevScale | null;
}

// ── ENHA2-034 スキル＆担当者レコメンドAI ──
// スキルは「レイヤー(固定6種) → その配下にスキル名＋レベル1〜4」の2階層。
export type SkillLayer = "frontend" | "backend" | "infra" | "design" | "qa" | "other";
// レベルは所要時間・難易度ベースで定義する（既存チケットの工数と直結させ、実績から自動判定するため）。
//   1: 簡単なものであればできる（15分〜30分）
//   2: 少し難しいものならできる（1時間〜3時間）
//   3: 普通（バックエンドも考慮したI/Fまでできる）
//   4: リーダークラス（ほぼなんでもできる）
export type SkillLevel = 1 | 2 | 3 | 4;
export type DevScale = "S" | "M" | "L" | "XL";

export interface Skill {
  id: string;
  organizationId: string;
  layer: SkillLayer;
  name: string;
  keywords: string[];   // チケット文章からこのスキルを自動検出するための手がかり
  sortOrder: number;
}

// レベル判定の根拠。人が納得して確認・修正できるように保持する。
export interface SkillEvidence {
  doneCount?: number;       // そのスキルの完了チケット数
  avgHours?: number;        // 平均実績工数
  maxHours?: number;        // 安定してこなせた最大工数帯
  reviewCount?: number;     // 他人のチケットをレビュー・承認した回数（Lv4判定の決め手）
  onTimeRate?: number;      // 納期遵守率
}

export interface MemberSkill {
  profileId: string;
  skillId: string;
  level: SkillLevel;
  source: "auto" | "manual";  // auto=①スキル分析が判定 / manual=人が設定（①は上書きしない）
  evidence: SkillEvidence;
  updatedAt: string;
}

export interface TicketRequiredSkill {
  ticketId: string;
  skillId: string;
  importance: 1 | 2 | 3;  // 3=必須 / 2=推奨 / 1=あれば尚可
}

// ── BRU9-041 スキル更新の履歴・復元 ──
// 差分ログ方式。変更があった行だけを1件1行で残し、任意時点の状態を再構成できるようにする。
//   seed    = 履歴機能の導入時点（再構成の床）
//   auto    = 夜間バッチ ①スキル分析
//   manual  = 人がスキル編集モーダルで保存した
//   restore = 過去の時点へ戻した
export type SkillUpdateKind = "seed" | "auto" | "manual" | "restore";
export type SkillChangeType = "added" | "level_changed" | "removed" | "source_changed";

export interface SkillUpdateRunSummary {
  added?: number; updated?: number; removed?: number; changed?: number;
  members?: number; skillDeleted?: string; note?: string;
}

export interface SkillUpdateRun {
  id: string;
  organizationId: string;
  kind: SkillUpdateKind;
  actorProfileId: string | null;   // manual/restore は操作者。auto/seed は null
  targetProfileId: string | null;  // 特定メンバーだけを対象にした run
  restoredFromAt: string | null;   // restore のとき、どの時点に戻したか
  summary: SkillUpdateRunSummary;
  createdAt: string;
}

export interface MemberSkillChange {
  id: number;
  runId: string;
  organizationId: string;
  profileId: string;
  skillId: string;
  changeType: SkillChangeType;
  oldLevel: number | null;
  newLevel: number | null;
  oldSource: string | null;
  newSource: string | null;
  evidence: SkillEvidence;
  changedAt: string;
}

/**
 * 夜間バッチ1回分の実行ログ（メンバー画面の「学習ログ」タブ）。
 *
 *   completed … ①スキル分析も②モデル学習も走りきった
 *   failed    … どちらかが落ちた（summary にエラー内容）
 *   not_run   … 学習条件を満たさず②が実行されなかった（summary に理由）
 *   missing   … その日の記録自体が無い＝バッチが起動しなかった。
 *               DBには行が無いので画面側で日付の穴を検出して合成する。
 */
export type MlBatchResult = "completed" | "failed" | "not_run" | "missing";
export type MlBatchTrigger = "daily" | "deploy" | "manual";

/**
 * BRU10-062 メンバー個別の実行結果。
 *   updated   … このメンバーのスキルが変わった
 *   unchanged … 対象だったが判定結果が前回と同じ（＝変更履歴には残らない）
 *   excluded  … 対象外（スキル自動更新OFF など）
 */
export type MlBatchMemberStatus = "updated" | "unchanged" | "excluded";

export interface MlBatchMemberChange {
  skill: string;
  changeType: SkillChangeType;
  oldLevel: number | null;
  newLevel: number | null;
}

export interface MlBatchMemberRun {
  status: MlBatchMemberStatus;
  changedCount: number;
  evaluatedSkills: number;
  matchedTickets: number;
  protectedSkills: number;
  reason: string | null;
  changes: MlBatchMemberChange[];
}

export interface MlBatchRun {
  id: string;
  organizationId: string;
  batchId: string;
  trigger: MlBatchTrigger;
  startedAt: string;
  finishedAt: string | null;
  result: MlBatchResult;
  summary: string;
  detail: Record<string, unknown>;
  skillRunId: string | null;
  /**
   * そのメンバーがこの実行でどう扱われたか。
   * メンバー個別に開いたときだけ入る（組織全体の一覧では null）。
   * 記録が始まる前の日や、組織ごとスキップした晩も null になる。
   */
  member?: MlBatchMemberRun | null;
}

/** 復元プレビュー（restore_member_skills の dry run）の1行 */
export interface SkillRestoreChange {
  skillId: string;
  changeType: SkillChangeType;
  oldLevel: number | null;
  newLevel: number | null;
}

// 担当者レコメンドの1候補
export interface AssigneeRecommendation {
  profileId: string;
  name: string;
  score: number;          // 0〜1
  reasons: string[];      // 「この領域12件完了・平均2.1h」など、なぜ推されたかの説明
  skillMatch: number;     // 必要スキルの充足度 0〜1
  workload: number;       // 現在の進行中チケット数（モデル特徴量互換のため維持）
  activeCount: number;    // 稼働中の担当数（未着手〜作業途中。クローズ/完了/保留/取下は除く）。推奨判定と表示に使う
  source: "model" | "baseline";  // 学習済みモデル / ルールベース（モデル未成熟時のフォールバック）
}

// handover = 担当の引継ぎ。誰から誰へ・元担当の実績・理由をタイムラインに残す
// （通知は既読で消えるので、あとから追える履歴はコメント側にしか残らない）
export type CommentType = "comment" | "review_request" | "review_withdrawn" | "revision_request" | "review_approved" | "status_change" | "handover";

export interface TicketComment {
  id: string; ticketId: string; userName: string; content: string;
  ticketStatus: TicketStatus; images: string[]; createdAt: string;
  commentType: CommentType; replyTo?: string | null;
  /**
   * 「確認済み」にした日時（BRU25-002）。null = 未確認。
   * undefined = 列が無い（SQL 未適用）ので、確認済みとして扱いチェックを出さない
   */
  resolvedAt?: string | null;
  /** 「確認済み」にした人 */
  resolvedBy?: string | null;
}

export interface TicketSourceFile {
  id: string; ticketId: string; fileName: string; fileSize: number;
  fileType: string; uploadedBy: string; reviewRound: number;
  fileUrl?: string; createdAt: string;
}

/**
 * チケット本体の添付ファイル（画像添付＝sprint_tickets.images のファイル版）。
 * レビュー回に紐づく TicketSourceFile とは別物で、チケットに直接ぶら下がる。
 * 実体は public バケット `ticket-files`。fileName は表示名で、
 * ストレージのキーは filePath（ASCII のみ）。
 */
export interface TicketAttachment {
  id: string; ticketId: string; fileName: string; fileSize: number;
  fileType: string; filePath: string; fileUrl: string;
  uploadedBy: string; createdAt: string;
}

// BRU24-001 バックログ項目の添付ファイル。列構成は TicketAttachment と同じ
export interface BacklogAttachment {
  id: string; projectId: string; itemId: string; fileName: string; fileSize: number;
  fileType: string; filePath: string; fileUrl: string;
  uploadedBy: string; createdAt: string;
}

// ── ENHA2-035 ファイルボックス ──
// 非公開バケット(project-files)に置くため公開URLは持たない。
// 表示・DLのたびに api/project-files/signed-url で短命の署名付きURLを発行する。
// Googleドライブ上のファイル(docs/google-drive-integration-design.md)は
// storage に実体を持たない。filePath は ''、fileSize は 0、version は 1 固定で、
// 実体の在り処は externalUrl / externalId が持つ。
// フォルダ階層(parentId)は通常のファイルと全く同じように使える。
export interface ProjectFile {
  id: string; projectId: string; folderPath: string;
  fileName: string; fileSize: number; fileType: string;
  filePath: string; version: number;
  uploadedBy: string; createdAt: string;
  parentId?: string | null;
  isFolder?: boolean;
  externalProvider?: string | null;  // 'google' | null
  externalId?: string | null;        // Drive の fileId
  externalUrl?: string | null;       // 別タブで開くURL(webViewLink)
  linkShared?: boolean;              // リンクを知っている全員が編集できる状態か
  /** コピーせず Googleドライブ上の元ファイルをそのまま参照している（開くだけ。権限・改名・削除は Drive 側で行う） */
  externalLinked?: boolean;
  /** 所有者（最初にアップロードした人）の userId。公開範囲の変更と削除の判定に使う。不明なら null */
  ownerId?: string | null;
  /** 限定公開の単位の id。null = プロジェクト全員に公開。入っていれば所有者・共有先・オーナーだけが見られる */
  aclId?: string | null;
}
/** 限定公開の共有先（id は profiles.id = auth.uid()） */
export interface FileShareMember { id: string; name: string }
export interface Sprint {
  id: string; projectId: string; name: string; goal: string;
  status: SprintStatus; startDate: string; endDate: string;
  tickets: SprintTicket[]; identifier: string;
  isManualStatus?: boolean;
}
export interface EnvMemo {
  name: string;
  url: string;
  memo?: string;
}
export interface Project {
  id: string; slug: string; wbsPrefix: string;
  name: string; client: string; status: ProjectStatus;
  startDate: string; endDate: string; members: string[]; groupIds: number[];
  done: number; inProgress: number; todo: number; description: string;
  envMemos: EnvMemo[];
  tags: string[];
  startedAt?: string | null;
  reviewRequestedAt?: string | null;
  reviewApprovedAt?: string | null;
  stgCompletedAt?: string | null;
  uatCompletedAt?: string | null;
  releasedAt?: string | null;
  organizationId?: string | null;
  isManualStatus?: boolean;
  // GitHub連携（docs/github-integration-design.md）。インストールは組織単位のため
  // ここにはリポジトリの割り当てだけを持つ。
  githubRepoFullName?: string | null;
  githubDefaultBranch?: string | null;
  githubEnabled?: boolean;
  // 本番反映の確認（docs/deploy-verification-design.md）。
  // 「マージ済み」と「本番反映済み」を別の事実として扱うための設定。
  deployCheckUrl?: string | null;
  deployCheckKey?: string | null;
  deployCheckMode?: GithubDeployCheckMode;
  requireChecksMode?: GithubRequireChecksMode;
  // BRU25-012 アーカイブ。null なら「アーカイブされていない」。ステータスとは別に持つ
  // （手動設定OFFのプロジェクトはステータスがチケットから再計算されるため）。
  // 列が無い環境（add_project_archive.sql 未適用）でも null になる。
  archivedAt?: string | null;
  /** アーカイブした人の表示名 */
  archivedBy?: string | null;
}
/**
 * プロジェクトに登録した GitHub のリポジトリ（KAIZEN202612-013。表は project_github_repos）。
 * 1プロジェクトに何本でも登録でき、1本に「メイン」の印を付ける（指定が無いときに使うリポジトリ）。
 * 表が無い環境（add_project_github_repos.sql 未適用）では、projects.github_repo_full_name から
 * メインの1本だけを組み立てる（id は null）。
 */
export interface ProjectGithubRepo {
  /** 表の行の id。表が無い・まだ保存していない行は null */
  id: number | null;
  projectId: string;
  /** "owner/name" */
  repoFullName: string;
  defaultBranch: string | null;
  /** 例：フロント・基幹・インフラ。空ならリポジトリ名で表示する */
  displayName: string | null;
  sortOrder: number;
  isMain: boolean;
  deployCheckUrl: string | null;
  deployCheckKey: string | null;
  deployCheckMode: GithubDeployCheckMode;
  linksBackfilledAt: string | null;
}
export interface Client {
  id: string; name: string; industry: string; email: string;
  phone: string; status: "active" | "inactive";
  organizationId?: string | null;
}
export interface Member {
  id: string; name: string; email: string; role: Role;
  group: string; status: MemberStatus; projects: number; tickets: number;
  permission_group_id?: number | null;
  organizationId?: string | null;
  // ★ONのメンバーだけ①スキル分析が member_skills を自動更新する。
  //   OFFでも②レコメンドの対象からは外さない（手動スキル＋実績で推薦される）。
  skillAutoUpdate?: boolean;
  mlNoticeDismissed?: boolean;
}
export interface PermissionGroup {
  id: number; name: string; description: string;
  permissions?: UserPermissions | null;
  organizationId?: string | null;
}
export interface GroupProjectPermission {
  group_id: number; project_id: string; permission_type: PermissionType;
}
export type BacklogStatus = "open" | "in-progress" | "converted" | "archived";
export interface BacklogItem {
  id: string; projectId: string; title: string; description: string;
  /** 階層フォルダ（Wikiと同仕様）。NULL = ルート直下 */
  parentId: string | null;
  /** true のときはフォルダ行。description/priority などの列は使わない */
  isFolder: boolean;
  /** 親の項目（BRU24-001）。項目どうしの親子は1段まで。parentId（フォルダ）は親と同じ値に揃える */
  parentItemId: string | null;
  status: BacklogStatus; priority: Priority; rank: number;
  assignee: string; estimatedHours: number; convertedTicketId: string | null;
  convertedTicketWbs: string | null;
  categoryId: string | null;
  images: string[];
  isUserInquiry: boolean;
  bugReportId: string | null;
  createdBy: string; createdAt: string; updatedAt: string;
}
export type BugCategory = "login" | "ticket" | "sprint" | "member" | "ui" | "other";
export type BugSeverity = "critical" | "major" | "minor";
export type BugReportStatus = "open" | "resolved";
export interface BugReport {
  id: string;
  userId: string | null;
  userName: string;
  userEmail: string;
  category: BugCategory;
  severity: BugSeverity;
  title: string;
  steps: string;
  actual: string;
  expected: string;
  url: string;
  images: string[];
  status: BugReportStatus;
  backlogItemId: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface WikiPage {
  id: string; projectId: string; parentId: string | null; title: string;
  content: string; sortOrder: number;
  isFolder: boolean;
  images: string[];
  createdBy: string; updatedBy: string; createdAt: string; updatedAt: string;
}
export interface MeetingMinute {
  id: string; projectId: string; title: string; meetingDate: string;
  /** 階層フォルダ（Wikiと同仕様）。NULL = ルート直下 */
  parentId: string | null;
  /** true のときはフォルダ行。content/attendees などの列は使わない */
  isFolder: boolean;
  sortOrder: number;
  attendees: string[]; content: string;
  images: string[];
  createdBy: string; createdAt: string; updatedAt: string;
  /** 公開範囲（BRU22-006）。列が無い環境（SQL 未適用）では "project" */
  visibility: DocVisibility;
  /** 作成者の profiles.id。公開範囲を変えられるのはこの人とオーナーだけ。決められなかった既存の行は null */
  ownerId: string | null;
}
/**
 * 議事録・クライアントメモの公開範囲（BRU22-006）。WBS の公開設定と同じ2択。
 * "project" = 全員（今と同じ） / "members" = 作成者・指定したメンバー・オーナーだけ
 */
export type DocVisibility = "project" | "members";
/**
 * クライアント（取引先企業）単位の打ち合わせメモ。
 * 議事録(MeetingMinute)はプロジェクト単位なので、どのプロジェクトにも属さない
 * 「その会社との打ち合わせ」はこちらに書く。フォルダ階層は議事録と同仕様。
 */
export interface ClientNote {
  id: string; clientId: string; title: string;
  /** 打ち合わせ日 (yyyy-mm-dd) */
  noteDate: string;
  /** 階層フォルダ（議事録と同仕様）。NULL = ルート直下 */
  parentId: string | null;
  /** true のときはフォルダ行。noteDate/attendees/content などの列は使わない */
  isFolder: boolean;
  sortOrder: number;
  attendees: string[]; content: string;
  images: string[];
  organizationId?: string | null;
  createdBy: string; createdAt: string; updatedAt: string;
  /** 公開範囲（BRU22-006）。列が無い環境（SQL 未適用）では "project" */
  visibility: DocVisibility;
  /** 作成者の profiles.id。公開範囲を変えられるのはこの人とオーナーだけ。決められなかった既存の行は null */
  ownerId: string | null;
}
/** プライベートボードの共有相手（whiteboard_shares の1行） */
export interface WhiteboardShareMember {
  /** profiles.id（= auth.uid()）。userId と同じ空間 */
  id: string;
  name: string;
}
export interface Whiteboard {
  id: string; projectId: string; title: string;
  createdBy: string; updatedBy: string; createdAt: string; updatedAt: string;
  /** 'project'=PJメンバーが見られる（既定） / 'private'=作成者と共有相手だけが見られる */
  visibility: "project" | "private";
  /** プライベート所有者のuserId。公開時は "" */
  privateBy: string;
  /** Realtimeチャンネル名に混ぜる秘密トークン（RLSで所有者以外には見えない）。公開時は "" */
  privateKey: string;
  /**
   * プライベート中の限定公開先。空 = 作成者だけが見られる（＝素のプライベート）。
   * 公開ボードでは常に空（解除時に共有行ごと消す）。
   */
  sharedWith: WhiteboardShareMember[];
  /** 作成者の表示名。プライベートボードだけ解決する（共有相手がメンション通知の可否を判断するのに使う） */
  createdByName: string;
  /**
   * アーカイブ（片付け）した日時。null = 現役。
   * 削除ではないので中身は残り、URLからは開ける。一覧の既定の並びから外れるだけ。
   */
  archivedAt: string | null;
}
// ── ナレッジノート（プロジェクト単位の資料の保管・閲覧・検索） ──
// 表示名は「ナレッジノート」。内部識別子は knowledge_ に統一する。
// 回答生成はしない。見出しを辿って読む／該当箇所を探すまでが責務。
/** 資料を種類で仕分けるフォルダ。階層は1段のみ */
export interface KnowledgeFolder {
  id: string;
  projectId: string;
  name: string;
  sortOrder: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface KnowledgeDocument {
  id: string;
  projectId: string;
  /** null = 未分類 */
  folderId: string | null;
  title: string;
  fileName: string;
  content: string;          // 原文。表示とハイライトに使う
  contentHash: string;
  byteSize: number;
  tags: string[];
  chunkCount: number;
  indexedAt: string | null; // null = ベクトル未生成（キーワード検索のみ効く）
  embeddingModel: string;
  uploadedBy: string;
  createdAt: string;
  updatedAt: string;
}

/** 検索の実体。原文の断片。content は原文の [charStart, charEnd) と完全に一致する */
export interface KnowledgeChunk {
  id: string;
  documentId: string;
  projectId: string;
  seq: number;
  headingPath: string;      // 「3. インフラ > 3-3. セッション共有」
  content: string;
  charStart: number;
  charEnd: number;
}

export interface KnowledgeSearchHit {
  chunkId: string;
  documentId: string;
  title: string;
  headingPath: string;
  content: string;
  charStart: number;
  charEnd: number;
  score: number;
  vecScore: number;   // 意味の近さ 0〜1
  kwScore: number;    // 語句の一致度 0〜1
}

/** 取り込み処理の進捗。UI のプログレス表示に使う */
export type KnowledgeImportPhase =
  | "reading" | "chunking" | "saving" | "modelLoading" | "embedding" | "done" | "error";

export interface KnowledgeImportProgress {
  phase: KnowledgeImportPhase;
  fileName: string;
  done: number;
  total: number;
  message?: string;
}

export interface TicketItem {
  id: string; title: string; project: string; status: TicketStatus;
  priority: Priority; assignee: string; dueDate: string;
}
export type AccessLevel = "none" | "view" | "edit";

// GitHub連携の権限（docs/github-integration-design.md 5-1）。
// 「閲覧」と「マージ」をboolean2つに分けると「マージ可・閲覧不可」という
// 矛盾した組み合わせが作れてしまうため、単一の3段階で持つ。
//
// BRU13-054 で操作ごとの GithubPerms に分割した。この型は
//  ・移行前に保存された jsonb を読むとき
//  ・サーバー応答の level（＝3軸を1段階に畳んだ表示用の値）
// のために残してある。新しく権限を判定するコードは GithubPerms を使うこと。
export type GithubAccessLevel = "none" | "view" | "merge";

/**
 * GitHub連携の「操作ごと」の権限（BRU13-054）。
 *
 * PR作成・マージ・ブランチ作成は取り返しのつきやすさが違う。
 * 特にブランチ作成は消せば済むのに、マージと同じ権限を要求すると
 * 「マージはさせたくないがブランチは切らせたい」人に何も渡せなくなる。
 */
export type GithubActionLevel = "none" | "view" | "write";

/**
 * 操作ごとの権限のまとまり。
 * 「閲覧」だけは軸ごとに分けない。軸ごとに閲覧を持たせると
 * 「PRは見えるがマージ状況は見えない」のような破綻した組み合わせが作れてしまうため、
 * GitHubタブを開けるかどうかは「どれか1つでも none 以外」で判定する（canViewGithub）。
 */
export interface GithubPerms {
  /** プルリクエストの作成 */
  pull: GithubActionLevel;
  /** 既定ブランチへのマージ・レビュー承認・コメント投稿 */
  merge: GithubActionLevel;
  /** ブランチの作成 */
  branch: GithubActionLevel;
}

/** GithubPerms のキー。画面と権限設定で共通に回すために配列でも持つ */
export type GithubActionKey = keyof GithubPerms;

export interface PlanSettings {
  id: string;
  name: string;
  isSystem: boolean;
  accountExpiresAt: string | null;
  maxMembers: number | null;
  maxProjects: number | null;
  maxSprintsPerProject: number | null;
  maxTicketsPerSprint: number | null;
  maxImagesPerItem: number | null;
  maxCommentsPerTicket: number | null;
  maxFiltersPerSprint: number | null;
  featureNotifications: boolean;
  featureCsvExport: boolean;
  featureActualMonitor: boolean;
  featureChildTickets: boolean;
  featureBulkCreate: boolean;
  featureKnowledgeAi: boolean;
  featureGithub: boolean;
  maxKnowledgeDocsPerProject: number | null;
  /** ファイルボックスの容量の上限（GB・組織全体）。null は無制限 */
  maxFileStorageGb: number | null;
}

export interface UserPermissions {
  canCreateTicket: boolean;
  canCreateSprint: boolean;
  canCreateProject: boolean;
  canEditDelete: boolean;
  canReview: boolean;
  canSkipReview: boolean;
  canAccessMembers: boolean;
  canAccessRoles: boolean;
  canAccessGroups: boolean;
  canAccessAdminSettings: boolean;
  canAccessWiki: boolean;
  canAccessBacklog: boolean;
  canAccessMinutes: boolean;
  canAccessOrganization: boolean;
  canUpdateAnnouncement: boolean;
  canAccessReports: boolean;
  /** ファイルボックスで、自分以外が追加したファイル・フォルダも削除できる（アサイン計画で付与） */
  canDeleteFiles?: boolean;
  wikiPermission: AccessLevel;
  backlogPermission: AccessLevel;
  minutesPermission: AccessLevel;
  whiteboardPermission: AccessLevel;
  /** ENHA2-053 WBS（作業分解表）。チケット番号の「WBS」とは別物 */
  wbsPermission: AccessLevel;
  /**
   * 旧・GitHub権限（BRU13-054 以前）。
   * 移行SQLで下の3キーへ展開済みだが、SQLを当てていない環境から読むことがあるため
   * フォールバック元として残す。書き込みは3キー側だけで行う。
   */
  githubPermission: GithubAccessLevel;
  /** PRの作成（none: 権限なし / view: 閲覧のみ / write: 作成可） */
  githubPullPermission?: GithubActionLevel;
  /** マージ・レビュー承認・コメント投稿 */
  githubMergePermission?: GithubActionLevel;
  /** ブランチの作成 */
  githubBranchPermission?: GithubActionLevel;
}

// ── GitHub連携 ───────────────────────────────────────────────────────────────

export interface GithubUnclaimedInstallation {
  id: string;
  accountLogin: string;
  accountType: string;
  repoSelection: string;
}

/**
 * 組織に接続されている GitHub アカウント1件（BRU14-014）。
 * 1つの組織に複数のアカウント（個人・Organization）を接続できる。
 */
export interface GithubInstallation {
  installationId: string;
  accountLogin: string;
  accountType: string | null;
  repoSelection: string | null;
  connectedAt: string | null;
  connectedByName: string | null;
  repoCount: number | null;
  /** GitHub 側でアンインストールされている等、このアカウントだけ使えない状態 */
  revoked: boolean;
  /**
   * 一時的な失敗・App の認証エラーで、つながっているかを確かめられなかったときの理由。
   * 解除とは扱わない（再接続を案内しない。KAIZEN202612-057）
   */
  checkError?: string | null;
  /**
   * GitHub のインストール設定画面。
   * **そのアカウントを管理できる人しか開けない**（他の人が開くと GitHub が404を返す）ので、
   * 既定の導線にはせず、注意書きを添えた副次リンクとして出すこと。
   */
  manageUrl: string | null;
}

/** インストールに足りていない GitHub App の権限（1件） */
export interface GithubMissingPermission {
  /** GitHub API 上のキー（contents / pull_requests など） */
  key: string;
  /** GitHub の設定画面に出ている表示名 */
  label: string;
  /** 必要なレベル（"Read" / "Read & write"） */
  need: string;
  /** 今付いているレベル。付いていなければ "なし" */
  current: string;
  /** 何に使う権限か */
  why: string;
}

/**
 * 権限不足で操作が止まっている状態。
 *
 * 「App の設定そのものが足りない（scope=app）」と
 * 「設定は足りていて承認がまだ（scope=install）」は直しに行く画面が違う。
 * どちらかを断定せずに案内すると、案内どおりに操作しても直らないため必ず分ける。
 */
export interface GithubPermissionBlock {
  /** "repo" は権限ではなくリポジトリ側（ブランチ保護など）で拒否された場合 */
  scope: "app" | "install" | "repo";
  operation: "merge" | "create-pull" | "review";
  missing: GithubMissingPermission[];
  /** 直しに行くGitHubの画面。分からなければ null */
  fixUrl: string | null;
  /** そのまま画面に出せる日本語 */
  message: string;
}

/** GET /api/github/status の戻り。画面のセットアップ状態の判定に使う。 */
export interface GithubStatus {
  /** サーバーに GitHub App の環境変数が入っているか */
  appConfigured: boolean;
  /** GITHUB_APP_VISIBILITY。説明文の出し分けにだけ使う */
  visibility: "private" | "public";
  /** App ID と秘密鍵の組み合わせが GitHub に通るか（接続前の自己診断） */
  appAuthOk: boolean;
  appAuthError: string | null;
  /** 鍵が読めないときの切り分け用（値そのものは含まない） */
  appKeyShape: string | null;
  appSlugMismatch: string | null;
  /** GitHub側にインストール済みだが、どの組織にも記録されていないもの（復旧用の候補） */
  unclaimedInstallations: GithubUnclaimedInstallation[];
  /**
   * インストールに足りていない App の権限。
   * 空でなければ、その権限を使う操作（マージなど）は実行しても必ず失敗する。
   */
  missingPermissions: GithubMissingPermission[];
  /**
   * 不足がどちら側にあるか。null なら不足なし。
   *   "app"     … App の設定そのもの。インストール画面で承認しても直らない
   *   "install" … 宣言は足りていて、承認がまだ
   */
  permissionScope: "app" | "install" | null;
  /**
   * 無くても動くが、あるとデプロイの事故を検知できる権限（Commit statuses / Deployments）。
   * 足りなくても操作は失敗しないので、missingPermissions とは別に弱く案内する。
   */
  optionalMissingPermissions?: GithubMissingPermission[];
  /** App の権限設定ページ（App の所有者だけが開ける） */
  appPermissionsUrl: string | null;
  /** 組織にインストール済みか（1つでも接続があれば true） */
  installed: boolean;
  /** 接続しているアカウントが全部使えない状態か */
  revoked: boolean;
  /** 接続しているGitHubアカウントの一覧。接続が無ければ空 */
  installations?: GithubInstallation[];
  // ── ここから下は複数アカウント対応より前からの互換用。
  //    代表として「最初に接続した生きているアカウント」の値が入る。
  accountLogin: string | null;
  accountType: string | null;
  repoSelection: string | null;
  connectedAt: string | null;
  connectedByName: string | null;
  /** 全アカウントの合計 */
  repoCount: number | null;
  /** GitHub の設定画面（代表アカウントのもの。管理できる人しか開けない） */
  manageUrl: string | null;
}

export interface GithubRepo {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  /** このリポジトリを見せている接続アカウント（複数アカウント接続時の出し分け用） */
  accountLogin?: string;
}

export interface GithubUserRef {
  login: string;
  avatarUrl: string;
}

export type GithubCheckState = "success" | "failure" | "pending" | "none";
export type GithubReviewState = "approved" | "changes_requested" | "pending";

export interface GithubPull {
  number: number;
  title: string;
  url: string;
  state: "open" | "closed";
  draft: boolean;
  merged: boolean;
  user: GithubUserRef;
  base: string;
  head: string;
  headSha: string;
  createdAt: string;
  updatedAt: string;
  /** 一覧では取れないため詳細取得後にだけ入る */
  mergeable?: boolean | null;
  mergeableState?: string | null;
  checkState: GithubCheckState;
  checkSummary: string;
  /**
   * 「落ちた」ではなく「ビルドされる前に止められている」状態（Vercel の Deployment was blocked 等）。
   * 人がやることが違うので、失敗と同じ扱いにしない。
   */
  checkBlocked?: boolean;
  /**
   * 権限不足などで確認できなかった情報源（Commit statuses / Deployments）。
   * 空でなければ「チェックなし＝問題なし」と読ませてはいけない。
   */
  checkUnavailable?: string[];
  /**
   * GitHub が始めなかったチェックの件数（無料の枠が尽きた・支払い。KAIZEN202612-104 の見分け方）。
   * 1以上なら、CI の結果を出す画面に案内の帯を出す（KAIZEN202612-106）。一覧の軽い取得では入らない
   */
  checkNotStarted?: number;
  reviewState: GithubReviewState;
  reviewSummary: string;
  body?: string;
  changedFiles?: number;
  additions?: number;
  deletions?: number;
  checks?: { name: string; state: GithubCheckState; description?: string; url?: string | null }[];
  /** ブランチ名・タイトルから拾ったWBS番号（大文字に正規化済み） */
  detectedWbs: string[];
  /** 正規化したWBS番号 → 実際に書かれていた綴り。大文字小文字の食い違いの表示に使う */
  detectedSpellings?: Record<string, string>;
  /** 自動検出の根拠（ブランチ名 / タイトル） */
  autoReason?: string | null;
  /** どのリポジトリのPRか（KAIZEN202612-013。GitHub の画面で「すべて」を表示するときに画面側で付ける） */
  repo?: string;
}

export interface GithubIssue {
  number: number;
  title: string;
  url: string;
  state: string;
  user: GithubUserRef;
  createdAt: string;
  labels: string[];
  comments: number;
  /** どのリポジトリか（「すべて」を表示するときに画面側で付ける） */
  repo?: string;
}

export interface GithubCommit {
  sha: string;
  message: string;
  url: string;
  authorName: string;
  authorLogin: string | null;
  avatarUrl: string | null;
  date: string;
  /** どのリポジトリか（「すべて」を表示するときに画面側で付ける） */
  repo?: string;
}

export interface GithubBranch {
  name: string;
  protected: boolean;
  isDefault: boolean;
  lastCommitSha: string;
  /** どのリポジトリか（「すべて」を表示するときに画面側で付ける） */
  repo?: string;
}

/** まだプルリクエストが作られていないブランチ */
export interface GithubPendingBranch {
  name: string;
  sha: string;
  /** 最終コミットの1行目。GraphQL が使えない環境では空 */
  message: string;
  /** 最終コミットの日時。取得できない環境では null */
  committedDate: string | null;
  authorName: string;
  /** ブランチ名から拾った WBS 番号。DB紐付けで判明した場合はそのチケットのWBS */
  wbs: string | null;
  ticketTitle: string | null;
  /**
   * Dev Ticket からブランチを作ったときに残した紐付けで判明したチケット（BRU13-054）。
   * ブランチ名に WBS 番号が入っていなくても埋まる
   */
  ticketId?: string | null;
}

/**
 * Dev Ticket から作ったブランチとチケットの紐付け（BRU13-054）。
 *
 * 紐付けをブランチ名の WBS 番号だけに頼ると、名前を自由に決めた瞬間に
 * チケットとの繋がりが切れてしまう。作った時点の事実をDBに残しておけば、
 * 名前が何であれ、そのブランチから出たPRをチケットへ辿れる。
 */
export interface TicketGithubBranch {
  id: number;
  projectId: string;
  ticketId: string;
  repo: string;
  branchName: string;
  baseBranch: string;
  createdBy: string | null;
  createdByName: string | null;
  createdAt: string;
  /** 表示用にサーバーで引き直したチケット情報 */
  ticketWbs?: string | null;
  ticketTitle?: string | null;
}

export interface TicketGithubLink {
  id: number;
  projectId: string;
  ticketId: string;
  kind: "pull" | "issue";
  number: number;
  title: string | null;
  state: string | null;
  url: string | null;
  autoLinked: boolean;
  /** 自動検出の根拠（ブランチ名 / タイトル）。人が誤検出を判断できるようにする */
  autoReason?: string | null;
  /** 表示用。内部IDではなくWBS番号を出すためにサーバーで引き直したもの */
  ticketWbs?: string | null;
  ticketTitle?: string | null;
  /** どのリポジトリのPRか（KAIZEN202612-013）。DB の更新前・移行前の行は null */
  repo?: string | null;
}

/**
 * 大文字小文字だけが違う綴りが混ざっていて、自動では紐付けなかったPR。
 * どれが正しいかは人にしか決められないので、チケット詳細で選ばせる。
 */
export interface TicketGithubLinkCandidate {
  id: number;
  ticketId: string;
  /** 突き合わせに使ったWBS番号（大文字に正規化済み） */
  wbsKey: string;
  kind: "pull" | "issue";
  number: number;
  /** このPRのブランチ名／タイトルに実際に書かれていた綴り */
  spelling: string | null;
  title: string | null;
  state: string | null;
  url: string | null;
  autoReason: string | null;
  /** どのリポジトリのPRか（KAIZEN202612-013） */
  repo?: string | null;
}

export type GithubMergeMethod = "merge" | "squash" | "rebase";

/**
 * まとめてマージの途中経過（BRU13-042 / supabase/add_github_action_run_progress.sql）。
 *
 * 実行はサーバー側の1リクエストで通しで走るため、応答が返るまで画面には何も届かない。
 * サーバーが段ごとにこれを書き、画面が数秒おきに引いて「今どこか」を出す。
 */
export interface GithubRunProgress {
  /** precheck … 単独のマージ可否／trial … 捨てブランチでの試しマージ／merge … 本番のマージ */
  step: "precheck" | "trial" | "merge";
  /** step の中で終わった件数 */
  done: number;
  total: number;
  /** いま扱っているPR番号 */
  current?: number;
  /** 試しマージが不要だったので省いた（変更ファイルが重ならない等） */
  trialSkipped?: boolean;
}

/** まとめてマージの結果。1件ごとに成否を返す */
export interface GithubBulkMergeResult {
  ok: true;
  merged: number;
  failed: number;
  /** 失敗を受けて途中で打ち切ったかどうか */
  aborted?: boolean;
  results: { number: number; ok: boolean; title: string; sha?: string | null; error?: string; skipped?: boolean }[];
  /** 権限で止まったときだけ入る。直しに行く画面を結果画面から出すために使う */
  permission?: GithubPermissionBlock;
}

// ── マージ前の必須チェック（層A / docs/deploy-verification-design.md） ────────

/** 失敗チェックをマージ前にどう扱うか。プロジェクトごとに決める */
export type GithubRequireChecksMode = "off" | "warn" | "reason" | "block";

/**
 * 失敗しているチェックがある状態。
 *
 * GitHub のブランチ保護が未設定だと mergeable_state は clean のままなので、
 * これが唯一の関門になる。level で「注意だけ／理由が要る／通さない」を分ける。
 */
export interface GithubCheckGate {
  level: "warn" | "reason" | "block";
  summary: string;
  /** 失敗しているチェックの名前（＋説明） */
  failed: string[];
  /** 「落ちた」ではなく「止められている」場合 */
  blockedDeploy: boolean;
}

/** マージ前のコンフリクトチェックの結果（1件ごと） */
export interface GithubMergePrecheckRow {
  number: number;
  title: string;
  ok: boolean;
  /** コンフリクトが理由かどうか。CI・レビュー待ちと区別して案内するために持つ */
  conflict: boolean;
  reason?: string;
  /** 失敗しているチェックがある場合。ok とは別（block のときだけ ok も false になる） */
  checkGate?: GithubCheckGate;
  /** 確認できなかった情報源。空でなければ「問題なし」と言い切らない */
  checkUnavailable?: string[];
  /**
   * 捨てブランチでの試しマージで分かった「このPRより先に積んだPR」（BRU13-042）。
   * 単独では通るのに、この順番だと通らない、を画面で言い分けるために使う。
   */
  conflictAfter?: number[];
}

/**
 * マージ前のコンフリクトチェックの結果。
 * ok が false なら1件もマージしない（BRU13-038）
 */
export interface GithubMergePrecheckResult {
  ok: boolean;
  conflicts: number;
  blocked: number;
  /** 失敗チェックがあり、理由を書けば通せる状態（層A）。画面はここを見て入力欄を出す */
  needsReason?: boolean;
  /** 失敗チェックが見つかった件数（warn を含む） */
  checkWarnings?: number;
  requireChecksMode?: GithubRequireChecksMode;
  /**
   * 捨てブランチでの試しマージで止めた結果（BRU13-042）。
   * 単独のチェックは全件通っていて、順番に積んだときだけ失敗した状態を指す。
   */
  trial?: boolean;
  /** GitHub がまだマージ可否を計算している。少し待てば通るかもしれない（1件のマージのときだけ。KAIZEN202612-055） */
  pending?: boolean;
  /** 選んだ方式にかかわらず、この方式で入れる（dev・stg のあるリポジトリのブランチどうし。ENHA2-061-5） */
  forcedMethod?: GithubMergeMethod;
  results: GithubMergePrecheckRow[];
}

// ── 本番反映の確認（層B・層C / docs/deploy-verification-design.md） ──────────

/** 本番反映の確認をどこまで効かせるか */
export type GithubDeployCheckMode = "off" | "warn" | "gate";

/**
 * not-configured … 確認先URLが未設定。確認していないので「問題なし」ではない
 * in-sync        … 本番に、本番のブランチの先頭まで入っている
 * behind         … 本番が遅れている（＝マージだけ済んで届いていない状態）
 * unreachable    … 確認先URLに届かなかった
 * unknown        … 値は取れたがコミットとして突き合わせられなかった
 * error          … GitHub 側の取得に失敗
 */
export type GithubDeployState =
  | "not-configured" | "in-sync" | "behind" | "unreachable" | "unknown" | "error";

/** 遅れの深刻度。時間で段階が上がる（マージ直後を異常と呼ばないため） */
export type GithubDeployLevel = "none" | "notice" | "slack" | "critical";

export interface GithubDeployPendingPull {
  number: number;
  title: string;
  url: string;
}

export interface GithubDeployPendingTicket {
  wbs: string;
  title: string;
  status: string;
}

export interface GithubDeployCheckDetail {
  name: string;
  state: GithubCheckState;
  source?: "check" | "status" | "deployment";
  description?: string;
  url?: string | null;
}

/** GET /api/github/deploy-status の戻り */
export interface GithubDeployStatus {
  /** 確認先URLが入っているか */
  configured: boolean;
  mode: GithubDeployCheckMode;
  requireChecksMode: GithubRequireChecksMode;
  checkUrl: string | null;
  checkKey: string | null;
  state: GithubDeployState;
  ok: boolean;
  level: GithubDeployLevel;
  checkedAt: string | null;
  /** 本番から取れた値そのもの */
  deployedRef: string | null;
  deployedSha: string | null;
  headSha: string | null;
  headMessage: string | null;
  headCommittedAt: string | null;
  behindBy: number;
  /** ずれ始めた時刻＝未反映のうち最も古いコミットの日時 */
  behindSince: string | null;
  pendingPulls: GithubDeployPendingPull[];
  pendingTickets: GithubDeployPendingTicket[];
  checkState: GithubCheckState | null;
  checkSummary: string | null;
  checkDetail: GithubDeployCheckDetail[];
  checkUnavailable: string[];
  message: string | null;
  error: string | null;
  repo: string | null;
  defaultBranch: string | null;
  /** どのリポジトリの結果か（表示名。KAIZEN202612-013-4）。古いサーバーでは返らない */
  repoLabel?: string | null;
  /** メインのリポジトリの結果か */
  isMain?: boolean;
}

/** プロジェクトの設定の「GitHub」に出す診断。1行＝1リポジトリ（KAIZEN202612-013-4） */
export interface GithubDeployOverviewRow {
  projectId: string;
  projectName: string;
  repo: string;
  /** リポジトリの表示名。プロジェクトのリポジトリが1本なら null */
  repoLabel?: string | null;
  /** メインのリポジトリの行か */
  isMain?: boolean;
  defaultBranch: string | null;
  /** 既定ブランチにブランチ保護が掛かっているか。判定できなければ null */
  branchProtected: boolean | null;
  deploy: GithubDeployStatus;
}

export interface GithubDeployOverview {
  rows: GithubDeployOverviewRow[];
  /** 件数上限で見ていないプロジェクト数。黙って隠さず出す */
  truncated: number;
  optionalMissingPermissions: GithubMissingPermission[];
}

/** リリース待ち → リリース済み の自動反映の結果 */
export interface GithubReleaseSyncResult {
  ok: true;
  /** リリース済みにしたチケットの総数 */
  released: number;
  /** 本番へ反映されていないプロジェクトの数 */
  behind?: number;
  details: {
    projectId: string;
    projectName: string;
    released: { wbs: string; title: string; pulls: number[] }[];
    /** 本番反映を確認できず、前へ進めなかった理由（deployCheckMode=gate） */
    deployHold?: string;
    deployState?: GithubDeployState;
    deployMessage?: string;
    error?: string;
  }[];
}

// ── ENHA2-053 WBS（作業分解表） ──────────────────────────────────────────────
// ここでいう「WBS」は作業分解表のこと。チケット番号（SprintTicket.wbs）とは別物。

/** 項目の段数。3=大・中・小 / 2=大・中 / 1=大のみ */
export type WbsLevels = 1 | 2 | 3;
/** project = プロジェクトの全メンバー / members = 指定したメンバーのみ */
export type WbsVisibility = "project" | "members";

export interface WbsSheet {
  id: string;
  projectId: string;
  name: string;
  levels: WbsLevels;
  visibility: WbsVisibility;
  /** 作成者の profiles.id。公開設定の変更と削除ができる人の基点 */
  createdBy: string | null;
  createdByName: string;
  sortOrder: number;
  /**
   * ロック中か（BRU22-008）。ロック中は削除できない（画面とDBの両方で止める）。
   * null は列が無い環境（supabase/add_wbs_lock.sql 未適用）。ロックの操作を出さない
   */
  isLocked: boolean | null;
  /**
   * KAIZEN2611-004 バックアップ・反映・アーカイブの仕組みがある環境か（supabase/add_wbs_snapshots.sql 適用済み）。
   * false のときは、バックアップの日付の選択・アーカイブの操作を出さない
   */
  backupEnabled: boolean;
  /** 版の番号。行・ステータス・チケットの紐づけ・このWBSだけの休日を変えるたびに DB が上げる */
  editVersion: number;
  /** アーカイブした日時。null ならアーカイブしていない */
  archivedAt: string | null;
  archivedByName: string;
  /**
   * KAIZEN2611-022 削除した日時（論理削除）。null なら削除していない。
   * softDeleteEnabled が false（deleted_at の列が無い環境）のときは、今までどおりの物理削除で動く
   */
  deletedAt: string | null;
  deletedByName: string;
  softDeleteEnabled: boolean;
}

/** KAIZEN2611-004 WBSのバックアップ（日付の一覧に出す1件。中身は含まない） */
export interface WbsSnapshotMeta {
  id: string;
  sheetId: string;
  /** 取った日時（ISO） */
  takenAt: string;
  /**
   * daily = 毎日のバックアップ / before_restore = 反映の直前に自動で保存したもの /
   * before_api = APIキーでの更新（POST /api/v1/wbs-update）の直前に自動で保存したもの（KAIZEN2611-013）
   */
  kind: "daily" | "before_restore" | "before_api";
  /** Storage へ移したもの（1年たったもの）。中身は API から取り出す */
  inStorage: boolean;
}

/** KAIZEN2611-004 バックアップの中身（画面で表示する形） */
export interface WbsSnapshotContent {
  items: WbsItem[];
  statuses: WbsStatus[];
  /** 行の id → 紐づいていたチケットの id */
  links: Map<string, string[]>;
  /** そのWBSだけの休日（全WBSで共通の休日は含まない） */
  holidays: { date: string; name: string }[];
}

/** WBSごとのステータス。チケットのステータス（未着手・進行中・レビュー中など）とは別物 */
export interface WbsStatus {
  id: string;
  sheetId: string;
  name: string;
  /** 背景色（#RRGGBB） */
  color: string;
  sortOrder: number;
}

/** WBSの行。大項目・中項目・小項目をそれぞれ1行として持つ */
export interface WbsItem {
  id: string;
  sheetId: string;
  /** 属している上の段の行。null = 大項目 */
  parentId: string | null;
  /** 段。1=大項目 / 2=中項目 / 3=小項目 */
  level: number;
  name: string;
  /** 担当者（profiles.name）。未設定は "" */
  assignee: string;
  /** YYYY-MM-DD。未設定は "" */
  startDate: string;
  endDate: string;
  /** 手で入力した進捗率（0〜100）。一番右の段の行でだけ使う */
  progress: number;
  statusId: string | null;
  note: string;
  sortOrder: number;
}

/** 休日（土日のほかに休みにする日。祝日・会社の休業日など） */
export interface WbsHoliday {
  id: string;
  projectId: string;
  /** 適用する範囲。null = そのプロジェクトの全WBS / 値あり = そのWBSだけ */
  sheetId: string | null;
  /** YYYY-MM-DD */
  date: string;
  name: string;
}
