-- ============================================================
-- KAIZEN202612-019 AI実装中の表示
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・AI が API（POST /api/v1/ticket-status）でチケットを「進行中」にしたときに、その時刻を入れる
--     （子チケットの着手で親が自動で進行中になったときは、親にも入れる）
--   ・画面は、この時刻が入っていて「進行中」のチケットに「AI実装中」を出す
--   ・「進行中」から別のステータスへ変わったら、どの経路（画面・API・自動クローズ）でも下のトリガーが消す
-- ============================================================

alter table sprint_tickets
  add column if not exists ai_implementing_since timestamptz;

create or replace function clear_ai_implementing_on_status_change()
returns trigger
language plpgsql
as $$
begin
  if new.status is distinct from 'in-progress' and new.ai_implementing_since is not null then
    new.ai_implementing_since := null;
  end if;
  return new;
end
$$;

drop trigger if exists trg_clear_ai_implementing_on_status_change on sprint_tickets;
create trigger trg_clear_ai_implementing_on_status_change
  before update of status on sprint_tickets
  for each row
  execute function clear_ai_implementing_on_status_change();

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';
