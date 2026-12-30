// AIで実装のモーダルの「入れ先」と「開発ブランチ」の選択（ENHA2-061-3）。
//
//   環境（dev・stg など） … 新しい開発ブランチを作る（既定ブランチから）／既にある開発ブランチに入れる
//   main・production      … 一時的なブランチ hotfix/〈番号〉 を作り、PRでマージしたら消す（子ブランチは残さない）
//
// 親のブランチが1本だけ（main だけ など）のリポジトリでは、入れ先はその1本だけで、手順書も今までと同じ。
// 選んだ組み合わせは、手順をコピーするときに reserve で記録する（番号の無いブランチ名でもチケットが分かるように）。
import { useCallback, useEffect, useRef, useState } from "react";
import { RefreshCw } from "lucide-react";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { branchNameError } from "@/app/components/github/CreateBranchDialog";
import { fetchFlowState, reachesProd, renameInFlow, reserveFlowBranch, type FlowState } from "@/app/lib/githubFlow";
import { hotfixBranchOf, type ImplementFlow } from "@/app/lib/apiImplementPrompt";
import { submitOnEnter } from "@/app/lib/submitKey";
import { HelpPopover } from "@/app/components/shared/HelpPopover";
import { C, LoadingField, MONO, SmallBtn, radioLabel, useFieldHeight } from "./parts";
import { BranchRenameButton, type BranchRenamed } from "./BranchRenameButton";

interface Choice { name: string; label: string }

/**
 * 入れ先 parent を選んだときに選べる、既にある開発ブランチ。
 * 中のチケットがすべて main（flow.base）に入ったものは、終わったブランチなので出さない（KAIZEN202612-053）。
 * main にマージ済み・マージ中（main への PR が開いている）のブランチも出さない。チケットの記録が無いブランチも同じ（KAIZEN202612-074）。
 * flow.live は名前の重なりの確認とブランチ管理でも使うので、そちらからは除かない
 */
function existingChoices(flow: FlowState, parent: string): Choice[] {
  const finished = (ids: string[]) => ids.length > 0 && ids.every(id => flow.tickets[id]?.in.includes(flow.base));
  const live = new Map(flow.live.filter(b => !finished(b.ticketIds) && !flow.baseMerge?.[b.name]).map(b => [b.name, b.ticketIds.length]));
  const out = new Map<string, string>();
  const add = (name: string, note: string) => {
    if (live.has(name) && !out.has(name)) out.set(name, `${name}（${live.get(name)}件${note}）`);
  };
  for (const n of flow.trees[parent] ?? []) {
    if (n.type !== "branch") continue;
    if (n.kind === "dev") add(n.name, "");
    if (n.kind === "bundle") for (const k of n.children) add(k.name, `・${n.name} の中`);
  }
  for (const b of flow.pending) add(b.name, `・まだ ${parent} に入っていない`);
  return Array.from(out, ([name, label]) => ({ name, label }));
}

