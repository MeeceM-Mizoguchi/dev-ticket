-- ============================================================
-- KAIZEN202612-027 WBS：AI からの更新の案に確認依頼（承認）を付け、選んだメンバー全員が OK したら自動で反映する
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全（すでに作られているものは作り直さない・同じ中身で置き換えるだけ）
--
-- 前提（適用済みであること）: add_wbs_snapshots.sql / add_wbs_api_KAIZEN2611-013.sql /
--   add_wbs_proposals_KAIZEN2611-015.sql / add_wbs_proposal_logs_KAIZEN202612-015.sql
--
-- ★ アプリより後に流しても、既存の機能は壊れない。
--   このSQLを流すまでの間、確認依頼の操作（依頼・OK・差し戻し・取り下げ）だけが「SQL が未適用」のエラーを返す。
--   案の反映・取り消し・リンク発行・POST /api/v1/wbs-proposal は今のまま動く。
--
-- 設計上の要点:
--   ・依頼（wbs_proposal_reviews）は、依頼した時点の内容（画面で直した値を重ねた操作 ops）を固定して持つ。
--     1つの案に、依頼中（requested）の依頼は1つだけ。
--   ・依頼された人ごとの返事は wbs_proposal_review_answers（まだ pending／OK ok／差し戻し returned）。
--   ・OK を記録する関数が、依頼の行をロックしてから全員の OK を数え、そろったら同じ処理の中で
--     wbs_proposal_apply_with_ops を「依頼した人」の id と固定した ops で呼ぶ（最後の2人がほぼ同時に
--     OK を押しても1回だけ反映する）。反映の前の状態のバックアップ・ログの書き込みは、その関数が今までどおり行う。
--   ・反映できないとき（版の番号が違う・ロック中・アーカイブ済み・依頼した人に編集の権限が無い など）は、
--     依頼を「反映できなかった（failed）」にして終える。案は反映待ち（pending）のまま。
--   ・1人でも差し戻すと、依頼は「差し戻し（returned）」で終わる。案は反映待ちのまま。
--   ・読めるのは、その WBS を見られる人（RLS）。書き込みは service_role（API と関数）だけ。
-- ============================================================

-- ── 1. 依頼のテーブル ───────────────────────────────────────
create table if not exists public.wbs_proposal_reviews (
  id                 uuid        primary key default gen_random_uuid(),
  proposal_id        uuid        not null references public.wbs_proposals(id) on delete cascade,
  wbs_sheet_id       uuid        not null references public.wbs_sheets(id) on delete cascade,
  project_id         text        not null references public.projects(id) on delete cascade,
  requested_by       uuid        references public.profiles(id) on delete set null,
  requested_by_name  text        not null default '',
  -- 依頼した時点の内容（wbs_api_apply に渡す形の操作）。全員の OK で、これを反映する
  ops                jsonb       not null default '[]'::jsonb,
  -- 画面で直していた値（「手で修正」の印に使う。表示だけ）
  edits              jsonb       not null default '{}'::jsonb,
  status             text        not null default 'requested',
  -- 反映できなかったときの理由（wbs_proposal_apply_with_ops の reason）
  fail_reason        text        not null default '',
  created_at         timestamptz not null default now(),
  decided_at         timestamptz
);

alter table public.wbs_proposal_reviews drop constraint if exists wbs_proposal_reviews_status_check;
alter table public.wbs_proposal_reviews add constraint wbs_proposal_reviews_status_check
  check (status in ('requested', 'applied', 'returned', 'cancelled', 'failed'));

create index if not exists idx_wbs_proposal_reviews_proposal on public.wbs_proposal_reviews(proposal_id, created_at);
create index if not exists idx_wbs_proposal_reviews_sheet on public.wbs_proposal_reviews(wbs_sheet_id, status);
-- 1つの案に、依頼中の依頼は1つだけ
create unique index if not exists uq_wbs_proposal_reviews_active
  on public.wbs_proposal_reviews(proposal_id) where status = 'requested';

