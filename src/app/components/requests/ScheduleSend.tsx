// KAIZEN202612-039 依頼リストの予約送信の部品。
//
//   ・SendSplitButton … 「登録する」「登録」「再依頼する」の横に ▼ を付け、「予約して送信」を選べるようにする。
//                       ボタンそのものを押したときは、今までどおりすぐに送る
//   ・ScheduleDialog  … 日付（shared/DatePicker）と時刻（5分刻みの候補から選ぶほか、手でも入れられる）を選ぶ
//   ・ScheduleChip    … 「予約中」「送信できませんでした」のラベル
//
// 時刻は日本時間。候補の一覧は、モーダルの中で開いても枠に切られないよう body の直下に出す（AnchoredMenu）。
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type ReactNode } from "react";
import { ChevronDown, Clock, Loader2 } from "lucide-react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { labelCls } from "@/app/lib/helpers";
import { isPlainEnter } from "@/app/lib/submitKey";
import {
  SCHEDULE_STEP_MINUTES, TIME_OPTIONS, buildSchedule, formatTime, jstParts, jstToday, parseTimeInput, scheduleLabel,
} from "@/app/lib/requests";
import { AnchoredMenu, MenuItem } from "./AnchoredMenu";

const GREEN = "linear-gradient(135deg,#059669,#047857)";

/**
 * すぐに送るボタンと、その横の ▼（予約して送信）。size = md はモーダルの下、sm はログの入力欄の横。
 * 背景・角の丸み・影は外側の枠だけが持ち、中の2つのボタンは透明にして、1つのボタンに見せる
 */
