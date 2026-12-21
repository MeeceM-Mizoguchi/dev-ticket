-- ============================================================
-- KAIZEN202612-068 Vercel のつなぎ先：人が「結びつけを外す」で外したリポジトリを覚える
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   vercel_link_optouts … 人が結びつけを外したリポジトリ。ここにあるリポジトリは、
--                         GitHub のデプロイの記録から自動で結びつけ直さない。
--                         人が結びつけ直したら、行を消す。
--
-- 画面からは参照も書き込みもできない（ポリシーを1つも作らず、権限も外す）。読み書きするのはサーバー（service_role）だけ。
-- 実行する前は、自動の結びつけは動かない（人が外したかを確かめられないため）。ほかの表示と動きは今までと同じ。
-- ============================================================

create table if not exists public.vercel_link_optouts (
  organization_id   text not null,
  repo              text not null,            -- "owner/name"
  unlinked_by_name  text,
  unlinked_at       timestamptz not null default now(),
  primary key (organization_id, repo)
);

alter table public.vercel_link_optouts enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.vercel_link_optouts from %I', r);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
