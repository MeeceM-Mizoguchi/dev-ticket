// ============================================================
// APIキーの発行と復号。管理画面（ApiIntegrationDialog）から呼ばれる。
//
//   POST /api/api-keys/create  { name, projectId, expiresInDays, scope } → { plainKey, key }
//   POST /api/api-keys/reveal  { id }                             → { plainKey }
//   POST /api/api-keys/runbook-create { keyId, kind, title, intro, steps, refs, note } → { runId, tempKey, expiresAt }
//   POST /api/api-keys/runbook-revoke { runId } → { ok }
//     … AI に渡す手順書を段階に分けて配る（KAIZEN202612-098-1）。実行の記録と、その実行だけの一時キーを作る・取り消す。
//       一時キーの権限は元のキーと同じ。元のキーを使えるのは、管理者（同じ組織）と、そのキーを発行した本人（高度検索の自分のキー）
//   POST /api/api-keys/research-key        { projectId } → { plainKey, key } ／ { key: null }
//   POST /api/api-keys/research-key-create { projectId } → { plainKey, key }
//     … 高度検索（ENHA2-055-3）で使う「自分のキー」。管理者でなくても、プロジェクトのメンバーなら使える。
//       一般メンバーはキーの一覧を RLS で読めないので、自分が発行したキーをサーバーで探して平文を返す。
//       発行できるのは「読み取りのみ」のキーだけ（すでに自分のキーがあれば、新しく作らずにそれを返す）。
//       高度検索の API は「キーを発行した人＝調査を作った人」で受け付けるため、他人のキーは返さない。
//
// 認証は「ログイン中ユーザーの Supabase アクセストークン」。
//   Authorization: Bearer <supabase access_token>
// ※ api/v1/[resource].ts は逆に「APIキー」で認証する。用途が違うのでファイルを分けている。
//
// なぜサーバー経由なのか:
//   キーの平文を AES-256-GCM で暗号化して保存するため。暗号鍵はDBではなく Vercel の
//   環境変数側から導出するので、DBのバックアップやダンプだけが漏れてもキーは復元できない。
//   ブラウザには暗号鍵を渡せないため、発行と復号はサーバーでしか行えない。
//
// ★ src/ のコードは読み込まない ★
//   Vercel のサーバー関数は src/ を同梱しないため（api/ml/recommend.ts と同じ事情）。共用するものは api/_lib/ に置く。
//
// ⚠️ 暗号鍵の導出元を変えると、既存のキーが復号できなくなる（＝再発行が必要になる）。
// ============================================================
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import crypto from "crypto";
import { decryptSecret, encryptSecret } from "../_lib/secretBox.js";
import { RUN_KEY_DAYS, RUN_KEY_MARK } from "../_lib/runbook.js";

const KEY_PREFIX = "dvt_live_";
/** 一覧表示用に見せる、接頭辞のあとの文字数 */
const VISIBLE_CHARS = 8;
/**
 * キーごとの権限（supabase/add_api_key_scopes.sql）。
 *   write … 登録のみ（従来のキーと同じ）／ read … 読み取りのみ ／ full … すべて
 * api/v1/[resource].ts の KeyScope と揃えること。
 */
const SCOPES = ["write", "read", "full"] as const;
type KeyScope = typeof SCOPES[number];

// @vercel/node の型チェックが auth.getUser を解決できないケースがあるため型だけ緩める
// (api/project-files/[action].ts と同じ回避)
type AuthLike = { getUser: (jwt?: string) => Promise<{ data: { user: any }; error: any }> };

function admin(): SupabaseClient {
  const url = process.env.VITE_SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new Error("Supabase not configured");
  return createClient(url, key, { auth: { autoRefreshToken: false, persistSession: false } });
}

// ── 暗号化 ────────────────────────────────────────────────────
// 処理は Vercel 連携と共用する（api/_lib/secretBox.ts）。
// export しているのは検証用（scripts から往復を確認できるようにするため）。
// ルーティングには影響しない（Vercel が見るのは default export のみ）。
export const encryptKey = (plain: string): string => encryptSecret(plain, "api-key");
/** 復号できなければ null（暗号鍵を変えた／この機能の導入前に発行されたキー） */
export const decryptKey = (payload: string | null): string | null => decryptSecret(payload, "api-key");

