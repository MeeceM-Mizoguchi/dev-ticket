// ============================================================
// KAIZEN202612-094 「受入待ち(環境名)」で選べる環境（api/_lib/acceptEnv.ts と同じ決め方）
//
// 選べる環境 … ブランチ管理に登録した環境（github_flow_repos.envs）＋ 固定の main・production。
//   環境の設定を保存していないリポジトリは、ブランチ管理と同じく dev・stg を環境として扱う
//   （GitHub を読まずに決めるため、Dev Ticket の記録に出てくるものだけ）。
// 受入待ちのための設定画面は作らない（2026/12/26 の決定）
// ============================================================
import { supabase, isSupabaseEnabled } from "@/lib/supabase";

export const FIXED_ACCEPT_ENVS = ["main", "production"];
const DEFAULT_ENVS = ["dev", "stg"];

/** 画面に出す名前。「受入待ち(dev)」。環境が空なら「受入待ち」 */
/**
 * 受入待ちの OK ボタンの名前（KAIZEN202612-095）。クローズの条件に書いた確認の種類に合わせる。
 * 例：「本番でテストする」→ テストOK／「検証環境で動作確認する」→ 動作確認OK／書いていない・ほか → 受入OK
 * 確認の種類のプロジェクトごとの設定は作らない（2026/12/26 の決定）
 */
export function acceptOkLabel(closeCondition: string | null | undefined): string {
  const s = String(closeCondition ?? "");
  if (/受入|受け入れ|UAT/i.test(s)) return "受入OK";
  if (/テスト|試験/.test(s)) return "テストOK";
  if (/動作確認|確認/.test(s)) return "動作確認OK";
  return "受入OK";
}

export function acceptStatusLabel(env: string | null | undefined): string {
  return env ? `受入待ち(${env})` : "受入待ち";
}

/** プロジェクトで選べる「受入待ち」の環境（並び：ブランチ管理の環境 → main → production）。読めなければ main・production だけ */
export async function loadAcceptEnvChoices(projectId: string | undefined): Promise<string[]> {
  const names: string[] = [];
  if (isSupabaseEnabled && projectId) {
    const { data: repos, error } = await supabase!.from("github_flow_repos").select("repo, envs").eq("project_id", projectId)
      .order("repo", { ascending: true });
    if (!error) {
      let unset = false;
      for (const r of (repos ?? []) as any[]) {
        if (Array.isArray(r.envs)) for (const e of r.envs) { const n = String(e?.name ?? "").trim(); if (n) names.push(n); }
        else unset = true;
      }
      if (unset) {
        const [merges, branches] = await Promise.all([
          supabase!.from("github_flow_merges").select("target_branch").eq("project_id", projectId).in("target_branch", DEFAULT_ENVS).limit(50),
          supabase!.from("github_flow_branches").select("parent_branch").eq("project_id", projectId).in("parent_branch", DEFAULT_ENVS).limit(50),
        ]);
        const seen = new Set([
          ...((merges.data ?? []) as any[]).map(m => String(m.target_branch)),
          ...((branches.data ?? []) as any[]).map(b => String(b.parent_branch)),
        ]);
        names.push(...DEFAULT_ENVS.filter(n => seen.has(n)));
      }
    }
  }
  const out: string[] = [];
  for (const n of [...names, ...FIXED_ACCEPT_ENVS]) if (!out.some(x => x.toLowerCase() === n.toLowerCase())) out.push(n);
  return out;
}
