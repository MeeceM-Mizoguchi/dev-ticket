// ENHA2-053 WBS（作業分解表）のデータ操作。
//
// ここでいう「WBS」は作業分解表のこと。チケット番号（SprintTicket.wbs）とは別物。
// テーブルと RLS は supabase/add_wbs.sql。可視範囲（公開設定）は RLS が絞るので、
// ここに組織やメンバーの条件は要らない。「閲覧のみ／編集可」の出し分けは画面側で行う。
// KAIZEN202612-036 DB（RLS）でも WBS の権限（wbsPermission）を効かせた
// （supabase/fix_wbs_permission_rls_KAIZEN202612-036.sql）。止められた書き込みは下の「権限のエラー」で見分ける。
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { mapWbsHoliday, mapWbsItem, mapWbsSheet, mapWbsSnapshotMeta, mapWbsStatus } from "@/app/lib/mappers";
import type { WbsImportItem } from "@/app/lib/wbsImport";
import type { WbsDiffEdits, WbsDiffModel, WbsDiffOp } from "@/app/lib/wbsDiff";
import type {
  AccessLevel, UserPermissions, WbsHoliday, WbsItem, WbsLevels, WbsSheet, WbsSnapshotContent, WbsSnapshotMeta, WbsStatus, WbsVisibility,
} from "@/app/types";

/** 並びの初期間隔。追加は末尾に積み、並べ替えは前後の中点を採る（lib/sortOrder.ts と同じ考え方） */
export const WBS_SORT_GAP = 1024;

/** 段の名前。添字は level - 1 */
export const WBS_LEVEL_LABELS = ["大項目", "中項目", "小項目"] as const;

/**
 * WBS画面へ移るときに、強調する行の id を載せる履歴の state のキー（マスタースケジュールの行を押したとき）。
 * URL には載せないので、共有したURLや再読み込みで強調が出直すことはない。
 */
export const WBS_FOCUS_STATE_KEY = "wbsFocusItemId";

export const WBS_LEVEL_OPTIONS: { value: WbsLevels; label: string }[] = [
  { value: 3, label: "3段（大・中・小）" },
  { value: 2, label: "2段（大・中）" },
  { value: 1, label: "1段（大のみ）" },
];

/**
 * 新しいWBSに入れる既定のステータス。色は参考の Excel に合わせてある
 * （未着手=薄いグレー / 着手中=青 / 完了=薄い緑 / 保留=薄い黄）。
 * 取下は Excel に無いので、濃いグレー＋白文字にした。
 * BRU20-015 で「進行中」を加えた（着手中と見分けがつくよう薄い紫）。名前は wbsCalc.WBS_DEFAULT_STATUS_NAMES と
 * そろえる（この6つはステータス設定で名前を変更できない）。
 *
 * 「着手中」と「取下」は元は #DCE0FF / #D5D9E0 だったが、どちらも「未着手」(#EDECF4) と
 * 見分けがつかず、行の背景に埋もれて読めなかったので濃くした。ここは新しく作るWBSの
 * 既定値で、既に作られたWBSの色は「ステータス設定」から変える。
 */
export const DEFAULT_WBS_STATUSES: { name: string; color: string }[] = [
  { name: "未着手", color: "#EDECF4" },
  { name: "着手中", color: "#9DBEFF" },
  { name: "進行中", color: "#D3C7FF" },
  { name: "完了", color: "#D1F9E4" },
  { name: "取下", color: "#767E8E" },
  { name: "保留", color: "#FDF3C6" },
];

// ── 権限のエラー（KAIZEN202612-036） ─────────────────────────
// RLS に止められた insert は 42501 のエラーになるが、update・delete はエラーにならず 0 件で終わる。
// 件数を確かめないと、画面には保存できたように見える。止められたら印を立て、
// 呼び出し側は wbsWriteFailMessage で「権限がありません」の文に差し替える。

export const WBS_NO_EDIT_PERMISSION_MESSAGE = "WBS を編集する権限がありません。画面を読み直してください";

let wbsWriteDenied = false;

/** 権限で止められた印を立てて false を返す */
function markWbsDenied(what: string): false {
  console.error(`[wbs] ${what} failed: no permission`);
  wbsWriteDenied = true;
  return false;
}

/**
 * update・delete の結果を確かめる。エラーなら false（42501 は権限のエラー）。
 * count を頼んだ書き込みで 0 件なら、権限で止められたものとして false
 */
function checkWbsWrite(what: string, error: { code?: string; message: string } | null, count?: number | null): boolean {
  if (error) {
    if (error.code === "42501") return markWbsDenied(what);
    console.error(`[wbs] ${what} failed:`, error.message);
    return false;
  }
  if (count === 0) return markWbsDenied(what);
  return true;
}

/** insert のエラーを記録する（42501 は権限のエラー） */
function logWbsInsertError(what: string, error: { code?: string; message: string } | null | undefined): void {
  if (error?.code === "42501") markWbsDenied(what);
  else console.error(`[wbs] ${what} failed:`, error?.message);
}

/**
 * 保存の失敗をトーストに出す文。直前の書き込みが権限で止められていたら権限の文、そうでなければ fallback。
 * 印は読んだら消す
 */
export function wbsWriteFailMessage(fallback: string): string {
  const denied = wbsWriteDenied;
  wbsWriteDenied = false;
  return denied ? WBS_NO_EDIT_PERMISSION_MESSAGE : fallback;
}

// ── 権限 ──────────────────────────────────────────────────────

/**
 * WBSの権限（権限なし／閲覧のみ／編集可）。他のページ権限と同じ解決:
 * owner・admin は編集可、それ以外はアサイン計画（project_member_permissions）の値。
 */
export async function loadWbsPermission(projectId: string, userId: string, isAdminRole: boolean): Promise<AccessLevel> {
  if (isAdminRole) return "edit";
  if (!isSupabaseEnabled || !projectId || !userId) return "none";
  const { data } = await supabase!
    .from("project_member_permissions").select("permissions")
    .eq("project_id", projectId).eq("member_id", userId).maybeSingle();
  const perms = data?.permissions as Partial<UserPermissions> | null | undefined;
  return (perms?.wbsPermission as AccessLevel | undefined) ?? "none";
}

// ── WBS本体 ───────────────────────────────────────────────────

/** そのプロジェクトで見られるWBSを並び順で取る */
export async function loadWbsSheets(projectId: string): Promise<WbsSheet[]> {
  if (!isSupabaseEnabled || !projectId) return [];
  const { data, error } = await supabase!
    .from("wbs_sheets").select("*").eq("project_id", projectId)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) { console.error("[wbs] load sheets failed:", error.message); return []; }
  return (data ?? []).map(mapWbsSheet);
}

/**
 * WBSを作る。3段・全メンバー公開・既定の5ステータスで始まる。
 * ステータスが入らなかったときは本体ごと取り消す（ステータスの無いWBSを残さないため）。
 */
export async function createWbsSheet(input: {
  projectId: string; name: string; userId: string; userName: string;
  /** 末尾に積むための基準値（いまある中で最大の sort_order） */
  maxSortOrder: number | null;
}): Promise<WbsSheet | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_sheets").insert({
    project_id: input.projectId,
    name: input.name,
    levels: 3,
    visibility: "project",
    created_by: input.userId,
    created_by_name: input.userName,
    sort_order: input.maxSortOrder == null ? 0 : input.maxSortOrder + WBS_SORT_GAP,
  }).select().single();
  if (error || !data) { logWbsInsertError("insert sheet", error); return null; }

  const { error: stErr } = await supabase!.from("wbs_statuses").insert(
    DEFAULT_WBS_STATUSES.map((s, i) => ({ wbs_sheet_id: data.id, name: s.name, color: s.color, sort_order: i * WBS_SORT_GAP })),
  );
  if (stErr) {
    logWbsInsertError("insert default statuses", stErr);
    await supabase!.from("wbs_sheets").delete().eq("id", data.id);
    return null;
  }
  return mapWbsSheet(data);
}

