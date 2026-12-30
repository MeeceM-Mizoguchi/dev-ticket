-- ============================================================
-- KAIZEN202612-112 ブランチの名前を変えたときに、Dev Ticket の記録に残っている古いブランチ名を新しい名前に書き換える
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全（関数を作り直すだけ。表・列は足さない）
--
--   ・api/github/[resource].ts の flow-rename が、GitHub でブランチの名前を変えたあとに呼ぶ。
--     1回の呼び出しで全部の表を書き換える（途中で失敗したら全部取り消され、一部だけ新しい名前になる状態を残さない）
--   ・書き換える列：
--       github_flow_branches.name・parent_branch・contained（中の親の名前）
--       github_flow_merges.source_branch・target_branch
--         （head_branch は書き換えない。マージ済みの PR は GitHub でも古い名前のまま残るので、記録も合わせる。
--           名前を変えられるのは開いた PR が無いときだけなので、開いた PR の head_branch は無い）
--       github_flow_repos.envs（名前・次に進む先）・env_urls・env_places・prod_help の urls・prod_branch・last_branch
--       ticket_github_branches.branch_name・base_branch
--       vercel_env_dbs.branch・db_sql_envs.branch・server_targets.branch・server_sends.branch・vercel_db_sql_runs.branch
--       projects.github_default_branch・project_github_repos.default_branch（既定ブランチの名前を変えたとき）
--       p_tickets が true のとき：sprint_tickets.implemented_branch・accept_env、ticket_manual_sqls.branch
--         （これらはリポジトリを持たない。同じプロジェクトのほかのリポジトリに同じ名前の環境があるときは、呼び出し側が false にする）
--   ・まだ作られていない表・列（前の SQL を実行していないとき）は飛ばす
--   ・p_dry が true なら何も変えずに返す（関数があるかを、GitHub の名前を変える前に確かめるため）
-- ============================================================

create or replace function flow_rename_key(j jsonb, p_old text, p_new text)
returns jsonb
language sql
immutable
as $$
  select case
    when j is null or jsonb_typeof(j) <> 'object' or not (j ? p_old) then j
    else (j - p_old) || jsonb_build_object(p_new, j -> p_old)
  end
$$;

