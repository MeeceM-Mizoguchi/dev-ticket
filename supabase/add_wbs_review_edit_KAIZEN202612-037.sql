-- ============================================================
-- KAIZEN202612-037 WBS：AI の更新の案の確認依頼で、依頼先が案を直して OK できるようにする
--                  （担当の行が変わった人は確認し直し・反映後に担当の行へ New の印）
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
-- 前提（適用済みであること）: add_wbs_proposal_reviews_KAIZEN202612-027.sql
--   （その前提の add_wbs_snapshots.sql / add_wbs_proposal_logs_KAIZEN202612-015.sql なども）
--
-- ★ アプリより後に流しても、既存の機能は壊れない。
--   このSQLを流すまでの間、「依頼先が直して OK できる」依頼と、直して OK だけが「SQL が未適用」のエラーを返す。
--   今の確認依頼（依頼・OK・差し戻し・取り下げ）は今のまま動く。
--
-- 設計上の要点:
--   ・依頼（wbs_proposal_reviews）に「依頼先が直せるか（allow_reviewer_edit）」「版の番号（version）」
--     「行・項目ごとに誰が直したか（edited_by）」「版ごとに変わった行（revisions）」を足す。
--   ・依頼先が直して OK すると、依頼の内容（ops・edits）を置き換えて版の番号を1つ上げる。
--     前の内容と新しい内容で値が変わった小項目のうち、担当（変える前・変えたあと）がすでに OK した依頼先なら、
--     その人の返事を「まだ」に戻し、確認し直しの印（recheck）と変わった行（recheck_items）を付ける。通知は送らない。
--   ・直せるのは項目名・担当・開始日・終了日・進捗率・ステータス・備考だけ。行の追加・削除・並べ替え・
--     チケットの紐づけが前の内容と違えば受け付けない。
--   ・OK のときに画面が読んだ版の番号を受け取り、版が進んでいれば
--       直して OK … 受け付けない（version_changed）
--       そのまま OK … 自分の担当の行が変わっていれば受け付けない（recheck）。変わっていなければ受け付ける
--   ・全員の OK で反映したとき、担当の人の WBS の表に出す New の印（wbs_item_news）を作る。
--     判定は wbs_review_news のコメントを参照。
--   ・確認依頼の判定・反映は今までどおり DB の関数の中で、依頼の行をロックしてから行う。
-- ============================================================

-- ── 1. 依頼・返事に列を足す ─────────────────────────────────
alter table public.wbs_proposal_reviews add column if not exists allow_reviewer_edit boolean not null default false;
alter table public.wbs_proposal_reviews add column if not exists version int not null default 1;
-- 行の id → 列の名前 → { id, name }（誰が直したか。依頼した人が依頼の時点で直した値も入れる）
alter table public.wbs_proposal_reviews add column if not exists edited_by jsonb not null default '{}'::jsonb;
-- 版ごとに変わった小項目 [{ version, byId, byName, items: [{ id, before, after }] }]（before・after は担当の名前）
alter table public.wbs_proposal_reviews add column if not exists revisions jsonb not null default '[]'::jsonb;

alter table public.wbs_proposal_review_answers add column if not exists recheck boolean not null default false;
-- 確認し直しの対象になった行の id の配列
alter table public.wbs_proposal_review_answers add column if not exists recheck_items jsonb not null default '[]'::jsonb;
-- 直して OK した日時（依頼した人の画面の「○○さんが直しました」）
alter table public.wbs_proposal_review_answers add column if not exists edited_at timestamptz;

-- ── 2. New の印 ─────────────────────────────────────────────
-- 確認依頼の全員の OK で反映したときに、担当の人ごとに行へ付ける。読んだら（WBS の画面に出したら）消す
create table if not exists public.wbs_item_news (
  id           uuid        primary key default gen_random_uuid(),
  wbs_sheet_id uuid        not null references public.wbs_sheets(id) on delete cascade,
  -- バックアップから戻すと行は同じ id で入れ直されるので、wbs_items への外部キーは付けない（wbs_item_logs と同じ）
  wbs_item_id  uuid        not null,
  profile_id   uuid        not null references public.profiles(id) on delete cascade,
  review_id    uuid        references public.wbs_proposal_reviews(id) on delete set null,
  created_at   timestamptz not null default now(),
  unique (wbs_item_id, profile_id)
);
create index if not exists idx_wbs_item_news_profile on public.wbs_item_news(profile_id, wbs_sheet_id);

