-- ============================================================
-- ENHA2-060-2 通知（ベル・プッシュ）の宛先を、組織と人の ID で決める
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- これまで notifications と device_tokens は宛先を「名前」だけで持っていたため、
-- 他組織に同姓同名の人がいると、その人のベル・端末にも通知が届いた。
--   ・notifications に recipient_id（宛先の人の ID）を足し、organization_id（宛先の人の組織）を
--     登録のときに DB の側で入れる。送った人の組織ではない（オーナーは他組織の画面も操作するため）
--   ・読み取り・更新・削除の権限に、組織と人の ID の判定を足す
--   ・device_tokens に profile_id を足し、登録のときに DB の側でログイン中の人を入れる
-- どちらも DB の側で入れるので、リリース前の画面・アプリからの登録もそのまま動く。
-- ============================================================

-- ── 1) notifications の宛先 ───────────────────────────────────
alter table public.notifications
  add column if not exists recipient_id uuid references public.profiles(id) on delete cascade;
-- fix_multitenant_rls.sql で追加済み。無い環境のための保険
alter table public.notifications
  add column if not exists organization_id text;

create index if not exists idx_notifications_recipient
  on public.notifications(recipient_id) where recipient_id is not null;

-- 宛先の人の組織を求める。1つに決まらなければ null を返す。
--   1. recipient_id があれば、その人の組織
--   2. その名前の人が1つの組織にしかいなければ、その組織
--   3. 複数の組織に同じ名前の人がいるとき
--      a. 通知のチケットのプロジェクトの組織に、その名前の人がいれば、その組織
--      b. 通知のプロジェクト（識別子）の組織に、その名前の人がいれば、その組織
--      c. 送った人がオーナーでなければ、送った人の組織にいるその名前の人
--         （オーナー以外は自分の組織の人にしか送れない。is_name_in_my_org）
create or replace function notification_recipient_org(
  p_recipient_id uuid,
  p_user_name    text,
  p_ticket_id    text,
  p_project_slug text
)
returns text
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_orgs   text[];
  v_match  text[];
begin
  if p_recipient_id is not null then
    return (select organization_id::text from public.profiles where id = p_recipient_id);
  end if;

  select array_agg(distinct coalesce(organization_id::text, ''))
    into v_orgs
    from public.profiles where name = p_user_name;

  if v_orgs is null then return null; end if;
  if array_length(v_orgs, 1) = 1 then return nullif(v_orgs[1], ''); end if;

  if p_ticket_id is not null then
    select array_agg(distinct p.organization_id::text)
      into v_match
      from public.sprint_tickets t
      join public.sprints  s on s.id = t.sprint_id
      join public.projects p on p.id = s.project_id
     where t.id = p_ticket_id
       and p.organization_id::text = any(v_orgs);
    if array_length(v_match, 1) = 1 then return v_match[1]; end if;
  end if;

  if coalesce(p_project_slug, '') <> '' then
    select array_agg(distinct p.organization_id::text)
      into v_match
      from public.projects p
     where (upper(p.slug) = upper(p_project_slug) or p.id = p_project_slug)
       and p.organization_id is not null
       and p.organization_id::text = any(v_orgs)
       -- 識別子は組織ごとに付けるので、別の組織に同じ識別子のプロジェクトがありうる。
       -- ログイン中の人が送ったときは、その人が使えるプロジェクトだけを見る
       and (auth.uid() is null or public.can_user_access_project(auth.uid(), p.id));
    if array_length(v_match, 1) = 1 then return v_match[1]; end if;
  end if;

  return (
    select me.organization_id::text
      from public.profiles me
     where me.id = auth.uid()
       and me.role <> 'owner'
       and me.organization_id::text = any(v_orgs)
  );
end
$$;

revoke all on function notification_recipient_org(uuid, text, text, text) from public, anon, authenticated;

