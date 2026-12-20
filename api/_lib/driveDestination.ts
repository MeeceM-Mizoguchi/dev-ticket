import type { SupabaseClient } from "@supabase/supabase-js";

// Googleドライブの保存先を、プロジェクトの設定 → 無ければ組織の設定、の順に決める（KAIZEN202612-051）。
//
// 保存先を変えても、前に保存したファイルは前の場所に残す。そのファイルを今までどおり扱えるように、
// 「いつ変えたか」「誰が保存先を選んだか」も一緒に返す（supabase/add_project_drive_destination_KAIZEN202612-051.sql）。
// SQL を当てる前は、列も記録も無いので、今までどおり組織の設定だけを見る。

export type OrgConfig = {
  mode: string;
  sharedDriveId: string | null;
  sharedFolderId: string | null;
  sharedDriveName: string | null;
};

export type DriveConfig = OrgConfig & {
  orgId: string | null;
  /** 保存先を最後に変えた時刻。変えたことが無ければ null */
  changedAt: string | null;
  /** 今の保存先か、前の保存先のどれかが共有ドライブか（前のファイルを管理者のトークンで開くため） */
  everShared: boolean;
  /** 共有ドライブの保存先を選んだ人（新しい順） */
  setters: string[];
  /** 前に保存したファイルを扱えるか。プロジェクトだけ連携を止めたときも、前のファイルは開ける */
  usable: boolean;
  /** 保存先フォルダの ID → それがある共有ドライブの ID（前の保存先も含む） */
  driveOf: Map<string, string>;
};

const OFF: OrgConfig = { mode: "off", sharedDriveId: null, sharedFolderId: null, sharedDriveName: null };
const ORG_COLUMNS = "google_drive_mode, google_shared_drive_id, google_shared_folder_id, google_shared_drive_name";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Row = Record<string, any>;

function toConfig(row: Row | null | undefined): OrgConfig {
  return {
    mode: String(row?.google_drive_mode ?? "off"),
    sharedDriveId: row?.google_shared_drive_id ?? null,
    sharedFolderId: row?.google_shared_folder_id ?? null,
    sharedDriveName: row?.google_shared_drive_name ?? null,
  };
}
export function toColumns(cfg: OrgConfig): Row {
  const shared = cfg.mode === "shared_drive";
  return {
    google_drive_mode: cfg.mode,
    google_shared_drive_id: shared ? cfg.sharedDriveId : null,
    google_shared_folder_id: shared ? cfg.sharedFolderId : null,
    google_shared_drive_name: shared ? cfg.sharedDriveName : null,
  };
}

export async function orgConfig(sb: SupabaseClient, orgId: string | null): Promise<OrgConfig> {
  if (!orgId) return { ...OFF };
  const { data } = await sb.from("organizations").select(ORG_COLUMNS).eq("id", orgId).maybeSingle();
  return toConfig(data);
}

/** プロジェクトだけの保存先。組織の設定を使うときは null。ready … SQL を当てて、列があるか */
export async function projectOwnConfig(
  sb: SupabaseClient, projectId: string,
): Promise<{ ready: boolean; orgId: string | null; own: OrgConfig | null }> {
  // * で読むのは、SQL を当てる前の環境に無い列を名指しすると、行ごと読めなくなるため
  const { data } = await sb.from("projects").select("*").eq("id", projectId).maybeSingle();
  const row = data as Row | null;
  return {
    ready: !!row && "google_drive_mode" in row,
    orgId: row?.organization_id ? String(row.organization_id) : null,
    own: row?.google_drive_mode ? toConfig(row) : null,
  };
}

async function readLogs(sb: SupabaseClient, projectId: string, orgId: string | null): Promise<{ project: Row[]; org: Row[] }> {
  const [project, org] = await Promise.all([
    sb.from("google_drive_destination_logs").select("*").eq("project_id", projectId)
      .order("created_at", { ascending: false }).order("id", { ascending: false }),
    orgId
      ? sb.from("google_drive_destination_logs").select("*").eq("organization_id", orgId).is("project_id", null)
        .order("created_at", { ascending: false }).order("id", { ascending: false })
      : Promise.resolve({ data: [] as Row[] }),
  ]);
  return { project: (project.data ?? []) as Row[], org: (org.data ?? []) as Row[] };
}

/** プロジェクトの保存先（プロジェクトの設定 → 無ければ組織の設定） */
export async function driveConfig(sb: SupabaseClient, projectId: string): Promise<DriveConfig> {
  const { ready, orgId, own } = await projectOwnConfig(sb, projectId);
  const [org, logs] = await Promise.all([
    orgConfig(sb, orgId),
    ready ? readLogs(sb, projectId, orgId) : Promise.resolve({ project: [] as Row[], org: [] as Row[] }),
  ]);
  const cfg = own ?? org;
  const all = [...logs.project, ...logs.org];
  // 組織の設定を変えても、プロジェクトだけの保存先には効かない
  const changes = own ? logs.project : all;
  const driveOf = new Map<string, string>();
  for (const l of all) {
    if (l.folder_id && l.drive_id) driveOf.set(String(l.folder_id), String(l.drive_id));
    if (l.prev_folder_id && l.prev_drive_id) driveOf.set(String(l.prev_folder_id), String(l.prev_drive_id));
  }
  for (const c of [org, cfg]) if (c.sharedFolderId && c.sharedDriveId) driveOf.set(c.sharedFolderId, c.sharedDriveId);
  return {
    ...cfg, orgId, driveOf,
    changedAt: changes.map(l => String(l.created_at)).sort((a, b) => Date.parse(b) - Date.parse(a))[0] ?? null,
    everShared: cfg.mode === "shared_drive" || all.some(l => l.mode === "shared_drive" || l.prev_mode === "shared_drive"),
    setters: [...new Set(all.filter(l => l.mode === "shared_drive" && l.set_by).map(l => String(l.set_by)))],
    usable: cfg.mode !== "off" || logs.project.length > 0,
  };
}

/** 画面に返してよい項目だけにする */
export const publicConfig = ({ mode, sharedDriveId, sharedFolderId, sharedDriveName }: OrgConfig): OrgConfig =>
  ({ mode, sharedDriveId, sharedFolderId, sharedDriveName });

/**
 * 保存先を変えられる人か（画面の canAccessAdminSettings と同じ判定）。
 * ロールの行があればその値、無ければ管理者だけ。オーナーはいつも変えられる。
 */
export async function canSetDestination(sb: SupabaseClient, role: unknown): Promise<boolean> {
  if (role === "owner") return true;
  const { data } = await sb.from("roles").select("base_permissions").eq("name", String(role ?? "")).maybeSingle();
  if (data?.base_permissions) return (data.base_permissions as Row).canAccessAdminSettings === true;
  return role === "admin";
}
