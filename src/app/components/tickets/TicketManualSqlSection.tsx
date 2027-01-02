// KAIZEN202612-105 チケット詳細の「手で流す SQL」。
// GitHub の無料の枠が尽きて、DB に変更を当てる自動処理（マイグレーション）が始まらなかったときに、
// AI が手元で作って送った SQL を出し、［SQL をコピー］で全文を1回でコピーできるようにする。
// 送られたものが無いチケット・表がまだ無い DB では、欄ごと出さない。
// BUG-02／03 定期の読み直しの間も、一度出した中身をスピナーで隠さない（読み直しは裏で行う）。
import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { Check, Copy, Database, ExternalLink } from "lucide-react";
import { useToast } from "@/app/contexts/ToastContext";
import { useTabRefresh } from "@/app/hooks/useTabRefresh";
import { listTicketManualSqls, type TicketManualSql } from "@/app/lib/ticketManualSql";

/** 裏で読み直す間隔。AI が送ったあと、開いたままの画面にも出るように */
const RELOAD_MS = 60_000;
const MONO = "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)";

const formatDateTime = (iso: string) => {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("ja-JP", { timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
};

/** 流す先の書き方。例：main → staging */
const targetLabel = (r: TicketManualSql) => `${r.branch} → ${r.environment}`;

export function TicketManualSqlSection({ ticketId }: { ticketId: string }) {
  const [rows, setRows] = useState<TicketManualSql[] | null>(null);

  /** いま出しているチケット。切り替える前のチケットの結果が、あとから入らないようにする */
  const shownIdRef = useRef<string | null>(null);
  /** 最後に読んだ時刻（KAIZEN2701-001 裏のタブから戻ったときに、読み直すかを決める） */
  const lastReadRef = useRef(0);
  const load = useCallback(() => {
    lastReadRef.current = Date.now();
    void listTicketManualSqls(ticketId).then(r => { if (shownIdRef.current === ticketId && r) setRows(r); });
  }, [ticketId]);

  useEffect(() => {
    shownIdRef.current = ticketId;
    setRows(null);
    load();
    return () => { shownIdRef.current = null; };
  }, [ticketId, load]);
  useTabRefresh(load, { intervalMs: RELOAD_MS, lastReadRef });

  if (!rows || rows.length === 0) return null;

  return (
    <div style={{ background: "#FFF", border: "1px solid rgba(217,119,6,0.35)", borderRadius: 12, padding: "14px 16px", display: "flex", flexDirection: "column", gap: 12 }}>
      <p style={{ fontSize: 11, fontWeight: 700, color: "#1A1714", display: "flex", alignItems: "center", gap: 6 }}>
        <Database style={{ width: 13, height: 13, color: "#D97706" }} />
        手で流す SQL
        {rows.length > 1 && <span style={{ fontSize: 10, fontWeight: 600, color: "#9E9690" }}>（{rows.length}件・新しい順）</span>}
      </p>
      {rows.map(r => <ManualSqlItem key={r.id} row={r} />)}
    </div>
  );
}

function ManualSqlItem({ row }: { row: TicketManualSql }) {
  const { toast } = useToast();
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  useEffect(() => () => { if (timerRef.current) window.clearTimeout(timerRef.current); }, []);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(row.sql);
      setCopied(true);
      toast("SQL をコピーしました");
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 2500);
    } catch {
      toast("SQL をコピーできませんでした。SQL の欄を選んでコピーしてください", "error");
    }
  };

  const label: CSSProperties = { fontSize: 10, fontWeight: 700, color: "#9E9690", marginBottom: 3 };
  const pre: CSSProperties = {
    margin: 0, padding: "9px 11px", background: "#F8F7F5", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 8,
    fontFamily: MONO, fontSize: 11, lineHeight: 1.55, color: "#1A1714", whiteSpace: "pre", overflow: "auto",
  };

  return (
    <div style={{ border: "1px solid rgba(26,23,20,0.08)", borderRadius: 10, padding: "11px 12px", display: "flex", flexDirection: "column", gap: 9, background: "#FFFDF8" }}>
      <p style={{ fontSize: 12, color: "#1A1714", lineHeight: 1.6 }}>
        GitHub の無料の枠が無くなり、<b>{row.environment}</b> の DB に変更を当てる自動処理が動きませんでした。
        下の SQL をコピーして、<b>{row.environment}</b> の DB で流してください。
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px 18px", fontSize: 11, color: "#6B6458" }}>
        <span>流す先：<b style={{ color: "#1A1714" }}>{targetLabel(row)}</b></span>
        {(row.versionFrom || row.versionTo) && (
          <span>版：<code style={{ fontFamily: MONO }}>{row.versionFrom ?? "—"}</code> → <code style={{ fontFamily: MONO }}>{row.versionTo ?? "—"}</code></span>
        )}
        <span style={{ color: "#9E9690" }}>{formatDateTime(row.createdAt)}{row.createdBy ? `（${row.createdBy} の AI）` : ""}</span>
      </div>

      <div>
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 4 }}>
          <p style={{ ...label, marginBottom: 0 }}>SQL</p>
          <button type="button" onClick={() => void handleCopy()}
            style={{
              display: "inline-flex", alignItems: "center", gap: 5, padding: "6px 12px", fontSize: 11.5, fontWeight: 700,
              color: "#FFFFFF", background: copied ? "#047857" : "#059669", border: "none", borderRadius: 8, cursor: "pointer", whiteSpace: "nowrap",
            }}>
            {copied ? <Check style={{ width: 13, height: 13 }} /> : <Copy style={{ width: 13, height: 13 }} />}
            {copied ? "コピーしました" : "SQL をコピー"}
          </button>
        </div>
        <pre style={{ ...pre, maxHeight: 260 }}>{row.sql}</pre>
      </div>

      {(row.verifySql || row.verifyExpect) && (
        <div>
          <p style={label}>流したあとに確かめる</p>
          {row.verifySql && <pre style={{ ...pre, maxHeight: 120 }}>{row.verifySql}</pre>}
          {row.verifyExpect && (
            <p style={{ fontSize: 11.5, color: "#1A1714", marginTop: 5 }}>
              「<b>{row.verifyExpect}</b>」と出れば成功です。
            </p>
          )}
        </div>
      )}

      {row.runUrl && (
        <a href={row.runUrl} target="_blank" rel="noopener noreferrer"
          style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "#2563EB", textDecoration: "none", alignSelf: "flex-start" }}>
          <ExternalLink style={{ width: 12, height: 12 }} />
          始まらなかった自動処理を GitHub で開く
        </a>
      )}
    </div>
  );
}