export async function updateWbsSheet(id: string, patch: { name?: string; levels?: WbsLevels; isLocked?: boolean }): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row: Record<string, any> = { updated_at: new Date().toISOString() };
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.levels !== undefined) row.levels = patch.levels;
  // BRU22-008 ロック。指定したときだけ送る（列が無い環境で、名前変更などまで失敗しないように）
  if (patch.isLocked !== undefined) row.is_locked = patch.isLocked;
  const { error, count } = await supabase!.from("wbs_sheets").update(row, { count: "exact" }).eq("id", id);
  return checkWbsWrite("update sheet", error, count);
}

/**
 * WBSを消す。行・ステータス・紐づけ・公開先は on delete cascade で一緒に消える。
 * ロック中のWBSは DB が削除を拒否する（BRU22-008）。そのときは "locked" を返す
 */
export async function deleteWbsSheet(id: string): Promise<true | false | "locked"> {
  if (!isSupabaseEnabled) return true;
  const { error } = await supabase!.from("wbs_sheets").delete().eq("id", id);
  if (error) {
    console.error("[wbs] delete sheet failed:", error.message);
    return error.message?.includes("DT_WBS_LOCKED") ? "locked" : false;
  }
  return true;
}

/** 指定した段より下にある行（段数を減らせるかの判定と、対象行の強調に使う） */
export async function loadWbsItemsBelowLevel(sheetId: string, levels: number): Promise<{ id: string; level: number }[]> {
  if (!isSupabaseEnabled) return [];
  const { data, error } = await supabase!
    .from("wbs_items").select("id, level").eq("wbs_sheet_id", sheetId).gt("level", levels)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) { console.error("[wbs] load items below level failed:", error.message); return []; }
  return (data ?? []) as { id: string; level: number }[];
}

// ── 公開設定 ──────────────────────────────────────────────────

export interface WbsMemberCandidate { id: string; name: string }

/**
 * 公開先に選べるメンバー（＝そのプロジェクトにアサインされている人）。
 * projects.members は「名前」の配列なので、組織の profiles と名前で突き合わせて id を得る
 * （wbs_sheet_members.profile_id は profiles.id）。whiteboardService の loadShareCandidates と同じ引き方。
 */
export async function loadWbsMemberCandidates(projectId: string, orgId: string | null): Promise<WbsMemberCandidate[]> {
  if (!isSupabaseEnabled || !projectId) return [];
  const { data: proj } = await supabase!.from("projects").select("members").eq("id", projectId).maybeSingle();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const memberNames = new Set((((proj as any)?.members ?? []) as string[]).filter(Boolean));
  if (memberNames.size === 0) return [];

  let q = supabase!.from("profiles").select("id, name").neq("status", "inactive");
  if (orgId) q = q.eq("organization_id", orgId);
  const { data: profiles } = await q.order("name", { ascending: true }).order("id", { ascending: true });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((profiles ?? []) as any[])
    .filter(p => p.name && memberNames.has(p.name))
    .map(p => ({ id: p.id as string, name: p.name as string }));
}

/** そのWBSの公開先（profiles.id の配列）。作成者とオーナーだけが全件を読める */
export async function loadWbsSheetMemberIds(sheetId: string): Promise<string[]> {
  if (!isSupabaseEnabled) return [];
  const { data, error } = await supabase!
    .from("wbs_sheet_members").select("profile_id").eq("wbs_sheet_id", sheetId)
    .order("created_at", { ascending: true })
    .order("profile_id", { ascending: true });
  if (error) { console.error("[wbs] load sheet members failed:", error.message); return []; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return ((data ?? []) as any[]).map(r => r.profile_id as string);
}

/**
 * 公開設定を保存する。公開先を先に入れ替えてから visibility を書く
 * （逆順だと、絞った瞬間に「指定したはずの人」から一瞬見えなくなる）。
 * 「プロジェクトの全メンバー」に戻すときも公開先は消さず残す（もう一度絞るときに選び直さなくて済む）。
 */
export async function saveWbsVisibility(sheetId: string, visibility: WbsVisibility, profileIds: string[]): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  if (visibility === "members") {
    const current = await loadWbsSheetMemberIds(sheetId);
    const next = new Set(profileIds);
    const toRemove = current.filter(id => !next.has(id));
    const toAdd = profileIds.filter(id => !current.includes(id));
    if (toRemove.length) {
      const { error } = await supabase!.from("wbs_sheet_members").delete().eq("wbs_sheet_id", sheetId).in("profile_id", toRemove);
      if (error) { console.error("[wbs] remove sheet members failed:", error.message); return false; }
    }
    if (toAdd.length) {
      const { error } = await supabase!.from("wbs_sheet_members")
        .upsert(toAdd.map(id => ({ wbs_sheet_id: sheetId, profile_id: id })), { onConflict: "wbs_sheet_id,profile_id", ignoreDuplicates: true });
      if (error) { console.error("[wbs] add sheet members failed:", error.message); return false; }
    }
  }
  const { error, count } = await supabase!.from("wbs_sheets")
    .update({ visibility, updated_at: new Date().toISOString() }, { count: "exact" }).eq("id", sheetId);
  return checkWbsWrite("update visibility", error, count);
}

// ── ステータス ────────────────────────────────────────────────

export async function loadWbsStatuses(sheetId: string): Promise<WbsStatus[]> {
  if (!isSupabaseEnabled || !sheetId) return [];
  const { data, error } = await supabase!
    .from("wbs_statuses").select("*").eq("wbs_sheet_id", sheetId)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) { console.error("[wbs] load statuses failed:", error.message); return []; }
  return (data ?? []).map(mapWbsStatus);
}

export async function createWbsStatus(input: { sheetId: string; name: string; color: string; sortOrder: number }): Promise<WbsStatus | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_statuses").insert({
    wbs_sheet_id: input.sheetId, name: input.name, color: input.color, sort_order: input.sortOrder,
  }).select().single();
  if (error || !data) { logWbsInsertError("insert status", error); return null; }
  return mapWbsStatus(data);
}

export async function updateWbsStatus(id: string, patch: { name?: string; color?: string }): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row: Record<string, any> = {};
  if (patch.name !== undefined) row.name = patch.name;
  if (patch.color !== undefined) row.color = patch.color;
  const { error, count } = await supabase!.from("wbs_statuses").update(row, { count: "exact" }).eq("id", id);
  return checkWbsWrite("update status", error, count);
}

/** ステータスの並び順を、渡した順に振り直す */
export async function reorderWbsStatuses(orderedIds: string[]): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  const results = await Promise.all(orderedIds.map((id, i) =>
    supabase!.from("wbs_statuses").update({ sort_order: i * WBS_SORT_GAP }, { count: "exact" }).eq("id", id),
  ));
  return results.every(r => checkWbsWrite("reorder statuses", r.error, r.count));
}

/**
 * ステータスを消す。行で使われているときは、先に該当する行を移し先へ付け替える
 * （付け替えずに消すと status_id が空になり、どのステータスだったかが失われる）。
 * includeUnset: status_id が空の行（画面では先頭のステータスとして扱っている）も一緒に移す。
 *   先頭のステータスを消すときに true を渡す。
 */
export async function deleteWbsStatus(input: {
  sheetId: string; statusId: string; moveToId: string | null; includeUnset: boolean;
}): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  if (input.moveToId) {
    const { error } = await supabase!.from("wbs_items")
      .update({ status_id: input.moveToId }).eq("wbs_sheet_id", input.sheetId).eq("status_id", input.statusId);
    if (!checkWbsWrite("move items to status", error)) return false;
    if (input.includeUnset) {
      const { error: e2 } = await supabase!.from("wbs_items")
        .update({ status_id: input.moveToId }).eq("wbs_sheet_id", input.sheetId).is("status_id", null);
      if (!checkWbsWrite("move unset items to status", e2)) return false;
    }
  }
  const { error, count } = await supabase!.from("wbs_statuses").delete({ count: "exact" }).eq("id", input.statusId);
  return checkWbsWrite("delete status", error, count);
}