alter table public.wbs_item_news enable row level security;
drop policy if exists "wbs_item_news_select" on public.wbs_item_news;
create policy "wbs_item_news_select" on public.wbs_item_news for select using (profile_id = auth.uid());
drop policy if exists "wbs_item_news_delete" on public.wbs_item_news;
create policy "wbs_item_news_delete" on public.wbs_item_news for delete using (profile_id = auth.uid());
grant select, delete on public.wbs_item_news to authenticated;

-- ── 3. 部品の関数 ───────────────────────────────────────────

-- 比べるための値の形をそろえる（日付は YYYY-MM-DD、進捗率は整数、空は ''）
create or replace function public.wbs_review_norm(p_col text, p_val text)
returns text
language plpgsql
immutable
as $$
declare
  m text[];
begin
  if p_val is null then return ''; end if;
  if p_col in ('start_date', 'end_date') then
    m := regexp_match(btrim(p_val), '^(\d{4})-(\d{1,2})-(\d{1,2})');
    if m is null then return btrim(p_val); end if;
    return m[1] || '-' || lpad(m[2], 2, '0') || '-' || lpad(m[3], 2, '0');
  end if;
  if p_col = 'progress' then
    if btrim(p_val) ~ '^-?\d+(\.\d+)?$' then return round(btrim(p_val)::numeric)::text; end if;
    return btrim(p_val);
  end if;
  if p_col in ('status_id', 'parent_id') then return lower(btrim(p_val)); end if;
  if p_col in ('sort_order', 'level') and btrim(p_val) ~ '^-?\d+(\.\d+)?$' then
    return (btrim(p_val)::numeric)::float8::text;
  end if;
  return p_val;
end
$$;

-- 画面の項目の名前（WbsDiffEdits のキー）→ 列の名前
create or replace function public.wbs_review_edit_col(p_field text)
returns text
language sql
immutable
as $$
  select case p_field
    when 'startDate' then 'start_date'
    when 'endDate' then 'end_date'
    when 'statusId' then 'status_id'
    else p_field
  end
$$;

