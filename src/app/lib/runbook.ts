// KAIZEN202612-098 AI に渡す手順書を、短い入口の文と段階ごとの手順に分ける（画面側）。
//
// 各画面の「コピー」は、今までどおり手順書の全文を組み立てたうえで、
//   1. 全文の中の APIキー（平文）を RUN_KEY_TOKEN に置き換え（DB に平文のキーを残さない）
//   2. 見出しで「前置き」「段階」「参照」に分け（中身は1文字も変えない）
//   3. POST /api/api-keys/runbook-create で実行の記録と一時キーを作り
//   4. 一時キーと実行IDの入った curl のコマンドを書いた入口の文（数行）をコピーする。
// 段階を返すのは GET /api/v1/runbook（api/_lib/runbook.ts）。
//
// 分け方（どの手順書も同じ）
//   ・「## 」の節で区切る（コードの囲み ``` の中の見出しは数えない）
//   ・番号つきの「### 1. 〜」を持つ節（＝手順）は、番号ごとに1つの段階にする
//   ・手順より前の節は前置き（対象・範囲・APIキー など。入口の手順に載せる）。
//     ただし「## 最初に…」の節（作業する場所を確かめる・開発ブランチを作る など）は段階にする
//   ・手順より後ろの節のうち、仕様の節（見出しに「仕様」「について」を含む）は参照（段階1の前に一度読む）。
//     止まったときの案内も参照にする。それ以外（すべてのチケットを終えたら・最後に報告する など）は段階にする
//   ・「## 手順」以外の名前の手順の節（チケットごとの手順 など）の段階は、題に節の名前を付ける（どの繰り返しの段か分かるように）
//   ・番号つきの手順が無い手順書は、「## 」の節をそれぞれ1つの段階にする
//   ・どこにあっても、「APIキー」「接続情報」「今日の日付」の節は前置き、「補足」で始まる節は参照にする
//   ・「ブラウザ」を含む「# 」の大見出し（ブラウザの AI だけの書き方）から最後までは、まとめて1つの参照にする（ほかの「# 」は見出しとして扱わない）

import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { postApi } from "@/app/lib/apiKeys";

/** 手順の中のキーの置き場所。api/_lib/runbook.ts の RUN_KEY_TOKEN と揃える */
export const RUN_KEY_TOKEN = "__DEVTICKET_RUN_KEY__";

export type RunbookKind = "implement" | "ticket" | "create" | "wbs" | "research";

export interface RunbookPart { name: string; title: string; body: string }
export interface SplitRunbook { intro: string; steps: RunbookPart[]; refs: RunbookPart[] }

interface Section {
  title: string;
  lines: string[];
  /** 「ブラウザ」を含む「# 」の大見出し（ブラウザの AI だけの書き方）から最後まで。中の見出しは分けず、まとめて参照にする */
  h1?: boolean;
}

const NUMBERED_STEP = /^###\s+\d+\.\s*(.*)$/;
/** どの段階でも使う節（キー・接続先・今日の日付）。どこにあっても前置き（入口の手順）に載せる */
const GLOBAL_TITLE = /^(APIキー|接続情報|今日の日付)/;
/** 必要なときに読む節。どこにあっても参照にする */
const REF_TITLE = /^補足/;

/** 見出しで分ける。コードの囲みの中の見出しは見出しとして扱わない */
function sectionsOf(markdown: string): { preamble: string[]; sections: Section[]; numbered: boolean[][] } {
  const preamble: string[] = [];
  const sections: Section[] = [];
  // 各節の各行が「番号つきの手順の見出し」か
  const numbered: boolean[][] = [];
  let inFence = false;
  for (const line of markdown.split("\n")) {
    const fenceLine = line.trimStart().startsWith("```");
    const current = sections[sections.length - 1];
    if (!inFence && line.startsWith("# ") && /ブラウザ/.test(line) && !current?.h1) {
      sections.push({ title: line.slice(2).trim(), lines: [line], h1: true });
      numbered.push([false]);
    } else if (!inFence && line.startsWith("## ") && !current?.h1) {
      sections.push({ title: line.slice(3).trim(), lines: [line] });
      numbered.push([false]);
    } else if (sections.length === 0) {
      preamble.push(line);
    } else {
      sections[sections.length - 1].lines.push(line);
      numbered[numbered.length - 1].push(!inFence && NUMBERED_STEP.test(line));
    }
    if (fenceLine) inFence = !inFence;
  }
  return { preamble, sections, numbered };
}

