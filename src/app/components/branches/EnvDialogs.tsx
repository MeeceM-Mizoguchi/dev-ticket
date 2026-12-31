// 環境（dev2・qa など）の追加と編集（ENHA2-062-3）。オーナー・管理者だけが開ける。
//
//   追加 … GitHub にブランチを作り、環境として登録する。同じ名前のブランチが既にあれば、それを登録するかを確かめる
//   編集 … 次に進む先を変える・一覧から外す。外しても GitHub のブランチは消さない
// main・production は固定なので、ここでは扱わない。
import { useRef, useState, type ReactNode } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { branchNameError } from "@/app/components/github/CreateBranchDialog";
import { PermissionBlockNotice } from "@/app/components/github/PermissionBlockNotice";
import { GithubApiError } from "@/app/lib/github";
import { addFlowEnv, flowLines, saveFlowEnvs, type EnvDeployStart, type FlowEnv, type FlowState } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { submitOnEnter } from "@/app/lib/submitKey";
import type { GithubPermissionBlock } from "@/app/types";
import { C, Code, MONO, Notice, SmallBtn } from "./parts";

interface EnvDialogProps {
  projectId: string; repo: string; flow: FlowState;
  onClose: () => void;
  /**
   * 保存できたとき。画面を読み直し、message を出す。
   * started … 環境を追加したとき、Vercel にその環境の画面を作らせた結果（KAIZEN202612-119）。呼び出し側が進み具合を出す
   */
  onSaved: (message: string, started?: EnvDeployStart) => void;
}

/** 失敗の理由。GitHub App の権限が足りないときは、直しに行く画面も出す */
function useFailure() {
  const [error, setError] = useState<{ text: string; permission?: GithubPermissionBlock } | null>(null);
  const fail = (e: unknown, fallback: string) => setError({
    text: (e as Error)?.message || fallback, permission: e instanceof GithubApiError ? e.permission : undefined,
  });
  const view = !error ? null : error.permission
    ? <div role="alert"><PermissionBlockNotice block={error.permission} compact /></div>
    : <p role="alert" style={{ fontSize: 12, color: C.red, background: C.redBg, borderRadius: 8, padding: "8px 10px", lineHeight: 1.7, wordBreak: "break-word" }}>{error.text}</p>;
  return { fail, view, clear: () => setError(null), show: (text: string) => setError({ text }) };
}

const Label = ({ children, htmlFor }: { children: ReactNode; htmlFor?: string }) => (
  <label htmlFor={htmlFor} style={{ display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 6 }}>{children}</label>
);

/** この設定で保存したあとの、親のブランチの流れ */
function Preview({ flow, envs }: { flow: FlowState; envs: FlowEnv[] }) {
  const next: Record<string, string> = Object.fromEntries(envs.map(e => [e.name, e.next]));
  const trunk = flow.parents.filter(p => !flow.envs.includes(p));
  if (flow.next[flow.base]) next[flow.base] = flow.next[flow.base];
  return (
    <div style={{ background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "10px 14px", fontSize: 12.5, color: C.text, lineHeight: 1.8 }}>
      <p style={{ fontSize: 11.5, color: C.sub }}>保存したあとの流れ</p>
      {flowLines({ parents: [...envs.map(e => e.name), ...trunk], next }).map(l => <p key={l} style={{ fontFamily: MONO, wordBreak: "break-word" }}>{l}</p>)}
    </div>
  );
}

/** 環境を追加する */
export function EnvAddDialog({ projectId, repo, flow, onClose, onSaved }: EnvDialogProps) {
  const settings = flow.envSettings ?? [];
  const [name, setName] = useState("");
  const [from, setFrom] = useState(flow.base);
  const [next, setNext] = useState(settings.some(e => e.name === "stg") ? "stg" : flow.base);
  /** GitHub に既にあった名前。登録してよいかを確かめている間だけ入る */
  const [existing, setExisting] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05 連打で二重に作らない
  const { fail, view, clear, show } = useFailure();

  const branch = name.trim().replace(/^refs\/heads\//, "");
  const taken = [...settings.map(e => e.name), ...flow.parents, "main", "production"].some(n => n.toLowerCase() === branch.toLowerCase());
  const nameError = taken ? `「${branch}」は既に親のブランチとしてあります。別の名前にしてください。` : branchNameError(branch);
  const adopt = existing === branch;

  const submit = async () => {
    if (savingRef.current || !branch || nameError) return;
    savingRef.current = true;
    setSaving(true);
    clear();
    try {
      const r = await addFlowEnv({ projectId, repo, name: branch, from, next, adopt });
      if (r.exists) { setExisting(branch); return; }
      onSaved(`環境「${branch}」を追加しました`, { branch, deploy: r.deploy ?? null, deployError: r.deployError ?? null });
      onClose();
    } catch (e) {
      fail(e, "環境を追加できませんでした。時間をおいて、もう一度お試しください。");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  if (!flow.base) {
    return (
      <DialogShell title="環境を追加" onClose={onClose} minHeight={0} footer={<BtnSecondary onClick={onClose}>閉じる</BtnSecondary>}>
        <p style={{ fontSize: 13, color: C.text, lineHeight: 1.8 }}>環境の先に進める <Code>main</Code> が、リポジトリにありません。GitHub で <Code>main</Code> を作ってから、もう一度お試しください。</p>
      </DialogShell>
    );
  }
  return (
    <DialogShell title="環境を追加" onClose={onClose} minHeight={0} zIndex={320} busy={saving}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void submit()} disabled={!branch || !!nameError} loading={saving}>{adopt ? "このブランチを登録する" : "追加する"}</BtnPrimary>
      </>}>
      <p style={{ fontSize: 11.5, color: C.sub }}>リポジトリ：{repo}</p>
      <div>
        <Label htmlFor="env-name">名前（ブランチ名）</Label>
        <input id="env-name" className={inputCls} value={name} placeholder="例：dev2" autoFocus autoComplete="off" spellCheck={false}
          aria-invalid={!!nameError} style={{ fontFamily: MONO }} disabled={saving}
          onChange={e => { setName(e.target.value); setExisting(null); clear(); }} onKeyDown={submitOnEnter(() => void submit())} />
        {branch && nameError && <p role="alert" style={{ fontSize: 12, color: C.red, marginTop: 6, lineHeight: 1.6 }}>{nameError}</p>}
      </div>
      {adopt ? (
        <div data-env-exists="" style={{ margin: "-8px 0" }}>
          <Notice tone="amber">
            ブランチ <Code>{branch}</Code> は、GitHub に既にあります。新しく作らずに、このブランチを環境として登録しますか？（ブランチの中身は変わりません）
          </Notice>
        </div>
      ) : (
        <div>
          <Label>どこから作る</Label>
          <CustomSelect value={from} onChange={setFrom} options={[flow.base, ...flow.envs].map(b => ({ value: b, label: b }))} />
        </div>
      )}
      <div>
        <Label>次に進む先</Label>
        <CustomSelect value={next} onChange={v => { setNext(v); clear(); }} options={[...settings.map(e => e.name), flow.base].map(b => ({ value: b, label: b }))} />
        <p style={{ fontSize: 11.5, color: C.sub, marginTop: 5, lineHeight: 1.7 }}>この環境で確認が終わった開発ブランチを、次に入れるブランチです。あとから変えられます。</p>
      </div>
      {branch && !nameError && <Preview flow={flow} envs={[...settings, { name: branch, next }]} />}
      {!adopt && (
        <p style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.8 }}>
          Vercel につないだリポジトリでは、ブランチを作ると確認用の画面が自動で作られることがあります。専用の DB は作られません（どの DB につながるかは、Vercel の環境変数しだいです）。
        </p>
      )}
      {view}
    </DialogShell>
  );
}

