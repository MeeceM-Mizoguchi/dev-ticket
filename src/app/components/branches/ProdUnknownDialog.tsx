// 本番のブランチが、GitHub のデプロイの記録から分からないときのモーダル（ENHA2-061-2）。
//   ・GitHub Actions で載せているのに、ジョブに environment が無い … 足し方の手順と［読み直す］
//   ・それ以外                                                   … 分からない理由
// 分からない間は、リポジトリの既定ブランチを本番として扱う（今までと同じ動き）。
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DialogShell } from "@/app/components/shared/DialogShell";
import type { FlowProdHelp } from "@/app/lib/githubFlow";
import { C, Code, MONO, PrimaryBtn } from "./parts";
import { useModalPortalTarget } from "@/app/components/shared/ModalLayer";

/** リンクに出す文言。直せるなら「設定のしかた」、直せないなら「理由」 */
export const prodHelpLabel = (help: FlowProdHelp | null) => (help?.kind === "workflow" ? "設定のしかたを見る" : "理由を見る");

/** ［読み直す］で変わる見込みがあるもの */
const RELOADABLE = new Set<FlowProdHelp["kind"]>(["workflow", "not-deployed", "permission"]);

const P = ({ children, size = 12.5 }: { children: ReactNode; size?: number }) => (
  <p style={{ fontSize: size, color: C.text, lineHeight: 1.8 }}>{children}</p>
);

function Reason({ repo, help }: { repo: string; help: FlowProdHelp }) {
  switch (help.kind) {
    case "workflow":
      return (
        <>
          <P><Code>{repo}</Code> は、GitHub Actions（<Code>{help.path}</Code> の <Code>{help.job}</Code> ジョブ）で載せていますが、ジョブに <Code>environment</Code> が書かれていません。そのため、GitHub に「どのブランチを本番に出したか」の記録が残らず、Dev Ticket には本番のブランチが分かりません。</P>
          <div>
            <P><b>設定のしかた</b></P>
            <ol style={{ margin: "4px 0 0", paddingLeft: 20, fontSize: 12.5, lineHeight: 1.9, listStyle: "decimal", color: C.text }}>
              <li>リポジトリの <Code>{help.path}</Code> を開きます。</li>
              <li>本番に載せるジョブ（<Code>{help.job}</Code>）に、<Code>environment: production</Code> の1行を足します。
                <pre style={{ margin: "6px 0", padding: "10px 12px", background: "#1F2328", color: "#E6EDF3", borderRadius: 8, fontSize: 12, fontFamily: MONO, lineHeight: 1.6, overflowX: "auto" }}>
                  {`jobs:\n  ${help.job}:\n    runs-on: ${help.runsOn}\n`}
                  <span style={{ color: "#7EE787" }}>{"    environment: production   # ← この1行を足す\n"}</span>
                  {"    steps:\n      ..."}
                </pre>
                dev・stg など、ほかの環境に載せるジョブがあれば、同じように <Code>environment: dev</Code> のように書くと、その環境の確認先も Dev Ticket に出ます。
              </li>
              <li>変更を本番のブランチにマージして、1回本番に載せます（記録は、載せたときに残ります）。</li>
              <li>この画面の［読み直す］を押します。</li>
            </ol>
          </div>
        </>
      );
    case "not-deployed":
      return <P>GitHub Actions（<Code>{help.path}</Code> の <Code>{help.job}</Code> ジョブ）に <Code>environment</Code> は書かれていますが、<Code>{repo}</Code> に本番へ載せた記録がまだありません。記録は、載せたときに残ります。1回本番に載せてから、［読み直す］を押してください。</P>;
    case "no-job":
      return (
        <>
          <P>Dev Ticket は、GitHub のデプロイの記録から「どのブランチを本番に出しているか」を知ります。</P>
          <P><Code>{repo}</Code> には、デプロイの記録がありません。GitHub Actions のファイル（{help.paths.map((p, i) => <span key={p}>{i > 0 && "・"}<Code>{p}</Code></span>)}）はありますが、本番に載せているジョブが見つかりませんでした。GitHub を通さずに載せている場合、本番のブランチは設定できません。</P>
        </>
      );
    case "no-workflow":
      return (
        <>
          <P>Dev Ticket は、GitHub のデプロイの記録から「どのブランチを本番に出しているか」を知ります。</P>
          <P><Code>{repo}</Code> には、デプロイの記録も、GitHub Actions のファイル（<Code>.github/workflows</Code>）もありません。GitHub を通さずに載せている（PC から FTP で上げる・自前のスクリプトで載せる・アプリのストアに出す など）場合、本番のブランチは設定できません。</P>
          <P size={11.5}>GitHub Actions で載せるように変えれば、使えるようになります。</P>
        </>
      );
    case "other-branch":
      return <P><Code>{repo}</Code> の本番のデプロイの記録は、{help.refs.map((r, i) => <span key={r}>{i > 0 && "・"}<Code>{r}</Code></span>)} から載せたものでした。dev・stg・main・production のどれにも当てはまらないため、本番のブランチとして扱えません。</P>;
    case "permission":
      return <P>GitHub App に、デプロイの記録を読む権限（Deployments の読み取り）がないため、<Code>{repo}</Code> の本番のブランチが分かりません。管理者が GitHub App の権限を追加して承認したあと、［読み直す］を押してください。</P>;
  }
}

export function ProdUnknownDialog({ repo, help, releaseBranch, reloading, onReload, onClose }: {
  repo: string;
  help: FlowProdHelp;
  /** 分からない間、本番として扱うブランチ（リポジトリの既定ブランチ） */
  releaseBranch: string;
  reloading: boolean;
  onReload: () => void;
  onClose: () => void;
}) {
  // KAIZEN202612-075 body の直下ではなく、このタブの出し先へ出す（別のタブへ移ったら、いっしょに隠れる）
  const modalRoot = useModalPortalTarget();
  const reloadable = RELOADABLE.has(help.kind);
  const title = help.kind === "workflow" ? "本番のブランチの設定のしかた"
    : reloadable ? "本番のブランチがまだ分かりません" : "本番のブランチを設定できません";
  return createPortal(
    <DialogShell title={title} onClose={onClose} zIndex={400} minHeight={0}
      footer={<>
        <BtnSecondary onClick={onClose}>閉じる</BtnSecondary>
        {reloadable && <PrimaryBtn onClick={onReload} loading={reloading}>読み直す</PrimaryBtn>}
      </>}>
      <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <Reason repo={repo} help={help} />
        <div style={{ background: "#F9FAFB", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "10px 12px" }}>
          <P size={12}>{reloadable ? "分かるまでの間は、" : "このリポジトリでは、"}リポジトリの既定ブランチ（<Code>{releaseBranch}</Code>）を本番として扱います。<Code>{releaseBranch}</Code> にマージしたチケットが、リリース済み（クローズ）に進みます。</P>
        </div>
      </div>
    </DialogShell>,
    modalRoot,
  );
}
