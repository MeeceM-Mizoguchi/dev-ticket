-- ============================================================
-- KAIZEN202612-036 WBS：DB の決まり（RLS）でも、個別プロジェクト権限の WBS（wbsPermission）を効かせる
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- ── 何が起きていたか ─────────────────────────────────────────
-- WBS の行などの RLS は「プロジェクトにアクセスできるか」と「WBS の公開範囲」だけを見ていて、
-- 個別プロジェクト権限の wbsPermission を見ていなかった（add_wbs.sql の can_view_wbs_sheet）。
-- 画面からの書き込みはブラウザから DB に直接書くので、WBS が「権限なし」「閲覧のみ」の人でも
-- 行を追加・変更できていた。
--
-- ── このファイルで変えること ─────────────────────────────────
--   ・オーナー・管理者は、今と同じくいつも読み書きできる
--   ・それ以外の人は、そのプロジェクトの wbsPermission に従う
--       none … 読めない・書けない
--       view … 読めるが、書けない（行のログも書けない）
--       edit … 読み書きできる（行のログの編集・削除は、今と同じく自分が書いたものだけ）
--   ・判定は wbs_user_can_view / wbs_user_can_edit（add_wbs_snapshots.sql）と同じ
--   ・WBS の公開範囲・削除・公開先の付け外し（作成者とオーナー）の決まりは変えない
--
-- ── 影響 ─────────────────────────────────────────────────────
--   ・can_view_wbs_sheet を読みの判定に使っている表（wbs_snapshots・wbs_proposals・
--     wbs_proposal_reviews・wbs_proposal_review_answers）も、WBS が「権限なし」の人は読めなくなる
--   ・service_role で動く API（AI の案の反映・確認依頼・バックアップから戻す・共有リンク・
--     /api/v1/wbs-update など）は RLS を通らないので、今のまま動く
--   ・チケットの削除などで wbs_item_tickets の行が外部キーで消える動きは、
--     参照整合性の処理が RLS を通らないので止まらない
--
-- ★手順: 先に「0) 流す前の確認」の SELECT だけを選んで実行し、
--        この SQL を流した時点から WBS を読めなく（または書けなく）なる人を確かめてから、全体を流すこと。
-- ============================================================


-- ============================================================
-- 0) 流す前の確認（読むだけ。何も変えない）
--    WBS のあるプロジェクトのメンバーのうち、WBS が「権限なし」「閲覧のみ」の人（オーナー・管理者を除く）
-- ============================================================
select p.name  as project_name,
       pr.name as member_name,
       pr.role,
       coalesce(pmp.permissions->>'wbsPermission', 'none') as wbs_permission
from public.projects p
join public.profiles pr
  on pr.name = any(p.members)
 and pr.organization_id::text = p.organization_id::text
left join public.project_member_permissions pmp
  on pmp.project_id = p.id and pmp.member_id = pr.id
where coalesce(pr.role, '') not in ('owner', 'admin')
  and coalesce(pmp.permissions->>'wbsPermission', 'none') in ('none', 'view')
  and exists (select 1 from public.wbs_sheets s where s.project_id = p.id)
order by p.name, pr.name;


-- ============================================================
-- 1) 判定の関数（auth.uid() で判定する版）
-- ============================================================

-- 自分のそのプロジェクトでの WBS の権限（none / view / edit）。
-- オーナー・管理者は edit。それ以外はアサイン計画の wbsPermission（無ければ none）。
-- 画面側の loadWbsPermission と同じ判定
create or replace function public.my_wbs_permission(p_project_id text)
returns text
language sql
stable
security definer
set search_path = public
as $$
  select case
    when exists (select 1 from public.profiles me where me.id = auth.uid() and me.role in ('owner', 'admin')) then 'edit'
    else coalesce((
      select case when pmp.permissions->>'wbsPermission' in ('view', 'edit') then pmp.permissions->>'wbsPermission' else 'none' end
      from public.project_member_permissions pmp
      where pmp.project_id = p_project_id and pmp.member_id = auth.uid()
      limit 1
    ), 'none')
  end
$$;

-- そのWBSを見られるか。プロジェクトにアクセスでき、公開範囲に入っていて、WBS の権限が view か edit
-- （wbs_user_can_view と同じ判定）
create or replace function can_view_wbs_sheet(p_sheet_id uuid)
returns boolean
language sql
stable
security definer
as $$
  select exists (
    select 1 from public.wbs_sheets s
    where s.id = p_sheet_id
      and public.can_access_project(s.project_id)
      and (
        s.visibility = 'project'
        or s.created_by = auth.uid()
        or public.is_wbs_org_owner()
        or public.is_wbs_sheet_member(s.id)
      )
      and public.my_wbs_permission(s.project_id) in ('view', 'edit')
  )
