// Vercel 連携の設定（ENHA2-063-2）のフロント側クライアント。
// 保存したキーはサーバーにしか無く、応答にも入らない。権限の判定もサーバーでやり直す。
import { supabase } from "@/lib/supabase";

export type VercelState = "ok" | "expired" | "invalid";

export interface VercelRepo {
  repo: string; projects: string[];
  vercelProjectId: string | null; vercelProjectName: string | null;
}
export interface VercelStatus {
  /** false なら DB の準備がまだ */
  ready: boolean;
  connection?: { state: VercelState; teamName: string | null; expiresAt: string | null; connectedByName: string | null; connectedAt: string } | null;
  repos?: VercelRepo[];
}
export interface VercelProject { id: string; name: string; repo: string | null; productionBranch: string | null }
export interface VercelTeam { id: string | null; name: string | null }

/** つなぎ直してもらうときの、キーの状態の文 */
export const VERCEL_STATE_TEXT: Record<Exclude<VercelState, "ok">, string> = {
  expired: "Vercel のキーの期限が切れています。",
  invalid: "保存してある Vercel のキーが使えなくなっています。",
};

async function call<T>(action: string, orgId: string | null | undefined, body?: Record<string, unknown>): Promise<T> {
  const { data: { session } } = await supabase!.auth.getSession();
  if (!session?.access_token) throw new Error("ログインが必要です。");
  const res = await fetch(`/api/vercel/${action}${!body && orgId ? `?orgId=${encodeURIComponent(orgId)}` : ""}`, {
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
export const fetchVercelProjects = (orgId: Org) => call<{ projects: VercelProject[] }>("projects", orgId).then(r => r.projects);
/** チームが決まらなければ teams だけが返る（まだ保存していない） */
export const connectVercel = (orgId: Org, p: { token: string; expiresInDays: number | null; teamId?: string }) =>
  call<{ connected?: true; projects?: number; teams?: VercelTeam[] }>("connect", orgId, p);
/** vercelProjectId が空なら、結びつけを外す */
export const linkVercel = (orgId: Org, p: { repo: string; vercelProjectId: string }) =>
  call<{ vercelProjectId: string | null; vercelProjectName?: string }>("link", orgId, p);
export const disconnectVercel = (orgId: Org) => call<{ ok: true }>("disconnect", orgId, {});