// ── 行 ────────────────────────────────────────────────────────

/** そのWBSの行を全部取る。木の形への組み立ては画面側（wbsCalc.buildWbsRows）で行う */
export async function loadWbsItems(sheetId: string): Promise<WbsItem[]> {
  if (!isSupabaseEnabled || !sheetId) return [];
  const { data, error } = await supabase!
    .from("wbs_items").select("*").eq("wbs_sheet_id", sheetId)
    .order("sort_order", { ascending: true })
    .order("id", { ascending: true });
  if (error) { console.error("[wbs] load items failed:", error.message); return []; }
  return (data ?? []).map(mapWbsItem);
}

export async function createWbsItem(input: {
  sheetId: string; parentId: string | null; level: number; name: string; statusId: string | null; sortOrder: number;
}): Promise<WbsItem | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_items").insert({
    wbs_sheet_id: input.sheetId,
    parent_id: input.parentId,
    level: input.level,
    name: input.name,
    status_id: input.statusId,
    sort_order: input.sortOrder,
  }).select().single();
  if (error || !data) { logWbsInsertError("insert item", error); return null; }
  return mapWbsItem(data);
}

/** 画面の WbsItem 形（camelCase）を受け取り、変更分だけを DB 形へ移して更新する */
export async function updateWbsItem(id: string, patch: Partial<WbsItem>): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const row: Record<string, any> = { updated_at: new Date().toISOString() };
  if (patch.name !== undefined)      row.name = patch.name;
  if (patch.assignee !== undefined)  row.assignee = patch.assignee;
  if (patch.startDate !== undefined) row.start_date = patch.startDate || null;
  if (patch.endDate !== undefined)   row.end_date = patch.endDate || null;
  if (patch.progress !== undefined)  row.progress = Math.max(0, Math.min(100, Math.round(patch.progress)));
  if (patch.statusId !== undefined)  row.status_id = patch.statusId;
  if (patch.note !== undefined)      row.note = patch.note;
  if (patch.parentId !== undefined)  row.parent_id = patch.parentId;
  if (patch.sortOrder !== undefined) row.sort_order = patch.sortOrder;
  const { error, count } = await supabase!.from("wbs_items").update(row, { count: "exact" }).eq("id", id);
  return checkWbsWrite("update item", error, count);
}

/** 行を消す。下の行と紐づけは on delete cascade で一緒に消える */
export async function deleteWbsItem(id: string): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  const { error, count } = await supabase!.from("wbs_items").delete({ count: "exact" }).eq("id", id);
  return checkWbsWrite("delete item", error, count);
}

/** 行をまとめて消す。それぞれの下の行と紐づけは on delete cascade で一緒に消える */
export async function deleteWbsItems(ids: string[]): Promise<boolean> {
  if (!isSupabaseEnabled || ids.length === 0) return true;
  // id を並べすぎるとURLが長くなりすぎるので、分けて送る
  for (let i = 0; i < ids.length; i += 100) {
    const { error, count } = await supabase!.from("wbs_items").delete({ count: "exact" }).in("id", ids.slice(i, i + 100));
    if (!checkWbsWrite("delete items", error, count)) return false;
  }
  return true;
}

/** 中点が潰れたときの採番し直し。渡した順に間隔を空けて振り直す */
export async function renumberWbsItems(orderedIds: string[]): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  const results = await Promise.all(orderedIds.map((id, i) =>
    supabase!.from("wbs_items").update({ sort_order: i * WBS_SORT_GAP }, { count: "exact" }).eq("id", id),
  ));
  return results.every(r => checkWbsWrite("renumber items", r.error, r.count));
}

// ── 休日（土日のほかに休みにする日） ──────────────────────────
// 範囲は2つ。wbs_sheet_id が null なら「そのプロジェクトの全WBS」、値があれば「そのWBSだけ」。

/** そのWBSで有効な休日（全WBSに適用のものと、そのWBSだけのもの）を日付順で取る */
export async function loadWbsHolidays(projectId: string, sheetId: string): Promise<WbsHoliday[]> {
  if (!isSupabaseEnabled || !projectId) return [];
  const { data, error } = await supabase!
    .from("wbs_holidays").select("*").eq("project_id", projectId)
    .or(`wbs_sheet_id.is.null,wbs_sheet_id.eq.${sheetId}`)
    .order("holiday_date", { ascending: true })
    .order("id", { ascending: true });
  if (error) { console.error("[wbs] load holidays failed:", error.message); return []; }
  return (data ?? []).map(mapWbsHoliday);
}

/**
 * 休日をまとめて足す（1件の追加も CSV の取り込みもここを通す）。
 * sheetId が null なら全WBSに適用、値があればそのWBSだけ。
 */
export async function createWbsHolidays(
  projectId: string, sheetId: string | null, rows: { date: string; name: string }[],
): Promise<boolean> {
  if (!isSupabaseEnabled || rows.length === 0) return true;
  const { error } = await supabase!.from("wbs_holidays")
    .insert(rows.map(r => ({ project_id: projectId, wbs_sheet_id: sheetId, holiday_date: r.date, name: r.name })));
  if (error) { logWbsInsertError("insert holidays", error); return false; }
  return true;
}

export async function deleteWbsHoliday(id: string): Promise<boolean> {
  if (!isSupabaseEnabled) return true;
  const { error, count } = await supabase!.from("wbs_holidays").delete({ count: "exact" }).eq("id", id);
  return checkWbsWrite("delete holiday", error, count);
}

// ── 行とチケットの紐づけ ──────────────────────────────────────

/**
 * そのWBSの紐づけを全部取り、行ごとにまとめる（行の id → チケットの id の配列）。
 * 行の id を in で並べると行数が多いときにURLが長くなりすぎるので、wbs_items を内部結合して絞る。
 */
export async function loadWbsItemTickets(sheetId: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!isSupabaseEnabled || !sheetId) return map;
  const { data, error } = await supabase!
    .from("wbs_item_tickets").select("wbs_item_id, ticket_id, created_at, wbs_items!inner(wbs_sheet_id)")
    .eq("wbs_items.wbs_sheet_id", sheetId)
    .order("created_at", { ascending: true })
    .order("ticket_id", { ascending: true });
  if (error) { console.error("[wbs] load item tickets failed:", error.message); return map; }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of (data ?? []) as any[]) {
    const list = map.get(r.wbs_item_id);
    if (list) list.push(r.ticket_id); else map.set(r.wbs_item_id, [r.ticket_id]);
  }
  return map;
}

/** 紐づけを足す。すでにある組み合わせは無視する（同じ紐づけを2回登録しない） */
export async function addWbsItemTickets(itemId: string, ticketIds: string[]): Promise<boolean> {
  if (!isSupabaseEnabled || ticketIds.length === 0) return true;
  const { error } = await supabase!.from("wbs_item_tickets")
    .upsert(ticketIds.map(id => ({ wbs_item_id: itemId, ticket_id: id })), { onConflict: "wbs_item_id,ticket_id", ignoreDuplicates: true });
  if (error) { logWbsInsertError("add item tickets", error); return false; }
  return true;
}

/** 紐づけを外す。行もチケットも残る */
export async function removeWbsItemTickets(itemId: string, ticketIds: string[]): Promise<boolean> {
  if (!isSupabaseEnabled || ticketIds.length === 0) return true;
  const { error, count } = await supabase!.from("wbs_item_tickets").delete({ count: "exact" }).eq("wbs_item_id", itemId).in("ticket_id", ticketIds);
  return checkWbsWrite("remove item tickets", error, count);
}

// ── インポート（Excel / CSV から行をまとめて取り込む） ────────

