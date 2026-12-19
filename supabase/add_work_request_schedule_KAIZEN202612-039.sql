-- ============================================================
-- KAIZEN202612-039 依頼リスト：新しい依頼・ログ・再依頼を、日時を指定して予約送信できるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・work_requests / work_request_logs に scheduled_at（送信の日時。null は予約なし）と
--     send_error（送れなかった理由）を足す
--   ・再依頼の予約を持つテーブル work_request_reopen_schedules を足す（1つの依頼に1件まで）
--   ・my_work_request_ids を直し、予約中の依頼は依頼者にだけ見えるようにする
--   ・work_request_logs の select のポリシーを直し、予約中のログは書いた本人にだけ見えるようにする
--   ・定期実行（api/requests/cron-send）で探すための部分インデックスを足す
--   ・ログの更新のトリガー（KAIZEN202612-038）を直し、予約中のログを送るときに
--     日時を送った時刻へ入れ直せるようにする
--   ・書き込みは今と同じく service_role の API だけ
--
-- scheduled_at が null の行は、今と同じに見え、今と同じに動く。
-- ============================================================

-- ── 列 ────────────────────────────────────────────────────────
alter table public.work_requests     add column if not exists scheduled_at timestamptz;
alter table public.work_requests     add column if not exists send_error   text;
alter table public.work_request_logs add column if not exists scheduled_at timestamptz;
alter table public.work_request_logs add column if not exists send_error   text;

-- ── 再依頼の予約 ──────────────────────────────────────────────
-- 送るまでは依頼は「完了」のまま。送った時点で、この行を消して依頼を「未対応」に戻し、FB をログに入れる
create table if not exists public.work_request_reopen_schedules (
  id           uuid        primary key default gen_random_uuid(),
  request_id   uuid        not null unique references public.work_requests(id) on delete cascade,
  author_id    uuid        references public.profiles(id) on delete cascade,
  author_name  text        not null default '',
  body         text        not null default '',      -- FB の内容（RichEditor の HTML）
  due_date     date,                                  -- 送ったときに入れる期限。null は期限なし
  scheduled_at timestamptz not null,
  send_error   text,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

-- ── 定期実行で探すためのインデックス ──────────────────────────
create index if not exists idx_work_requests_scheduled
  on public.work_requests(scheduled_at) where scheduled_at is not null;
create index if not exists idx_work_request_logs_scheduled
  on public.work_request_logs(scheduled_at) where scheduled_at is not null;
create index if not exists idx_work_request_reopen_schedules_at
  on public.work_request_reopen_schedules(scheduled_at);

-- ── 読み取りの判定 ────────────────────────────────────────────
-- 予約中（scheduled_at が null でない）の依頼は、依頼者にだけ見せる
create or replace function public.my_work_request_ids()
returns table (request_id uuid)
language sql
stable
security definer
set search_path = public
as $$
  select r.id from public.work_requests r where r.requester_id = auth.uid()
  union
  select m.request_id
  from public.work_request_members m
  join public.work_requests r on r.id = m.request_id
  where m.profile_id = auth.uid() and r.scheduled_at is null
$$;

revoke all on function public.my_work_request_ids() from public;
grant execute on function public.my_work_request_ids() to authenticated, service_role;

-- 予約中のログは、書いた本人にだけ見せる
drop policy if exists "work_request_logs_select" on public.work_request_logs;
create policy "work_request_logs_select" on public.work_request_logs for select to authenticated
  using (
    request_id in (select v.request_id from public.my_work_request_ids() v)
    and (scheduled_at is null or author_id = auth.uid())
  );

-- 再依頼の予約は、書いた本人にだけ見せる
alter table public.work_request_reopen_schedules enable row level security;
drop policy if exists "work_request_reopen_schedules_select" on public.work_request_reopen_schedules;
create policy "work_request_reopen_schedules_select" on public.work_request_reopen_schedules for select to authenticated
  using (author_id = auth.uid());

revoke all on public.work_request_reopen_schedules from anon, authenticated;
grant select on public.work_request_reopen_schedules to authenticated;
grant all    on public.work_request_reopen_schedules to service_role;

-- ── ログの更新のときの決まり（KAIZEN202612-038 の関数を置き換える） ──
-- 予約中のログ（更新の前に scheduled_at が入っていたもの）だけは、送るときに created_at を
-- 送った時刻へ入れ直せるようにする。送る前に直した分は「（編集済み）」にしない（updated_at = created_at）。
-- それ以外のログは、今までどおり（どの依頼の・どの種類の・いつ書いたかは変えさせない）
create or replace function public.work_request_logs_before_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.request_id := old.request_id;
  new.kind       := old.kind;
  if old.scheduled_at is not null then
    new.updated_at := new.created_at;
    return new;
  end if;
  new.created_at := old.created_at;
  if new.body is distinct from old.body then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end
$$;

-- トリガーは KAIZEN202612-038 で作ったもの。無い環境（038 を流す前）でも作っておく
do $$
begin
  if exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'work_request_logs' and column_name = 'updated_at'
  ) then
    drop trigger if exists trg_work_request_logs_before_update on public.work_request_logs;
    create trigger trg_work_request_logs_before_update
      before update on public.work_request_logs
      for each row execute function public.work_request_logs_before_update();
  end if;
end
$$;

-- PostgREST に新しい列・テーブルを知らせる
notify pgrst, 'reload schema';
