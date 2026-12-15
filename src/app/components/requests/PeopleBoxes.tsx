// 依頼先・関連の2つの枠（ENHA2-060-5。詳細のパネルでも使う）。
//
//   ・「＋ 選ぶ」から何人でも選べる。もう片方の枠にいる人を選ぶと、こちらへ移る
//   ・名前をドラッグすると、もう片方の枠へ移る（マウス・指・ペンのどれでも動くよう、Pointer Events で作る。
//     HTML のドラッグ＆ドロップは iPad・Mac のアプリで動かないことがあるため使わない）
//   ・名前を押すと「関連へ移す／依頼先へ移す」「外す」のメニューが出る（ドラッグできない環境でも移せる）
//
// commit:
//   immediate = 選ぶたびにすぐ反映（登録のモーダル。登録ボタンを押すまで保存しない）
//   confirm   = 選んでから「決定」で反映（詳細のパネル。1回の操作で通知を1回にまとめるため）
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { ArrowLeftRight, Check, Plus, Search, UserMinus, X } from "lucide-react";
import { Avatar } from "@/app/components/shared/Avatar";
import { AnchoredMenu, MenuItem } from "./AnchoredMenu";
import { escStack } from "@/app/lib/escStack";
import type { MemberKind, RequestPerson } from "@/app/lib/requests";

export interface PeopleValue { assignees: RequestPerson[]; related: RequestPerson[] }

export const KIND_META: Record<MemberKind, { label: string; color: string; bg: string; border: string }> = {
  assignee: { label: "依頼先", color: "#059669", bg: "#ECFDF5", border: "#A7F3D0" },
  related:  { label: "関連",   color: "#2563EB", bg: "#EFF6FF", border: "#BFDBFE" },
};

const other = (k: MemberKind): MemberKind => (k === "assignee" ? "related" : "assignee");
const listOf = (v: PeopleValue, k: MemberKind) => (k === "assignee" ? v.assignees : v.related);
const build = (k: MemberKind, mine: RequestPerson[], theirs: RequestPerson[]): PeopleValue =>
  k === "assignee" ? { assignees: mine, related: theirs } : { assignees: theirs, related: mine };

/** 指を少し動かしただけでは、押したとみなす（ドラッグにしない） */
const DRAG_THRESHOLD = 5;