create or replace function set_notification_recipient_org()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.organization_id is null then
    new.organization_id := public.notification_recipient_org(new.recipient_id, new.user_name, new.ticket_id, new.project_slug);
  end if;
  return new;
end
$$;

drop trigger if exists trg_set_notification_recipient_org on public.notifications;
create trigger trg_set_notification_recipient_org
  before insert on public.notifications
  for each row execute function set_notification_recipient_org();

-- ── 2) notifications の権限 ───────────────────────────────────
-- 既存の「user_name = 自分の名前」（fix_project_level_rls_BRU14-001.sql）に AND で重ねる。
-- recipient_id も organization_id も無い既存の通知は、今までどおり名前で読める
alter table public.notifications enable row level security;

drop policy if exists dt_rls_notifications_recipient_select on public.notifications;
create policy dt_rls_notifications_recipient_select on public.notifications
  as restrictive for select
  using (
    (recipient_id is null or recipient_id = auth.uid())
    and (organization_id is null or organization_id::text = get_my_org_id())
  );

drop policy if exists dt_rls_notifications_recipient_update on public.notifications;
create policy dt_rls_notifications_recipient_update on public.notifications
  as restrictive for update
  using (
    (recipient_id is null or recipient_id = auth.uid())
    and (organization_id is null or organization_id::text = get_my_org_id())
  )
  with check (
    (recipient_id is null or recipient_id = auth.uid())
    and (organization_id is null or organization_id::text = get_my_org_id())
  );

drop policy if exists dt_rls_notifications_recipient_delete on public.notifications;
create policy dt_rls_notifications_recipient_delete on public.notifications
  as restrictive for delete
  using (
    (recipient_id is null or recipient_id = auth.uid())
    and (organization_id is null or organization_id::text = get_my_org_id())
  );

-- 登録：組織と宛先の ID を偽って、他組織の人へ送れないようにする（オーナーは全組織へ送れる）
create or replace function is_profile_in_my_org(p_profile_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1 from public.profiles p
    where p.id = p_profile_id and p.organization_id::text = public.get_my_org_id()
  )
$$;

grant execute on function is_profile_in_my_org(uuid) to authenticated;

drop policy if exists dt_rls_notifications_recipient_insert on public.notifications;
create policy dt_rls_notifications_recipient_insert on public.notifications
  as restrictive for insert
  with check (
    is_platform_owner()
    or (
      (organization_id is null or organization_id::text = get_my_org_id())
      and (
        recipient_id is null
        or is_profile_in_my_org(recipient_id)
      )
    )
  );

-- ── 3) device_tokens の持ち主 ─────────────────────────────────
alter table public.device_tokens
  add column if not exists profile_id uuid references public.profiles(id) on delete cascade;

create index if not exists idx_device_tokens_profile on public.device_tokens(profile_id);

-- 登録・更新のときに、ログイン中の人の ID を入れる（アプリの更新は要らない）。
-- ログインしていない呼び出し（service_role）では、渡された値のままにする
create or replace function set_device_token_profile()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if auth.uid() is not null then
    new.profile_id := auth.uid();
  end if;
  return new;
end
$$;

drop trigger if exists trg_set_device_token_profile on public.device_tokens;
create trigger trg_set_device_token_profile
  before insert or update on public.device_tokens
  for each row execute function set_device_token_profile();

-- 既存の端末は、名前が1人に決まるものだけ埋める。
-- 同姓同名で決まらない端末には、アプリを開き直して登録されるまで送らない
update public.device_tokens d
   set profile_id = p.id
  from public.profiles p
 where d.profile_id is null
   and p.name = d.user_name
   and (select count(*) from public.profiles x where x.name = d.user_name) = 1;

-- PostgREST に新しい列を知らせる
notify pgrst, 'reload schema';

-- 確認：持ち主が決まっていない端末（0件が理想。残りはアプリを開き直すと埋まる）
select count(*) as device_tokens_without_profile from public.device_tokens where profile_id is null;
