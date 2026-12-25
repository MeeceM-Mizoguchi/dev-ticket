-- ============================================================
-- KAIZEN202612-085 WBS：AI の更新の案を「案が変える行と項目」だけで反映できるか判定する
--                  （案と関係ない行が直されても止めない・ぶつかった項目は選んでから反映する）
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全（関数は create or replace。テーブル・列は変えない）
--
-- 前提（適用済みであること）: add_wbs_snapshots.sql / add_wbs_api_KAIZEN2611-013.sql / add_wbs_soft_delete.sql /
--   add_wbs_proposals_KAIZEN2611-015.sql / add_wbs_proposal_logs_KAIZEN202612-015.sql /
--   add_wbs_proposal_reviews_KAIZEN202612-027.sql / add_wbs_review_edit_KAIZEN202612-037.sql
--
-- ★ アプリより前に流しても、後に流しても、既存の機能は壊れない。
--   ・wbs_proposal_apply_with_ops（「この内容で反映」・確認依頼の全員 OK の自動反映が呼ぶ）を、新しい判定を呼ぶ形に置き換える。
--     返り値の形は今と同じ。ぶつかったときは今までどおり reason: conflict を返す（conflicts に項目の一覧を足す）。
--   ・前の値（before）を持たない今ある案は、今までどおり「版の番号」で比べる（下の「前の値が無い項目」）。
--
-- 設計上の要点:
--   ・AI の案（POST /api/v1/wbs-proposal）は、update の操作に、変える項目ごとの「前の値」（案を作った時点の値）を
--     before として持つ（api/_lib/wbsApi.ts）。比べる画面・確認依頼の「直して OK」で直した項目は、直したときの
--     WBS の値を before に入れる（src/app/lib/wbsDiff.ts の applyWbsDiffEdits）。wbs_api_apply は before を読まない。
--   ・反映するときは、案が変える項目だけを今の値と比べる（wbs_proposal_prepare_ops）。
--       今の値が案の値と同じ … その項目は何もしない
--       今の値が前の値のまま … 反映する（ほかの行・項目が変わっていても止めない）
--       別の値に変わっていた … ぶつかった項目（conflicts）。押した人が「案の値にする／今の値を残す」を選ぶ（p_resolutions）
--     並べ替え（parent_id・sort_order）は「場所」として1つの項目で比べる。
--     行の追加は、親の行が消されていたときだけぶつかった項目にする。チケットの紐づけ・外すは比べない（今と同じ）。
--     案が変える行そのものが消されていたときも、ぶつかった項目にする（選べるのは「反映しない」だけ）。
--   ・選んだときの「今の値」（token）を一緒に受け取り、反映の時点の値と比べ直す。選んだあとに変わっていれば、もう一度ぶつかった項目として返す。
--   ・前の値が無い項目（この修正の前に受け取った案）は、p_expected_version（画面を開いたときの版の番号。無ければ案を作ったときの版の番号）と
--     今の版の番号が同じときだけ反映する。違えば reason: conflict・stale: true を返す（画面は読み直してもらう）。
--   ・反映の前のバックアップ（before_api）・権限・ロック・アーカイブの確認・行の反映は、今までどおり wbs_api_apply が行う。
--     ログは版の番号に関係なく書き込む（消された行・足さなかった行へのログだけは書かない）。
--   ・確認依頼の全員 OK でぶつかった項目があれば、今までどおり依頼を「反映できなかった（failed・fail_reason: conflict）」にする。
--     依頼した人は wbs_proposal_review_resolve で、ぶつかった項目を選んで、依頼の内容（直して OK の値を含む）を反映する。
--     確認依頼はやり直さない。反映したら依頼を applied にし、New の印を付ける（add_wbs_review_edit_KAIZEN202612-037.sql と同じ）。
--   ・インポートの反映（apply-ops）と wbs-update は、今までどおり wbs_api_apply の版の番号で比べる（変えない）。
-- ============================================================

-- ── 1. 部品の関数 ───────────────────────────────────────────

