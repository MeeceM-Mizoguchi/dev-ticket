-- ============================================================
-- ENHA2-060-7 タスク機能（ENHA2-032）のテーブルと関数を削除する
-- Run in: Supabase Dashboard → SQL Editor → New query
--
-- ！！ 元に戻せません。実行する順番を守ってください ！！
--   1. ENHA2-060 をリリースする（画面とソースからタスク機能が無くなり、依頼リストに置き換わる）
--   2. 本番で依頼リストが動くことを確かめる
--   3. そのあとで、この SQL を実行する
--
--   ・タスク（tasks）と共有（task_shares）のデータは、書き出さずに削除する
--   ・この SQL を実行する前なら、前のバージョンに戻せばタスク機能も戻る。実行したあとは戻らない
--   ・テーブルに付いていたポリシー・インデックス・制約は、テーブルと一緒に消える
--   ・関数 is_task_shared_with_me・is_task_owner は tasks のポリシーだけが使っていたので、テーブルのあとに消す
--   ・tasks のポリシーが task_shares を参照しているので、2つのテーブルは1つの文でまとめて消す
--   ・cascade は付けない（ほかに頼っているものがあれば、消さずにエラーで止まる）
--   ・冪等: 何度実行しても安全（2回目以降は何もしない）
-- ============================================================

begin;

-- tasks と task_shares は互いに参照している（共有 → タスクの外部キー、タスクのポリシー → 共有）ので、まとめて消す
drop table if exists public.task_shares, public.tasks;

drop function if exists public.is_task_shared_with_me(uuid);
drop function if exists public.is_task_owner(uuid);

commit;
