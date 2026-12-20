-- ============================================================
-- ENHA2-062-1 ブランチ管理：環境（dev2・qa など）の名前・並び順・次に進む先を、リポジトリごとに保存できるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
-- 前提: add_github_branch_flow.sql（ENHA2-061）を実行済みであること
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・github_flow_repos に envs（環境の設定。並び順のままの配列）を足す。
--     例：[{"name": "dev", "next": "stg"}, {"name": "dev2", "next": "stg"}, {"name": "stg", "next": "main"}]
--     null は「設定なし」。今までどおり、GitHub にある dev・stg を環境として扱う
--   ・main・production は固定で扱うので、ここには入れない
--   ・参照はプロジェクトにアクセスできる人、書き込みは service_role の API だけ（この表の今のポリシーのまま）
--
-- 実行する前は、ブランチ管理は今までどおり表示・操作でき、環境を追加・編集する入口だけが出ない。
-- ============================================================

alter table public.github_flow_repos
  add column if not exists envs jsonb;

comment on column public.github_flow_repos.envs is
  '環境の設定（[{name: ブランチ名, next: 次に進む先}] を並び順に）。null は設定なし（GitHub にある dev・stg を使う）';

notify pgrst, 'reload schema';