-- 行を1つ読む（WBS の中に無い・id の形が違うときは null）
create or replace function public.wbs_proposal_row(p_sheet_id uuid, p_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v jsonb;
begin
  if p_id is null or p_id !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    return null;
  end if;
  select to_jsonb(i) into v from public.wbs_items i where i.id = p_id::uuid and i.wbs_sheet_id = p_sheet_id;
  return v;
end
$$;

-- ぶつかった項目の選択（p_resolutions → { key: { choice: 'proposal'|'current', token } }）。
-- 選んだときの「今の値」（token）が今と同じときだけ、選んだもの（proposal / current）を返す。違えば null
create or replace function public.wbs_proposal_choice(p_res jsonb, p_key text, p_token text)
returns text
language sql
immutable
as $$
  select case
    when jsonb_typeof(p_res) = 'object' and jsonb_typeof(p_res->p_key) = 'object'
     and coalesce(p_res->p_key->>'token', '') = coalesce(p_token, '')
     and p_res->p_key->>'choice' in ('proposal', 'current')
    then p_res->p_key->>'choice'
  end
$$;

-- ── 2. 案の操作を、今の WBS と項目ごとに比べて、反映する操作に直す ─────────
-- 返り値: { ok, stale, conflicts: [...], ops: 反映する操作, dropped: [反映しない行の id] }
--   ok = false … ぶつかった項目がある（conflicts）か、前の値が無い項目があって版の番号が違う（stale: true）
--   conflicts の1件: { key, id, name, field, kind, choosable, base, current, proposed, token }
--     field … name / assignee / start_date / end_date / progress / status_id / note / position（並べ替え）/ insert（行の追加）/ row（行への変更）
--     kind  … value（値がぶつかった。選べる）/ parent_deleted（親の行が消された）/ row_deleted（行が消された）
--     base … 案を作ったときの値、current … 今の値、proposed … 案の値（position は親の行の id）
--     token … 選んだ答えに入れて送り返す値（反映の時点で今の値が変わっていないかを確かめる）
create or replace function public.wbs_proposal_prepare_ops(
  p_sheet_id uuid, p_ops jsonb, p_resolutions jsonb, p_expected_version bigint
)
returns jsonb
language plpgsql
stable
security definer
set search_path = public
as $$
declare
  v_res jsonb := case when jsonb_typeof(p_resolutions) = 'object' then p_resolutions else '{}'::jsonb end;
  v_cols text[] := array['name', 'assignee', 'start_date', 'end_date', 'progress', 'status_id', 'note'];
  op jsonb;
  v_t text;
  v_id text;
  v_set jsonb;
  v_before jsonb;
  c text;
  -- この案で足す行（親の行があるもの）
  v_inserted jsonb := '{}'::jsonb;
  -- 反映しない行（消された行・足せない行）。この行への操作・ログはすべて捨てる
  v_dropped jsonb := '{}'::jsonb;
  -- 今ある行への変更: 行の id → { p: {列: 案の値}, b: {列: 前の値}, l: {列: true（前の値が無い）} }
  v_rows jsonb := '{}'::jsonb;
  v_rowkeys text[] := '{}'::text[];
  -- そのまま渡す操作（足す行・足す行への変更・チケットの紐づけ）
  v_pass jsonb := '[]'::jsonb;
  v_upd jsonb := '[]'::jsonb;
  v_conf jsonb := '[]'::jsonb;
  v_legacy boolean := false;
  v_version bigint;
  cur jsonb;
  r jsonb;
  v_key text;
  v_cur text;
  v_prop text;
  v_base text;
  v_choice text;
  v_parent text;
  v_fset jsonb;
  v_pp text;
  v_ps text;
  v_apply boolean;
begin
  -- 1) 操作を順に見て、行ごとにまとめる
  for op in select x from jsonb_array_elements(case when jsonb_typeof(p_ops) = 'array' then p_ops else '[]'::jsonb end) x loop
    v_t := op->>'t';

    if v_t = 'insert' then
      v_id := op->>'id';
      v_parent := nullif(op->>'parent_id', '');
      if v_parent is null or v_inserted ? v_parent
         or (not v_dropped ? v_parent and public.wbs_proposal_row(p_sheet_id, v_parent) is not null) then
        v_inserted := v_inserted || jsonb_build_object(v_id, true);
        v_pass := v_pass || jsonb_build_array(op);
      else
        -- 親の行が消されている（または、足さない行の下に足す行）
        v_dropped := v_dropped || jsonb_build_object(v_id, true);
        v_key := v_id || ':insert';
        if public.wbs_proposal_choice(v_res, v_key, '') is distinct from 'current' then
          v_conf := v_conf || jsonb_build_array(jsonb_build_object(
            'key', v_key, 'id', v_id, 'name', coalesce(op->>'name', ''), 'field', 'insert', 'kind', 'parent_deleted',
            'choosable', false, 'base', null, 'current', null, 'proposed', v_parent, 'token', ''));
        end if;
      end if;

    elsif v_t in ('update', 'link', 'unlink') then
      v_id := case when v_t = 'update' then op->>'id' else op->>'item_id' end;
      if v_inserted ? v_id then
        v_pass := v_pass || jsonb_build_array(op);
        continue;
      end if;
      if v_dropped ? v_id then continue; end if;
      if not (v_rows ? v_id) and public.wbs_proposal_row(p_sheet_id, v_id) is null then
        -- 案が変える行が消されている
        v_dropped := v_dropped || jsonb_build_object(v_id, true);
        v_key := v_id || ':row';
        if public.wbs_proposal_choice(v_res, v_key, '') is distinct from 'current' then
          v_conf := v_conf || jsonb_build_array(jsonb_build_object(
            'key', v_key, 'id', v_id, 'name', coalesce(op->'set'->>'name', ''), 'field', 'row', 'kind', 'row_deleted',
            'choosable', false, 'base', null, 'current', null, 'proposed', null, 'token', ''));
        end if;
        continue;
      end if;
      if v_t <> 'update' then
        -- チケットの紐づけ・外すは比べない（すでにそうなっていれば wbs_api_apply が何もしない）
        v_pass := v_pass || jsonb_build_array(op);
        continue;
      end if;
      if not (v_rows ? v_id) then
        v_rows := v_rows || jsonb_build_object(v_id, jsonb_build_object('p', '{}'::jsonb, 'b', '{}'::jsonb, 'l', '{}'::jsonb));
        v_rowkeys := v_rowkeys || v_id;
      end if;
      v_set := case when jsonb_typeof(op->'set') = 'object' then op->'set' else '{}'::jsonb end;
      v_before := case when jsonb_typeof(op->'before') = 'object' then op->'before' else '{}'::jsonb end;
      r := v_rows->v_id;
      for c in select jsonb_object_keys(v_set) loop
        if not (c = any(v_cols) or c in ('parent_id', 'sort_order')) then continue; end if;
        -- 案の値は、同じ行・同じ項目の最後の操作の値。前の値は、最初の操作の値（案を作った時点の値）
        r := jsonb_set(r, array['p', c], v_set->c);
        if not (r->'b' ? c) and not (r->'l' ? c) then
          if v_before ? c then
            r := jsonb_set(r, array['b', c], v_before->c);
          else
            r := jsonb_set(r, array['l', c], 'true'::jsonb);
          end if;
        end if;
      end loop;
      -- 並べ替えでは、親を変えないときも前の親を持つ（ほかの人が別の親へ移していないかを比べる）
      if v_before ? 'parent_id' and not (r->'b' ? 'parent_id') and not (r->'l' ? 'parent_id') then
        r := jsonb_set(r, array['b', 'parent_id'], v_before->'parent_id');
      end if;
      v_rows := jsonb_set(v_rows, array[v_id], r);

    else
      -- 決めた形以外の操作は、wbs_api_apply が受け付けない（今と同じエラーにする）
      v_pass := v_pass || jsonb_build_array(op);
    end if;
  end loop;

  -- 2) 今ある行への変更を、項目ごとに今の値と比べる
  foreach v_id in array v_rowkeys loop
    cur := public.wbs_proposal_row(p_sheet_id, v_id);
    r := v_rows->v_id;
    v_fset := '{}'::jsonb;

    foreach c in array v_cols loop
      if not (r->'p' ? c) then continue; end if;
      v_cur := public.wbs_review_norm(c, cur->>c);
      v_prop := public.wbs_review_norm(c, r->'p'->>c);
      -- すでに案の値になっている
      if v_cur = v_prop then continue; end if;
      -- 前の値が無い項目（この修正の前に受け取った案）は、版の番号で比べる
      if r->'l' ? c then
        v_legacy := true;
        v_fset := v_fset || jsonb_build_object(c, r->'p'->c);
        continue;
      end if;
      v_base := public.wbs_review_norm(c, r->'b'->>c);
      if v_cur = v_base then
        v_fset := v_fset || jsonb_build_object(c, r->'p'->c);
        continue;
      end if;
      v_key := v_id || ':' || c;
      v_choice := public.wbs_proposal_choice(v_res, v_key, v_cur);
      if v_choice = 'proposal' then
        v_fset := v_fset || jsonb_build_object(c, r->'p'->c);
      elsif v_choice is null then
        v_conf := v_conf || jsonb_build_array(jsonb_build_object(
          'key', v_key, 'id', v_id, 'name', coalesce(cur->>'name', ''), 'field', c, 'kind', 'value', 'choosable', true,
          'base', r->'b'->>c, 'current', cur->>c, 'proposed', r->'p'->>c, 'token', v_cur));
      end if;
    end loop;

    -- 並べ替え（親と並び順を、1つの項目「場所」として比べる）
    if r->'p' ? 'parent_id' or r->'p' ? 'sort_order' then
      v_pp := case when r->'p' ? 'parent_id' then r->'p'->>'parent_id'
                   when r->'b' ? 'parent_id' then r->'b'->>'parent_id'
                   else cur->>'parent_id' end;
      v_ps := case when r->'p' ? 'sort_order' then r->'p'->>'sort_order'
                   when r->'b' ? 'sort_order' then r->'b'->>'sort_order'
                   else cur->>'sort_order' end;
      v_cur := public.wbs_review_norm('parent_id', cur->>'parent_id') || '|' || public.wbs_review_norm('sort_order', cur->>'sort_order');
      v_prop := public.wbs_review_norm('parent_id', v_pp) || '|' || public.wbs_review_norm('sort_order', v_ps);
      v_apply := false;
      if v_cur <> v_prop then
        if r->'l' ? 'parent_id' or r->'l' ? 'sort_order' then
          v_legacy := true;
          v_apply := true;
        else
          v_base := public.wbs_review_norm('parent_id', case when r->'b' ? 'parent_id' then r->'b'->>'parent_id' else cur->>'parent_id' end)
                 || '|' || public.wbs_review_norm('sort_order', case when r->'b' ? 'sort_order' then r->'b'->>'sort_order' else cur->>'sort_order' end);
          if v_cur = v_base then
            v_apply := true;
          else
            v_key := v_id || ':position';
            v_choice := public.wbs_proposal_choice(v_res, v_key, v_cur);
            if v_choice = 'proposal' then
              v_apply := true;
            elsif v_choice is null then
              v_conf := v_conf || jsonb_build_array(jsonb_build_object(
                'key', v_key, 'id', v_id, 'name', coalesce(cur->>'name', ''), 'field', 'position', 'kind', 'value', 'choosable', true,
                'base', case when r->'b' ? 'parent_id' then r->'b'->>'parent_id' else cur->>'parent_id' end,
                'current', cur->>'parent_id', 'proposed', v_pp, 'token', v_cur));
            end if;
          end if;
        end if;
      end if;
      if v_apply then
        if nullif(v_pp, '') is not null and not (v_inserted ? v_pp) and public.wbs_proposal_row(p_sheet_id, v_pp) is null then
          -- 移す先の親の行が消されている（並べ替えはできない）
          v_key := v_id || ':position_parent';
          if public.wbs_proposal_choice(v_res, v_key, '') is distinct from 'current' then
            v_conf := v_conf || jsonb_build_array(jsonb_build_object(
              'key', v_key, 'id', v_id, 'name', coalesce(cur->>'name', ''), 'field', 'position', 'kind', 'parent_deleted',
              'choosable', false, 'base', null, 'current', cur->>'parent_id', 'proposed', v_pp, 'token', ''));
          end if;
        else
          v_fset := v_fset || jsonb_build_object(
            'parent_id', case when nullif(v_pp, '') is null then 'null'::jsonb else to_jsonb(v_pp) end,
            'sort_order', to_jsonb((v_ps)::float8));
        end if;
      end if;
    end if;

    if v_fset <> '{}'::jsonb then
      v_upd := v_upd || jsonb_build_array(jsonb_build_object('t', 'update', 'id', v_id, 'set', v_fset, 'before', r->'b'));
    end if;
  end loop;

  -- 3) 前の値が無い項目を反映するときは、版の番号が同じときだけ
  if v_legacy then
    select edit_version into v_version from public.wbs_sheets where id = p_sheet_id;
    if p_expected_version is null or v_version is distinct from p_expected_version then
      return jsonb_build_object('ok', false, 'reason', 'conflict', 'stale', true, 'conflicts', '[]'::jsonb,
        'ops', '[]'::jsonb, 'dropped', '[]'::jsonb);
    end if;
  end if;

  -- 足す行・足す行への変更・紐づけは元の順のまま。今ある行への変更は、そのあと（足した行の下へ移す並べ替えがあるため）
  return jsonb_build_object(
    'ok', jsonb_array_length(v_conf) = 0,
    'reason', case when jsonb_array_length(v_conf) = 0 then null else 'conflict' end,
    'stale', false,
    'conflicts', v_conf,
    'ops', v_pass || v_upd,
    'dropped', (select coalesce(jsonb_agg(k order by k), '[]'::jsonb) from jsonb_object_keys(v_dropped) k));
