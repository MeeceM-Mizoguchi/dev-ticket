// 本番のブランチを選んで変えるモーダル（ENHA2-063-4）。オーナー・管理者だけが開ける。
// 変わるのは Vercel の設定だけで、公開の内容は、次にそのブランチへ変更が入ったときに変わる。
import { useEffect, useRef, useState } from "react";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { changeFlowProd, previewFlowProd, type FlowProdPreview, type FlowState } from "@/app/lib/githubFlow";
import { C, Code, Notice, PrimaryBtn } from "./parts";

const WBS_MAX = 20;

export function ProdChangeDialog({ projectId, repo, flow, wbsOf, onClose, onChanged }: {
  projectId: string; repo: string; flow: FlowState;
  /** 画面で知っているチケットの番号 */
  wbsOf: (ids: string[]) => string[];
  onClose: () => void; onChanged: (message: string) => void;
}) {
  const [branch, setBranch] = useState("");
  const [preview, setPreview] = useState<FlowProdPreview | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05 連打で二重に送らない
  const now = preview?.current ?? flow.prod.branch ?? "";

  useEffect(() => {
    setPreview(null); setLoadError(null); setError(null);
    if (!branch) return;
    let alive = true;
    previewFlowProd({ projectId, repo, branch })
      .then(p => { if (alive) setPreview(p); })
      .catch(e => { if (alive) setLoadError((e as Error)?.message || "中身の差を読めませんでした。"); });
    return () => { alive = false; };
  }, [projectId, repo, branch]);

  const change = async () => {
    if (savingRef.current || !preview) return;
    savingRef.current = true;
    setSaving(true);
    setError(null);
    try {
      const r = await changeFlowProd({ projectId, repo, branch, before: preview.current });
      onChanged(`本番のブランチを ${branch} に変えました${r.pending ? `。次に ${branch} へ変更が入ったときに、本番へ反映されます` : ""}`);
      onClose();
    } catch (e) {
      setError((e as Error)?.message || "変えられませんでした。時間をおいて、もう一度お試しください。");
      setSaving(false);
    } finally {
      savingRef.current = false;
    }
  };

  const ids = Object.keys(flow.tickets);
  const inside = (id: string, b: string) => flow.tickets[id].in.includes(b);
  const known = flow.parents.includes(now);
  const adds = preview && known ? wbsOf(ids.filter(id => inside(id, branch) && !inside(id, now))) : [];
  const drops = preview && known ? wbsOf(ids.filter(id => inside(id, now) && !inside(id, branch))) : [];
  const list = (w: string[]) => (w.length ? `${w.slice(0, WBS_MAX).join("・")}${w.length > WBS_MAX ? ` ほか${w.length - WBS_MAX}件` : ""}` : "なし");
  const same = !!preview && preview.current === branch;
  const diffRow = (label: string, commits: number | null, wbs: string[], warn = false) => (
    <tr style={{ borderTop: `1px solid ${C.line}` }}>
      <th scope="row" style={{ textAlign: "left", fontWeight: 600, padding: "8px 10px", width: 150, verticalAlign: "top", color: warn && commits ? C.amber : C.text }}>{label}</th>
      <td style={{ padding: "8px 10px", whiteSpace: "nowrap", verticalAlign: "top" }}>{commits === null ? "分かりません" : `${commits}コミット`}</td>
      <td style={{ padding: "8px 10px", wordBreak: "break-word" }}>チケット：{known ? list(wbs) : "分かりません"}</td>
    </tr>
  );

  return (
    <DialogShell title="本番のブランチを変える" onClose={onClose} minHeight={0} zIndex={320} busy={saving}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={saving}>キャンセル</BtnSecondary>
        <PrimaryBtn onClick={() => void change()} disabled={!preview || same} loading={saving}>{branch && !same ? `本番を ${branch} に変える` : "本番のブランチを変える"}</PrimaryBtn>
      </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12, fontSize: 12.5, color: C.text, lineHeight: 1.8 }}>
        <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0,1fr)", gap: "8px 16px", alignItems: "center" }}>
          <span style={{ fontWeight: 600 }}>今の本番のブランチ</span><span data-prod-now=""><Code>{now}</Code></span>
          <span style={{ fontWeight: 600 }}>変えたあと</span>
          <CustomSelect value={branch} options={flow.parents.map(b => {
            const elsewhere = !!flow.places?.[b] && flow.places[b] !== "vercel";
            return { value: b, label: b === now ? `${b}（今の本番）` : elsewhere ? `${b}（Vercel ではない場所で動いています）` : b, disabled: b === now || elsewhere };
          })} onChange={setBranch} placeholder="ブランチを選んでください" />
        </div>

        {branch && !preview && !loadError && <InlineLoading label="中身の差を確かめています" />}
        {loadError && <Notice tone="red">{loadError}</Notice>}
        {same && <Notice tone="amber">Vercel の設定は、もう <Code>{branch}</Code> に変わっていました。「読み直す」を押すと、表示が新しくなります。</Notice>}

        {preview && !same && <>
          <table data-prod-diff="" style={{ width: "100%", borderCollapse: "collapse", border: `1px solid ${C.line}`, fontSize: 12 }}>
            <tbody>
              {diffRow("新しく本番に入る", preview.ahead, adds)}
              {diffRow("本番から無くなる", preview.behind, drops, true)}
            </tbody>
          </table>
          {!!preview.behind && (
            <Notice tone="amber"><b>今の本番にあって、{branch} に無い変更があります。</b>反映されると、その変更は本番の画面から無くなります。</Notice>
          )}
          <p>
            Vercel のプロジェクト「{preview.projectName}」の設定を変えます。押してもすぐには切り替わらず、次に <b>{branch}</b> へ変更が入ったときに、本番へ反映されます。
            {preview.live && <>それまでは、今の内容（<b>{preview.live}</b>）が公開されたままです。</>}
          </p>
          {preview.last && <p style={{ fontSize: 11.5, color: C.sub }}>前回の変更：{new Date(preview.last.at).toLocaleString("ja-JP", { dateStyle: "short", timeStyle: "short" })}　{preview.last.by}　{preview.last.detail}</p>}
        </>}
        {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}
      </div>
    </DialogShell>
  );
}
