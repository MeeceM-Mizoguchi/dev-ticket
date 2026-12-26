-- ============================================================
-- KAIZEN202612-097 「AIで実装」で手順をコピーしたときの条件を、チケットごとに残す
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・ai_implement_conditions を作る。「AIで実装」で手順をコピーしたとき、チケットごとに1行（最新の条件）を残す。
--     コメントの「⋯」の「この返信で実装を続ける」は、ここに残した条件で続きの手順書を作る
--   ・condition … どこまでやるか・最後に進めるステータス・リポジトリ・入れ先と開発ブランチ・マージ・SQL の自動実行・
--     クローズ後に動作確認するか（画面が書く JSON）。APIキーは id（api_key_id）だけを残し、平文は残さない
--   ・同じチケットでコピーし直したら、行を上書きする（チケットごとに1行）
--   ・RLS：そのプロジェクトにアクセスできる人だけが読み書きできる
--
-- 実行する前は、コピーしても条件は残らず、「この返信で実装を続ける」は「前回の条件が残っていません」と出る。
-- ============================================================

create table if not exists public.ai_implement_conditions (
  id           bigserial primary key,
  project_id   text not null references public.projects(id) on delete cascade,
  ticket_id    text not null,
  wbs          text not null,
  condition    jsonb not null,
  api_key_id   uuid,
  copied_by    text,
  copied_at    timestamptz not null default now(),
  unique (ticket_id)
);

comment on table public.ai_implement_conditions is
  '「AIで実装」で手順をコピーしたときの条件（チケットごとに最新の1行）。「この返信で実装を続ける」で使う（KAIZEN202612-097）';

create index if not exists idx_ai_implement_conditions_project
  on public.ai_implement_conditions (project_id, ticket_id);

alter table public.ai_implement_conditions enable row level security;

drop policy if exists ai_implement_conditions_select on public.ai_implement_conditions;
create policy ai_implement_conditions_select on public.ai_implement_conditions
  for select using (can_access_project(project_id));

drop policy if exists ai_implement_conditions_insert on public.ai_implement_conditions;
create policy ai_implement_conditions_insert on public.ai_implement_conditions
  for insert with check (can_access_project(project_id));

drop policy if exists ai_implement_conditions_update on public.ai_implement_conditions;
create policy ai_implement_conditions_update on public.ai_implement_conditions
  for update using (can_access_project(project_id)) with check (can_access_project(project_id));

-- プロジェクト境界の RESTRICTIVE ポリシー（fix_project_level_rls_BRU14-001.sql と同じ形）
do $do$
begin
  if to_regprocedure('public.my_project_ids()') is null then
    raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    return;
  end if;
  drop policy if exists dt_rls_ai_implement_conditions_project on public.ai_implement_conditions;
  create policy dt_rls_ai_implement_conditions_project on public.ai_implement_conditions
    as restrictive for all
    using (project_id in (select mp.project_id from public.my_project_ids() mp))
    with check (project_id in (select mp.project_id from public.my_project_ids() mp));
end
$do$;

notify pgrst, 'reload schema';
