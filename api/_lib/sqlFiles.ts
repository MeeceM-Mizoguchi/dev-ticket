// ============================================================
// リポジトリの SQL のファイルを GitHub から読む（KAIZEN202612-054）。
//
// ・一覧 … 決めたフォルダの直下の .sql だけ。中身が同じかは、git の blob のハッシュで見分ける
// ・順番 … そのファイルがリポジトリに最初に追加された順。1つのコミットで何本も追加されたもの（squash したもの）は、
//          元の PR の中でコミットされた順。それも同じならファイル名の順
// ============================================================

/** GraphQL の呼び出し。失敗は例外 */
export type Gql = (query: string, variables: Record<string, unknown>) => Promise<any>;

/** パス → 中身のハッシュ */
export type SqlTree = Map<string, string>;
export interface AddedInfo { at: string; /** 同じコミットで追加されたものの、元の PR の中での日時 */ innerAt: string; pr: number | null }

export const SQL_FOLDER_DEFAULT = "supabase";
/** SQL のフォルダの形を確かめて、そろえる */
export function parseSqlFolder(raw: unknown): { folder: string } | { error: string } {
  const folder = String(raw ?? "").trim().replace(/\\/g, "/").replace(/^\.?\/+|\/+$/g, "");
  if (!folder) return { error: "SQL のフォルダを入力してください。例：supabase" };
  if (folder.length > 200 || /[\u0000-\u001f:?*"<>|]/.test(folder) || folder.split("/").some(p => !p || p === "." || p === "..")) {
    return { error: "SQL のフォルダは、リポジトリの中のフォルダを「supabase」「db/migrations」のように入力してください。" };
  }
  return { folder };
}

const CHUNK = 20;
const SHA_RE = /^[0-9a-f]{40}$/i;
const nameOf = (repo: string) => { const [owner, name] = repo.split("/"); return { owner, name }; };
const q = (s: string) => JSON.stringify(s);

/** コミット（sha）ごとの、SQL のフォルダの直下の .sql。フォルダが無ければ空 */
export async function listSqlFiles(gql: Gql, repo: string, folder: string, shas: string[]): Promise<Map<string, SqlTree>> {
  const list = Array.from(new Set(shas)).filter(s => SHA_RE.test(s));
  if (!list.length) return new Map();
  const r = await gql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${
    list.map((s, i) => `t${i}:object(expression:${q(`${s}:${folder}`)}){... on Tree{entries{name type oid}}}`).join(" ")}}}`, nameOf(repo));
  return new Map(list.map((s, i) => [s, new Map(((r?.repository?.[`t${i}`]?.entries ?? []) as any[])
    .filter(e => e?.type === "blob" && /\.sql$/i.test(String(e.name))).map(e => [`${folder}/${e.name}`, String(e.oid)]))]));
}

interface Oldest { at: string; oid: string; pr: number | null }
async function oldestCommits(gql: Gql, repo: string, sha: string, paths: string[]): Promise<Map<string, Oldest>> {
  const out = new Map<string, Oldest>();
  const read = async (chunk: string[], after?: string): Promise<void> => {
    const r = await gql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){c:object(expression:${q(sha)}){... on Commit{${
      chunk.map((p, i) => `f${i}:history(first:100,path:${q(p)}${after ? `,after:${q(after)}` : ""}){pageInfo{hasNextPage endCursor} nodes{oid committedDate associatedPullRequests(first:1){nodes{number}}}}`).join(" ")
    }}}}}`, nameOf(repo));
    await Promise.all(chunk.map(async (p, i) => {
      const h = r?.repository?.c?.[`f${i}`];
      const last = (h?.nodes ?? []).at(-1);
      if (last) out.set(p, { at: String(last.committedDate), oid: String(last.oid), pr: Number(last.associatedPullRequests?.nodes?.[0]?.number) || null });
      if (h?.pageInfo?.hasNextPage && h.pageInfo.endCursor) await read([p], h.pageInfo.endCursor);
    }));
  };
  const chunks: string[][] = [];
  for (let i = 0; i < paths.length; i += CHUNK) chunks.push(paths.slice(i, i + CHUNK));
  await Promise.all(chunks.map(c => read(c)));
  return out;
}

