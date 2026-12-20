-- ============================================================
-- ENHA2-060-1 依頼リスト（人への依頼を、依頼者・依頼先・関連の全員で共有する）
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・1件の依頼（work_requests）を、依頼者・依頼先・関連の全員が同じデータとして読む
--   ・見られるのはこの3つの立場の人だけ。既存テーブルのような「オーナーは全件」は付けない
--   ・人は profiles の ID で持つ。名前は表示用に一緒に持つ
--   ・書き込みはサーバーの API（api/requests/[resource].ts。service_role）からだけ。
--     登録・更新・削除のポリシーは作らず、権限も外す
-- ============================================================

-- ── 依頼の本体 ────────────────────────────────────────────────
create table if not exists work_requests (
  id               uuid        primary key default gen_random_uuid(),
  -- 依頼者の組織。organizations.id は環境により uuid / text が揺れるため text で持つ
  organization_id  text,
  -- null = 「その他（プロジェクトなし）」。プロジェクトを消したら、その依頼も消える
  project_id       text        references projects(id) on delete cascade,

  title            text        not null,
  body             text        not null default '',      -- RichEditor の HTML
  priority         text        not null default 'medium'
                     check (priority in ('high','medium','low')),
  due_date         date,

  status           text        not null default 'todo'
                     check (status in ('todo','in-progress','done','on-hold','withdrawn')),
  -- 保留・取り下げを解除したときに戻す先。
  -- 保留中に取り下げて取り消したときは保留へ戻すため、2つに分けて持つ
  hold_from_status      text   check (hold_from_status in ('todo','in-progress')),
  withdrawn_from_status text   check (withdrawn_from_status in ('todo','in-progress','on-hold')),

  -- 依頼者がメンバーから削除されても、依頼先が続きを見られるよう行は残す（名前は requester_name に残る）
  requester_id     uuid        references profiles(id) on delete set null,
  requester_name   text        not null default '',

  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index if not exists idx_work_requests_requester on work_requests(requester_id, created_at desc);
create index if not exists idx_work_requests_project   on work_requests(project_id) where project_id is not null;

-- ── 依頼先・関連 ──────────────────────────────────────────────
-- 主キーが (request_id, profile_id) なので、同じ人が依頼先と関連の両方に入ることはない
create table if not exists work_request_members (
  request_id  uuid        not null references work_requests(id) on delete cascade,
  profile_id  uuid        not null references profiles(id)      on delete cascade,
  name        text        not null default '',
  kind        text        not null check (kind in ('assignee','related')),
  created_at  timestamptz not null default now(),
  primary key (request_id, profile_id)
);

create index if not exists idx_work_request_members_profile on work_request_members(profile_id);

-- ── ログ ──────────────────────────────────────────────────────
-- comment = 手で書いたログ（body は RichEditor の HTML） / event = 自動の記録（body はただの文字）
create table if not exists work_request_logs (
  id          uuid        primary key default gen_random_uuid(),
  request_id  uuid        not null references work_requests(id) on delete cascade,
  kind        text        not null default 'comment' check (kind in ('comment','event')),
  author_id   uuid        references profiles(id) on delete set null,
  author_name text        not null default '',
  body        text        not null default '',
  created_at  timestamptz not null default now()
);

create index if not exists idx_work_request_logs_request on work_request_logs(request_id, created_at, id);

-- ── 読み取りの判定 ────────────────────────────────────────────
-- work_requests と work_request_members のポリシーが互いのテーブルを見ると RLS が循環するため、
-- security definer の関数で RLS を迂回して「自分が見られる依頼の ID」を1回だけ求める
create or replace function my_work_request_ids()
returns table (request_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  select r.id from public.work_requests r where r.requester_id = auth.uid()
  union
  select m.request_id from public.work_request_members m where m.profile_id = auth.uid()
$$;

revoke all on function my_work_request_ids() from public;
grant execute on function my_work_request_ids() to authenticated, service_role;

alter table work_requests        enable row level security;
alter table work_request_members enable row level security;
alter table work_request_logs    enable row level security;

drop policy if exists "work_requests_select"        on work_requests;
drop policy if exists "work_request_members_select" on work_request_members;
drop policy if exists "work_request_logs_select"    on work_request_logs;

create policy "work_requests_select" on work_requests for select to authenticated
  using (id in (select v.request_id from my_work_request_ids() v));
create policy "work_request_members_select" on work_request_members for select to authenticated
  using (request_id in (select v.request_id from my_work_request_ids() v));
create policy "work_request_logs_select" on work_request_logs for select to authenticated
  using (request_id in (select v.request_id from my_work_request_ids() v));

-- ── 権限 ──────────────────────────────────────────────────────
-- ログインした利用者は読むだけ。書き込みは service_role（API）だけ
revoke all on work_requests, work_request_members, work_request_logs from anon, authenticated;
grant select on work_requests, work_request_members, work_request_logs to authenticated;
grant all    on work_requests, work_request_members, work_request_logs to service_role;

-- PostgREST に新しいテーブルを知らせる
notify pgrst, 'reload schema';