$$;

-- そのWBSを編集できるか。見られて、WBS の権限が edit（wbs_user_can_edit と同じ判定）
create or replace function public.can_edit_wbs_sheet(p_sheet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select public.can_view_wbs_sheet(p_sheet_id)
     and exists (
       select 1 from public.wbs_sheets s
       where s.id = p_sheet_id and public.my_wbs_permission(s.project_id) = 'edit'
     )
$$;

-- その行が属するWBSを編集できるか（wbs_item_tickets のポリシーから使う）。
-- 見られるかの判定 can_view_wbs_item は add_wbs.sql のまま（can_view_wbs_sheet を通るので、上の判定になる）
create or replace function public.can_edit_wbs_item(p_item_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.wbs_items i
    where i.id = p_item_id and public.can_edit_wbs_sheet(i.wbs_sheet_id)
  )
$$;

grant execute on function public.my_wbs_permission(text)  to authenticated;
grant execute on function public.can_edit_wbs_sheet(uuid) to authenticated;
grant execute on function public.can_edit_wbs_item(uuid)  to authenticated;


-- ============================================================
-- 2) WBS 本体（wbs_sheets）
--    参照は WBS の権限が view か edit の人、作成・更新は edit の人だけ。
--    削除（作成者とオーナー）と、公開設定を変えられる人（トリガー）は変えない
-- ============================================================
drop policy if exists "wbs_sheets_select" on wbs_sheets;
drop policy if exists "wbs_sheets_insert" on wbs_sheets;
drop policy if exists "wbs_sheets_update" on wbs_sheets;

create policy "wbs_sheets_select" on wbs_sheets for select using (
  can_access_project(project_id)
  and (
    visibility = 'project'
    or created_by = auth.uid()
    or is_wbs_org_owner()
    or is_wbs_sheet_member(id)
  )
  and my_wbs_permission(project_id) in ('view', 'edit')
);

create policy "wbs_sheets_insert" on wbs_sheets for insert with check (
  created_by = auth.uid()
  and can_access_project(project_id)
  and my_wbs_permission(project_id) = 'edit'
);

create policy "wbs_sheets_update" on wbs_sheets for update
  using (
    can_access_project(project_id)
    and (
      visibility = 'project'
      or created_by = auth.uid()
      or is_wbs_org_owner()
      or is_wbs_sheet_member(id)
    )
    and my_wbs_permission(project_id) = 'edit'
  )
  with check (can_access_project(project_id) and my_wbs_permission(project_id) = 'edit');


-- ============================================================
-- 3) ステータス・行・チケットとの紐づけ
--    参照は見られる人、追加・変更・削除は編集できる人
-- ============================================================
drop policy if exists "wbs_statuses_all"    on wbs_statuses;
drop policy if exists "wbs_statuses_select" on wbs_statuses;
drop policy if exists "wbs_statuses_insert" on wbs_statuses;
drop policy if exists "wbs_statuses_update" on wbs_statuses;
drop policy if exists "wbs_statuses_delete" on wbs_statuses;
create policy "wbs_statuses_select" on wbs_statuses for select using (can_view_wbs_sheet(wbs_sheet_id));
create policy "wbs_statuses_insert" on wbs_statuses for insert with check (can_edit_wbs_sheet(wbs_sheet_id));
create policy "wbs_statuses_update" on wbs_statuses for update
  using (can_edit_wbs_sheet(wbs_sheet_id)) with check (can_edit_wbs_sheet(wbs_sheet_id));
create policy "wbs_statuses_delete" on wbs_statuses for delete using (can_edit_wbs_sheet(wbs_sheet_id));

drop policy if exists "wbs_items_all"    on wbs_items;
drop policy if exists "wbs_items_select" on wbs_items;
drop policy if exists "wbs_items_insert" on wbs_items;
drop policy if exists "wbs_items_update" on wbs_items;
drop policy if exists "wbs_items_delete" on wbs_items;
create policy "wbs_items_select" on wbs_items for select using (can_view_wbs_sheet(wbs_sheet_id));
create policy "wbs_items_insert" on wbs_items for insert with check (can_edit_wbs_sheet(wbs_sheet_id));
create policy "wbs_items_update" on wbs_items for update
  using (can_edit_wbs_sheet(wbs_sheet_id)) with check (can_edit_wbs_sheet(wbs_sheet_id));
