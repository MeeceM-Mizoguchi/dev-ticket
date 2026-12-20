// ============================================================
// SQL のファイルを、流す前に文字で調べる（KAIZEN202612-054）。
//
// ・自動では流せないもの … 自分で begin・commit を書いているもの、トランザクションの中で流せないもの
// ・赤い印を付けるもの … データ・テーブル・列を消す、書き換えるもの。文字の検索なので漏れることがある（印が無い＝安全、ではない）
// コメントと文字列の中は見ない。ただし、文字列を組み立てて実行する（execute）ものは、文字列の中も見る
// ============================================================

/** 元の文の中の位置と、見つけた言葉 */
export interface SqlMark { start: number; end: number; word: string }
export interface SqlScan {
  /** 自動では流せない理由。流せるなら null */
  stop: string | null;
  marks: SqlMark[];
}

interface Token { kind: "code" | "comment" | "string" | "ident" | "dollar"; start: number; end: number }

/** コメント・文字列・"名前"・$$ … $$ を見分ける */
function tokens(s: string): Token[] {
  const out: Token[] = [];
  let i = 0, code = 0;
  const push = (kind: Token["kind"], start: number, end: number) => {
    if (start > code) out.push({ kind: "code", start: code, end: start });
    out.push({ kind, start, end });
    i = code = end;
  };
  while (i < s.length) {
    const c = s[i], two = s.slice(i, i + 2);
    if (two === "--") { const n = s.indexOf("\n", i); push("comment", i, n < 0 ? s.length : n); continue; }
    if (two === "/*") {
      let depth = 1, j = i + 2;
      while (j < s.length && depth) {
        const t = s.slice(j, j + 2);
        if (t === "/*") { depth++; j += 2; } else if (t === "*/") { depth--; j += 2; } else j++;
      }
      push("comment", i, j);
      continue;
    }
    if (c === "'" || c === "\"") {
      // E'…' だけは、\' が文字列の終わりにならない
      const escapes = c === "'" && /(^|[^\w$])e$/i.test(s.slice(Math.max(0, i - 2), i));
      let j = i + 1;
      for (; j < s.length; j++) {
        if (escapes && s[j] === "\\") { j++; continue; }
        if (s[j] !== c) continue;
        if (s[j + 1] === c) { j++; continue; }
        break;
      }
      push(c === "'" ? "string" : "ident", i, Math.min(j + 1, s.length));
      continue;
    }
    if (c === "$" && !/[\w$]/.test(s[i - 1] ?? "")) {
      const tag = /^\$([A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/.exec(s.slice(i, i + 80))?.[0];
      if (tag) {
        const e = s.indexOf(tag, i + tag.length);
        push("dollar", i, e < 0 ? s.length : e + tag.length);
        continue;
      }
    }
    i++;
  }
  if (s.length > code) out.push({ kind: "code", start: code, end: s.length });
  return out;
}

/** 元の文と同じ長さのまま、keep に無い部分を空白にする（改行は残す） */
function only(s: string, list: Token[], keep: Token["kind"][]): string {
  return list.map(t => (keep.includes(t.kind) ? s.slice(t.start, t.end) : s.slice(t.start, t.end).replace(/[^\n]/g, " "))).join("");
}

const TX = /^(begin|start\s+transaction|commit|end|rollback(?!\s+to\b|\s+(work|transaction)\s+to\b)|abort|prepare\s+transaction)\b/i;
const NO_TX: [RegExp, string][] = [
  [/^vacuum\b/i, "vacuum"],
  [/^(create|drop)\s+(database|tablespace|subscription)\b/i, "create / drop database など"],
  [/^alter\s+system\b/i, "alter system"],
  [/^(create\s+(unique\s+)?index|drop\s+index)\s+concurrently\b/i, "concurrently"],
  [/^reindex\b[\s\S]*\b(concurrently|database|system)\b/i, "reindex"],
  [/^alter\s+table\b[\s\S]*\bdetach\s+partition\b[\s\S]*\bconcurrently\b/i, "concurrently"],
];

const NAME = String.raw`(?:only\s+)?[\w$.\u0080-\uffff]+(?:\s*\*)?`;
const DANGER: [RegExp, string][] = [
  [/\bdrop\b/gi, "drop"],
  [/\btruncate\b/gi, "truncate"],
  [/\bdelete\s+from\b/gi, "delete"],
  [new RegExp(String.raw`\bupdate\s+${NAME}(?:\s+(?:as\s+)?[\w$\u0080-\uffff]+)?\s+set\b`, "gi"), "update"],
  [/\bdo\s+update\b/gi, "update"],
  [/\bmerge\s+into\b/gi, "merge"],
  [/\brename\b/gi, "rename"],
  [/\balter\s+(?:column\s+)?[\w$\u0080-\uffff]+\s+(?:set\s+data\s+)?type\b/gi, "列の型の変更"],
];

export function scanSql(text: string): SqlScan {
  const list = tokens(text);
  // 名前の " は、印を探すときに邪魔になるので、中身だけを残す
  const unquote = (s: string) => s.replace(/"([^"\n]*)"/g, (_, n: string) => `_${n.replace(/\W/g, "_")}_`);

  // 文の区切りは、コメント・文字列・$$ の外の ; だけ
  let stop: string | null = null;
  for (const one of only(text, list, ["code", "ident"]).split(";")) {
    const s = one.replace(/^\uFEFF/, "").trim();
    if (!s) continue;
    if (TX.test(s)) { stop = "自分で begin・commit などを書いているので、自動では流せません。"; break; }
    const bad = NO_TX.find(([re]) => re.test(s));
    if (bad) { stop = `トランザクションの中で流せない文（${bad[1]}）があるので、自動では流せません。`; break; }
    if (/^\\/.test(s)) { stop = "psql だけで使える命令（\\ で始まる行）があるので、自動では流せません。"; break; }
  }

  const found: SqlMark[] = [];
  const look = (src: string, offset: number) => {
    const flat = unquote(src);
    for (const [re, word] of DANGER) {
      for (const m of flat.matchAll(re)) {
        // 権限の付け外し（grant truncate on …）は、データを消す文ではない
        if (word === "truncate" && /\b(grant|revoke)\b[^;]*$/i.test(flat.slice(0, m.index))) continue;
        found.push({ start: offset + m.index!, end: offset + m.index! + m[0].length, word });
      }
    }
  };
  const inside = (s: string, offset: number) => {
    const inner = tokens(s);
    const dynamic = /\bexecute\b/i.test(only(s, inner, ["code"]));
    look(only(s, inner, dynamic ? ["code", "ident", "string"] : ["code", "ident"]), offset);
    // 文の中の $$ … $$（do・関数の中身）も見る
    for (const t of inner.filter(x => x.kind === "dollar")) {
      const tag = /^\$[^$]*\$/.exec(s.slice(t.start, t.end))![0].length;
      const end = t.end - t.start >= tag * 2 ? t.end - tag : t.end;
      inside(s.slice(t.start + tag, end), offset + t.start + tag);
    }
  };
  inside(text, 0);
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  return { stop, marks: found.filter((m, i) => !found.slice(0, i).some(x => m.start < x.end)) };
}
