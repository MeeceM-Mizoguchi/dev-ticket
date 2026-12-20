// ファイルボックスの「フォルダごとダウンロード」（ENHA2-058）。
//
// フォルダの中のファイルを、入れ子のフォルダの形のまま1つの ZIP にまとめて保存する。
// まとめるのはブラウザの中で行う（サーバーレス関数は応答の大きさと時間に上限があるため）。
//   ・通常のファイル … 署名付きURLから最新版を取る
//   ・Googleドライブ上のファイル … サーバーが読み出したものを受け取る。
//     スプレッドシート・ドキュメント・スライドは Excel・Word・PowerPoint にする（1件ずつのダウンロードと同じ）
// 取れなかったファイルがあっても残りは保存し、名前と理由を返す（黙って抜けたままにしない）。
import { Zip, ZipPassThrough } from "fflate";
import { supabase } from "@/lib/supabase";
import type { ProjectFile } from "@/app/types";
import { mapProjectFile } from "@/app/lib/mappers";
import {
  fetchFileWithRetry, fetchSignedUrl, formatFileSize, getFileKind, isGoogleFile, isGoogleNativeType, splitFileName,
} from "@/app/lib/projectFiles";
import { fetchGoogleFileBytes } from "@/app/lib/googleDrive";

/** 1つの ZIP にまとめられる大きさ。ブラウザのメモリと、ZIP の形式の上限（4GB）に当たらない値にする */
export const MAX_ZIP_BYTES = 2 * 1024 * 1024 * 1024;
/** 同時に取りに行く数 */
const CONCURRENCY = 4;
const PAGE_SIZE = 1000;

export interface ZipFailure { path: string; reason: string }
export interface ZipEntry { file: ProjectFile; path: string }
export interface ZipPlan {
  entries: ZipEntry[];
  /** 中身の無いフォルダ（末尾に / を付けたパス）。ZIP でも空のフォルダとして残す */
  emptyDirs: string[];
  /** 取りに行く前から、入れられないと分かっているもの */
  skipped: ZipFailure[];
  totalBytes: number;
}

/** Google形式 → ダウンロードしたときの拡張子 */
const GOOGLE_OFFICE_EXT: Partial<Record<ReturnType<typeof getFileKind>, string>> = {
  gsheet: ".xlsx", gdoc: ".docx", gslide: ".pptx",
};

/**
 * ZIP の中の名前にする。ファイルボックスでは使えても Windows では使えない文字・名前があり、
 * そのまま入れると展開に失敗する。「/」が残ると、別のフォルダとして展開されてしまう。
 */
export function zipSafeName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, "_").replace(/[. ]+$/, "").trim();
  if (!s) return "無題";
  return /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s) ? `_${s}` : s;
}

/** 同じフォルダの中で名前が重なったら「(1)」を付ける。大文字・小文字の違いだけのものも重なりとして扱う */
function uniqueName(name: string, used: Set<string>, isFolder: boolean): string {
  const { base, ext } = isFolder ? { base: name, ext: "" } : splitFileName(name);
  let out = name;
  for (let n = 1; used.has(out.toLowerCase()); n++) out = `${base} (${n})${ext}`;
  used.add(out.toLowerCase());
  return out;
}

/**
 * プロジェクトのファイルの行をすべて読む。
 * 画面の一覧は1回で読める件数（1000件）で切れることがあるので、ダウンロードのときは続きまで読む。
 * 見られない限定公開のファイルは、DB の権限（RLS）で返ってこない。
 */
