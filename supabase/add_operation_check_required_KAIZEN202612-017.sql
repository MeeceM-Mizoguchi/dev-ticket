-- ============================================================
-- KAIZEN202612-017 動作確認待ちの表示
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・クローズ後に「動作確認」ボタンを押すまで「動作確認待ち」を出すかを、チケットごとに持つ
--       true  … 出す（動作確認ボタンを押すと is_operation_verified = true になり、消える）
--       false … 出さない
--       null  … まだ決まっていない（この SQL より前のチケット。何も出さない）
--   ・人が手で進めたチケット … 親チケットがクローズ（released）になったときに、null なら true にする（下のトリガー）
--   ・AIで実装するチケット   … 手順をコピーしたときに、画面が「クローズ後に動作確認する」のチェックの値を入れる。
--                              値が入っているので、クローズになってもトリガーは変えない
--   ・過去のクローズのチケットは null のまま（何も出さない）
-- ============================================================

alter table sprint_tickets
  add column if not exists operation_check_required boolean;

-- 画面・一括操作・リリース日の自動クローズ・本番反映の自動クローズ・API の、どの経路でクローズしても同じに決める
create or replace function set_operation_check_required_on_close()
returns trigger
language plpgsql
as $$
begin
  if new.status = 'released'
     and old.status is distinct from 'released'
     and new.parent_id is null
     and new.operation_check_required is null then
    new.operation_check_required := true;
  end if;
  return new;
end
$$;

drop trigger if exists trg_set_operation_check_required_on_close on sprint_tickets;
create trigger trg_set_operation_check_required_on_close
  before update of status on sprint_tickets
  for each row
  execute function set_operation_check_required_on_close();

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';