end
$$;

-- ── 3. 案を反映する（項目ごとに比べる版） ─────────────────────────
-- p_ops: 反映する操作。null なら案の ops。比べる画面で直したときは、直した値を重ねた ops
-- p_resolutions: ぶつかった項目の選択（無ければ '{}'）
-- p_expected_version: 画面を開いたときの版の番号（前の値が無い項目だけに使う。null なら案を作ったときの版の番号）
-- 返り値: { ok: true, version } / { ok: false, reason: not_found|forbidden|decided|archived|locked|conflict|invalid, conflicts?, stale?, ... }
create or replace function public.wbs_proposal_apply_v2(
  p_user_id uuid, p_proposal_id uuid, p_ops jsonb, p_resolutions jsonb, p_expected_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  pr public.wbs_proposals%rowtype;
  s public.wbs_sheets%rowtype;
  v_res jsonb := case when jsonb_typeof(p_resolutions) = 'object' then p_resolutions else '{}'::jsonb end;
  v_name text;
  v_ops jsonb;
  v_logs jsonb;
  v_prep jsonb;
  v_final jsonb := '[]'::jsonb;
  v_dropped jsonb := '[]'::jsonb;
  v_conf jsonb := '[]'::jsonb;
  v_keep jsonb := '[]'::jsonb;
  v_result jsonb;
  lg jsonb;
  v_item text;
  v_level int;
  v_key text;
  cur jsonb;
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
  -- 比べてから反映するまでの間の編集は、この処理が終わるまで待たせる（wbs_api_apply と同じ行を押さえる）
  select * into s from public.wbs_sheets where id = pr.wbs_sheet_id for update;
  if not found or (to_jsonb(s)->>'deleted_at') is not null then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if s.archived_at is not null then
    return jsonb_build_object('ok', false, 'reason', 'archived');
  end if;
  select p.name into v_name from public.profiles p where p.id = p_user_id;

  v_ops := case when p_ops is null then pr.ops else p_ops end;
  if jsonb_typeof(v_ops) is distinct from 'array' then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'operations は配列で指定してください');
  end if;
  v_logs := case when jsonb_typeof(pr.logs) = 'array' then pr.logs else '[]'::jsonb end;
  if jsonb_array_length(v_ops) = 0 and jsonb_array_length(v_logs) = 0 then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'operations が空です');
  end if;

  if jsonb_array_length(v_ops) > 0 then
    -- ログだけの案はロック中でも書ける（今と同じ）。行を変える案は、ぶつかった項目より先にロックを知らせる
    if public.wbs_sheet_is_locked(s.id) then
      return jsonb_build_object('ok', false, 'reason', 'locked');
    end if;
    v_prep := public.wbs_proposal_prepare_ops(s.id, v_ops, v_res, coalesce(p_expected_version, pr.base_version));
    if coalesce((v_prep->>'stale')::boolean, false) then
      return v_prep || jsonb_build_object('editedByName', s.last_edited_by_name, 'editedAt', s.last_edited_at);
    end if;
    v_final := coalesce(v_prep->'ops', '[]'::jsonb);
    v_dropped := coalesce(v_prep->'dropped', '[]'::jsonb);
    v_conf := coalesce(v_prep->'conflicts', '[]'::jsonb);
  end if;

  -- ログを書く行が、一番下の段の行としてあるか（この案で足す行も含む）。消された行・足さない行へのログは書かない
  for lg in select x from jsonb_array_elements(v_logs) x loop
    v_item := lg->>'item_id';
    if v_dropped ? v_item then continue; end if;
    v_level := null;
    cur := public.wbs_proposal_row(s.id, v_item);
    if cur is not null then
      v_level := (cur->>'level')::int;
    else
      select (o->>'level')::int into v_level
        from jsonb_array_elements(v_final) o
       where o->>'t' = 'insert' and o->>'id' = v_item
       limit 1;
    end if;
    if v_level is null then
      v_key := v_item || ':log';
      if public.wbs_proposal_choice(v_res, v_key, '') is distinct from 'current'
         and not exists (select 1 from jsonb_array_elements(v_conf) e where e->>'key' = v_key) then
        v_conf := v_conf || jsonb_build_array(jsonb_build_object(
          'key', v_key, 'id', v_item, 'name', coalesce(lg->>'name', ''), 'field', 'log', 'kind', 'row_deleted',
          'choosable', false, 'base', null, 'current', null, 'proposed', null, 'token', ''));
      end if;
      continue;
    end if;
    if v_level < s.levels then
      return jsonb_build_object('ok', false, 'reason', 'invalid',
        'detail', format('ログを書けるのは一番下の段の行だけです（「%s」）', coalesce(lg->>'name', '')));
    end if;
    v_keep := v_keep || jsonb_build_array(lg);
  end loop;

  if jsonb_array_length(v_conf) > 0 then
    return jsonb_build_object('ok', false, 'reason', 'conflict', 'stale', false, 'conflicts', v_conf,
      'editedByName', s.last_edited_by_name, 'editedAt', s.last_edited_at);
  end if;

  if jsonb_array_length(v_final) > 0 then
    -- 権限・ロック・アーカイブの確認、反映前のバックアップ（before_api）、行の反映は wbs_api_apply が行う。
    -- 版の番号は、いま押さえている WBS の番号を渡す（項目ごとの比べは上で済ませた）
    v_result := public.wbs_api_apply(p_user_id, s.id, s.edit_version, v_final);
    if coalesce((v_result->>'ok')::boolean, false) is not true then
      return v_result;
    end if;
  else
    -- 変える項目がすべて、すでに案の値・今の値を残すになった（行は変えないので、バックアップも作らない）
    v_result := jsonb_build_object('ok', true, 'version', s.edit_version);
  end if;

  -- 同じ行に何件かあるとき、送られた順にポップアップへ並ぶよう、日時を少しずつずらす
  insert into public.wbs_item_logs (wbs_sheet_id, wbs_item_id, body, author_id, author_name, created_at, updated_at)
  select pr.wbs_sheet_id, (x->>'item_id')::uuid, coalesce(x->>'body', ''), pr.created_by, coalesce(pr.created_by_name, ''),
         now() + (n - 1) * interval '1 millisecond', now() + (n - 1) * interval '1 millisecond'
    from jsonb_array_elements(v_keep) with ordinality as t(x, n);

  update public.wbs_proposals
     set status = 'applied', decided_by = p_user_id, decided_by_name = coalesce(v_name, ''), decided_at = now()
   where id = p_proposal_id;
  return v_result;
