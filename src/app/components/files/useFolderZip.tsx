// ファイルボックスの「フォルダごとダウンロード」のダイアログ（ENHA2-058）。
// 集めている間は件数を出し、途中で止められるようにする。終わったら ZIP を保存して閉じる。
// ZIP に入らなかったファイルがあるときだけ、名前と理由を出して閉じずに残す。
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { useToast } from "@/app/contexts/ToastContext";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { downloadBlob } from "@/app/lib/articleExport/download";
import { buildFolderZip, loadAllProjectFiles, planFolderZip, zipSafeName, type ZipFailure } from "@/app/lib/folderZip";
import type { ProjectFile } from "@/app/types";

type State =
  | { phase: "running"; name: string; done: number; total: number }
  | { phase: "result"; name: string; added: number; failed: ZipFailure[] };

export function useFolderZip(): { start: (folder: ProjectFile) => Promise<void>; dialog: ReactNode } {
  const { toast } = useToast();
  const [state, setState] = useState<State | null>(null);
  // BUG-05 連打で2つ走らせない。キャンセルもこれで伝える
  const runRef = useRef<AbortController | null>(null);

  const cancel = useCallback(() => { runRef.current?.abort(); runRef.current = null; setState(null); }, []);
  const close = useCallback(() => setState(null), []);
  // 画面を離れたら、残りは取りに行かない
  useEffect(() => () => runRef.current?.abort(), []);

  const start = useCallback(async (folder: ProjectFile) => {
    if (runRef.current) return;
    const run = new AbortController();
    runRef.current = run;
    const name = folder.fileName;
    setState({ phase: "running", name, done: 0, total: 0 });
    try {
      const plan = planFolderZip(await loadAllProjectFiles(folder.projectId), folder);
      if (run.signal.aborted) return;
      if (plan.entries.length === 0 && plan.skipped.length === 0) {
        setState(null);
        toast(`「${name}」の中にファイルがありません`, "error");
        return;
      }
      const total = plan.entries.length;
      setState({ phase: "running", name, done: 0, total });
      const { blob, added, failed } = await buildFolderZip(plan, {
        signal: run.signal,
        onProgress: done => setState({ phase: "running", name, done, total }),
      });
      if (run.signal.aborted) return;
      if (blob) downloadBlob(blob, `${zipSafeName(name)}.zip`);
      if (failed.length > 0) { setState({ phase: "result", name, added, failed }); return; }
      setState(null);
      toast(`「${name}」をダウンロードしました（${added} 件）`);
    } catch (e) {
      if (run.signal.aborted) return;
      setState(null);
      toast(e instanceof Error ? e.message : "フォルダのダウンロードに失敗しました", "error");
    } finally {
      if (runRef.current === run) runRef.current = null;
    }
  }, [toast]);

  let dialog: ReactNode = null;
  if (state?.phase === "running") {
    const percent = state.total > 0 ? Math.floor((state.done / state.total) * 100) : 0;
    dialog = (
      <DialogShell title="フォルダをダウンロード" size="sm" minHeight={0} busy onClose={cancel}
        footer={<BtnSecondary onClick={cancel}>キャンセル</BtnSecondary>}>
        <div data-folder-zip="running">
          <p style={{ fontSize: 13, fontWeight: 700, color: "#1A1714", margin: 0, wordBreak: "break-word" }}>{state.name}</p>
          <p style={{ fontSize: 12, color: "#6B6458", margin: "8px 0 8px" }}>
            {/* KAIZEN202612-069 件数が分かるまでは進み具合の棒が 0% のままなので、ぐるぐるで動いていることを示す */}
            {state.total > 0 ? `ファイルを集めています（${state.done} / ${state.total} 件）` : <InlineLoading label="フォルダの中を調べています" size={12} />}
          </p>
          <div role="progressbar" aria-label="フォルダのダウンロードの進み具合" aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}
            style={{ height: 6, borderRadius: 3, background: "#EFEDE9", overflow: "hidden" }}>
            <div style={{ width: `${percent}%`, height: "100%", borderRadius: 3, background: "#059669", transition: "width 0.3s" }} />
          </div>
        </div>
      </DialogShell>
    );
  } else if (state) {
    dialog = (
      <DialogShell title="フォルダをダウンロード" size="md" minHeight={0} onClose={close}
        footer={<BtnSecondary onClick={close}>閉じる</BtnSecondary>}>
        <div data-folder-zip="result">
          <p style={{ fontSize: 13, color: "#1A1714", margin: 0, lineHeight: 1.7, wordBreak: "break-word" }}>
            {state.added > 0
              ? `「${state.name}」をダウンロードしました（${state.added} 件）。次の ${state.failed.length} 件は ZIP に入っていません。`
              : `「${state.name}」は、ダウンロードできるファイルがありませんでした。`}
          </p>
          <ul style={{ listStyle: "none", margin: "12px 0 0", padding: 0, maxHeight: 280, overflowY: "auto", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10 }}>
            {state.failed.map((f, i) => (
              <li key={i} style={{ padding: "9px 12px", borderTop: i > 0 ? "1px solid rgba(26,23,20,0.06)" : "none" }}>
                <p style={{ fontSize: 12, fontWeight: 600, color: "#1A1714", margin: 0, wordBreak: "break-word" }}>{f.path}</p>
                <p style={{ fontSize: 11, color: "#DC2626", margin: "2px 0 0", lineHeight: 1.6 }}>{f.reason}</p>
              </li>
            ))}
          </ul>
        </div>
      </DialogShell>
    );
  }
  return { start, dialog };
}