/** 環境の「次に進む先」を変える・一覧から外す */
export function EnvEditDialog({ projectId, repo, flow, onClose, onSaved }: EnvDialogProps) {
  // 開いたときの設定。開いている間に画面が読み直されても、見ていた内容と比べて保存する
  const [before] = useState<FlowEnv[]>(flow.envSettings ?? []);
  const [envs, setEnvs] = useState(before);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05
  const { fail, view, clear } = useFailure();
  const removed = before.filter(b => !envs.some(e => e.name === b.name));
  const changed = removed.length > 0 || envs.some(e => before.find(b => b.name === e.name)?.next !== e.next);

  const setNext = (name: string, next: string) => { clear(); setEnvs(list => list.map(e => (e.name === name ? { ...e, next } : e))); };
  /** 外す。この環境へ進んでいたものは、その次へつなぐ */
  const remove = (gone: FlowEnv) => {
    clear();
    setEnvs(list => list.filter(e => e.name !== gone.name).map(e => (e.next !== gone.name ? e : { ...e, next: gone.next === e.name ? flow.base : gone.next })));
  };

  const save = async () => {
    if (savingRef.current || !changed) return;
    savingRef.current = true;
    setSaving(true);
    clear();
    try {
      await saveFlowEnvs({ projectId, repo, envs, before });
      onSaved("環境の設定を保存しました");
      onClose();
    } catch (e) {
      fail(e, "保存できませんでした。時間をおいて、もう一度お試しください。");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <DialogShell title="環境を編集" onClose={onClose} minHeight={0} zIndex={320} busy={saving}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void save()} disabled={!changed} loading={saving}>保存する</BtnPrimary>
      </>}>
      <p style={{ fontSize: 11.5, color: C.sub }}>リポジトリ：{repo}</p>
      {envs.length > 0 && (
        <div style={{ display: "grid", gridTemplateColumns: "minmax(0,1fr) minmax(0,1fr) auto", gap: "10px 12px", alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 600, color: C.text }}>環境</span>
          <span style={{ fontSize: 12, fontWeight: 600, color: C.text }}>次に進む先</span>
          <span />
          {envs.map(e => (
            <div key={e.name} data-env={e.name} style={{ display: "contents" }}>
              <div style={{ fontSize: 13, color: C.text, wordBreak: "break-all", lineHeight: 1.5 }}>
                <span style={{ fontFamily: MONO }}>{e.name}</span>
                {!flow.envs.includes(e.name) && <p style={{ fontSize: 11, color: C.amber }}>GitHub にブランチがありません</p>}
              </div>
              <CustomSelect value={e.next} onChange={v => setNext(e.name, v)}
                options={[...envs.filter(x => x.name !== e.name).map(x => x.name), flow.base].map(b => ({ value: b, label: b }))} />
              <SmallBtn onClick={() => remove(e)} disabled={saving} title={`${e.name} を一覧から外します（GitHub のブランチは消えません）`}>外す</SmallBtn>
            </div>
          ))}
        </div>
      )}
      {removed.length > 0 && (
        <div style={{ margin: "-8px 0" }}>
          <Notice tone="amber"><b>{removed.map(e => e.name).join("・")}</b> を一覧から外します。GitHub のブランチは消えません（あとから［環境を追加］で、同じ名前を入れると登録し直せます）。</Notice>
        </div>
      )}
      <Preview flow={flow} envs={envs} />
      {view}
    </DialogShell>
  );
}
