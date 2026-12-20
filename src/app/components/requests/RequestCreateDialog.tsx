// 依頼の登録モーダル（ENHA2-060-5）。
//
// 項目は上から、依頼名・対象プロジェクト・依頼先と関連・優先度と期限・依頼内容。
//   ・対象プロジェクトを選ぶまで、人は選べない（選べる人がプロジェクトで決まるため）
//   ・依頼内容で @ した人が依頼先にも関連にもいなければ、関連に入れる。外したら @ をただの文字に戻す
//   ・対象プロジェクトを変えると外れる人・消えるリンクがあるときは、変える前に並べて確かめる
//   ・書きかけで閉じようとしたら確かめる
import { useCallback, useMemo, useRef, useState } from "react";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { ConfirmDialog } from "@/app/components/shared/ConfirmDialog";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { RichEditor, type MentionPerson } from "@/app/components/shared/RichEditor";
import { useToast } from "@/app/contexts/ToastContext";
import { useLinkSuggestions } from "@/app/hooks/useLinkSuggestions";
import { inputCls, labelCls, isBlankRichText } from "@/app/lib/helpers";
import {
  LINK_BLOCKED_MESSAGE, hasBlockedLink, mentionedIds, stripBlockedLinks, unmentionPeople,
} from "@/app/lib/requestLinkScope";
import {
  OTHER_PROJECT_LABEL, PRIORITY_OPTIONS, createRequest, duplicateEmails, newRequestId, scheduleLabel,
  type RequestOptions, type RequestPerson, type RequestPriority,
} from "@/app/lib/requests";
import { PeopleBoxes, type PeopleValue } from "./PeopleBoxes";
import { ScheduleDialog, SendSplitButton } from "./ScheduleSend";

/** 対象プロジェクトの選択肢で「その他（プロジェクトなし）」を表す値 */
const OTHER = "__other__";
const MAX_TITLE_LENGTH = 200;
const NO_ITEMS: never[] = [];
const noop = () => {};

interface PendingProject { value: string; leaving: RequestPerson[]; removedLinks: string[]; body: string }

