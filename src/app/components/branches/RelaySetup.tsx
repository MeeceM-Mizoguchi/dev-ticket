// 外からつなげない AWS の RDS・Aurora に、AWS の中の中継役を通して SQL を流すための、設定の手順（KAIZEN202612-061）。
// 接続先の登録の画面（EnvDbDialog の TargetForm）で、種類が「AWS（RDS・Aurora）」・つなぎ方が「中継役を通す」のときに出す。
//
//   1 必要な値と、AWS の画面のどこで見られるか → 2 入力（欄ごとに形を確かめる）→ 3 設定ファイルを作って、AWS で作成する
//   → 4 中継役の URL を貼って、接続を確かめる → 5 実行済みを確かめ、自動で流すをオンにする（モーダルの下の「完了する」から）
//
// 手順 2 の「設定ファイルを作る」で接続先を保存するので、そのあとは途中で閉じても、入力した値と進み具合が残る
// （パスワードは暗号化して保存し、画面には出さない）。
import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { Check, Download } from "lucide-react";
import { checkDbSql, relayStep, type FlowRelay } from "@/app/lib/githubFlow";
import { inputCls } from "@/app/lib/helpers";
import { regionOfHost, RELAY_FIELDS, relayInputProblems, relayUrlProblem, type RelayField, type RelayForm } from "@/app/lib/relayInput";
import { C, Code, LinkBtn, MONO, Notice, SmallBtn } from "./parts";

const messageOf = (e: unknown) => (e as Error)?.message || "処理に失敗しました。時間をおいて、もう一度お試しください。";

/** 番号つきの手順の1つ。今の手順だけ中身を出す */
function Step({ n, now, title, summary, onEdit, children }: { n: number; now: number; title: string; summary?: ReactNode; onEdit?: () => void; children?: ReactNode }) {
  const done = n < now, open = n === now;
  return (
    <div data-relay-step={n} data-state={done ? "done" : open ? "now" : "later"} style={{ display: "flex", gap: 10 }}>
      <div aria-hidden style={{
        width: 22, height: 22, borderRadius: 999, flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11.5, fontWeight: 700,
        background: done ? C.green : open ? C.text : "#EEECE9", color: done || open ? "#fff" : C.sub,
      }}>{done ? <Check style={{ width: 13, height: 13 }} /> : n}</div>
      <div style={{ flex: 1, minWidth: 0, paddingTop: 2 }}>
        <div style={{ display: "flex", gap: 8, alignItems: "baseline", flexWrap: "wrap" }}>
          <p style={{ margin: 0, fontSize: 12.5, fontWeight: 700, lineHeight: "18px", color: open || done ? C.text : C.sub }}>
            {open && <span style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)" }}>今の手順：</span>}手順{n}　{title}
          </p>
          {done && onEdit && <LinkBtn onClick={onEdit}>直す</LinkBtn>}
        </div>
        {done && summary && <div style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7, marginTop: 2, wordBreak: "break-all" }}>{summary}</div>}
        {open && <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 10 }}>{children}</div>}
      </div>
    </div>
  );
}

const ol: CSSProperties = { fontSize: 12, color: C.text, lineHeight: 1.8, paddingLeft: 18, margin: 0, listStyle: "decimal" };
const small: CSSProperties = { margin: 0, fontSize: 11.5, color: C.sub, lineHeight: 1.7 };
const label: CSSProperties = { display: "block", fontSize: 12, fontWeight: 600, color: C.text, marginBottom: 4 };
const fieldError: CSSProperties = { margin: "4px 0 0", fontSize: 11.5, color: C.red, lineHeight: 1.7 };
const B = ({ children }: { children: ReactNode }) => <b style={{ fontWeight: 700 }}>{children}</b>;