/** 1回の登録でまとめて送る行数。多すぎるとリクエストが大きくなりすぎる */
const IMPORT_CHUNK = 300;
/** インポートで追加するステータスの色（名前しか分からないので、あとから「ステータス設定」で変える） */
const IMPORTED_STATUS_COLOR = "#E0F2FE";

/**
 * 読み取った行をまとめて登録する。
 *   replace: true なら、いまある行（とチケットの紐づけ）を先にすべて消す
 *   newStatuses: このWBSにまだ無いステータスの名前。先に追加してから行に付ける
 * 行の id は読み取りの時点で採番してあるので、親子の関係ごと一度に登録できる。
 * 上の段から順に送る（親が先に入っていないと、子の登録が外部キーで弾かれる）。
 * 途中で失敗したら false を返す（そこまでに入った分は残る）。
 */
export async function importWbsItems(input: {
  sheetId: string;
  replace: boolean;
  items: WbsImportItem[];
  statuses: WbsStatus[];
  newStatuses: string[];
  /** 大項目を積み始める並び順（追加のときは、いまある大項目の末尾） */
  baseSortOrder: number;
  ticketIdByNumber: ReadonlyMap<string, string>;
}): Promise<boolean> {
  if (!isSupabaseEnabled) return false;
  const { sheetId } = input;

  if (input.replace) {
    const { error } = await supabase!.from("wbs_items").delete().eq("wbs_sheet_id", sheetId);
    if (!checkWbsWrite("import: clear items", error)) return false;
  }

  // ステータスの名前 → id。足りないものは末尾に追加する
  const statusIdByName = new Map(input.statuses.map(s => [s.name, s.id]));
  if (input.newStatuses.length > 0) {
    const last = input.statuses.length ? input.statuses[input.statuses.length - 1].sortOrder : -WBS_SORT_GAP;
    const { data, error } = await supabase!.from("wbs_statuses")
      .insert(input.newStatuses.map((name, i) => ({
        wbs_sheet_id: sheetId, name, color: IMPORTED_STATUS_COLOR, sort_order: last + (i + 1) * WBS_SORT_GAP,
      }))).select();
    if (error) { logWbsInsertError("import: insert statuses", error); return false; }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    for (const r of (data ?? []) as any[]) statusIdByName.set(r.name, r.id);
  }
  const firstStatusId = input.statuses[0]?.id ?? null;

  // 並び順はファイルに出てきた順。大項目だけは、いまある行の後ろに積む
  const rows = input.items.map((it, index) => ({
    id: it.id,
    wbs_sheet_id: sheetId,
    parent_id: it.parentId,
    level: it.level,
    name: it.name,
    assignee: it.assignee,
    start_date: it.startDate || null,
    end_date: it.endDate || null,
    progress: it.progress,
    status_id: (it.statusName ? statusIdByName.get(it.statusName) : undefined) ?? firstStatusId,
    note: it.note,
    sort_order: (it.level === 1 ? input.baseSortOrder : 0) + index * WBS_SORT_GAP,
  }));
  for (const level of [1, 2, 3]) {
    const batch = rows.filter(r => r.level === level);
    for (let i = 0; i < batch.length; i += IMPORT_CHUNK) {
      const { error } = await supabase!.from("wbs_items").insert(batch.slice(i, i + IMPORT_CHUNK));
      if (error) { logWbsInsertError("import: insert items", error); return false; }
    }
  }

  // チケットの紐づけ。このプロジェクトに無い番号は飛ばす
  const links: { wbs_item_id: string; ticket_id: string }[] = [];
  for (const it of input.items) {
    const ids = new Set(it.ticketNumbers.map(n => input.ticketIdByNumber.get(n)).filter((v): v is string => !!v));
    ids.forEach(ticket_id => links.push({ wbs_item_id: it.id, ticket_id }));
  }
  for (let i = 0; i < links.length; i += IMPORT_CHUNK) {
    const { error } = await supabase!.from("wbs_item_tickets")
      .upsert(links.slice(i, i + IMPORT_CHUNK), { onConflict: "wbs_item_id,ticket_id", ignoreDuplicates: true });
    if (error) { logWbsInsertError("import: insert item tickets", error); return false; }
  }
  return true;
}


// ── バックアップ・反映・アーカイブ（KAIZEN2611-004） ─────────
// 一覧と DB にある中身は画面から直接読む（RLS で、そのWBSを見られる人だけ）。
// Storage へ移した中身の取り出し・反映・アーカイブは api/wbs/[action].ts を通す（権限は DB の関数が確かめる）。

/** そのWBSのバックアップの一覧（新しい順）。中身は含まない */
export async function loadWbsSnapshots(sheetId: string): Promise<WbsSnapshotMeta[]> {
  if (!isSupabaseEnabled || !sheetId) return [];
  const { data, error } = await supabase!
    .from("wbs_snapshots").select("id, wbs_sheet_id, taken_at, kind, storage_path").eq("wbs_sheet_id", sheetId)
    .order("taken_at", { ascending: false })
    .order("id", { ascending: false });
  if (error) { console.error("[wbs] load snapshots failed:", error.message); return []; }
  return (data ?? []).map(mapWbsSnapshotMeta);
}

/** いまの版の番号（過去の時点の表示を始めたときに覚えておき、反映のときに DB が比べる） */
export async function loadWbsEditVersion(sheetId: string): Promise<number | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_sheets").select("edit_version").eq("id", sheetId).maybeSingle();
  if (error || !data) { console.error("[wbs] load edit version failed:", error?.message); return null; }
  return Number((data as { edit_version?: number }).edit_version ?? 0);
}

/** 日付の一覧に出す名前。例「2026/11/10 3:00」「2026/11/17 14:05 反映前に保存」「2026/11/26 10:12 APIで更新する前に保存」 */
export function wbsSnapshotLabel(meta: WbsSnapshotMeta): string {
  const d = new Date(meta.takenAt);
  const text = `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, "0")}/${String(d.getDate()).padStart(2, "0")} ${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (meta.kind === "before_restore") return `${text} 反映前に保存`;
  if (meta.kind === "before_api") return `${text} APIで更新する前に保存`;
  return text;
}

/** バックアップの中身（DB の jsonb の形）を、画面で表示する形に直す */
export function parseWbsSnapshotContent(sheetId: string, raw: unknown): WbsSnapshotContent {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = (raw ?? {}) as any;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const arr = (v: unknown): any[] => (Array.isArray(v) ? v : []);
  const links = new Map<string, string[]>();
  for (const t of arr(r.item_tickets)) {
    if (!t?.wbs_item_id || !t?.ticket_id) continue;
    const list = links.get(t.wbs_item_id);
    if (list) list.push(t.ticket_id); else links.set(t.wbs_item_id, [t.ticket_id]);
  }
  return {
    items: arr(r.items).map(i => mapWbsItem({ ...i, wbs_sheet_id: sheetId })),
    statuses: arr(r.statuses).map(st => mapWbsStatus({ ...st, wbs_sheet_id: sheetId })),
    links,
    holidays: arr(r.holidays).filter(h => h?.holiday_date).map(h => ({ date: String(h.holiday_date), name: String(h.name ?? "") })),
  };
}

type WbsApiResult<T> = { ok: true; data: T } | { ok: false; error: string; code?: string; detail?: Record<string, unknown> };

/**
 * `api/wbs/[action]` を呼ぶ。認証はログイン中ユーザーのアクセストークン。
 * Vite の開発サーバーは api/ を実行しないため、`npm run dev` ではHTMLが返る（その旨を伝える）。
 */
async function postWbsApi<T>(action: "snapshot" | "restore" | "archive" | "unarchive" | "purge" | "proposal-apply" | "proposal-reject" | "apply-ops" | "delete" | "undelete" | "proposal-share"
  | "proposal-review-candidates" | "proposal-review-request" | "proposal-review-answer" | "proposal-review-cancel" | "proposal-review-resolve", body: unknown): Promise<WbsApiResult<T>> {
  if (!isSupabaseEnabled) return { ok: false, error: "Supabase が設定されていません" };
  const { data: { session } } = await supabase!.auth.getSession();
  if (!session?.access_token) return { ok: false, error: "ログインが必要です" };
  let res: Response;
  try {
    res = await fetch(`/api/wbs/${action}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
      body: JSON.stringify(body),
    });
  } catch {
    return { ok: false, error: "サーバーに接続できませんでした" };
  }
  const raw = await res.text();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try { json = raw ? JSON.parse(raw) : null; } catch { /* HTML が返った */ }
  if (json === null) {
    return { ok: false, error: "APIサーバーが応答しませんでした。ローカルの開発サーバー（npm run dev）ではAPIが動かないため、デプロイした環境で操作してください" };
  }
  if (!res.ok) return { ok: false, error: json?.error || "リクエストに失敗しました", code: json?.code, detail: json };
  return { ok: true, data: json as T };
}

