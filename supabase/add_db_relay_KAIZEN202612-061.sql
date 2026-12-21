-- ============================================================
-- KAIZEN202612-061 外からつなげない AWS の RDS・Aurora に、AWS の中の中継役（Lambda）を通して SQL を流す
-- Run in: Supabase Dashboard → SQL Editor → New query
-- add_db_settings_KAIZEN202612-060.sql のあとに実行する
-- 冪等: 何度実行しても安全
--
--   vercel_db_targets に、中継役の分の列を足す
--     relay_setup  … 中継役の設定の手順の進み具合と、入力した値（パスワードは入れない）。null なら、直接つなぐ接続先
--                    { step, region, vpcId, subnetIds, securityGroupId, host, port, database, user }
--     relay_cipher … 中継役の URL と、依頼に付ける署名の秘密の値（暗号化して入れる）
--   DB のパスワードは、今までどおり sql_cipher（接続文字列。暗号化）に入れる
--
-- 表の権限は変えない（vercel_db_targets は、画面（anon / authenticated）からは読み書きできない）。
-- 実行する前は、接続先の登録で「中継役を通す」が出ないだけで、今までの動きは変わらない。
-- ============================================================

alter table public.vercel_db_targets
  add column if not exists relay_setup jsonb,
  add column if not exists relay_cipher text;

notify pgrst, 'reload schema';
