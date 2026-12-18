-- ============================================================
-- KAIZEN202612-038 依頼リスト：自分が書いたログを、登録したあとに編集・削除できるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・work_request_logs に updated_at（最後に本文を直した日時）を足す。「（編集済み）」の表示に使う
--     すでにあるログは updated_at = created_at にそろえる（直していないログに「（編集済み）」を出さない）
--   ・更新のときに updated_at を入れ直すトリガーを足す（add_wbs_item_logs.sql の trg_wbs_item_logs_before_update と同じ形）
--   ・権限・RLS は変えない（書き込みは今と同じく service_role の API だけ）
-- ============================================================

-- ── 列 ────────────────────────────────────────────────────────
-- 列を足した1回目だけ、すでにあるログの updated_at を created_at にそろえる
do $$
begin
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'work_request_logs' and column_name = 'updated_at'
  ) then
    alter table public.work_request_logs add column if not exists updated_at timestamptz not null default now();
    update public.work_request_logs set updated_at = created_at;
  end if;
end
$$;

-- ── 更新のときの決まり ─────────────────────────────────────────
-- どの依頼の・どの種類の・いつ書いたログかは変えさせない。
-- updated_at は本文が変わったときだけ入れ直す。
-- （書いた人が退会して author_id が null になる更新（外部キーの on delete set null）では、
--   「（編集済み）」を出さないため。author_id はこの更新を止めないよう、ここでは戻さない）
create or replace function public.work_request_logs_before_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.request_id := old.request_id;
  new.kind       := old.kind;
  new.created_at := old.created_at;
  if new.body is distinct from old.body then
    new.updated_at := now();
  else
    new.updated_at := old.updated_at;
  end if;
  return new;
end
$$;

drop trigger if exists trg_work_request_logs_before_update on public.work_request_logs;
create trigger trg_work_request_logs_before_update
  before update on public.work_request_logs
  for each row execute function public.work_request_logs_before_update();

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';
