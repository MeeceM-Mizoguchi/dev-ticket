// KAIZEN202612-098-1 AI に渡す手順書を、短い入口の文と段階ごとの手順に分けて配る。
//
// 画面の「コピー」で、ブラウザが手順書を段階ごとに分けて POST /api/api-keys/runbook-create に送り、
// 実行の記録（runbook_runs）と、その実行だけで使う一時キーを作る。画面がコピーするのは、
// 一時キーと実行IDの入った curl のコマンドを書いた数行の入口の文だけ。
//
// AI は GET /api/v1/runbook?run=<実行ID> で入口の手順（決まり・参照と段階の一覧・前置き）を取り、
// 段階に入るたびに &step=<段階> でその段の手順だけを取る。各段の終わりに、次に取るコマンドを付ける。
//
// 一時キー
//   ・dvt_live_ で始まる（今の APIキーと同じ形。AI も API も区別しなくてよい）
//   ・平文は持たず、sha256 のハッシュだけを runbook_runs.temp_key_hash に持つ
//   ・権限は元の APIキー（api_key_id）と同じ。apiKeyAuth.ts / projectAuth.ts は、api_keys に無いハッシュのとき
//     ここで実行の記録を引き、元のキーとして扱う（元のキーの失効・期限切れ・アーカイブもそのまま効く）
//   ・発行から7日で切れる。画面から取り消せる（revoked_at）
//
// 手順の中のキー
//   手順書はブラウザで組み立てるので、キーの所には RUN_KEY_TOKEN を入れて送る。返すときに、
//   リクエストの Authorization の値（＝AI が使っている一時キー）に置き換える。DB に平文のキーは残らない。
import type { SupabaseClient } from "@supabase/supabase-js";

/** 手順の中のキーの置き場所。src/app/lib/runbook.ts の RUN_KEY_TOKEN と揃える */
export const RUN_KEY_TOKEN = "__DEVTICKET_RUN_KEY__";
/** 一時キーの有効期限（日） */
export const RUN_KEY_DAYS = 7;
/** 一時キーの接頭辞（一覧で見分ける用。dvt_live_ のあと） */
export const RUN_KEY_MARK = "dvt_live_run_";

export interface RunbookPart { name: string; title: string; body: string }

export interface RunbookRun {
  id: string;
  project_id: string;
  api_key_id: string;
  kind: string;
  title: string;
  intro: string;
  steps: RunbookPart[];
  refs: RunbookPart[];
  note: string | null;
  expires_at: string;
  revoked_at: string | null;
}

/**
 * api_keys に無いハッシュのとき、一時キーかどうかを調べる。
 *   none  … 一時キーでもない（表が無い DB も含む）
 *   error … 一時キーだが使えない（取り消し・期限切れ）
 *   ok    … 元の APIキーの id
 */
export async function resolveRunKey(sb: SupabaseClient, hash: string): Promise<
  { kind: "none" } | { kind: "error"; error: string } | { kind: "ok"; apiKeyId: string; runId: string }
> {
  const { data, error } = await sb.from("runbook_runs")
    .select("id, api_key_id, expires_at, revoked_at").eq("temp_key_hash", hash).maybeSingle();
  // 表が無い DB（SQL を当てる前）・見つからないときは、一時キーではない
  if (error || !data) return { kind: "none" };
  if (data.revoked_at) return { kind: "error", error: "この一時キーは取り消されています" };
  if (data.expires_at && new Date(data.expires_at as string).getTime() < Date.now()) {
    return { kind: "error", error: "この一時キーは有効期限が切れています（発行から7日）" };
  }
  return { kind: "ok", apiKeyId: data.api_key_id as string, runId: data.id as string };
}

const FENCE = "```";
// URL を先に書く。Claude Code の許可の設定（Bash(curl -sS "https://〈Dev Ticket〉/api/v1/runbook:*)）をドメインで絞れるように
const curlOf = (url: string) => `${FENCE}bash\ncurl -sS "${url}" -H "Authorization: Bearer ${RUN_KEY_TOKEN}"\n${FENCE}`;

const formatJst = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};

export function runbookUrl(baseUrl: string, runId: string, step?: string): string {
  const u = `${baseUrl}/api/v1/runbook?run=${encodeURIComponent(runId)}`;
  return step ? `${u}&step=${encodeURIComponent(step)}` : u;
}

