// 依頼リストの依頼内容・ログに入れてよいリンクの判定（ENHA2-060-3）。
//
//   ・対象プロジェクトがある依頼 … そのプロジェクトの Dev Ticket のリンクと # % $ のメンションだけ
//   ・「その他（プロジェクトなし）」 … Dev Ticket のリンクと # % $ のメンションはすべて不可
//   ・外部サイトの URL は、どちらでも使える
//
// 画面側の判定は src/app/lib/requestLinkScope.ts。画面を通さずに呼ばれても止められるよう、ここでも確かめる
// （api/ から src/ は import していないので、決まりを変えるときは両方を直す）。
import type { SupabaseClient } from "@supabase/supabase-js";
import { decodeEntities } from "./htmlText.js";

/** リンクを許すプロジェクト。null は「その他（プロジェクトなし）」 */
export interface LinkProject {
  id: string;
  /** URL の先頭に来てよい文字（今の識別子・前の識別子・ID） */
  keys: string[];
}

export const LINK_OUT_OF_SCOPE = "対象プロジェクト以外のリンクは使えません";

/** 開始タグの属性の部分。値の中に「>」があっても途中で切らない */
const tagRe = (name: string) => new RegExp(`<${name}(?=[\\s/])((?:"[^"]*"|'[^']*'|[^>"'])*)>`, "gi");

/**
 * 属性の値。引用符を省いた書き方も読む。画面の編集欄は作らない形だが、
 * 直接送られると、表示するときにブラウザがリンクとして読んでしまうため（htmlText.ts の attrOf は引用符つきだけを読む）。
 */
