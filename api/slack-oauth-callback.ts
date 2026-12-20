import { createClient } from "@supabase/supabase-js";
import { PROJECTS_PATH, projectSettingsPath, withResult } from "./_lib/projectSettingsUrl.js";

/**
 * GET /api/slack-oauth-callback?code=xxx&state=projectId
 *
 * Slack OAuth コールバック。
 * code をアクセストークンに交換し、projects テーブルに保存する。
 * 処理後は、接続を始めたプロジェクトの設定の「通知」へ slack=success / slack=error を付けて戻す（KAIZEN202612-049）。
 * state はプロジェクトのIDだけ。戻り先は DB の識別子から組み立てる（受け取った文字を行き先に使わない）。
 */
export default async function handler(req: any, res: any) {
  const publicUrl = process.env.PUBLIC_URL || "http://localhost:5173";

  const { code, error: oauthError } = req.query;
  const projectId = String(req.query?.state ?? "");

  const clientId = process.env.SLACK_CLIENT_ID;
  const clientSecret = process.env.SLACK_CLIENT_SECRET;
  const supabaseUrl = process.env.VITE_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
  const redirectUri = `${publicUrl}/api/slack-oauth-callback`;

  const sb = supabaseUrl && serviceKey
    ? createClient(supabaseUrl, serviceKey, { auth: { autoRefreshToken: false, persistSession: false } })
    : null;
  let path = PROJECTS_PATH;
  if (sb) {
    try { path = await projectSettingsPath(sb, projectId, "notify"); } catch { /* 引けなければプロジェクト管理へ戻す */ }
  }
  const fail = (message: string) =>
    res.redirect(302, `${publicUrl}${withResult(path, { slack: "error", message })}`);

  if (oauthError || !code) return fail(oauthError ? String(oauthError) : "認証がキャンセルされました");
  if (!clientId || !clientSecret || !sb) return fail("サーバー設定エラーが発生しました");

  // Slack の OAuth トークンエンドポイントで code をアクセストークンに交換
  const tokenRes = await fetch("https://slack.com/api/oauth.v2.access", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: clientId,
      client_secret: clientSecret,
      code: code as string,
      redirect_uri: redirectUri,
    }).toString(),
  });

  const tokenData = await tokenRes.json() as {
    ok: boolean;
    error?: string;
    access_token?: string;
    team?: { id: string; name: string };
  };

  if (!tokenData.ok || !tokenData.access_token) return fail(tokenData.error || "トークンの取得に失敗しました");

  // プロジェクトにトークンとワークスペース名を保存
  const { error: dbError } = await sb.from("projects").update({
    slack_access_token: tokenData.access_token,
    slack_team_name: tokenData.team?.name ?? "",
    slack_notifications_enabled: true,
  }).eq("id", projectId);

  if (dbError) {
    console.error("[slack-oauth-callback] DB update failed:", dbError.message);
    return fail("データの保存に失敗しました");
  }

  return res.redirect(302, `${publicUrl}${withResult(path, { slack: "success" })}`);
}