/** 最初に追加されたときのことは変わらないので、同じサーバーの中では覚えておく */
const known = new Map<string, AddedInfo>();

/**
 * ファイルごとの、最初に追加された日時と PR。sha … そのファイルがあるコミット
 * keep … 覚えておくか。まだマージしていないブランチのものは、マージのしかたで変わるので覚えない
 */
export async function addedInfo(gql: Gql, repo: string, sha: string, paths: string[], keep = true): Promise<Map<string, AddedInfo>> {
  const key = (p: string) => `${repo.toLowerCase()}#${p}`;
  const now = new Map<string, AddedInfo>();
  for (const p of paths) if (known.has(key(p))) now.set(p, known.get(key(p))!);
  const missing = paths.filter(p => !now.has(p));
  if (missing.length) {
    const first = await oldestCommits(gql, repo, sha, missing);
    const groups = new Map<string, string[]>();
    for (const [p, o] of first) groups.set(o.oid, [...(groups.get(o.oid) ?? []), p]);
    const inner = new Map<string, string>();
    // 1つのコミットで何本も追加されている … squash したものなら、元の PR の中の順番を見る
    await Promise.all(Array.from(groups.values()).filter(g => g.length > 1 && first.get(g[0])!.pr).map(async g => {
      try {
        const r = await gql(`query($owner:String!,$name:String!,$n:Int!){repository(owner:$owner,name:$name){pullRequest(number:$n){headRefOid}}}`,
          { ...nameOf(repo), n: first.get(g[0])!.pr });
        const head = String(r?.repository?.pullRequest?.headRefOid ?? "");
        if (SHA_RE.test(head)) for (const [p, o] of await oldestCommits(gql, repo, head, g)) inner.set(p, o.at);
      } catch (e) {
        // 読めなくても、ファイル名の順で並べられる
        console.error("[sql files] inner order", (e as Error)?.message);
      }
    }));
    for (const [p, o] of first) {
      const info = { at: o.at, innerAt: inner.get(p) ?? "", pr: o.pr };
      now.set(p, info);
      if (keep) known.set(key(p), info);
    }
  }
  return now;
}

/** 大きすぎるファイルは流さない */
export const SQL_TEXT_MAX = 1_000_000;

/** 中身。ハッシュ → 文字。読めないもの・大きすぎるものは null */
export async function readSqlTexts(gql: Gql, rest: (path: string) => Promise<any>, repo: string, hashes: string[]): Promise<Map<string, string | null>> {
  const list = Array.from(new Set(hashes)).filter(h => SHA_RE.test(h));
  const out = new Map<string, string | null>();
  const chunks: string[][] = [];
  for (let i = 0; i < list.length; i += CHUNK) chunks.push(list.slice(i, i + CHUNK));
  await Promise.all(chunks.map(async c => {
    const r = await gql(`query($owner:String!,$name:String!){repository(owner:$owner,name:$name){${
      c.map((h, i) => `b${i}:object(oid:${q(h)}){... on Blob{text byteSize isTruncated}}`).join(" ")}}}`, nameOf(repo));
    await Promise.all(c.map(async (h, i) => {
      const b = r?.repository?.[`b${i}`];
      if (!b || Number(b.byteSize) > SQL_TEXT_MAX) { out.set(h, null); return; }
      // 長いものは GraphQL では途中までしか返らない
      out.set(h, b.isTruncated ? Buffer.from(String((await rest(`/git/blobs/${h}`))?.content ?? ""), "base64").toString("utf8") : b.text == null ? null : String(b.text));
    }));
  }));
  return out;
}

/** 追加された順に並べる。履歴を読めなかったもの（まず無い）は最後 */
export function inAddedOrder(paths: string[], info: Map<string, AddedInfo>): string[] {
  const k = (p: string) => { const i = info.get(p); return [i ? new Date(i.at).toISOString() : "9999", i?.innerAt ? new Date(i.innerAt).toISOString() : "", p]; };
  return paths.map(p => ({ p, k: k(p) })).sort((a, b) => {
    for (let i = 0; i < 3; i++) if (a.k[i] !== b.k[i]) return a.k[i] < b.k[i] ? -1 : 1;
    return 0;
  }).map(x => x.p);
}