/** バックアップの中身を読む。DB にあるものは直接、Storage へ移したものは API から取り出す */
export async function loadWbsSnapshotContent(meta: WbsSnapshotMeta): Promise<{ ok: true; content: WbsSnapshotContent } | { ok: false; error: string }> {
  if (!isSupabaseEnabled) return { ok: false, error: "Supabase が設定されていません" };
  if (!meta.inStorage) {
    const { data, error } = await supabase!.from("wbs_snapshots").select("data").eq("id", meta.id).maybeSingle();
    if (error || !data) return { ok: false, error: error?.message || "バックアップが見つかりません" };
    const raw = (data as { data: unknown }).data;
    // 一覧を読んだあとに Storage へ移された（data が空になった）ときは、下の API から取り出す
    if (raw) return { ok: true, content: parseWbsSnapshotContent(meta.sheetId, raw) };
  }
  const r = await postWbsApi<{ data: unknown }>("snapshot", { snapshotId: meta.id });
  if (!r.ok) return { ok: false, error: r.error };
  return { ok: true, content: parseWbsSnapshotContent(meta.sheetId, r.data.data) };
}

/** 反映を止めたとき（ほかの人の編集）の、編集した人と時刻 */
export interface WbsRestoreConflict { editedByName: string; editedAt: string | null }

/**
 * その時点に戻す（反映）。expectedVersion は表示を始めたときの版の番号。
 * DB が、版の番号の比較・反映前の保存・戻す処理を1回の処理で行う。
 */
export async function restoreWbsSnapshot(snapshotId: string, expectedVersion: number): Promise<
  { ok: true } | { ok: false; conflict: WbsRestoreConflict } | { ok: false; conflict?: undefined; error: string }
> {
  const r = await postWbsApi<{ version: number }>("restore", { snapshotId, expectedVersion });
  if (r.ok) return { ok: true };
  if (r.code === "conflict") {
    return { ok: false, conflict: { editedByName: String(r.detail?.editedByName ?? ""), editedAt: (r.detail?.editedAt as string | null) ?? null } };
  }
  return { ok: false, error: r.error };
}

/** WBSをアーカイブする（中身とバックアップを圧縮して Storage へ移し、一覧から外す） */
export async function archiveWbsSheet(sheetId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await postWbsApi("archive", { sheetId });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/**
 * KAIZEN2611-022 WBSを削除する（論理削除）。中身とバックアップを圧縮して保管し、「削除済み」から元に戻せる。
 * code: "locked"（ロック中）・"missing"（SQL 未適用）など
 */
export async function softDeleteWbsSheet(sheetId: string): Promise<{ ok: true } | { ok: false; error: string; code?: string }> {
  const r = await postWbsApi("delete", { sheetId });
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code };
}

