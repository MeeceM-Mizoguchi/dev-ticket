// 依頼リストの表（ENHA2-060-5）。
//
// 列は左から、チェック・状態・優先度・依頼名・依頼内容・プロジェクト・依頼者・依頼先・関連・期限・ログの件数。
// 依頼内容の列がいちばん広く、画面が広いほど伸びる。
// 見切れた依頼名・依頼内容と、2人以上の依頼先・関連は、マウスを乗せると全部出る
// （中の文字を選んでコピーでき、長い依頼内容は枠の中でスクロールして最後まで読める）。
import { useMemo, useRef } from "react";
import { MessageSquare } from "lucide-react";
import { SelBox } from "@/app/components/sprints/SelBox";
import { Avatar } from "@/app/components/shared/Avatar";
import { TruncatedText } from "@/app/components/shared/TruncatedText";
import { useInteractiveTip } from "@/app/components/shared/HoverTip";
import {
  REQUEST_PRIORITY, REQUEST_STATUS, hasSchedule, hasSendError, isOverdue, richTextToLines, scheduleLabel, slashDate,
  type MemberKind, type RequestPerson, type WorkRequest,
} from "@/app/lib/requests";
import { KIND_META } from "./PeopleBoxes";
import { ScheduleChip } from "./ScheduleSend";

/**
 * KAIZEN202612-039 予約中のもの（何をいつ送るか）。一覧のラベルのツールチップに並べる。
 * 予約中のログ・再依頼は、DB の権限で予約した本人にしか読めないので、ほかの人には出ない
 */
function scheduleLines(r: WorkRequest): { text: string; error: string | null }[] {
  return [
    ...(r.scheduledAt ? [{ text: `依頼を予約中：${scheduleLabel(r.scheduledAt)}`, error: r.sendError }] : []),
    ...r.scheduledLogs.map(l => ({ text: `ログを予約中：${scheduleLabel(l.scheduledAt)}`, error: l.sendError })),
    ...(r.reopenSchedule ? [{ text: `再依頼を予約中：${scheduleLabel(r.reopenSchedule.scheduledAt)}`, error: r.reopenSchedule.sendError }] : []),
  ];
}

export const REQUEST_GRID =
  "28px 64px 40px minmax(120px, 1.2fr) minmax(180px, 3.2fr) minmax(76px, 0.7fr) 84px minmax(96px, 0.8fr) minmax(96px, 0.8fr) 78px 40px";

const ROW_PAD_X = 14;
const ROW_PAD_Y = 9;

