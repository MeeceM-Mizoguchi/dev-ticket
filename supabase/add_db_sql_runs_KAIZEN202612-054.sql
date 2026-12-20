-- ============================================================
-- KAIZEN202612-054 SQL の自動実行：接続先ごとの SQL 用の接続文字列と、どの DB にどの SQL を流したかの記録
-- Run in: Supabase Dashboard → SQL Editor → New query
-- add_vercel_db_targets_ENHA2-063.sql・add_infra_places_KAIZEN202612-050.sql のあとに実行する
-- 冪等: 何度実行しても安全
--
--   vercel_db_targets   … SQL を流すための接続文字列（暗号化した値）と、同じ DB かを見分ける印、実行済みを確かめた日時
--   vercel_links        … SQL のフォルダと、本番の環境で「SQLを流す本番DB」
--   vercel_db_sql_runs  … DB ごとの、SQL のファイルの実行の記録
--
-- 画面（anon / authenticated）からは読み書きできない。読み書きするのはサーバー（service_role）だけ。
-- 実行する前は、新しい欄が出ないだけで、今までの動きは変わらない。
-- ============================================================

alter table public.vercel_db_targets
  add column if not exists sql_cipher          text,         -- 接続文字列を暗号化したもの（api/_lib/secretBox.ts）。null は登録なし
  add column if not exists sql_db_key          text,         -- どの DB かを見分ける印（ハッシュ。接続文字列には戻せない）
  add column if not exists sql_since           timestamptz,  -- 今の DB の接続文字列になった日時。これより前の記録は、前の DB のもの
  add column if not exists sql_checked_at      timestamptz,  -- 「どの SQL まで実行済みか」を確かめた日時。null の間は自動で流さない
  add column if not exists sql_checked_by_name text;

-- 同じ DB を指す接続文字列は、1つのリポジトリに1つだけ
create unique index if not exists vercel_db_targets_sql_db_key on public.vercel_db_targets (organization_id, repo, sql_db_key)
  where sql_db_key is not null;

alter table public.vercel_links
  add column if not exists sql_folder         text not null default 'supabase',
  add column if not exists sql_prod_target_id uuid references public.vercel_db_targets(id) on delete restrict;

create table if not exists public.vercel_db_sql_runs (
  id           uuid primary key default gen_random_uuid(),
  target_id    uuid not null references public.vercel_db_targets(id) on delete cascade,
  path         text not null,                  -- リポジトリの中のパス
  content_hash text not null,                  -- 流した（実行済みとした）中身。git の blob のハッシュ
  -- running … 実行中／success … 成功／failed … 失敗（取り消し済み）／unknown … 結果が分からない／manual … 手で実行済みの印
  state        text not null check (state in ('running', 'success', 'failed', 'unknown', 'manual')),
  error        text,
  branch       text,                           -- どの環境から流したか
  pull_numbers integer[] not null default '{}', -- どの PR から流したか
  run_by       uuid,
  run_by_name  text,
  run_at       timestamptz not null default now(),
  finished_at  timestamptz,
  unique (target_id, path)
);
-- 同じ DB への実行は、同時に1つだけ
create unique index if not exists vercel_db_sql_runs_one_running on public.vercel_db_sql_runs (target_id) where state = 'running';

alter table public.vercel_db_sql_runs enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.vercel_db_sql_runs from %I', r);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