/** 入口の手順 */
export function renderRunbookEntry(run: RunbookRun, baseUrl: string): string {
  const entry = runbookUrl(baseUrl, run.id);
  const out: string[] = [
    `# ${run.title}`,
    "",
    "この手順書は段階に分けてあります。**下の一覧の順に、段階に入るたびにその段の手順だけを curl で取り、書かれているとおりに進めてください。**",
    "",
    "## 取り方の決まり",
    "",
    "- 手順は必ず curl で取る。**WebFetch は使わない**（別のモデルで要約され、決まりが落ちるため）。",
    "- 各段の手順の終わりに、次に取るコマンドが書いてある。段階を飛ばさない。",
    "- **会話が要約されたら、この入口の手順を取り直して、今の段階の手順を読み直す。**入口のコマンド：",
    "",
    curlOf(entry),
    "",
    "- 手順の中の API を呼ぶときも、上のコマンドと同じ一時キー（Authorization の値）を使う。手順に書かれているキーも同じものです。",
    `- 一時キーの期限：${formatJst(run.expires_at)}（発行から${RUN_KEY_DAYS}日）。切れたら、利用者に画面からコピーし直してもらう。`,
  ];
  if (run.note) out.push(`- ${run.note}`);
  out.push("");
  out.push(
    "## 段階・参照の取り方",
    "",
    "下の一覧の step の値を、このコマンドの <step> に入れて取る：",
    "",
    curlOf(`${entry}&step=<step>`),
    "",
  );
  if (run.refs.length > 0) {
    out.push(
      "## 最初に読む参照（段階1に入る前に、上から順にすべて取って読む）",
      "",
      "段階の手順の中で、ここにある節（仕様 など）の名前が出てくる。最初に一度読んでおき、名前が出てきたら取り直して確かめる。",
      "",
      ...run.refs.map(r => `- ${r.title}（step=${r.name}）`),
      "",
    );
  }
  out.push("## 段階の一覧（上から順に）", "", ...run.steps.map((s, i) => `${i + 1}. ${s.title}（step=${s.name}）`), "");
  if (run.intro.trim()) {
    out.push("## 対象と前提（段階に分けていない部分。全段階で守る）", "", run.intro.trim(), "");
  }
  return out.join("\n");
}

/** 1つの段階（または参照）の手順。見つからなければ null */
export function renderRunbookStep(run: RunbookRun, baseUrl: string, name: string): string | null {
  const si = run.steps.findIndex(s => s.name === name);
  if (si >= 0) {
    const s = run.steps[si];
    const next = run.steps[si + 1];
    const out = [
      `# 段階 ${si + 1}/${run.steps.length}：${s.title}`,
      "",
      `（${run.title}。入口の決まりと「対象と前提」は、この段でも守る）`,
      "",
      s.body.trim(),
      "",
      "---",
      "",
    ];
    if (next) {
      out.push(`この段が終わったら、次の段階 ${si + 2}「${next.title}」の手順を取る：`, "", curlOf(runbookUrl(baseUrl, run.id, next.name)));
    } else {
      out.push("これで最後の段階です。");
    }
    if (run.note) out.push("", run.note);
    return out.join("\n");
  }
  const ri = run.refs.findIndex(r => r.name === name);
  if (ri >= 0) {
    const r = run.refs[ri];
    const next = run.refs[ri + 1];
    const out = [`# 参照 ${ri + 1}/${run.refs.length}：${r.title}`, "", r.body.trim(), "", "---", ""];
    if (next) out.push(`次の参照「${next.title}」を取る：`, "", curlOf(runbookUrl(baseUrl, run.id, next.name)));
    else if (run.steps[0]) out.push(`参照はこれで全部です。段階 1「${run.steps[0].title}」の手順を取る：`, "", curlOf(runbookUrl(baseUrl, run.id, run.steps[0].name)));
    return out.join("\n");
  }
  return null;
}

/** 手順の中のキーの置き場所を、AI が使っているキーに置き換える */
export const fillRunKey = (markdown: string, token: string) => markdown.split(RUN_KEY_TOKEN).join(token);

const asParts = (v: unknown): RunbookPart[] =>
  Array.isArray(v)
    ? v.filter(p => p && typeof p.name === "string" && typeof p.title === "string" && typeof p.body === "string")
      .map(p => ({ name: p.name, title: p.title, body: p.body }))
    : [];

export function toRunbookRun(row: any): RunbookRun {
  return {
    id: row.id, project_id: row.project_id, api_key_id: row.api_key_id, kind: row.kind, title: row.title,
    intro: row.intro ?? "", steps: asParts(row.steps), refs: asParts(row.refs), note: row.note ?? null,
    expires_at: row.expires_at, revoked_at: row.revoked_at ?? null,
  };
}
