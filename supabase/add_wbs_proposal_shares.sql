-- ============================================================
-- KAIZEN202612-006 WBS：AI からの更新の案を、見るだけのリンク（ログイン不要・24時間）でチームに共有できるようにする
-- Run in: Supabase Dashboard → SQL Editor → New query
-- 冪等: 何度実行しても安全（すでに作られているものは作り直さない）
--
-- 前提（適用済みであること）: add_wbs_proposals_KAIZEN2611-015.sql
--
-- ★ アプリより後に流しても、既存の機能は壊れない。
--   このSQLを流すまでの間、案の画面の「リンク発行」と、見るだけのリンクの画面（/wbs-share/…）だけがエラーになる。
--
-- 設計上の要点:
--   ・リンクの合言葉そのものは保存しない。SHA-256 にした値（token_hash）だけを持つ。
--   ・snapshot は、リンクを発行した時点の比べる画面の表（画面で直している途中の値を含む）。
--   ・有効期限は発行から24時間（expires_at）。案を反映・取り消ししたあとは、API が見せない。
--   ・RLS を有効にし、ポリシーは作らない。読み書きは service_role の API（api/wbs の
--     proposal-share / proposal-shared）だけが行う。
-- ============================================================

create table if not exists public.wbs_proposal_shares (
  id               uuid        primary key default gen_random_uuid(),
  -- 案が消えたら、リンクも一緒に消える
  proposal_id      uuid        not null references public.wbs_proposals(id) on delete cascade,
  -- リンクの合言葉を SHA-256（16進）にした値
  token_hash       text        not null unique,
  -- 発行した時点の表
  snapshot         jsonb       not null,
  created_by       uuid        references public.profiles(id) on delete set null,
  created_by_name  text        not null default '',
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null
);

create index if not exists idx_wbs_proposal_shares_proposal on public.wbs_proposal_shares(proposal_id);

alter table public.wbs_proposal_shares enable row level security;

-- PostgREST に新しいテーブルを知らせる
notify pgrst, 'reload schema';
