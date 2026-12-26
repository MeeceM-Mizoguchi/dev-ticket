-- ============================================================
-- KAIZEN202612-098-1 AI に渡す手順書を、短い入口の文と段階ごとの手順に分けて配る（実行の記録・一時キー）
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・runbook_runs を作る。画面の「コピー」1回ごとに1行。段階ごとの手順（Markdown）と、その実行だけで使う一時キーを持つ
--       - 一時キーは平文で持たない（api_keys と同じく sha256 のハッシュだけ）
--       - 一時キーの権限は、元の APIキー（api_key_id）と同じ。元のキーが失効・期限切れになったら一時キーも使えない
--       - 有効期限は発行から7日（expires_at）。取り消した日時は revoked_at
--   ・runbook_fetches を作る。AI が手順を取りに行った記録（どの段階を・いつ）
--   ・RLS：読めるのはそのプロジェクトにアクセスできる人だけ。書くのはサーバー（service_role）だけ
--
-- 実行する前は、画面の「コピー」は今までどおり手順書の全文をコピーする（実行の記録を作れないため）。
-- ============================================================

create table if not exists public.runbook_runs (
  id               uuid primary key default gen_random_uuid(),
  project_id       text not null references public.projects(id) on delete cascade,
  api_key_id       uuid not null references public.api_keys(id) on delete cascade,
  temp_key_hash    text not null unique,
  temp_key_prefix  text not null,
  -- implement / ticket / create / wbs / research
  kind             text not null,
  title            text not null,
  -- 入口の手順に載せる前置き（対象・範囲など、段階に分けない部分）
  intro            text not null default '',
  -- 段階ごとの手順。[{ "name": "1", "title": "...", "body": "..." }]
  steps            jsonb not null default '[]'::jsonb,
  -- 最初に1回読む参照（仕様・失敗したときの進め方など）。形は steps と同じ
  refs             jsonb not null default '[]'::jsonb,
  -- 入口の手順の決まりに足す一文（複数のチケットを1件ずつ進めるときの取り直し方など）
  note             text,
  expires_at       timestamptz not null,
  revoked_at       timestamptz,
  created_by       uuid,
  created_by_name  text,
  created_at       timestamptz not null default now()
);

comment on table public.runbook_runs is
  'AI に渡す手順書の実行の記録と一時キー（KAIZEN202612-098）。GET /api/v1/runbook が段階ごとの手順を返す';

create index if not exists idx_runbook_runs_project on public.runbook_runs (project_id, created_at desc);

create table if not exists public.runbook_fetches (
  id          bigserial primary key,
  run_id      uuid not null references public.runbook_runs(id) on delete cascade,
  -- 取りに行った段階。入口は null、参照は "ref:<名前>"
  step        text,
  fetched_at  timestamptz not null default now()
);

create index if not exists idx_runbook_fetches_run on public.runbook_fetches (run_id, fetched_at);

alter table public.runbook_runs enable row level security;
alter table public.runbook_fetches enable row level security;

drop policy if exists runbook_runs_select on public.runbook_runs;
create policy runbook_runs_select on public.runbook_runs
  for select using (can_access_project(project_id));

drop policy if exists runbook_fetches_select on public.runbook_fetches;
create policy runbook_fetches_select on public.runbook_fetches
  for select using (exists (select 1 from public.runbook_runs r where r.id = run_id and can_access_project(r.project_id)));

-- プロジェクト境界の RESTRICTIVE ポリシー（fix_project_level_rls_BRU14-001.sql と同じ形）
do $do$
begin
  if to_regprocedure('public.my_project_ids()') is null then
    raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    return;
  end if;
  drop policy if exists dt_rls_runbook_runs_project on public.runbook_runs;
  create policy dt_rls_runbook_runs_project on public.runbook_runs
    as restrictive for all
    using (project_id in (select mp.project_id from public.my_project_ids() mp))
    with check (project_id in (select mp.project_id from public.my_project_ids() mp));
end
$do$;

notify pgrst, 'reload schema';