-- ── 2. 1人ずつの返事のテーブル ───────────────────────────────
create table if not exists public.wbs_proposal_review_answers (
  id             uuid        primary key default gen_random_uuid(),
  review_id      uuid        not null references public.wbs_proposal_reviews(id) on delete cascade,
  reviewer_id    uuid        not null references public.profiles(id) on delete cascade,
  reviewer_name  text        not null default '',
  answer         text        not null default 'pending',
  reason         text        not null default '',
  answered_at    timestamptz,
  created_at     timestamptz not null default now(),
  unique (review_id, reviewer_id)
);

alter table public.wbs_proposal_review_answers drop constraint if exists wbs_proposal_review_answers_answer_check;
alter table public.wbs_proposal_review_answers add constraint wbs_proposal_review_answers_answer_check
  check (answer in ('pending', 'ok', 'returned'));

create index if not exists idx_wbs_proposal_review_answers_review on public.wbs_proposal_review_answers(review_id, created_at);

-- ── 3. 読める人（RLS）。書き込みのポリシーは作らない（service_role だけが書ける） ──
alter table public.wbs_proposal_reviews enable row level security;
drop policy if exists "wbs_proposal_reviews_select" on public.wbs_proposal_reviews;
create policy "wbs_proposal_reviews_select" on public.wbs_proposal_reviews
  for select using (can_view_wbs_sheet(wbs_sheet_id));

alter table public.wbs_proposal_review_answers enable row level security;
drop policy if exists "wbs_proposal_review_answers_select" on public.wbs_proposal_review_answers;
create policy "wbs_proposal_review_answers_select" on public.wbs_proposal_review_answers
  for select using (
    exists (select 1 from public.wbs_proposal_reviews r where r.id = review_id and can_view_wbs_sheet(r.wbs_sheet_id))
  );

-- ── 4. 依頼先にできる人か ──────────────────────────────────
-- その WBS を見られる、プロジェクトのメンバー（projects.members に名前がある）で、プロジェクトと同じ組織の人。無効（inactive）の人は除く
-- （組織の無いプロジェクトは組織で絞らない。公開先の候補 loadWbsMemberCandidates と同じ引き方）
create or replace function public.wbs_review_can_be_reviewer(p_profile_id uuid, p_sheet_id uuid)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
      from public.wbs_sheets s
      join public.projects pj on pj.id = s.project_id
      join public.profiles p on p.id = p_profile_id
     where s.id = p_sheet_id
       and (pj.organization_id is null or p.organization_id::text = pj.organization_id::text)
       and coalesce(p.status, '') <> 'inactive'
       and p.name = any(coalesce(pj.members, '{}'::text[]))
       and public.wbs_user_can_view(p_profile_id, p_sheet_id)
  )
$$;