create or replace function rename_flow_branch(
  p_project_id text, p_org_id text, p_repo text, p_old text, p_new text, p_tickets boolean, p_dry boolean default false
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  n integer;
  done jsonb := '{}'::jsonb;
  has_col boolean;
begin
  if coalesce(p_old, '') = '' or coalesce(p_new, '') = '' or p_old = p_new then
    raise exception 'rename_flow_branch: ブランチ名が不正です';
  end if;
  if p_dry then
    return jsonb_build_object('dry', true);
  end if;

  -- 開発ブランチ・まとめのブランチの記録
  update github_flow_branches set name = p_new, updated_at = now()
   where project_id = p_project_id and repo = p_repo and name = p_old;
  get diagnostics n = row_count; done := done || jsonb_build_object('branches', n);
  update github_flow_branches set parent_branch = p_new, updated_at = now()
   where project_id = p_project_id and repo = p_repo and parent_branch = p_old;
  get diagnostics n = row_count; done := done || jsonb_build_object('parents', n);
  update github_flow_branches b
     set contained = (select coalesce(jsonb_object_agg(c.key, flow_rename_key(c.value, p_old, p_new)), '{}'::jsonb) from jsonb_each(b.contained) c)
   where b.project_id = p_project_id and b.repo = p_repo and jsonb_typeof(b.contained) = 'object'
     and exists (select 1 from jsonb_each(b.contained) c where jsonb_typeof(c.value) = 'object' and c.value ? p_old);

  -- マージの記録
  update github_flow_merges set source_branch = p_new, updated_at = now()
   where project_id = p_project_id and repo = p_repo and source_branch = p_old;
  get diagnostics n = row_count; done := done || jsonb_build_object('merges_from', n);
  update github_flow_merges set target_branch = p_new, updated_at = now()
   where project_id = p_project_id and repo = p_repo and target_branch = p_old;
  get diagnostics n = row_count; done := done || jsonb_build_object('merges_to', n);

  -- リポジトリごとの設定
  update github_flow_repos set prod_branch = p_new where project_id = p_project_id and repo = p_repo and prod_branch = p_old;
  update github_flow_repos set prod_help = jsonb_set(prod_help, '{urls}', flow_rename_key(prod_help -> 'urls', p_old, p_new))
   where project_id = p_project_id and repo = p_repo and jsonb_typeof(prod_help -> 'urls') = 'object' and (prod_help -> 'urls') ? p_old;
  select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'github_flow_repos' and column_name = 'envs') into has_col;
  if has_col then
    update github_flow_repos r
       set envs = (
         select coalesce(jsonb_agg(
           jsonb_build_object(
             'name', case when x.e ->> 'name' = p_old then p_new else x.e ->> 'name' end,
             'next', case when x.e ->> 'next' = p_old then p_new else coalesce(x.e ->> 'next', '') end
           ) order by x.i), '[]'::jsonb)
           from jsonb_array_elements(r.envs) with ordinality as x(e, i))
     where r.project_id = p_project_id and r.repo = p_repo and jsonb_typeof(r.envs) = 'array'
       and exists (select 1 from jsonb_array_elements(r.envs) e where e ->> 'name' = p_old or e ->> 'next' = p_old);
    get diagnostics n = row_count; done := done || jsonb_build_object('envs', n);
  end if;
  select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'github_flow_repos' and column_name = 'env_urls') into has_col;
  if has_col then
    update github_flow_repos set env_urls = flow_rename_key(env_urls, p_old, p_new)
     where project_id = p_project_id and repo = p_repo and jsonb_typeof(env_urls) = 'object' and env_urls ? p_old;
  end if;
  select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'github_flow_repos' and column_name = 'env_places') into has_col;
  if has_col then
    update github_flow_repos set env_places = flow_rename_key(env_places, p_old, p_new)
     where project_id = p_project_id and repo = p_repo and jsonb_typeof(env_places) = 'object' and env_places ? p_old;
  end if;
  select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'github_flow_repos' and column_name = 'last_branch') into has_col;
  if has_col then
    update github_flow_repos set last_branch = p_new where project_id = p_project_id and repo = p_repo and last_branch = p_old;
  end if;

  -- チケットのブランチ（新しい名前の古い記録が残っていれば消す。同じ名前のブランチは1本しか無いため）
  if to_regclass('public.ticket_github_branches') is not null then
    delete from ticket_github_branches where project_id = p_project_id and repo = p_repo and branch_name = p_new;
    update ticket_github_branches set branch_name = p_new where project_id = p_project_id and repo = p_repo and branch_name = p_old;
    get diagnostics n = row_count; done := done || jsonb_build_object('ticket_branches', n);
    update ticket_github_branches set base_branch = p_new where project_id = p_project_id and repo = p_repo and base_branch = p_old;
  end if;

  -- 環境ごとの設定（つなぐ DB・SQL を流す DB・サーバーへの反映）
  if to_regclass('public.vercel_env_dbs') is not null then
    update vercel_env_dbs set branch = p_new where organization_id = p_org_id and repo = p_repo and branch = p_old;
    get diagnostics n = row_count; done := done || jsonb_build_object('env_dbs', n);
  end if;
  if to_regclass('public.db_sql_envs') is not null then
    update db_sql_envs set branch = p_new where organization_id = p_org_id and repo = p_repo and branch = p_old;
    get diagnostics n = row_count; done := done || jsonb_build_object('sql_envs', n);
  end if;
  if to_regclass('public.server_targets') is not null then
    update server_targets set branch = p_new where project_id = p_project_id and repo = p_repo and branch = p_old;
    get diagnostics n = row_count; done := done || jsonb_build_object('server_targets', n);
  end if;
  if to_regclass('public.server_sends') is not null then
    update server_sends set branch = p_new where project_id = p_project_id and repo = p_repo and branch = p_old;
  end if;
  if to_regclass('public.vercel_db_sql_runs') is not null and to_regclass('public.vercel_db_targets') is not null then
    update vercel_db_sql_runs set branch = p_new
     where branch = p_old and target_id in (select t.id from vercel_db_targets t where t.organization_id = p_org_id and t.repo = p_repo);
  end if;

  -- 既定ブランチの名前を変えたとき
  update projects set github_default_branch = p_new
   where id = p_project_id and github_repo_full_name = p_repo and github_default_branch = p_old;
  if to_regclass('public.project_github_repos') is not null then
    update project_github_repos set default_branch = p_new
     where project_id = p_project_id and repo_full_name = p_repo and default_branch = p_old;
  end if;

  -- チケットの「実装完了 (環境)」「受入待ち(環境)」と、手で流してもらう SQL のブランチ
  if p_tickets then
    select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sprint_tickets' and column_name = 'implemented_branch') into has_col;
    if has_col then
      update sprint_tickets set implemented_branch = p_new
       where implemented_branch = p_old and sprint_id in (select s.id from sprints s where s.project_id = p_project_id);
      get diagnostics n = row_count; done := done || jsonb_build_object('implemented', n);
    end if;
    select exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sprint_tickets' and column_name = 'accept_env') into has_col;
    if has_col then
      update sprint_tickets set accept_env = p_new
       where accept_env = p_old and sprint_id in (select s.id from sprints s where s.project_id = p_project_id);
      get diagnostics n = row_count; done := done || jsonb_build_object('accept', n);
    end if;
    if to_regclass('public.ticket_manual_sqls') is not null then
      update ticket_manual_sqls set branch = p_new where project_id = p_project_id and branch = p_old;
    end if;
  end if;

  -- 開いている画面に読み直させる
  update github_flow_repos set changed_at = now() where project_id = p_project_id and repo = p_repo;
  return done;
end
$$;

revoke all on function rename_flow_branch(text, text, text, text, text, boolean, boolean) from public, anon, authenticated;
grant execute on function rename_flow_branch(text, text, text, text, text, boolean, boolean) to service_role;

notify pgrst, 'reload schema';
