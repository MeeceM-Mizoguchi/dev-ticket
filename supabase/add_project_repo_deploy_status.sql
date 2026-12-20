-- KAIZEN202612-013-4 GitHub連携：本番反映の確認をリポジトリごとに行う
--
-- 本番反映の観測結果（project_deploy_status）は、プロジェクトに1行（メインのリポジトリの分）だった。
-- 2本目以降のリポジトリ（project_github_repos に登録したもの）の観測結果を、リポジトリごとに残す表を作る。
--
--   メインのリポジトリ … 今までどおり project_deploy_status（project_id で1行）
--   2本目以降          … project_repo_deploy_status（project_id と repo で1行）
--
-- 列は project_deploy_status と同じ。書き込みはサーバー（service_role）だけ。
-- この表が無い環境では、2本目以降のリポジトリの観測結果を残さず、Slack への通知もしない
-- （同じ状態で何度も通知しないための記録を残せないため）。
--
-- add_project_github_repos.sql のあとに流す。何度流しても同じ結果になるように書いてある。

create table if not exists project_repo_deploy_status (
  project_id     text not null references projects(id) on delete cascade,
  repo           text not null,                 -- "owner/name"（project_github_repos.repo_full_name）
  checked_at     timestamptz,
  -- not-configured / in-sync / behind / unreachable / unknown / error
  state          text not null default 'not-configured',
  ok             boolean not null default false,
  deployed_ref   text,
  deployed_sha   text,
  head_sha       text,
  head_message   text,
  head_committed_at timestamptz,
  behind_by      integer not null default 0,
  behind_since   timestamptz,
  pending_pulls  jsonb not null default '[]'::jsonb,
  pending_tickets jsonb not null default '[]'::jsonb,
  check_state    text,
  check_summary  text,
  check_detail   jsonb not null default '[]'::jsonb,
  check_unavailable jsonb not null default '[]'::jsonb,
  message        text,
  error          text,
  alerted_level  text not null default 'none',   -- none / slack / critical
  alerted_sha    text,
  alerted_at     timestamptz,
  updated_at     timestamptz not null default now(),
  primary key (project_id, repo)
);

create index if not exists idx_project_repo_deploy_status_state
  on project_repo_deploy_status (state);

-- 参照はプロジェクトにアクセスできる人。書き込みはサーバー(service_role)だけ（project_deploy_status と同じ）
alter table project_repo_deploy_status enable row level security;

drop policy if exists project_repo_deploy_status_select on project_repo_deploy_status;
create policy project_repo_deploy_status_select on project_repo_deploy_status
  for select using (can_access_project(project_id));

do $do$
begin
  if to_regprocedure('public.my_project_ids()') is null then
    raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    return;
  end if;
  drop policy if exists dt_rls_project_repo_deploy_status_project on public.project_repo_deploy_status;
  create policy dt_rls_project_repo_deploy_status_project on public.project_repo_deploy_status
    as restrictive for all
    using (project_id in (select mp.project_id from public.my_project_ids() mp))
    with check (project_id in (select mp.project_id from public.my_project_ids() mp));
end
$do$;