-- 操作（ops）を行ごとにまとめる。{ 行の id: { 列: 値, _insert: true?, _links: { チケットの id: true(付ける)/false(外す) } } }
create or replace function public.wbs_review_ops_state(p_ops jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  st jsonb := '{}'::jsonb;
  op jsonb;
  v_id text;
  cur jsonb;
begin
  if p_ops is null or jsonb_typeof(p_ops) <> 'array' then return st; end if;
  for op in select value from jsonb_array_elements(p_ops) loop
    if op->>'t' = 'insert' and op ? 'id' then
      v_id := op->>'id';
      st := st || jsonb_build_object(v_id, coalesce(st->v_id, '{}'::jsonb) || (op - 't' - 'id') || '{"_insert": true}'::jsonb);
    elsif op->>'t' = 'update' and op ? 'id' then
      v_id := op->>'id';
      st := st || jsonb_build_object(v_id, coalesce(st->v_id, '{}'::jsonb)
        || case when jsonb_typeof(op->'set') = 'object' then op->'set' else '{}'::jsonb end);
    elsif op->>'t' in ('link', 'unlink') and op ? 'item_id' and op ? 'ticket_id' then
      v_id := op->>'item_id';
      cur := coalesce(st->v_id, '{}'::jsonb);
      st := st || jsonb_build_object(v_id, cur || jsonb_build_object('_links',
        coalesce(cur->'_links', '{}'::jsonb) || jsonb_build_object(op->>'ticket_id', op->>'t' = 'link')));
    end if;
  end loop;
  return st;
end
$$;

-- 前の内容（p_old）と新しい内容（p_new）で値が変わった小項目。
-- 返り値: { ok: true, items: [{ id, before, after }] }（before・after は前と新しい内容での担当）
--        / { ok: false, detail }（行の追加・削除・並べ替え・チケットの紐づけが違うとき）
create or replace function public.wbs_review_changed_items(p_sheet_id uuid, p_old jsonb, p_new jsonb)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_levels int;
  so jsonb := public.wbs_review_ops_state(p_old);
  sn jsonb := public.wbs_review_ops_state(p_new);
  v_id text;
  o jsonb; n jsonb; cur jsonb;
  c text;
  t text;
  v_lo text; v_ln text;
  v_changed boolean;
  v_level int;
  items jsonb := '[]'::jsonb;
begin
  select levels into v_levels from public.wbs_sheets where id = p_sheet_id;
  for v_id in select k from (select jsonb_object_keys(so) as k union select jsonb_object_keys(sn)) q loop
    o := coalesce(so->v_id, '{}'::jsonb);
    n := coalesce(sn->v_id, '{}'::jsonb);
    if coalesce((o->>'_insert')::boolean, false) is distinct from coalesce((n->>'_insert')::boolean, false) then
      return jsonb_build_object('ok', false, 'detail', '行の追加・削除は変えられません');
    end if;
    cur := null;
    if v_id ~* '^[0-9a-f-]{36}$' then
      select to_jsonb(i) into cur from public.wbs_items i where i.id = v_id::uuid and i.wbs_sheet_id = p_sheet_id;
    end if;
    cur := coalesce(cur, '{}'::jsonb);
    -- 行の場所・段は変えられない
    foreach c in array array['parent_id', 'sort_order', 'level'] loop
      v_lo := public.wbs_review_norm(c, case when o ? c then o->>c else cur->>c end);
      v_ln := public.wbs_review_norm(c, case when n ? c then n->>c else cur->>c end);
      if v_lo is distinct from v_ln then
        return jsonb_build_object('ok', false, 'detail', '行の並べ替えは変えられません');
      end if;
    end loop;
    -- チケットの紐づけは変えられない
    for t in select k from (select jsonb_object_keys(coalesce(o->'_links', '{}'::jsonb)) as k
                            union select jsonb_object_keys(coalesce(n->'_links', '{}'::jsonb))) q loop
      if (case when (o->'_links') ? t then (o->'_links'->>t)::boolean
               else exists (select 1 from public.wbs_item_tickets x where x.wbs_item_id::text = v_id and x.ticket_id = t) end)
         is distinct from
         (case when (n->'_links') ? t then (n->'_links'->>t)::boolean
               else exists (select 1 from public.wbs_item_tickets x where x.wbs_item_id::text = v_id and x.ticket_id = t) end) then
        return jsonb_build_object('ok', false, 'detail', 'チケットの紐づけは変えられません');
      end if;
    end loop;
    -- 直せる項目
    v_changed := false;
    foreach c in array array['name', 'assignee', 'start_date', 'end_date', 'progress', 'status_id', 'note'] loop
      v_lo := public.wbs_review_norm(c, case when o ? c then o->>c else cur->>c end);
      v_ln := public.wbs_review_norm(c, case when n ? c then n->>c else cur->>c end);
      if v_lo is distinct from v_ln then v_changed := true; end if;
    end loop;
    if not v_changed then continue; end if;
    v_level := coalesce(nullif(case when n ? 'level' then n->>'level' else cur->>'level' end, '')::int, 0);
    -- 担当の欄があるのは小項目（一番下の段）だけ
    if v_level < coalesce(v_levels, 3) then continue; end if;
    items := items || jsonb_build_array(jsonb_build_object(
      'id', v_id,
      'before', btrim(coalesce(case when o ? 'assignee' then o->>'assignee' else cur->>'assignee' end, '')),
      'after', btrim(coalesce(case when n ? 'assignee' then n->>'assignee' else cur->>'assignee' end, ''))));
  end loop;
  return jsonb_build_object('ok', true, 'items', items);
end
$$;

-- 全員の OK で反映する前に、New の印を付ける行と担当の名前を決める（今の WBS の行と、反映する ops を比べる）。
--   出す：小項目が追加され、担当が X さん
--   出す：担当が別の人（または空）から X さんに変わった
--   出す：担当が X さんのまま、項目名・開始日・終了日・進捗率・ステータス・備考が変わった
--         （ただし、変わった項目がすべて、確認依頼の中で X さん自身が直した値なら出さない）
--   出す：担当が X さんのまま、チケットの紐づけが付いた・外れた、行の場所（上の段・並び順）が変わった
--   出さない：担当が X さんから別の人（または空）に変わった（新しい担当の人に出す）、大項目・中項目
create or replace function public.wbs_review_news(p_sheet_id uuid, p_ops jsonb, p_edited_by jsonb)
returns table (item_id uuid, assignee text)
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_levels int;
  st jsonb := public.wbs_review_ops_state(p_ops);
  v_id text;
  n jsonb; cur jsonb;
  c text; t text;
  v_new text; v_old text;
  v_level int;
  v_structural boolean;
  v_other boolean;
  v_any boolean;
begin
  select levels into v_levels from public.wbs_sheets where id = p_sheet_id;
  for v_id in select jsonb_object_keys(st) loop
    if v_id !~* '^[0-9a-f-]{36}$' then continue; end if;
    n := st->v_id;
    cur := null;
    select to_jsonb(i) into cur from public.wbs_items i where i.id = v_id::uuid and i.wbs_sheet_id = p_sheet_id;
    if cur is null and not coalesce((n->>'_insert')::boolean, false) then continue; end if;
    cur := coalesce(cur, '{}'::jsonb);
    v_level := coalesce(nullif(case when n ? 'level' then n->>'level' else cur->>'level' end, '')::int, 0);
    if v_level < coalesce(v_levels, 3) then continue; end if;
    v_new := btrim(coalesce(case when n ? 'assignee' then n->>'assignee' else cur->>'assignee' end, ''));
    if v_new = '' then continue; end if;
    if cur = '{}'::jsonb then
      item_id := v_id::uuid; assignee := v_new; return next; continue;
    end if;
    v_old := btrim(coalesce(cur->>'assignee', ''));
    if v_old is distinct from v_new then
      item_id := v_id::uuid; assignee := v_new; return next; continue;
    end if;
    -- 担当が同じ。行の場所・チケットの紐づけ
    v_structural := false;
    foreach c in array array['parent_id', 'sort_order'] loop
      if n ? c and public.wbs_review_norm(c, n->>c) is distinct from public.wbs_review_norm(c, cur->>c) then v_structural := true; end if;
    end loop;
    for t in select jsonb_object_keys(coalesce(n->'_links', '{}'::jsonb)) loop
      if (n->'_links'->>t)::boolean is distinct from
         exists (select 1 from public.wbs_item_tickets x where x.wbs_item_id = v_id::uuid and x.ticket_id = t) then
        v_structural := true;
      end if;
    end loop;
    if v_structural then
      item_id := v_id::uuid; assignee := v_new; return next; continue;
    end if;
    -- ほかの項目。X さん自身が直した値でない変更が1つでもあれば出す
    v_any := false; v_other := false;
    foreach c in array array['name', 'start_date', 'end_date', 'progress', 'status_id', 'note'] loop
      if n ? c and public.wbs_review_norm(c, n->>c) is distinct from public.wbs_review_norm(c, cur->>c) then
        v_any := true;
        if coalesce(p_edited_by->v_id->c->>'name', '') is distinct from v_new then v_other := true; end if;
      end if;
    end loop;
    if v_any and v_other then
      item_id := v_id::uuid; assignee := v_new; return next;
    end if;
  end loop;
end
$$;

-- edits（行の id → 画面の項目 → 値）から、edited_by（行の id → 列 → { id, name }）を作って重ねる
create or replace function public.wbs_review_merge_edited_by(p_base jsonb, p_edits jsonb, p_user_id uuid, p_name text)
returns jsonb
language plpgsql
immutable
as $$
declare
  out jsonb := coalesce(p_base, '{}'::jsonb);
  r text; f text;
  who jsonb := jsonb_build_object('id', p_user_id, 'name', coalesce(p_name, ''));
begin
  if p_edits is null or jsonb_typeof(p_edits) <> 'object' then return out; end if;
  for r in select jsonb_object_keys(p_edits) loop
    if jsonb_typeof(p_edits->r) <> 'object' then continue; end if;
    for f in select jsonb_object_keys(p_edits->r) loop
      out := jsonb_set(out, array[r], coalesce(out->r, '{}'::jsonb) || jsonb_build_object(public.wbs_review_edit_col(f), who), true);
    end loop;
  end loop;
  return out;
end
$$;

-- edits を行ごとに重ねる（同じ行は項目ごとに新しい値で上書き）
create or replace function public.wbs_review_merge_edits(p_base jsonb, p_edits jsonb)
returns jsonb
language plpgsql
immutable
as $$
declare
  out jsonb := case when jsonb_typeof(p_base) = 'object' then p_base else '{}'::jsonb end;
  r text;
begin
  if p_edits is null or jsonb_typeof(p_edits) <> 'object' then return out; end if;
  for r in select jsonb_object_keys(p_edits) loop
    if jsonb_typeof(p_edits->r) <> 'object' then continue; end if;
    out := out || jsonb_build_object(r, coalesce(out->r, '{}'::jsonb) || (p_edits->r));
  end loop;
  return out;
end
$$;

-- ── 4. 確認を依頼する（依頼先が直せるかを受け取る版） ─────────
-- 返り値は wbs_proposal_review_request（5つの引数の版）と同じ
create or replace function public.wbs_proposal_review_request(
  p_user_id uuid, p_proposal_id uuid, p_reviewer_ids uuid[], p_ops jsonb, p_edits jsonb, p_allow_reviewer_edit boolean
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pr public.wbs_proposals%rowtype;
  v_name text;
  v_review uuid;
  v_ids uuid[];
  v_id uuid;
  v_edits jsonb := case when jsonb_typeof(p_edits) = 'object' then p_edits else '{}'::jsonb end;
begin
  select * into pr from public.wbs_proposals where id = p_proposal_id for update;
  if not found or not public.wbs_user_can_view(p_user_id, pr.wbs_sheet_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if not public.wbs_user_can_edit(p_user_id, pr.wbs_sheet_id) then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if pr.status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'decided', 'status', pr.status);
  end if;
  if exists (select 1 from public.wbs_proposal_reviews r where r.proposal_id = p_proposal_id and r.status = 'requested') then
    return jsonb_build_object('ok', false, 'reason', 'reviewing');
  end if;
  if p_ops is null or jsonb_typeof(p_ops) is distinct from 'array' then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'ops は配列で指定してください');
  end if;

  -- 重なりを除き、選んだ順を保つ
  select array_agg(q.x order by q.n) into v_ids
    from (select u.x, min(u.n) as n
            from unnest(coalesce(p_reviewer_ids, '{}'::uuid[])) with ordinality as u(x, n)
           where u.x is not null
           group by u.x) q;
  if v_ids is null or array_length(v_ids, 1) is null then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', '依頼する人を1人以上選んでください');
  end if;
  foreach v_id in array v_ids loop
    if v_id = p_user_id or not public.wbs_review_can_be_reviewer(v_id, pr.wbs_sheet_id) then
      return jsonb_build_object('ok', false, 'reason', 'bad_reviewer', 'reviewerId', v_id);
    end if;
  end loop;

  select p.name into v_name from public.profiles p where p.id = p_user_id;
  insert into public.wbs_proposal_reviews
    (proposal_id, wbs_sheet_id, project_id, requested_by, requested_by_name, ops, edits, allow_reviewer_edit, edited_by)
  values (p_proposal_id, pr.wbs_sheet_id, pr.project_id, p_user_id, coalesce(v_name, ''), p_ops, v_edits,
          coalesce(p_allow_reviewer_edit, false),
          public.wbs_review_merge_edited_by('{}'::jsonb, v_edits, p_user_id, v_name))
  returning id into v_review;

  -- 選んだ順に並ぶよう、日時を少しずつずらす
  insert into public.wbs_proposal_review_answers (review_id, reviewer_id, reviewer_name, created_at)
  select v_review, p.id, p.name, now() + (t.n - 1) * interval '1 millisecond'
    from unnest(v_ids) with ordinality as t(rid, n)
    join public.profiles p on p.id = t.rid;

  return jsonb_build_object('ok', true, 'reviewId', v_review);
end
$$;

-- 今までの5つの引数の版は、「依頼先は直せない」で上の版を呼ぶ
create or replace function public.wbs_proposal_review_request(
  p_user_id uuid, p_proposal_id uuid, p_reviewer_ids uuid[], p_ops jsonb, p_edits jsonb
)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select public.wbs_proposal_review_request(p_user_id, p_proposal_id, p_reviewer_ids, p_ops, p_edits, false)
$$;

-- ── 5. OK（直して OK を含む）・差し戻し ────────────────────────
-- p_version: 画面が読んだ版の番号（null なら比べない）
-- p_ops・p_edits: 直して OK のときだけ。直した値を重ねた新しい内容と、自分が直した値
-- 返り値: { ok: true, result: 'answered'|'applied'|'returned'|'failed', version, rechecked, ... }
--        / { ok: false, reason: not_found|not_reviewer|closed|answered|invalid|not_editable|version_changed|recheck, ... }
create or replace function public.wbs_proposal_review_answer_v2(
  p_user_id uuid, p_review_id uuid, p_answer text, p_reason text, p_version int, p_ops jsonb, p_edits jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  rv public.wbs_proposal_reviews%rowtype;
  an public.wbs_proposal_review_answers%rowtype;
  v_left int;
  v_result jsonb;
  v_reason text;
  v_me text;
  v_editing boolean := p_ops is not null and jsonb_typeof(p_ops) = 'array';
  v_chk jsonb;
  v_items jsonb;
  v_mine jsonb;
  v_rechecked int := 0;
  a record;
  nw record;
  v_news jsonb := '[]'::jsonb;
begin
  -- 依頼の行をロックする。直して OK と OK がほぼ同時に起きても、判定は1人ずつ順に行われる
  select * into rv from public.wbs_proposal_reviews where id = p_review_id for update;
  if not found or not public.wbs_user_can_view(p_user_id, rv.wbs_sheet_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select * into an from public.wbs_proposal_review_answers where review_id = p_review_id and reviewer_id = p_user_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_reviewer');
  end if;
  if rv.status <> 'requested' then
    return jsonb_build_object('ok', false, 'reason', 'closed', 'status', rv.status);
  end if;
  if an.answer <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'answered', 'answer', an.answer);
  end if;

  if p_answer = 'returned' then
    v_reason := btrim(coalesce(p_reason, ''));
    if v_reason = '' then
      return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', '差し戻しの理由を入力してください');
    end if;
    -- 直していた値は受け取らない（差し戻しは今のまま）
    update public.wbs_proposal_review_answers
       set answer = 'returned', reason = v_reason, answered_at = now(), recheck = false
     where id = an.id;
    update public.wbs_proposal_reviews set status = 'returned', decided_at = now() where id = p_review_id;
    return jsonb_build_object('ok', true, 'result', 'returned');
  end if;

  if p_answer is distinct from 'ok' then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'answer は ok か returned です');
  end if;

  select p.name into v_me from public.profiles p where p.id = p_user_id;
  v_me := btrim(coalesce(v_me, an.reviewer_name, ''));

  if v_editing then
    -- 直せるのは「依頼先が直せる」依頼で、WBS を編集できる依頼先だけ
    if not rv.allow_reviewer_edit or not public.wbs_user_can_edit(p_user_id, rv.wbs_sheet_id) then
      return jsonb_build_object('ok', false, 'reason', 'not_editable');
    end if;
    if p_version is distinct from rv.version then
      return jsonb_build_object('ok', false, 'reason', 'version_changed', 'version', rv.version);
    end if;
    v_chk := public.wbs_review_changed_items(rv.wbs_sheet_id, rv.ops, p_ops);
    if not coalesce((v_chk->>'ok')::boolean, false) then
      return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', coalesce(v_chk->>'detail', '直せない変更が入っています'));
    end if;
    v_items := coalesce(v_chk->'items', '[]'::jsonb);

    update public.wbs_proposal_reviews
       set ops = p_ops,
           edits = public.wbs_review_merge_edits(edits, p_edits),
           edited_by = public.wbs_review_merge_edited_by(edited_by, p_edits, p_user_id, v_me),
           version = version + 1,
           revisions = revisions || jsonb_build_array(jsonb_build_object(
             'version', version + 1, 'byId', p_user_id, 'byName', v_me, 'items', v_items))
     where id = p_review_id;
    update public.wbs_proposal_review_answers set edited_at = now() where id = an.id;

    -- 確認し直し：すでに OK した依頼先で、変わった行の担当（変える前・変えたあと）が自分の名前の人
    for a in
      select x.id, x.recheck_items, btrim(coalesce(p.name, x.reviewer_name, '')) as nm
        from public.wbs_proposal_review_answers x
        left join public.profiles p on p.id = x.reviewer_id
       where x.review_id = p_review_id and x.answer = 'ok' and x.reviewer_id <> p_user_id
    loop
      if a.nm = '' then continue; end if;
      select coalesce(jsonb_agg(distinct e.value->>'id'), '[]'::jsonb) into v_mine
        from jsonb_array_elements(v_items) as e
       where e.value->>'before' = a.nm or e.value->>'after' = a.nm;
      if jsonb_array_length(v_mine) = 0 then continue; end if;
      update public.wbs_proposal_review_answers
         set answer = 'pending', answered_at = null, recheck = true,
             recheck_items = (select coalesce(jsonb_agg(distinct v), '[]'::jsonb)
                                from jsonb_array_elements_text(coalesce(a.recheck_items, '[]'::jsonb) || v_mine) as v(v))
       where id = a.id;
      v_rechecked := v_rechecked + 1;
    end loop;
    select * into rv from public.wbs_proposal_reviews where id = p_review_id;
  elsif p_version is not null and p_version < rv.version then
    -- 画面を開いている間にほかの人が直した。自分の担当の行が変わっていれば、OK を受け付けない
    select coalesce(jsonb_agg(distinct e.value->>'id'), '[]'::jsonb) into v_mine
      from jsonb_array_elements(rv.revisions) as r
      cross join lateral jsonb_array_elements(coalesce(r.value->'items', '[]'::jsonb)) as e
     where coalesce((r.value->>'version')::int, 0) > p_version
       and v_me <> '' and (e.value->>'before' = v_me or e.value->>'after' = v_me);
    if jsonb_array_length(v_mine) > 0 then
      update public.wbs_proposal_review_answers
         set recheck = true,
             recheck_items = (select coalesce(jsonb_agg(distinct v), '[]'::jsonb)
                                from jsonb_array_elements_text(coalesce(an.recheck_items, '[]'::jsonb) || v_mine) as v(v))
       where id = an.id;
      return jsonb_build_object('ok', false, 'reason', 'recheck', 'items', v_mine, 'version', rv.version);
    end if;
  end if;

  update public.wbs_proposal_review_answers
     set answer = 'ok', answered_at = now(), recheck = false, recheck_items = '[]'::jsonb
   where id = an.id;
  select count(*) into v_left from public.wbs_proposal_review_answers where review_id = p_review_id and answer <> 'ok';
  if v_left > 0 then
    return jsonb_build_object('ok', true, 'result', 'answered', 'version', rv.version, 'rechecked', v_rechecked);
  end if;

  -- 全員が OK。反映の前の行と比べて、New の印を付ける行を決めておく
  for nw in select * from public.wbs_review_news(rv.wbs_sheet_id, rv.ops, rv.edited_by) loop
    v_news := v_news || jsonb_build_array(jsonb_build_object('id', nw.item_id, 'assignee', nw.assignee));
  end loop;

  -- 依頼した人の権限で、確定した内容を反映する（バックアップ・ログの書き込みも含む）
  if rv.requested_by is null then
    v_result := jsonb_build_object('ok', false, 'reason', 'forbidden');
  else
    v_result := public.wbs_proposal_apply_with_ops(rv.requested_by, rv.proposal_id, rv.ops);
  end if;
  if coalesce((v_result->>'ok')::boolean, false) is true then
    update public.wbs_proposal_reviews set status = 'applied', decided_at = now() where id = p_review_id;
    -- 担当の名前から、そのプロジェクトのメンバーの人を引き当てる（同じ名前の人が2人いれば、両方に付ける）
    insert into public.wbs_item_news (wbs_sheet_id, wbs_item_id, profile_id, review_id)
    select rv.wbs_sheet_id, (e.value->>'id')::uuid, p.id, p_review_id
      from jsonb_array_elements(v_news) as e
      join public.projects pj on pj.id = rv.project_id
      join public.profiles p on btrim(p.name) = e.value->>'assignee'
     where p.name = any(coalesce(pj.members, '{}'::text[]))
       and (pj.organization_id is null or p.organization_id::text = pj.organization_id::text)
       and coalesce(p.status, '') <> 'inactive'
    on conflict (wbs_item_id, profile_id) do update set created_at = now(), review_id = excluded.review_id, wbs_sheet_id = excluded.wbs_sheet_id;
    return jsonb_build_object('ok', true, 'result', 'applied', 'version', v_result->'version');
  end if;

  update public.wbs_proposal_reviews
     set status = 'failed', fail_reason = coalesce(v_result->>'reason', 'unknown'), decided_at = now()
   where id = p_review_id;
  return jsonb_build_object('ok', true, 'result', 'failed', 'reason', coalesce(v_result->>'reason', 'unknown'),
    'detail', v_result->>'detail', 'status', v_result->>'status',
    'editedByName', v_result->>'editedByName', 'editedAt', v_result->>'editedAt');
end
$$;

-- 今までの4つの引数の版（OK・差し戻し）は、版の番号を比べずに上の版を呼ぶ。
-- 全員の OK で反映したときの New の印は、こちらから呼んだときも付く
create or replace function public.wbs_proposal_review_answer(p_user_id uuid, p_review_id uuid, p_answer text, p_reason text)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select public.wbs_proposal_review_answer_v2(p_user_id, p_review_id, p_answer, p_reason, null, null, null)
$$;

-- ── 6. 関数を呼べる人 ───────────────────────────────────────
-- 呼んだ人の id を受け取るので、service_role（api/wbs の proposal-review-*）だけが呼べるようにする
revoke all on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb, boolean) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb, boolean) to service_role;
revoke all on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb) to service_role;
revoke all on function public.wbs_proposal_review_answer_v2(uuid, uuid, text, text, int, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_answer_v2(uuid, uuid, text, text, int, jsonb, jsonb) to service_role;
revoke all on function public.wbs_proposal_review_answer(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_answer(uuid, uuid, text, text) to service_role;
revoke all on function public.wbs_review_changed_items(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_review_changed_items(uuid, jsonb, jsonb) to service_role;
revoke all on function public.wbs_review_news(uuid, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_review_news(uuid, jsonb, jsonb) to service_role;

-- PostgREST に新しい列・テーブル・関数を知らせる
notify pgrst, 'reload schema';
