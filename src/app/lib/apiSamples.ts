// 「他システムに組み込む」ときのサンプルコード。
//
// 画面（ApiIntegrationDialog の「組み込み」タブ）にそのまま貼れる形で返す。
// AI に渡す手順書（apiKeyPrompt.ts / apiImplementPrompt.ts）とは読者が違う。あちらは AI 向けの仕様書、
// こちらは人間が自分のコードへ写すためのもの。
//
// サンプルは10種類（登録・読み取り・修正・ステータス更新・PR紐づけ・PR作成・マージ・SQLの実行・DB の件数・コメント）。読み取り以降は、
// AI を通さずに外部のシステムからも同じ API を使えることを見せるためのもの。
// PR作成・マージ（BRU21-001）は api/github/[resource].ts にあり、PRとマージコミットが Dev Ticket の bot 名義になる。
// SQLの実行（KAIZEN202612-054）も同じファイルにあり、接続文字列を渡さずに、Dev Ticket に登録した DB へ流す。
// DB の件数（KAIZEN202612-089）も同じファイルにあり、同じ DB の件数（数字）だけを読む。
//
// ⚠️ ここのサンプルは api/v1/[resource].ts・api/github/[resource].ts（ticket-pull-create / ticket-merge / ticket-sql-run / ticket-sql-count）の
//    実装と一致していなければならない。
//    エンドポイント・ヘッダー・上限値・受けるステータス・エラーの条件を変えたら、こちらも直すこと。

/** サンプルを出せる言語 */
export type SampleLang = "curl" | "js" | "python";

export const SAMPLE_LANGS: { id: SampleLang; label: string }[] = [
  { id: "curl", label: "curl" },
  { id: "js", label: "JavaScript" },
  { id: "python", label: "Python" },
];

/** サンプルの種類（どの API を叩くか） */
export type SampleKind = "create" | "read" | "update" | "status" | "pull" | "pull-create" | "merge" | "sql-run" | "sql-count" | "comment";

/**
 * 種類ごとの説明。画面ではサンプルの上に「必要な権限」と注意を出す。
 * 権限は api/v1/[resource].ts の scope の判定と揃えること。
 */
export const SAMPLE_KINDS: { id: SampleKind; label: string; endpoint: string; permission: string; notes: string[] }[] = [
  {
    id: "create", label: "登録", endpoint: "POST /api/v1/tickets",
    permission: "登録のみ／すべて",
    notes: [],
  },
  {
    id: "read", label: "読み取り", endpoint: "GET /api/v1/ticket",
    permission: "読み取りのみ／すべて",
    notes: [
      "チケット1件の本文・画像・添付・コメントを返します。親を指定すると子チケット全部、子を指定すると親も一緒に返ります",
      "画像と添付の URL は認証なしで取得できます",
    ],
  },
  {
    id: "update", label: "修正", endpoint: "POST /api/v1/ticket-update",
    permission: "すべて",
    notes: [
      "送った項目だけを変えます。送らなかった項目は今のまま残ります",
      "updatedAt（読み取りで返る ticket.updatedAt）が必須です。読んだあとに画面で直されていたら 409 になり、上書きしません",
      "本文は descriptionHtml（読み取りで返るHTML）を直して送ると、画像・表・メンションが残ります。危ないタグ・属性は取り除いて保存します",
      "メンバーにいない担当者・登録されていない分類は変えずに warnings に理由を返します。担当者を変えても通知は送りません",
      "ステータスは画面のボタンと同じ動きです。レビュー中にして reviewer を指定すると、レビュアーに依頼の通知が届きます",
      "releaseNotRequired: true（リリース不要・作業のみ）を送ると、親チケットがその場でクローズになり、リリースノートに出なくなります",
      "closeCondition（親チケットだけ）で、クローズの条件（何をしたらクローズか。例：検証環境で動作確認する）を書けます。受入待ちのチケットの OK ボタンの名前（受入OK・テストOK など）は、ここに書いた確認の種類で決まります",
      "PR不要のリリース待ちのチケットは、releaseDate・prLinkWaived を変えた結果、リリース日が今日（日本時間）以前ならクローズになります",
      "変えた内容は、チケットのコメント欄に履歴として1件残ります",
    ],
  },
  {
    id: "status", label: "ステータス更新", endpoint: "POST /api/v1/ticket-status",
    permission: "すべて",
    notes: [
      "変更できる先は、親チケットが「進行中」「実装中断（コメントあり）」「レビュー中」「レビュー完了」「UAT完了」「受入待ち(環境名)」「リリース待ち」「クローズ」、子チケットが「進行中」「実装中断（コメントあり）」「対応完了」です",
      "「受入待ち(環境名)」は、マージは済んだが、受入条件の確認（検証環境・本番・外部の準備が要るもの）だけが残っている親チケットに付けます（例：受入待ち(dev)）。環境名は、ブランチ管理に登録した環境と main・production から選びます。プロジェクトに無い環境名を送ると、ステータスは変わらずにエラーになります。子チケットがすべて対応完了していることが要ります。マージのあと自動で「クローズ」「リリース待ち」になっていても、受入待ちに戻せます。「動作確認待ち」（前の名前）や環境の無い「受入待ち」を送ると、環境が空の受入待ちになります",
      "「実装完了 (dev／stg／main)」は、本番でないブランチへマージされたときに自動で付きます。API からは指定できません",
      "「実装中断（コメントあり）」は、未着手・進行中・実装完了のチケットだけにできます。「進行中」を送ると作業を再開できます",
      "前にしか進みません。すでに同じか先のステータスなら何もせず、changed: false が返ります",
      "保留中・取下のチケットと、子チケットが対応完了していない親をレビュー中より先にしようとしたときは 409 になります",
      "本番反映の確認が gate のプロジェクトで「クローズ」を送ると「リリース待ち」になり、warnings に理由が返ります（本番への反映を確認できたら自動でクローズになります）",
      "親チケットを「クローズ」にすると（gate で「リリース待ち」になったときも）、リリース日が空なら、その日（日本時間）がリリース日に入ります（入っている日付は変えません）",
      "APIでレビュー中にしても、レビュアーの指定・レビュー依頼の通知は行われません。レビューは画面からレビュアーを指定して依頼してください",
    ],
  },
  {
    id: "pull", label: "PR紐づけ", endpoint: "POST /api/v1/ticket-pull",
    permission: "すべて",
    notes: [
      "url はプロジェクトに登録した GitHub リポジトリのプルリクエストで、number と url の番号が一致している必要があります（違うと 400）",
      "すでに紐づいていれば changed: false が返ります。画面から手動で紐づけたPRは上書きしません",
    ],
  },
  {
    id: "pull-create", label: "PR作成", endpoint: "POST /api/github/ticket-pull-create",
    permission: "すべて",
    notes: [
      "PRは Dev Ticket の bot 名義で作られ、指定したチケットへそのまま紐づきます",
      "ブランチ（head）は先に push しておきます。ブランチ名にチケット番号が入っていないと 400 になります",
      "キーを発行した人に GitHub のPR作成権限が無いと 403 になります",
    ],
  },
  {
    id: "merge", label: "マージ", endpoint: "POST /api/github/ticket-merge",
    permission: "すべて",
    notes: [
      "そのチケットに紐づいたPRだけを、bot 名義で Squash マージします（dev・stg などの環境のあるリポジトリではマージコミット）。紐づいていないPRの番号は 400 になります",
      "コンフリクト・CIの失敗・必須のチェックやレビュー承認の不足・理由の入力が必要なときは、マージせずに 409 で理由を返します",
      "キーを発行した人に GitHub のマージ権限が無いと 403 になります",
    ],
  },
  {
    id: "sql-run", label: "SQLの実行", endpoint: "POST /api/github/ticket-sql-run",
    permission: "すべて",
    notes: [
      "PRのマージ先の環境が今見ている DB に、まだ流していない SQL を、追加された順に流します。接続先は、プロジェクトの「設定」の「インフラ」で登録したものです（応答に接続文字列は入りません）",
      "本番の環境・本番の DB（productionDb: true）は、マージの前に呼び、全部成功してからマージします。それ以外（false）は、マージのあとに呼びます",
      "productionDb が今の設定と違うときは、1本も流さずに 409 になります",
      "データや列を消す・書き換える SQL（drop・truncate・delete・update など）も流します。begin・commit を書いた SQL や、トランザクションの中で流せない文（vacuum・concurrently など）を含む SQL は、トランザクションで包まずに1文ずつ流します（途中で失敗すると、それより前の文は DB に残ります）",
      "正しい SQL でなかったとき（DB が SQL のエラーを返した・psql の命令がある・ファイルを読めない）は 409 で sqlFault が true になり、チケットに直してほしいことをコメントで登録して、起票者へ知らせます（feedback）。DB の側の都合（待ちきれなかった・時間切れ など）で流せなかったときは知らせません",
      "complete が false のときは続きがあります。true になるまで、同じ内容で呼びます。失敗したら 409 で、流したもの（ran）と残り（remaining）を返します",
      "キーを発行した人に GitHub のマージ権限が無いと 403、チケットに紐づいていないPRの番号は 400 になります",
    ],
  },
  {
    id: "sql-count", label: "DB の件数", endpoint: "POST /api/github/ticket-sql-count",
    permission: "すべて",
    notes: [
      "入れ先のブランチ（base）の環境が今見ている DB の件数（数字）だけを返します。読む DB の決め方は「SQLの実行」と同じです。PR は無くてもかまいません",
      "送った select を select count(*) from (…) の形に包んで流します。行の中身は返りません",
      "読み取り専用で流し、終わったら必ず取り消します。文を2つ以上書いたとき・delete・update などを書いたときは、DB は変わらず 409 になります。1回 10秒までです",
      "select の誤りのときは 409 で、DB のエラーの文を返します。sqlFault は返さず、チケットにコメントも入れません",
      "productionDb が今の設定と違うときは、読まずに 409 になります。キーを発行した人に GitHub のマージ権限が無いと 403 になります",
    ],
  },
  {
    id: "comment", label: "コメント", endpoint: "POST /api/v1/ticket-comment",
    permission: "すべて",
    notes: [
      "チケットにコメントを登録し、知らせる人にコメントの先頭のメンション・ベル・Slack（プロジェクトで有効なとき）で知らせます",
      "to … 知らせる相手。author（起票者。省くとこちら）か executor（実行者＝APIキーを発行した人）",
      "notify … ほかに知らせるメンバーの名前の配列（10人まで）。名前はプロジェクトのメンバーの名前（担当者と同じ。GET /api/v1/context で取れます）。同じ名前のメンバーが2人いると見分けられません",
      "notify だけを送ると、notify の人だけに知らせます（起票者には知らせません）。to も送ると、to の相手と notify の人の両方に知らせます。同じ人は1回だけ知らせます",
      "メンバーにいない名前は知らせず、コメントは登録して warnings に理由を返します。notify の名前で知らせられる人が1人もいないときは、to の相手（既定は起票者）に知らせます",
      "応答の notified に、実際に知らせた人の一覧が入ります",
      "pause: true を付けると、チケットのステータスが「実装中断（コメントあり）」になります（質問して止まるとき）",
    ],
  },
];