export function RequestTable({ rows, selected, onToggle, onToggleAll, onOpen, openId, projectName, emails }: {
  rows: WorkRequest[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onOpen: (id: string) => void;
  openId: string | null;
  projectName: (id: string | null) => string;
  emails: Map<string, string>;
}) {
  const tip = useInteractiveTip<string>();
  const allOn = rows.length > 0 && rows.every(r => selected.has(r.id));
  const someOn = !allOn && rows.some(r => selected.has(r.id));

  // 本文を文字にするのは重いので、本文が変わった依頼だけ変換する。
  // 一覧は操作のたび・一定間隔で読み直し、そのたびに rows が新しくなるため、前の結果を本文ごとに取っておく（KAIZEN202612-018）
  const textCache = useRef(new Map<string, { body: string; text: string }>());
  const texts = useMemo(() => {
    const next = new Map<string, { body: string; text: string }>();
    for (const r of rows) {
      const hit = textCache.current.get(r.id);
      next.set(r.id, hit && hit.body === r.body ? hit : { body: r.body, text: richTextToLines(r.body) });
    }
    textCache.current = next;
    return new Map(Array.from(next, ([id, v]) => [id, v.text]));
  }, [rows]);

  /** 見切れているときだけ出す（全部見えているなら邪魔なだけ） */
  const bindClipped = (key: string) => {
    const b = tip.bind(key);
    return {
      ...b,
      onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
        const el = e.currentTarget;
        if (el.scrollWidth > el.clientWidth + 1 || el.scrollHeight > el.clientHeight + 1) b.onMouseEnter(e);
      },
    };
  };

  const shown = tip.shownKey ? tip.shownKey.split("|") : null;
  const shownRow = shown ? rows.find(r => r.id === shown[0]) : undefined;

  return (
    <div data-request-table="" style={{ background: "#FFF", border: "1px solid rgba(26,23,20,0.08)", borderRadius: 12, overflow: "hidden" }}>
      <div style={{
        display: "grid", gridTemplateColumns: REQUEST_GRID, gap: 10, alignItems: "center",
        padding: `8px ${ROW_PAD_X}px`, background: "#FAFAF9", borderBottom: "1px solid rgba(26,23,20,0.07)",
        fontSize: 10.5, fontWeight: 700, color: "#A09790", whiteSpace: "nowrap",
      }}>
        <SelBox checked={allOn} indeterminate={someOn} onClick={onToggleAll} />
        <span>状態</span><span>優先度</span><span>依頼名</span><span>依頼内容</span><span>プロジェクト</span>
        <span>依頼者</span><span>依頼先</span><span>関連</span><span>期限</span>
        <span style={{ textAlign: "right" }}>ログ</span>
      </div>

      {rows.map(r => {
        const st = REQUEST_STATUS[r.status];
        const pr = REQUEST_PRIORITY[r.priority];
        const on = selected.has(r.id);
        const open = openId === r.id;
        const overdue = isOverdue(r);
        const text = texts.get(r.id) ?? "";
        return (
          <div key={r.id} data-request-row={r.id} onClick={() => onOpen(r.id)}
            style={{
              display: "grid", gridTemplateColumns: REQUEST_GRID, gap: 10, alignItems: "center",
              padding: `${ROW_PAD_Y}px ${ROW_PAD_X}px`, borderBottom: "1px solid rgba(26,23,20,0.05)", cursor: "pointer",
              background: open ? "#ECFDF5" : on ? "#F0FDF8" : "transparent", fontSize: 12.5, color: "#1A1714",
            }}
            onMouseEnter={e => { if (!open && !on) e.currentTarget.style.background = "#F7F8F9"; }}
            onMouseLeave={e => { e.currentTarget.style.background = open ? "#ECFDF5" : on ? "#F0FDF8" : "transparent"; }}>
            <div onClick={e => e.stopPropagation()} style={{ display: "flex" }}>
              <SelBox checked={on} onClick={() => onToggle(r.id)} hit={{ y: ROW_PAD_Y, left: ROW_PAD_X }} />
            </div>
            <span style={{ justifySelf: "start", fontSize: 10.5, fontWeight: 700, color: st.color, background: st.bg, border: `1px solid ${st.border}`, borderRadius: 99, padding: "1px 8px", whiteSpace: "nowrap" }}>
              {st.label}
            </span>
            <span style={{ justifySelf: "start", fontSize: 10.5, fontWeight: 700, color: pr.color, background: pr.bg, border: `1px solid ${pr.border}`, borderRadius: 6, padding: "1px 7px" }}>
              {pr.label}
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              {hasSchedule(r) && <ScheduleChip failed={hasSendError(r)} {...tip.bind(`${r.id}|schedule`)} />}
              <span data-col="title" {...bindClipped(`${r.id}|title`)}
                style={{ fontWeight: 700, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
                {r.title}
              </span>
            </span>
            <span data-col="body" {...bindClipped(`${r.id}|body`)}
              style={{ color: text ? "#6B6458" : "#C9C4BB", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>
              {text ? text.replace(/\n+/g, " ") : "—"}
            </span>
            <TruncatedText text={projectName(r.projectId)} style={{ fontSize: 12, color: "#6B6458", minWidth: 0 }} />
            <span style={{ display: "flex", alignItems: "center", gap: 5, minWidth: 0 }}>
              <Avatar name={r.requesterName || "?"} size="xs" />
              <TruncatedText text={r.requesterName || "（削除された人）"} style={{ fontSize: 12, minWidth: 0 }} />
            </span>
            <PeopleCell people={r.assignees} kind="assignee" bind={tip.bind(`${r.id}|assignee`)} />
            <PeopleCell people={r.related} kind="related" bind={tip.bind(`${r.id}|related`)} />
            <span data-col="due" style={{ fontSize: 12, fontFamily: "var(--font-mono)", color: overdue ? "#DC2626" : r.dueDate ? "#6B6458" : "#C9C4BB", fontWeight: overdue ? 700 : 500, whiteSpace: "nowrap" }}
              title={overdue ? "期限を過ぎています" : undefined}>
              {r.dueDate ? slashDate(r.dueDate) : "—"}
            </span>
            <span style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 3, fontSize: 11.5, color: r.logCount ? "#6B6458" : "#C9C4BB", fontFamily: "var(--font-mono)" }}>
              <MessageSquare style={{ width: 11, height: 11 }} />{r.logCount}
            </span>
          </div>
        );
      })}

      {shownRow && shown && tip.render(
        shown[1] === "title" ? <span data-request-tip="title">{shownRow.title}</span>
        : shown[1] === "schedule" ? (
          <div data-request-tip="schedule" style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            {scheduleLines(shownRow).map((l, i) => (
              <span key={i} style={{ display: "flex", flexDirection: "column" }}>
                {l.text}
                {l.error && <span style={{ fontWeight: 500, color: "#FCA5A5" }}>送信できませんでした：{l.error}</span>}
              </span>
            ))}
          </div>
        )
        : shown[1] === "body" ? (
          <div data-request-tip="body" style={{ maxHeight: "min(40vh, 420px)", overflowY: "auto", whiteSpace: "pre-wrap", fontWeight: 500, minWidth: 240 }}>
            {texts.get(shownRow.id)}
          </div>
        ) : (
          <div data-request-tip={shown[1]} style={{ display: "flex", flexDirection: "column", gap: 5, maxHeight: "min(40vh, 420px)", overflowY: "auto" }}>
            <span style={{ fontSize: 10, color: "rgba(255,255,255,0.6)" }}>{KIND_META[shown[1] as MemberKind].label}（{(shown[1] === "assignee" ? shownRow.assignees : shownRow.related).length}人）</span>
            {(shown[1] === "assignee" ? shownRow.assignees : shownRow.related).map(p => (
              <span key={p.id} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Avatar name={p.name} size="xs" />{p.name}
                {emails.get(p.id) && <span style={{ fontWeight: 500, color: "rgba(255,255,255,0.6)" }}>{emails.get(p.id)}</span>}
              </span>
            ))}
          </div>
        ),
      )}
    </div>
  );
}

/** 1人目の名前と「+N」。名前が長いときは名前だけを縮め、「+N」は必ず見せる */
function PeopleCell({ people, kind, bind }: {
  people: RequestPerson[]; kind: MemberKind;
  bind: ReturnType<ReturnType<typeof useInteractiveTip<string>>["bind"]>;
}) {
  if (people.length === 0) return <span style={{ color: "#C9C4BB" }}>—</span>;
  const meta = KIND_META[kind];
  return (
    <span data-col={kind} {...(people.length > 1 ? bind : {})}
      style={{ display: "flex", alignItems: "center", gap: 4, minWidth: 0 }}>
      <span title={people.length === 1 ? people[0].name : undefined}
        style={{ fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", minWidth: 0 }}>{people[0].name}</span>
      {people.length > 1 && (
        <span data-more="" style={{ flexShrink: 0, fontSize: 10.5, fontWeight: 800, color: meta.color, background: meta.bg, border: `1px solid ${meta.border}`, borderRadius: 99, padding: "0 6px", fontFamily: "var(--font-mono)" }}>
          +{people.length - 1}
        </span>
      )}
    </span>
  );
}