export function SendSplitButton({ label, onClick, onSchedule, disabled = false, loading = false, size = "md", scheduleDisabledReason }: {
  label: string;
  onClick: () => void;
  onSchedule: () => void;
  disabled?: boolean;
  /** 送っている間。緑のまま文字の横にぐるぐるを出す（BtnPrimary の loading と同じ見た目） */
  loading?: boolean;
  size?: "md" | "sm";
  /** ▼ を押せないときの理由（予約中の依頼にログを予約するときなど） */
  scheduleDisabledReason?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState<"send" | "menu" | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const blocked = disabled || loading;
  const sm = size === "sm";
  const arrowBlocked = blocked || !!scheduleDisabledReason;
  const inner: CSSProperties = {
    display: "inline-flex", alignItems: "center", justifyContent: "center", border: "none", color: "inherit",
    fontFamily: "inherit", fontSize: "inherit", fontWeight: "inherit", letterSpacing: "inherit", transition: "background 0.15s",
  };
  return (
    <div ref={boxRef} data-send-split=""
      style={{
        display: "inline-flex", alignItems: "stretch", flexShrink: 0, overflow: "hidden", borderRadius: sm ? 8 : 10,
        background: disabled ? "#E5E7EB" : GREEN, color: disabled ? "#9CA3AF" : "#FFF",
        boxShadow: disabled ? "none" : "0 2px 10px rgba(5,150,105,0.30), inset 0 1px 0 rgba(255,255,255,0.12)",
        fontSize: sm ? 12 : 13, fontWeight: 700, letterSpacing: "-0.01em",
      }}>
      {/* 共通のホバーの膜（暗くなる）は使わず、乗せた側だけを明るくする */}
      <button type="button" data-send-now="" data-hover="off" disabled={blocked}
        onClick={() => { setOpen(false); onClick(); }}
        onMouseEnter={() => setHover("send")} onMouseLeave={() => setHover(null)}
        style={{
          ...inner, gap: 7, padding: sm ? "9px 14px" : "9px 16px 9px 20px",
          background: hover === "send" && !blocked ? "rgba(255,255,255,0.14)" : "transparent",
          cursor: disabled ? "not-allowed" : loading ? "progress" : "pointer",
        }}>
        {label}
        {loading && (
          <>
            <style>{`@keyframes send-split-spin{to{transform:rotate(360deg)}}`}</style>
            <Loader2 style={{ width: 14, height: 14, flexShrink: 0, animation: "send-split-spin 0.8s linear infinite" }} />
          </>
        )}
      </button>
      <span aria-hidden="true" style={{ width: 1, flexShrink: 0, margin: sm ? "7px 0" : "8px 0", background: "rgba(255,255,255,0.55)" }} />
      <button type="button" aria-label="送信の方法を選ぶ" aria-expanded={open} data-send-menu="" data-hover="off"
        title={scheduleDisabledReason ?? "予約して送信"} disabled={arrowBlocked}
        onClick={() => setOpen(o => !o)}
        onMouseEnter={() => setHover("menu")} onMouseLeave={() => setHover(null)}
        style={{
          ...inner, padding: sm ? "0 7px" : "0 10px",
          background: arrowBlocked ? "transparent" : open ? "rgba(0,0,0,0.16)" : hover === "menu" ? "rgba(255,255,255,0.14)" : "transparent",
          cursor: arrowBlocked ? "not-allowed" : "pointer",
        }}>
        <ChevronDown style={{ width: 14, height: 14, opacity: !blocked && scheduleDisabledReason ? 0.45 : 1, transform: open ? "rotate(180deg)" : "none", transition: "transform 0.15s" }} />
      </button>
      {open && (
        <AnchoredMenu anchorRef={boxRef} width={190} align="right" onClose={() => setOpen(false)}>
          <div style={{ padding: 4 }}>
            <MenuItem icon={<Clock style={{ width: 13, height: 13, color: "#8A8178" }} />}
              onClick={() => { setOpen(false); onSchedule(); }}>
              予約して送信
            </MenuItem>
          </div>
        </AnchoredMenu>
      )}
    </div>
  );
}

/**
 * 送信の日時を選ぶダイアログ。dueDate を渡すと、その日より後は選べない（依頼・再依頼）。
 * onSubmit が失敗を投げたら、ダイアログは開いたまま（呼び出し側でトーストを出す）
 */
export function ScheduleDialog({ title, submitLabel, initial, dueDate, note, zIndex = 340, onSubmit, onClose }: {
  title: string;
  submitLabel: string;
  /** 変更のときの今の日時 */
  initial?: string | null;
  dueDate?: string | null;
  /** 何が起きるかの説明 */
  note: ReactNode;
  zIndex?: number;
  onSubmit: (iso: string) => Promise<unknown>;
  onClose: () => void;
}) {
  const start = useMemo(() => {
    if (initial) return jstParts(initial);
    // 初めて開いたときは、次の区切りの時刻（いまから5分以上先）
    const next = new Date(Math.ceil((Date.now() + 60_000) / (SCHEDULE_STEP_MINUTES * 60_000)) * SCHEDULE_STEP_MINUTES * 60_000);
    return jstParts(next.toISOString());
  }, [initial]);
  const [date, setDate] = useState(start.date);
  const [time, setTime] = useState(start.time);
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);
  // BUG-05 予約は await を含むので ref で二重送信を止める。state はボタンの表示用
  const busyRef = useRef(false);
  const result = buildSchedule(date, time, dueDate ?? null);

  const submit = async () => {
    setTried(true);
    if (busyRef.current || !result.iso) return;
    busyRef.current = true;
    setBusy(true);
    try {
      await onSubmit(result.iso);
    } catch {
      // 呼び出し側でトーストを出す。入れた日時は残す
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  return (
    <DialogShell title={title} size="sm" minHeight={0} zIndex={zIndex} busy={busy} onClose={onClose}
      footer={<>
        <BtnSecondary onClick={onClose} disabled={busy}>キャンセル</BtnSecondary>
        <BtnPrimary onClick={() => void submit()} disabled={tried && !result.iso} loading={busy}>{submitLabel}</BtnPrimary>
      </>}>
      <div data-schedule-dialog="" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
        <p style={{ fontSize: 12, color: "#6B6458", margin: 0, lineHeight: 1.7 }}>{note}</p>
        <div style={{ display: "flex", gap: 10 }}>
          <div style={{ flex: 1.3 }} data-schedule="date">
            <DatePicker label="日付" value={date} onChange={setDate} min={jstToday()} max={dueDate ?? undefined} />
          </div>
          <div style={{ flex: 1 }} data-schedule="time">
            <label className={labelCls}>時刻（日本時間）</label>
            <TimeField value={time} onChange={setTime} onEnter={() => void submit()} />
          </div>
        </div>
        {dueDate && (
          <p style={{ fontSize: 11, color: "#A09790", margin: 0 }}>期限（{dueDate.replace(/-/g, "/")}）より後の日には予約できません。</p>
        )}
        {(tried || (time && parseTimeInput(time) && !result.iso)) && result.error && (
          <p data-schedule-error="" style={{ fontSize: 12, fontWeight: 700, color: "#DC2626", margin: 0 }}>{result.error}</p>
        )}
        {result.iso && (
          <p data-schedule-preview="" style={{ fontSize: 12, color: "#7C3AED", fontWeight: 700, margin: 0 }}>
            {scheduleLabel(result.iso)} に送ります
          </p>
        )}
      </div>
    </DialogShell>
  );
}

/**
 * 時刻の欄。5分刻みの候補から選ぶほか、手でも入れられる（例 9:05）。Enter は日本語入力の確定を拾わない。
 * KAIZEN202612-047 候補が開いているときの Enter は閉じるだけ。閉じた状態でもう1回押すと onEnter（送信）
 */
function TimeField({ value, onChange, onEnter }: { value: string; onChange: (v: string) => void; onEnter: () => void }) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const parsed = parseTimeInput(value);
  const current = parsed ? formatTime(parsed.hour, parsed.minute) : "";

  // 開いたら、今の時刻（無ければ近い時刻）が見えるところまで送る
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => {
      const list = listRef.current;
      if (!list) return;
      const near = parsed ? Math.floor((parsed.hour * 60 + parsed.minute) / SCHEDULE_STEP_MINUTES) : 9 * (60 / SCHEDULE_STEP_MINUTES);
      const el = list.children[Math.min(near, TIME_OPTIONS.length - 1)] as HTMLElement | undefined;
      if (el) list.scrollTop = el.offsetTop - list.clientHeight / 2 + el.clientHeight / 2;
    });
    return () => window.cancelAnimationFrame(id);
  }, [open]); // eslint-disable-line react-hooks/exhaustive-deps

  // 欄を離れたら、読める形（9:05）にそろえる
  const normalize = () => { if (parsed) onChange(current); };

  const handleKeyDown = (e: KeyboardEvent<HTMLInputElement>) => {
    if (!isPlainEnter(e)) return;
    e.preventDefault();
    e.stopPropagation();
    // 押しっぱなしで続けて入る Enter は、候補を閉じたあとの送信につながるので拾わない
    if (e.repeat) return;
    normalize();
    if (open) { setOpen(false); return; }
    onEnter();
  };

  return (
    <div ref={wrapRef}>
      <div style={{ display: "flex", alignItems: "center", background: "#FFF", border: `1.5px solid ${open ? "#059669" : "rgba(5,150,105,0.35)"}`, borderRadius: 10, padding: "0 10px", boxShadow: open ? "0 0 0 3px rgba(5,150,105,0.12)" : "none" }}>
        <input value={value} onChange={e => { onChange(e.target.value); setOpen(true); }} onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
          onBlur={normalize} placeholder="9:05" inputMode="numeric" aria-label="時刻" data-schedule-time=""
          onKeyDown={handleKeyDown}
          style={{ flex: 1, minWidth: 0, border: "none", outline: "none", background: "transparent", fontSize: 13, padding: "8.5px 0", fontFamily: "var(--font-mono)", color: "#1A1714" }} />
        <Clock style={{ width: 14, height: 14, color: "#059669", flexShrink: 0 }} />
      </div>
      {open && (
        <AnchoredMenu anchorRef={wrapRef} width={wrapRef.current?.offsetWidth ?? 140} maxHeight={240} onClose={() => { setOpen(false); normalize(); }}>
          <div ref={listRef} data-time-options="" style={{ overflowY: "auto", padding: 4 }}>
            {TIME_OPTIONS.map(t => {
              const on = t === current;
              return (
                <button key={t} type="button" data-time-option={t}
                  onClick={() => { onChange(t); setOpen(false); }}
                  style={{ display: "block", width: "100%", textAlign: "left", padding: "6px 10px", border: "none", borderRadius: 7, cursor: "pointer", fontFamily: "var(--font-mono)", fontSize: 12.5, fontWeight: on ? 700 : 500, background: on ? "#ECFDF5" : "transparent", color: on ? "#059669" : "#1A1714" }}
                  onMouseEnter={e => { if (!on) e.currentTarget.style.background = "#F4F5F6"; }}
                  onMouseLeave={e => { if (!on) e.currentTarget.style.background = "transparent"; }}>
                  {t}
                </button>
              );
            })}
          </div>
        </AnchoredMenu>
      )}
    </div>
  );
}

