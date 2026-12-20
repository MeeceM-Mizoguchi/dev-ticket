// ============================================================
// 環境（ブランチ管理の親のブランチ）ごとの、動いている場所とメモ（KAIZEN202612-050）。
//
// 保存先は github_flow_repos.env_places（supabase/add_infra_places_KAIZEN202612-050.sql）。
// 列が無いあいだは null を返し、呼び出し側は今までどおりに動く。
// 場所は人が選んで保存する。GitHub から読み取った候補（guessPlaces）は、画面に出すだけで保存しない。
// ============================================================
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseJobs, type FlowGh } from "./githubFlow.js";
import type { VercelLink } from "./vercel.js";

export const PLACES = ["vercel", "aws", "server", "other"] as const;
export type Place = typeof PLACES[number];
export const PLACE_LABEL: Record<Place, string> = { vercel: "Vercel", aws: "AWS", server: "レンタルサーバー", other: "その他" };
export const MEMO_MAX = 1000;

/** 場所を選んでいない環境は place が null */
export interface EnvPlace { place: Place | null; memo: string }
export type EnvPlaces = Record<string, EnvPlace>;

export const isPlace = (v: unknown): v is Place => (PLACES as readonly unknown[]).includes(v);

/** saved が null … まだ1度も設定していない */
export interface SavedPlaces { saved: EnvPlaces | null }

/** 保存してある場所とメモ。列がまだ無い・読めないときは null */
export async function loadEnvPlaces(sb: SupabaseClient, projectId: string, repo: string): Promise<SavedPlaces | null> {
  const { data, error } = await sb.from("github_flow_repos").select("env_places")
    .eq("project_id", projectId).eq("repo", repo).maybeSingle();
  if (error) {
    if (!["42703", "42P01", "PGRST205"].includes(String(error.code))) console.error("[env places]", error.message);
    return null;
  }
  const raw = (data as any)?.env_places;
  if (!raw || typeof raw !== "object") return { saved: null };
  return {
    saved: Object.fromEntries(Object.entries(raw as Record<string, any>).map(([b, v]) =>
      [b, { place: isPlace(v?.place) ? v.place : null, memo: String(v?.memo ?? "") }])),
  };
}

/** 環境の場所。1度も設定していないリポジトリは、前からある Vercel の結びつけがあれば、どの環境も Vercel として扱う */
export function placeOf(p: SavedPlaces, link: Pick<VercelLink, "beforePlaces"> | null, branch: string): EnvPlace {
  if (p.saved) return p.saved[branch] ?? { place: null, memo: "" };
  return { place: link?.beforePlaces ? "vercel" : null, memo: "" };
}

/** Vercel ではない場所を選んであるか（未設定は含めない）。前の結びつけが残っていても、この環境では使わない */
export const isElsewhere = (p: SavedPlaces | null, branch: string) => {
  const place = p?.saved?.[branch]?.place;
  return !!place && place !== "vercel";
};

/** Vercel から読み取ったもののうち、ほかの場所で動いている環境のものを除く */
export const withoutElsewhere = <T>(m: Record<string, T>, p: SavedPlaces | null): Record<string, T> =>
  Object.fromEntries(Object.entries(m).filter(([b]) => !isElsewhere(p, b)));

// ── 候補 ──────────────────────────────────────────────────────

export interface PlaceHint { place: Place; reason: string }
/** denied … GitHub の権限（Deployments: Read）が無くて読めない */
export interface PlaceHints { hints: Record<string, PlaceHint>; denied: boolean }

const statusOf = (e: unknown) => Number((e as any)?.status ?? 0);
const bare = (ref: unknown) => String(ref ?? "").replace(/^refs\/heads\//, "");
const day = (iso: unknown) => new Date(String(iso)).toLocaleDateString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "numeric", day: "numeric" });

/** GitHub Actions の中身から、どこへ載せているか。2つ以上に当てはまるときは決めない */
export function placeOfWorkflow(yaml: string): Place | null {
  const text = yaml.replace(/(^|\s)#.*$/gm, "$1");
  const found = ([
    ["vercel", /\bvercel\b/i],
    ["aws", /aws-actions\/|\baws\s+[a-z]|\bcdk\s+deploy\b|\bamplify\b|\becs\b/i],
    ["server", /\bsftp\b|\bftps?\b|\blftp\b|\bscp\b|\brsync\b|ftp-deploy/i],
    ["other", /\bnetlify\b|\bfirebase\b|\bgcloud\b|google-github-actions\/|\bwrangler\b|\bflyctl\b|azure\/|\bheroku\b/i],
  ] as [Place, RegExp][]).filter(([, re]) => re.test(text)).map(([p]) => p);
  return found.length === 1 ? found[0] : null;
}

/** push などの対象のブランチ。書いていなければ null（どのブランチでも動く） */
export function workflowBranches(yaml: string): string[] | null {
  const lines = yaml.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  let listed = false;
  const clean = (s: string) => s.replace(/\s#.*$/, "").trim().replace(/^["']|["']$/g, "");
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s+)branches:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    listed = true;
    const inline = clean(m[2]);
    if (inline) { out.push(...inline.replace(/^\[|\]$/g, "").split(",").map(clean).filter(Boolean)); continue; }
    for (let j = i + 1; j < lines.length; j++) {
      const item = /^\s*-\s+(.+)$/.exec(lines[j]);
      if (item) out.push(clean(item[1]));
      else if (lines[j].trim() && !lines[j].trim().startsWith("#")) break;
    }
  }
  return listed ? out : null;
}