export function PeopleBoxes({
  value, candidates, emails, editable, lockedReason, commit = "immediate", requireAssignee = false,
  onChange, onBlocked, layout = "columns",
}: {
  value: PeopleValue;
  /** 選べる人 */
  candidates: RequestPerson[];
  /** 同じ名前の人がいるときに添えるメールアドレス（人の ID → メール） */
  emails: Map<string, string>;
  editable: boolean;
  /** 人を選べない理由（例：対象プロジェクトを選ぶ前）。あると、枠を押せなくして理由を出す */
  lockedReason?: string;
  commit?: "immediate" | "confirm";
  /** 依頼先を0人にさせない（登録済みの依頼） */
  requireAssignee?: boolean;
  /** removedIds は、依頼先からも関連からも外れた人 */
  onChange: (next: PeopleValue, removedIds: string[]) => void;
  /** 依頼先を0人にしようとしたとき */
  onBlocked?: (message: string) => void;
  layout?: "columns" | "rows";
}) {
  const active = editable && !lockedReason;
  const boxRefs = { assignee: useRef<HTMLDivElement>(null), related: useRef<HTMLDivElement>(null) };
  const [picker, setPicker] = useState<MemberKind | null>(null);
  const [chipMenu, setChipMenu] = useState<{ kind: MemberKind; id: string } | null>(null);
  const [drag, setDrag] = useState<{ kind: MemberKind; person: RequestPerson; x: number; y: number; over: MemberKind | null } | null>(null);

  // 対象プロジェクトを変えた等で選べなくなったら、開いているものを閉じる
  useEffect(() => { if (!active) { setPicker(null); setChipMenu(null); setDrag(null); } }, [active]);

  const guard = (next: PeopleValue): boolean => {
    if (requireAssignee && next.assignees.length === 0) {
      onBlocked?.("依頼先は1人以上必要です");
      return false;
    }
    return true;
  };

  const move = (id: string, from: MemberKind) => {
    const person = listOf(value, from).find(p => p.id === id);
    if (!person) return;
    const next = build(from, listOf(value, from).filter(p => p.id !== id), [...listOf(value, other(from)), person]);
    if (guard(next)) onChange(next, []);
  };
  const remove = (id: string, from: MemberKind) => {
    const next = build(from, listOf(value, from).filter(p => p.id !== id), listOf(value, other(from)));
    if (guard(next)) onChange(next, [id]);
  };

  // ── ドラッグ ──
  const dragRef = useRef<{ kind: MemberKind; person: RequestPerson; startX: number; startY: number; pointerId: number; moved: boolean } | null>(null);
  /** ドラッグを終えた直後の click で、メニューを開かない */
  const suppressClickRef = useRef(false);
  const overOf = (x: number, y: number): MemberKind | null => {
    for (const k of ["assignee", "related"] as const) {
      const r = boxRefs[k].current?.getBoundingClientRect();
      if (r && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return k;
    }
    return null;
  };
  const onChipPointerDown = (e: React.PointerEvent, kind: MemberKind, person: RequestPerson) => {
    if (!active || e.button !== 0 || (e.target as HTMLElement).closest("[data-chip-remove]")) return;
    dragRef.current = { kind, person, startX: e.clientX, startY: e.clientY, pointerId: e.pointerId, moved: false };
  };
  useEffect(() => {
    const onMove = (e: PointerEvent) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      if (!d.moved && Math.hypot(e.clientX - d.startX, e.clientY - d.startY) < DRAG_THRESHOLD) return;
      if (!d.moved) { d.moved = true; setChipMenu(null); setPicker(null); }
      e.preventDefault();
      setDrag({ kind: d.kind, person: d.person, x: e.clientX, y: e.clientY, over: overOf(e.clientX, e.clientY) });
    };
    const finish = (e: PointerEvent, drop: boolean) => {
      const d = dragRef.current;
      if (!d || e.pointerId !== d.pointerId) return;
      dragRef.current = null;
      if (!d.moved) return;
      suppressClickRef.current = true;
      window.setTimeout(() => { suppressClickRef.current = false; }, 0);
      setDrag(null);
      const over = overOf(e.clientX, e.clientY);
      if (drop && over && over !== d.kind) moveRef.current(d.person.id, d.kind);
    };
    const onUp = (e: PointerEvent) => finish(e, true);
    const onCancel = (e: PointerEvent) => finish(e, false);
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
    };
  }, []); // eslint-disable-line react-hooks/exhaustive-deps
  const moveRef = useRef(move);
  moveRef.current = move;

  // ドラッグ中の Esc は、ドラッグだけをやめる（モーダルを閉じない）
  useEffect(() => {
    if (!drag) return;
    const cancel = () => { dragRef.current = null; setDrag(null); };
    escStack.push(cancel);
    return () => escStack.pop(cancel);
  }, [!!drag]); // eslint-disable-line react-hooks/exhaustive-deps

  const box = (kind: MemberKind) => {
    const meta = KIND_META[kind];
    const people = listOf(value, kind);
    const dropping = drag && drag.kind !== kind && drag.over === kind;
    return (
      <div key={kind} style={{ minWidth: 0, flex: 1, display: layout === "rows" ? "flex" : "block", gap: 12, alignItems: "flex-start" }}>
        <p style={{
          fontSize: layout === "rows" ? 12 : 10, fontWeight: 700, color: layout === "rows" ? "#A09790" : "#A8A29E",
          letterSpacing: layout === "rows" ? 0 : "0.08em", margin: layout === "rows" ? "6px 0 0" : "0 0 6px",
          width: layout === "rows" ? 52 : undefined, flexShrink: 0,
        }}>
          {meta.label}{kind === "assignee" && layout === "columns" && " *"}
        </p>
        <div ref={boxRefs[kind]} data-people-box={kind}
          style={{
            flex: 1, minWidth: 0, minHeight: layout === "rows" ? 32 : 76, padding: layout === "rows" ? 2 : 8, borderRadius: 10,
            display: "flex", flexWrap: "wrap", alignContent: "flex-start", gap: 6,
            background: dropping ? meta.bg : layout === "rows" ? "transparent" : "#F7F8F9",
            border: layout === "rows"
              ? `1.5px dashed ${dropping ? meta.color : "transparent"}`
              : `1.5px ${dropping ? "dashed" : "solid"} ${dropping ? meta.color : "rgba(26,23,20,0.10)"}`,
            transition: "background 0.12s, border-color 0.12s",
          }}>
          {people.length === 0 && (layout === "rows" || lockedReason) && (
            <span style={{ fontSize: 12, color: "#B7B1AA", padding: "5px 2px" }}>{lockedReason && kind === "assignee" ? lockedReason : "なし"}</span>
          )}
          {people.map(p => (
            <PersonChip key={p.id} person={p} kind={kind} email={emails.get(p.id)} editable={active}
              dragging={drag?.person.id === p.id}
              onPointerDown={e => onChipPointerDown(e, kind, p)}
              onClick={() => { if (!suppressClickRef.current) setChipMenu(m => (m?.id === p.id ? null : { kind, id: p.id })); }}
              onRemove={() => remove(p.id, kind)}
              menu={chipMenu?.id === p.id && chipMenu.kind === kind ? (anchor =>
                <AnchoredMenu anchorRef={anchor} width={180} onClose={() => setChipMenu(null)}>
                  <div style={{ padding: 4 }}>
                    <MenuItem icon={<ArrowLeftRight style={{ width: 13, height: 13, color: KIND_META[other(kind)].color }} />}
                      onClick={() => { setChipMenu(null); move(p.id, kind); }}>
                      {KIND_META[other(kind)].label}へ移す
                    </MenuItem>
                    <MenuItem danger icon={<UserMinus style={{ width: 13, height: 13 }} />}
                      onClick={() => { setChipMenu(null); remove(p.id, kind); }}>
                      外す
                    </MenuItem>
                  </div>
                </AnchoredMenu>) : null}
            />
          ))}
          {active && (
            <PickButton open={picker === kind} onToggle={() => setPicker(k => (k === kind ? null : kind))}>
              {anchor => (
                <PeoplePicker anchorRef={anchor} kind={kind} value={value} candidates={candidates} emails={emails}
                  commit={commit} onClose={() => setPicker(null)}
                  onApply={(next, removed) => { if (guard(next)) { onChange(next, removed); return true; } return false; }} />
              )}
            </PickButton>
          )}
        </div>
      </div>
    );
  };

  return (
    <div style={{ display: "flex", flexDirection: layout === "rows" ? "column" : "row", gap: layout === "rows" ? 8 : 12 }}>
      {box("assignee")}
      {box("related")}
      {drag && createPortal(
        <div style={{
          position: "fixed", left: drag.x + 10, top: drag.y + 8, zIndex: 9000, pointerEvents: "none",
          display: "inline-flex", alignItems: "center", gap: 6, padding: "3px 10px 3px 3px", borderRadius: 99,
          background: "#FFF", border: `1.5px solid ${KIND_META[drag.over && drag.over !== drag.kind ? drag.over : drag.kind].color}`,
          boxShadow: "0 8px 20px rgba(0,0,0,0.18)", fontSize: 12, fontWeight: 700, color: "#1A1714",
        }}>
          <Avatar name={drag.person.name} size="xs" />{drag.person.name}
        </div>,
        document.body,
      )}
    </div>
  );
}

