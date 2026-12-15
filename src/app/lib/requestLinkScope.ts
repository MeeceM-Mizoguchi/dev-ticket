// 依頼リストの入力欄に入れてよいリンクの判定（画面用。ENHA2-060-4）。
//
//   ・対象プロジェクトがある   … そのプロジェクトの Dev Ticket のリンクと # % $ のメンションだけ
//   ・対象プロジェクトが無い   … （未選択・その他）Dev Ticket のリンクと # % $ のメンションはすべて不可
//   ・外部サイトの URL は、どちらでも使える
//
// 保存するときは、サーバー側（api/_lib/requestLinks.ts）でも同じ決まりで確かめている。
// 決まりを変えるときは両方を直すこと。
import { knownAppOrigins } from "./appOrigin";

/** URL の先頭に来てよい文字（プロジェクトの識別子と ID）。null は対象プロジェクトが無いとき */
export type LinkScopeKeys = string[] | null;

export const LINK_BLOCKED_MESSAGE = "対象プロジェクト以外のリンクは貼れません";

function appHosts(): string[] {
  const hosts = knownAppOrigins().map(o => {
    try { return new URL(o).hostname.toLowerCase(); } catch { return ""; }
  });
  return Array.from(new Set([...hosts, "dev-ticket.vercel.app"].filter(Boolean)));
}

/**
 * Dev Ticket の画面を指すリンクなら、アプリの中のパス（/PJ/…）を返す。外部サイト・「#見出し」・mailto: などは null。
 * https:// を省いた「dv-ticket.com/…」も受け付ける。
 */
export function toAppPath(href: string): string | null {
  const raw = href.replace(/[\t\r\n]/g, "").trim();
  if (!raw || raw.startsWith("#")) return null;
  const first = raw.split(/[/?#]/)[0];
  const target = /^[\w-]+(\.[\w-]+)+(:\d+)?$/.test(first) ? `https://${raw}` : raw;
  const hosts = appHosts();
  let url: URL;
  try {
    url = new URL(target, "https://dv-ticket.com/requests");
  } catch {
    return null;
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  if (!hosts.includes(url.hostname.toLowerCase().replace(/\.$/, ""))) return null;
  return url.pathname + url.search;
}

/** このリンクを入れてよいか。外部サイトの URL はいつでもよい */
export function isLinkAllowed(href: string, keys: LinkScopeKeys): boolean {
  const path = toAppPath(href);
  if (path === null) return true;
  if (!keys) return false;
  const first = path.split(/[/?]/).filter(Boolean)[0] ?? "";
  try {
    return path !== "/" && keys.includes(decodeURIComponent(first));
  } catch {
    return false;
  }
}

const URL_CHARS = "[^\\s<>\"'`「」『』（）()、。]";

/** 文字の中から、入れてはいけない Dev Ticket の URL（https:// を省いたものも）を取り除く */
export function removeBlockedUrls(text: string, keys: LinkScopeKeys): { text: string; blocked: boolean } {
  const domain = appHosts().map(h => h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // 前半は https:// 付きの URL 全体。外部サイトの URL の途中に dv-ticket.com があっても、そこだけ取り除かないため
  const re = new RegExp(`https?://${URL_CHARS}+|(?<![\\w.@-])(?:${domain})(?![\\w-]|\\.[\\w-])(?::\\d+)?(?:[/?#]${URL_CHARS}*)?`, "gi");
  let blocked = false;
  const out = text.replace(re, url => {
    if (isLinkAllowed(url, keys)) return url;
    blocked = true;
    return "";
  });
  return { text: out, blocked };
}

const BLOCK_SELECTOR = "p, li, h1, h2, h3, h4, h5, h6, td, th, pre, blockquote";
const mentionCharOf = (el: Element) => el.getAttribute("data-mention-suggestion-char") ?? "@";

/**
 * 本文の HTML から、入れてはいけないリンク・リンク付きの文字・メンションを取り除く。
 * 対象プロジェクトを変えるときは、前のプロジェクトのメンション（# % $）もすべて取り除く。
 * removed は、確認の画面に並べるための表示の文字。
 */
export function stripBlockedLinks(html: string, keys: LinkScopeKeys, opts: { dropMentions: boolean }): { html: string; removed: string[] } {
  if (!html) return { html: "", removed: [] };
  const doc = new DOMParser().parseFromString(html, "text/html");
  const removed: string[] = [];
  const drop = (el: Element) => { removed.push((el.textContent ?? "").trim()); el.remove(); };

  if (opts.dropMentions || !keys) {
    doc.querySelectorAll('span[data-type="mention"]').forEach(el => { if (mentionCharOf(el) !== "@") drop(el); });
  }
  doc.querySelectorAll("a[href]").forEach(a => { if (!isLinkAllowed(a.getAttribute("href") ?? "", keys)) drop(a); });

  const walker = doc.createTreeWalker(doc.body, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  for (const t of texts) {
    const before = t.data;
    const { text, blocked } = removeBlockedUrls(before, keys);
    if (!blocked) continue;
    before.split(/\s+/).filter(w => removeBlockedUrls(w, keys).blocked).forEach(w => removed.push(w));
    t.data = text;
  }
  return { html: removed.length > 0 ? doc.body.innerHTML : html, removed };
}

/** 保存する前の確認。手で打った URL や、太字などで途中が区切られた URL も見つける */
export function hasBlockedLink(html: string, keys: LinkScopeKeys): boolean {
  if (!html) return false;
  if (stripBlockedLinks(html, keys, { dropMentions: false }).removed.length > 0) return true;
  const doc = new DOMParser().parseFromString(html, "text/html");
  return Array.from(doc.querySelectorAll(BLOCK_SELECTOR)).some(el => removeBlockedUrls(el.textContent ?? "", keys).blocked);
}

/** 本文で @ されている人の ID（重複なし・出てくる順） */
export function mentionedIds(html: string): string[] {
  if (!html.includes("data-type")) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  const ids = Array.from(doc.querySelectorAll('span[data-type="mention"]'))
    .filter(el => mentionCharOf(el) === "@").map(el => el.getAttribute("data-id") ?? "");
  return Array.from(new Set(ids.filter(Boolean)));
}

/**
 * 指定した人への @ を、ただの文字に戻す。
 * 名前のすぐ後ろにカーソルが来ると候補の枠が勝手に開くので、名前のあとに空白を1つ残す。
 * 段落の最後の普通の空白は、入力欄に読み込むときに消されるので、消えない空白（ノーブレークスペース）にする。
 */
export function unmentionPeople(html: string, ids: string[]): string {
  if (ids.length === 0 || !html.includes("data-type")) return html;
  const doc = new DOMParser().parseFromString(html, "text/html");
  let changed = false;
  doc.querySelectorAll('span[data-type="mention"]').forEach(el => {
    if (mentionCharOf(el) !== "@" || !ids.includes(el.getAttribute("data-id") ?? "")) return;
    // 候補から選んだ @ のあとには普通の空白が入っている。段落の最後だとそれも消えるので、置き換える
    const next = el.nextSibling;
    if (next?.nodeType === Node.TEXT_NODE && /^\s/.test((next as Text).data)) (next as Text).data = (next as Text).data.slice(1);
    el.replaceWith(doc.createTextNode((el.textContent ?? "") + "\u00a0"));
    changed = true;
  });
  return changed ? doc.body.innerHTML : html;
}