function attrOf(attrs: string, name: string): string {
  for (const m of attrs.matchAll(/([^\s"'=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g)) {
    if (m[1].toLowerCase() === name) return decodeEntities(m[2] ?? m[3] ?? m[4] ?? "");
  }
  return "";
}

/** 本番のドメイン。環境変数やリクエストのホストと違っていても、自分のアプリのリンクとみなす */
const PRODUCTION_HOSTS = ["dv-ticket.com", "www.dv-ticket.com", "dev-ticket.vercel.app"];

function hostnameOf(value: string | undefined): string {
  if (!value) return "";
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
  } catch {
    return "";
  }
}

/** 自分のアプリとみなすホスト名の一覧 */
export function appHosts(req: any): string[] {
  return Array.from(new Set([
    ...PRODUCTION_HOSTS,
    hostnameOf(process.env.PUBLIC_URL),
    hostnameOf(process.env.VITE_PUBLIC_APP_ORIGIN),
    hostnameOf(req.headers?.host),
  ].filter(Boolean)));
}

/**
 * Dev Ticket の画面を指すリンクなら、パスを「/」で分けて返す。外部サイト・「#見出し」・mailto: などは null。
 * ファイルは ?file= で対象が決まるので、最後に "?file=…" を足す。
 */
function appPathOf(href: string, hosts: string[]): string[] | null {
  // ブラウザは URL の中の改行・タブと前後の空白を無視するので、同じように外してから見る
  const raw = href.replace(/[\t\r\n]/g, "").trim();
  if (!raw || raw.startsWith("#")) return null;
  // スキームの無い「dv-ticket.com/…」はドメインとして読む。それ以外のスキームの無いものは、アプリの中の相対パス
  const first = raw.split(/[/?#]/)[0];
  const target = /^[\w-]+(\.[\w-]+)+(:\d+)?$/.test(first) ? `https://${raw}` : raw;
  let url: URL;
  try {
    url = new URL(target, `https://${PRODUCTION_HOSTS[0]}/requests`);
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!hosts.includes(url.hostname.toLowerCase().replace(/\.$/, ""))) return null;
  const seg = url.pathname.split("/").filter(Boolean).map(s => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  const file = seg[1] === "files" && seg.length === 2 ? url.searchParams.get("file") : null;
  return file ? [...seg, `?file=${file}`] : seg;
}

/** 文字の中の URL を取り出す。https:// を省いた自分のアプリのドメインも対象にする */
function urlsInText(text: string, hosts: string[]): string[] {
  const found: string[] = [];
  const rest = text.replace(/https?:\/\/[^\s<>"'「」『』（）、。]+/gi, m => { found.push(m); return " "; });
  const domain = hosts.map(h => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // 「foo-dv-ticket.com」「name@dv-ticket.com」は別のドメイン・メールアドレスなので拾わない
  const re = new RegExp(`(?<![\\w.@-])(?:${domain})(?![\\w-]|\\.[\\w-])(?::\\d+)?(?:[/?#][^\\s<>"'「」『』（）、。]*)?`, "gi");
  for (const m of rest.matchAll(re)) found.push(m[0]);
  return found;
}

export interface MentionRef { char: "@" | "#" | "%" | "$"; id: string }

/** HTML の中のメンション（出てくる順） */
export function mentionsIn(html: string): MentionRef[] {
  const found: MentionRef[] = [];
  for (const m of html.matchAll(tagRe("span"))) {
    const cls = attrOf(m[1], "class");
    const isMention = attrOf(m[1], "data-type") === "mention" || /(^|\s)(\w+-)?mention(\s|$)/.test(cls);
    if (!isMention) continue;
    const char = attrOf(m[1], "data-mention-suggestion-char")
      || (/ticket-mention/.test(cls) ? "#" : /file-mention/.test(cls) ? "%" : /(wiki|minute|backlog)-mention/.test(cls) ? "$" : "@");
    if (char === "@" || char === "#" || char === "%" || char === "$") found.push({ char, id: attrOf(m[1], "data-id") });
  }
  return found;
}

/** @ でメンションされた人の ID（重複なし・出てくる順） */
export function mentionedPeople(html: string): string[] {
  return Array.from(new Set(mentionsIn(html).filter(m => m.char === "@").map(m => m.id)));
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type Target = { table: "wiki_pages" | "meeting_minutes" | "backlog_items" | "project_files" | "whiteboards"; id: string };

/** プロジェクトの中のパスのうち、ID だけで中身が決まるもの（識別子が合っていても、別のプロジェクトのものを指せる） */
function targetOfPath(seg: string[]): Target | null {
  const [, sub, a, b] = seg;
  if (sub === "wiki" && a === "pages" && b) return { table: "wiki_pages", id: b };
  // 議事録は日時の形の URL もある。それはプロジェクトの中で探すので、別のプロジェクトは指せない
  if (sub === "minutes" && a && UUID_RE.test(a)) return { table: "meeting_minutes", id: a };
  if (sub === "backlog" && a && a !== "folders") return { table: "backlog_items", id: a };
  if (sub === "whiteboard" && a) return { table: "whiteboards", id: a };
  if (sub === "files" && a?.startsWith("?file=")) return { table: "project_files", id: a.slice(6) };
  return null;
}

function targetOfMention(m: MentionRef): Target | null {
  if (m.char === "%") return { table: "project_files", id: m.id };
  const i = m.id.indexOf(":");
  const type = m.id.slice(0, i);
  const id = m.id.slice(i + 1);
  if (type === "wiki") return { table: "wiki_pages", id };
  if (type === "minute") return { table: "meeting_minutes", id };
  if (type === "backlog") return { table: "backlog_items", id };
  return null;
}

function refsIn(html: string, hosts: string[]): { paths: string[][]; mentions: MentionRef[] } {
  const hrefs = Array.from(html.matchAll(tagRe("a")), m => attrOf(m[1], "href"));
  // 太字などで途中が区切られた URL も1つに読めるよう、文字の中のタグは詰めて外す
  const text = decodeEntities(
    html.replace(/<br\s*\/?>|<\/(p|div|li|h[1-6]|td|th|tr|blockquote|pre)>/gi, "\n").replace(/<[^>]+>/g, ""),
  );
  const paths = [...hrefs, ...urlsInText(text, hosts)]
    .map(h => appPathOf(h, hosts))
    .filter((p): p is string[] => p !== null);
  return { paths, mentions: mentionsIn(html).filter(m => m.char !== "@") };
}

async function existsInProject(sb: SupabaseClient, projectId: string, t: Target): Promise<boolean> {
  if (!t.id || (t.table !== "backlog_items" && !UUID_RE.test(t.id))) return false;
  const { data, error } = await sb.from(t.table).select("id").eq("id", t.id).eq("project_id", projectId).limit(1);
  if (error) throw new Error(error.message);
  return (data ?? []).length > 0;
}

async function ticketsInProject(sb: SupabaseClient, projectId: string, wbs: string[]): Promise<Set<string>> {
  const { data, error } = await sb.from("sprint_tickets")
    .select("wbs, sprints!inner(project_id)").in("wbs", wbs).eq("sprints.project_id", projectId);
  if (error) throw new Error(error.message);
  return new Set((data ?? []).map(t => String(t.wbs)));
}

/**
 * 使えないリンクがあれば、その理由を返す。無ければ null。
 * 依頼の編集では savedHtml に今の本文を渡す。登録のあとで消えたチケットなどが本文に残っていても、保存できるようにするため。
 */
export async function findForbiddenLink(
  sb: SupabaseClient, html: string, project: LinkProject | null, hosts: string[], savedHtml = "",
): Promise<string | null> {
  const { paths, mentions } = refsIn(html, hosts);
  if (paths.length === 0 && mentions.length === 0) return null;
  if (!project) return LINK_OUT_OF_SCOPE;
  if (paths.some(p => !p[0] || !project.keys.includes(p[0]))) return LINK_OUT_OF_SCOPE;

  const saved = refsIn(savedHtml, hosts);
  const savedPaths = new Set(saved.paths.map(p => p.join("/")));
  const savedMentions = new Set(saved.mentions.map(m => m.char + m.id));
  const newMentions = mentions.filter(m => !savedMentions.has(m.char + m.id));

  const wbs = Array.from(new Set(newMentions.filter(m => m.char === "#").map(m => m.id)));
  if (wbs.length > 0) {
    const found = await ticketsInProject(sb, project.id, wbs);
    if (wbs.some(w => !found.has(w))) return LINK_OUT_OF_SCOPE;
  }
  const targets: (Target | null)[] = [
    ...newMentions.filter(m => m.char !== "#").map(targetOfMention),
    ...paths.filter(p => !savedPaths.has(p.join("/")))
      .map(targetOfPath).filter((t): t is Target => t !== null),
  ];
  const unique = new Map(targets.map(t => [t ? `${t.table}:${t.id}` : "", t]));
  for (const t of unique.values()) {
    if (!t || !(await existsInProject(sb, project.id, t))) return LINK_OUT_OF_SCOPE;
  }
  return null;
}