export function RequestCreateDialog({ options, userName, onClose, onCreated }: {
  options: RequestOptions;
  userName: string;
  onClose: () => void;
  onCreated: (id: string) => void;
}) {
  const { toast } = useToast();
  const [title, setTitle] = useState("");
  /** "" = まだ選んでいない、OTHER = その他、それ以外はプロジェクトの ID */
  const [project, setProject] = useState("");
  const [people, setPeople] = useState<PeopleValue>({ assignees: [], related: [] });
  const [priority, setPriority] = useState<RequestPriority>("medium");
  const [dueDate, setDueDate] = useState("");
  const [body, setBody] = useState("");
  const [pendingProject, setPendingProject] = useState<PendingProject | null>(null);
  const [askClose, setAskClose] = useState(false);
  const [posting, setPosting] = useState(false);
  const postingRef = useRef(false);
  /** 同じ内容を送り直したときは同じ ID にする（返事が届かなかった送信が、実は保存されていた場合に2件にしない） */
  const sentRef = useRef<{ key: string; id: string } | null>(null);

  const projectRow = options.projects.find(p => p.id === project) ?? null;
  const emails = useMemo(() => duplicateEmails(options.people, userName), [options.people, userName]);

  const candidatesOf = useCallback((value: string): RequestPerson[] => {
    if (value === OTHER) return options.people;
    const p = options.projects.find(x => x.id === value);
    if (!p) return [];
    const ids = new Set(p.personIds);
    return options.people.filter(x => ids.has(x.id));
  }, [options]);
  const keysOf = useCallback((value: string) => options.projects.find(x => x.id === value)?.linkKeys ?? null, [options]);

  const candidates = useMemo(() => candidatesOf(project), [candidatesOf, project]);
  const linkScope = useMemo(() => ({ keys: keysOf(project) }), [keysOf, project]);
  const mentionPeople = useMemo<MentionPerson[]>(
    () => candidates.map(p => ({ id: p.id, name: p.name, sub: emails.get(p.id) })), [candidates, emails]);

  // # % $ の候補。切り替えた直後は前のプロジェクトの候補が残っているので、読み終わるまで渡さない
  const suggest = useLinkSuggestions(projectRow?.id ?? null);
  const ready = !!projectRow && suggest.loadedProjectId === projectRow.id;

  // @ した人を関連へ入れる。依頼先・関連のどちらかにいれば、そのまま
  const candidatesRef = useRef(candidates);
  candidatesRef.current = candidates;
  const onBodyChange = useCallback((html: string) => {
    setBody(html);
    const ids = mentionedIds(html);
    if (ids.length === 0) return;
    setPeople(cur => {
      const inside = new Set([...cur.assignees, ...cur.related].map(p => p.id));
      const add = candidatesRef.current.filter(p => ids.includes(p.id) && !inside.has(p.id));
      return add.length === 0 ? cur : { ...cur, related: [...cur.related, ...add] };
    });
  }, []);

  const onPeopleChange = (next: PeopleValue, removedIds: string[]) => {
    setPeople(next);
    // 外した人への @ は、ただの文字に戻す（通知も送らない）
    if (removedIds.length > 0) setBody(b => unmentionPeople(b, removedIds));
  };

  const applyProject = (value: string, nextBody: string) => {
    const allowed = new Set(candidatesOf(value).map(p => p.id));
    setProject(value);
    setPeople(cur => ({ assignees: cur.assignees.filter(p => allowed.has(p.id)), related: cur.related.filter(p => allowed.has(p.id)) }));
    setBody(nextBody);
  };
  const changeProject = (value: string) => {
    if (value === project) return;
    const allowed = new Set(candidatesOf(value).map(p => p.id));
    const leaving = [...people.assignees, ...people.related].filter(p => !allowed.has(p.id));
    // 前のプロジェクトの # % $ と、新しいプロジェクトでは使えないリンクを取り除く
    const stripped = stripBlockedLinks(unmentionPeople(body, leaving.map(p => p.id)), keysOf(value), { dropMentions: true });
    if (leaving.length === 0 && stripped.removed.length === 0) {
      applyProject(value, body);
      return;
    }
    setPendingProject({ value, leaving, removedLinks: stripped.removed.map(s => s || "（リンク）"), body: stripped.html });
  };

  const blankBody = isBlankRichText(body);
  const dirty = !!title.trim() || !!project || people.assignees.length + people.related.length > 0
    || priority !== "medium" || !!dueDate || !blankBody;
  const missing = [!title.trim() && "依頼名", !project && "対象プロジェクト", people.assignees.length === 0 && "依頼先"].filter(Boolean);
  const canSubmit = missing.length === 0;

  // DialogShell は閉じる処理が変わるたびに Esc の順番へ積み直す。人を選ぶメニューより上に来ないよう、作り直さない
  const dirtyRef = useRef(dirty);
  dirtyRef.current = dirty;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const requestClose = useCallback(() => {
    if (postingRef.current) return;
    if (dirtyRef.current) setAskClose(true); else onCloseRef.current();
  }, []);

  /** 送る前に止める理由があれば出して false。登録と予約で同じ決まり */
  const canSend = () => {
    if (!canSubmit) return false;
    if (!blankBody && hasBlockedLink(body, keysOf(project))) {
      toast(`${LINK_BLOCKED_MESSAGE}。依頼内容から取り除いてください`, "error");
      return false;
    }
    return true;
  };

  /** scheduledAt を渡すと予約（KAIZEN202612-039）。予約は失敗を投げる（日時のダイアログを開いたままにするため） */
  const submit = async (scheduledAt?: string) => {
    if (postingRef.current || !canSend()) return;
    postingRef.current = true;
    setPosting(true);
    try {
      const input = {
        title: title.trim(), projectId: project === OTHER ? null : project,
        assigneeIds: people.assignees.map(p => p.id), relatedIds: people.related.map(p => p.id),
        priority, dueDate: dueDate || null, body: blankBody ? "" : body,
        ...(scheduledAt ? { scheduledAt } : {}),
      };
      const key = JSON.stringify(input);
      if (sentRef.current?.key !== key) sentRef.current = { key, id: newRequestId() };
      const { id } = await createRequest({ id: sentRef.current.id, ...input });
      toast(scheduledAt ? `依頼を予約しました（${scheduleLabel(scheduledAt)} に送ります）` : "依頼を登録しました");
      setScheduling(false);
      onCreated(id);
    } catch (e) {
      toast(e instanceof Error ? e.message : "登録に失敗しました", "error");
      if (scheduledAt) throw e;
    } finally {
      postingRef.current = false;
      setPosting(false);
    }
  };
  const [scheduling, setScheduling] = useState(false);
  const openSchedule = () => { if (!postingRef.current && canSend()) setScheduling(true); };

  const projectOptions = [
    ...options.projects.map(p => ({ value: p.id, label: p.name })),
    { value: OTHER, label: OTHER_PROJECT_LABEL },
  ];

  return (
    <>
      <DialogShell title="依頼を登録" size="lg" onClose={requestClose} busy={posting}
        footer={<>
          {!canSubmit && (
            <span style={{ fontSize: 11.5, color: "#A09790", marginRight: "auto", alignSelf: "center" }}>
              {missing.join("・")}を入れると登録できます
            </span>
          )}
          <BtnSecondary onClick={requestClose} disabled={posting}>キャンセル</BtnSecondary>
          <SendSplitButton label="登録する" onClick={() => void submit()} onSchedule={openSchedule}
            disabled={!canSubmit} loading={posting} />
        </>}>
        <div data-request-create="">
          <label className={labelCls}>依頼名 *</label>
          <input value={title} maxLength={MAX_TITLE_LENGTH} onChange={e => setTitle(e.target.value)} autoFocus
            placeholder="例：ログインできない原因の調査" className={inputCls} data-field="title" />
        </div>

        <div data-field="project">
          <label className={labelCls}>対象プロジェクト *</label>
          <CustomSelect value={project} onChange={changeProject} options={projectOptions} placeholder="プロジェクトを選んでください" />
          <p style={{ fontSize: 11, color: "#A09790", margin: "5px 0 0 2px" }}>
            参加しているプロジェクトだけを選べます。選んだプロジェクトのメンバーに依頼でき、そのプロジェクトのチケットなどにリンクできます。
          </p>
        </div>

        <div data-field="people">
          <PeopleBoxes value={people} candidates={candidates} emails={emails} editable
            lockedReason={project ? undefined : "対象プロジェクトを選ぶと、人を選べます"}
            onChange={onPeopleChange} />
          {project && (
            <p style={{ fontSize: 11, color: "#A09790", margin: "5px 0 0 2px" }}>
              名前をドラッグするか、名前を押して、依頼先と関連を入れ替えられます。
            </p>
          )}
        </div>

        <div style={{ display: "flex", gap: 12 }}>
          <div style={{ flex: 1 }} data-field="priority">
            <label className={labelCls}>優先度</label>
            <CustomSelect value={priority} onChange={v => setPriority(v as RequestPriority)} options={PRIORITY_OPTIONS} />
          </div>
          <div style={{ flex: 1 }} data-field="due">
            <DatePicker label="期限" value={dueDate} onChange={setDueDate} />
          </div>
        </div>

        <div data-field="body">
          <label className={labelCls}>依頼内容</label>
          <RichEditor value={body} onChange={onBodyChange} minHeight={140} maxHeight={320}
            placeholder={project ? "依頼したいことを書いてください。@ で人を、# でチケットを入れられます" : "依頼したいことを書いてください"}
            mentionPeople={mentionPeople} linkScope={linkScope}
            tickets={ready ? suggest.tickets : NO_ITEMS} backlogItems={ready ? suggest.backlogItems : NO_ITEMS}
            wikiItems={ready ? suggest.wikiItems : NO_ITEMS} minuteItems={ready ? suggest.minuteItems : NO_ITEMS}
            fileItems={ready ? suggest.fileItems : NO_ITEMS}
            // 登録の途中で別の画面へ移らないよう、リンクを押しても何もしない
            onTicketClick={noop} onBacklogClick={noop} onWikiClick={noop} onMinuteClick={noop} onFileClick={noop}
            onInternalLinkClick={noop}
            onSubmit={() => void submit()} />
        </div>
      </DialogShell>

      {scheduling && (
        <ScheduleDialog title="予約して送信" submitLabel="予約する" dueDate={dueDate || null}
          note="選んだ日時に、依頼先・関連の人へ届けます。それまでは、あなたのほかには見えず、ベル・Slack も届きません。"
          onSubmit={iso => submit(iso)} onClose={() => setScheduling(false)} />
      )}

      {pendingProject && (
        <ConfirmDialog title="対象プロジェクトの変更" confirmLabel="変更する" confirmColor="#059669" hasWarningText={false}
          message={`「${pendingProject.value === OTHER ? OTHER_PROJECT_LABEL : options.projects.find(p => p.id === pendingProject.value)?.name ?? ""}」に変えると、次の内容が外れます。`}
          extra={
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }} data-project-change="">
              {pendingProject.leaving.length > 0 && (
                <ChangeList title="外れる人（このプロジェクトのメンバーではありません）"
                  items={pendingProject.leaving.map(p => (emails.get(p.id) ? `${p.name}（${emails.get(p.id)}）` : p.name))} />
              )}
              {pendingProject.removedLinks.length > 0 && (
                <ChangeList title="依頼内容から消えるリンク" items={pendingProject.removedLinks} />
              )}
            </div>
          }
          onConfirm={() => applyProject(pendingProject.value, pendingProject.body)}
          onClose={() => setPendingProject(null)} />
      )}

      {askClose && (
        <ConfirmDialog title="書きかけの依頼" confirmLabel="破棄して閉じる" hasWarningText={false}
          message={"入力した内容は保存されていません。\n閉じると、入力した内容は消えます。"}
          onConfirm={onClose} onClose={() => setAskClose(false)} />
      )}
    </>
  );
}

function ChangeList({ title, items }: { title: string; items: string[] }) {
  return (
    <div>
      <p style={{ fontSize: 11.5, fontWeight: 700, color: "#6B6458", margin: "0 0 4px" }}>{title}</p>
      <ul style={{ margin: 0, padding: "8px 12px 8px 26px", background: "#F7F8F9", borderRadius: 8, maxHeight: 160, overflowY: "auto" }}>
        {items.map((s, i) => <li key={i} style={{ fontSize: 12.5, color: "#1A1714", lineHeight: 1.7, overflowWrap: "anywhere" }}>{s}</li>)}
      </ul>
    </div>
  );
}