export const SCHEDULE_CHIP = {
  scheduled: { label: "予約中", color: "#7C3AED", bg: "#F5F3FF", border: "#DDD6FE" },
  failed: { label: "送信できませんでした", color: "#DC2626", bg: "#FEF2F2", border: "#FECACA" },
} as const;

/** 「予約中」「送信できませんでした」のラベル。tip を渡すと、マウスを乗せたときにその文を出す */
export function ScheduleChip({ failed = false, tip, style, ...rest }: {
  failed?: boolean;
  tip?: string;
  style?: CSSProperties;
} & Partial<Pick<React.HTMLAttributes<HTMLSpanElement>, "onMouseEnter" | "onMouseLeave" | "onMouseDown">>) {
  const meta = failed ? SCHEDULE_CHIP.failed : SCHEDULE_CHIP.scheduled;
  return (
    <span data-schedule-chip={failed ? "failed" : "scheduled"} title={tip} {...rest}
      style={{ display: "inline-flex", alignItems: "center", gap: 3, flexShrink: 0, fontSize: 10.5, fontWeight: 700, color: meta.color, background: meta.bg, border: `1px solid ${meta.border}`, borderRadius: 99, padding: "1px 8px", whiteSpace: "nowrap", ...style }}>
      <Clock style={{ width: 10, height: 10 }} />{meta.label}
    </span>
  );
}
