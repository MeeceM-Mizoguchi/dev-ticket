// ブランチの名前を変えるボタンとダイアログ（KAIZEN202612-112）。
// 「AIで実装」のモーダルの「既にあるブランチに入れる」と、ブランチ管理の画面（開発ブランチ・まとめのブランチの行、環境のブランチの見出し）で使う。
//
// ボタンを押すと、まずサーバーで変えられるかを確かめる（flow-rename の check）。
// 本番のブランチ・開いたプルリクエストがある・進行中のチケットがある、などで変えられなければ、ダイアログを開かずに理由のポップアップを出す。
// 変えられれば、新しい名前を入れるダイアログを開く。GitHub の名前と、Dev Ticket の記録の古い名前は、サーバーが一緒に書き換える。
import { useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { branchNameError } from "@/app/components/github/CreateBranchDialog";
import { useToast } from "@/app/contexts/ToastContext";
import { checkFlowRename, renameFlowBranch, type FlowRenameBlock } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import { C, Code, SmallBtn } from "./parts";

export interface BranchRenamed { from: string; name: string; warnings: string[] }

export function BranchRenameButton({ projectId, repo, branch, zIndex = 340, onRenamed }: {
  projectId: string; repo: string; branch: string;
  /** ダイアログの重なりの順番。「AIで実装」のモーダル（310〜330）より上に出す */
  zIndex?: number;
  /** 名前を変えたあと。呼び出し側は、読み直さずに新しい名前で出す */
  onRenamed: (r: BranchRenamed) => void;
}) {
  const [checking, setChecking] = useState(false);
  const checkingRef = useRef(false); // BUG-05 連打で何度も確かめない
  const [block, setBlock] = useState<FlowRenameBlock | null>(null);
  const [open, setOpen] = useState(false);
  const [done, setDone] = useState<BranchRenamed | null>(null);

  const start = async () => {
    if (checkingRef.current) return;
    checkingRef.current = true;
    setChecking(true);
    try {
      const r = await checkFlowRename({ projectId, repo, branch });
      if (r.ok) setOpen(true); else setBlock(r.blocked);
    } catch (e) {
      setBlock({ kind: "kind", message: (e as Error)?.message || "名前を変えられるかを確かめられませんでした。時間をおいて、もう一度お試しください。" });
    } finally {
      checkingRef.current = false;
      setChecking(false);
    }
  };

  return (
    <>
      <SmallBtn onClick={() => void start()} loading={checking} title={`ブランチ「${branch}」の名前を変えます（GitHub のブランチの名前も変わります）`}>名前を変える</SmallBtn>
      {/* ダイアログは body の直下に出す（ドラッグできる行の中に描くと、入力欄の文字を選べない・行のドラッグが始まる） */}
      {(block || open || done) && createPortal(
        <>
          {block && <RenameBlockedDialog branch={branch} block={block} zIndex={zIndex} onClose={() => setBlock(null)} />}
          {open && (
            <RenameDialog projectId={projectId} repo={repo} branch={branch} zIndex={zIndex} onClose={() => setOpen(false)}
              onRenamed={r => {
                setOpen(false);
                // 画面に新しい名前を出すと、この行（とこのボタン）が作り直されて注意のダイアログが消えるので、
                // 注意があるときは、閉じたときに知らせる
                if (r.warnings.length) setDone(r); else onRenamed(r);
              }} />
          )}
          {done && <RenamedNoticeDialog done={done} zIndex={zIndex} onClose={() => { const r = done; setDone(null); onRenamed(r); }} />}
        </>,
        document.body,
      )}
    </>
  );
}

/** 名前を変えられない理由のポップアップ */
function RenameBlockedDialog({ branch, block, zIndex, onClose }: { branch: string; block: FlowRenameBlock; zIndex: number; onClose: () => void }) {
  return (
    <DialogShell title="名前を変えられません" size="sm" minHeight={0} zIndex={zIndex} onClose={onClose}
      footer={<BtnSecondary onClick={onClose}>閉じる</BtnSecondary>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 10, fontSize: 12.5, color: C.text, lineHeight: 1.8, wordBreak: "break-word" }}>
        <p style={{ fontSize: 11.5, color: C.sub }}>ブランチ：<Code>{branch}</Code></p>
        <p role="alert">{block.message}</p>
        {block.kind === "pulls" && (
          <ul style={{ display: "flex", flexDirection: "column", gap: 4, paddingLeft: 0, listStyle: "none" }}>
            {block.pulls.map(p => (
              <li key={p.number}>
                <a href={p.url} target="_blank" rel="noreferrer" style={{ color: C.blue, fontWeight: 600 }}>#{p.number}</a>
                {p.title && <span style={{ marginLeft: 6, color: C.sub }}>{p.title}</span>}
              </li>
            ))}
          </ul>
        )}
      </div>
    </DialogShell>
  );
}