/** 直下にあると、載せる先の手がかりになるファイル */
const FILES: [Place, RegExp][] = [
  ["vercel", /^vercel\.json$/i],
  ["aws", /^(amplify\.ya?ml|buildspec\.ya?ml|appspec\.ya?ml|cdk\.json|samconfig\.toml|Dockerrun\.aws\.json)$/i],
  ["server", /^\.htaccess$/i],
  ["other", /^(netlify\.toml|firebase\.json|wrangler\.(toml|jsonc?)|fly\.toml|app\.yaml)$/i],
];

/**
 * 環境ごとの場所の候補。GitHub のデプロイの記録 → .github/workflows → 直下の設定ファイル の順に調べ、根拠と一緒に返す。
 * 手がかりが無い・2つ以上に当てはまる環境は入らない。
 * GitHub を読めないときも止めない（候補なしとして、人が選べるようにする）
 */
export async function guessPlaces(gh: FlowGh, heads: Map<string, string>, branches: string[]): Promise<PlaceHints> {
  const hints: Record<string, PlaceHint> = {};
  if (!branches.length) return { hints, denied: false };
  let deploys: any[];
  try {
    deploys = (await gh(`/deployments?per_page=100`)) ?? [];
  } catch (e) {
    return { hints, denied: statusOf(e) === 403 };
  }
  const isVercel = (d: any) => String(d?.creator?.login ?? "") === "vercel[bot]";
  const left = () => branches.filter(b => !hints[b]);

  // ① デプロイの記録。まずその環境のもの（ブランチ名か、先頭のコミットが同じもの）
  const others = new Set<string>();
  for (const b of branches) {
    const d = deploys.find(x => bare(x.ref) === b || x.sha === heads.get(b));
    if (d && isVercel(d)) hints[b] = { place: "vercel", reason: `${b} のデプロイの記録あり（${day(d.created_at)}）` };
    else if (d) others.add(b);
  }
  const lastVercel = deploys.find(isVercel);
  // ほかの仕組みで載せた記録がある環境は、GitHub Actions の中身で見分ける
  for (const b of lastVercel ? left().filter(x => !others.has(x)) : []) {
    hints[b] = { place: "vercel", reason: `このリポジトリに Vercel のデプロイの記録あり（${day(lastVercel.created_at)}）` };
  }
  if (!left().length) return { hints, denied: false };

  // ② GitHub Actions
  try {
    const files = await gh(`/contents/.github/workflows`);
    const yamls = (Array.isArray(files) ? files : []).filter(f => /\.ya?ml$/i.test(String(f?.name ?? ""))).slice(0, 20);
    const found = (await Promise.all(yamls.map(async f => {
      const c = await gh(`/contents/${String(f.path).split("/").map(encodeURIComponent).join("/")}`);
      const text = Buffer.from(String(c?.content ?? ""), "base64").toString("utf8");
      const place = parseJobs(text).some(j => j.deploys) ? placeOfWorkflow(text) : null;
      return place ? [{ place, name: String(f.name), on: workflowBranches(text) }] : [];
    }))).flat();
    for (const b of left()) {
      const hit = found.filter(f => !f.on || f.on.includes(b));
      if (new Set(hit.map(f => f.place)).size === 1) hints[b] = { place: hit[0].place, reason: `GitHub Actions の ${hit[0].name} に載せる処理あり` };
    }
  } catch { /* フォルダが無い・読めない */ }
  if (!left().length) return { hints, denied: false };

  // ③ 直下の設定ファイル
  try {
    const files = ((await gh(`/contents/`)) ?? []) as any[];
    const found = (Array.isArray(files) ? files : []).flatMap(f => {
      const hit = f?.type === "file" ? FILES.find(([, re]) => re.test(String(f.name))) : undefined;
      return hit ? [{ place: hit[0], name: String(f.name) }] : [];
    });
    if (new Set(found.map(f => f.place)).size === 1) {
      for (const b of left()) hints[b] = { place: found[0].place, reason: `リポジトリに ${found[0].name} あり` };
    }
  } catch { /* 読めない */ }
  return { hints, denied: false };
}
