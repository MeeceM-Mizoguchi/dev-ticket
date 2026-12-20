// プロジェクトの設定の「基本」。プロジェクト識別子（今まで設定モーダルの先頭にあったもの）。
import { useEffect, useRef, useState } from "react";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { useToast } from "@/app/contexts/ToastContext";
import { inputCls, labelCls } from "@/app/lib/helpers";
import { findSlugConflict, SLUG_CONFLICT_MESSAGE } from "@/app/lib/projectResolve";
import { submitOnEnter } from "@/app/lib/submitKey";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { ErrorNote, PanelHead } from "./parts";

const RESERVED_SLUGS = new Set(["login", "dashboard", "projects", "clients", "members", "permissions", "roles", "settings", "accept-invite"]);

function sanitizeSlug(v: string) { return v.replace(/[^A-Z0-9]/g, ""); }

export function BasicSetting({ projectId, slug: savedSlug, orgId, onSaved, onDirtyChange }: {
  projectId: string;
  /** 保存済みの識別子 */
  slug: string;
  orgId?: string | null;
  onSaved: (slug: string) => void;
  onDirtyChange?: (dirty: boolean) => void;
}) {
  const { toast } = useToast();
  const [slug, setSlug] = useState(savedSlug);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false); // BUG-05
  const dirty = slug !== savedSlug;
  useEffect(() => { onDirtyChange?.(dirty); }, [dirty]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = async () => {
    if (savingRef.current || !dirty) return;
    const next = sanitizeSlug(slug.trim().toUpperCase());
    if (!next) { setError("識別子を入力してください。"); return; }
    if (RESERVED_SLUGS.has(next.toLowerCase())) { setError("その識別子は予約済みです。別の名前を使用してください。"); return; }
    savingRef.current = true;
    setSaving(true);
    setError("");
    try {
      if (isSupabaseEnabled) {
        const conflict = await findSlugConflict(next, orgId, projectId);
        if (conflict) { setError(SLUG_CONFLICT_MESSAGE[conflict]); return; }
        // 旧識別子は projects の UPDATE トリガーが project_slug_aliases に残す（lib/projectResolve.ts 参照）
        const { data, error: dbErr } = await supabase!.from("projects").update({ slug: next }).eq("id", projectId).select("id");
        if (dbErr) {
          setError(dbErr.code === "23505"
            ? "その識別子はすでに使用されています。別の名前を使用してください。"
            : "保存に失敗しました。時間をおいて再度お試しください。");
          return;
        }
        if (!data?.length) { setError("保存できませんでした。編集権限をご確認ください。"); return; }
      }
      setSlug(next);
      onSaved(next);
      toast("プロジェクト識別子を保存しました");
    } catch {
      setError("保存に失敗しました。時間をおいて再度お試しください。");
    } finally {
      savingRef.current = false;
      setSaving(false);
    }
  };

  return (
    <div>
      <PanelHead title="基本" save="［保存する］を押すと保存します" />
      <label className={labelCls} htmlFor="project-settings-slug">プロジェクト識別子</label>
      <input id="project-settings-slug" className={inputCls} placeholder="例: TEST" value={slug} autoComplete="off"
        onChange={e => { setSlug(sanitizeSlug(e.target.value.toUpperCase())); setError(""); }}
        onKeyDown={submitOnEnter(() => void save(), { enabled: dirty && !saving })} />
      <p style={{ fontSize: 11, color: "#6B7280", marginTop: 4 }}>
        URLに使用されます: <code style={{ background: "#F3F4F6", padding: "1px 6px", borderRadius: 4, fontSize: 11 }}>{slug || "TEST"}/TS-00001</code>
      </p>
      {error && <ErrorNote>{error}</ErrorNote>}
      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 16 }}>
        <BtnPrimary onClick={() => void save()} disabled={!dirty} loading={saving}>保存する</BtnPrimary>
      </div>
    </div>
  );
}