end
$$;

-- ── 4. 今までの反映の関数を、上の関数を呼ぶ形に置き換える ─────────────
-- add_wbs_proposal_logs_KAIZEN202612-015.sql の同名の関数。引数・返り値は同じ。
-- wbs_proposal_decide（この内容で反映）と、確認依頼の OK・直して OK（wbs_proposal_review_answer_v2 の全員 OK）がこれを呼ぶ。
-- 前の値が無い項目は、案を作ったときの版の番号で比べる（今と同じ）
create or replace function public.wbs_proposal_apply_with_ops(p_user_id uuid, p_proposal_id uuid, p_ops jsonb)
returns jsonb
language sql
security definer
set search_path = public
as $$
  select public.wbs_proposal_apply_v2(p_user_id, p_proposal_id, coalesce(p_ops, '[]'::jsonb), '{}'::jsonb, null)
$$;

-- ── 5. 確認依頼の全員 OK でぶつかった項目があったときに、依頼した人が選んで反映する ─────
-- 依頼の内容（直して OK の値を含む ops）を、依頼した人の権限で反映する。確認依頼はやり直さない。
-- 返り値: { ok: true, version } / { ok: false, reason: not_found|forbidden|closed|decided|conflict|…（wbs_proposal_apply_v2 と同じ） }
create or replace function public.wbs_proposal_review_resolve(
  p_user_id uuid, p_review_id uuid, p_resolutions jsonb, p_expected_version bigint
)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  rv public.wbs_proposal_reviews%rowtype;
  pr public.wbs_proposals%rowtype;
  v_prep jsonb;
  v_result jsonb;
  nw record;
  v_news jsonb := '[]'::jsonb;
