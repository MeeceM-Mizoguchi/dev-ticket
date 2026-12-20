-- ============================================================
-- KAIZEN202612-052 レンタルサーバーの環境へ、GitHub のファイルを SFTP／FTPS で送る
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   server_targets … 環境（プロジェクト × リポジトリ × ブランチ）ごとの接続先。パスワードは暗号化した値だけを持つ
--   server_sends   … 送った記録。どこまで送ったかもここに残し、途中で止まっても残りから続けられるようにする
--
-- 実行する前は、インフラの設定で「レンタルサーバー」を選んだ環境に、送る機能の準備がまだだと出るだけで、今までの動きは変わらない。
-- ============================================================

create table if not exists public.server_targets (
  id              uuid primary key default gen_random_uuid(),
  project_id      text not null references public.projects(id) on delete cascade,
  repo            text not null,
  branch          text not null,
  protocol        text not null check (protocol in ('sftp', 'ftps')),
  host            text not null,
  port            integer not null check (port between 1 and 65535),
  username        text not null,
  password_cipher text not null,
  remote_dir      text not null,
  source_dir      text not null default '',
  -- SFTP のサーバーの鍵の指紋。人が確かめたものだけを入れる
  host_key        text,
  -- 最後に接続を確かめられた日時。接続先を変えると空に戻す
  checked_at      timestamptz,
  updated_by      uuid,
  updated_by_name text,
  updated_at      timestamptz not null default now(),
  unique (project_id, repo, branch)
);

create table if not exists public.server_sends (
  id              uuid primary key default gen_random_uuid(),
  project_id      text not null references public.projects(id) on delete cascade,
  repo            text not null,
  branch          text not null,
  -- 送った先（方式・ユーザー・サーバー・置き場所・送る元）。前回との違いだけを送ってよいかを、これで見分ける
  place           text not null,
  commit_sha      text not null,
  commit_message  text not null default '',
  -- 前回送ったコミット。null は全部を送ったとき
  base_sha        text,
  state           text not null default 'running' check (state in ('running', 'done', 'failed', 'stopped')),
  -- 送るファイル [{p: パス, s: 中身の sha, b: バイト数}]。先頭から processed 件までが済み
  files           jsonb not null,
  total           integer not null,
  processed       integer not null default 0,
  -- 済みのうち、送れなかったもの [{p, why}]
  failed          jsonb not null default '[]'::jsonb,
  message         text,
  started_by      uuid,
  started_by_name text,
  started_at      timestamptz not null default now(),
  finished_at     timestamptz,
  -- 今送っている処理の印と、最後に動いた日時。止まったままの送信を見分ける
  step_token      uuid,
  beat_at         timestamptz not null default now()
);
create index if not exists idx_server_sends_env on public.server_sends (project_id, repo, branch, started_at desc);
-- 同じ環境への送信は、同時に1つだけ
create unique index if not exists server_sends_one_running on public.server_sends (project_id, repo, branch) where state = 'running';

alter table public.server_targets enable row level security;
alter table public.server_sends enable row level security;
-- ★ ポリシーを1本も作らない = 画面（anon / authenticated）からは読み書きできない。
--   読み書きは api/github/[resource].ts（service_role）からだけ行う
revoke all on public.server_targets, public.server_sends from anon, authenticated;

notify pgrst, 'reload schema';
