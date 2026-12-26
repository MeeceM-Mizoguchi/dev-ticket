-- ============================================================
-- KAIZEN202612-093 チケットのステータス「動作確認待ち」
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・ステータスの値の制限（sprint_tickets_status_check）に、次の1つを足す
--       verifying … 動作確認待ち。マージは済んだが、受入条件の確認（検証環境・本番・外部の準備が要るもの）だけが
--                   残っているとき。「AIで実装」の AI が ticket-status で付ける。人は画面から付け外しできる
--     今の値（add_ticket_status_implemented_paused_KAIZEN202612-091.sql の14個）はすべて残す
--   ・クローズ後に出す「動作確認待ち」の印（operation_check_required・KAIZEN202612-017）とは別のもの。
--     こちらはまだクローズしていない状態を表すステータス
-- ============================================================

alter table sprint_tickets drop constraint if exists sprint_tickets_status_check;
alter table sprint_tickets add constraint sprint_tickets_status_check
  check (status in (
    'todo','in-progress','in-review','review-done','stg-test','uat',
    'done','closed','waiting-release','released',
    'on-hold','withdrawn',
    'implemented','paused',
    'verifying'
  ));
