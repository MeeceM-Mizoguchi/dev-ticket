// KAIZEN202612-098-1 手順書の一時キーの一覧と取り消し（API連携のモーダルの「APIキー」タブ）。
// 各画面の「コピー」1回ごとに1本できる。発行から7日で切れる。取り消すと、その一時キーでは手順も API も 401 になる。
import { useEffect, useRef, useState } from "react";
import { Ban } from "lucide-react";
import { useToast } from "@/app/contexts/ToastContext";
import { BtnSpinner } from "@/app/components/shared/PageLoader";
import { listRunbookRuns, revokeRunbookRun, type RunbookKind, type RunbookRunRow } from "@/app/lib/runbook";

const KIND_LABEL: Record<RunbookKind, string> = {
  implement: "AIで実装", ticket: "チケット登録", create: "AIで作成", wbs: "WBS の AIで更新", research: "高度検索",
};

const formatDateTime = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};

export function RunbookRunsSection({ projectId, revision = 0 }: { projectId: string; revision?: number }) {
  const { toast } = useToast();
  const [runs, setRuns] = useState<RunbookRunRow[] | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const busyRef = useRef(false);

  useEffect(() => {
    let alive = true;
    void listRunbookRuns(projectId).then(r => { if (alive) setRuns(r); });
    return () => { alive = false; };
  }, [projectId, revision]);

  // 表が無い DB・1本も無いときは、欄ごと出さない
  if (!runs || runs.length === 0) return null;

  const handleRevoke = async (run: RunbookRunRow) => {
    // BUG-05 連打で2回送らない
    if (busyRef.current) return;
    busyRef.current = true;
    setBusyId(run.id);
    try {
      const err = await revokeRunbookRun(run.id);
      if (err) { toast(err, "error"); return; }
      setRuns(prev => (prev ?? []).map(r => (r.id === run.id ? { ...r, revokedAt: new Date().toISOString() } : r)));
      toast("一時キーを取り消しました");
    } finally {
      busyRef.current = false;
      setBusyId(null);
    }
  };

  const now = Date.now();
  return (
    <div style={{ borderTop: "1px solid rgba(26,23,20,0.07)", paddingTop: 13, display: "flex", flexDirection: "column", gap: 6 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: "#6B6458" }}>手順書の一時キー（コピー1回ごとに1本・発行から7日）</p>
      {runs.map(r => {
        const expired = new Date(r.expiresAt).getTime() < now;
        const state = r.revokedAt ? "取り消し済み" : expired ? "期限切れ" : "有効";
        const active = !r.revokedAt && !expired;
        return (
          <div key={r.id} style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 11px", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 9, background: "#FFFFFF", opacity: active ? 1 : 0.6 }}>
            <div style={{ minWidth: 0, flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <code style={{ fontSize: 11, fontFamily: "var(--font-mono)", color: "#1A1714" }}>{r.tempKeyPrefix}…</code>
                <span style={{ fontSize: 10, fontWeight: 700, color: active ? "#059669" : "#9E9690", background: active ? "#ECFDF5" : "#F3F4F6", padding: "1px 7px", borderRadius: 5 }}>{state}</span>
                <span style={{ fontSize: 10, color: "#6B6458" }}>{KIND_LABEL[r.kind] ?? r.kind}</span>
              </div>
              <p style={{ fontSize: 10.5, color: "#9E9690", marginTop: 2, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.title}>
                {r.title} ／ {r.createdByName ? `${r.createdByName} ` : ""}{formatDateTime(r.createdAt)} ／ 期限 {formatDateTime(r.expiresAt)} ／ 取りに行った回数 {r.fetchCount}
              </p>
            </div>
            {active && (
              <button type="button" onClick={() => void handleRevoke(r)} title="この一時キーを取り消す" disabled={busyId === r.id}
                style={{ padding: 6, borderRadius: 7, border: "none", background: "transparent", cursor: busyId === r.id ? "progress" : "pointer", color: "#C9C4BB", display: "inline-flex", flexShrink: 0 }}
                onMouseEnter={e => { e.currentTarget.style.background = "#FEF2F2"; e.currentTarget.style.color = "#DC2626"; }}
                onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#C9C4BB"; }}>
                {busyId === r.id ? <BtnSpinner size={13} inFlex /> : <Ban style={{ width: 13, height: 13 }} />}
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
