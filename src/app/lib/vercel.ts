// Vercel 連携の設定（ENHA2-063-2）のフロント側クライアント。
// 保存したキーはサーバーにしか無く、応答にも入らない。権限の判定もサーバーでやり直す。
import { supabase } from "@/lib/supabase";

export type VercelState = "ok" | "expired" | "invalid";

export interface VercelRepo {
  repo: string; projects: string[];
  vercelProjectId: string | null; vercelProjectName: string | null;
  connectionId?: string | null;
}
/** 接続を使っている所。projects が空なら、どのプロジェクトにも登録されていないリポジトリ */
export interface VercelUsage { repo: string; projects: string[]; vercelProjectName: string }
/** 組織の Vercel の接続（KAIZEN202612-050 で複数持てるようになった） */
export interface VercelConnection {
  /** 接続を複数持てるようにする SQL を当てる前は空 */
  id: string; name: string | null;
  state: VercelState; teamName: string | null; expiresAt: string | null; connectedByName: string | null; connectedAt: string;
  usedBy: VercelUsage[];
}
export interface VercelStatus {
  /** false なら DB の準備がまだ */
  ready: boolean;
  connections?: VercelConnection[];
  /** 接続が1つだけの形の画面（VercelSetting）が使う */
  connection?: VercelConnection | null;
  repos?: VercelRepo[];
}
export interface VercelProject { id: string; name: string; repo: string | null; productionBranch: string | null }
export interface VercelTeam { id: string | null; name: string | null }

/** つなぎ直してもらうときの、キーの状態の文 */
export const VERCEL_STATE_TEXT: Record<Exclude<VercelState, "ok">, string> = {
  expired: "Vercel のキーの期限が切れています。",
  invalid: "保存してある Vercel のキーが使えなくなっています。",
};

async function call<T>(action: string, orgId: string | null | undefined, body?: Record<string, unknown>, query?: Record<string, string>): Promise<T> {
  const { data: { session } } = await supabase!.auth.getSession();
  if (!session?.access_token) throw new Error("ログインが必要です。");
  const params = new URLSearchParams({ ...(!body && orgId ? { orgId } : {}), ...query }).toString();
  const res = await fetch(`/api/vercel/${action}${params ? `?${params}` : ""}`, {
    method: body ? "POST" : "GET",
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${session.access_token}` },
    body: body ? JSON.stringify({ ...body, orgId: orgId ?? undefined }) : undefined,
  });
  const json = await res.json().catch(() => null) as any;
  if (!res.ok) throw new Error(json?.error ?? "処理に失敗しました。時間をおいて、もう一度お試しください。");
  return json as T;
}

type Org = string | null | undefined;
export const fetchVercelStatus = (orgId: Org) => call<VercelStatus>("status", orgId);
export const fetchVercelProjects = (orgId: Org, connectionId?: string) =>
  call<{ projects: VercelProject[] }>("projects", orgId, undefined, connectionId ? { connectionId } : undefined).then(r => r.projects);
/**
 * キーを確かめて保存する。チームが決まらなければ teams だけが返る（まだ保存していない）。
 * connectionId … キーを入れ替える接続／name … 新しい接続に付ける名前（空ならチームの名前）
 */
export const connectVercel = (orgId: Org, p: { token: string; expiresInDays: number | null; teamId?: string; connectionId?: string; name?: string }) =>
  call<{ connected?: true; projects?: number; teams?: VercelTeam[]; connectionId?: string }>("connect", orgId, p);
export const renameVercel = (orgId: Org, p: { connectionId: string; name: string }) => call<{ name: string }>("rename", orgId, p);
/** vercelProjectId が空なら、結びつけを外す */
export const linkVercel = (orgId: Org, p: { repo: string; vercelProjectId: string; connectionId?: string }) =>
  call<{ vercelProjectId: string | null; vercelProjectName?: string }>("link", orgId, p);
/** Vercel のログインを求める保護（Vercel Authentication）の今の状態（KAIZEN202612-087） */
export interface VercelProtection {
  /** 保護がかかっているか（dev・stg などの URL を開くと、Vercel のログインを求められる） */
  sso: boolean;
  /** かかっている範囲（Vercel の deploymentType）。かかっていなければ null */
  deploymentType: string | null;
  /** パスワードでの保護がかかっているか（このチェックでは触らない） */
  password: boolean;
}
/** チェックを外したときに戻す範囲。Standard Protection（本番のドメイン以外を保護） */
export const STANDARD_PROTECTION = "all_except_custom_domains";
/** 保護の今の状態を、Vercel から読む */
export const fetchVercelProtection = (orgId: Org, repo: string) =>
  call<{ protection: VercelProtection }>("protection", orgId, undefined, { repo }).then(r => r.protection);
/** open が true なら保護を外す。false なら Standard Protection に戻す。変わったあとの状態が返る */
export const setVercelProtection = (orgId: Org, p: { repo: string; open: boolean }) =>
  call<{ protection: VercelProtection }>("protect", orgId, p).then(r => r.protection);
/** 接続を外す。使っている所があれば、消さずに理由が返る */
export const disconnectVercel = (orgId: Org, connectionId?: string) => call<{ ok: true }>("disconnect", orgId, connectionId ? { connectionId } : {});
