// ============================================================
// KAIZEN202612-094 「受入待ち(環境名)」で選べる環境
//
// 選べる環境 … ブランチ管理に登録した環境（github_flow_repos.envs）＋ 固定の main・production。
//   環境の設定を保存していないリポジトリは、ブランチ管理と同じく dev・stg を環境として扱う。
//   ただし GitHub を読まずに決めるため、Dev Ticket の記録（マージ先・開発ブランチの入れ先）に出てくるものだけを入れる。
// 画面（src/app/lib/acceptEnv.ts）も同じ決め方をする。受入待ちのための設定画面は作らない（2026/12/26 の決定）
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";

/** 固定で選べる環境（ブランチ管理の FIXED_PARENTS と同じ） */
export const FIXED_ACCEPT_ENVS = ["main", "production"];
/** 環境の設定が無いリポジトリで、記録にあれば環境として扱うもの（ブランチ管理の DEFAULT_ENVS と同じ） */
const DEFAULT_ENVS = ["dev", "stg"];

/** プロジェクトで選べる「受入待ち」の環境（並び：ブランチ管理の環境 → main → production）。読めなければ main・production だけ */
export async function acceptEnvChoices(sb: SupabaseClient, projectId: string): Promise<string[]> {
  const names: string[] = [];
  const { data: repos, error } = await sb.from("github_flow_repos").select("repo, envs").eq("project_id", projectId)
    .order("repo", { ascending: true });
  if (!error) {
    let unset = false;
    for (const r of (repos ?? []) as any[]) {
      if (Array.isArray(r.envs)) for (const e of r.envs) { const n = String(e?.name ?? "").trim(); if (n) names.push(n); }
      else unset = true;
    }
    if (unset) {
      const [merges, branches] = await Promise.all([
        sb.from("github_flow_merges").select("target_branch").eq("project_id", projectId).in("target_branch", DEFAULT_ENVS).limit(50),
        sb.from("github_flow_branches").select("parent_branch").eq("project_id", projectId).in("parent_branch", DEFAULT_ENVS).limit(50),
      ]);
      const seen = new Set([
        ...((merges.data ?? []) as any[]).map(m => String(m.target_branch)),
        ...((branches.data ?? []) as any[]).map(b => String(b.parent_branch)),
      ]);
      names.push(...DEFAULT_ENVS.filter(n => seen.has(n)));
    }
  }
  const out: string[] = [];
  for (const n of [...names, ...FIXED_ACCEPT_ENVS]) if (!out.some(x => x.toLowerCase() === n.toLowerCase())) out.push(n);
  return out;
}

/** 送られた環境の名前を、選べる環境の綴りにそろえる。無ければ null（大文字・小文字は区別しない） */
export function matchAcceptEnv(choices: string[], raw: string): string | null {
  const v = raw.trim().toLowerCase();
  return choices.find(c => c.toLowerCase() === v) ?? null;
}

/**
 * 「受入待ち」を表す status の文字か。環境の名前が付いていれば env に入れる。
 *   受入待ち(dev)・受入待ち（dev）・受入待ち (dev) … env = "dev"
 *   受入待ち・動作確認待ち（KAIZEN202612-093 の古い手順書）・verifying … env = null
 * 当てはまらなければ null
 */
export function parseAcceptStatus(raw: string): { env: string | null } | null {
  const s = raw.trim();
  const m = s.match(/^受入待ち\s*[(（]\s*([^()（）]*?)\s*[)）]$/);
  if (m) return { env: m[1] || null };
  if (/^受入待ち$/.test(s) || /^動作確認待ち$/.test(s) || /^verifying$/i.test(s)) return { env: null };
  return null;
}

/** 画面・API に出す名前。「受入待ち(dev)」。環境が空なら「受入待ち」 */
export function acceptStatusLabel(env: string | null | undefined): string {
  return env ? `受入待ち(${env})` : "受入待ち";
}