function PersonChip({ person, kind, email, editable, dragging, onPointerDown, onClick, onRemove, menu }: {
  person: RequestPerson; kind: MemberKind; email?: string; editable: boolean; dragging: boolean;
  onPointerDown: (e: React.PointerEvent) => void; onClick: () => void; onRemove: () => void;
  menu: ((anchor: React.RefObject<HTMLElement | null>) => React.ReactNode) | null;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const meta = KIND_META[kind];
  const style: CSSProperties = {
    display: "inline-flex", alignItems: "center", gap: 6, maxWidth: "100%", minWidth: 0,
    padding: editable ? "2px 4px 2px 2px" : "2px 10px 2px 2px", borderRadius: 99,
    background: "#FFF", border: `1px solid ${meta.border}`, fontSize: 12, fontWeight: 600, color: "#1A1714",
    cursor: editable ? "grab" : "default", opacity: dragging ? 0.4 : 1,
    // 指で押したまま動かしたときに、画面がスクロールせずにドラッグになるように
    touchAction: editable ? "none" : undefined, userSelect: "none", WebkitUserSelect: "none",
  };
  if (!editable) {
    return (
      <div style={style} data-person-chip={person.id}>
        <Avatar name={person.name} size="xs" />
        <PersonName name={person.name} email={email} />
      </div>
    );
  }
  return (
    <>
      <div ref={ref} role="button" tabIndex={0} data-person-chip={person.id} style={style}
        onPointerDown={onPointerDown} onClick={onClick}
        // ime-ok:文字を入力する欄ではなく、名前の札をボタンとして押す操作
        onKeyDown={e => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onClick(); } }}>
        <Avatar name={person.name} size="xs" />
        <PersonName name={person.name} email={email} />
        <button type="button" data-chip-remove="" aria-label={`${person.name}を外す`}
          onClick={e => { e.stopPropagation(); onRemove(); }}
          style={{ display: "flex", padding: 3, border: "none", borderRadius: 99, background: "transparent", color: "#A09790", cursor: "pointer", flexShrink: 0 }}
          onMouseEnter={e => { e.currentTarget.style.background = "#F4F5F6"; e.currentTarget.style.color = "#DC2626"; }}
          onMouseLeave={e => { e.currentTarget.style.background = "transparent"; e.currentTarget.style.color = "#A09790"; }}>
          <X style={{ width: 11, height: 11 }} />
        </button>
      </div>
      {menu?.(ref)}
    </>
  );
}

