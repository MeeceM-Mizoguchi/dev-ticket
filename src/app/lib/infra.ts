// 環境ごとに動いている場所（KAIZEN202612-050）のフロント側クライアント。
// 候補の計算と権限の判定はサーバー（api/_lib/envPlaces.ts・api/github/[resource].ts）で行う。
import { callGithub } from "@/app/lib/github";
import type { DbKind, FlowState } from "@/app/lib/githubFlow";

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
  /** インフラの「データベース」（KAIZEN202612-060）。Vercel に接続していなくても入る。DB の準備がまだなら null */
  db?: InfraDb | null;
  /** 結びつけが無いリポジトリで、GitHub のデプロイの記録から Vercel のプロジェクトを探した結果（KAIZEN202612-068）。探さなかったときは null */
  vercelAuto?: VercelAuto | null;
}

/**
 * linked … 自動で結びつけて保存した／many … 読める接続が2つ以上（candidates から選ぶ）
 * none … どの接続でも読めない／mismatch … 読めたが、その Vercel のプロジェクトはこのリポジトリにつながっていない
 */
export interface VercelAuto {
  state: "linked" | "many" | "none" | "mismatch";
  /** 根拠の文（「GitHub のデプロイの記録から自動でセットしました（日付）」） */
  basis: string;
  teamName: string | null; projectName: string | null;
  candidates: { connectionId: string; projectName: string }[];
}

/** 登録した接続先。接続文字列は入らない */
export interface InfraDbTarget {
  id: string; name: string; kind: DbKind | null; isProduction: boolean;
  /** Vercel の環境変数を登録してあるか（無ければ、Vercel の「つなぐ DB」には選べない） */
  hasVars: boolean;
  /** SQL を流すための接続文字列を登録してあるか／どの SQL まで実行済みかを確かめたか */
  registered: boolean; confirmed: boolean; checkedAt: string | null; checkedBy: string | null;
  usedBy: string[]; sqlUsedBy: string[];
  /** 中継役を通す接続先（KAIZEN202612-061）。ready … 中継役の URL まで登録した。直接つなぐなら null */
  relay?: { step: number; ready: boolean } | null;
}
/**
 * 環境ごとの設定。targetId … SQL を流す接続先（選んでいなければ null）／auto … マージのときに SQL を自動で流す（前からの設定のままなら null）。
 * viaVercel … Vercel で「つなぐ DB」を選んでいるので、そちらに流す（targetId より優先）
 */
export interface InfraDbEnv {
  targetId: string | null; auto: boolean | null; saved: boolean;
  viaVercel: { targetId: string | null; name: string | null; state: string; stale: boolean } | null;
}
export interface InfraDb { folder: string; targets: InfraDbTarget[]; envs: Record<string, InfraDbEnv> }

/** DB の準備（add_infra_places_KAIZEN202612-050.sql）がまだなら null */
export async function fetchInfra(projectId: string, repo: string): Promise<InfraState | null> {
  const r = await callGithub<InfraState | { ready: false }>("flow-places", { query: { projectId, repo } });
  return r.ready ? r : null;
}

/** 環境の場所とメモを保存する（オーナー・管理者だけ）。before … 画面で見ていた値（ほかの人の変更を消さないため） */
export function saveEnvPlace(p: { projectId: string; repo: string; branch: string; place: Place | null; memo: string; before: EnvPlace }) {
  return callGithub<{ places: EnvPlaces }>("flow-place", { body: p }).then(r => r.places);
}