export async function loadAllProjectFiles(projectId: string): Promise<ProjectFile[]> {
  const rows: ProjectFile[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await supabase!.from("project_files").select("*").eq("project_id", projectId)
      .order("created_at", { ascending: true }).order("id", { ascending: true })
      .range(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(error.message);
    rows.push(...(data ?? []).map(mapProjectFile));
    if ((data?.length ?? 0) < PAGE_SIZE) return rows;
  }
}

/** フォルダの中のファイルと、ZIP の中での場所を決める。同じファイルの版は、一覧と同じく最新だけにする */
export function planFolderZip(files: ProjectFile[], folder: ProjectFile): ZipPlan {
  const byParent = new Map<string, ProjectFile[]>();
  for (const f of files) {
    const key = f.parentId ?? "";
    const list = byParent.get(key);
    if (list) list.push(f); else byParent.set(key, [f]);
  }
  const plan: ZipPlan = { entries: [], emptyDirs: [], skipped: [], totalBytes: 0 };
  const visited = new Set<string>();

  const walk = (folderId: string, dir: string) => {
    if (visited.has(folderId)) return; // 万一 parentId が循環していても止まる
    visited.add(folderId);
    const children = byParent.get(folderId) ?? [];
    const newest = new Map<string, number>();
    for (const f of children) newest.set(f.fileName, Math.max(newest.get(f.fileName) ?? 0, f.version));
    const latest = children.filter(f => f.version === newest.get(f.fileName));
    if (latest.length === 0) { plan.emptyDirs.push(dir); return; }

    const used = new Set<string>();
    for (const f of latest) {
      if (f.isFolder) { walk(f.id, `${dir}${uniqueName(zipSafeName(f.fileName), used, true)}/`); continue; }
      const kind = getFileKind(f.fileName, f.fileType);
      const ext = isGoogleFile(f) ? GOOGLE_OFFICE_EXT[kind] ?? "" : "";
      const reason = !isGoogleFile(f) ? null
        : kind === "gfolder" ? "Googleドライブのフォルダへのリンクのため、ZIP に入れられません"
          : f.externalLinked ? "Googleドライブの元のファイルへのリンクのため、ZIP に入れられません。Googleドライブからダウンロードしてください"
            : isGoogleNativeType(f.fileType) && !ext ? "この形式は書き出せません"
              : null;
      if (reason) { plan.skipped.push({ path: `${dir}${f.fileName}`, reason }); continue; }
      const name = ext && !f.fileName.toLowerCase().endsWith(ext) ? `${f.fileName}${ext}` : f.fileName;
      plan.entries.push({ file: f, path: `${dir}${uniqueName(zipSafeName(name), used, false)}` });
      plan.totalBytes += f.fileSize;
    }
  };
  walk(folder.id, `${zipSafeName(folder.fileName)}/`);
  return plan;
}

async function fetchBytes(file: ProjectFile): Promise<Uint8Array> {
  if (isGoogleFile(file)) return fetchGoogleFileBytes(file.id);
  // 署名付きURLは60秒で切れるので、取りに行く直前に発行する
  const res = await fetchFileWithRetry(await fetchSignedUrl(file.id, "inline"));
  return new Uint8Array(await res.arrayBuffer());
}

/** 利用者に見せる理由。通信やサーバーの英語のエラーは、日本語の文に添える */
function failureReason(e: unknown): string {
  const message = e instanceof Error ? e.message : "";
  if (/[ぁ-んァ-ヶ一-龠]/.test(message)) return message;
  return message ? `ダウンロードできませんでした（${message}）` : "ダウンロードできませんでした";
}

/** ZIP に書く更新日時。ZIP は 1980〜2099 年しか持てない */
function zipTime(iso: string): Date {
  const d = new Date(iso);
  const y = d.getFullYear();
  return y >= 1980 && y <= 2099 ? d : new Date();
}

/**
 * ファイルを集めて ZIP にする。1件も入らなければ blob は null。
 * @param onProgress 終わった件数（取れなかったものも数える）
 */
export async function buildFolderZip(
  plan: ZipPlan, opts: { signal: AbortSignal; onProgress: (done: number) => void },
): Promise<{ blob: Blob | null; added: number; failed: ZipFailure[] }> {
  if (plan.totalBytes > MAX_ZIP_BYTES) {
    throw new Error(`フォルダの中が大きすぎます（${formatFileSize(plan.totalBytes)}）。一度にダウンロードできるのは ${formatFileSize(MAX_ZIP_BYTES)} までです。中のフォルダごとに分けてダウンロードしてください`);
  }
  const parts: Blob[] = [];
  let zipError: Error | null = null;
  const zip = new Zip((err, chunk) => {
    if (err) zipError = err;
    // すぐ Blob に移して、ファイルの中身を JavaScript 側のメモリに溜めない
    else if (chunk.length > 0) parts.push(new Blob([chunk as Uint8Array<ArrayBuffer>]));
  });
  // Office文書・PDF・画像はもともと圧縮されているので、まとめるだけにする（大きなフォルダでも画面が固まらない）
  const add = (path: string, bytes: Uint8Array, mtime: Date) => {
    const entry = new ZipPassThrough(path);
    entry.mtime = mtime;
    zip.add(entry);
    entry.push(bytes, true);
  };

  const failedAt: (ZipFailure | undefined)[] = [];
  let next = 0, done = 0, added = 0;
  const worker = async () => {
    while (next < plan.entries.length && !opts.signal.aborted) {
      const i = next++;
      const { file, path } = plan.entries[i];
      try {
        const bytes = await fetchBytes(file);
        if (opts.signal.aborted) return;
        add(path, bytes, zipTime(file.createdAt));
        added++;
      } catch (e) {
        failedAt[i] = { path, reason: failureReason(e) };
      }
      if (!opts.signal.aborted) opts.onProgress(++done);
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));

  const failed = [...plan.skipped, ...failedAt.filter((f): f is ZipFailure => !!f)];
  if (opts.signal.aborted || added === 0) { zip.terminate(); return { blob: null, added: 0, failed }; }
  for (const dir of plan.emptyDirs) add(dir, new Uint8Array(0), new Date());
  zip.end();
  if (zipError) throw zipError;
  return { blob: new Blob(parts, { type: "application/zip" }), added, failed };
}
