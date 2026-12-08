-- ============================================================
-- KAIZEN202612-015 WBS：AI からの更新の案で、行のログに書き込めるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全（列は無いときだけ足す。関数は同じ中身で置き換えるだけ）
--
-- 前提（適用済みであること）: add_wbs_api_KAIZEN2611-013.sql / add_wbs_proposals_KAIZEN2611-015.sql / add_wbs_item_logs.sql
--
-- ★ アプリより後に流しても、既存の機能は壊れない。
--   このSQLを流すまでの間、ログ（op: "log"）を入れた案だけが POST /api/v1/wbs-proposal で
--   「SQL が未適用」（503）になる。ログの無い案・wbs-update・画面の反映／取り消しは今のまま動く。
--
-- 設計上の要点:
--   ・API（api/_lib/wbsApi.ts）が確かめたログを、案（wbs_proposals）の logs 列に預ける。
--     1件は { item_id, name, body（HTML）, text（送られた文字） }。
--   ・「この内容で反映」で、行の変更（wbs_api_apply）と同じ1回の処理でログを wbs_item_logs に書き込む。
--     行の変更が反映できないとき（版の番号が古い など）は、ログも書き込まない。「取り消す」では書き込まない。
--   ・ログの書いた人は、案を作った人（API キーの発行者。wbs_proposals.created_by / created_by_name）。
--     wbs_item_logs の RLS（author_id = 自分）は、security definer の関数の中なので通らない。
--   ・ログだけの案（行の変更が無い案）は wbs_api_apply を呼ばない。ログは版の番号を上げず、
--     ロック中でも書ける（add_wbs_item_logs.sql と同じ）ので、版の番号・ロックでは止めない。
--   ・比べる画面で値を直したとき（KAIZEN202612-005）の反映も、ログがある案はこの関数で行う
--     （api/wbs/[action].ts の proposal-apply）。
-- ============================================================

-- ── 1. 案に、書き込むログの一覧を持たせる ─────────────────────────
alter table public.wbs_proposals add column if not exists logs jsonb not null default '[]'::jsonb;

-- ── 2. 案を反映する（反映する操作を渡す） ─────────────────────────
-- p_ops: wbs_api_apply に渡す操作。案のまま反映するときは案の ops、画面で直したときは直した値を重ねた ops
-- 返り値: { ok: true, version } / { ok: false, reason: not_found|forbidden|decided|archived|locked|conflict|invalid, ... }
create or replace function public.wbs_proposal_apply_with_ops(p_user_id uuid, p_proposal_id uuid, p_ops jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pr public.wbs_proposals%rowtype;
  s public.wbs_sheets%rowtype;
  v_name text;
  v_result jsonb;
  v_logs jsonb;
  v_has_ops boolean;
  lg record;
  v_item uuid;
  v_level int;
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
  select * into s from public.wbs_sheets where id = pr.wbs_sheet_id;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  select p.name into v_name from public.profiles p where p.id = p_user_id;

  v_logs := case when jsonb_typeof(pr.logs) = 'array' then pr.logs else '[]'::jsonb end;
  v_has_ops := p_ops is not null and jsonb_typeof(p_ops) = 'array' and jsonb_array_length(p_ops) > 0;
  if not v_has_ops and jsonb_array_length(v_logs) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'operations が空です');
  end if;

  -- ログを書く行が、一番下の段の行としてあるか（この案で足す行も含む）を、反映の前に確かめる
  for lg in select x from jsonb_array_elements(v_logs) x loop
    v_item := nullif(lg.x->>'item_id', '')::uuid;
    select i.level into v_level from public.wbs_items i where i.id = v_item and i.wbs_sheet_id = pr.wbs_sheet_id;
    if not found and v_has_ops then
      select (o->>'level')::int into v_level
        from jsonb_array_elements(p_ops) o
       where o->>'t' = 'insert' and o->>'id' = v_item::text
       limit 1;
    end if;
    if v_level is null then
      return jsonb_build_object('ok', false, 'reason', 'invalid',
        'detail', format('ログを書く行「%s」が見つかりません', coalesce(lg.x->>'name', '')));
    end if;
    if v_level < s.levels then
      return jsonb_build_object('ok', false, 'reason', 'invalid',
        'detail', format('ログを書けるのは一番下の段の行だけです（「%s」）', coalesce(lg.x->>'name', '')));
    end if;
    v_level := null;
  end loop;

  if v_has_ops then
    -- 権限・アーカイブ・ロック・版の番号の確認、反映前のバックアップ、行の反映は wbs_api_apply が行う
    v_result := public.wbs_api_apply(p_user_id, pr.wbs_sheet_id, pr.base_version, p_ops);
    if coalesce((v_result->>'ok')::boolean, false) is not true then
      return v_result;
    end if;
  else
    -- ログだけの案。版の番号・ロックでは止めない（ログは版の番号を上げず、ロック中でも書けるため）
    if s.archived_at is not null then
      return jsonb_build_object('ok', false, 'reason', 'archived');
    end if;
    v_result := jsonb_build_object('ok', true, 'version', s.edit_version);
  end if;

  -- 同じ行に何件かあるとき、送られた順にポップアップへ並ぶよう、日時を少しずつずらす
  insert into public.wbs_item_logs (wbs_sheet_id, wbs_item_id, body, author_id, author_name, created_at, updated_at)
  select pr.wbs_sheet_id, (x->>'item_id')::uuid, coalesce(x->>'body', ''), pr.created_by, coalesce(pr.created_by_name, ''),
         now() + (n - 1) * interval '1 millisecond', now() + (n - 1) * interval '1 millisecond'
    from jsonb_array_elements(v_logs) with ordinality as t(x, n);

  update public.wbs_proposals
     set status = 'applied', decided_by = p_user_id, decided_by_name = coalesce(v_name, ''), decided_at = now()
   where id = p_proposal_id;
  return v_result;
end
$$;

-- ── 3. 案を反映する／取り消す（置き換え） ─────────────────────────
-- add_wbs_proposals_KAIZEN2611-015.sql の同名の関数を置き換える。引数・返り値は同じ。
-- 反映は wbs_proposal_apply_with_ops に案の ops を渡して行う（ログも一緒に書き込む）
create or replace function public.wbs_proposal_decide(p_user_id uuid, p_proposal_id uuid, p_action text)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pr public.wbs_proposals%rowtype;
  v_name text;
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

  if p_action = 'reject' then
    select p.name into v_name from public.profiles p where p.id = p_user_id;
    update public.wbs_proposals
       set status = 'rejected', decided_by = p_user_id, decided_by_name = coalesce(v_name, ''), decided_at = now()
     where id = p_proposal_id;
    return jsonb_build_object('ok', true);
  end if;

  if p_action is distinct from 'apply' then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'action は apply か reject です');
  end if;

  return public.wbs_proposal_apply_with_ops(p_user_id, p_proposal_id, pr.ops);
end
$$;

-- ── 4. 関数を呼べる人 ───────────────────────────────────────
-- 呼んだ人の id を受け取るので、service_role（api/wbs の proposal-apply / proposal-reject）だけが呼べるようにする
revoke all on function public.wbs_proposal_apply_with_ops(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_proposal_apply_with_ops(uuid, uuid, jsonb) to service_role;
revoke all on function public.wbs_proposal_decide(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.wbs_proposal_decide(uuid, uuid, text) to service_role;

-- PostgREST に新しい列・関数を知らせる
notify pgrst, 'reload schema';