/** KAIZEN2611-022 削除したWBSを元に戻す（行・ステータス・紐づけ・休日・バックアップの履歴が元の id のまま戻る） */
export async function undeleteWbsSheet(sheetId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await postWbsApi("undelete", { sheetId });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/** アーカイブから戻す（中身とバックアップの履歴が戻る） */
export async function unarchiveWbsSheet(sheetId: string): Promise<{ ok: true } | { ok: false; error: string }> {
  const r = await postWbsApi("unarchive", { sheetId });
  return r.ok ? { ok: true } : { ok: false, error: r.error };
}

/**
 * 削除したWBSの、Storage に残ったファイル（1年たったバックアップ・アーカイブ）を消す。
 * DB のバックアップは WBS の削除で一緒に消える（on delete cascade）
 */
export async function purgeWbsSheetFiles(projectId: string, sheetId: string): Promise<boolean> {
  const r = await postWbsApi("purge", { projectId, sheetId });
  if (!r.ok) console.error("[wbs] purge files failed:", r.error);
  return r.ok;
}

// ── KAIZEN2611-015 AI からの更新の案 ─────────────────────────────

/** AI が API（POST /api/v1/wbs-proposal）で預けた更新の案。読めるのは、その WBS を見られる人（RLS） */
export interface WbsProposal {
  id: string;
  sheetId: string;
  /** wbs_api_apply に渡す形の操作（wbsDiff.ts の WbsDiffOp） */
  ops: WbsDiffOp[];
  /**
   * KAIZEN202612-015 反映したときに書き込む行のログ（op: "log"）。name は案を作ったときの行の名前、text は送られた文字。
   * 列が無い環境（SQL 未適用）・ログの無い案は空
   */
  logs: { itemId: string; name: string; text: string }[];
  changes: string[];
  warnings: string[];
  /** 案を作ったときの版の番号 */
  baseVersion: number;
  createdByName: string;
  apiKeyName: string;
  status: "pending" | "applied" | "rejected";
  createdAt: string;
  /** KAIZEN202612-027 確認依頼中か（反映待ちの一覧を読んだときだけ入れる。それ以外は false） */
  reviewing: boolean;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapWbsProposal(r: any): WbsProposal {
  return {
    id: String(r.id), sheetId: String(r.wbs_sheet_id),
    ops: Array.isArray(r.ops) ? (r.ops as WbsDiffOp[]) : [],
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    logs: Array.isArray(r.logs) ? r.logs.map((l: any) => ({ itemId: String(l?.item_id ?? ""), name: String(l?.name ?? ""), text: String(l?.text ?? "") })) : [],
    changes: Array.isArray(r.changes) ? r.changes.map(String) : [],
    warnings: Array.isArray(r.warnings) ? r.warnings.map(String) : [],
    baseVersion: Number(r.base_version ?? 0),
    createdByName: String(r.created_by_name ?? ""), apiKeyName: String(r.api_key_name ?? ""),
    status: r.status === "applied" || r.status === "rejected" ? r.status : "pending",
    createdAt: String(r.created_at ?? ""),
    reviewing: false,
  };
}

/** 反映していない案（新しい順）。テーブルが無い環境（SQL 未適用）では空を返す */
export async function loadWbsPendingProposals(sheetId: string): Promise<WbsProposal[]> {
  if (!isSupabaseEnabled || !sheetId) return [];
  const { data, error } = await supabase!.from("wbs_proposals").select("*")
    .eq("wbs_sheet_id", sheetId).eq("status", "pending")
    .order("created_at", { ascending: false }).order("id", { ascending: true });
  if (error) return [];
  const list = (data ?? []).map(mapWbsProposal);
  // KAIZEN202612-027 確認依頼中の案に印を付ける。テーブルが無い環境（SQL 未適用）では付けない
  if (list.length > 0) {
    const { data: reviews, error: rvErr } = await supabase!.from("wbs_proposal_reviews").select("proposal_id")
      .eq("wbs_sheet_id", sheetId).eq("status", "requested")
      .order("created_at", { ascending: true }).order("id", { ascending: true });
    if (!rvErr) {
      const ids = new Set((reviews ?? []).map(r => String((r as { proposal_id: string }).proposal_id)));
      for (const p of list) p.reviewing = ids.has(p.id);
    }
  }
  return list;
}

/** 案を1つ読む（反映済み・取り消し済みのものも読む。見られない・無いときは null） */
export async function loadWbsProposal(id: string): Promise<WbsProposal | null> {
  if (!isSupabaseEnabled || !id) return null;
  const { data, error } = await supabase!.from("wbs_proposals").select("*").eq("id", id).maybeSingle();
  if (error || !data) return null;
  return mapWbsProposal(data);
}

/**
 * KAIZEN202612-085 反映のときに、案が変える項目を今の値と比べてぶつかった項目（DB の wbs_proposal_prepare_ops が返す形）。
 *   field … name / assignee / start_date / end_date / progress / status_id / note / position（並べ替え。値は親の行の id）/
 *           insert（行の追加）/ row（行への変更）/ log（行のログ）
 *   kind  … value（値がぶつかった。「案の値にする／今の値を残す」を選べる）/ parent_deleted（親の行が消された）/ row_deleted（行が消された）
 *   base … 案を作ったときの値、current … 今の値、proposed … 案の値（DB の列の値の文字。空は null）
 *   token … 選んだ答えに入れて送り返す（反映の時点で今の値が変わっていないかを、DB が確かめる）
 */
export interface WbsProposalConflict {
  key: string;
  id: string;
  name: string;
  field: string;
  kind: "value" | "parent_deleted" | "row_deleted";
  choosable: boolean;
  base: string | null;
  current: string | null;
  proposed: string | null;
  token: string;
}

/** ぶつかった項目の選択。key → { choice: 案の値にする（proposal）／今の値を残す（current）, token } */
export type WbsConflictResolutions = Record<string, { choice: "proposal" | "current"; token: string }>;

type WbsApplyFailure = { ok: false; error: string; code?: string; conflicts?: WbsProposalConflict[] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapWbsConflicts(v: any): WbsProposalConflict[] | undefined {
  if (!Array.isArray(v)) return undefined;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  return v.map((c: any) => ({
    key: String(c?.key ?? ""), id: String(c?.id ?? ""), name: String(c?.name ?? ""), field: String(c?.field ?? ""),
    kind: c?.kind === "parent_deleted" || c?.kind === "row_deleted" ? c.kind : "value",
    choosable: c?.choosable === true,
    base: c?.base === null || c?.base === undefined ? null : String(c.base),
    current: c?.current === null || c?.current === undefined ? null : String(c.current),
    proposed: c?.proposed === null || c?.proposed === undefined ? null : String(c.proposed),
    token: String(c?.token ?? ""),
  })).filter(c => c.key);
}

/**
 * 案を反映する／取り消す。押した人の権限で、DB が案の変える項目を今の値と比べてから反映する（KAIZEN202612-085）。
 * 失敗の code … conflicts（ぶつかった項目がある。conflicts に一覧）/ stale（前の値を持たない案で、画面を開いたあとに WBS が変わった）/
 *               conflict（SQL を流す前の環境で、案のあとに WBS が変わった）
 * ops … KAIZEN202612-005 比べる画面で直した値を重ねた操作。渡したときは、案の ops の代わりにこれを反映する
 * opts.expectedVersion … 画面を開いたときの版の番号。opts.resolutions … ぶつかった項目の選択
 */
export async function decideWbsProposal(id: string, action: "apply" | "reject", ops?: WbsDiffOp[], opts?: {
  expectedVersion?: number | null; resolutions?: WbsConflictResolutions;
}): Promise<{ ok: true } | WbsApplyFailure> {
  const body: Record<string, unknown> = { proposalId: id };
  if (action === "apply") {
    if (ops) body.ops = ops;
    if (opts?.expectedVersion !== undefined && opts.expectedVersion !== null) body.expectedVersion = opts.expectedVersion;
    if (opts?.resolutions && Object.keys(opts.resolutions).length > 0) body.resolutions = opts.resolutions;
  }
  const r = await postWbsApi(action === "apply" ? "proposal-apply" : "proposal-reject", body);
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code, conflicts: mapWbsConflicts(r.detail?.conflicts) };
}

/**
 * KAIZEN202612-085 確認依頼の全員 OK でぶつかった項目があり、自動で反映しなかった依頼を、依頼した人が選んで反映する。
 * 反映するのは依頼の内容（直して OK の値を含む）。失敗の code は decideWbsProposal と同じ
 */
export async function resolveWbsProposalReview(reviewId: string, resolutions: WbsConflictResolutions, expectedVersion: number | null): Promise<{ ok: true } | WbsApplyFailure> {
  const body: Record<string, unknown> = { reviewId, resolutions };
  if (expectedVersion !== null) body.expectedVersion = expectedVersion;
  const r = await postWbsApi("proposal-review-resolve", body);
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code, conflicts: mapWbsConflicts(r.detail?.conflicts) };
}

/**
 * KAIZEN2611-016 インポートの「変わったところだけ反映する」。比べる画面で確かめた操作を、まとめて反映する。
 * expectedVersion はファイルを読んだときの版の番号。違えば DB が止める（code: conflict）
 */
export async function applyWbsOps(sheetId: string, expectedVersion: number, ops: WbsDiffOp[]): Promise<{ ok: true } | { ok: false; error: string; code?: string }> {
  const r = await postWbsApi("apply-ops", { sheetId, expectedVersion, ops });
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code };
}

// ── KAIZEN202612-006 案の見るだけのリンク ───────────────────────

/** リンクに保存する、発行した時点の比べる画面の表 */
export interface WbsProposalShareSnapshot {
  format: 1;
  model: WbsDiffModel;
  /** 画面で直していた値（「手で修正」の印に使う） */
  edits: WbsDiffEdits;
  warnings: string[];
  /** 案を受け取った日時（ISO） */
  receivedAt: string;
  /** 送った API 連携とキーの発行者 */
  source: string;
}

/** 見るだけのリンクを発行する（この WBS を編集できる人だけ。有効期限は発行から24時間） */
export async function shareWbsProposal(proposalId: string, snapshot: WbsProposalShareSnapshot): Promise<
  { ok: true; token: string; expiresAt: string } | { ok: false; error: string }
> {
  const r = await postWbsApi<{ token: string; expiresAt: string }>("proposal-share", { proposalId, snapshot });
  return r.ok ? { ok: true, token: r.data.token, expiresAt: r.data.expiresAt } : { ok: false, error: r.error };
}

export interface SharedWbsProposal {
  snapshot: WbsProposalShareSnapshot;
  projectName: string;
  sheetName: string;
  createdByName: string;
  createdAt: string;
  expiresAt: string;
}

/**
 * 見るだけのリンクの表を読む（ログイン不要）。
 * code: expired（期限切れ）/ applied（反映済み）/ rejected（取り消し済み）/ not_found（リンクが違う・WBS が削除された）
 */
