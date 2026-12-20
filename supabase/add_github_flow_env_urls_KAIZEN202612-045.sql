-- ============================================================
-- KAIZEN202612-045 ブランチ管理：dev・stg・main・production の環境の URL を、ブランチごとに登録できるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
-- 前提: add_github_branch_flow.sql（ENHA2-061）を実行済みであること
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・github_flow_repos に env_urls（親のブランチ名 → URL）を足す。例：{"main": "https://example.com"}
--   ・参照はプロジェクトにアクセスできる人、書き込みは service_role の API だけ（この表の今のポリシーのまま）
--
-- 実行する前は、ブランチ管理とチケット詳細は今までどおり表示され、URL の登録の入口だけが出ない。
-- ============================================================

alter table public.github_flow_repos
  add column if not exists env_urls jsonb not null default '{}'::jsonb;

comment on column public.github_flow_repos.env_urls is
  '利用者が登録した環境の URL（親のブランチ名 → URL）。GitHub のデプロイの記録の URL より優先して出す';

notify pgrst, 'reload schema';