// ── 認証（ログイン中の管理者であること） ──────────────────────
interface Caller {
  id: string;
  name: string;
  role: string;
  organizationId: string | null;
}

async function getCaller(sb: SupabaseClient, req: any): Promise<Caller | null> {
  const header: string = req.headers?.authorization || req.headers?.Authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7) : "";
  if (!token) return null;

  const { data, error } = await (sb.auth as unknown as AuthLike).getUser(token);
  if (error || !data?.user) return null;

  const { data: profile } = await sb
    .from("profiles").select("name, role, organization_id").eq("id", data.user.id).maybeSingle();
  if (!profile) return null;

  return {
    id: data.user.id,
    name: (profile.name as string) ?? "",
    role: (profile.role as string) ?? "",
    organizationId: (profile.organization_id as string | null) ?? null,
  };
}

const isAdmin = (caller: Caller) => caller.role === "admin" || caller.role === "owner";

/** owner は全組織を触れる。それ以外は自分の組織のみ（NULL 同士も一致とみなす） */
function sameOrg(caller: Caller, organizationId: string | null): boolean {
  if (caller.role === "owner") return true;
  return organizationId === caller.organizationId;
}

// ── 行のマッピング（クライアントの ApiKeyRow と揃える） ────────
function mapRow(row: Record<string, unknown>, scope: KeyScope) {
  return {
    scope,
    id: row.id,
    name: row.name,
    key_prefix: row.key_prefix,
    project_id: row.project_id,
    organization_id: row.organization_id,
    created_by: row.created_by,
    created_at: row.created_at,
    expires_at: row.expires_at,
    revoked_at: row.revoked_at,
    last_used_at: row.last_used_at,
  };
}

const SELECT_COLS =
  "id, name, key_prefix, project_id, organization_id, created_by, created_at, expires_at, revoked_at, last_used_at";

// ── POST /api/api-keys/create ────────────────────────────────
async function handleCreate(sb: SupabaseClient, caller: Caller, body: any, res: any) {
  const name = typeof body?.name === "string" ? body.name.trim() : "";
  const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
  const expiresInDays =
    body?.expiresInDays === null || body?.expiresInDays === undefined ? null : Number(body.expiresInDays);

  if (!name) return res.status(400).json({ error: "用途名を入力してください" });
  if (name.length > 120) return res.status(400).json({ error: "用途名が長すぎます（120文字まで）" });
  if (!projectId) return res.status(400).json({ error: "プロジェクトが特定できません" });
  if (expiresInDays !== null && (!isFinite(expiresInDays) || expiresInDays <= 0 || expiresInDays > 3650)) {
    return res.status(400).json({ error: "有効期限の指定が不正です" });
  }
  // 未指定は従来どおり「登録のみ」。知らない値を黙って write に倒すと、
  // 画面で選んだ権限と違うキーが出来てしまうので弾く。
  const rawScope = body?.scope === undefined || body?.scope === null ? "write" : String(body.scope);
  if (!(SCOPES as readonly string[]).includes(rawScope)) {
    return res.status(400).json({ error: "権限の指定が不正です" });
  }
  const scope = rawScope as KeyScope;

  const { data: project } = await sb
    .from("projects").select("id, organization_id").eq("id", projectId).maybeSingle();
  if (!project) return res.status(404).json({ error: "プロジェクトが見つかりません" });

  // マルチテナント導入前のプロジェクトは organization_id が NULL のことがある。
  // その場合は発行者自身の組織で補う（クライアント側の従来実装と同じ扱い）。
  const organizationId = (project.organization_id as string | null) ?? caller.organizationId;
  if (!sameOrg(caller, (project.organization_id as string | null) ?? caller.organizationId)) {
    return res.status(403).json({ error: "他の組織のプロジェクトにはAPIキーを発行できません" });
  }

  // 32バイトの乱数を base64url にしたものを本体にする
  const plainKey = KEY_PREFIX + crypto.randomBytes(32).toString("base64url");
  const keyHash = crypto.createHash("sha256").update(plainKey).digest("hex");

  const expiresAt = expiresInDays === null
    ? null
    : new Date(Date.now() + expiresInDays * 24 * 60 * 60 * 1000).toISOString();

  const { data, error } = await sb
    .from("api_keys")
    .insert({
      name,
      key_hash: keyHash,
      key_prefix: plainKey.slice(0, KEY_PREFIX.length + VISIBLE_CHARS),
      key_cipher: encryptKey(plainKey),
      project_id: projectId,
      organization_id: organizationId,
      created_by: caller.name || null,
      expires_at: expiresAt,
      // write は列の既定値と同じ。列に触らないことで、add_api_key_scopes.sql を
      // まだ流していない環境でも従来のキーは発行できる。
      ...(scope === "write" ? {} : { scope }),
    })
    .select(SELECT_COLS)
    .single();

  if (error || !data) {
    const message = error?.message ?? "APIキーの発行に失敗しました";
    if (/scope/.test(message)) {
      return res.status(500).json({
        error: "この権限のAPIキーを発行するには、supabase/add_api_key_scopes.sql を Supabase で実行してください",
      });
    }
    if (/key_cipher/.test(message)) {
      return res.status(500).json({
        error: "APIキーのテーブルが古い形式です。supabase/add_api_keys.sql を Supabase で実行し直してください",
      });
    }
    if (/relation .*api_keys.* does not exist|schema cache/i.test(message)) {
      return res.status(500).json({
        error: "APIキーのテーブルがまだありません。supabase/add_api_keys.sql を Supabase で実行してください",
      });
    }
    return res.status(500).json({ error: `APIキーの発行に失敗しました: ${message}` });
  }

  return res.status(201).json({ plainKey, key: mapRow(data, scope) });
}