export function useFlowTarget({ projectId, repo, wbsList, initialTarget = "" }: {
  projectId: string; repo: string | null; wbsList: string[];
  /** 最初に選んでおく入れ先（ブランチ管理からドラッグして開いたとき） */
  initialTarget?: string;
}) {
  const [flow, setFlow] = useState<FlowState | null>(null);
  const [loading, setLoading] = useState(!!repo);
  const [error, setError] = useState<string | null>(null);
  const [parentSel, setParentSel] = useState(initialTarget);
  const [mode, setMode] = useState<"new" | "existing">("new");
  const [name, setName] = useState("");
  const [existingSel, setExistingSel] = useState("");
  const turn = useRef(0);

  const load = useCallback(async () => {
    const mine = ++turn.current;
    if (!projectId || !repo) { setFlow(null); setError(null); setLoading(false); return; }
    setLoading(true);
    setError(null);
    try {
      const next = await fetchFlowState(projectId, repo, { light: true });
      if (mine === turn.current) setFlow(next);
    } catch (e) {
      if (mine === turn.current) { setFlow(null); setError((e as Error)?.message ?? "読み込めませんでした"); }
    } finally {
      if (mine === turn.current) setLoading(false);
    }
  }, [projectId, repo]);

  // リポジトリを選び直したら、前のリポジトリの入れ先を残さない
  useEffect(() => { setFlow(null); setParentSel(initialTarget); setExistingSel(""); void load(); return () => { turn.current++; }; }, [load, initialTarget]);

  const parents = flow?.parents ?? [];
  const multi = !!flow && !flow.simple;
  const parent = parents.includes(parentSel) ? parentSel : (parents[0] ?? "");
  const direct = !!flow && !flow.envs.includes(parent);
  const choices = flow && multi && !direct ? existingChoices(flow, parent) : [];
  const existing = choices.some(x => x.name === existingSel) ? existingSel : (choices[0]?.name ?? "");
  const newName = name.trim().replace(/^refs\/heads\//, "");
  const taken = !!flow && !!newName && (parents.includes(newName) || flow.live.some(b => b.name === newName) || flow.bundles.some(b => b.name === newName));
  const nameError = !newName ? "新しい開発ブランチの名前を入れてください。"
    : taken ? (choices.some(x => x.name === newName)
      ? "このブランチは既にあります。別の名前にするか、「既にある開発ブランチに入れる」から選んでください。"
      : "このブランチは既にあります。別の名前にしてください。")
      : branchNameError(newName);

  /** 手順書へ渡す入れ先。親が1本だけのリポジトリでは渡さない（今までと同じ手順） */
  const promptFlow: ImplementFlow | null = flow && multi ? {
    target: parent, hotfix: direct, create: !direct && mode === "new",
    branch: direct ? null : mode === "new" ? newName : existing,
    isProd: reachesProd(flow, parent), prodBranch: flow.releaseBranch, defaultBranch: flow.defaultBranch,
  } : null;

  /** 手順をコピーできない理由。「ブランチ作成」を選んでいるときだけ見る */
  const problem: string | null = loading ? "ブランチを読み込んでいます"
    : !multi || direct ? null
      : mode === "new" ? nameError
        : existing ? null : "既にある開発ブランチがありません。「新しい開発ブランチを作る」を選んでください。";

  /** 選んだブランチとチケットを記録する。記録できなければ例外 */
  const reserve = async () => {
    if (!promptFlow || !repo) return;
    await reserveFlowBranch({
      projectId, repo, target: parent, wbs: wbsList,
      mode: promptFlow.hotfix ? "hotfix" : promptFlow.create ? "new" : "existing", name: promptFlow.branch ?? undefined,
    });
  };

  /**
   * ブランチの名前を変えたあと（KAIZEN202612-112）。読み直さずに、プルダウンとコピーする手順書のブランチ名を新しい名前にし、裏で読み直す
   */
  const renamed = (r: BranchRenamed) => {
    setFlow(prev => prev && renameInFlow(prev, r.from, r.name));
    setExistingSel(v => (v === r.from || existing === r.from ? r.name : v));
    setParentSel(v => (v === r.from ? r.name : v));
    void load();
  };

  return {
    flow, loading, error, load, multi, parents, parent, direct, choices, existing, mode, name, nameError: name.trim() ? nameError : null,
    setParent: setParentSel, setMode, setName, setExisting: setExistingSel, promptFlow, problem, reserve, wbsList, repo, projectId, renamed,
  };
}

export type FlowTargetState = ReturnType<typeof useFlowTarget>;

const codeStyle = { fontFamily: MONO, fontWeight: 700, color: C.green } as const;
const heading = { fontSize: 11, fontWeight: 700, color: "#4B4640", marginBottom: 5 } as const;
const hint = { fontSize: 10.5, color: "#9E9690", lineHeight: 1.6 } as const;
/** 初めて読み込むときのスケルトンの高さ（入れ先と開発ブランチを選ぶ形の高さ） */
const FLOW_FIELD_HEIGHT = 219;

/**
 * 「ブランチ作成」の下に出す欄。
 * compact … 「AIで実装」のモーダルの右の列に出すとき。説明の文は「？」に移し、選ぶものだけを並べる（KAIZEN202612-065）
 */
export function FlowTargetField({ s, compact = false }: { s: FlowTargetState; compact?: boolean }) {
  if (compact) return <CompactFlowTargetField s={s} />;
  return <FullFlowTargetField s={s} />;
}

/** 説明の文を「？」に移した形。見出しと入れ先・開発ブランチの欄だけを並べる（KAIZEN202612-065） */
function CompactFlowTargetField({ s }: { s: FlowTargetState }) {
  const box = useFieldHeight(s.repo ? `flow-target-compact|${s.repo}` : null, !!s.flow && !!s.parent);
  if (s.loading && !s.flow) return <LoadingField label="ブランチを読み込んでいます" height={box.height(118)} />;
  if (s.error) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 11.5, color: C.amber, lineHeight: 1.6 }}>
        <span>入れ先のブランチを読み込めませんでした</span>
        <HelpPopover title="入れ先のブランチを読み込めませんでした">
          <p>{s.error}</p>
          <p style={{ marginTop: 6 }}>このままコピーすると、既定ブランチから作って既定ブランチへ入れる手順になります。</p>
        </HelpPopover>
        <SmallBtn onClick={() => void s.load()}><RefreshCw style={{ width: 11, height: 11 }} />読み直す</SmallBtn>
      </div>
    );
  }
  if (!s.flow || !s.parent) return null;
  const { flow, parent, wbsList } = s;
  const many = wbsList.length > 1;
  const rowHead = { ...heading, display: "flex", alignItems: "center", gap: 4 } as const;

  return (
    <div data-flow-target="" ref={box.ref}>
      <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
        <p style={{ ...rowHead, marginBottom: 0, flexShrink: 0, width: 92, whiteSpace: "nowrap" }}>
          入れ先
          <HelpPopover title="入れ先">
            {!s.multi ? (
              <p><code style={{ fontFamily: MONO }}>{parent}</code> の最新から、チケット番号入りのブランチを作り、{parent} へ入れます。</p>
            ) : s.direct ? (
              <>
                <p>
                  <code style={{ fontFamily: MONO }}>{many ? "hotfix/〈チケット番号〉" : hotfixBranchOf(wbsList[0] ?? "")}</code>
                  {many ? `（${wbsList.length} 件それぞれに1本ずつ）` : ""} を {parent} の最新から一時的に作って実装し、PR で {parent} にマージしたあと消します。
                </p>
                <p style={{ marginTop: 6 }}>{parent} には子ブランチを作りません。PR は残るので、あとから変更を追えます。</p>
              </>
            ) : (
              <p>入れ先を選び、そこへ入れるためのブランチを作ります（既にある開発ブランチに入れることもできます）。</p>
            )}
          </HelpPopover>
        </p>
        <div style={{ flex: 1, minWidth: 0, maxWidth: 280 }}>
          <CustomSelect value={parent} onChange={s.setParent}
            options={s.parents.map(b => ({ value: b, label: b === flow.prod.branch ? `${b}（本番）` : b }))} />
        </div>
      </div>

      {s.multi && s.direct && (
        <p style={{ fontSize: 11.5, color: C.text, lineHeight: 1.6, marginTop: 8 }}>
          ブランチ：<code style={codeStyle}>{many ? "hotfix/〈チケット番号〉" : hotfixBranchOf(wbsList[0] ?? "")}</code>（一時的に作り、マージしたら消します）
        </p>
      )}

      {s.multi && !s.direct && (
        <div style={{ marginTop: 8 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <p style={{ ...rowHead, marginBottom: 0, flexShrink: 0, width: 92, whiteSpace: "nowrap" }}>
              開発ブランチ
              <HelpPopover title="開発ブランチ">
                <p>新しく作るときは、{flow.defaultBranch} の最新から作ります。</p>
                <p style={{ marginTop: 6 }}>
                  {many ? `選んだ ${wbsList.length} 件を、この開発ブランチで実装します。` : "このチケットを、この開発ブランチで実装します。"}
                  開発ブランチは機能ごとに1本で、中に複数のチケットを入れられます。
                </p>
              </HelpPopover>
            </p>
            <label style={radioLabel}>
              <input type="radio" checked={s.mode === "new"} onChange={() => s.setMode("new")} style={{ accentColor: C.green }} />
              新しく作る
            </label>
            <label style={radioLabel}>
              <input type="radio" checked={s.mode === "existing"} onChange={() => s.setMode("existing")} style={{ accentColor: C.green }} />
              既にあるブランチに入れる
            </label>
          </div>
          {/* 新しく作る／既にある、のどちらでも同じ高さの1行にする（切り替えで下の欄が動かないように） */}
          <div style={{ marginTop: 6, marginLeft: 102, maxWidth: s.mode === "existing" && s.flow?.rename?.branches ? 400 : 300 }}>
            {s.mode === "new" ? (
              <input value={s.name} onChange={e => s.setName(e.target.value)} placeholder="例：feature/mypage-renewal" aria-label="新しい開発ブランチの名前"
                onKeyDown={submitOnEnter<HTMLInputElement>(() => (document.activeElement as HTMLElement | null)?.blur())}
                style={{ width: "100%", height: 38, fontSize: 12.5, fontFamily: MONO, padding: "0 10px", borderRadius: 8, border: `1px solid ${s.nameError ? C.red : "rgba(26,23,20,0.15)"}`, background: "#FFFFFF", color: C.text }} />
            ) : (
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <div style={{ flex: 1, minWidth: 0 }}>
                  <CustomSelect value={s.existing} onChange={s.setExisting} placeholder="開発ブランチがありません"
                    options={s.choices.map(x => ({ value: x.name, label: x.label }))} />
                </div>
                <RenameExisting s={s} />
              </div>
            )}
            {s.mode === "new" && s.nameError && <p style={{ fontSize: 10.5, color: C.red, marginTop: 3, lineHeight: 1.5 }}>{s.nameError}</p>}
          </div>
        </div>
      )}
    </div>
  );
}

/** 今までの形（API連携のタブの中など、1列で出すとき） */
function FullFlowTargetField({ s }: { s: FlowTargetState }) {
  // 読み込み中は、前に読み終わったときと同じ高さのスケルトンで場所を取る（KAIZEN202612-065）
  const box = useFieldHeight(s.repo ? `flow-target|${s.repo}` : null, !!s.flow && !!s.parent);
  if (s.loading && !s.flow) return <LoadingField label="ブランチを読み込んでいます" height={box.height(FLOW_FIELD_HEIGHT)} />;
  if (s.error) {
    return (
      <div style={{ fontSize: 11, color: C.amber, lineHeight: 1.7 }}>
        <p>入れ先のブランチを読み込めませんでした（{s.error}）。このままコピーすると、既定ブランチから作って既定ブランチへ入れる手順になります。</p>
        <div style={{ marginTop: 5 }}><SmallBtn onClick={() => void s.load()}><RefreshCw style={{ width: 11, height: 11 }} />読み直す</SmallBtn></div>
      </div>
    );
  }
  if (!s.flow || !s.parent) return null;
  const { flow, parent, wbsList } = s;
  const many = wbsList.length > 1;

  return (
    <div data-flow-target="" ref={box.ref}>
      <p style={heading}>入れ先</p>
      <div style={{ maxWidth: 280 }}>
        <CustomSelect value={parent} onChange={s.setParent}
          options={s.parents.map(b => ({ value: b, label: b === flow.prod.branch ? `${b}（本番）` : b }))} />
      </div>

      {!s.multi ? (
        <p style={{ ...hint, marginTop: 5 }}>
          <code style={{ fontFamily: MONO }}>{parent}</code> の最新から、チケット番号入りのブランチを作り、{parent} へ入れます。
        </p>
      ) : s.direct ? (
        <div style={{ marginTop: 10 }}>
          <p style={heading}>ブランチ</p>
          <p style={{ fontSize: 11.5, color: C.text, lineHeight: 1.75 }}>
            <code style={codeStyle}>{many ? "hotfix/〈チケット番号〉" : hotfixBranchOf(wbsList[0] ?? "")}</code>
            {many ? `（${wbsList.length} 件それぞれに1本ずつ）` : ""} を <code style={{ fontFamily: MONO }}>{parent}</code> の最新から一時的に作って実装し、
            PR で {parent} にマージしたあと消します。
          </p>
          <p style={{ ...hint, marginTop: 2 }}>{parent} には子ブランチを作りません。PR は残るので、あとから変更を追えます。</p>
        </div>
      ) : (
        <div style={{ marginTop: 10 }}>
          <p style={heading}>開発ブランチ</p>
          <label style={{ ...radioLabel, display: "flex", width: "fit-content" }}>
            <input type="radio" checked={s.mode === "new"} onChange={() => s.setMode("new")} style={{ accentColor: C.green }} />
            新しい開発ブランチを作る
          </label>
          {s.mode === "new" && (
            <div style={{ margin: "6px 0 10px 20px" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <input value={s.name} onChange={e => s.setName(e.target.value)} placeholder="例：feature/mypage-renewal" aria-label="新しい開発ブランチの名前"
                  onKeyDown={submitOnEnter<HTMLInputElement>(() => (document.activeElement as HTMLElement | null)?.blur())}
                  style={{ width: 260, maxWidth: "100%", fontSize: 12.5, fontFamily: MONO, padding: "8px 10px", borderRadius: 8, border: `1px solid ${s.nameError ? C.red : "rgba(26,23,20,0.15)"}`, background: "#FFFFFF", color: C.text }} />
                <span style={hint}>（{flow.defaultBranch} の最新から作ります）</span>
              </div>
              {s.nameError && <p style={{ fontSize: 10.5, color: C.red, marginTop: 4, lineHeight: 1.6 }}>{s.nameError}</p>}
            </div>
          )}
          <label style={{ ...radioLabel, display: "flex", width: "fit-content", marginTop: 6 }}>
            <input type="radio" checked={s.mode === "existing"} onChange={() => s.setMode("existing")} style={{ accentColor: C.green }} />
            既にある開発ブランチに入れる
          </label>
          {s.mode === "existing" && (
            <div style={{ margin: "6px 0 0 20px", maxWidth: 460, display: "flex", alignItems: "center", gap: 6 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <CustomSelect value={s.existing} onChange={s.setExisting} placeholder="開発ブランチがありません"
                  options={s.choices.map(x => ({ value: x.name, label: x.label }))} />
              </div>
              <RenameExisting s={s} />
            </div>
          )}
          <p style={{ ...hint, marginTop: 8 }}>
            {many ? `選んだ ${wbsList.length} 件を、この開発ブランチで実装します。` : "このチケットを、この開発ブランチで実装します。"}
            開発ブランチは機能ごとに1本で、中に複数のチケットを入れられます。
          </p>
        </div>
      )}
    </div>
  );
}

/**
 * 「既にあるブランチに入れる」のプルダウンの右の「名前を変える」。ブランチを作れる人にだけ出す（KAIZEN202612-112）。
 * 次の環境にマージしたあとのブランチは、押せない形で出す（KAIZEN202612-116）
 */
function RenameExisting({ s }: { s: FlowTargetState }) {
  if (!s.flow?.rename?.branches || !s.existing || !s.repo) return null;
  return (
    <span style={{ flexShrink: 0, display: "inline-flex" }}>
      <BranchRenameButton key={s.existing} projectId={s.projectId} repo={s.repo} branch={s.existing}
        locked={!!s.flow.rename.locked?.includes(s.existing)} onRenamed={s.renamed} />
    </span>
  );
}

/** 「マージ」の段に出す、どこへ入るかの説明 */
export function FlowMergeNote({ s }: { s: FlowTargetState }) {
  const f = s.promptFlow;
  // 入れ先を読み込んでいる間は、読み終わったあとの1行と同じ高さの帯で場所を取る（KAIZEN202612-065）
  if (!f) return s.loading && !s.flow ? <div className="skeleton-shimmer" style={{ width: "55%", height: 10, borderRadius: 5, margin: "4px 0" }} /> : null;
  const into = <code style={{ fontFamily: MONO }}>{f.target}</code>;
  return (
    <p style={{ fontSize: 11, color: "#9E9690", lineHeight: 1.65 }}>
      {f.hotfix
        ? <>入れ先の {into} にマージして、一時的なブランチ（{s.wbsList.length > 1 ? "hotfix/〈チケット番号〉" : hotfixBranchOf(s.wbsList[0] ?? "")}）を消します</>
        : <>開発ブランチ <code style={{ fontFamily: MONO }}>{f.branch || "（未入力）"}</code> を、入れ先の {into} にマージします（PR は1つ）</>}
    </p>
  );
}

/** 「最後に進めるステータス」の下に出す、本番に入るかどうかの説明 */
export function FlowFinalNote({ s, merge }: { s: FlowTargetState; merge: boolean }) {
  const f = s.promptFlow;
  if (!f || !merge || !s.flow) return null;
  return (
    <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 3, lineHeight: 1.6 }}>
      {f.isProd
        ? s.flow.layerB
          ? `入れ先が本番（${f.target}）なので、マージしたらリリース待ちになり、本番への反映を確認できたらクローズになります。`
          : `入れ先が本番（${f.target}）なので、マージしたらクローズに進みます。`
        : `入れ先が ${f.target} なので、マージするとステータスが「実装完了 (${f.target})」になります（クローズにはしません）。`}
    </p>
  );
}
