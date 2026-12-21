// 環境ごとに動いている場所（KAIZEN202612-050）のフロント側クライアント。
// 候補の計算と権限の判定はサーバー（api/_lib/envPlaces.ts・api/github/[resource].ts）で行う。
import { callGithub } from "@/app/lib/github";
import type { FlowState } from "@/app/lib/githubFlow";

export type Place = "vercel" | "aws" | "server" | "other";
export const PLACE_LABEL: Record<Place, string> = { vercel: "Vercel", aws: "AWS", server: "レンタルサーバー", other: "その他" };
export const PLACES = Object.keys(PLACE_LABEL) as Place[];
export const MEMO_MAX = 1000;

/**
 * place が null なら未設定。
 * by … auto は GitHub から読み取って自動でセットした、user は人が選んだ（未設定に戻した場合も含む）（KAIZEN202612-059）
 * reason … 自動でセットした根拠（画面にそのまま出す文）
 */
export interface EnvPlace { place: Place | null; memo: string; by?: "auto" | "user"; reason?: string; at?: string }
export type EnvPlaces = Record<string, EnvPlace>;

export interface InfraState extends Pick<FlowState, "repo" | "parents" | "prod" | "urls" | "envUrls"> {
  ready: true;
  places: EnvPlaces;
  /** まだ1度も選んでおらず、前からある Vercel の結びつけから「Vercel」としている */
  inherited: boolean;
  /** 自動でセットできなかった環境の候補と根拠（保存はされていない。画面には出さない） */
  hints: Record<string, { place: Place; reason: string }>;
  /** GitHub の権限が無くて、候補を調べられなかった */
  hintsDenied: boolean;
  vercel: (NonNullable<FlowState["vercel"]> & {
    projectId: string; projectName: string; connectionId: string; connectionName: string | null;
    /** 本番の環境で SQL を流す接続先と、選べるもの（「本番の DB」の印が付いたもの）。準備がまだなら null（KAIZEN202612-054） */
    sqlProd?: { targetId: string | null; targets: { id: string; name: string; registered: boolean; confirmed: boolean }[] } | null;
  }) | null;
  /** 同じリポジトリを使うほかのプロジェクト（オーナー・管理者のときだけ入る） */
  sharedWith: string[];
}

/** DB の準備（add_infra_places_KAIZEN202612-050.sql）がまだなら null */
export async function fetchInfra(projectId: string, repo: string): Promise<InfraState | null> {
  const r = await callGithub<InfraState | { ready: false }>("flow-places", { query: { projectId, repo } });
  return r.ready ? r : null;
}

/** 環境の場所とメモを保存する（オーナー・管理者だけ）。before … 画面で見ていた値（ほかの人の変更を消さないため） */
export function saveEnvPlace(p: { projectId: string; repo: string; branch: string; place: Place | null; memo: string; before: EnvPlace }) {
  return callGithub<{ places: EnvPlaces }>("flow-place", { body: p }).then(r => r.places);
}