// ── POST /api/api-keys/reveal ────────────────────────────────
async function handleReveal(sb: SupabaseClient, caller: Caller, body: any, res: any) {
  const id = typeof body?.id === "string" ? body.id.trim() : "";
  if (!id) return res.status(400).json({ error: "id は必須です" });

  const { data: key } = await sb
    .from("api_keys")
    .select("id, organization_id, key_cipher, revoked_at, expires_at")
    .eq("id", id)
    .maybeSingle();

  if (!key) return res.status(404).json({ error: "APIキーが見つかりません" });
  if (!sameOrg(caller, (key.organization_id as string | null) ?? null)) {
    return res.status(403).json({ error: "このAPIキーを参照する権限がありません" });
  }

  const plainKey = decryptKey(key.key_cipher as string | null);
  if (!plainKey) {
    // この機能の導入前に発行されたキーは key_cipher を持っていない
    return res.status(409).json({
      error: "このキーは平文を復元できません（暗号化して保存する前に発行されたキーです）。新しく発行し直してください",
      code: "no_cipher",
    });
  }

  return res.status(200).json({ plainKey });
}

// ── 高度検索の自分のキー（ENHA2-055-3） ─────────────────────
/** 高度検索の画面から発行するキーの名前と期限。権限は「読み取りのみ」固定 */
const RESEARCH_KEY_NAME = "高度検索用";
const RESEARCH_KEY_DAYS = 90;

/** 呼び出した人がそのプロジェクトを見られるか（RLS と同じ判定を DB の関数で行う） */
async function canAccessProject(sb: SupabaseClient, caller: Caller, projectId: string): Promise<boolean> {
  if (caller.role === "owner") return true;
  const { data, error } = await sb.rpc("can_user_access_project", { p_user_id: caller.id, p_project_id: projectId });
  if (error) return false;
  return data === true;
}

/**
 * 呼び出した人が発行した、そのプロジェクトの使えるキー（読み取りのみ／すべて・平文を復元できるもの）のうち、
 * いちばん新しいものの平文を返す。無ければ null。
 */
async function findOwnResearchKey(sb: SupabaseClient, caller: Caller, projectId: string) {
  if (!caller.name) return null;
  // scope 列は後から足したもの。名指しすると add_api_key_scopes.sql 未適用の環境で失敗するので * で引く
  const { data } = await sb
    .from("api_keys").select("*")
    .eq("project_id", projectId).eq("created_by", caller.name).is("revoked_at", null)
    .order("created_at", { ascending: false }).order("id", { ascending: true });
  const now = Date.now();
  for (const row of (data ?? []) as Record<string, unknown>[]) {
    const scope = row.scope === "read" || row.scope === "full" ? row.scope : null;
    if (!scope) continue;
    if (row.expires_at && new Date(row.expires_at as string).getTime() < now) continue;
    const plainKey = decryptKey(row.key_cipher as string | null);
    if (!plainKey) continue;
    return { plainKey, key: mapRow(row, scope) };
  }
  return null;
}

