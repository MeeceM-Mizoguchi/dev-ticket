-- KAIZEN202612-013-1 GitHub連携：1つのプロジェクトに複数のリポジトリを登録する
--
-- これまでリポジトリは projects.github_repo_full_name の1列で、1プロジェクトに1本だけだった。
-- フロント・基幹・インフラのように複数のリポジトリを扱う開発のため、プロジェクトごとのリポジトリの表を作る。
--
--   project_github_repos … プロジェクトに登録したリポジトリ（表示名・既定ブランチ・並び順・メインの印・本番反映の確認の設定）
--   ticket_github_links / ticket_github_link_candidates に repo 列 … 別のリポジトリの同じ番号のPRを区別する
--
-- projects.github_repo_full_name などの今の列は消さない。メインのリポジトリの写しとして残す
-- （画面とサーバーは、この表が無い・行が無いときに今の列を読む。更新前の画面もそのまま動く）。
--
-- 何度流しても同じ結果になるように書いてある。

-- ── 1) プロジェクトのリポジトリ ─────────────────────────────────
create table if not exists project_github_repos (
  id                   bigserial primary key,
  project_id           text not null references projects(id) on delete cascade,
  repo_full_name       text not null,                 -- "owner/name"
  default_branch       text,
  display_name         text,                          -- 例：フロント・基幹・インフラ。空ならリポジトリ名で表示する
  sort_order           integer not null default 0,
  is_main              boolean not null default false, -- 指定が無いときに使うリポジトリ
  deploy_check_url     text,
  deploy_check_key     text,
  deploy_check_mode    text not null default 'off',
  links_backfilled_at  timestamptz,                   -- 過去PRの穴埋めを実行した日時（リポジトリごとに1回）
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now(),
  unique (project_id, repo_full_name)
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'project_github_repos_deploy_check_mode_chk') then
    alter table project_github_repos add constraint project_github_repos_deploy_check_mode_chk
      check (deploy_check_mode in ('off', 'warn', 'gate'));
  end if;
end $$;

-- メインは1プロジェクトに1本だけ
create unique index if not exists uq_project_github_repos_main
  on project_github_repos (project_id) where is_main;
create index if not exists idx_project_github_repos_project
  on project_github_repos (project_id, sort_order, id);
create index if not exists idx_project_github_repos_repo
  on project_github_repos (repo_full_name);

-- 権限（RLS）。projects の更新と同じく、プロジェクトを見られる人が読み書きできる
-- （設定画面・プロジェクト設定は projects を画面から直接更新している。同じ人が同じ画面からこの表も書く）。
-- 他のプロジェクトの行は RESTRICTIVE ポリシーで見せない（ticket_github_branches と同じ形）。
alter table project_github_repos enable row level security;

drop policy if exists project_github_repos_select on project_github_repos;
create policy project_github_repos_select on project_github_repos
  for select using (can_access_project(project_id));
drop policy if exists project_github_repos_insert on project_github_repos;
create policy project_github_repos_insert on project_github_repos
  for insert with check (can_access_project(project_id));
drop policy if exists project_github_repos_update on project_github_repos;
create policy project_github_repos_update on project_github_repos
  for update using (can_access_project(project_id)) with check (can_access_project(project_id));
drop policy if exists project_github_repos_delete on project_github_repos;
create policy project_github_repos_delete on project_github_repos
  for delete using (can_access_project(project_id));

do $do$
begin
  if to_regprocedure('public.my_project_ids()') is null then
    raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    return;
  end if;
  drop policy if exists dt_rls_project_github_repos_project on public.project_github_repos;
  create policy dt_rls_project_github_repos_project on public.project_github_repos
    as restrictive for all
    using (project_id in (select mp.project_id from public.my_project_ids() mp))
    with check (project_id in (select mp.project_id from public.my_project_ids() mp));
end
$do$;

-- 今のリポジトリを、メインの1行として写す（既に行があるプロジェクトには足さない）
insert into project_github_repos (
  project_id, repo_full_name, default_branch, sort_order, is_main,
  deploy_check_url, deploy_check_key, deploy_check_mode, links_backfilled_at
)
select
  p.id, p.github_repo_full_name, p.github_default_branch, 0, true,
  p.deploy_check_url, p.deploy_check_key, coalesce(p.deploy_check_mode, 'off'),
  case when p.github_links_backfilled_repo = p.github_repo_full_name then p.github_links_backfilled_at end
from projects p
where p.github_repo_full_name is not null
  and p.github_repo_full_name <> ''
  and not exists (select 1 from project_github_repos r where r.project_id = p.id);

-- ── 2) PRの紐付けにリポジトリ名を持たせる ─────────────────────────
-- 一意の条件が「プロジェクト・チケット・種類・番号」のままだと、
-- フロントの #12 と基幹の #12 を同じチケットに紐付けられない。
alter table ticket_github_links          add column if not exists repo text not null default '';
alter table ticket_github_link_candidates add column if not exists repo text not null default '';

-- 今の行は、そのプロジェクトのリポジトリのもの（今まで1プロジェクト1本だったため）
update ticket_github_links l
   set repo = p.github_repo_full_name
  from projects p
 where l.project_id = p.id and l.repo = '' and coalesce(p.github_repo_full_name, '') <> '';
update ticket_github_link_candidates c
   set repo = p.github_repo_full_name
  from projects p
 where c.project_id = p.id and c.repo = '' and coalesce(p.github_repo_full_name, '') <> '';

-- 一意の条件を張り替える。今の制約は名前を付けずに作ったので、列の組み合わせで探して外す
do $$
declare
  t text;
  c record;
begin
  foreach t in array array['ticket_github_links', 'ticket_github_link_candidates'] loop
    for c in
      select con.conname
        from pg_constraint con
       where con.conrelid = to_regclass('public.' || t)
         and con.contype = 'u'
         and (select array_agg(att.attname::text order by att.attname)
                from unnest(con.conkey) k
                join pg_attribute att on att.attrelid = con.conrelid and att.attnum = k)
             = array['kind', 'number', 'project_id', 'ticket_id']
    loop
      execute format('alter table public.%I drop constraint %I', t, c.conname);
    end loop;
  end loop;

  if not exists (select 1 from pg_constraint where conname = 'ticket_github_links_repo_uq') then
    alter table ticket_github_links add constraint ticket_github_links_repo_uq
      unique (project_id, ticket_id, kind, repo, number);
  end if;
  if not exists (select 1 from pg_constraint where conname = 'ticket_github_link_candidates_repo_uq') then
    alter table ticket_github_link_candidates add constraint ticket_github_link_candidates_repo_uq
      unique (project_id, ticket_id, kind, repo, number);
  end if;
end $$;
