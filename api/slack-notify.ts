import { authenticateCaller, assertProjectAccess, serviceClient } from "./_lib/projectAuth.js";
import { slackMentionsByName } from "./_lib/slackMention.js";

/**
 * POST /api/slack-notify
 *
 * プロジェクトの Slack チャンネルに通知を投稿する。
 * recipientUserNames: 受信者名の配列。slack_member_id が登録済みなら <@U...> 形式でまとめてメンション。
 * 複数名まとめて1投稿にすることで、メンション数分の重複投稿を防ぐ。
 *
 * 呼べるのは、ログイン中で、そのプロジェクトを使える人だけ（ENHA2-060-2）。
 *   401 … ログインを確かめられない / 404 … プロジェクトが無い、または使えない
 * 宛先はプロジェクトの組織の人だけから探す（他組織の同姓同名の人をメンションしないため）。
 */
export default async function handler(req: any, res: any) {
  if (req.method !== "POST") return res.status(405).json({ error: "Method Not Allowed" });

  const sb = serviceClient();
  if (!sb) return res.status(500).json({ error: "Supabase not configured" });

  // 内容を見る前に、ログインを確かめる。画面からの通知専用なので APIキーでは呼べない
  const auth = await authenticateCaller(sb, req);
  if (!auth.ok) return res.status(auth.status).json({ error: auth.error });
  if (auth.caller.kind !== "user") return res.status(401).json({ error: "ログインが必要です" });

  const { recipientUserNames, projectSlug, title, body } = req.body ?? {};
  if (!Array.isArray(recipientUserNames) || !recipientUserNames.length || !projectSlug) {
    return res.status(400).json({ error: "recipientUserNames and projectSlug are required" });
  }

  // slug で検索し、見つからなければ id で再検索（URLがIDベースの場合に対応）。
  // 識別子は組織ごとに付けるので、別の組織に同じ識別子のプロジェクトがありうる。使えるものだけを残す
  const columns = "id, organization_id, slack_access_token, slack_channel, slack_notifications_enabled";
  const bySlug = await sb.from("projects").select(columns).eq("slug", String(projectSlug))
    .order("created_at", { ascending: true }).order("id", { ascending: true });
  let candidates = bySlug.data ?? [];
  if (candidates.length === 0) {
    candidates = (await sb.from("projects").select(columns).eq("id", String(projectSlug))).data ?? [];
  }
  const usable: typeof candidates = [];
  for (const c of candidates) {
    const denied = await assertProjectAccess(sb, auth.caller, c.id);
    if (!denied) usable.push(c);
    else if (denied.status >= 500) return res.status(denied.status).json({ error: denied.error });
  }
  // 全組織を使えるオーナーで同じ識別子が2つ残ったら、自分の組織のものを選ぶ
  let project = usable[0];
  if (usable.length > 1) {
    const { data: me } = await sb.from("profiles").select("organization_id").eq("id", auth.caller.userId).maybeSingle();
    project = usable.find(p => p.organization_id === me?.organization_id) ?? project;
  }
  if (!project) return res.status(404).json({ error: "プロジェクトが見つかりません" });

  if (!project.slack_notifications_enabled || !project.slack_channel || !project.slack_access_token) {
    const reason = !project.slack_access_token
        ? "Slack未接続（アクセストークンなし）"
        : !project.slack_channel
          ? "通知チャンネルが未設定"
          : "Slack通知が無効";
    console.warn("[slack-notify] スキップ:", reason);
    return res.json({ skipped: true, reason });
  }

  const mentionOf = await slackMentionsByName(sb, recipientUserNames, project.organization_id);
  const mentions = recipientUserNames.map(mentionOf).join(" ");

  const text = `*${title}*\n${mentions} ${body}`;

  const slackRes = await fetch("https://slack.com/api/chat.postMessage", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${project.slack_access_token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ channel: project.slack_channel, text }),
  });

  const slackData = await slackRes.json() as { ok: boolean; error?: string };
  if (!slackData.ok) {
    console.error("[slack-notify] Slack API error:", slackData.error);
    return res.status(500).json({ error: slackData.error });
  }

  return res.json({ success: true });
}
