-- ============================================================
-- KAIZEN202612-105 GitHub の自動処理（DB のマイグレーション）が動かなかったときに、人が手で流す SQL をチケットに残す
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
-- 前提: add_knowledge_ai.sql（can_access_project）を実行済みであること
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・ticket_manual_sqls を作る。AI が POST /api/v1/ticket-manual-sql で送った「手で流す SQL」を1回ごとに1行で持つ
--       - GitHub の無料の枠が尽きて、DB に変更を当てる自動処理（マイグレーション）が始まらなかったときに、
--         AI が手元で作った SQL・流す先・流す前と後の版・流したあとに確かめる select・始まらなかった自動処理の URL
--   ・RLS：読めるのはそのプロジェクトにアクセスできる人だけ。書くのはサーバー（service_role の API）だけ
--
-- 実行する前は、ticket-manual-sql は保存できずにエラーを返し、チケットの詳細に「手で流す SQL」の欄は出ない。
-- ============================================================

create table if not exists public.ticket_manual_sqls (
  id             uuid primary key default gen_random_uuid(),
  ticket_id      text not null references public.sprint_tickets(id) on delete cascade,
  project_id     text not null references public.projects(id) on delete cascade,
  -- 流す先。GitHub の Environment の名前（例：staging）
  environment    text not null,
  -- マージしたブランチ（例：main）
  branch         text not null,
  -- そのまま貼って1回で流せる SQL の全文
  sql            text not null,
  -- 流す前の版・流したあとの版（Alembic の版など。無いときは null）
  version_from   text,
  version_to     text,
  -- 流したあとに確かめる select と、何と出れば成功か
  verify_sql     text,
  verify_expect  text,
  -- 始まらなかった GitHub の自動処理の URL
  run_url        text,
  -- 送った APIキーを発行した人の名前（api_keys.created_by と同じ profiles.name）
  created_by     text,
  created_at     timestamptz not null default now()
);

comment on table public.ticket_manual_sqls is
  'GitHub の自動処理（DB のマイグレーション）が始まらなかったときに、人が手で流す SQL（KAIZEN202612-105）。POST /api/v1/ticket-manual-sql が書く';

create index if not exists idx_ticket_manual_sqls_ticket on public.ticket_manual_sqls (ticket_id, created_at desc);

alter table public.ticket_manual_sqls enable row level security;

drop policy if exists ticket_manual_sqls_select on public.ticket_manual_sqls;
create policy ticket_manual_sqls_select on public.ticket_manual_sqls
  for select using (can_access_project(project_id));

-- プロジェクト境界の RESTRICTIVE ポリシー（fix_project_level_rls_BRU14-001.sql と同じ形）
do $do$
begin
  if to_regprocedure('public.my_project_ids()') is null then
    raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    return;
  end if;
  drop policy if exists dt_rls_ticket_manual_sqls_project on public.ticket_manual_sqls;
  create policy dt_rls_ticket_manual_sqls_project on public.ticket_manual_sqls
    as restrictive for all
    using (project_id in (select mp.project_id from public.my_project_ids() mp))
    with check (project_id in (select mp.project_id from public.my_project_ids() mp));
end
$do$;

notify pgrst, 'reload schema';