begin
  select * into rv from public.wbs_proposal_reviews where id = p_review_id for update;
  if not found or not public.wbs_user_can_view(p_user_id, rv.wbs_sheet_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if rv.requested_by is distinct from p_user_id then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if rv.status <> 'failed' or rv.fail_reason <> 'conflict' then
    return jsonb_build_object('ok', false, 'reason', 'closed', 'status', rv.status);
  end if;
  -- wbs_proposal_apply_v2 と同じ順（案 → WBS）で押さえる
  select * into pr from public.wbs_proposals where id = rv.proposal_id for update;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if pr.status <> 'pending' then
    return jsonb_build_object('ok', false, 'reason', 'decided', 'status', pr.status);
  end if;
  perform 1 from public.wbs_sheets where id = rv.wbs_sheet_id for update;

  -- 反映の前の行と比べて、New の印を付ける行を決めておく（反映する操作で決める）
  if jsonb_typeof(rv.ops) = 'array' and jsonb_array_length(rv.ops) > 0 then
    v_prep := public.wbs_proposal_prepare_ops(rv.wbs_sheet_id, rv.ops, p_resolutions, coalesce(p_expected_version, pr.base_version));
    if coalesce((v_prep->>'ok')::boolean, false) then
      for nw in select * from public.wbs_review_news(rv.wbs_sheet_id, v_prep->'ops', rv.edited_by) loop
        v_news := v_news || jsonb_build_array(jsonb_build_object('id', nw.item_id, 'assignee', nw.assignee));
      end loop;
    end if;
  end if;

  v_result := public.wbs_proposal_apply_v2(p_user_id, rv.proposal_id, rv.ops, p_resolutions, p_expected_version);
  if coalesce((v_result->>'ok')::boolean, false) is not true then
    return v_result;
  end if;

  update public.wbs_proposal_reviews set status = 'applied', fail_reason = '', decided_at = now() where id = p_review_id;
  -- 担当の名前から、そのプロジェクトのメンバーの人を引き当てる（add_wbs_review_edit_KAIZEN202612-037.sql と同じ）
  insert into public.wbs_item_news (wbs_sheet_id, wbs_item_id, profile_id, review_id)
  select rv.wbs_sheet_id, (e.value->>'id')::uuid, p.id, p_review_id
    from jsonb_array_elements(v_news) as e
    join public.projects pj on pj.id = rv.project_id
    join public.profiles p on btrim(p.name) = e.value->>'assignee'
   where p.name = any(coalesce(pj.members, '{}'::text[]))
     and (pj.organization_id is null or p.organization_id::text = pj.organization_id::text)
     and coalesce(p.status, '') <> 'inactive'
  on conflict (wbs_item_id, profile_id) do update set created_at = now(), review_id = excluded.review_id, wbs_sheet_id = excluded.wbs_sheet_id;
  return jsonb_build_object('ok', true, 'version', v_result->'version');
end
$$;

-- ── 6. 関数を呼べる人 ───────────────────────────────────────
-- 呼んだ人の id を受け取るので、service_role（api/wbs の proposal-apply / proposal-review-*）だけが呼べるようにする
revoke all on function public.wbs_proposal_row(uuid, text) from public, anon, authenticated;
grant execute on function public.wbs_proposal_row(uuid, text) to service_role;
revoke all on function public.wbs_proposal_choice(jsonb, text, text) from public, anon, authenticated;
grant execute on function public.wbs_proposal_choice(jsonb, text, text) to service_role;
revoke all on function public.wbs_proposal_prepare_ops(uuid, jsonb, jsonb, bigint) from public, anon, authenticated;
grant execute on function public.wbs_proposal_prepare_ops(uuid, jsonb, jsonb, bigint) to service_role;
revoke all on function public.wbs_proposal_apply_v2(uuid, uuid, jsonb, jsonb, bigint) from public, anon, authenticated;
grant execute on function public.wbs_proposal_apply_v2(uuid, uuid, jsonb, jsonb, bigint) to service_role;
revoke all on function public.wbs_proposal_apply_with_ops(uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_proposal_apply_with_ops(uuid, uuid, jsonb) to service_role;
revoke all on function public.wbs_proposal_review_resolve(uuid, uuid, jsonb, bigint) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_resolve(uuid, uuid, jsonb, bigint) to service_role;

-- PostgREST に新しい関数を知らせる
notify pgrst, 'reload schema';
