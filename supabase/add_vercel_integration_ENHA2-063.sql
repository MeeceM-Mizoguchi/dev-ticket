-- ============================================================
-- ENHA2-063-2・3 Vercel 連携：組織ごとの接続と、リポジトリごとの Vercel のプロジェクト
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   vercel_connections … 組織ごとの接続（暗号化したキー・チーム・期限・接続した人）
--   vercel_links       … リポジトリと Vercel のプロジェクトの紐づけと、読み取った設定の控え
--
-- どちらも、画面からは参照も書き込みもできない（ポリシーを1つも作らず、権限も外す）。
-- 読み書きするのはサーバー（service_role）だけ。
-- 実行する前は、外部連携の「Vercel連携」に準備中と出るだけで、ほかの表示と動きは今までと同じ。
-- ============================================================

create table if not exists public.vercel_connections (
  organization_id   text primary key,
  token_cipher      text not null,              -- AES-256-GCM で暗号化したキー（api/_lib/secretBox.ts）
  team_id           text,                       -- 個人のアカウントのキーなら null
  team_name         text,                       -- 読めないキー（プロジェクトだけに絞ったもの）では null
  expires_at        timestamptz,                -- キーの期限。null は期限なし
  invalid_at        timestamptz,                -- Vercel に「使えないキー」と断られた日時
  connected_by      uuid,
  connected_by_name text,
  connected_at      timestamptz not null default now()
);

create table if not exists public.vercel_links (
  organization_id     text not null,
  repo                text not null,            -- "owner/name"
  vercel_project_id   text not null,
  vercel_project_name text not null,
  prod_info           jsonb,                    -- Vercel から読み取った本番のブランチの控え
  url_info            jsonb,                    -- Vercel から読み取った環境の URL の控え
  linked_by_name      text,
  linked_at           timestamptz not null default now(),
  primary key (organization_id, repo)
);

alter table public.vercel_connections enable row level security;
alter table public.vercel_links enable row level security;

do $$
declare
  r text;
begin
  foreach r in array array['anon', 'authenticated'] loop
    if exists (select 1 from pg_roles where rolname = r) then
      execute format('revoke all on public.vercel_connections, public.vercel_links from %I', r);
    end if;
  end loop;
end $$;

notify pgrst, 'reload schema';