const text = (lines: string[]) => lines.join("\n").trim();

export function splitRunbook(markdown: string): SplitRunbook {
  const { preamble, sections, numbered } = sectionsOf(markdown.replace(/\r\n/g, "\n"));
  const isProc = sections.map((s, i) => !s.h1 && numbered[i].some(Boolean));
  const firstProc = isProc.indexOf(true);
  const lastProc = isProc.lastIndexOf(true);

  const steps: { title: string; body: string }[] = [];
  const introParts: string[] = [text(preamble)];
  const refs: { title: string; body: string }[] = [];

  if (firstProc < 0) {
    sections.forEach(s => {
      if (s.h1) refs.push({ title: s.title, body: text(s.lines) });
      else if (GLOBAL_TITLE.test(s.title)) introParts.push(text(s.lines));
      else if (REF_TITLE.test(s.title)) refs.push({ title: s.title, body: text(s.lines) });
      else steps.push({ title: s.title, body: text(s.lines) });
    });
  } else {
    sections.forEach((s, i) => {
      if (s.h1) { refs.push({ title: s.title, body: text(s.lines) }); return; }
      if (GLOBAL_TITLE.test(s.title)) { introParts.push(text(s.lines)); return; }
      if (REF_TITLE.test(s.title)) { refs.push({ title: s.title, body: text(s.lines) }); return; }
      if (i < firstProc) {
        if (s.title.startsWith("最初に")) steps.push({ title: s.title, body: text(s.lines) });
        else introParts.push(text(s.lines));
        return;
      }
      if (i > lastProc) {
        if (/仕様|について|止まった/.test(s.title)) refs.push({ title: s.title, body: text(s.lines) });
        else steps.push({ title: s.title, body: text(s.lines) });
        return;
      }
      if (!isProc[i]) { steps.push({ title: s.title, body: text(s.lines) }); return; }
      // 番号つきの手順ごとに分ける。最初の番号の前の文（節の見出しと説明）は、最初の段階の頭に付ける
      const group = s.title === "手順" ? "" : `${s.title.split("（")[0].trim()}：`;
      let lead: string[] = [];
      let cur: { title: string; lines: string[] } | null = null;
      s.lines.forEach((line, li) => {
        if (numbered[i][li]) {
          if (cur) steps.push({ title: cur.title, body: text(cur.lines) });
          const m = line.match(NUMBERED_STEP);
          cur = { title: group + (m?.[1] ?? line).trim(), lines: [...lead, line] };
          lead = [];
        } else if (cur) {
          cur.lines.push(line);
        } else {
          lead.push(line);
        }
      });
      if (cur) steps.push({ title: (cur as { title: string }).title, body: text((cur as { lines: string[] }).lines) });
    });
  }

  return {
    intro: introParts.filter(Boolean).join("\n\n"),
    steps: steps.map((s, i) => ({ name: String(i + 1), title: s.title || `段階${i + 1}`, body: s.body })),
    refs: refs.map((r, i) => ({ name: `ref-${i + 1}`, title: r.title, body: r.body })),
  };
}

/** 入口の文（コピーする文）。10行以内 */
export function buildRunbookEntry(p: { title: string; baseUrl: string; runId: string; tempKey: string; extra?: string | null }): string {
  const url = `${p.baseUrl}/api/v1/runbook?run=${encodeURIComponent(p.runId)}`;
  return [
    `Dev Ticket の手順書「${p.title}」のとおりに作業してください。`,
    "手順はここに貼っていません。最初に次のコマンドで入口の手順を取り、書かれているとおりに段階ごとに進めてください。",
    "手順は必ず curl で取ってください（WebFetch は使わない）。会話が要約されたら、同じコマンドで入口の手順を取り直し、今の段階の手順を読み直してください。",
    ...(p.extra ? [p.extra] : []),
    "",
    `curl -sS "${url}" -H "Authorization: Bearer ${p.tempKey}"`,
  ].join("\n");
}