export async function loadSharedWbsProposal(token: string): Promise<{ ok: true; data: SharedWbsProposal } | { ok: false; code: string; error: string }> {
  let res: Response;
  try {
    res = await fetch(`/api/wbs/proposal-shared?token=${encodeURIComponent(token)}`);
  } catch {
    return { ok: false, code: "network", error: "サーバーに接続できませんでした" };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try { json = await res.json(); } catch { /* HTML が返った */ }
  if (json === null) {
    return { ok: false, code: "network", error: "APIサーバーが応答しませんでした。ローカルの開発サーバー（npm run dev）ではAPIが動かないため、デプロイした環境で開いてください" };
  }
  if (!res.ok) return { ok: false, code: String(json?.code ?? ""), error: String(json?.error ?? "読み込みに失敗しました") };
  return {
    ok: true,
    data: {
      snapshot: json.snapshot as WbsProposalShareSnapshot,
      projectName: String(json.projectName ?? ""), sheetName: String(json.sheetName ?? ""),
      createdByName: String(json.createdByName ?? ""), createdAt: String(json.createdAt ?? ""), expiresAt: String(json.expiresAt ?? ""),
    },
  };
}

/**
 * KAIZEN202612-027 見るだけのリンクを開いたままの画面が、30秒ごとに案の状態を確かめる（表は受け取らない）。
 * 反映済みなら code: "applied"。通信の失敗は code: "network"（そのときは表示を変えない）
 */
export async function checkSharedWbsProposal(token: string): Promise<{ ok: true } | { ok: false; code: string; error: string }> {
  let res: Response;
  try {
    res = await fetch(`/api/wbs/proposal-shared?token=${encodeURIComponent(token)}&check=1`, { cache: "no-store" });
  } catch {
    return { ok: false, code: "network", error: "" };
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let json: any = null;
  try { json = await res.json(); } catch { /* HTML が返った */ }
  if (json === null) return { ok: false, code: "network", error: "" };
  if (!res.ok) return { ok: false, code: String(json?.code ?? ""), error: String(json?.error ?? "") };
  return { ok: true };
}

// ── KAIZEN202612-027 案の確認依頼（承認） ─────────────────────────
// テーブル・関数は supabase/add_wbs_proposal_reviews_KAIZEN202612-027.sql。読めるのは、その WBS を見られる人（RLS）。
// 依頼・OK・差し戻し・取り下げは api/wbs の proposal-review-* から（DB の関数が権限と状態を確かめる）。

export type WbsReviewAnswer = "pending" | "ok" | "returned";

export interface WbsProposalReview {
  id: string;
  proposalId: string;
  requestedBy: string | null;
  requestedByName: string;
  /** 依頼した時点の内容（直した値を重ねた操作）。全員の OK で、これを反映する */
  ops: WbsDiffOp[];
  /** 依頼した時点に直していた値（「手で修正」の印に使う） */
  edits: WbsDiffEdits;
  status: "requested" | "applied" | "returned" | "cancelled" | "failed";
  /** 反映できなかったときの理由（DB の reason） */
  failReason: string;
  createdAt: string;
  decidedAt: string | null;
  /** KAIZEN202612-037 依頼先（WBS を編集できる人）が直して OK できる依頼か。SQL 未適用の環境では false */
  allowReviewerEdit: boolean;
  /** KAIZEN202612-037 依頼の内容の版の番号。依頼先が直して OK するたびに1つ上がる（SQL 未適用の環境では null） */
  version: number | null;
  /** KAIZEN202612-037 行の id → 項目 → 直した人（依頼した人の直しも入る）。SQL 未適用の環境では空 */
  editedBy: Record<string, Record<string, { id: string; name: string }>>;
  answers: {
    reviewerId: string; reviewerName: string; answer: WbsReviewAnswer; reason: string; answeredAt: string | null;
    /** KAIZEN202612-037 担当の行がほかの人に直されたため、確認し直しになっている */
    recheck: boolean;
    /** KAIZEN202612-037 確認し直しの対象になった行の id */
    recheckItems: string[];
    /** KAIZEN202612-037 直して OK した日時 */
    editedAt: string | null;
  }[];
}

/**
 * 案のいちばん新しい確認依頼（終わったものも含む）。無い・テーブルが無い環境（SQL 未適用）・読めないときは null
 */
export async function loadWbsProposalReview(proposalId: string): Promise<WbsProposalReview | null> {
  if (!isSupabaseEnabled || !proposalId) return null;
  const { data, error } = await supabase!.from("wbs_proposal_reviews").select("*")
    .eq("proposal_id", proposalId)
    .order("created_at", { ascending: false }).order("id", { ascending: true })
    .limit(1);
  if (error || !data || data.length === 0) return null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const r = data[0] as any;
  const { data: answers, error: ansErr } = await supabase!.from("wbs_proposal_review_answers").select("*")
    .eq("review_id", r.id)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (ansErr) return null;
  const status = ["requested", "applied", "returned", "cancelled", "failed"].includes(r.status) ? r.status : "requested";
  return {
    id: String(r.id), proposalId: String(r.proposal_id),
    requestedBy: r.requested_by ? String(r.requested_by) : null, requestedByName: String(r.requested_by_name ?? ""),
    ops: Array.isArray(r.ops) ? (r.ops as WbsDiffOp[]) : [],
    edits: r.edits && typeof r.edits === "object" && !Array.isArray(r.edits) ? (r.edits as WbsDiffEdits) : {},
    status, failReason: String(r.fail_reason ?? ""),
    createdAt: String(r.created_at ?? ""), decidedAt: r.decided_at ? String(r.decided_at) : null,
    allowReviewerEdit: r.allow_reviewer_edit === true,
    version: Number.isInteger(r.version) ? Number(r.version) : null,
    editedBy: r.edited_by && typeof r.edited_by === "object" && !Array.isArray(r.edited_by) ? r.edited_by : {},
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    answers: (answers ?? []).map((a: any) => ({
      reviewerId: String(a.reviewer_id), reviewerName: String(a.reviewer_name ?? ""),
      answer: a.answer === "ok" || a.answer === "returned" ? a.answer : "pending",
      reason: String(a.reason ?? ""), answeredAt: a.answered_at ? String(a.answered_at) : null,
      recheck: a.recheck === true,
      recheckItems: Array.isArray(a.recheck_items) ? a.recheck_items.map((v: unknown) => String(v)) : [],
      editedAt: a.edited_at ? String(a.edited_at) : null,
    })),
  };
}

/** 依頼先の候補（この WBS を見られるプロジェクトのメンバー。本人は入らない） */
export async function loadWbsReviewCandidates(proposalId: string): Promise<{ ok: true; candidates: { id: string; name: string }[] } | { ok: false; error: string }> {
  const r = await postWbsApi<{ candidates: { id: string; name: string }[] }>("proposal-review-candidates", { proposalId });
  return r.ok ? { ok: true, candidates: Array.isArray(r.data.candidates) ? r.data.candidates : [] } : { ok: false, error: r.error };
}

/**
 * 確認を依頼する。ops・edits は依頼した時点の内容（固定して保存する）。
 * KAIZEN202612-037 allowReviewerEdit … 依頼先（WBS を編集できる人）が直して OK できる依頼にする
 */
export async function requestWbsProposalReview(proposalId: string, reviewerIds: string[], ops: WbsDiffOp[], edits: WbsDiffEdits, allowReviewerEdit = false): Promise<
  { ok: true } | { ok: false; error: string; code?: string }
> {
  const r = await postWbsApi("proposal-review-request", allowReviewerEdit
    ? { proposalId, reviewerIds, ops, edits, allowReviewerEdit: true }
    : { proposalId, reviewerIds, ops, edits });
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code };
}

/**
 * OK・差し戻し。result … answered（ほかの人の返事待ち）/ applied（全員の OK で反映した）/ returned（差し戻した）/
 * failed（全員 OK だが反映できなかった。failText に理由）
 *
 * KAIZEN202612-037 opts（依頼先が直せる依頼のときだけ渡す）
 *   version … 画面が読んだ依頼の版の番号。ops・edits … 直して OK のときの新しい内容と、自分が直した値（差し戻しでは送らない）
 *   失敗の code … version_changed（直して OK で、ほかの人が先に直した）/ recheck（担当の行が変わった。items に行の id）
 */
export async function answerWbsProposalReview(reviewId: string, answer: "ok" | "returned", reason?: string, opts?: {
  version?: number | null; ops?: WbsDiffOp[]; edits?: WbsDiffEdits;
}): Promise<
  { ok: true; result: string; failText: string | null; reason: string | null } | { ok: false; error: string; code?: string; items?: string[] }
> {
  const body: Record<string, unknown> = { reviewId, answer, reason: reason ?? "" };
  if (opts?.version !== undefined && opts.version !== null) body.version = opts.version;
  if (answer === "ok" && opts?.ops) { body.ops = opts.ops; body.edits = opts.edits ?? {}; }
  const r = await postWbsApi<{ result: string; failText: string | null; reason: string | null }>("proposal-review-answer", body);
  if (r.ok) return { ok: true, result: String(r.data.result ?? ""), failText: r.data.failText ?? null, reason: r.data.reason ?? null };
  const items = Array.isArray(r.detail?.items) ? (r.detail!.items as unknown[]).map(v => String(v)) : undefined;
  return { ok: false, error: r.error, code: r.code, items };
}

// ── KAIZEN202612-037 New の印 ─────────────────────────────────
// 確認依頼の全員の OK で反映したときに、担当の人ごとに行へ付く（wbs_item_news。読めるのは本人だけ）。
// WBS の画面に出したら「見た」として消す。画面はこの関数で読んだ印を出し続け、自動の読み直しでは読み直さない。

/**
 * そのWBSで自分に付いている New の行を読み、読んだ印を消す。テーブルが無い環境（SQL 未適用）・読めないときは空
 */
export async function takeWbsItemNews(sheetId: string): Promise<Set<string>> {
  const out = new Set<string>();
  if (!isSupabaseEnabled || !sheetId) return out;
  const { data, error } = await supabase!.from("wbs_item_news").select("id, wbs_item_id").eq("wbs_sheet_id", sheetId)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error || !data || data.length === 0) return out;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  for (const r of data as any[]) out.add(String(r.wbs_item_id));
  // id を並べすぎるとURLが長くなりすぎるので、分けて消す
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const ids = (data as any[]).map(r => String(r.id));
  for (let i = 0; i < ids.length; i += 100) {
    const { error: delErr } = await supabase!.from("wbs_item_news").delete().in("id", ids.slice(i, i + 100));
    if (delErr) { console.error("[wbs] delete item news failed:", delErr.message); break; }
  }
  return out;
}