create policy "wbs_items_delete" on wbs_items for delete using (can_edit_wbs_sheet(wbs_sheet_id));

drop policy if exists "wbs_item_tickets_all"    on wbs_item_tickets;
drop policy if exists "wbs_item_tickets_select" on wbs_item_tickets;
drop policy if exists "wbs_item_tickets_insert" on wbs_item_tickets;
drop policy if exists "wbs_item_tickets_update" on wbs_item_tickets;
drop policy if exists "wbs_item_tickets_delete" on wbs_item_tickets;
create policy "wbs_item_tickets_select" on wbs_item_tickets for select using (can_view_wbs_item(wbs_item_id));
create policy "wbs_item_tickets_insert" on wbs_item_tickets for insert with check (can_edit_wbs_item(wbs_item_id));
create policy "wbs_item_tickets_update" on wbs_item_tickets for update
  using (can_edit_wbs_item(wbs_item_id)) with check (can_edit_wbs_item(wbs_item_id));
create policy "wbs_item_tickets_delete" on wbs_item_tickets for delete using (can_edit_wbs_item(wbs_item_id));


-- ============================================================
-- 4) 休日（wbs_holidays）
--    参照：今の条件（プロジェクトにアクセスできる人。1つのWBSだけの休日は、そのWBSを見られる人）
--          ＋ WBS の権限が view か edit
--    書き込み：1つのWBSだけの休日は、そのWBSを編集できる人。
--              プロジェクト全体の休日は、そのプロジェクトの WBS の権限が edit の人（オーナー・管理者を含む）
-- ============================================================
drop policy if exists "wbs_holidays_all"    on wbs_holidays;
drop policy if exists "wbs_holidays_select" on wbs_holidays;
drop policy if exists "wbs_holidays_insert" on wbs_holidays;
drop policy if exists "wbs_holidays_update" on wbs_holidays;
drop policy if exists "wbs_holidays_delete" on wbs_holidays;

create policy "wbs_holidays_select" on wbs_holidays for select using (
  can_access_project(project_id)
  and my_wbs_permission(project_id) in ('view', 'edit')
  and (wbs_sheet_id is null or can_view_wbs_sheet(wbs_sheet_id))
);
create policy "wbs_holidays_insert" on wbs_holidays for insert with check (
  can_access_project(project_id)
  and (
    (wbs_sheet_id is null and my_wbs_permission(project_id) = 'edit')
    or (wbs_sheet_id is not null and can_edit_wbs_sheet(wbs_sheet_id))
  )
);
create policy "wbs_holidays_update" on wbs_holidays for update
  using (
    can_access_project(project_id)
    and (
      (wbs_sheet_id is null and my_wbs_permission(project_id) = 'edit')
      or (wbs_sheet_id is not null and can_edit_wbs_sheet(wbs_sheet_id))
    )
  )
  with check (
    can_access_project(project_id)
    and (
      (wbs_sheet_id is null and my_wbs_permission(project_id) = 'edit')
      or (wbs_sheet_id is not null and can_edit_wbs_sheet(wbs_sheet_id))
    )
  );
create policy "wbs_holidays_delete" on wbs_holidays for delete using (
  can_access_project(project_id)
  and (
    (wbs_sheet_id is null and my_wbs_permission(project_id) = 'edit')
    or (wbs_sheet_id is not null and can_edit_wbs_sheet(wbs_sheet_id))
  )
);


-- ============================================================
-- 5) 行のログ（wbs_item_logs）
--    読むのは見られる人。登録・編集・削除は編集できる人（編集・削除は、今と同じく自分が書いたものだけ）
-- ============================================================
drop policy if exists "wbs_item_logs_select" on public.wbs_item_logs;
create policy "wbs_item_logs_select" on public.wbs_item_logs for select
  using (can_view_wbs_sheet(wbs_sheet_id));

drop policy if exists "wbs_item_logs_insert" on public.wbs_item_logs;
create policy "wbs_item_logs_insert" on public.wbs_item_logs for insert
  with check (can_edit_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());

drop policy if exists "wbs_item_logs_update" on public.wbs_item_logs;
create policy "wbs_item_logs_update" on public.wbs_item_logs for update
  using (can_edit_wbs_sheet(wbs_sheet_id) and author_id = auth.uid())
  with check (can_edit_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());

drop policy if exists "wbs_item_logs_delete" on public.wbs_item_logs;
create policy "wbs_item_logs_delete" on public.wbs_item_logs for delete
  using (can_edit_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());