/** 表が無い DB（SQL を当てる前）のときに返す印。画面は今までどおり全文をコピーする */
export class RunbookUnavailable extends Error {}

/**
 * 全文の手順書から入口の文を作る。
 *   ・表が無い DB では、全文（plainKey 入り）をそのまま返す（今までどおり）
 *   ・それ以外の失敗は例外（画面でエラーを出す）
 */
export async function runbookEntryOrFull(p: {
  keyId: string; plainKey: string; kind: RunbookKind; title: string; full: string;
  /** 入口の手順の決まりに足す一文 */
  note?: string | null;
  /** 入口の文に足す一文（文字起こしを続けて貼る など） */
  extra?: string | null;
}): Promise<string> {
  const markdown = p.full.split(p.plainKey).join(RUN_KEY_TOKEN);
  const split = splitRunbook(markdown);
  const res = await postApi<{ runId: string; tempKey: string; expiresAt: string }>("runbook-create", {
    keyId: p.keyId, kind: p.kind, title: p.title, intro: split.intro, steps: split.steps, refs: split.refs, note: p.note ?? null,
  });
  if (!res.ok) {
    if (res.code === "no_table") return p.full;
    throw new Error(`手順書を用意できませんでした（${res.error}）`);
  }
  const baseUrl = typeof window !== "undefined" ? window.location.origin : "";
  return buildRunbookEntry({ title: p.title, baseUrl, runId: res.data.runId, tempKey: res.data.tempKey, extra: p.extra });
}

/** 複数のチケットを1件ずつ進める手順書の、入口と各段に足す一文（KAIZEN202612-098-2） */
export const BULK_RUNBOOK_NOTE =
  "複数のチケットを1件ずつ進める手順書です。1件のチケットで「チケットごとの手順」の最後の段まで終えたら、次のチケットに進む前に入口の手順を取り直し、「チケットごとの手順」の最初の段階から取り直す（ブランチ作成の段があれば、その段から）。すべてのチケットを終えたら、そのあとの段階へ進む。";

// ── 一時キーの一覧と取り消し（API連携のモーダルの APIキーのタブ） ─────────
export interface RunbookRunRow {
  id: string;
  kind: RunbookKind;
  title: string;
  tempKeyPrefix: string;
  apiKeyId: string;
  expiresAt: string;
  revokedAt: string | null;
  createdByName: string | null;
  createdAt: string;
  /** 取りに行った回数 */
  fetchCount: number;
}

export async function listRunbookRuns(projectId: string): Promise<RunbookRunRow[]> {
  if (!isSupabaseEnabled || !projectId) return [];
  const { data, error } = await supabase!.from("runbook_runs")
    .select("id, kind, title, temp_key_prefix, api_key_id, expires_at, revoked_at, created_by_name, created_at, runbook_fetches(count)")
    .eq("project_id", projectId)
    .order("created_at", { ascending: false }).order("id", { ascending: true })
    .limit(50);
  if (error || !data) return [];
  return (data as any[]).map(r => ({
    id: r.id, kind: r.kind, title: r.title, tempKeyPrefix: r.temp_key_prefix, apiKeyId: r.api_key_id,
    expiresAt: r.expires_at, revokedAt: r.revoked_at ?? null, createdByName: r.created_by_name ?? null, createdAt: r.created_at,
    fetchCount: Array.isArray(r.runbook_fetches) ? Number(r.runbook_fetches[0]?.count ?? 0) : 0,
  }));
}

export async function revokeRunbookRun(runId: string): Promise<string | null> {
  const res = await postApi<{ ok: true }>("runbook-revoke", { runId });
  return res.ok ? null : res.error;
}