async function handleResearchKey(sb: SupabaseClient, caller: Caller, body: any, res: any, create: boolean) {
  const projectId = typeof body?.projectId === "string" ? body.projectId.trim() : "";
  if (!projectId) return res.status(400).json({ error: "プロジェクトが特定できません" });
  if (!(await canAccessProject(sb, caller, projectId))) {
    return res.status(403).json({ error: "このプロジェクトのメンバーではないため、APIキーを使えません" });
  }
  const own = await findOwnResearchKey(sb, caller, projectId);
  if (own) return res.status(200).json(own);
  if (!create) return res.status(200).json({ key: null });
  return handleCreate(sb, caller, { name: RESEARCH_KEY_NAME, projectId, expiresInDays: RESEARCH_KEY_DAYS, scope: "read" }, res);
}

// ── 手順書の実行の記録と一時キー（KAIZEN202612-098-1） ──────────
const RUN_KINDS = ["implement", "ticket", "create", "wbs", "research"] as const;
/** 送れる手順の大きさの上限（文字数の合計） */
const RUN_MAX_CHARS = 2_000_000;
const RUN_MAX_PARTS = 300;

/** 呼び出した人が、そのキーを手順書に使えるか。管理者は同じ組織のキー、それ以外は自分が発行したキーだけ */
async function canUseKey(sb: SupabaseClient, caller: Caller, key: Record<string, unknown>): Promise<boolean> {
  if (isAdmin(caller)) return sameOrg(caller, (key.organization_id as string | null) ?? null);
  if (!caller.name || key.created_by !== caller.name) return false;
  return canAccessProject(sb, caller, key.project_id as string);
}

const partsOf = (v: unknown): { name: string; title: string; body: string }[] | null => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || v.length > RUN_MAX_PARTS) return null;
  const out: { name: string; title: string; body: string }[] = [];
  for (const p of v) {
    if (!p || typeof p.name !== "string" || typeof p.title !== "string" || typeof p.body !== "string") return null;
    if (!/^[A-Za-z0-9_-]{1,40}$/.test(p.name)) return null;
    out.push({ name: p.name, title: p.title.slice(0, 200), body: p.body });
  }
  return out;
};

async function handleRunbookCreate(sb: SupabaseClient, caller: Caller, body: any, res: any) {
  const keyId = typeof body?.keyId === "string" ? body.keyId.trim() : "";
  const kind = typeof body?.kind === "string" ? body.kind : "";
  const title = typeof body?.title === "string" ? body.title.trim().slice(0, 300) : "";
  const intro = typeof body?.intro === "string" ? body.intro : "";
  const note = typeof body?.note === "string" && body.note.trim() ? body.note.trim().slice(0, 2000) : null;
  const steps = partsOf(body?.steps);
  const refs = partsOf(body?.refs);
  if (!keyId) return res.status(400).json({ error: "keyId は必須です" });
  if (!(RUN_KINDS as readonly string[]).includes(kind)) return res.status(400).json({ error: "kind の指定が不正です" });
  if (!title) return res.status(400).json({ error: "title は必須です" });
  if (!steps || !refs || steps.length === 0) return res.status(400).json({ error: "手順（steps）の形が正しくありません" });
  const names = [...steps, ...refs].map(p => p.name);
  if (new Set(names).size !== names.length) return res.status(400).json({ error: "手順の name が重なっています" });
  const total = intro.length + (note?.length ?? 0) + [...steps, ...refs].reduce((n, p) => n + p.body.length + p.title.length, 0);
  if (total > RUN_MAX_CHARS) return res.status(400).json({ error: "手順が大きすぎます" });

  // scope 列は後から足したもの。名指しすると未適用の環境で失敗するので * で引く
  const { data: key } = await sb.from("api_keys").select("*").eq("id", keyId).maybeSingle();
  if (!key) return res.status(404).json({ error: "APIキーが見つかりません" });
  if (!(await canUseKey(sb, caller, key))) return res.status(403).json({ error: "このAPIキーを使う権限がありません" });
  if (key.revoked_at) return res.status(409).json({ error: "このAPIキーは失効しています" });
  if (key.expires_at && new Date(key.expires_at as string).getTime() < Date.now()) {
    return res.status(409).json({ error: "このAPIキーは有効期限が切れています" });
  }

  const tempKey = RUN_KEY_MARK + crypto.randomBytes(24).toString("base64url");
  const expiresAt = new Date(Date.now() + RUN_KEY_DAYS * 24 * 60 * 60 * 1000).toISOString();
  const { data, error } = await sb.from("runbook_runs").insert({
    project_id: key.project_id, api_key_id: key.id,
    temp_key_hash: crypto.createHash("sha256").update(tempKey).digest("hex"),
    temp_key_prefix: tempKey.slice(0, RUN_KEY_MARK.length + VISIBLE_CHARS),
    kind, title, intro, steps, refs, note, expires_at: expiresAt,
    created_by: caller.id, created_by_name: caller.name || null,
  }).select("id").single();
  if (error || !data) {
    const message = error?.message ?? "実行の記録を作れませんでした";
    // 表が無い DB では、画面は今までどおり全文をコピーする（code で見分ける）
    if (/runbook_runs|schema cache|does not exist/i.test(message)) {
      return res.status(501).json({ error: "手順書を配る表がまだありません（supabase/add_runbook_runs_KAIZEN202612-098.sql）", code: "no_table" });
    }
    return res.status(500).json({ error: `実行の記録を作れませんでした: ${message}` });
  }
  return res.status(201).json({ runId: data.id, tempKey, expiresAt });
}