/** 新しい名前を入れるダイアログ */
function RenameDialog({ projectId, repo, branch, zIndex, onClose, onRenamed }: {
  projectId: string; repo: string; branch: string; zIndex: number; onClose: () => void; onRenamed: (r: BranchRenamed) => void;
}) {
  const { toast } = useToast();
  const [name, setName] = useState(branch);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05 連打で二重に変えない
  const next = name.trim().replace(/^refs\/heads\//, "");
  const changed = !!next && next !== branch;

  const save = async () => {
    if (savingRef.current || !changed) return;
    // ブランチを新しく作るときと同じ判定。既にある名前かどうかなどは、サーバーが確かめる
    const bad = branchNameError(next);
    if (bad) { setError(bad); return; }
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const r = await renameFlowBranch({ projectId, repo, branch, name: next });
      toast(`ブランチの名前を「${r.name}」に変えました`);
      onRenamed({ from: r.from, name: r.name, warnings: r.warnings ?? [] });
    } catch (e) {
      setError((e as Error)?.message || "名前を変えられませんでした。時間をおいて、もう一度お試しください。");
      setSaving(false);
    } finally {
      savingRef.current = false;
    }
  };

  return (
    <DialogShell title="ブランチの名前を変える" size="sm" minHeight={0} zIndex={zIndex} onClose={onClose} busy={saving}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void save()} disabled={!changed} loading={saving}>名前を変える</BtnPrimary>
      </>}>
      <div>
        <p style={{ fontSize: 11.5, color: C.sub, marginBottom: 8, wordBreak: "break-all" }}>今の名前：<Code>{branch}</Code></p>
        <label htmlFor="branch-rename" style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>新しい名前</label>
        <input id="branch-rename" className={inputCls} value={name} autoFocus autoComplete="off" spellCheck={false}
          aria-invalid={!!error} aria-describedby={error ? "branch-rename-error" : undefined}
          onChange={e => { setName(e.target.value); setError(null); }} onKeyDown={submitOnEnter(() => void save(), { enabled: changed })}
          style={{ fontFamily: "ui-monospace, SFMono-Regular, Menlo, monospace" }} />
        {error && <p id="branch-rename-error" role="alert" style={{ fontSize: 12, color: C.red, marginTop: 6, lineHeight: 1.6, wordBreak: "break-word" }}>{error}</p>}
      </div>
      <div style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.8, wordBreak: "break-word" }}>
        <p>リポジトリ：{repo}</p>
        <p>GitHub のブランチの名前が変わり、Dev Ticket に残っている古い名前（ブランチ管理・「AIで実装」・環境の設定など）も新しい名前に書き換えます。</p>
        <p>手元（AI が作業している PC など）に古い名前のまま残っているブランチから push すると、古い名前のブランチが GitHub に新しくできます。手元では、新しい名前に切り替えてから作業してください。</p>
      </div>
    </DialogShell>
  );
}

/** 変えたあとに、人がすることが残ったときの知らせ */
function RenamedNoticeDialog({ done, zIndex, onClose }: { done: BranchRenamed; zIndex: number; onClose: () => void }) {
  return (
    <DialogShell title="名前を変えました" size="sm" minHeight={0} zIndex={zIndex} onClose={onClose}
      footer={<BtnSecondary onClick={onClose}>閉じる</BtnSecondary>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, fontSize: 12.5, color: C.text, lineHeight: 1.8, wordBreak: "break-word" }}>
        <p><Code>{done.from}</Code> の名前を <Code>{done.name}</Code> に変えました。次のことを確かめてください。</p>
        <ul style={{ paddingLeft: 18, display: "flex", flexDirection: "column", gap: 4 }}>
          {done.warnings.map(w => <li key={w}>{w}</li>)}
        </ul>
      </div>
    </DialogShell>
  );
}