-- ── 5. 確認を依頼する ───────────────────────────────────────
-- 返り値: { ok: true, reviewId } / { ok: false, reason: not_found|forbidden|decided|reviewing|invalid|bad_reviewer, ... }
create or replace function public.wbs_proposal_review_request(
  p_user_id uuid, p_proposal_id uuid, p_reviewer_ids uuid[], p_ops jsonb, p_edits jsonb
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
  insert into public.wbs_proposal_reviews (proposal_id, wbs_sheet_id, project_id, requested_by, requested_by_name, ops, edits)
  values (p_proposal_id, pr.wbs_sheet_id, pr.project_id, p_user_id, coalesce(v_name, ''), p_ops,
          case when jsonb_typeof(p_edits) = 'object' then p_edits else '{}'::jsonb end)
  returning id into v_review;

  -- 選んだ順に並ぶよう、日時を少しずつずらす
  insert into public.wbs_proposal_review_answers (review_id, reviewer_id, reviewer_name, created_at)
  select v_review, p.id, p.name, now() + (t.n - 1) * interval '1 millisecond'
    from unnest(v_ids) with ordinality as t(rid, n)
    join public.profiles p on p.id = t.rid;

  return jsonb_build_object('ok', true, 'reviewId', v_review);
end
$$;

-- ── 6. OK・差し戻し ─────────────────────────────────────────
-- p_answer: 'ok' / 'returned'（p_reason 必須）
-- 返り値: { ok: true, result: 'answered'|'applied'|'returned'|'failed', reason?, version? }
--         / { ok: false, reason: not_found|not_reviewer|closed|answered|invalid }
create or replace function public.wbs_proposal_review_answer(p_user_id uuid, p_review_id uuid, p_answer text, p_reason text)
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
begin
  -- 依頼の行をロックする。最後の2人がほぼ同時に OK を押しても、判定と反映は1人ずつ順に行われる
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
    update public.wbs_proposal_review_answers
       set answer = 'returned', reason = v_reason, answered_at = now()
     where id = an.id;
    update public.wbs_proposal_reviews set status = 'returned', decided_at = now() where id = p_review_id;
    return jsonb_build_object('ok', true, 'result', 'returned');
  end if;

  if p_answer is distinct from 'ok' then
    return jsonb_build_object('ok', false, 'reason', 'invalid', 'detail', 'answer は ok か returned です');
  end if;

  update public.wbs_proposal_review_answers set answer = 'ok', answered_at = now() where id = an.id;
  select count(*) into v_left from public.wbs_proposal_review_answers where review_id = p_review_id and answer <> 'ok';
  if v_left > 0 then
    return jsonb_build_object('ok', true, 'result', 'answered');
  end if;

  -- 全員が OK。依頼した人の権限で、依頼した時点の内容を反映する（バックアップ・ログの書き込みも含む）
  if rv.requested_by is null then
    v_result := jsonb_build_object('ok', false, 'reason', 'forbidden');
  else
    v_result := public.wbs_proposal_apply_with_ops(rv.requested_by, rv.proposal_id, rv.ops);
  end if;
  if coalesce((v_result->>'ok')::boolean, false) is true then
    update public.wbs_proposal_reviews set status = 'applied', decided_at = now() where id = p_review_id;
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

-- ── 7. 依頼を取り下げる（依頼した人だけ） ─────────────────────
-- 返り値: { ok: true } / { ok: false, reason: not_found|forbidden|closed }
create or replace function public.wbs_proposal_review_cancel(p_user_id uuid, p_review_id uuid)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  rv public.wbs_proposal_reviews%rowtype;
begin
  select * into rv from public.wbs_proposal_reviews where id = p_review_id for update;
  if not found or not public.wbs_user_can_view(p_user_id, rv.wbs_sheet_id) then
    return jsonb_build_object('ok', false, 'reason', 'not_found');
  end if;
  if rv.requested_by is distinct from p_user_id then
    return jsonb_build_object('ok', false, 'reason', 'forbidden');
  end if;
  if rv.status <> 'requested' then
    return jsonb_build_object('ok', false, 'reason', 'closed', 'status', rv.status);
  end if;
  update public.wbs_proposal_reviews set status = 'cancelled', decided_at = now() where id = p_review_id;
  return jsonb_build_object('ok', true);
end
$$;

-- ── 8. 関数を呼べる人 ───────────────────────────────────────
-- 呼んだ人の id を受け取るので、service_role（api/wbs の proposal-review-*）だけが呼べるようにする
revoke all on function public.wbs_review_can_be_reviewer(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wbs_review_can_be_reviewer(uuid, uuid) to service_role;
revoke all on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_request(uuid, uuid, uuid[], jsonb, jsonb) to service_role;
revoke all on function public.wbs_proposal_review_answer(uuid, uuid, text, text) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_answer(uuid, uuid, text, text) to service_role;
revoke all on function public.wbs_proposal_review_cancel(uuid, uuid) from public, anon, authenticated;
grant execute on function public.wbs_proposal_review_cancel(uuid, uuid) to service_role;

-- PostgREST に新しいテーブル・関数を知らせる
notify pgrst, 'reload schema';