async function handleRunbookRevoke(sb: SupabaseClient, caller: Caller, body: any, res: any) {
  const runId = typeof body?.runId === "string" ? body.runId.trim() : "";
  if (!runId) return res.status(400).json({ error: "runId は必須です" });
  const { data: run } = await sb.from("runbook_runs").select("id, project_id, created_by, revoked_at").eq("id", runId).maybeSingle();
  if (!run) return res.status(404).json({ error: "手順書が見つかりません" });
  let allowed = run.created_by === caller.id;
  if (!allowed && isAdmin(caller)) {
    const { data: project } = await sb.from("projects").select("organization_id").eq("id", run.project_id).maybeSingle();
    allowed = !!project && sameOrg(caller, (project.organization_id as string | null) ?? caller.organizationId);
  }
  if (!allowed) return res.status(403).json({ error: "この一時キーを取り消す権限がありません（管理者か、コピーした本人だけ）" });
  if (run.revoked_at) return res.status(200).json({ ok: true });
  const { error } = await sb.from("runbook_runs").update({ revoked_at: new Date().toISOString() }).eq("id", runId);
  if (error) return res.status(500).json({ error: `取り消せませんでした: ${error.message}` });
  return res.status(200).json({ ok: true });
}

// ── エントリポイント ──────────────────────────────────────────
export default async function handler(req: any, res: any) {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const action = String(req.query?.action ?? "");
  const isResearch = action === "research-key" || action === "research-key-create";
  // 手順書の一時キーは、管理者でなくても自分のキー（高度検索）で使える。キーを使えるかは中で確かめる
  const isRunbook = action === "runbook-create" || action === "runbook-revoke";
  if (action !== "create" && action !== "reveal" && !isResearch && !isRunbook) {
    return res.status(404).json({ error: `不明なエンドポイントです: /api/api-keys/${action}` });
  }

  let sb: SupabaseClient;
  try { sb = admin(); } catch { return res.status(500).json({ error: "Supabase not configured" }); }

  const caller = await getCaller(sb, req);
  if (!caller) return res.status(401).json({ error: "ログインが必要です" });
  // 高度検索の自分のキーだけは、管理者でなくても使える（プロジェクトのメンバーかを中で確かめる）
  if (!isResearch && !isRunbook && !isAdmin(caller)) return res.status(403).json({ error: "APIキーを操作する権限がありません（管理者のみ）" });

  let body: any;
  try {
    body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body ?? {});
  } catch {
    return res.status(400).json({ error: "リクエストボディが JSON として読めません" });
  }

  try {
    if (isResearch) return await handleResearchKey(sb, caller, body, res, action === "research-key-create");
    if (action === "runbook-create") return await handleRunbookCreate(sb, caller, body, res);
    if (action === "runbook-revoke") return await handleRunbookRevoke(sb, caller, body, res);
    return action === "create"
      ? await handleCreate(sb, caller, body, res)
      : await handleReveal(sb, caller, body, res);
  } catch (e: any) {
    return res.status(500).json({ error: `処理中にエラーが発生しました: ${e?.message ?? String(e)}` });
  }
}