export interface SampleContext {
  /** 例: "https://dv-ticket.com"。末尾のスラッシュは含めない */
  baseUrl: string;
  sprintId: string;
  /** 発行直後・復号できた場合のみ平文キー。無ければプレースホルダを出す */
  plainKey?: string;
  /** 読み取り・ステータス更新・PR紐づけの例に使う WBS。チケット詳細から開いたときはそのチケット */
  wbs?: string;
}

const KEY_PLACEHOLDER = "dvt_live_ここにAPIキー";

/** 1リクエストで送れる上限（api/v1/[resource].ts と揃えること） */
export const API_LIMITS = {
  parentsPerRequest: 200,
  childrenPerParent: 50,
  requestsPerMinute: 60,
  listDefaultLimit: 100,
  listMaxLimit: 500,
} as const;

/**
 * キーの置き場所。
 * ソースに直接書くとGitに入って漏れるため、サンプルは環境変数から読む形で統一する。
 * curl だけは手元で1回叩く用途なので、そのまま実行できる形にしている。
 */
export function buildKeySetupSnippet(key: string): string {
  return `# macOS / Linux
export DEV_TICKET_API_KEY="${key}"

# Windows (PowerShell)
$env:DEV_TICKET_API_KEY="${key}"

# .env に書く場合
DEV_TICKET_API_KEY=${key}`;
}

function curlSample(c: SampleContext, key: string): string {
  return `# ① まず疎通確認。登録先スプリントや担当者名の候補が返る
curl ${c.baseUrl}/api/v1/context \\
  -H "Authorization: Bearer ${key}"

# ② チケットを登録する
#    tickets は配列。1回のリクエストで複数件まとめて送れる
curl -X POST ${c.baseUrl}/api/v1/tickets \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "sprintId": "${c.sprintId}",
    "tickets": [
      {
        "title": "ログイン画面のバリデーション追加",
        "status": "未着手",
        "priority": "高",
        "description": "**概要**\\nメールアドレス欄に入力チェックが無い。"
      }
    ]
  }'

# ③ 既に登録されているチケットに子チケットを足す
#    まず親を探す（q はタイトルの部分一致。wbs / sprintId でも絞れる）
curl "${c.baseUrl}/api/v1/tickets?q=認証&limit=20" \\
  -H "Authorization: Bearer ${key}"

#    返ってきた wbs を parentWbs に渡す。枝番（T-012-3 など）は既存の子の続きから自動で振られる。
#    登録先スプリントは親と同じになるので sprintId は要らない
curl -X POST ${c.baseUrl}/api/v1/tickets \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "tickets": [
      { "title": "申請画面の作成", "priority": "高", "parentWbs": "T-012" },
      { "title": "リセットメール送信APIの作成", "priority": "高", "parentWbs": "T-012" }
    ]
  }'`;
}

