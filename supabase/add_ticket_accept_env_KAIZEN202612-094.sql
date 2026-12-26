-- ============================================================
-- KAIZEN202612-094 チケットのステータス「受入待ち(環境名)」
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・KAIZEN202612-093 の「動作確認待ち」（verifying）を「受入待ち」と呼び直し、反映された環境の名前を持てるようにする。
--     ステータスの値（verifying）はそのまま使う。今「動作確認待ち」のチケットは、環境が空の「受入待ち」として出る
--     （画面・API で環境を選び直せる）
--   ・環境の名前の列（accept_env）を足す。画面は「受入待ち(dev)」のように出す。
--     選べる環境は、ブランチ管理の環境（github_flow_repos.envs）と、固定の main・production（画面・API が決める）
--   ・ステータスが「受入待ち」から変わったら、どの経路（画面・API・自動クローズ）でも下のトリガーが環境の名前を消す
--     （add_ticket_status_implemented_paused_KAIZEN202612-091.sql の implemented_branch と同じ書き方）
--   ・クローズ後に出す「動作確認待ち」の印（operation_check_required・KAIZEN202612-017）は変えない
-- ============================================================

alter table sprint_tickets
  add column if not exists accept_env text;

comment on column sprint_tickets.accept_env is
  '受入待ち（status = verifying）のときの、反映された環境の名前（dev・stg・main・production など）。空は環境が分からない受入待ち';

create or replace function clear_accept_env_on_status_change()
returns trigger
language plpgsql
as $$
begin
  if new.status is distinct from 'verifying' and new.accept_env is not null then
    new.accept_env := null;
  end if;
  return new;
end
$$;

drop trigger if exists trg_clear_accept_env_on_status_change on sprint_tickets;
create trigger trg_clear_accept_env_on_status_change
  before update of status on sprint_tickets
  for each row
  execute function clear_accept_env_on_status_change();

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';
