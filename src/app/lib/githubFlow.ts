// dev・stg・main・production のブランチの流れ（ENHA2-061）のフロント側クライアント。
// 計算はすべてサーバー（api/_lib/githubFlow.ts）で行い、ここは型と呼び出しだけを持つ。
import { callGithub } from "@/app/lib/github";

export type FlowKind = "dev" | "bundle" | "hotfix";

/** 本番のブランチが、GitHub のデプロイの記録から分からない理由 */
export type FlowProdHelp =
  | { kind: "workflow"; path: string; job: string; runsOn: string }
  | { kind: "not-deployed"; path: string; job: string }
  | { kind: "no-job"; paths: string[] }
  | { kind: "no-workflow" }
  | { kind: "other-branch"; refs: string[] }
  | { kind: "permission" };

/** 木の中の枝 */
export interface FlowBranchNode {
  type: "branch"; name: string; kind: FlowKind; at: string | null; pr: number | null; url: string | null;
  ticketIds: string[]; children: FlowBranchNode[];
}
export type FlowNode =
  | FlowBranchNode
  /** 親を丸ごと入れたもの（main → production など） */
  | { type: "whole"; name: string; at: string; pr: number; url: string; ticketIds: string[] }
  /** main・production に直接入れたもの */
  | { type: "direct"; name: string; at: string | null; pr: number | null; url: string | null; ticketIds: string[] };

export interface FlowTicketState {
  branch: string; kind: FlowKind; bundles: string[];
  /** 入っている親のブランチ（進む順） */
  in: string[];
  implemented: boolean;
  direct: { into: string; number: number; url: string; branch: string; deleted: boolean } | null;
}

/** 開いたまま・コンフリクトで止まっているPR */
export interface FlowStopped {
  number: number; url: string; source: string; target: string; head: string;
  state: "open" | "conflict"; pullDown: boolean; ticketIds: string[]; message: string | null;
}

export interface FlowState {
  ready: true;
  repo: string;
  /** リポジトリにある親のブランチ（dev・stg・main・production の順） */
  parents: string[];
  defaultBranch: string;
  /** 親が1本だけ（main だけ など）。今までと同じ流れで扱う */
  simple: boolean;
  prod: { branch: string | null; help: FlowProdHelp | null };
  /** リリースの判定に使うブランチ（本番のブランチ。分からなければ既定ブランチ） */
  releaseBranch: string;
  /** 親のブランチ → 確認先のURL */
  urls: Record<string, string>;
  layerB: boolean;
  /** キーはチケットの id */
  tickets: Record<string, FlowTicketState>;
  trees: Record<string, FlowNode[]>;
  pending: { name: string; ticketIds: string[] }[];
  bundles: { name: string; ticketIds: string[] }[];
  /** GitHub に今ある開発ブランチ */
  live: { name: string; ticketIds: string[] }[];
  pullDown: { name: string; into: string; number: number; url: string; ticketIds: string[]; missing: string[] }[];
  stopped: FlowStopped[];
  /** 件数が多く、まだ読み切れていない（続けて読むと残りが埋まる） */
  partial: boolean;
  changedAt: string | null;
}

/** その親のブランチに入ったら本番に入ったことになるか。本番が分からないときは既定ブランチを本番として扱う */
export function reachesProd(flow: Pick<FlowState, "parents" | "releaseBranch">, branch: string): boolean {
  const prod = flow.parents.indexOf(flow.releaseBranch);
  return branch === flow.releaseBranch || (prod >= 0 && flow.parents.indexOf(branch) >= prod);
}

/** AIで実装で選んだブランチと、そこで実装するチケットを記録する（GitHub には何も作らない） */
export function reserveFlowBranch(p: {
  projectId: string; repo: string; target: string; mode: "new" | "existing" | "hotfix"; name?: string; wbs: string[];
}) {
  return callGithub<{ ready: boolean }>("flow-reserve", { body: p });
}

/**
 * ブランチの流れの今の状態を、GitHub から読む。DB の準備（add_github_branch_flow.sql）がまだなら null。
 * light … コミットの比較をしない速い読み方／reload … 本番のブランチも決め直す
 */
export async function fetchFlowState(
  projectId: string, repo?: string | null, opts?: { light?: boolean; reload?: boolean },
): Promise<FlowState | null> {
  const r = await callGithub<FlowState | { ready: false }>("flow-state", {
    query: { projectId, repo: repo ?? undefined, light: opts?.light ? "1" : undefined, reload: opts?.reload ? "1" : undefined },
  });
  return r.ready ? r : null;
}
