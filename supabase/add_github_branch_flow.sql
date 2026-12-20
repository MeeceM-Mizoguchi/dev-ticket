-- ENHA2-061-1 GitHub連携：dev・stg・main・production のブランチの流れと、ブランチの中のチケットの記録
--
-- これまでPRとチケットの対応は、ブランチ名・PRのタイトルに書かれた番号（detectWbs）と、
-- 1ブランチ1チケットの記録（ticket_github_branches）で決めていた。
-- 1本の開発ブランチに複数のチケットが入る形・複数の開発ブランチを1本にまとめる形を扱うため、次の表を作る。
--
--   github_flow_repos          … リポジトリごとの状態（本番のブランチ・今あるブランチを取り込んだ日時・画面を新しくする目印）
--   github_flow_branches       … ブランチ（dev＝開発ブランチ／bundle＝まとめのブランチ／hotfix＝main・production に直接入れる一時的なもの）
--   github_flow_branch_tickets … ブランチの中のチケット
--   github_flow_branch_members … まとめのブランチの中の開発ブランチ
--   github_flow_merges         … PRとマージの記録（どこからどこへ・いつ・直接入れたか・コンフリクトで止まったか）
--
-- 書き込みはサーバー（service_role）だけ。この表が無い環境では、サーバーは今までどおり番号で紐づける。
-- 何度流しても同じ結果になるように書いてある。

create table if not exists github_flow_repos (
  project_id      text not null references projects(id) on delete cascade,
  repo            text not null,               -- "owner/name"
  prod_branch     text,                        -- デプロイの記録から分かった本番のブランチ。分からなければ null
  prod_help       jsonb,                       -- 分からないときの直し方・理由（画面のモーダルに出す材料）
  prod_checked_at timestamptz,
  adopted_at      timestamptz,                 -- 今ある feature/〈番号〉 のブランチと開いているPRを取り込んだ日時
  changed_at      timestamptz not null default now(), -- マージ・PRの知らせのたびに進める。開いている画面はこれを見て読み直す
  primary key (project_id, repo)
);

create table if not exists github_flow_branches (
  id              bigserial primary key,
  project_id      text not null references projects(id) on delete cascade,
  repo            text not null,
  name            text not null,
  kind            text not null default 'dev',
  parent_branch   text not null default '',    -- 最初に入れる親（dev・stg・main・production）
  base_sha        text,                        -- 作ったときの分岐元のコミット。まだ何も入っていないブランチを見分ける
  head_sha        text,                        -- 最後に見た先頭のコミット。ブランチを消したあとも、どこに入ったかを調べられるように残す
  contained       jsonb not null default '{}'::jsonb, -- 親に入っているかを調べた控え（コミット → 親 → 'yes'、入っていなければそのときの親の先頭）
  created_by      uuid,
  created_by_name text,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  deleted_at      timestamptz,                 -- GitHub から消えた（消した）日時
  unique (project_id, repo, name)
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'github_flow_branches_kind_chk') then
    alter table github_flow_branches add constraint github_flow_branches_kind_chk
      check (kind in ('dev', 'bundle', 'hotfix'));
  end if;
end $$;

create table if not exists github_flow_branch_tickets (
  branch_id      bigint not null references github_flow_branches(id) on delete cascade,
  ticket_id      text not null,
  project_id     text not null references projects(id) on delete cascade,
  -- このチケットの変更をブランチに入れ終えた（PRを作った）日時。
  -- 空のあいだは実装中。同じブランチの別のチケットが先に進んでも、一緒に進めない
  implemented_at timestamptz,
  implemented_sha text,                        -- そのときのブランチの先頭のコミット。PRを使わずに入ったかを調べるのに使う
  created_at     timestamptz not null default now(),
  primary key (branch_id, ticket_id)
);
create index if not exists idx_github_flow_branch_tickets_ticket
  on github_flow_branch_tickets (project_id, ticket_id);

create table if not exists github_flow_branch_members (
  bundle_id   bigint not null references github_flow_branches(id) on delete cascade,
  branch_id   bigint not null references github_flow_branches(id) on delete cascade,
  project_id  text not null references projects(id) on delete cascade,
  created_at  timestamptz not null default now(),
  primary key (bundle_id, branch_id)
);

create table if not exists github_flow_merges (
  id             bigserial primary key,
  project_id     text not null references projects(id) on delete cascade,
  repo           text not null,
  pr_number      integer not null,
  source_branch  text not null,                -- どこから（開発ブランチ・まとめのブランチ・親のブランチ）
  target_branch  text not null,                -- どこへ
  head_branch    text not null,                -- PRのブランチ。コンフリクトを直すためのブランチを使ったときは source_branch と違う
  head_sha       text,
  state          text not null default 'open',
  direct         boolean not null default false, -- 一時的なブランチ（hotfix）で main・production に直接入れた
  pull_down      boolean not null default false, -- 直接入れた直しを下の親に取り込むためのマージ
  ticket_ids     text[] not null default '{}', -- このPRに入っているチケット
  merge_sha      text,
  message        text,                         -- 止まった理由
  actor_name     text,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now(),
  merged_at      timestamptz,
  unique (project_id, repo, pr_number)
);

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'github_flow_merges_state_chk') then
    alter table github_flow_merges add constraint github_flow_merges_state_chk
      check (state in ('open', 'conflict', 'merged', 'closed'));
  end if;
end $$;

-- 権限（RLS）。参照はプロジェクトにアクセスできる人。書き込みはサーバー（service_role）だけ
-- （ticket_github_branches と同じ形）
do $do$
declare
  t text;
begin
  foreach t in array array[
    'github_flow_repos', 'github_flow_branches', 'github_flow_branch_tickets',
    'github_flow_branch_members', 'github_flow_merges'
  ] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('drop policy if exists %I on public.%I', t || '_select', t);
    execute format('create policy %I on public.%I for select using (can_access_project(project_id))', t || '_select', t);
    if to_regprocedure('public.my_project_ids()') is null then
      raise notice 'skip: my_project_ids() が未作成のため RESTRICTIVE ポリシーは張りません';
    else
      execute format('drop policy if exists %I on public.%I', 'dt_rls_' || t || '_project', t);
      execute format(
        'create policy %I on public.%I as restrictive for all '
        || 'using (project_id in (select mp.project_id from public.my_project_ids() mp)) '
        || 'with check (project_id in (select mp.project_id from public.my_project_ids() mp))',
        'dt_rls_' || t || '_project', t);
    end if;
  end loop;
end
$do$;
