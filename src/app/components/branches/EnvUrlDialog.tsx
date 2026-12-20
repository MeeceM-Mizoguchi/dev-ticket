// 親のブランチ（dev・stg・main・production）の環境の URL を登録・編集するモーダル（KAIZEN202612-045）。
// 空にして保存すると登録を消し、Vercel から読み取った URL か、GitHub のデプロイの記録の URL の表示に戻る。
import { useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { envUrlError, saveFlowUrl, type FlowUrls } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { C, Code } from "./parts";

export function EnvUrlDialog({ projectId, repo, branch, saved, shown, auto, onClose, onSaved }: {
  projectId: string; repo: string; branch: string;
  /** 登録してある URL（無ければ空） */
  saved: string;
  /** 今画面に出している URL（登録が無いときは、Vercel から読み取ったものか、デプロイの記録のもの） */
  shown: string;
  /** Vercel から読み取った URL（無ければ空） */
  auto: string;
  onClose: () => void; onSaved: (next: FlowUrls) => void;
}) {
  const [url, setUrl] = useState(saved);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05 連打で二重に保存しない
  const changed = url.trim() !== saved;

  const save = async () => {
    if (savingRef.current || !changed) return;
    const bad = envUrlError(url);
    if (bad) { setError(bad); return; }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      onSaved(await saveFlowUrl({ projectId, repo, branch, url: url.trim() }));
      onClose();
    } catch (e) {
      setError((e as Error)?.message || "保存できませんでした。時間をおいて、もう一度お試しください。");
      setSaving(false);
    } finally {
      savingRef.current = false;
    }
  };

  return (
    <DialogShell title={`環境の URL を${saved ? "編集" : "登録"}`} onClose={onClose} minHeight={0} zIndex={320} busy={saving}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void save()} disabled={!changed} loading={saving}>保存する</BtnPrimary>
      </>}>
      <div>
        <label htmlFor="env-url" style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}><Code>{branch}</Code> の環境の URL</label>
        <input id="env-url" className={inputCls} value={url} placeholder="https://example.com" autoFocus autoComplete="off" spellCheck={false}
          aria-invalid={!!error} aria-describedby={error ? "env-url-error" : undefined}
          onChange={e => { setUrl(e.target.value); setError(null); }} onKeyDown={submitOnEnter(() => void save())} />
        {error && <p id="env-url-error" role="alert" style={{ fontSize: 12, color: C.red, marginTop: 6, lineHeight: 1.6 }}>{error}</p>}
      </div>
      <div style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.8, wordBreak: "break-word" }}>
        <p>リポジトリ：{repo}</p>
        {saved
          ? <p>空にして保存すると、登録を消します（{auto ? `Vercel から読み取った URL（${auto}）の表示に戻ります` : "GitHub のデプロイの記録に URL があれば、その URL の表示に戻ります"}）。</p>
          : shown && <p>今は、{auto ? "Vercel から読み取った URL" : "GitHub のデプロイの記録の URL"}（{shown}）を出しています。登録すると、登録した URL を優先して出します。</p>}
      </div>
    </DialogShell>
  );
}
