-- ============================================================
-- KAIZEN202612-060 インフラの「データベース」：Vercel に接続しなくても、環境ごとに SQL を流す DB を選べるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- add_db_sql_runs_KAIZEN202612-054.sql のあとに実行する
-- 冪等: 何度実行しても安全
--
--   vercel_db_targets … 接続先に、DB の種類（supabase・aws・other）を足す。Vercel の環境変数を持たない接続先も登録できる
--                       （環境変数が無いときは、空の組を暗号化して入れる。列は変えない）
--   db_sql_repos      … リポジトリごとの、SQL のファイルを置くフォルダ（今まで vercel_links.sql_folder に持っていたもの）
--   db_sql_envs       … 環境（ブランチ）ごとの、SQL を流す接続先と「マージのときに SQL を自動で流す」
--
-- 引き継ぎ
--   ・SQL のフォルダは、今の vercel_links.sql_folder を db_sql_repos に写す
--   ・本番の環境の「SQLを流す本番DB」（vercel_links.sql_prod_target_id）は、db_sql_envs に行が無いあいだ、
--     サーバーがそのまま使う（本番のブランチの名前は Vercel から読むため、ここでは写さない）
--   ・実行の記録（vercel_db_sql_runs）は接続先ごとなので、そのまま使える
--   ・db_sql_envs に行が無い環境は、今までどおり（Vercel の「つなぐ DB」・「SQLを流す本番DB」）に流す
--
-- 画面（anon / authenticated）からは読み書きできない。読み書きするのはサーバー（service_role）だけ。
-- 実行する前は、インフラに「データベース」の欄が出ないだけで、今までの動きは変わらない。
-- ============================================================

alter table public.vercel_db_targets
  add column if not exists kind text check (kind in ('supabase', 'aws', 'other')); -- null は、この列を足す前に登録したもの

create table if not exists public.db_sql_repos (
  organization_id  text not null,
  repo             text not null,                      -- "owner/name"
  sql_folder       text not null default 'supabase',
  updated_by_name  text,
  updated_at       timestamptz not null default now(),
  primary key (organization_id, repo)
);

create table if not exists public.db_sql_envs (
  organization_id  text not null,
  repo             text not null,
  branch           text not null,
  target_id        uuid references public.vercel_db_targets(id) on delete restrict, -- null は「選んでいない」
  auto_run         boolean not null default false,     -- マージのときに SQL を自動で流す
  changed_by_name  text,
  changed_at       timestamptz not null default now(),
  primary key (organization_id, repo, branch)
);

-- 今の SQL のフォルダを引き継ぐ（もう行があれば変えない）
do $$
begin
  if exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'vercel_links' and column_name = 'sql_folder') then
    insert into public.db_sql_repos (organization_id, repo, sql_folder)
      select organization_id, repo, sql_folder from public.vercel_links
      on conflict (organization_id, repo) do nothing;
  end if;
end $$;

alter table public.db_sql_repos enable row level security;
alter table public.db_sql_envs enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.db_sql_repos, public.db_sql_envs from %I', r);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
