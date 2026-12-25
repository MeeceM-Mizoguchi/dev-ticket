// KAIZEN202612-090-1 議事録・Wiki・クライアントのメモ・ナレッジノートに、AI が MD を取り込む API の本体。
//
//   POST /api/v1/doc-import
//   { "kind": "minutes" | "wiki" | "client-notes" | "knowledge",
//     "folderId": "…（任意。フォルダの中に入れるとき）",
//     "parentPageId": "…（任意。kind が wiki のときだけ。そのページの子ページにするとき。folderId とは一緒に送れない）",
//     "clientId": "…（kind が client-notes のときだけ。必須）",
//     "items": [ { "title": "…", "markdown": "…" }, … ] }   … 1件ずつでも、まとめてでも（MAX_IMPORT_ITEMS 件まで）
//
// 振り分けと APIキーの認証は api/v1/[resource].ts が行い、ここは中身だけを持つ（write / full のキーだけ）。
//
// ★ 画面の MD 取り込みと同じ中身にする ★
//   画面の「MDファイルから作成」「一括MD取り込み」「MDファイルをアップロード」は、ファイル1つを1件にする。
//   ここでは items の1件を「ファイル1つ」として扱い、title を「ファイル名（拡張子なし）」として読む。
//   変換は画面と同じ部品の写し（api/_lib/md/。API は src/ を読み込めないため）を使う:
//     ・議事録・クライアントのメモ … src/app/lib/minutesMdImport.ts の markdownToMinute と同じ
//       （先頭の見出しをタイトルに、前置きの「日時:」「出席者:」を開催日・出席者に移す）
//     ・Wiki                     … src/app/lib/wikiMdImport.ts と同じ（タイトルはファイル名、本文はそのまま変換）
//     ・ナレッジノート             … src/app/lib/knowledge/knowledgeService.ts の importSource と同じ（原文と分割）
//       ただし検索用の索引（ベクトル）はブラウザでしか作れないので作らない。画面の「索引を作成」で作る
//       （画面でも、索引が作れないときは同じく「索引なし」で保存している）。
//
// ★ 取り込める人・取り込み先 ★（API は service_role で書くので RLS が効かない。画面と同じ決まりをここで見る）
//   キーを発行した人（api_keys.created_by。resolveKeyOwner）で、画面と同じく判定する:
//     ・議事録   … owner・admin、または project_member_permissions の minutesPermission が「編集」
//     ・Wiki     … owner・admin、または wikiPermission が「編集」
//     ・クライアントのメモ … owner・admin・project-manager（ClientNotesPage の canEdit と同じ）。
//                   クライアントは、キーのプロジェクトと同じ組織のものだけ（ほかの組織のクライアントは見つからない扱い）
//     ・ナレッジノート … そのプロジェクトに参加している人（can_user_access_project）。プランでナレッジノートが使えること
//   フォルダは、取り込み先（キーのプロジェクト・指定したクライアント）のものだけ。
//   公開範囲が「指定したメンバーのみ」のフォルダ（議事録・クライアントのメモ）は、その人が見られるときだけ入れられる。
import type { SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";
import type { ApiKeyRow } from "./apiKeyAuth.js";
import { resolveKeyOwner, type KeyOwner } from "./research.js";
import { accessForOwner } from "./researchSearch.js";
import { parseMarkdown } from "./md/parse.js";
import { mdBlocksToHtml } from "./md/toHtml.js";
import { chunkMarkdown, normalizeText } from "./md/knowledgeChunk.js";

export const DOC_IMPORT_KINDS = ["minutes", "wiki", "client-notes", "knowledge"] as const;
export type DocImportKind = typeof DOC_IMPORT_KINDS[number];

/** 1回で取り込める件数 */
export const MAX_IMPORT_ITEMS = 50;
/** 1件の MD の長さ（src/app/lib/markdown/index.ts の MD_MAX_LENGTH と同じ） */
const MD_MAX_LENGTH = 200_000;
/** タイトルの長さ */
const MAX_TITLE_LENGTH = 500;
/** ナレッジノートの1件の上限（knowledgeService.ts の KNOWLEDGE_FILE_MAX_BYTES と同じ） */
const KNOWLEDGE_MAX_BYTES = 2 * 1024 * 1024;
/** ナレッジノートの分割を一度に保存する数（knowledgeService.ts の CHUNK_INSERT_BATCH と同じ） */
const CHUNK_INSERT_BATCH = 200;

const KIND_LABEL: Record<DocImportKind, string> = {
  minutes: "議事録", wiki: "Wiki", "client-notes": "クライアントのメモ", knowledge: "ナレッジノート",
};

// ── MD → HTML（src/app/lib/markdown/index.ts の markdownFileToHtml と同じ） ──
function markdownFileToHtml(text: string): string | null {
  if (!text || text.length > MD_MAX_LENGTH) return null;
  const blocks = parseMarkdown(text);
  if (!blocks.length) return null;
  return mdBlocksToHtml(blocks);
}

// ── 議事録の前置きの読み取り（src/app/lib/minutesMdImport.ts と、使っている src/app/lib/mdImport/parseCommon.ts の写し） ──
function toHalfWidth(s: string): string {
  return s
    .replace(/[Ａ-Ｚａ-ｚ０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/[：]/g, ":")
    .replace(/[／]/g, "/")
    .replace(/[－−―]/g, "-")
    .replace(/[．]/g, ".")
    .replace(/　/g, " ");
}
function normalizeKey(s: string): string {
  return toHalfWidth(s).toLowerCase().replace(/[\s_*`]/g, "");
}
function normalizeMemberValue(s: string): string {
  return toHalfWidth(s).toLowerCase().replace(/\s/g, "");
}
function splitKeyValue(raw: string): { key: string; value: string } | null {
  const m = /^([^:：]{1,24})[:：]\s*([\s\S]*)$/.exec(raw.trim());
  if (!m) return null;
  return { key: m[1].trim(), value: m[2].trim() };
}
function matchMember(raw: string, memberNames: string[]): string | null {
  const name = raw.trim();
  if (!name) return null;
  if (memberNames.length === 0) return name;
  const exact = memberNames.find(m => m === name);
  if (exact) return exact;
  const key = normalizeMemberValue(name);
  return memberNames.find(m => normalizeMemberValue(m) === key) ?? null;
}

const DATE_KEYS = new Set([
  "日時", "日付", "開催日", "開催日時", "開催", "実施日", "実施日時", "会議日", "会議日時",
  "date", "meetingdate", "datetime",
]);
const ATTENDEE_KEYS = new Set([
  "出席者", "出席", "参加者", "参加", "参加メンバー", "出席メンバー", "メンバー", "同席者",
  "attendees", "attendee", "participants", "members",
]);
const META_SCAN_LINES = 15;
const HEADING_RE = /^ {0,3}(#{1,6})[ \t]+(.*?)[ \t]*#*[ \t]*$/;
const BULLET_RE = /^ {0,3}[-*+][ \t]+(.+?)[ \t]*$/;
const TABLE_ROW_RE = /^ {0,3}\|([^|]+)\|([^|]*)\|\s*$/;
const ATTENDEE_SPLIT_RE = /[、,，;；\/・･｜|]+/;

function stripDecoration(s: string): string {
  return s.replace(/[*_`]/g, "").trim();
}
function toIsoDate(y: string, mo: string, d: string): string | null {
  const year = Number(y), month = Number(mo), day = Number(d);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const dt = new Date(Date.UTC(year, month - 1, day));
  if (dt.getUTCMonth() !== month - 1 || dt.getUTCDate() !== day) return null;
  return `${y}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}
function pickDate(raw: string): string | null {
  const s = raw.replace(/[０-９]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
  const m = /(\d{4})\s*[-/年.]\s*(\d{1,2})\s*[-/月.]\s*(\d{1,2})/.exec(s);
  if (!m) return null;
  return toIsoDate(m[1], m[2], m[3]);
}
function pickDateFromFileName(name: string): string | null {
  const m = /(20\d{2})[-_.]?(\d{2})[-_.]?(\d{2})/.exec(name);
  if (!m) return null;
  return toIsoDate(m[1], m[2], m[3]);
}
function fileNameTitle(name: string): string {
  return name.replace(/\.(md|markdown|mdown|mkd)$/i, "").trim() || "新規議事録";
}
function parseAttendees(raw: string, memberNames: string[]): string[] {
  const out: string[] = [];
  for (const token of stripDecoration(raw).split(ATTENDEE_SPLIT_RE)) {
    const name = token.replace(/^[-*+\s]+/, "").trim();
    if (!name || name.length > 40) continue;
    const resolved = matchMember(name, memberNames) ?? name;
    if (!out.includes(resolved)) out.push(resolved);
    if (out.length >= 30) break;
  }
  return out;
}
function readMetaLine(line: string): { key: string; value: string; removable: boolean } | null {
  const table = TABLE_ROW_RE.exec(line);
  if (table) {
    const kv = { key: stripDecoration(table[1]), value: stripDecoration(table[2]) };
    return kv.key ? { ...kv, removable: false } : null;
  }
  const bullet = BULLET_RE.exec(line);
  const kv = splitKeyValue(stripDecoration(bullet ? bullet[1] : line));
  return kv ? { key: kv.key, value: kv.value, removable: true } : null;
}

/** minutesMdImport.ts の markdownToMinute と同じ */
export function markdownToMinute(text: string, fileName: string, memberNames: string[]) {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\u00a0/g, " ").split("\n");
  let i = 0;
  while (i < lines.length && !lines[i].trim()) i++;
  const heading = i < lines.length ? HEADING_RE.exec(lines[i]) : null;
  const headingTitle = heading ? heading[2].trim() : "";
  const body = lines.slice(0);
  if (headingTitle) body[i] = "";

  let meetingDate = "";
  let attendees: string[] = [];
  const start = headingTitle ? i + 1 : i;
  for (let j = start; j < lines.length && j < start + META_SCAN_LINES; j++) {
    if (HEADING_RE.test(lines[j])) break;
    if (!lines[j].trim()) continue;
    const meta = readMetaLine(lines[j]);
    if (!meta) continue;
    const key = normalizeKey(meta.key);
    if (!meetingDate && DATE_KEYS.has(key)) {
      const date = pickDate(meta.value);
      if (date) {
        meetingDate = date;
        if (meta.removable) body[j] = "";
      }
    } else if (attendees.length === 0 && ATTENDEE_KEYS.has(key)) {
      const names = parseAttendees(meta.value, memberNames);
      if (names.length > 0) {
        attendees = names;
        if (meta.removable) body[j] = "";
      }
    }
  }
  return {
    title: headingTitle || fileNameTitle(fileName),
    meetingDate: meetingDate || pickDateFromFileName(fileName) || "",
    attendees,
    content: markdownFileToHtml(body.join("\n")) ?? "",
  };
}

/** wikiMdImport.ts の mdFileNameToTitle と同じ */
function wikiTitle(name: string): string {
  return name.replace(/\.(md|markdown|mdown|mkd)$/i, "").trim() || "無題のページ";
}

/** 日本時間の今日（開催日が読めなかったときの既定） */
function todayJst(): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

// ── 入力 ──────────────────────────────────────────────────────
interface ImportItem { title: string; markdown: string }
interface Skipped { index: number; title: string; reason: string }

function readItems(body: any): { ok: true; items: ImportItem[] } | { ok: false; error: string } {
  const raw = body?.items;
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, error: "items は1件以上の配列で指定してください（例: [{ \"title\": \"…\", \"markdown\": \"…\" }]）" };
  if (raw.length > MAX_IMPORT_ITEMS) return { ok: false, error: `1回で取り込めるのは${MAX_IMPORT_ITEMS}件までです。分けて送ってください` };
  const items: ImportItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i];
    const title = typeof it?.title === "string" ? it.title.trim() : "";
    const markdown = typeof it?.markdown === "string" ? it.markdown : null;
    if (markdown === null) return { ok: false, error: `items[${i}]: markdown（MD の本文の文字列）を指定してください` };
    if (title.length > MAX_TITLE_LENGTH) return { ok: false, error: `items[${i}]: title は${MAX_TITLE_LENGTH}文字までです` };
    items.push({ title, markdown });
  }
  return { ok: true, items };
}

const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/** 列が無い（公開範囲の SQL が未適用の）ときのエラーか */
function isMissingColumn(error: { message?: string; code?: string } | null | undefined, column: string): boolean {
  if (!error) return false;
  const m = error.message ?? "";
  return m.includes(column) && /does not exist|Could not find|schema cache/i.test(m);
}

/**
 * フォルダが、その人に見られるか（公開範囲が「指定したメンバーのみ」の行と上のフォルダを見る）。
 * 判定は can_view_meeting_minute / can_view_client_note と同じ（researchSearch.ts の loadMinuteVisibility と同じ考え方）。
 * 公開範囲の列が無い環境では、全員に公開として扱う（画面と同じ）。
 */
async function folderVisible(
  sb: SupabaseClient, table: "meeting_minutes" | "client_notes", memberTable: string, memberCol: string,
  folderId: string, owner: KeyOwner,
): Promise<{ ok: boolean; error: string | null }> {
  if (owner.role === "owner") return { ok: true, error: null };
  let cur: string | null = folderId;
  for (let depth = 0; cur && depth < 50; depth++) {
    const { data, error }: { data: any; error: any } = await sb.from(table).select("id, parent_id, visibility, owner_id").eq("id", cur).maybeSingle();
    if (error) {
      if (isMissingColumn(error, "visibility") || isMissingColumn(error, "owner_id")) return { ok: true, error: null };
      return { ok: false, error: error.message };
    }
    if (!data) return { ok: true, error: null };
    if ((data as any).visibility === "members" && String((data as any).owner_id ?? "") !== owner.id) {
      const { data: m, error: mErr } = await sb.from(memberTable).select(memberCol)
        .eq(memberCol, cur).eq("profile_id", owner.id).limit(1);
      if (mErr) return { ok: false, error: mErr.message };
      if (!m || m.length === 0) return { ok: false, error: null };
    }
    cur = ((data as any).parent_id as string | null) ?? null;
  }
  return { ok: true, error: null };
}

/** 公開範囲の列（owner_id）が無い環境でも登録できるよう、無ければ外して入れ直す */
async function insertRows(sb: SupabaseClient, table: string, rows: Record<string, unknown>[]) {
  let res = await sb.from(table).insert(rows).select("id, created_at");
  if (res.error && isMissingColumn(res.error, "owner_id")) {
    res = await sb.from(table).insert(rows.map(({ owner_id: _drop, ...r }) => r)).select("id, created_at");
  }
  return res;
}

export interface DocImportDeps {
  /** 画面のオリジン（https://…）。空なら URL は null */
  appOrigin: () => string;
}

export function createDocImportHandler(deps: DocImportDeps) {
  const pageUrl = (path: string) => {
    const origin = deps.appOrigin();
    return origin ? `${origin}${path}` : null;
  };

  return async function handleDocImport(sb: SupabaseClient, key: ApiKeyRow, body: any, res: any) {
    const kind = str(body?.kind) as DocImportKind;
    if (!DOC_IMPORT_KINDS.includes(kind)) {
      return res.status(400).json({ error: `kind は ${DOC_IMPORT_KINDS.join(" / ")} のどれかを指定してください（議事録 / Wiki / クライアントのメモ / ナレッジノート）` });
    }
    const parsed = readItems(body);
    if (!parsed.ok) return res.status(400).json({ error: parsed.error });
    const folderId = str(body?.folderId);
    // KAIZEN202612-090 手直し：Wiki はページの下にも子ページを作れる（画面の「MDから追加」と同じ）
    const parentPageId = str(body?.parentPageId);
    if (parentPageId && kind !== "wiki") {
      return res.status(400).json({ error: "parentPageId は kind が wiki のときだけ使えます（ほかはフォルダの中に入れる folderId を使ってください）" });
    }
    if (parentPageId && folderId) {
      return res.status(400).json({ error: "folderId と parentPageId は、どちらか一方だけを送ってください" });
    }

    const ownerRes = await resolveKeyOwner(sb, key);
    if (!ownerRes.ok) {
      return res.status(ownerRes.status).json({ error: ownerRes.error.replace("高度検索には使えません", "取り込みには使えません").replace("誰の調査かを", "誰の取り込みかを") });
    }
    const owner = ownerRes.owner;
    const label = KIND_LABEL[kind];
    const noPerm = () => res.status(403).json({
      error: `このAPIキーを発行した人（${owner.name}）には、${label}を作成する権限がありません。画面で${label}を作成できる人のキーを使ってください`,
    });

    const { data: project } = await sb.from("projects").select("slug, members, organization_id").eq("id", key.project_id).maybeSingle();
    if (!project) return res.status(404).json({ error: "プロジェクトが見つかりません" });
    const slug = String(project.slug ?? "");
    const members = Array.isArray(project.members) ? (project.members as string[]) : [];
    const orgId = (key.organization_id ?? (project.organization_id as string | null) ?? null) as string | null;

    const skipped: Skipped[] = [];
    const warnings: string[] = [];

    // ── 議事録 ──
    if (kind === "minutes") {
      const access = await accessForOwner(sb, key.project_id, owner);
      if (access.perms.minutes !== "edit") return noPerm();
      let folder: { id: string; name: string } | null = null;
      if (folderId) {
        const { data: f, error } = await sb.from("meeting_minutes").select("id, title")
          .eq("project_id", key.project_id).eq("id", folderId).eq("is_folder", true).maybeSingle();
        if (error && !/invalid input syntax/i.test(error.message)) return res.status(500).json({ error: error.message });
        const vis = f ? await folderVisible(sb, "meeting_minutes", "meeting_minute_members", "meeting_minute_id", folderId, owner) : { ok: false, error: null };
        if (vis.error) return res.status(500).json({ error: vis.error });
        if (!f || !vis.ok) return res.status(404).json({ error: `議事録のフォルダ「${folderId}」が、このAPIキーのプロジェクトに見つかりません（見られないフォルダも含みます）` });
        folder = { id: String(f.id), name: String(f.title || "無題のフォルダ") };
      }
      const today = todayJst();
      const rows: Record<string, unknown>[] = [];
      parsed.items.forEach((it, index) => {
        if (it.markdown.length > MD_MAX_LENGTH) { skipped.push({ index, title: it.title, reason: "内容が大きすぎます" }); return; }
        const m = markdownToMinute(it.markdown, it.title, members);
        rows.push({
          id: crypto.randomUUID(), project_id: key.project_id, parent_id: folder?.id ?? null,
          title: m.title, meeting_date: m.meetingDate || today, attendees: m.attendees, content: m.content,
          created_by: owner.name || null, owner_id: owner.id,
        });
      });
      if (rows.length === 0) return res.status(400).json({ error: skipped[0]?.reason ?? "取り込める内容がありませんでした", skipped });
      const { data, error } = await insertRows(sb, "meeting_minutes", rows);
      if (error) return res.status(500).json({ error: `議事録の作成に失敗しました: ${error.message}` });
      const createdAt = new Map((data ?? []).map((r: any) => [String(r.id), String(r.created_at ?? "")]));
      return res.status(201).json({
        ok: true, kind, count: rows.length, folder, skipped, warnings,
        created: rows.map(r => ({
          id: r.id, title: r.title, meetingDate: r.meeting_date, attendees: r.attendees,
          url: slug ? pageUrl(`/${encodeURIComponent(slug)}/minutes/${minuteSlug(createdAt.get(String(r.id))) || r.id}`) : null,
        })),
      });
    }

    // ── Wiki ──
    if (kind === "wiki") {
      const access = await accessForOwner(sb, key.project_id, owner);
      if (access.perms.wiki !== "edit") return noPerm();
      let folder: { id: string; name: string } | null = null;
      if (folderId) {
        const { data: f, error } = await sb.from("wiki_pages").select("id, title")
          .eq("project_id", key.project_id).eq("id", folderId).eq("is_folder", true).maybeSingle();
        if (error && !/invalid input syntax/i.test(error.message)) return res.status(500).json({ error: error.message });
        if (!f) return res.status(404).json({ error: `Wiki のフォルダ「${folderId}」が、このAPIキーのプロジェクトに見つかりません` });
        folder = { id: String(f.id), name: String(f.title || "無題のフォルダ") };
      }
      let parentPage: { id: string; name: string } | null = null;
      if (parentPageId) {
        const { data: p, error } = await sb.from("wiki_pages").select("id, title")
          .eq("project_id", key.project_id).eq("id", parentPageId).eq("is_folder", false).maybeSingle();
        if (error && !/invalid input syntax/i.test(error.message)) return res.status(500).json({ error: error.message });
        if (!p) return res.status(404).json({ error: `Wiki のページ「${parentPageId}」が、このAPIキーのプロジェクトに見つかりません` });
        parentPage = { id: String(p.id), name: String(p.title || "無題のページ") };
      }
      const parentId = folder?.id ?? parentPage?.id ?? null;
      // 並びは画面と同じく、同じ親（フォルダ・ページ）の中の今の数のあとに足す
      let siblings = 0;
      {
        let q = sb.from("wiki_pages").select("id", { count: "exact", head: true }).eq("project_id", key.project_id);
        q = parentId ? q.eq("parent_id", parentId) : q.is("parent_id", null);
        const { count } = await q;
        siblings = count ?? 0;
      }
      const rows: Record<string, unknown>[] = [];
      parsed.items.forEach((it, index) => {
        if (it.markdown.length > MD_MAX_LENGTH) { skipped.push({ index, title: it.title, reason: "内容が大きすぎます" }); return; }
        rows.push({
          id: crypto.randomUUID(), project_id: key.project_id, parent_id: parentId,
          title: wikiTitle(it.title), content: markdownFileToHtml(it.markdown) ?? "", is_folder: false,
          sort_order: siblings + rows.length,
          created_by: owner.name || null, updated_by: owner.name || null,
        });
      });
      if (rows.length === 0) return res.status(400).json({ error: skipped[0]?.reason ?? "取り込める内容がありませんでした", skipped });
      const { error } = await sb.from("wiki_pages").insert(rows);
      if (error) return res.status(500).json({ error: `Wiki の作成に失敗しました: ${error.message}` });
      return res.status(201).json({
        ok: true, kind, count: rows.length, folder, ...(parentPage ? { parentPage } : {}), skipped, warnings,
        created: rows.map(r => ({
          id: r.id, title: r.title,
          url: slug ? pageUrl(`/${encodeURIComponent(slug)}/wiki/pages/${encodeURIComponent(String(r.id))}`) : null,
        })),
      });
    }

    // ── クライアントのメモ ──
    if (kind === "client-notes") {
      if (!["owner", "admin", "project-manager"].includes(owner.role)) return noPerm();
      const clientId = str(body?.clientId);
      if (!clientId) return res.status(400).json({ error: "kind が client-notes のときは clientId（クライアントのID）を指定してください" });
      const { data: client, error: cErr } = await sb.from("clients").select("id, name, organization_id").eq("id", clientId).maybeSingle();
      if (cErr) return res.status(500).json({ error: cErr.message });
      // ほかの組織のクライアントは、見つからない扱いにする（テナント境界）
      if (!client || String(client.organization_id ?? "") !== String(orgId ?? "")) {
        return res.status(404).json({ error: `クライアント「${clientId}」が、このAPIキーの組織に見つかりません` });
      }
      let folder: { id: string; name: string } | null = null;
      if (folderId) {
        const { data: f, error } = await sb.from("client_notes").select("id, title")
          .eq("client_id", clientId).eq("id", folderId).eq("is_folder", true).maybeSingle();
        if (error && !/invalid input syntax/i.test(error.message)) return res.status(500).json({ error: error.message });
        const vis = f ? await folderVisible(sb, "client_notes", "client_note_members", "client_note_id", folderId, owner) : { ok: false, error: null };
        if (vis.error) return res.status(500).json({ error: vis.error });
        if (!f || !vis.ok) return res.status(404).json({ error: `クライアントのメモのフォルダ「${folderId}」が見つかりません（見られないフォルダも含みます）` });
        folder = { id: String(f.id), name: String(f.title || "無題のフォルダ") };
      }
      // 出席者の照合の候補は、画面と同じく「このクライアントのプロジェクトのメンバー」
      const noteMembers = new Set<string>();
      {
        let q = sb.from("projects").select("members").eq("client", String(client.name ?? ""));
        if (client.organization_id) q = q.eq("organization_id", client.organization_id as string);
        const { data: projectRows } = await q.order("created_at", { ascending: true }).order("id", { ascending: true });
        for (const p of projectRows ?? []) {
          for (const n of ((p as any).members as unknown[] | null) ?? []) if (typeof n === "string" && n) noteMembers.add(n);
        }
      }
      const memberNames = [...noteMembers].sort((a, b) => a.localeCompare(b, "ja"));
      const today = todayJst();
      const rows: Record<string, unknown>[] = [];
      parsed.items.forEach((it, index) => {
        if (it.markdown.length > MD_MAX_LENGTH) { skipped.push({ index, title: it.title, reason: "内容が大きすぎます" }); return; }
        const m = markdownToMinute(it.markdown, it.title, memberNames);
        rows.push({
          id: crypto.randomUUID(), client_id: clientId, parent_id: folder?.id ?? null,
          organization_id: (client.organization_id as string | null) ?? orgId,
          title: m.title, note_date: m.meetingDate || today, attendees: m.attendees, content: m.content, images: [],
          created_by: owner.name || "", owner_id: owner.id,
        });
      });
      if (rows.length === 0) return res.status(400).json({ error: skipped[0]?.reason ?? "取り込める内容がありませんでした", skipped });
      const { error } = await insertRows(sb, "client_notes", rows);
      if (error) return res.status(500).json({ error: `クライアントのメモの作成に失敗しました: ${error.message}` });
      return res.status(201).json({
        ok: true, kind, count: rows.length, folder, skipped, warnings,
        created: rows.map(r => ({
          id: r.id, title: r.title, noteDate: r.note_date, attendees: r.attendees,
          url: pageUrl(`/clients/${encodeURIComponent(clientId)}/notes/${encodeURIComponent(String(r.id))}`),
        })),
      });
    }

    // ── ナレッジノート ──
    const { data: canAccess, error: accErr } = await sb.rpc("can_user_access_project", { p_user_id: owner.id, p_project_id: key.project_id });
    if (accErr) return res.status(500).json({ error: `参加の確認に失敗しました: ${accErr.message}` });
    if (canAccess !== true) return noPerm();
    if (orgId) {
      const { data: org } = await sb.from("organizations").select("plan_id").eq("id", orgId).maybeSingle();
      if (org?.plan_id) {
        const { data: plan } = await sb.from("plans").select("*").eq("id", org.plan_id).maybeSingle();
        if ((plan as any)?.feature_knowledge_ai === false) {
          return res.status(403).json({ error: "ナレッジノートはご契約のプランに含まれていません" });
        }
      }
    }
    let folder: { id: string; name: string } | null = null;
    if (folderId) {
      const { data: f, error } = await sb.from("knowledge_folders").select("id, name")
        .eq("project_id", key.project_id).eq("id", folderId).maybeSingle();
      if (error && !/invalid input syntax/i.test(error.message)) return res.status(500).json({ error: error.message });
      if (!f) return res.status(404).json({ error: `ナレッジノートのフォルダ「${folderId}」が、このAPIキーのプロジェクトに見つかりません` });
      folder = { id: String(f.id), name: String((f as any).name || "無題のフォルダ") };
    }
    const created: { id: string; title: string; chunkCount: number; url: string | null }[] = [];
    for (let index = 0; index < parsed.items.length; index++) {
      const it = parsed.items[index];
      // 画面: タイトルはファイル名から拡張子を外したもの、ダウンロードのファイル名はファイル名そのまま
      const base = it.title.replace(/\.(md|markdown|mdown|mkd|txt)$/i, "").trim() || "document";
      const fileName = /\.(md|markdown|mdown|mkd|txt)$/i.test(it.title) ? it.title : `${base}.md`;
      const content = normalizeText(it.markdown);
      if (content.trim().length === 0) { skipped.push({ index, title: it.title, reason: "中身が空です" }); continue; }
      const byteSize = Buffer.byteLength(content, "utf8");
      if (byteSize > KNOWLEDGE_MAX_BYTES) { skipped.push({ index, title: it.title, reason: `本文が大きすぎます（上限 ${Math.round(KNOWLEDGE_MAX_BYTES / 1024 / 1024)}MB）` }); continue; }
      const contentHash = crypto.createHash("sha256").update(content, "utf8").digest("hex");
      const { data: dup } = await sb.from("knowledge_documents").select("id, title")
        .eq("project_id", key.project_id).eq("content_hash", contentHash).limit(1);
      if (dup && dup.length > 0) { skipped.push({ index, title: it.title, reason: `同じ内容の資料が既にあります（「${(dup[0] as any).title}」）` }); continue; }
      const drafts = chunkMarkdown(content);
      if (drafts.length === 0) { skipped.push({ index, title: it.title, reason: "取り込める本文がありませんでした" }); continue; }
      const { data: docRow, error: docErr } = await sb.from("knowledge_documents").insert({
        project_id: key.project_id, title: base, file_name: fileName, content, content_hash: contentHash,
        byte_size: byteSize, tags: [], chunk_count: drafts.length, uploaded_by: owner.name, folder_id: folder?.id ?? null,
      }).select("id").single();
      if (docErr || !docRow) { skipped.push({ index, title: it.title, reason: `資料の保存に失敗しました: ${docErr?.message ?? "unknown"}` }); continue; }
      const documentId = String((docRow as any).id);
      let chunkError: string | null = null;
      for (let i = 0; i < drafts.length && !chunkError; i += CHUNK_INSERT_BATCH) {
        const batch = drafts.slice(i, i + CHUNK_INSERT_BATCH).map(d => ({
          document_id: documentId, project_id: key.project_id, seq: d.seq, heading_path: d.headingPath,
          content: d.content, char_start: d.charStart, char_end: d.charEnd,
        }));
        const { error } = await sb.from("knowledge_chunks").insert(batch);
        if (error) chunkError = error.message;
      }
      if (chunkError) {
        // 途中で落ちたら中途半端な資料を残さない（画面と同じ）
        await sb.from("knowledge_documents").delete().eq("id", documentId);
        skipped.push({ index, title: it.title, reason: `資料の保存に失敗しました: ${chunkError}` });
        continue;
      }
      created.push({
        id: documentId, title: base, chunkCount: drafts.length,
        url: slug ? pageUrl(`/${encodeURIComponent(slug)}/knowledge/${encodeURIComponent(documentId)}`) : null,
      });
    }
    if (created.length === 0) return res.status(400).json({ error: skipped[0]?.reason ?? "取り込める内容がありませんでした", skipped });
    warnings.push("検索用の索引は作っていません。ナレッジノートの画面の「索引を作成」で作ると、検索に出るようになります");
    return res.status(201).json({ ok: true, kind, count: created.length, folder, skipped, warnings, created });
  };
}

/** MinutesPage.tsx の toMinuteSlug と同じ（created_at の文字から yyyymmdd-hhmmss を作る） */
function minuteSlug(createdAt: string | null | undefined): string {
  if (!createdAt) return "";
  const m = createdAt.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})/);
  if (!m) return "";
  return `${m[1]}${m[2]}${m[3]}-${m[4]}${m[5]}${m[6]}`;
}