function jsSample(c: SampleContext): string {
  return `// Node.js 18+ / ブラウザ どちらでも動く（CORS は開放済み）
// キーはソースに書かず環境変数から読む（Gitに入れないため）
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function postTickets(body) {
  const res = await fetch("${c.baseUrl}/api/v1/tickets", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });

  const json = await res.json();
  if (!res.ok) {
    // 401:キーが無効 403:プラン上限 429:リクエスト過多
    throw new Error(\`\${res.status}: \${json.error}\`);
  }

  // 担当者名や分類名が解決できなかった場合はここに理由が入る（登録自体は成功）
  if (json.warnings?.length) console.warn(json.warnings);

  return json.created; // [{ wbs: "T-054", title: "…", parentWbs: null }]
}

// 新しくチケットを作る
const createTickets = tickets => postTickets({ sprintId: "${c.sprintId}", tickets });

// 既に登録されているチケットに子チケットを足す。
// 枝番（T-012-3 など）は既存の子の続きから自動で振られ、登録先スプリントは親と同じになる。
const addChildTickets = (parentWbs, children) =>
  postTickets({ tickets: children.map(c => ({ ...c, parentWbs })) });

// 子を足す親を探す（q はタイトルの部分一致。wbs / sprintId でも絞れる）
async function findTickets(query) {
  const res = await fetch(\`${c.baseUrl}/api/v1/tickets?\${new URLSearchParams(query)}\`, {
    headers: { "Authorization": \`Bearer \${API_KEY}\` },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(\`\${res.status}: \${json.error}\`);
  return json.tickets; // parentWbs が null のものだけが親になれる
}

// ── ここから下が「自分のシステムのデータ」を渡す部分 ──
// 例: 自社の問い合わせ管理から、未対応の不具合をチケット化する
const issues = await db.query("SELECT * FROM issues WHERE ticket_wbs IS NULL");

const created = await createTickets(
  issues.map(issue => ({
    title: issue.subject,                    // 必須。これだけでも登録できる
    status: "未着手",
    priority: issue.urgent ? "高" : "中",
    description: \`**概要**\\n\${issue.body}\`,   // Markdown で書く
    // 該当が無い項目はキーごと省略する（空文字を入れない）
  })),
);

console.log(created); // [{ wbs: "T-054", title: "…" }, …]

// 例: 既に登録されている親チケットに、作業単位の子チケットをぶら下げる
const [parent] = await findTickets({ q: "ユーザー認証", limit: "20" });
await addChildTickets(parent.wbs, [
  { title: "申請画面の作成", priority: "高" },
  { title: "リセットメール送信APIの作成", priority: "高" },
]);`;
}

function pythonSample(c: SampleContext): string {
  return `import os
import requests

# キーはソースに書かず環境変数から読む（Gitに入れないため）
API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def post_tickets(payload):
    res = requests.post(
        f"{BASE_URL}/api/v1/tickets",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json=payload,
        timeout=30,
    )

    body = res.json()
    if not res.ok:
        # 401:キーが無効 403:プラン上限 429:リクエスト過多
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")

    # 担当者名や分類名が解決できなかった場合はここに理由が入る（登録自体は成功）
    for w in body.get("warnings", []):
        print("警告:", w)

    return body["created"]  # [{"wbs": "T-054", "title": "…", "parentWbs": None}]


def create_tickets(tickets):
    """新しくチケットを作る"""
    return post_tickets({"sprintId": "${c.sprintId}", "tickets": tickets})


def add_child_tickets(parent_wbs, children):
    """既に登録されているチケットに子チケットを足す。

    枝番（T-012-3 など）は既存の子の続きから自動で振られ、登録先スプリントは親と同じになる。
    """
    return post_tickets({"tickets": [{**c, "parentWbs": parent_wbs} for c in children]})


def find_tickets(**query):
    """子を足す親を探す（q はタイトルの部分一致。wbs / sprintId でも絞れる）"""
    res = requests.get(
        f"{BASE_URL}/api/v1/tickets",
        headers={"Authorization": f"Bearer {API_KEY}"},
        params=query,
        timeout=30,
    )
    body = res.json()
    if not res.ok:
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    return body["tickets"]  # parentWbs が None のものだけが親になれる


# ── ここから下が「自分のシステムのデータ」を渡す部分 ──
# 例: 監視ツールで拾ったエラーをチケット化する
created = create_tickets([
    {
        "title": alert.summary,                       # 必須。これだけでも登録できる
        "status": "未着手",
        "priority": "高" if alert.severity == "critical" else "中",
        "description": f"**概要**\\n{alert.detail}",   # Markdown で書く
        # 該当が無い項目はキーごと省略する（空文字を入れない）
    }
    for alert in alerts
])

print(created)  # [{"wbs": "T-054", "title": "…"}, …]

# 例: 既に登録されている親チケットに、作業単位の子チケットをぶら下げる
parent = find_tickets(q="ユーザー認証", limit=20)[0]
add_child_tickets(parent["wbs"], [
    {"title": "申請画面の作成", "priority": "高"},
    {"title": "リセットメール送信APIの作成", "priority": "高"},
])`;
}

// ── 読み取り（GET /api/v1/ticket） ──────────────────────────────

function readCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
#
# チケット1件の本文・画像・添付・コメントを返す。
# 親を指定すると子チケット全部（children）、子を指定すると親（parent）も一緒に返る
curl "${c.baseUrl}/api/v1/ticket?wbs=${wbs}" \\
  -H "Authorization: Bearer ${key}"

# 応答の例
# {
#   "project": { "name": "…", "slug": "…" },
#   "ticket": {
#     "wbs": "${wbs}", "title": "…", "status": "進行中", "priority": "高", "assignee": "…",
#     "url": "…（Dev Ticket 上のチケットのURL）",
#     "description": "本文（Markdown 風のテキスト）",
#     "images": ["https://…"], "attachments": [], "comments": [],
#     "descriptionHtml": "<p>保存されている本文のHTML</p>", "updatedAt": "…（修正するときに送り返す）",
#     "labels": [], "attachedImages": [], "releaseDate": null, "operationVerified": false, "releaseNotRequired": false
#   },
#   "parent": null,
#   "children": [ { "wbs": "${wbs}-1", "…": "ticket と同じ形" } ]
# }
# 404: チケットがこのキーのプロジェクトに無い`;
}

function readJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
// キーはソースに書かず環境変数から読む（Gitに入れないため）
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function getTicket(wbs) {
  const res = await fetch(\`${c.baseUrl}/api/v1/ticket?\${new URLSearchParams({ wbs })}\`, {
    headers: { "Authorization": \`Bearer \${API_KEY}\` },
  });

  const json = await res.json();
  if (!res.ok) {
    // 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  // ticket … 指定したチケット / parent … 子を指定したときの親 / children … 親を指定したときの子（WBS 順）
  return json;
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社の進捗ボードに、チケットと子チケットの進み具合を出す
const { ticket, children } = await getTicket("${wbs}");

console.log(\`\${ticket.wbs} \${ticket.status} \${ticket.title}\`);
for (const child of children) {
  console.log(\`  \${child.wbs} \${child.status} \${child.title}\`);
}`;
}

function readPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
import os
import requests

# キーはソースに書かず環境変数から読む（Gitに入れないため）
API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def get_ticket(wbs):
    res = requests.get(
        f"{BASE_URL}/api/v1/ticket",
        headers={"Authorization": f"Bearer {API_KEY}"},
        params={"wbs": wbs},
        timeout=30,
    )

    body = res.json()
    if not res.ok:
        # 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")

    # ticket … 指定したチケット / parent … 子を指定したときの親 / children … 親を指定したときの子（WBS 順）
    return body


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社の進捗ボードに、チケットと子チケットの進み具合を出す
data = get_ticket("${wbs}")
ticket = data["ticket"]

print(ticket["wbs"], ticket["status"], ticket["title"])
for child in data["children"]:
    print("  ", child["wbs"], child["status"], child["title"])`;
}

// ── 修正（POST /api/v1/ticket-update。ENHA2-057） ────────────────

const UPDATE_RULES = [
  "送った項目だけを変える（送らなかった項目は今のまま）。updatedAt は必須",
  "・updatedAt は GET /api/v1/ticket で読んだ ticket.updatedAt。読んだあとに画面で直されていたら 409（上書きしない）",
  "・本文は descriptionHtml（読み取りで返るHTML）を直して送ると、画像・表・メンションが残る",
  "・担当者・分類が見つからないときは、その項目を変えずに warnings に理由が入る（担当者を変えても通知は送らない）",
  "・見積工数は開始日・期限日から「日数×8時間」で自動で計算し直す（estimatedHours は送れない）",
  "・status は画面のボタンと同じ動き。レビュー中にして reviewer を指定すると、レビュアーへ通知が届く",
  "・releaseNotRequired: true（リリース不要・作業のみ）で親チケットはその場でクローズ（リリースノートに出ない）",
  "・closeCondition（親チケットだけ）でクローズの条件（何をしたらクローズか）を書ける。受入待ちの OK ボタンの名前（受入OK・テストOK など）が決まる",
  "・PR不要のリリース待ちは、releaseDate・prLinkWaived を変えてリリース日が今日（日本時間）以前ならクローズ",
];

function updateCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", UPDATE_RULES)}

# ① 今の値を読む（応答の ticket.updatedAt を控える）
curl "${c.baseUrl}/api/v1/ticket?wbs=${wbs}" \\
  -H "Authorization: Bearer ${key}"

# ② 変える項目だけを送る
curl -X POST ${c.baseUrl}/api/v1/ticket-update \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "wbs": "${wbs}",
    "updatedAt": "<①の ticket.updatedAt>",
    "dueDate": "2026/11/25",
    "priority": "高",
    "assignee": "山田太郎"
  }'

# 応答の例
# { "ok": true, "changed": true, "wbs": "${wbs}", "status": "進行中",
#   "changes": ["優先度 中 → 高", "担当者 未割り当て → 「山田太郎」", "期限日 11/20 → 11/25"],
#   "updatedAt": "…", "warnings": [] }
# 409: 読んだあとに画面で直されている（①からやり直す）
#
# Windows で日本語が化けて 400 になるときは、本文を UTF-8 のファイルに保存して
# -d の代わりに --data-binary @body.json で送る`;
}

function updateJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", UPDATE_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;
const headers = { "Authorization": \`Bearer \${API_KEY}\`, "Content-Type": "application/json" };

async function getTicket(wbs) {
  const res = await fetch(\`${c.baseUrl}/api/v1/ticket?\${new URLSearchParams({ wbs })}\`, { headers });
  const json = await res.json();
  if (!res.ok) throw new Error(\`\${res.status}: \${json.error}\`);
  return json.ticket;
}

async function updateTicket(wbs, updatedAt, fields) {
  const res = await fetch("${c.baseUrl}/api/v1/ticket-update", {
    method: "POST",
    headers,
    body: JSON.stringify({ wbs, updatedAt, ...fields }),
  });
  const json = await res.json();
  if (res.status === 409) {
    // 読んだあとに画面などで直されている。上書きしないので、読み直してから判断する
    console.warn(json.error);
    return null;
  }
  if (!res.ok) {
    // 400:入力の誤り 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  // 担当者・分類が見つからなかった項目などは、変えずにここへ理由が入る
  if (json.warnings?.length) console.warn(json.warnings);
  return json; // { ok, changed, wbs, status, changes, updatedAt, warnings }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社の工程表で期限を延ばしたら、Dev Ticket の期限日と優先度も合わせる
const ticket = await getTicket("${wbs}");
await updateTicket(ticket.wbs, ticket.updatedAt, { dueDate: "2026/11/25", priority: "高" });

// 例: 本文の一部だけを直す（HTML のまま直すと、画像・表・メンションが残る）
const latest = await getTicket("${wbs}");
await updateTicket(latest.wbs, latest.updatedAt, {
  descriptionHtml: latest.descriptionHtml.replace("確認中", "確認済み"),
});`;
}

function updatePythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", UPDATE_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"
HEADERS = {"Authorization": f"Bearer {API_KEY}", "Content-Type": "application/json"}


def get_ticket(wbs):
    res = requests.get(f"{BASE_URL}/api/v1/ticket", headers=HEADERS, params={"wbs": wbs}, timeout=30)
    body = res.json()
    if not res.ok:
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    return body["ticket"]


def update_ticket(wbs, updated_at, **fields):
    res = requests.post(
        f"{BASE_URL}/api/v1/ticket-update",
        headers=HEADERS,
        json={"wbs": wbs, "updatedAt": updated_at, **fields},
        timeout=30,
    )
    body = res.json()
    if res.status_code == 409:
        # 読んだあとに画面などで直されている。上書きしないので、読み直してから判断する
        print("更新されていたため取りやめました:", body.get("error"))
        return None
    if not res.ok:
        # 400:入力の誤り 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    # 担当者・分類が見つからなかった項目などは、変えずにここへ理由が入る
    for w in body.get("warnings", []):
        print("警告:", w)
    return body  # {"ok", "changed", "wbs", "status", "changes", "updatedAt", "warnings"}


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社の工程表で期限を延ばしたら、Dev Ticket の期限日と優先度も合わせる
ticket = get_ticket("${wbs}")
update_ticket(ticket["wbs"], ticket["updatedAt"], dueDate="2026/11/25", priority="高")

# 例: レビュアーを指定してレビュー中にする（レビュアーに依頼の通知が届く）
latest = get_ticket("${wbs}")
update_ticket(latest["wbs"], latest["updatedAt"], status="レビュー中", reviewer="山田太郎")`;
}

// ── ステータス更新（POST /api/v1/ticket-status） ──────────────────

const STATUS_RULES = [
  "変更できる先: 進行中・実装中断（コメントあり）（親・子）／レビュー中・レビュー完了・UAT完了・受入待ち(環境名)・リリース待ち・クローズ（親チケットのみ）／対応完了（子チケットのみ）",
  "・受入待ち(環境名)は、マージ済みで受入条件の確認だけが残っているとき（例：受入待ち(dev)。環境名はブランチ管理の環境と main・production）。自動で クローズ・リリース待ち になっていても戻せる",
  "・実装完了 (dev／stg／main) はマージで自動で付くので指定できない。実装中断（コメントあり）からは「進行中」を送ると再開できる",
  "・前にしか進まない。すでに同じか先のステータスなら何もせず changed: false が返る",
  "・本番反映の確認が gate のプロジェクトでは、クローズはリリース待ちになる（warnings に理由。反映を確認できたら自動でクローズ）",
  "・親をクローズにすると（gate でリリース待ちになったときも）、リリース日が空なら、その日（日本時間）がリリース日に入る",
  "・409: 保留中・取下のチケット／子チケットが対応完了していない親をレビュー中より先にしようとしたとき",
  "       （読んでから書くまでに、画面でステータスが変えられたときも 409）",
  "・APIでレビュー中にしても、レビュアーの指定・レビュー依頼の通知は行われない（レビューは画面から依頼する）",
  "・子を進行中にしたとき、親が未着手なら親も進行中になる（応答の parentStarted に親の WBS が入る）",
];

/** 説明の行をコメントにする（# か //） */
const commentLines = (prefix: string, lines: string[]) => lines.map(l => `${prefix} ${l}`).join("\n");

function statusCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", STATUS_RULES)}
curl -X POST ${c.baseUrl}/api/v1/ticket-status \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "wbs": "${wbs}", "status": "進行中" }'

# 応答の例
# { "ok": true, "changed": true, "wbs": "${wbs}", "from": "未着手", "status": "進行中", "parentStarted": null, "warnings": [] }
# すでに同じか先のステータスのとき
# { "ok": true, "changed": false, "wbs": "${wbs}", "status": "進行中", "parentStarted": null, "message": "すでに「進行中」のため変更していません" }
#
# Windows で日本語の status が化けて 400 になるときは、本文を UTF-8 のファイルに保存して
# -d の代わりに --data-binary @body.json で送る`;
}

function statusJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", STATUS_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function updateStatus(wbs, status) {
  const res = await fetch("${c.baseUrl}/api/v1/ticket-status", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, status }),
  });

  const json = await res.json();
  if (res.status === 409) {
    // 保留中・取下／子が終わっていない親をレビュー中にしようとした／直前に画面で変更された。
    // 送り直しても通らないので、理由を残して人に任せる
    console.warn(json.error);
    return null;
  }
  if (!res.ok) {
    // 400:指定できないステータス 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
    throw new Error(\`\${res.status}: \${json.error}\`);
  }

  // changed: false … すでに同じか先のステータスだったので、何もしていない（正常）
  if (json.warnings?.length) console.warn(json.warnings);
  return json; // { ok, changed, wbs, from, status, parentStarted, warnings }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社の作業管理で着手・完了を記録したら、Dev Ticket の子チケットも進める
await updateStatus("${wbs}-1", "進行中");
await updateStatus("${wbs}-1", "対応完了");

// 子がすべて対応完了したら、親をレビュー中にする（レビュアーの指定と通知は画面から）
await updateStatus("${wbs}", "レビュー中");`;
}

function statusPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", STATUS_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def update_status(wbs, status):
    res = requests.post(
        f"{BASE_URL}/api/v1/ticket-status",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json={"wbs": wbs, "status": status},
        timeout=30,
    )

    body = res.json()
    if res.status_code == 409:
        # 保留中・取下／子が終わっていない親をレビュー中にしようとした／直前に画面で変更された。
        # 送り直しても通らないので、理由を残して人に任せる
        print("変更できません:", body.get("error"))
        return None
    if not res.ok:
        # 400:指定できないステータス 401:キーが無効 403:キーの権限不足 404:チケットが無い 429:リクエスト過多
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")

    # changed が False … すでに同じか先のステータスだったので、何もしていない（正常）
    for w in body.get("warnings", []):
        print("警告:", w)
    return body  # {"ok", "changed", "wbs", "from", "status", "parentStarted", "warnings"}


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社の作業管理で着手・完了を記録したら、Dev Ticket の子チケットも進める
update_status("${wbs}-1", "進行中")
update_status("${wbs}-1", "対応完了")

# 子がすべて対応完了したら、親をレビュー中にする（レビュアーの指定と通知は画面から）
update_status("${wbs}", "レビュー中")`;
}

// ── PR紐づけ（POST /api/v1/ticket-pull） ─────────────────────────

const PULL_RULES = [
  "url はプロジェクトに登録した GitHub リポジトリのプルリクエストであること",
  "number と url の番号が一致していないと 400（リポジトリが違う・未登録のときも 400）",
  "すでに紐づいていれば changed: false。画面から手動で紐づけたPRは上書きしない",
];

const PULL_URL_EXAMPLE = "https://github.com/your-org/your-repo/pull/123";

function pullCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", PULL_RULES)}
curl -X POST ${c.baseUrl}/api/v1/ticket-pull \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "wbs": "${wbs}",
    "number": 123,
    "url": "${PULL_URL_EXAMPLE}",
    "title": "${wbs} ログイン画面のバリデーション追加"
  }'

# 応答の例
# { "ok": true, "changed": true, "wbs": "${wbs}", "number": 123, "url": "${PULL_URL_EXAMPLE}" }`;
}

function pullJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", PULL_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function linkPullRequest(wbs, pr) {
  const res = await fetch("${c.baseUrl}/api/v1/ticket-pull", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, number: pr.number, url: pr.url, title: pr.title }),
  });

  const json = await res.json();
  if (!res.ok) {
    // 400:リポジトリ・番号の不一致 401:キーが無効 403:キーの権限不足 404:チケットが無い
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  return json; // { ok, changed, wbs, number, url }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社のリリースツールが作ったプルリクエストを、チケットに紐づける
await linkPullRequest("${wbs}", {
  number: 123,
  url: "${PULL_URL_EXAMPLE}",
  title: "${wbs} ログイン画面のバリデーション追加",
});`;
}

function pullPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", PULL_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def link_pull_request(wbs, number, url, title):
    res = requests.post(
        f"{BASE_URL}/api/v1/ticket-pull",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json={"wbs": wbs, "number": number, "url": url, "title": title},
        timeout=30,
    )

    body = res.json()
    if not res.ok:
        # 400:リポジトリ・番号の不一致 401:キーが無効 403:キーの権限不足 404:チケットが無い
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    return body  # {"ok", "changed", "wbs", "number", "url"}


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社のリリースツールが作ったプルリクエストを、チケットに紐づける
link_pull_request(
    "${wbs}",
    number=123,
    url="${PULL_URL_EXAMPLE}",
    title="${wbs} ログイン画面のバリデーション追加",
)`;
}

// ── PR作成・マージ（POST /api/github/ticket-pull-create・ticket-merge） ─────

const PULL_CREATE_RULES = [
  "PRは Dev Ticket の bot 名義で作られ、wbs のチケットへそのまま紐づく",
  "head は push 済みのブランチ名。チケット番号が入っていないと 400",
  "base を省くと、プロジェクトの既定ブランチへのPRになる",
  "403: キーを発行した人に GitHub のPR作成権限が無い ／ 409: 同じブランチのPRが既にある・差分が無い",
];

const MERGE_RULES = [
  "wbs のチケットに紐づいたPRだけを、bot 名義で Squash マージする（dev・stg などの環境のあるリポジトリではマージコミット。紐づいていないPRは 400）",
  "409: コンフリクト・CIの失敗・必須のチェックやレビュー承認の不足・理由の入力が必要（人が画面からマージする）",
  "403: キーを発行した人に GitHub のマージ権限が無い",
];

function pullCreateCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", PULL_CREATE_RULES)}
curl -X POST ${c.baseUrl}/api/github/ticket-pull-create \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "wbs": "${wbs}",
    "head": "feature/${wbs}",
    "title": "${wbs} ログイン画面のバリデーション追加",
    "body": "## 概要\\nメールアドレス欄に入力チェックを追加"
  }'

# 応答の例
# { "ok": true, "number": 123, "url": "${PULL_URL_EXAMPLE}", "title": "…", "wbs": "${wbs}", "linked": true }`;
}

function pullCreateJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", PULL_CREATE_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function createPullRequest(wbs, { head, title, body, base }) {
  const res = await fetch("${c.baseUrl}/api/github/ticket-pull-create", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, head, title, body, base }),
  });

  const json = await res.json();
  if (!res.ok) {
    // 400:ブランチ名にチケット番号が無い 401:キーが無効 403:権限不足 404:チケットが無い 409:PRが既にある・差分が無い
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  // linked が false なら、PRは作れたがチケットへの紐づけに失敗している（理由は linkError）
  if (!json.linked) console.warn(json.linkError);
  return json; // { ok, number, url, title, wbs, linked }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社のリリースツールが push したブランチから、PRを bot 名義で作る
const pr = await createPullRequest("${wbs}", {
  head: "feature/${wbs}",
  title: "${wbs} ログイン画面のバリデーション追加",
  body: "## 概要\\nメールアドレス欄に入力チェックを追加",
});
console.log(pr.url);`;
}

function pullCreatePythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", PULL_CREATE_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def create_pull_request(wbs, head, title, body="", base=None):
    payload = {"wbs": wbs, "head": head, "title": title, "body": body}
    if base:
        payload["base"] = base
    res = requests.post(
        f"{BASE_URL}/api/github/ticket-pull-create",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json=payload,
        timeout=60,
    )

    data = res.json()
    if not res.ok:
        # 400:ブランチ名にチケット番号が無い 401:キーが無効 403:権限不足 404:チケットが無い 409:PRが既にある・差分が無い
        raise RuntimeError(f"{res.status_code}: {data.get('error')}")
    # linked が False なら、PRは作れたがチケットへの紐づけに失敗している（理由は linkError）
    if not data.get("linked"):
        print("警告:", data.get("linkError"))
    return data  # {"ok", "number", "url", "title", "wbs", "linked"}


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社のリリースツールが push したブランチから、PRを bot 名義で作る
pr = create_pull_request(
    "${wbs}",
    head="feature/${wbs}",
    title="${wbs} ログイン画面のバリデーション追加",
    body="## 概要\\nメールアドレス欄に入力チェックを追加",
)
print(pr["url"])`;
}

function mergeCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", MERGE_RULES)}
curl -X POST ${c.baseUrl}/api/github/ticket-merge \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "wbs": "${wbs}", "number": 123 }'

# 応答の例
# { "ok": true, "sha": "<マージコミットのSHA>", "wbs": "${wbs}", "number": 123 }`;
}

function mergeJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", MERGE_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function mergePullRequest(wbs, number) {
  const res = await fetch("${c.baseUrl}/api/github/ticket-merge", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, number }),
  });

  const json = await res.json();
  if (res.status === 409) {
    // コンフリクト・CIの失敗・承認不足など。送り直しても通らないので、理由を残して人に任せる
    console.warn(json.error);
    return null;
  }
  if (!res.ok) {
    // 400:チケットに紐づいていないPR 401:キーが無効 403:権限不足 404:チケットが無い
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  return json; // { ok, sha, wbs, number }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 自社のリリースツールで承認が済んだら、チケットのPRを bot 名義でマージする
await mergePullRequest("${wbs}", 123);`;
}

function mergePythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", MERGE_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def merge_pull_request(wbs, number):
    res = requests.post(
        f"{BASE_URL}/api/github/ticket-merge",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json={"wbs": wbs, "number": number},
        timeout=60,
    )

    body = res.json()
    if res.status_code == 409:
        # コンフリクト・CIの失敗・承認不足など。送り直しても通らないので、理由を残して人に任せる
        print("マージできません:", body.get("error"))
        return None
    if not res.ok:
        # 400:チケットに紐づいていないPR 401:キーが無効 403:権限不足 404:チケットが無い
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    return body  # {"ok", "sha", "wbs", "number"}


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 自社のリリースツールで承認が済んだら、チケットのPRを bot 名義でマージする
merge_pull_request("${wbs}", 123)`;
}

// ── SQLの実行（POST /api/github/ticket-sql-run。KAIZEN202612-054） ─────

const SQL_RUN_RULES = [
  "PRのマージ先の環境が今見ている DB に、まだ流していない SQL を、追加された順に流す",
  "productionDb … 本番の環境・本番の DB なら true（マージの前に呼ぶ）。それ以外は false（マージのあとに呼ぶ）。今の設定と違えば 409",
  "complete が false なら続きがある。true になるまで、同じ内容で呼ぶ",
  "409: SQL の失敗・流す先が決まらない・本番の DB に流す SQL にデータを消す文がある・マージできない など（理由は error）",
  "403: キーを発行した人に GitHub のマージ権限が無い",
];

function sqlRunCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", SQL_RUN_RULES)}
curl -X POST ${c.baseUrl}/api/github/ticket-sql-run \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "wbs": "${wbs}", "number": 123, "productionDb": false }'

# 応答の例
# { "ok": true, "complete": true, "database": "検証用", "productionDb": false,
#   "ran": [ { "file": "supabase/add_column.sql", "result": "success" } ], "remaining": [] }`;
}

function sqlRunJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", SQL_RUN_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function runSql(wbs, number, productionDb) {
  const ran = [];
  for (;;) {
    const res = await fetch("${c.baseUrl}/api/github/ticket-sql-run", {
      method: "POST",
      headers: {
        "Authorization": \`Bearer \${API_KEY}\`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ wbs, number, productionDb }),
    });

    const json = await res.json();
    if (!res.ok) {
      // 409:流さずに止めた・途中で失敗した。ran に流したもの、remaining に残りが入る（送り直さず、理由を見て直す）
      throw new Error(\`\${res.status}: \${json.error}\`);
    }
    ran.push(...json.ran);
    if (json.complete) return { database: json.database, ran };
  }
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 検証環境へマージしたあとに、検証用の DB へ SQL を流す
const result = await runSql("${wbs}", 123, false);
console.log(result.database, result.ran.map(x => x.file));`;
}

function sqlRunPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", SQL_RUN_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def run_sql(wbs, number, production_db):
    ran = []
    while True:
        res = requests.post(
            f"{BASE_URL}/api/github/ticket-sql-run",
            headers={
                "Authorization": f"Bearer {API_KEY}",
                "Content-Type": "application/json",
            },
            json={"wbs": wbs, "number": number, "productionDb": production_db},
            timeout=90,
        )

        body = res.json()
        if not res.ok:
            # 409:流さずに止めた・途中で失敗した。ran に流したもの、remaining に残りが入る（送り直さず、理由を見て直す）
            raise RuntimeError(f"{res.status_code}: {body.get('error')}")
        ran += body["ran"]
        if body["complete"]:
            return body["database"], ran


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 検証環境へマージしたあとに、検証用の DB へ SQL を流す
database, ran = run_sql("${wbs}", 123, False)
print(database, [x["file"] for x in ran])`;
}

// ── DB の件数を読む（POST /api/github/ticket-sql-count。KAIZEN202612-089） ─────

const SQL_COUNT_RULES = [
  "入れ先のブランチ（base）の環境が今見ている DB の、件数（数字）だけを返す。PR は無くてよい",
  "sql … 読むだけの select（または with で始まる文）を1つ。Dev Ticket が select count(*) from (sql) の形に包んで流す（数えたい行を返す select を書く）",
  "読み取り専用で流し、必ず取り消す。文を2つ以上・delete・update などを書くと、DB は変わらず 409",
  "productionDb … 本番の DB なら true。今の設定と違えば 409",
  "409: select ではない・select の誤り（DB のエラーの文が入る）・10秒を超えた・DB が決まらない など（理由は error）",
];

function sqlCountCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", SQL_COUNT_RULES)}
curl -X POST ${c.baseUrl}/api/github/ticket-sql-count \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "wbs": "${wbs}", "base": "dev", "productionDb": false, "sql": "select id from orders where status = 1" }'

# 応答の例
# { "ok": true, "count": 34, "database": "検証用", "base": "dev", "productionDb": false }`;
}

function sqlCountJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", SQL_COUNT_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function countRows(wbs, base, productionDb, sql) {
  const res = await fetch("${c.baseUrl}/api/github/ticket-sql-count", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, base, productionDb, sql }),
  });

  const json = await res.json();
  if (!res.ok) {
    // 409:読まずに止めた（select の誤り・時間切れ など）。DB は変わっていない
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  return json.count;
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 消す前に、ほかの表から使われている件数を確かめる
const used = await countRows("${wbs}", "dev", false, "select id from orders where product_id = 'air-1t'");
console.log(used);`;
}

function sqlCountPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", SQL_COUNT_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def count_rows(wbs, base, production_db, sql):
    res = requests.post(
        f"{BASE_URL}/api/github/ticket-sql-count",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json={"wbs": wbs, "base": base, "productionDb": production_db, "sql": sql},
        timeout=60,
    )

    body = res.json()
    if not res.ok:
        # 409:読まずに止めた（select の誤り・時間切れ など）。DB は変わっていない
        raise RuntimeError(f"{res.status_code}: {body.get('error')}")
    return body["count"]


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 消す前に、ほかの表から使われている件数を確かめる
used = count_rows("${wbs}", "dev", False, "select id from orders where product_id = 'air-1t'")
print(used)`;
}

