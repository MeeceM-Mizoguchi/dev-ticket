-- ============================================================
-- ENHA2-063-5 環境ごとにつなぐ DB：接続先の登録と、環境ごとに選んだ接続先
-- Run in: Supabase Dashboard → SQL Editor → New query
-- add_vercel_integration_ENHA2-063.sql のあとに実行する
-- 冪等: 何度実行しても安全
--
--   vercel_db_targets … 接続先（名前・本番の DB か・環境変数の名前と、暗号化した値）
--   vercel_env_dbs    … 環境（ブランチ）ごとに選んだ接続先と、切り替えの進み具合
--
-- どちらも、画面からは参照も書き込みもできない（ポリシーを1つも作らず、権限も外す）。
-- 読み書きするのはサーバー（service_role）だけ。
-- 実行する前は、ブランチ管理に DB の表示と入口が出ないだけで、ほかは今までと同じ。
-- ============================================================

create table if not exists public.vercel_db_targets (
  id               uuid primary key default gen_random_uuid(),
  organization_id  text not null,
  repo             text not null,                      -- "owner/name"
  name             text not null,
  is_production    boolean not null default false,     -- 本番の DB か
  var_names        jsonb not null default '[]'::jsonb, -- 環境変数の名前の一覧
  vars_cipher      text not null,                      -- 名前と値の組を暗号化したもの（api/_lib/secretBox.ts）
  version          integer not null default 1,         -- 値を変えるたびに進める（切り替えたあとに変わったかを見分ける）
  updated_by_name  text,
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (organization_id, repo, name)
);

create table if not exists public.vercel_env_dbs (
  organization_id   text not null,
  repo              text not null,
  branch            text not null,
  vercel_project_id text not null,
  target_id         uuid references public.vercel_db_targets(id) on delete restrict, -- null は Vercel の設定のまま
  target_version    integer,
  state             text not null default 'ready',     -- applying・deploying・ready・failed
  applied           jsonb not null default '[]'::jsonb, -- Vercel に設定した環境変数（id と名前。値は入れない）
  deployment_id     text,
  message           text,
  changed_by_name   text,
  changed_at        timestamptz not null default now(),
  primary key (organization_id, repo, branch)
);

alter table public.vercel_db_targets enable row level security;
alter table public.vercel_env_dbs enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.vercel_db_targets, public.vercel_env_dbs from %I', r);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