/** 確認依頼を取り下げる（依頼した人だけ） */
export async function cancelWbsProposalReview(reviewId: string): Promise<{ ok: true } | { ok: false; error: string; code?: string }> {
  const r = await postWbsApi("proposal-review-cancel", { reviewId });
  return r.ok ? { ok: true } : { ok: false, error: r.error, code: r.code };
}

/**
 * 確認依頼の通知（ベル）の飛び先。mention_context は「wbsproposal:{WBSのid}:{案のid}」（api/_lib/wbsReviewNotify.ts）。
 * それ以外のお知らせは null
 */
export function parseWbsProposalMentionContext(ctx: string | null | undefined): { sheetId: string; proposalId: string } | null {
  const prefix = "wbsproposal:";
  if (!ctx || !ctx.startsWith(prefix)) return null;
  const [sheetId, proposalId] = ctx.slice(prefix.length).split(":");
  if (!sheetId || !proposalId) return null;
  return { sheetId, proposalId };
}

/** 案の画面のパス */
export function buildWbsProposalPath(projectSlug: string, sheetId: string, proposalId: string): string {
  return `/${encodeURIComponent(projectSlug)}/wbs/${encodeURIComponent(sheetId)}?proposal=${encodeURIComponent(proposalId)}`;
}

/** 自動で反映できなかった理由（DB の reason）を、画面に出す文にする */
export function wbsReviewFailText(reason: string): string {
  switch (reason) {
    // KAIZEN202612-085 依頼した人が、ぶつかった項目を選んで反映できる
    case "conflict": return "案が変える項目を、ほかの人が別の値に変えていたため";
    case "locked": return "WBS がロック中のため";
    case "archived": return "WBS がアーカイブ済みのため";
    case "forbidden": return "依頼した人に WBS を編集する権限が無いため";
    case "decided": return "案がすでに反映・取り消しされていたため";
    case "invalid": return "案の中に反映できない操作があったため";
    case "not_found": return "WBS か案が見つからなかったため";
    default: return "反映の処理でエラーが起きたため";
  }
}

// ── KAIZEN202612-012 行ごとのログ ──────────────────────────────
// テーブルと RLS は supabase/add_wbs_item_logs.sql。読む・書くのは、その WBS を見られる人。
// 編集・削除は書いた本人だけ（DB でも拒否する）。ログは版の番号（edit_version）を上げない。

export interface WbsItemLog {
  id: string;
  sheetId: string;
  itemId: string;
  /** 本文の HTML（RichEditor） */
  body: string;
  authorId: string | null;
  authorName: string;
  createdAt: string;
  updatedAt: string;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function mapWbsItemLog(r: any): WbsItemLog {
  return {
    id: String(r.id), sheetId: String(r.wbs_sheet_id), itemId: String(r.wbs_item_id),
    body: String(r.body ?? ""), authorId: r.author_id ? String(r.author_id) : null, authorName: String(r.author_name ?? ""),
    createdAt: String(r.created_at ?? ""), updatedAt: String(r.updated_at ?? ""),
  };
}

/**
 * そのWBSの行ごとのログの件数（行の id → 件数）。
 * テーブルが無い環境（SQL 未適用）など、読めなかったときは null を返す（画面はログのボタンを出さない）
 */
export async function loadWbsItemLogCounts(sheetId: string): Promise<Map<string, number> | null> {
  if (!isSupabaseEnabled || !sheetId) return null;
  const { data, error } = await supabase!.from("wbs_item_logs").select("wbs_item_id")
    .eq("wbs_sheet_id", sheetId)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) { console.error("[wbs] load item log counts failed:", error.message); return null; }
  const map = new Map<string, number>();
  for (const r of (data ?? []) as { wbs_item_id: string }[]) map.set(r.wbs_item_id, (map.get(r.wbs_item_id) ?? 0) + 1);
  return map;
}

/** 1行ぶんのログ（古い順）。読めなかったときは null */
export async function loadWbsItemLogs(sheetId: string, itemId: string): Promise<WbsItemLog[] | null> {
  if (!isSupabaseEnabled || !sheetId || !itemId) return null;
  const { data, error } = await supabase!.from("wbs_item_logs").select("*")
    .eq("wbs_sheet_id", sheetId).eq("wbs_item_id", itemId)
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  if (error) { console.error("[wbs] load item logs failed:", error.message); return null; }
  return (data ?? []).map(mapWbsItemLog);
}

/** ログを登録する。書いた人は自分（RLS が author_id = 自分 でなければ拒否する） */
export async function createWbsItemLog(input: {
  sheetId: string; itemId: string; body: string; authorId: string; authorName: string;
}): Promise<WbsItemLog | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_item_logs").insert({
    wbs_sheet_id: input.sheetId, wbs_item_id: input.itemId, body: input.body,
    author_id: input.authorId, author_name: input.authorName,
  }).select("*").single();
  if (error || !data) { logWbsInsertError("create item log", error); return null; }
  return mapWbsItemLog(data);
}

/**
 * ログの本文を直す。更新日時は DB のトリガーが入れる。本人以外のログは RLS で 0 件になり、null を返す。
 * 画面は自分のログにだけ「編集」を出すので、0 件は WBS の権限で止められたもの（KAIZEN202612-036）として扱う
 */
export async function updateWbsItemLog(id: string, body: string): Promise<WbsItemLog | null> {
  if (!isSupabaseEnabled) return null;
  const { data, error } = await supabase!.from("wbs_item_logs").update({ body }).eq("id", id).select("*").maybeSingle();
  if (error || !data) { checkWbsWrite("update item log", error, error ? undefined : 0); return null; }
  return mapWbsItemLog(data);
}

/** ログを消す。本人以外のログは RLS で 0 件になり、false を返す（0 件は更新と同じく権限のエラーとして扱う） */
export async function deleteWbsItemLog(id: string): Promise<boolean> {
  if (!isSupabaseEnabled) return false;
  const { data, error } = await supabase!.from("wbs_item_logs").delete().eq("id", id).select("id");
  return checkWbsWrite("delete item log", error, error ? undefined : (data ?? []).length);
}