// ── コメントを登録して知らせる（POST /api/v1/ticket-comment。BRU25-001・KAIZEN202612-092・096） ─────

const COMMENT_RULES = [
  "body … コメントの本文（Markdown）。必須",
  "to … author（起票者。省くとこちら）／executor（実行者＝APIキーを発行した人）",
  "notify … ほかに知らせるメンバーの名前の配列（10人まで）。notify だけなら notify の人だけ、to も送れば両方に知らせる",
  "メンバーにいない名前は知らせず warnings に理由が入る（コメントは登録される）。応答の notified が実際に知らせた人",
  "pause … true でステータスを「実装中断（コメントあり）」にする（質問して止まるとき）",
];

function commentCurlSample(c: SampleContext, key: string, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", COMMENT_RULES)}
curl -X POST ${c.baseUrl}/api/v1/ticket-comment \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{ "wbs": "${wbs}", "body": "検証環境の準備をお願いします", "notify": ["山田太郎", "佐藤花子"] }'

# 応答の例
# { "ok": true, "wbs": "${wbs}", "commentId": "CMT-…", "url": "https://…", "to": "author", "notified": ["山田太郎", "佐藤花子"], "status": "進行中", "warnings": [] }`;
}

function commentJsSample(c: SampleContext, wbs: string): string {
  return `// 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
//
${commentLines("//", COMMENT_RULES)}
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function postComment(wbs, body, notify) {
  const res = await fetch("${c.baseUrl}/api/v1/ticket-comment", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ wbs, body, notify }),
  });

  const json = await res.json();
  if (!res.ok) throw new Error(\`\${res.status}: \${json.error}\`);
  if (json.warnings.length) console.warn(json.warnings); // メンバーにいない名前 など
  return json.notified; // 実際に知らせた人
}

// ── ここから下が「自分のシステム」で使う部分 ──
const notified = await postComment("${wbs}", "検証環境の準備をお願いします", ["山田太郎", "佐藤花子"]);
console.log(notified);`;
}

function commentPythonSample(c: SampleContext, wbs: string): string {
  return `# 権限: すべて（「登録のみ」「読み取りのみ」のキーでは 403）
#
${commentLines("#", COMMENT_RULES)}
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def post_comment(wbs, body, notify):
    res = requests.post(
        f"{BASE_URL}/api/v1/ticket-comment",
        headers={
            "Authorization": f"Bearer {API_KEY}",
            "Content-Type": "application/json",
        },
        json={"wbs": wbs, "body": body, "notify": notify},
        timeout=60,
    )

    data = res.json()
    if not res.ok:
        raise RuntimeError(f"{res.status_code}: {data.get('error')}")
    if data["warnings"]:
        print(data["warnings"])  # メンバーにいない名前 など
    return data["notified"]  # 実際に知らせた人


# ── ここから下が「自分のシステム」で使う部分 ──
notified = post_comment("${wbs}", "検証環境の準備をお願いします", ["山田太郎", "佐藤花子"])
print(notified)`;
}

export function buildApiSample(lang: SampleLang, ctx: SampleContext, kind: SampleKind = "create"): string {
  const key = ctx.plainKey ?? KEY_PLACEHOLDER;
  const wbs = ctx.wbs ?? "T-012";
  if (kind === "read") {
    return lang === "js" ? readJsSample(ctx, wbs) : lang === "python" ? readPythonSample(ctx, wbs) : readCurlSample(ctx, key, wbs);
  }
  if (kind === "update") {
    return lang === "js" ? updateJsSample(ctx, wbs) : lang === "python" ? updatePythonSample(ctx, wbs) : updateCurlSample(ctx, key, wbs);
  }
  if (kind === "status") {
    return lang === "js" ? statusJsSample(ctx, wbs) : lang === "python" ? statusPythonSample(ctx, wbs) : statusCurlSample(ctx, key, wbs);
  }
  if (kind === "pull") {
    return lang === "js" ? pullJsSample(ctx, wbs) : lang === "python" ? pullPythonSample(ctx, wbs) : pullCurlSample(ctx, key, wbs);
  }
  if (kind === "pull-create") {
    return lang === "js" ? pullCreateJsSample(ctx, wbs) : lang === "python" ? pullCreatePythonSample(ctx, wbs) : pullCreateCurlSample(ctx, key, wbs);
  }
  if (kind === "sql-run") {
    return lang === "js" ? sqlRunJsSample(ctx, wbs) : lang === "python" ? sqlRunPythonSample(ctx, wbs) : sqlRunCurlSample(ctx, key, wbs);
  }
  if (kind === "sql-count") {
    return lang === "js" ? sqlCountJsSample(ctx, wbs) : lang === "python" ? sqlCountPythonSample(ctx, wbs) : sqlCountCurlSample(ctx, key, wbs);
  }
  if (kind === "merge") {
    return lang === "js" ? mergeJsSample(ctx, wbs) : lang === "python" ? mergePythonSample(ctx, wbs) : mergeCurlSample(ctx, key, wbs);
  }
  if (kind === "comment") {
    return lang === "js" ? commentJsSample(ctx, wbs) : lang === "python" ? commentPythonSample(ctx, wbs) : commentCurlSample(ctx, key, wbs);
  }
  if (lang === "js") return jsSample(ctx);
  if (lang === "python") return pythonSample(ctx);
  return curlSample(ctx, key);
}

// ─── バックログ（BRU24-002。POST/GET /api/v1/backlog） ──────────────────
// バックログ画面の「API連携」から開いたときだけ使う。チケット用の SAMPLE_KINDS とは別に持つ。

export type BacklogSampleKind = "backlog-create" | "backlog-list";

