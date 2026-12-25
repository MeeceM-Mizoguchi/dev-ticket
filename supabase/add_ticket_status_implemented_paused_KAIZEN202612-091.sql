-- ============================================================
-- KAIZEN202612-091 チケットのステータス「実装完了」「実装中断（コメントあり）」
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・ステータスの値の制限（sprint_tickets_status_check）に、次の2つを足す
--       implemented … 実装完了。本番でない親のブランチ（dev・stg など）にマージしたとき、自動で付く
--       paused      … 実装中断（コメントあり）。AI が質問して止まったとき（ticket-comment の pause）などに付く
--     今の値（migrate_BRU10-078_status.sql の12個）はすべて残す。
--     本番の DB で、制限の中身がこの12個ちょうどで、12個以外の値のチケットが0件であることを確かめてから書いた
--   ・入ったブランチ名の列（implemented_branch）を足す。画面は「実装完了 (dev)」のように出す
--   ・ステータスが「実装完了」から変わったら、どの経路（画面・API・自動クローズ）でも下のトリガーがブランチ名を消す
--     （add_ai_implementing_KAIZEN202612-019.sql の ai_implementing_since と同じ書き方）
-- ============================================================

alter table sprint_tickets drop constraint if exists sprint_tickets_status_check;
alter table sprint_tickets add constraint sprint_tickets_status_check
  check (status in (
    'todo','in-progress','in-review','review-done','stg-test','uat',
    'done','closed','waiting-release','released',
    'on-hold','withdrawn',
    'implemented','paused'
  ));

alter table sprint_tickets
  add column if not exists implemented_branch text;

create or replace function clear_implemented_branch_on_status_change()
returns trigger
language plpgsql
as $$
begin
  if new.status is distinct from 'implemented' and new.implemented_branch is not null then
    new.implemented_branch := null;
  end if;
  return new;
end
$$;

drop trigger if exists trg_clear_implemented_branch_on_status_change on sprint_tickets;
create trigger trg_clear_implemented_branch_on_status_change
  before update of status on sprint_tickets
  for each row
  execute function clear_implemented_branch_on_status_change();

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';
