import type { ProjectStatus, TicketStatus, Priority, Role, Sprint, SprintStatus, SprintTicket } from "@/app/types";
import { acceptStatusLabel } from "@/app/lib/acceptEnv";

/**
 * 書式エディタ(RichEditor / tiptap)の本文が「実質から」かどうか。
 *
 * tiptap は空でも `<p></p>` を返すため `!html.trim()` では空判定にならない。
 * 打った文字を全部消したあとの本文もこの形になるので、
 * 投稿ボタンの活性判定・送信前チェックは必ずこちらを使うこと。
 * 画像や区切り線など「文字は無いが中身はある」ものは空として扱わない。
 */
export function isBlankRichText(html?: string | null): boolean {
  if (!html) return true;
  // 文字が無くても中身があるもの（画像・区切り線・表・埋め込み・内部リンクのチップ）は空にしない
  if (/<(img|hr|iframe|video|audio|table)\b/i.test(html)) return false;
  if (/data-internal-link|data-type=["']mention["']/i.test(html)) return false;
  const text = html
    .replace(/<[^>]*>/g, "")
    .replace(/&nbsp;/gi, " ")
    .replace(/​/g, "");
  return text.trim().length === 0;
}

// Compute sprint status dynamically from ticket states + deadline
export function computeSprintStatus(sprint: Sprint): SprintStatus {
  if (sprint.isManualStatus) return sprint.status;
  const today = new Date().toISOString().split("T")[0];
  const { tickets, endDate } = sprint;
  // 実装完了・実装中断も「動いているチケット」（KAIZEN202612-091）
  // 受入待ち（KAIZEN202612-093 の動作確認待ち）も、まだクローズしていない「動いているチケット」
  const active: TicketStatus[] = ["in-progress", "implemented", "paused", "in-review", "review-done", "stg-test", "uat", "verifying", "done", "waiting-release", "released"];
  const terminal: TicketStatus[] = ["done", "closed", "waiting-release", "released"];
  // 🌟 修正: 全チケットが terminal または 保留/取下（＝動いているものが無い）なら完了
  if (tickets.length > 0 && tickets.every((t: SprintTicket) => terminal.includes(t.status) || t.status === "on-hold" || t.status === "withdrawn")) return "completed";
  if (endDate && endDate < today) return "delayed";
  // 🌟 修正: 保留/取下チケットは稼働中に含めない
  if (tickets.some((t: SprintTicket) => t.status !== "on-hold" && t.status !== "withdrawn" && active.includes(t.status))) return "active";
  return "planning";
}

// プロジェクト配下のチケット行を 完了/進行中/未着手 の3バケットに集計する。
// DBの生行（sprint_tickets）をそのまま渡せるよう、取下・削除フラグや進捗100%も完了として扱う。
export type TicketCountRow = {
  status?: string | null;
  progress?: number | string | null;
  is_withdrawn?: boolean | null;
  archived?: boolean | null;
  is_deleted?: boolean | null;
  deleted_at?: string | null;
};
export function countTicketBuckets(tickets: TicketCountRow[]): { done: number; inProgress: number; todo: number } {
  const counts = { done: 0, inProgress: 0, todo: 0 };
  for (const t of tickets) {
    const s = String(t.status || "").toLowerCase().trim();

    const isDoneStatus =
      s.includes("done") || s.includes("close") || s.includes("releas") ||
      s.includes("withdraw") || s.includes("cancel") || s.includes("complet") ||
      s.includes("resolv") || s.includes("drop") || s.includes("reject") ||
      s.includes("取下") || s.includes("取り下げ") || s.includes("キャンセル");

    const isDoneFlag = !!(t.is_withdrawn || t.archived || t.is_deleted || t.deleted_at);
    const isDoneProgress = Number(t.progress) >= 100;

    if (isDoneStatus || isDoneFlag || isDoneProgress) counts.done++;
    else if (s === "todo" || s === "open" || s.includes("未着手") || s.includes("pending") || s.includes("on-hold")) counts.todo++;
    else counts.inProgress++;
  }
  return counts;
}

// プロジェクトのステータスをチケット集計から動的に算出する。
// isManualStatus が true のプロジェクトは、ユーザーが明示的に決めた保存値をそのまま使う。
export function computeProjectStatus(project: {
  status: ProjectStatus;
  isManualStatus?: boolean;
  done?: number; inProgress?: number; todo?: number;
}): ProjectStatus {
  if (project.isManualStatus) return project.status;
  const done = project.done ?? 0;
  const inProgress = project.inProgress ?? 0;
  const todo = project.todo ?? 0;
  const total = done + inProgress + todo;
  if (total === 0) return "planning";
  if (done === total) return "completed";
  if (inProgress > 0 || done > 0) return "in-progress";
  return "planning";
}

export function getStatusMeta(status: ProjectStatus | TicketStatus) {
  const map: Record<string, { label: string; cls: string; dot: string; bar: string }> = {
    planning: { label: "計画中", cls: "bg-slate-100 text-slate-600", dot: "bg-slate-400", bar: "bg-slate-300" },
    "in-progress": { label: "進行中", cls: "bg-orange-50 text-orange-700", dot: "bg-orange-400", bar: "bg-orange-400" },
    completed: { label: "完了", cls: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500", bar: "bg-emerald-500" },
    todo: { label: "未着手", cls: "bg-stone-100 text-stone-500", dot: "bg-stone-400", bar: "bg-stone-300" },
    done: { label: "完了", cls: "bg-emerald-50 text-emerald-700", dot: "bg-emerald-500", bar: "bg-emerald-500" },
    // KAIZEN202612-091 実装完了の表示は、入ったブランチ名を添える（ticketStatusLabel）
    implemented: { label: "実装完了", cls: "bg-cyan-50 text-cyan-700", dot: "bg-cyan-500", bar: "bg-cyan-500" },
    paused: { label: "実装中断（コメントあり）", cls: "bg-pink-50 text-pink-700", dot: "bg-pink-500", bar: "bg-pink-500" },
    "in-review": { label: "レビュー中", cls: "bg-violet-50 text-violet-700", dot: "bg-violet-500", bar: "bg-violet-500" },
    "review-done": { label: "レビュー完了", cls: "bg-sky-50 text-sky-700", dot: "bg-sky-500", bar: "bg-sky-500" },
    "stg-test": { label: "STG完了", cls: "bg-teal-50 text-teal-700", dot: "bg-teal-500", bar: "bg-teal-500" },
    uat: { label: "UAT完了", cls: "bg-indigo-50 text-indigo-700", dot: "bg-indigo-500", bar: "bg-indigo-500" },
    // KAIZEN202612-093 マージは済んで、受入条件の確認だけが残っている。KAIZEN202612-094 で「受入待ち」に呼び直した
    verifying: { label: "受入待ち", cls: "bg-amber-50 text-amber-700", dot: "bg-amber-500", bar: "bg-amber-500" },
    closed: { label: "クローズ", cls: "bg-stone-200 text-stone-500", dot: "bg-stone-500", bar: "bg-stone-400" },
    "waiting-release": { label: "リリース待ち", cls: "bg-purple-50 text-purple-700", dot: "bg-purple-500", bar: "bg-purple-500" },
    released: { label: "クローズ", cls: "bg-stone-200 text-stone-500", dot: "bg-stone-500", bar: "bg-stone-400" },
    "on-hold": { label: "保留中", cls: "bg-red-50 text-red-700", dot: "bg-red-500", bar: "bg-red-500" },
    withdrawn: { label: "取下", cls: "bg-stone-200 text-stone-500", dot: "bg-stone-400", bar: "bg-stone-400" },
  };
  return map[status] ?? { label: status, cls: "bg-stone-100 text-stone-500", dot: "bg-stone-400", bar: "bg-stone-300" };
}

// すべてのステータス（表示名・色の引き当て、ボードの列、検索の絞り込みに使う）。
// ステータスを選ばせるプルダウンには TICKET_STATUS_OPTIONS を使う（KAIZEN202612-091）
export const TICKET_STATUSES = [
  { value: "todo", label: "未着手", color: "#6B7280", bg: "#F3F4F6" },
  { value: "in-progress", label: "進行中", color: "#D97706", bg: "#FFF7ED" },
  { value: "paused", label: "実装中断（コメントあり）", color: "#BE185D", bg: "#FDF2F8" },
  { value: "implemented", label: "実装完了", color: "#0891B2", bg: "#ECFEFF" },
  { value: "in-review", label: "レビュー中", color: "#7C3AED", bg: "#F5F3FF" },
  { value: "review-done", label: "レビュー完了", color: "#0284C7", bg: "#F0F9FF" },
  { value: "stg-test", label: "STG完了", color: "#0D9488", bg: "#F0FDFA" },
  { value: "uat", label: "UAT完了", color: "#4F46E5", bg: "#EEF2FF" },
  // KAIZEN202612-093 マージは済んで、受入条件の確認だけが残っている（まだクローズしていない）。
  // KAIZEN202612-094 で「受入待ち」に呼び直した。画面は環境の名前を添えて「受入待ち(dev)」と出す（ticketStatusLabel）
  { value: "verifying", label: "受入待ち", color: "#B45309", bg: "#FFFBEB" },
  { value: "waiting-release", label: "リリース待ち", color: "#7C3AED", bg: "#F5F3FF" },
  { value: "released", label: "クローズ", color: "#6B7280", bg: "#F3F4F6" },
  { value: "on-hold", label: "保留中", color: "#DC2626", bg: "#FEF2F2" },
  { value: "withdrawn", label: "取下", color: "#6B7280", bg: "#F4F5F6" },
];

/**
 * ステータスを選ばせるプルダウンに出すもの（KAIZEN202612-091）。
 * ・「実装完了」は、本番でない親のブランチにマージしたときに自動で付くだけなので出さない
 * ・「STG完了」は「実装完了 (stg)」と意味が重なるので出さない（今 STG完了 のチケットは、そのまま STG完了 と表示する）
 */
export const TICKET_STATUS_OPTIONS = TICKET_STATUSES.filter(s => s.value !== "implemented" && s.value !== "stg-test");

/**
 * 画面に出すステータスの名前。実装完了は、入ったブランチ名を添えて「実装完了 (dev)」にする（KAIZEN202612-091）。
 * 受入待ちは、反映された環境の名前を添えて「受入待ち(dev)」にする（KAIZEN202612-094。環境が空なら「受入待ち」）
 */
export function ticketStatusLabel(status: TicketStatus, implementedBranch?: string | null, acceptEnv?: string | null): string {
  if (status === "verifying") return acceptStatusLabel(acceptEnv);
  const label = getTicketStatusMeta(status).label;
  return status === "implemented" && implementedBranch ? `${label} (${implementedBranch})` : label;
}

// チケットの status からバッジ表示用メタを解決する。
// - status === "closed"（子チケットの「対応完了」）は TICKET_STATUSES に
//  独立エントリが無いため「クローズ」(released) にフォールバックさせる。
//  これを入れないと find が undefined になり TICKET_STATUSES[0]（未着手）に
//  誤フォールバックして、完了済みの子チケットが親ビューで「未着手」表示になる。
export function getTicketStatusMeta(status: TicketStatus, progress?: number) {
  if (status === "closed") return TICKET_STATUSES.find(s => s.value === "released")!;
  return TICKET_STATUSES.find(s => s.value === status) ?? TICKET_STATUSES[0];
}

export function getPriorityMeta(p: Priority) {
  return {
    high: { label: "高", cls: "bg-red-50 text-red-600", dot: "bg-red-500" },
    medium: { label: "中", cls: "bg-amber-50 text-amber-700", dot: "bg-amber-400" },
    low: { label: "低", cls: "bg-sky-50 text-sky-600", dot: "bg-sky-400" },
  }[p];
}

export function getRoleMeta(role: Role) {
  const map: Record<string, { label: string; cls: string; gradient: string }> = {
    admin: { label: "管理者", cls: "bg-rose-50 text-rose-700", gradient: "from-rose-500 to-rose-600" },
    "project-manager": { label: "PM", cls: "bg-orange-50 text-orange-700", gradient: "from-orange-500 to-orange-600" },
    developer: { label: "開発者", cls: "bg-sky-50 text-sky-700", gradient: "from-sky-500 to-sky-600" },
    designer: { label: "デザイナー", cls: "bg-violet-50 text-violet-700", gradient: "from-violet-500 to-violet-600" },
  };
  return map[role] ?? { label: role, cls: "bg-gray-50 text-gray-700", gradient: "from-gray-400 to-gray-500" };
}

export function getAvatarColor(name: string) {
  const colors = ["#059669", "#D97706", "#059669", "#0284C7", "#7C3AED", "#DB2777"];
  return colors[name.charCodeAt(0) % colors.length];
}

// 日次8h上限＋夜間(23時〜翌8時)除外で実働時間を計算
// 初日はactual開始時刻（最早8時）から、翌日以降も夜明け8時スタート、各日最大8h
export function calcWorkingHours(startMs: number, endMs: number): number {
  if (endMs <= startMs) return 0;
  const NIGHT_END = 8, NIGHT_START = 23, MAX_PER_DAY = 8;
  let total = 0;
  const s = new Date(startMs);
  let cur = new Date(s.getFullYear(), s.getMonth(), s.getDate());
  const last = new Date(endMs);
  const lastDay = new Date(last.getFullYear(), last.getMonth(), last.getDate());
  let isFirst = true;
  while (cur.getTime() <= lastDay.getTime()) {
    const y = cur.getFullYear(), mo = cur.getMonth(), d = cur.getDate();
    const eff0 = isFirst
      ? Math.max(startMs, new Date(y, mo, d, NIGHT_END).getTime())
      : new Date(y, mo, d, NIGHT_END).getTime();
    const eff1 = Math.min(endMs, new Date(y, mo, d, NIGHT_START).getTime());
    if (eff1 > eff0) total += Math.min((eff1 - eff0) / 3600000, MAX_PER_DAY);
    cur = new Date(y, mo, d + 1);
    isFirst = false;
  }
  return total;
}

export function calcTicketActualHours(ticket: {
  startedAt?: string | null;
  reviewRequestedAt?: string | null;
  reviewApprovedAt?: string | null;
  stgCompletedAt?: string | null;
  uatCompletedAt?: string | null;
  releasedAt?: string | null;
  actualWorkHours?: number | null;
}): number {
  if (ticket.actualWorkHours != null) return ticket.actualWorkHours;
  const ts = [
    ticket.startedAt,
    ticket.reviewRequestedAt,
    ticket.reviewApprovedAt,
    ticket.stgCompletedAt,
    ticket.uatCompletedAt,
    ticket.releasedAt,
  ];
  let total = 0;
  for (let i = 1; i < ts.length; i++) {
    const prev = ts[i - 1];
    const cur = ts[i];
    if (!prev || !cur) continue;
    // レビュー依頼→承認が同一タイムスタンプ = カスケード記録（スキップ）
    if (i === 2 && prev === cur) continue;
    total += calcWorkingHours(new Date(prev).getTime(), new Date(cur).getTime());
  }
  return total;
}

export function formatPersonDays(hours: number): string {
  if (hours <= 0) return "0人日";
  const pd = Math.round((hours / 8) * 10) / 10;
  if (pd < 0.1) return "0.1人日未満";
  return `${pd}人日`;
}

export function formatActualHours(hours: number): string {
  return formatPersonDays(hours);
}

export function calcProgress(done: number, ip: number, todo: number) {
  const t = done + ip + todo; return t === 0 ? 0 : Math.round((done / t) * 100);
}

const STATUS_PROGRESS_MAP: Record<string, number> = {
  todo: 0,
  "in-progress": 10,
  // KAIZEN202612-091 実装完了は進行中とレビュー中のあいだ、実装中断は進行中と同じ
  implemented: 20,
  paused: 10,
  "in-review": 30,
  "review-done": 50,
  "stg-test": 70,
  uat: 90,
  // KAIZEN202612-093 受入待ち（動作確認待ち）は、UAT完了と同じ
  verifying: 90,
  done: 100,
  closed: 100,
  "waiting-release": 100,
  released: 100,
  "on-hold": 0,
  withdrawn: 0,
};

export function getDefaultProgressForStatus(status?: string | null) {
  return STATUS_PROGRESS_MAP[status ?? ""] ?? 0;
}

export function getInitials(n: string) { return (n || "?").replace(/\s/g, "").slice(0, 2); }

export function truncateName(name: string | null | undefined, maxWidth = 14): string {
  if (!name) return "";
  let w = 0;
  let out = "";
  for (const ch of name) {
    const cw = /[　-鿿＀-￯]/.test(ch) ? 2 : 1;
    if (w + cw > maxWidth) return out + "...";
    w += cw;
    out += ch;
  }
  return out;
}
export function formatDate(d: string | null | undefined) { if (!d) return "—"; return d.slice(5).replace("-", "/"); }
export function htmlToText(html: string | undefined | null): string {
  if (!html) return "";
  const div = document.createElement("div");
  div.innerHTML = html;
  return div.textContent || div.innerText || "";
}
export function htmlToMarkdown(html: string | undefined | null): string {
  if (!html) return "";
  const doc = new DOMParser().parseFromString(html, "text/html");

  function walk(node: Node, listDepth = 0): string {
    if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? "";
    if (node.nodeType !== Node.ELEMENT_NODE) return "";
    const el = node as Element;
    const tag = el.tagName.toLowerCase();
    const ch = () => Array.from(el.childNodes).map(c => walk(c, listDepth)).join("");

    if (tag === "p") return ch().trim() + "\n\n";
    if (tag === "br") return "\n";
    if (tag === "strong" || tag === "b") return `**${ch()}**`;
    if (tag === "em" || tag === "i") return `*${ch()}*`;
    if (tag === "s" || tag === "del" || tag === "strike") return `~~${ch()}~~`;
    if (tag === "code") {
      if (el.parentElement?.tagName.toLowerCase() === "pre") return el.textContent ?? "";
      return `\`${el.textContent ?? ""}\``;
    }
    if (tag === "pre") {
      const code = el.querySelector("code")?.textContent ?? el.textContent ?? "";
      return `\`\`\`\n${code.trim()}\n\`\`\`\n\n`;
    }
    if (tag === "blockquote") {
      return ch().trim().split("\n").map(l => `> ${l}`).join("\n") + "\n\n";
    }
    if (tag === "h1") return `# ${ch().trim()}\n`;
    if (tag === "h2") return `## ${ch().trim()}\n`;
    if (tag === "h3") return `### ${ch().trim()}\n`;
    if (tag === "ul" || tag === "ol") {
      const indent = "  ".repeat(listDepth);
      const lines: string[] = [];
      let idx = 0;
      el.querySelectorAll(":scope > li").forEach(li => {
        idx++;
        const bullet = tag === "ul" ? `${indent}- ` : `${indent}${idx}. `;
        let text = "";
        let nestedMd = "";
        Array.from(li.childNodes).forEach(c => {
          const cTag = (c as Element).tagName?.toLowerCase();
          if (cTag === "ul" || cTag === "ol") {
            nestedMd += walk(c, listDepth + 1);
          } else {
            text += walk(c, listDepth);
          }
        });
        lines.push(bullet + text.replace(/\n+/g, " ").trim());
        if (nestedMd.trim()) lines.push(nestedMd.trimEnd());
      });
      return lines.join("\n") + "\n\n";
    }
    if (tag === "table") {
      const rows = Array.from(el.querySelectorAll("tr"));
      if (!rows.length) return "";
      const getRow = (r: Element) =>
        "| " + Array.from(r.querySelectorAll("th,td")).map(c => c.textContent?.trim() ?? "").join(" | ") + " |";
      const header = getRow(rows[0]);
      const sep = "| " + Array.from(rows[0].querySelectorAll("th,td")).map(() => "---").join(" | ") + " |";
      return [header, sep, ...rows.slice(1).map(getRow)].join("\n") + "\n";
    }
    return ch();
  }

  return Array.from(doc.body.childNodes)
    .map(n => walk(n))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function daysBetween(a: string, b: string) {
  return Math.round((new Date(b).getTime() - new Date(a).getTime()) / 86400000);
}

export function getSprintStatusMeta(status: SprintStatus) {
  return ({
    planning: { label: "計画中", bg: "#F4F5F6", color: "#6B6458", dot: "#B0A9A4", barColor: "#B0A9A4" },
    active: { label: "進行中", bg: "#ECFDF5", color: "#059669", dot: "#059669", barColor: "#059669" },
    completed: { label: "完了", bg: "#F0F9FF", color: "#0284C7", dot: "#0284C7", barColor: "#0284C7" },
    delayed: { label: "遅延", bg: "#FEF2F2", color: "#DC2626", dot: "#DC2626", barColor: "#DC2626" },
  } as Record<string, { label: string; bg: string; color: string; dot: string; barColor: string }>)[status]
    ?? { label: status, bg: "#F4F5F6", color: "#6B6458", dot: "#B0A9A4", barColor: "#B0A9A4" };
}

export function sprintProgress(s: Sprint) {
  if (!s.tickets.length) return 0;
  const terminal: TicketStatus[] = ["done", "closed", "waiting-release", "released", "withdrawn"];
  return Math.round(s.tickets.filter(t => terminal.includes(t.status)).length / s.tickets.length * 100);
}

// スプリント内に保留中(on-hold)のチケットが1件でもあるか。
// 「完了」だが保留を含むスプリントに「保留あり」ラベルを出すために使う。
export function sprintHasPending(s: Sprint) {
  return s.tickets.some(t => t.status === "on-hold");
}

// WBS（T-001 / T-001-2 など）を「自然順」で比較する。
//
// 素の文字列比較だと T-10 が T-9 より前に来てしまうため、数字の並びは数値として比較する。
// 一括作成したチケットは created_at が全件同一（1回の insert ＝ now() が同じ）になり
// 作成日時では順序が決まらないので、一覧の既定順はこの WBS 順で決める。
const WBS_CHUNK = /(\d+)|(\D+)/g;

export function compareWbs(a: string, b: string): number {
  const ac = (a || "").match(WBS_CHUNK) ?? [];
  const bc = (b || "").match(WBS_CHUNK) ?? [];
  for (let i = 0; i < Math.min(ac.length, bc.length); i++) {
    const x = ac[i], y = bc[i];
    const xn = /^\d/.test(x), yn = /^\d/.test(y);
    if (xn && yn) {
      const d = Number(x) - Number(y);
      if (d !== 0) return d;
    } else {
      const d = x.localeCompare(y, "ja");
      if (d !== 0) return d;
    }
  }
  // 前方が一致するなら短い方が先（T-001 は子の T-001-2 より前）
  return ac.length - bc.length;
}

export const inputCls = "w-full bg-[#F7F8F9] border border-stone-200/70 rounded-xl px-3.5 py-2.5 text-sm text-stone-900 placeholder-stone-400 focus:outline-none focus:ring-2 focus:ring-emerald-500/20 focus:border-emerald-400 focus:bg-white transition-all";
export const labelCls = "block text-[10px] font-bold text-stone-400 uppercase tracking-widest mb-1.5";

// 親チケットのステータス変更時に子チケットの状態を検証する。
// 将来的に孫チケット対応を実装予定（現在は1階層のみ）。
const PARENT_STATUS_MIN_CHILD_RANK: Partial<Record<TicketStatus, number>> = {
  "in-review": 3, // review-done
  "stg-test": 4, // stg-test
  "uat": 5, // uat
  // KAIZEN202612-093 受入待ち（動作確認待ち）はマージ済みなので、子はすべて対応完了していること
  "verifying": 6, // done or closed
  "done": 6, // done
  "closed": 6, // done or closed
};
const STATUS_VALIDATION_LABEL: Partial<Record<TicketStatus, string>> = {
  "in-review": "レビュー完了",
  "stg-test": "STG完了",
  "uat": "UAT完了",
  "verifying": "完了",
  "done": "完了",
  "closed": "完了",
};
const STATUS_RANK: Record<TicketStatus, number> = {
  todo: 0, "in-progress": 1, "in-review": 2, "review-done": 3,
  "stg-test": 4, uat: 5, done: 6, closed: 7, "waiting-release": 8, released: 9, "on-hold": -1, withdrawn: -2,
  // KAIZEN202612-091 実装完了は進行中とレビュー中のあいだ、実装中断は進行中と同じ扱い
  implemented: 1.5, paused: 1,
  // KAIZEN202612-093 受入待ち（動作確認待ち）は、UAT完了とリリース待ちのあいだ（マージ済みで、確認だけが残っている）
  verifying: 5.5,
};
export function validateParentStatusChange(targetStatus: TicketStatus, childTickets: SprintTicket[]): string | null {
  // 取下(withdrawn)の子は「今後対応しない」ため判定から除外する。
  // 除外しないと、親を永久に前進できなくなる。
  // 一方 保留(on-hold)は「一時停止しているだけでいずれ対応する」ので除外しない。
  const effective = childTickets.filter(c => c.status !== "withdrawn");
  if (effective.length === 0) return null;
  const minRank = PARENT_STATUS_MIN_CHILD_RANK[targetStatus];
  if (minRank === undefined) return null;
  const blocking = effective.filter(c => (STATUS_RANK[c.status] ?? 0) < minRank);
  if (blocking.length === 0) return null;
  // 保留中の子が原因の場合、内訳を併記する。
  const held = blocking.filter(c => c.status === "on-hold").length;
  return held > 0
    ? `子チケット ${blocking.length}件が対応完了していないため変更できません。（うち保留中 ${held}件）`
    : `子チケット ${blocking.length}件が対応完了していないため変更できません。`;
}
