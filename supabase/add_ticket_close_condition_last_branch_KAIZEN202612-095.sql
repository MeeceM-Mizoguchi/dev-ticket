-- ============================================================
-- KAIZEN202612-095 チケットの「クローズの条件」と、リポジトリの「最後のブランチ」
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
-- 前提: add_github_branch_flow.sql（ENHA2-061）・add_ticket_accept_env_KAIZEN202612-094.sql を実行済みであること
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・sprint_tickets に close_condition（何をしたらクローズか。例：検証環境で動作確認する）を足す。
--     受入待ちのチケットの OK ボタンの名前（受入OK・テストOK など）は、ここに書いた確認の種類で決まる
--   ・sprint_tickets に last_merged_at（最後のブランチにマージした日時）を足す。
--     リリースノートは、受入待ちでもこの日時があるチケットを出す。リリース日はマージした日（日本時間）にする
--   ・github_flow_repos に last_branch（最後のブランチ＝本番に出るブランチ）を足す。
--     null は未設定（今までどおり、Vercel の設定か GitHub のデプロイの記録から分かった本番のブランチを使う）
--   ・今あるチケットのリリース日は変えない
--   ・参照・書き込みの権限は、それぞれの表の今のポリシーのまま（github_flow_repos の書き込みは service_role の API だけ）
--
-- 実行する前は、クローズの条件の欄・最後のブランチの設定は保存できず、リリースノートは今までどおり出る。
-- ============================================================

alter table public.sprint_tickets
  add column if not exists close_condition text;

comment on column public.sprint_tickets.close_condition is
  'クローズの条件（何をしたらクローズか。例：検証環境で動作確認する／本番でテストする）。受入待ちの OK ボタンの名前を決める';

alter table public.sprint_tickets
  add column if not exists last_merged_at timestamptz;

comment on column public.sprint_tickets.last_merged_at is
  '最後のブランチ（本番に出るブランチ）にマージした日時。リリースノートは、受入待ちでもこの日時があるチケットを出す';

alter table public.github_flow_repos
  add column if not exists last_branch text;

comment on column public.github_flow_repos.last_branch is
  '最後のブランチ（本番に出るブランチ）。null は未設定（Vercel の設定か GitHub のデプロイの記録から分かった本番のブランチを使う）';

notify pgrst, 'reload schema';