export function RelaySetup({ projectId, repo, id, saved, form, onForm, notReady, disabled, saveDraft, onProgress }: {
  projectId: string; repo: string;
  /** 保存した接続先（まだなら null） */
  id: string | null;
  /** 保存した中継役の設定（まだなら null） */
  saved: FlowRelay | null;
  form: RelayForm; onForm: (f: RelayForm) => void;
  /** 名前などが足りず、まだ保存できない理由（足りていれば null） */
  notReady: string | null;
  disabled: boolean;
  /** 入力した値で接続先を保存する。保存した接続先の ID と、中継役の設定を返す */
  saveDraft: () => Promise<{ id: string; relay: FlowRelay }>;
  /** 中継役の設定が変わった（保存した・手順が進んだ） */
  onProgress: (relay: FlowRelay) => void;
}) {
  const [now, setNow] = useState<number>(() => saved?.step ?? 1);
  const [tried, setTried] = useState(false);
  const [url, setUrl] = useState(saved?.url ?? "");
  const [file, setFile] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "created" | "check" | null>(null);
  const busyRef = useRef(false); // BUG-05
  const [error, setError] = useState<string | null>(null);
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  const name = saved?.name ?? "";
  const region = saved?.region || form.region.trim().toLowerCase();
  const problems = relayInputProblems(form, tried, !id);
  const blocked = Object.keys(relayInputProblems(form, true, !id)).length > 0;
  const urlBad = url.trim() ? relayUrlProblem(url, region) : null;
  const off = disabled || !!busy;
  /** 前に作った中継役がある（設定ファイルを作り直したら、スタックを「更新」する） */
  const update = !!saved?.url;

  const set = (k: RelayField, v: string) => {
    const next = { ...form, [k]: v };
    // ホスト名からリージョンを入れる（自分で別の値を入れていたら変えない）
    if (k === "host") {
      const r = regionOfHost(v);
      if (r && (!form.region.trim() || form.region.trim().toLowerCase() === regionOfHost(form.host))) next.region = r;
    }
    onForm(next);
    setError(null);
  };

  const run = async (kind: "save" | "created" | "check", f: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setError(null);
    try { await f(); } catch (e) { setError(messageOf(e)); } finally { busyRef.current = false; setBusy(null); }
  };

  /** 手順 2 → 3：保存して、設定ファイルをダウンロードする */
  const makeFile = () => {
    setTried(true);
    if (blocked || notReady) return;
    void run("save", async () => {
      const r = await saveDraft();
      const t = await relayStep({ projectId, repo, id: r.id, action: "template" });
      const blob = new Blob([t.text], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = t.fileName;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
      setFile(t.fileName);
      onProgress({ ...r.relay, ...t.relay, name: t.name });
      setNow(3);
    });
  };

  /** 手順 3 → 4 */
  const created = () => run("created", async () => {
    const r = await relayStep({ projectId, repo, id: id!, action: "created" });
    onProgress({ ...r.relay, name });
    setNow(4);
  });

  /** 手順 4：URL を保存して、中継役を通して DB につながるかを確かめる */
  const checkUrl = () => {
    if (!url.trim() || urlBad) return;
    setCheck(null);
    void run("check", async () => {
      const saved4 = await relayStep({ projectId, repo, id: id!, action: "url", url: url.trim() });
      onProgress({ ...saved4.relay, name });
      try {
        const r = await checkDbSql({ projectId, repo, id: id!, sqlUrl: "" });
        setCheck({ ok: true, text: `中継役を通して、DB につながりました。テーブルを変えられるユーザーです。${r.notOwned ? `ただし、ほかのユーザーが持ち主のテーブルが ${r.notOwned}件あり、それを変える SQL は失敗することがあります。` : ""}` });
        onProgress({ ...saved4.relay, name, step: 5 });
        setNow(5);
      } catch (e) {
        setCheck({ ok: false, text: messageOf(e) });
      }
    });
  };

  const fileName = file ?? (name ? `${name}.json` : "設定ファイル");
  return (
    <div data-relay-setup="" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
      <Step n={1} now={now} title="必要な値を確かめる" onEdit={() => setNow(1)} summary="AWS の RDS の画面で見られる値です。">
        <p style={small}>
          DB と同じ AWS の中に、SQL を流す小さな処理（中継役・Lambda）を置き、Dev Ticket はそこに SQL を頼みます。DB を外に公開する必要はありません。
          設定は、この接続先につき最初の1回だけです。次の値を、AWS のコンソールの「RDS」→「データベース」で DB を選んで確かめてください。
        </p>
        <div style={{ border: `1px solid ${C.line}`, borderRadius: 8, overflow: "hidden" }}>
          {RELAY_FIELDS.map((f, i) => (
            <div key={f.key} style={{ display: "flex", flexWrap: "wrap", gap: "2px 12px", padding: "7px 10px", borderTop: i ? `1px solid ${C.line}` : "none", fontSize: 12 }}>
              <span style={{ flex: "0 0 160px", fontWeight: 600, color: C.text }}>{f.label}</span>
              <span style={{ flex: "1 1 260px", color: C.sub, lineHeight: 1.7 }}>{f.where}</span>
            </div>
          ))}
        </div>
        <div><SmallBtn onClick={() => setNow(2)} disabled={off}>値を入力する</SmallBtn></div>
      </Step>

      <Step n={2} now={now} title="値を入力する" onEdit={() => setNow(2)}
        summary={saved ? <><span style={{ fontFamily: MONO }}>{saved.host}:{saved.port}/{saved.database}</span>（{saved.region}・{saved.vpcId}）</> : null}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))", gap: 10 }}>
          {RELAY_FIELDS.map(f => (
            <div key={f.key} style={f.key === "host" || f.key === "subnetIds" ? { gridColumn: "1 / -1" } : undefined}>
              <label htmlFor={`relay-${f.key}`} style={label}>{f.label}</label>
              <input id={`relay-${f.key}`} className={inputCls} value={form[f.key]} disabled={off} autoComplete={f.key === "password" ? "new-password" : "off"} spellCheck={false}
                type={f.key === "password" ? "password" : "text"} inputMode={f.key === "port" ? "numeric" : undefined}
                placeholder={f.key === "password" && id ? "登録済み（変えるときだけ入力）" : f.placeholder}
                aria-invalid={!!problems[f.key]} aria-describedby={problems[f.key] ? `relay-${f.key}-error` : undefined}
                style={{ width: "100%", boxSizing: "border-box", fontFamily: f.key === "password" ? undefined : MONO }}
                onChange={e => set(f.key, e.target.value)} />
              {problems[f.key] && <p id={`relay-${f.key}-error`} role="alert" data-relay-problem={f.key} style={fieldError}>{problems[f.key]}</p>}
            </div>
          ))}
        </div>
        <p style={small}>パスワードは暗号化して Dev Ticket に保存し、画面には二度と出しません。設定ファイルには入れません。</p>
        <Notice tone="amber">
          次の手順で、AWS に中継役を作成します。<B>AWS で作成する権限を持つ人が操作します。お客様の AWS のときは、お客様の許可を取ってください。</B>
          中継役の利用料は、その AWS にかかります。DB のセキュリティグループには、中継役からの接続を許す設定が1つ増えます（外からの接続は開けません）。
        </Notice>
        {notReady && tried && <p role="alert" style={fieldError}>{notReady}</p>}
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <SmallBtn onClick={makeFile} disabled={off || (tried && (blocked || !!notReady))} loading={busy === "save"}><Download style={{ width: 12, height: 12 }} />{busy === "save" ? "作っています" : update ? "保存して、設定ファイルを作り直す" : "保存して、設定ファイルを作る"}</SmallBtn>
          {saved && <LinkBtn onClick={() => setNow(saved.step)}>入力を変えずに戻る</LinkBtn>}
        </div>
      </Step>

      <Step n={3} now={now} title="設定ファイルを作って、AWS で作成する" onEdit={() => setNow(3)} summary={name ? <>スタック「<span style={{ fontFamily: MONO }}>{name}</span>」</> : null}>
        <p style={{ ...small, color: C.green }}>{file ? `設定ファイル「${file}」をダウンロードしました。` : "設定ファイルは、手順2の「保存して、設定ファイルを作る」でダウンロードできます。"}</p>
        {update ? (
          <ol style={ol}>
            <li>AWS のコンソールで、右上のリージョンを <Code>{region}</Code> にして、「CloudFormation」の「スタック」を開く</li>
            <li>スタック「<Code>{name}</Code>」を選び、「更新」を押す</li>
            <li>「既存テンプレートを置き換える」→「テンプレートファイルのアップロード」で、ダウンロードした <Code>{fileName}</Code> を選び、「次へ」</li>
            <li>次の画面は、そのまま「次へ」。最後の画面の下で「AWS CloudFormation によって IAM リソースが作成される場合があることを承認します。」にチェックを入れ、「送信」を押す</li>
            <li>状態が「UPDATE_COMPLETE」になるまで待つ（数分）</li>
          </ol>
        ) : (
          <ol style={ol}>
            <li>AWS のコンソールに、DB と同じ AWS アカウントでログインし、右上のリージョンを <Code>{region}</Code> にする</li>
            <li>「CloudFormation」を開き、「スタックの作成」→「新しいリソースを使用 (標準)」を押す</li>
            <li>「既存のテンプレートを選択」→「テンプレートファイルのアップロード」→「ファイルの選択」で、ダウンロードした <Code>{fileName}</Code> を選び、「次へ」</li>
            <li>スタックの名前に <Code>{name}</Code> と入れて「次へ」。次の画面は、そのまま「次へ」</li>
            <li>最後の画面の下で「AWS CloudFormation によって IAM リソースが作成される場合があることを承認します。」にチェックを入れ、「送信」を押す</li>
            <li>状態が「CREATE_COMPLETE」になるまで待つ（数分）</li>
          </ol>
        )}
        <p style={small}>
          作成されるもの：中継役（Lambda「{name}」）・その実行の役割・中継役のセキュリティグループ（DB のポートへの送信だけ）・DB のセキュリティグループに足す「中継役からの接続を許す」設定・呼び出し用の URL・記録（30 日で消えます）。
          記録には、パスワードと SQL の本文を残しません。
        </p>
        <div><SmallBtn onClick={() => void created()} disabled={off} loading={busy === "created"}>{busy === "created" ? "進めています" : `${update ? "UPDATE_COMPLETE" : "CREATE_COMPLETE"} になった`}</SmallBtn></div>
      </Step>

      <Step n={4} now={now} title="中継役の URL を貼って、接続を確かめる" onEdit={() => setNow(4)} summary={saved?.url ? <span style={{ fontFamily: MONO }}>{saved.url}</span> : null}>
        <p style={small}>CloudFormation のスタック「{name}」の「出力」タブの <Code>RelayUrl</Code> の値をコピーして、貼ってください。</p>
        <div>
          <label htmlFor="relay-url" style={label}>中継役の URL</label>
          <input id="relay-url" className={inputCls} value={url} disabled={off} autoComplete="off" spellCheck={false} placeholder={`https://〜.lambda-url.${region || "ap-northeast-1"}.on.aws/`}
            aria-invalid={!!urlBad} style={{ width: "100%", boxSizing: "border-box", fontFamily: MONO }} onChange={e => { setUrl(e.target.value); setCheck(null); setError(null); }} />
          {urlBad && <p role="alert" data-relay-problem="url" style={fieldError}>{urlBad}</p>}
        </div>
        <div><SmallBtn onClick={checkUrl} disabled={off || !url.trim() || !!urlBad} loading={busy === "check"}>{busy === "check" ? "確かめています" : "接続を確かめる"}</SmallBtn></div>
        {check && !check.ok && <div role="alert" data-relay-check="ng"><Notice tone="red">{check.text}</Notice></div>}
      </Step>

      <Step n={5} now={now} title="実行済みを確かめ、自動で流す">
        {check?.ok && <p role="status" data-relay-check="ok" style={{ margin: 0, fontSize: 12, color: C.green, background: C.greenBg, borderRadius: 8, padding: "8px 10px", lineHeight: 1.6 }}>{check.text}</p>}
        <p style={small}>
          下の「完了する」を押すと、この DB で、どの SQL まで実行済みかを確かめる画面に進みます。確かめたあと、インフラの「データベース」で「マージのときに SQL を自動で流す」をオンにできます。
          次のマージからは、AWS の操作をせずに、SQL が流れます（流す順番・本番では SQL が成功してからマージ・実行済みの記録は、直接つなぐ DB と同じです）。
        </p>
      </Step>

      {error && <div role="alert"><Notice tone="red">{error}</Notice></div>}

      <details data-relay-remove="" style={{ fontSize: 11.5, color: C.sub, lineHeight: 1.7 }}>
        <summary style={{ cursor: "pointer", color: C.text, fontWeight: 600 }}>中継役が要らなくなったとき</summary>
        <ol style={{ ...ol, fontSize: 11.5, marginTop: 6 }}>
          <li>Dev Ticket で、この接続先を使っている環境の「SQL を流す DB」を、別の DB か「選んでいない」に変える</li>
          <li>AWS のコンソールで、リージョンを <Code>{region || "（DB のリージョン）"}</Code> にして「CloudFormation」の「スタック」を開き、スタック「<Code>{name || "dev-ticket-sql-〜"}</Code>」を選んで「削除」を押す。中継役・実行の役割・セキュリティグループと、DB のセキュリティグループに足した許可が消えます（DB は消えません）</li>
          <li>Dev Ticket で、この接続先を削除するか、つなぎ方を「直接つなぐ」に変える</li>
        </ol>
      </details>
    </div>
  );
}
