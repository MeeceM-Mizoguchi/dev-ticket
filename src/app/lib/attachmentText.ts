// KAIZEN202612-090 手直し：「AIで作成」に添付したファイルから、ブラウザの中で文字を取り出す。
//
// 取り出した文字は、コピーするプロンプトの「元にする資料」に入る（src/app/lib/aiCreatePrompt.ts）。
// ファイルはどこにも保存しない（サーバーにも送らない）。プロンプトに文字が入るので、
// コマンドを実行できる AI もブラウザの AI も、コネクタ無しで資料の中身を読める。
//
// 取り出し方は、ファイルボックスの文字の取り出し（api/_lib/fileText.ts）に合わせている。
//   対象: MD・テキスト（.md .markdown .txt .csv .tsv .json）… そのまま
//         Excel（.xlsx）・Word（.docx）・PowerPoint（.pptx）・PDF（文字のデータがあるもの）
//   対象外: 古い形式（.xls・.doc・.ppt）、画像だけのPDF、画像、そのほかの形式（理由を error に返す）
// 重い部品（exceljs・mammoth・unpdf）は、その形式のファイルを添付したときだけ読み込む。

/** 1ファイルから入れる文字数の上限（ファイルボックスの取り出しと同じ。超えた分は捨てる） */
export const MAX_ATTACHMENT_TEXT_CHARS = 200_000;
/** これより大きいファイルは読まない（ブラウザが固まらないように。ファイルボックスの取り出しと同じ） */
export const MAX_ATTACHMENT_BYTES = 30 * 1024 * 1024;

const TEXT_EXTS = ["md", "markdown", "txt", "csv", "tsv", "json"] as const;
const OFFICE_EXTS = ["xlsx", "docx", "pptx", "pdf"] as const;

/** ファイルを選ぶ欄の accept（選べる形式） */
export const ATTACHMENT_ACCEPT = [...TEXT_EXTS, ...OFFICE_EXTS].map(e => `.${e}`).join(",");

export type AttachmentTextResult =
  | { ok: true; text: string; truncated: boolean }
  | { ok: false; error: string };

function extOf(fileName: string): string {
  const i = fileName.lastIndexOf(".");
  return i < 0 ? "" : fileName.slice(i + 1).toLowerCase();
}

function decodeXml(s: string): string {
  return s
    .replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-f]+);/gi, (_m, h: string) => String.fromCodePoint(parseInt(h, 16)))
    .replace(/&#(\d+);/g, (_m, d: string) => String.fromCodePoint(Number(d)))
    .replace(/&amp;/g, "&");
}

/** 空白行を詰める（ファイルボックスの取り出しと同じ） */
function tidy(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function xlsxText(buf: ArrayBuffer): Promise<string> {
  const ExcelJS = (await import("exceljs")).default;
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buf);
  const out: string[] = [];
  wb.eachSheet(ws => {
    out.push(`【${ws.name}】`);
    ws.eachRow({ includeEmpty: false }, row => {
      const cells: string[] = [];
      row.eachCell({ includeEmpty: false }, cell => {
        const t = String(cell.text ?? "").trim();
        if (t) cells.push(t);
      });
      if (cells.length) out.push(cells.join("\t"));
    });
    out.push("");
  });
  return out.join("\n");
}

async function docxText(buf: ArrayBuffer): Promise<string> {
  const mod: any = await import("mammoth/mammoth.browser");
  const mammoth = mod.default ?? mod;
  const r = await mammoth.extractRawText({ arrayBuffer: buf });
  return r.value ?? "";
}

/** スライドの XML（ppt/slides/slideN.xml）から、段落ごとに <a:t> の文字を拾う */
async function pptxText(buf: ArrayBuffer): Promise<string> {
  const { unzipSync, strFromU8 } = await import("fflate");
  const files = unzipSync(new Uint8Array(buf), { filter: f => /^ppt\/slides\/slide\d+\.xml$/.test(f.name) });
  const names = Object.keys(files).sort((a, b) => Number(a.match(/(\d+)\.xml$/)?.[1] ?? 0) - Number(b.match(/(\d+)\.xml$/)?.[1] ?? 0));
  const out: string[] = [];
  names.forEach((name, i) => {
    const xml = strFromU8(files[name]);
    const paras = xml.split(/<\/a:p>/).map(p => Array.from(p.matchAll(/<a:t>([\s\S]*?)<\/a:t>/g)).map(m => decodeXml(m[1])).join("")).filter(s => s.trim());
    out.push(`【スライド${i + 1}】`, ...paras, "");
  });
  return out.join("\n");
}

async function pdfText(buf: ArrayBuffer): Promise<string> {
  const { extractText } = await import("unpdf");
  const r = await extractText(new Uint8Array(buf), { mergePages: true });
  return r.text ?? "";
}

/** 添付したファイルから文字を取り出す。失敗しても例外は投げない（理由を error に返す） */
export async function extractAttachmentText(file: File): Promise<AttachmentTextResult> {
  const ext = extOf(file.name);
  if (ext === "xls" || ext === "doc" || ext === "ppt") {
    return { ok: false, error: `古い形式（.${ext}）は読めません。.${ext}x で保存し直して添付してください` };
  }
  const isText = (TEXT_EXTS as readonly string[]).includes(ext);
  const isOffice = (OFFICE_EXTS as readonly string[]).includes(ext);
  if (!isText && !isOffice) {
    return { ok: false, error: ext ? `.${ext} のファイルは読めません（文字を取り出せる形式だけ添付できます）` : "拡張子が無いため読めません" };
  }
  if (file.size > MAX_ATTACHMENT_BYTES) {
    return { ok: false, error: `ファイルが大きすぎます（${Math.round(MAX_ATTACHMENT_BYTES / 1024 / 1024)}MB まで）` };
  }
  try {
    let raw: string;
    if (isText) {
      raw = await file.text();
    } else {
      const buf = await file.arrayBuffer();
      raw = ext === "xlsx" ? await xlsxText(buf)
        : ext === "docx" ? await docxText(buf)
          : ext === "pptx" ? await pptxText(buf)
            : await pdfText(buf);
    }
    // MD・テキストは書いたままの形で渡したいので、改行の統一と前後の空白の削除だけにする
    const text = isText ? raw.replace(/\r\n?/g, "\n").trim() : tidy(raw);
    if (!text) {
      return { ok: false, error: ext === "pdf" ? "文字のデータがありません（画像だけのPDFは読めません）" : "文字が見つかりませんでした" };
    }
    const truncated = text.length > MAX_ATTACHMENT_TEXT_CHARS;
    return { ok: true, text: truncated ? text.slice(0, MAX_ATTACHMENT_TEXT_CHARS) : text, truncated };
  } catch (e: any) {
    return { ok: false, error: `文字を取り出せませんでした: ${String(e?.message ?? e).slice(0, 200)}` };
  }
}