export function PersonName({ name, email }: { name: string; email?: string }) {
  return (
    <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
      {name}
      {email && <span style={{ marginLeft: 4, fontSize: 10.5, fontWeight: 500, color: "#A09790" }}>{email}</span>}
    </span>
  );
}

function PickButton({ open, onToggle, children }: {
  open: boolean; onToggle: () => void; children: (anchor: React.RefObject<HTMLElement | null>) => React.ReactNode;
}) {
  const ref = useRef<HTMLButtonElement>(null);
  return (
    <>
      <button ref={ref} type="button" onClick={onToggle} data-people-pick=""
        style={{
          display: "inline-flex", alignItems: "center", gap: 4, padding: "4px 10px", borderRadius: 99,
          border: "1px dashed rgba(26,23,20,0.22)", background: open ? "#FFF" : "transparent",
          fontSize: 11.5, fontWeight: 700, color: "#6B6458", cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap",
        }}>
        <Plus style={{ width: 12, height: 12 }} />選ぶ
      </button>
      {open && children(ref)}
    </>
  );
}

function PeoplePicker({ anchorRef, kind, value, candidates, emails, commit, onClose, onApply }: {
  anchorRef: React.RefObject<HTMLElement | null>;
  kind: MemberKind; value: PeopleValue; candidates: RequestPerson[]; emails: Map<string, string>;
  commit: "immediate" | "confirm";
  onClose: () => void;
  /** 反映できたら true */
  onApply: (next: PeopleValue, removedIds: string[]) => boolean;
}) {
  const [query, setQuery] = useState("");
  const mineIds = useMemo(() => new Set(listOf(value, kind).map(p => p.id)), [value, kind]);
  const theirIds = useMemo(() => new Set(listOf(value, other(kind)).map(p => p.id)), [value, kind]);
  // 「決定」で反映するときの、選んでいる途中の人
  const [draft, setDraft] = useState<Set<string>>(() => new Set(mineIds));
  const picked = commit === "immediate" ? mineIds : draft;

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? candidates.filter(p => p.name.toLowerCase().includes(q) || (p.email ?? "").toLowerCase().includes(q)) : candidates;
  }, [candidates, query]);

  /** 選んだ人の集まりから、2つの枠を組み直す。並びは、もとから居た人が先、足した人は候補の並び */
  const nextFrom = (ids: Set<string>): [PeopleValue, string[]] => {
    const kept = listOf(value, kind).filter(p => ids.has(p.id));
    const added = candidates.filter(p => ids.has(p.id) && !mineIds.has(p.id));
    const removed = listOf(value, kind).filter(p => !ids.has(p.id)).map(p => p.id);
    const theirs = listOf(value, other(kind)).filter(p => !ids.has(p.id));
    return [build(kind, [...kept, ...added], theirs), removed];
  };

  const toggle = (id: string) => {
    const ids = new Set(picked);
    if (ids.has(id)) ids.delete(id); else ids.add(id);
    if (commit === "immediate") onApply(...nextFrom(ids));
    else setDraft(ids);
  };
  const changed = commit === "confirm" && (draft.size !== mineIds.size || Array.from(draft).some(id => !mineIds.has(id)));

  return (
    <AnchoredMenu anchorRef={anchorRef} width={300} maxHeight={360} onClose={onClose}>
      <div style={{ padding: 8, borderBottom: "1px solid rgba(26,23,20,0.07)", flexShrink: 0 }}>
        <p style={{ fontSize: 11, fontWeight: 700, color: KIND_META[kind].color, margin: "0 0 6px 2px" }}>{KIND_META[kind].label}を選ぶ（何人でも）</p>
        <div style={{ position: "relative" }}>
          <Search style={{ position: "absolute", left: 8, top: "50%", transform: "translateY(-50%)", width: 12, height: 12, color: "#B0A9A4" }} />
          <input autoFocus value={query} onChange={e => setQuery(e.target.value)} placeholder="名前・メールで絞り込む"
            style={{ width: "100%", padding: "6px 8px 6px 26px", fontSize: 12, border: "1px solid rgba(26,23,20,0.12)", borderRadius: 7, outline: "none", fontFamily: "inherit" }} />
        </div>
      </div>
      <div style={{ overflowY: "auto", padding: 4, flex: "1 1 auto", minHeight: 0 }}>
        {shown.length === 0 && (
          <p style={{ fontSize: 12, color: "#A09790", padding: "10px 8px", margin: 0 }}>
            {candidates.length === 0 ? "選べる人がいません" : "該当する人がいません"}
          </p>
        )}
        {shown.map(p => {
          const on = picked.has(p.id);
          const elsewhere = theirIds.has(p.id) && !(commit === "confirm" && on);
          return (
            <button key={p.id} type="button" onClick={() => toggle(p.id)} data-pick-person={p.id}
              style={{
                display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "6px 8px", border: "none", borderRadius: 7,
                background: on ? KIND_META[kind].bg : "transparent", cursor: "pointer", textAlign: "left", fontFamily: "inherit",
              }}
              onMouseEnter={e => { if (!on) e.currentTarget.style.background = "#F4F5F6"; }}
              onMouseLeave={e => { e.currentTarget.style.background = on ? KIND_META[kind].bg : "transparent"; }}>
              <span style={{
                width: 14, height: 14, borderRadius: 4, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                background: on ? KIND_META[kind].color : "#FFF", border: on ? "none" : "1.5px solid rgba(26,23,20,0.18)",
              }}>
                {on && <Check style={{ width: 10, height: 10, color: "#FFF" }} />}
              </span>
              <Avatar name={p.name} size="xs" />
              <span style={{ flex: 1, minWidth: 0, fontSize: 12.5, fontWeight: 600, color: "#1A1714" }}>
                <PersonName name={p.name} email={emails.get(p.id)} />
              </span>
              {elsewhere && (
                <span style={{ fontSize: 10, fontWeight: 700, color: KIND_META[other(kind)].color, background: KIND_META[other(kind)].bg, borderRadius: 99, padding: "1px 7px", flexShrink: 0 }}>
                  {KIND_META[other(kind)].label}
                </span>
              )}
            </button>
          );
        })}
      </div>
      {commit === "confirm" && (
        <div style={{ display: "flex", justifyContent: "flex-end", gap: 6, padding: 8, borderTop: "1px solid rgba(26,23,20,0.07)", flexShrink: 0 }}>
          <button type="button" onClick={onClose}
            style={{ padding: "6px 12px", fontSize: 12, fontWeight: 700, color: "#6B6458", background: "#F4F5F6", border: "none", borderRadius: 8, cursor: "pointer", fontFamily: "inherit" }}>
            キャンセル
          </button>
          <button type="button" disabled={!changed} onClick={() => { if (onApply(...nextFrom(draft))) onClose(); }}
            style={{ padding: "6px 14px", fontSize: 12, fontWeight: 700, color: "#FFF", background: changed ? "#059669" : "#D1D5DB", border: "none", borderRadius: 8, cursor: changed ? "pointer" : "not-allowed", fontFamily: "inherit" }}>
            決定
          </button>
        </div>
      )}
    </AnchoredMenu>
  );
}
