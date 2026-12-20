-- ============================================================
-- KAIZEN202612-050 インフラ：環境ごとに動いている場所と、組織で複数持てる Vercel の接続
-- Run in: Supabase Dashboard → SQL Editor → New query
-- add_vercel_integration_ENHA2-063.sql・add_vercel_db_targets_ENHA2-063.sql のあとに実行する
-- 冪等: 何度実行しても安全
--
--   github_flow_repos.env_places … 環境（親のブランチ）ごとの、動いている場所とメモ
--   vercel_connections           … 1組織1行だったものを、接続ごとの行にする（id と名前を足し、主キーを id に変える）
--   vercel_links                 … どの接続を使うか（connection_id）
--
-- 今ある接続・結びつけ・つなぐ DB は、そのまま使える。結びつけてあるリポジトリの環境は「Vercel」を選んだ状態になる。
-- 実行する前は、プロジェクトの設定の「インフラ」が今までの Vercel 連携の画面のままになるだけで、動きは変わらない。
-- 対象の表がまだ無いときは、その部分を飛ばす（先に上の2本を実行する）。
-- ============================================================

alter table public.github_flow_repos
  add column if not exists env_places jsonb;

comment on column public.github_flow_repos.env_places is
  '環境ごとの場所とメモ（{ブランチ名: {place: vercel|aws|server|other, memo}}）。null はまだ1度も設定していない';

do $$
begin
  if to_regclass('public.vercel_connections') is null or to_regclass('public.vercel_links') is null then
    raise notice 'skip: vercel_connections・vercel_links がまだ無い（add_vercel_integration_ENHA2-063.sql を先に実行してください）';
    return;
  end if;

  -- 接続：id と名前を足し、主キーを organization_id から id に変える
  alter table public.vercel_connections
    add column if not exists id uuid not null default gen_random_uuid(),
    add column if not exists name text;
  update public.vercel_connections set name = left(coalesce(nullif(btrim(team_name), ''), 'Vercel'), 50) where name is null;
  alter table public.vercel_connections alter column name set not null;

  if exists (
    select 1 from pg_constraint c
      join pg_attribute a on a.attrelid = c.conrelid and a.attnum = any (c.conkey)
     where c.conrelid = 'public.vercel_connections'::regclass and c.contype = 'p' and a.attname = 'organization_id'
  ) then
    alter table public.vercel_connections drop constraint vercel_connections_pkey;
    alter table public.vercel_connections add constraint vercel_connections_pkey primary key (id);
  end if;
  create unique index if not exists vercel_connections_org_name_key on public.vercel_connections (organization_id, name);

  -- 結びつけ：使う接続。使っている接続は消せない
  alter table public.vercel_links
    add column if not exists connection_id uuid references public.vercel_connections(id) on delete restrict;
  update public.vercel_links l set connection_id = c.id
    from public.vercel_connections c
   where l.connection_id is null and c.organization_id = l.organization_id
     and (select count(*) from public.vercel_connections x where x.organization_id = l.organization_id) = 1;
  create index if not exists idx_vercel_links_connection on public.vercel_links (connection_id);

  -- この列を足したときに既にあった結びつけだけが true になる（場所を1度も選んでいない環境を「Vercel」として扱う印）
  alter table public.vercel_links add column if not exists before_places boolean not null default true;
  alter table public.vercel_links alter column before_places set default false;
end $$;

notify pgrst, 'reload schema';