export const BACKLOG_SAMPLE_KINDS: { id: BacklogSampleKind; label: string; endpoint: string; permission: string; notes: string[] }[] = [
  {
    id: "backlog-create", label: "登録", endpoint: "POST /api/v1/backlog",
    permission: "登録のみ／すべて",
    notes: [
      "番号（B-001 形式）はサーバーが振ります。同時に登録しても重なりません",
      "children で子の項目を親子まとめて登録できます（1段まで）。子は親と同じフォルダに入ります",
      "folderId はこのプロジェクトのフォルダだけ指定できます（GET /api/v1/context の backlogFolders）。無いと 404",
    ],
  },
  {
    id: "backlog-list", label: "一覧", endpoint: "GET /api/v1/backlog",
    permission: "読み取りのみ／すべて",
    notes: [
      "登録前の重複確認に使います。q（タイトル・本文の部分一致）・status・folderId・limit で絞れます",
    ],
  },
];

export interface BacklogSampleContext {
  baseUrl: string;
  /** バックログ画面でフォルダを選んで開いたときの登録先 */
  folderId?: string | null;
  plainKey?: string;
}

function backlogCreateCurlSample(c: BacklogSampleContext, key: string): string {
  const folderLine = c.folderId ? `\n    "folderId": "${c.folderId}",` : "";
  return `# ① まず疎通確認。担当者名・分類名・バックログのフォルダ（backlogFolders）の候補が返る
curl ${c.baseUrl}/api/v1/context \\
  -H "Authorization: Bearer ${key}"

# ② バックログへ登録（親子まとめて）
curl -X POST ${c.baseUrl}/api/v1/backlog \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{${folderLine}
    "items": [
      {
        "title": "ログイン画面のバリデーション追加",
        "priority": "高",
        "estimatedHours": 4,
        "description": "**概要**\\nメールアドレス欄に入力チェックが無い",
        "children": [
          { "title": "入力チェックの実装", "priority": "高" }
        ]
      }
    ]
  }'

# 応答（201）
# { "ok": true, "count": 2, "folder": ${c.folderId ? `{ "id": "${c.folderId}", "name": "…" }` : "null"},
#   "created": [ { "id": "B-021", "title": "…", "parentId": null, "url": "…" },
#                { "id": "B-022", "title": "…", "parentId": "B-021", "url": "…" } ],
#   "warnings": [] }`;
}

function backlogCreateJsSample(c: BacklogSampleContext): string {
  const folderArg = c.folderId ? `"${c.folderId}"` : "null";
  return `// キーはソースに書かず環境変数から読む（Gitに入れないため）
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function postBacklog(items, folderId = null) {
  const res = await fetch("${c.baseUrl}/api/v1/backlog", {
    method: "POST",
    headers: {
      "Authorization": \`Bearer \${API_KEY}\`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(folderId ? { folderId, items } : { items }),
  });

  const json = await res.json();
  if (!res.ok) {
    // 400:入力の誤り 401:キーが無効 403:権限不足・プラン 404:フォルダが無い 429:リクエスト過多
    throw new Error(\`\${res.status}: \${json.error}\`);
  }
  if (json.warnings.length > 0) console.warn(json.warnings);
  return json.created;   // [{ id: "B-021", title, parentId, url }, ...]
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 問い合わせ管理から、まだ取り込んでいない要望をバックログへ送る
const requests = await db.query("SELECT * FROM requests WHERE backlog_id IS NULL");

const created = await postBacklog(
  requests.map(r => ({
    title: r.subject,
    priority: r.urgent ? "高" : "中",
    description: \`**概要**\\n\${r.body}\`,
  })),
  ${folderArg},
);
// created は items と同じ順に並ぶ（子の項目は親の直後）`;
}

function backlogCreatePythonSample(c: BacklogSampleContext): string {
  const folderArg = c.folderId ? `"${c.folderId}"` : "None";
  return `import os
import requests

# キーはソースに書かず環境変数から読む（Gitに入れないため）
API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def post_backlog(items, folder_id=None):
    body = {"items": items}
    if folder_id:
        body["folderId"] = folder_id
    res = requests.post(
        f"{BASE_URL}/api/v1/backlog",
        headers={"Authorization": f"Bearer {API_KEY}"},
        json=body,
        timeout=30,
    )

    data = res.json()
    if not res.ok:
        # 400:入力の誤り 401:キーが無効 403:権限不足・プラン 404:フォルダが無い 429:リクエスト過多
        raise RuntimeError(f"{res.status_code}: {data.get('error')}")
    if data["warnings"]:
        print("warnings:", data["warnings"])
    return data["created"]  # [{"id": "B-021", "title": ..., "parentId": None, "url": ...}, ...]


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 要望の一覧から、親子まとめてバックログへ送る
created = post_backlog(
    [
        {
            "title": "ログイン画面のバリデーション追加",
            "priority": "高",
            "description": "**概要**\\nメールアドレス欄に入力チェックが無い",
            "children": [{"title": "入力チェックの実装", "priority": "高"}],
        }
    ],
    ${folderArg},
)`;
}

function backlogListCurlSample(c: BacklogSampleContext, key: string): string {
  return `# 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
#
# 登録前の重複確認に使う。q はタイトル・本文の部分一致
curl "${c.baseUrl}/api/v1/backlog?q=ログイン&status=未対応" \\
  -H "Authorization: Bearer ${key}"

# 応答の例
# { "count": 1, "hasMore": false,
#   "items": [ { "id": "B-012", "title": "…", "status": "未対応", "priority": "高", "assignee": null,
#                "parentId": null, "folderId": null, "folderName": null, "ticketWbs": null, "url": "…" } ] }`;
}

function backlogListJsSample(c: BacklogSampleContext): string {
  return `// 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
const API_KEY = process.env.DEV_TICKET_API_KEY;

async function findBacklog(params) {
  const res = await fetch(\`${c.baseUrl}/api/v1/backlog?\${new URLSearchParams(params)}\`, {
    headers: { "Authorization": \`Bearer \${API_KEY}\` },
  });
  const json = await res.json();
  if (!res.ok) throw new Error(\`\${res.status}: \${json.error}\`);
  return json.items;
}

// ── ここから下が「自分のシステム」で使う部分 ──
// 例: 同じタイトルの項目が無いときだけ登録する
const exists = (await findBacklog({ q: "ログイン画面のバリデーション追加" })).length > 0;`;
}

function backlogListPythonSample(c: BacklogSampleContext): string {
  return `# 権限: 読み取りのみ／すべて（「登録のみ」のキーでは 403）
import os
import requests

API_KEY = os.environ["DEV_TICKET_API_KEY"]
BASE_URL = "${c.baseUrl}"


def find_backlog(**params):
    res = requests.get(
        f"{BASE_URL}/api/v1/backlog",
        headers={"Authorization": f"Bearer {API_KEY}"},
        params=params,
        timeout=30,
    )
    data = res.json()
    if not res.ok:
        raise RuntimeError(f"{res.status_code}: {data.get('error')}")
    return data["items"]


# ── ここから下が「自分のシステム」で使う部分 ──
# 例: 同じタイトルの項目が無いときだけ登録する
exists = len(find_backlog(q="ログイン画面のバリデーション追加")) > 0`;
}

export function buildBacklogApiSample(lang: SampleLang, ctx: BacklogSampleContext, kind: BacklogSampleKind = "backlog-create"): string {
  const key = ctx.plainKey ?? KEY_PLACEHOLDER;
  if (kind === "backlog-list") {
    return lang === "js" ? backlogListJsSample(ctx) : lang === "python" ? backlogListPythonSample(ctx) : backlogListCurlSample(ctx, key);
  }
  return lang === "js" ? backlogCreateJsSample(ctx) : lang === "python" ? backlogCreatePythonSample(ctx) : backlogCreateCurlSample(ctx, key);
}
