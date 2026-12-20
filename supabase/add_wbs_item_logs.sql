-- ============================================================
-- KAIZEN202612-012 WBS：行ごとのログ（作業の経過・やり取り）
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全
--
--   ・WBS の一番下の段の行（3段の WBS では小項目）ごとに、書いた人・日時つきでログを積み上げる
--   ・本文は RichEditor の HTML（メンション・ファイルボックス／バックログ／Wiki／議事録へのリンクを含む）
--   ・読む・登録するのは、その WBS を見られる人（can_view_wbs_sheet）。編集・削除は書いた本人だけ
--   ・WBS がロック中でも書ける（ロックは WBS の行の削除などを止めるもので、ログは対象にしない）
--
-- wbs_item_id に wbs_items への外部キーを付けない理由：
--   バックアップからの反映（wbs_restore_snapshot）と削除の取り消し（wbs_undelete）は、
--   行をいったん全部消して同じ ID で入れ直す作り。行につなぐと、戻すたびにログが消えてしまう。
--   行を削除するとそのログは画面に出なくなり、バックアップから行を戻すとログも戻る。
--
-- 版の番号（wbs_sheets.edit_version）を上げるトリガーの対象には入れない：
--   ログを書いただけで、AI の更新の案が古い版の扱いになるのを避けるため。
--   毎日のバックアップ・Excel の書き出し・ログイン不要の共有リンクにも、ログは含めない。
-- ============================================================

create table if not exists public.wbs_item_logs (
  id           uuid        primary key default gen_random_uuid(),
  -- WBS を完全に削除すると、その WBS のログも消える
  wbs_sheet_id uuid        not null references public.wbs_sheets(id) on delete cascade,
  -- 外部キーは付けない（上の説明を参照）
  wbs_item_id  uuid        not null,
  -- 本文の HTML
  body         text        not null default '',
  -- 書いた人。退職などで profiles が消えても、ログは残す
  author_id    uuid        references public.profiles(id) on delete set null,
  -- 表示用の名前（既存テーブルと同じく profiles.name を非正規化して持つ）
  author_name  text        not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

create index if not exists idx_wbs_item_logs_item on public.wbs_item_logs(wbs_sheet_id, wbs_item_id, created_at);

-- ── 更新のときの決まり ─────────────────────────────────────────
-- 本文だけを変えられるようにする（どの WBS・どの行・誰が・いつ書いたかは変えさせない）。
-- updated_at は「（編集済み）」の表示に使うので、ここで必ず入れ直す
create or replace function public.wbs_item_logs_before_update()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.wbs_sheet_id := old.wbs_sheet_id;
  new.wbs_item_id  := old.wbs_item_id;
  new.author_id    := old.author_id;
  new.author_name  := old.author_name;
  new.created_at   := old.created_at;
  new.updated_at   := now();
  return new;
end
$$;

drop trigger if exists trg_wbs_item_logs_before_update on public.wbs_item_logs;
create trigger trg_wbs_item_logs_before_update
  before update on public.wbs_item_logs
  for each row execute function public.wbs_item_logs_before_update();

-- ── 権限（RLS） ────────────────────────────────────────────────
alter table public.wbs_item_logs enable row level security;

-- 読む：その WBS を見られる人
drop policy if exists "wbs_item_logs_select" on public.wbs_item_logs;
create policy "wbs_item_logs_select" on public.wbs_item_logs for select
  using (can_view_wbs_sheet(wbs_sheet_id));

-- 登録：その WBS を見られる人が、自分の名義で
drop policy if exists "wbs_item_logs_insert" on public.wbs_item_logs;
create policy "wbs_item_logs_insert" on public.wbs_item_logs for insert
  with check (can_view_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());

-- 編集・削除：その WBS を見られて、自分が書いたログだけ
drop policy if exists "wbs_item_logs_update" on public.wbs_item_logs;
create policy "wbs_item_logs_update" on public.wbs_item_logs for update
  using (can_view_wbs_sheet(wbs_sheet_id) and author_id = auth.uid())
  with check (can_view_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());

drop policy if exists "wbs_item_logs_delete" on public.wbs_item_logs;
create policy "wbs_item_logs_delete" on public.wbs_item_logs for delete
  using (can_view_wbs_sheet(wbs_sheet_id) and author_id = auth.uid());
