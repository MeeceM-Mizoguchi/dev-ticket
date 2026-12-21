// プロジェクトの設定の「インフラ」の、環境ごとの「データベース」の欄（KAIZEN202612-060）。
// 動いている場所が何でも、Vercel に接続していなくても出す。SQL を流す DB を選び、どの SQL まで実行済みかを確かめ、
// 「マージのときに SQL を自動で流す」をオンにする、を上から順に進める。接続文字列は画面に出さない（サーバーが返さない）。
// 保存している間は、操作した欄の横にぐるぐると「保存しています」を出し、欄を薄くする（KAIZEN202612-064）。
import { useRef, useState } from "react";
import { CustomSelect } from "@/app/components/shared/CustomSelect";
import { InlineLoading } from "@/app/components/shared/PageLoader";
import { Chip, SmallBtn } from "@/app/components/branches/parts";
import { dayTime } from "@/app/components/branches/SqlDoneDialog";
import { useToast } from "@/app/contexts/ToastContext";
import { DB_KIND_LABEL, saveSqlEnv } from "@/app/lib/githubFlow";
import type { InfraDb, InfraDbTarget } from "@/app/lib/infra";
import { ErrorNote } from "./parts";
import { message } from "./VercelConnectForm";

const NONE = "none";
const label = { display: "block", fontSize: 12, fontWeight: 600, color: "#374151", marginBottom: 6 } as const;
const note = { fontSize: 11.5, color: "#6B6458", lineHeight: 1.7 } as const;
const warn = { fontSize: 11.5, color: "#92400E", lineHeight: 1.7 } as const;
const savingStyle = { fontSize: 12, color: "#6B6458" } as const;

export function InfraDbSection({ projectId, repo, branch, isProd, db, canEdit, onRegister, onManage, onConfirm, onReload }: {
  projectId: string; repo: string; branch: string; isProd: boolean; db: InfraDb; canEdit: boolean;
  /** この環境のための接続先を、新しく登録する */
  onRegister: () => void;
  /** 登録した接続先の一覧・編集・削除 */
  onManage: () => void;
  /** どの SQL まで実行済みかを確かめる */
  onConfirm: (t: InfraDbTarget) => void;
  onReload: () => Promise<void>;
}) {
  const { toast } = useToast();
  const env = db.envs[branch] ?? { targetId: null, auto: null, saved: false, viaVercel: null };
  const via = env.viaVercel;
  const chosenId = via ? via.targetId : env.targetId;
  const target = db.targets.find(t => t.id === chosenId) ?? null;
  // 本番の環境は、「本番の DB」の印が付いた接続先だけ（サーバーと同じ決まり）
  const choices = db.targets.filter(t => t.registered && (!isProd || t.isProduction));
  const usable = !!target && target.registered && target.confirmed;
  const auto = env.auto ?? false;
  const [error, setError] = useState("");
  /** 保存している欄（SQL を流す DB・自動で流す）。保存と読み直しが終わるまで */
  const [saving, setSaving] = useState<"target" | "auto" | null>(null);
  const busy = saving !== null;
  const busyRef = useRef(false); // BUG-05

  const save = async (patch: { targetId?: string | null; auto?: boolean }, done: string) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setSaving(patch.auto !== undefined ? "auto" : "target");
    setError("");
    try {
      // Vercel の「つなぐ DB」に流す環境は、その DB を、この環境の SQL を流す DB としても残す
      const targetId = patch.targetId !== undefined ? patch.targetId : env.targetId ?? via?.targetId ?? null;
      // 選ぶ DB を変えたら、「自動で流す」はオフに戻す（別の DB に、確かめずに流れ始めないように）
      const nextAuto = patch.auto !== undefined ? patch.auto : targetId === env.targetId ? auto : false;
      await saveSqlEnv({ projectId, repo, branch, targetId: targetId ?? "", auto: nextAuto });
      toast(done);
      await onReload();
    } catch (e) {
      setError(message(e));
    } finally {
      busyRef.current = false;
      setSaving(null);
    }
  };
  const pick = (v: string) => {
    const id = v === NONE ? null : v;
    if (id === env.targetId) return;
    const name = db.targets.find(t => t.id === id)?.name;
    void save({ targetId: id }, name ? `${branch} の SQL を流す DB を「${name}」にしました` : `${branch} の SQL を流す DB を、選んでいない状態にしました`);
  };

  return (
    <div data-infra-db={branch} style={{ border: "1px solid rgba(26,23,20,0.10)", borderRadius: 10, padding: "10px 12px", background: "#FCFBF9" }}>
      <p style={{ fontSize: 12.5, fontWeight: 700, color: "#1A1714", marginBottom: 2 }}>データベース</p>
      <p style={{ ...note, marginBottom: 10 }}>
        {branch} へマージするときに、SQL を流す DB です。{isProd ? "本番の環境では、SQL が全部成功してからマージします。" : "マージしてから、SQL を流します。"}
      </p>

      {/* ① SQL を流す DB */}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <span style={label}>SQL を流す DB</span>
        {via ? (
          <p data-infra-db-via={branch} style={note}>
            Vercel で、{branch} がつなぐ DB に「{via.name ?? "Vercel の設定のまま"}」を選んでいるので、SQL もその DB に流します（画面が見ている DB と、流す先をずらさないため）。
            変えるときは、上の「DB を選ぶ」で選び直してください。
          </p>
        ) : !canEdit ? (
          <p style={{ fontSize: 13, color: "#1A1714" }}>{target?.name ?? "選んでいません"}</p>
        ) : choices.length || target ? (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ flex: "0 1 320px", minWidth: 200, pointerEvents: busy ? "none" : undefined, opacity: busy ? 0.5 : 1 }}>
              <CustomSelect value={env.targetId ?? NONE} onChange={pick}
                options={[{ value: NONE, label: "選んでいない" }, ...(target && !choices.includes(target) ? [target] : []).concat(choices)
                  .map(t => ({ value: t.id, label: `${t.name}${t.kind ? `（${DB_KIND_LABEL[t.kind]}）` : ""}` }))]} />
            </div>
            <SmallBtn onClick={onRegister} disabled={busy}>DB を登録する</SmallBtn>
            {db.targets.length > 0 && <SmallBtn onClick={onManage} disabled={busy}>登録した DB を編集</SmallBtn>}
            {saving === "target" && <span data-infra-db-saving="target" style={savingStyle}><InlineLoading label="保存しています" size={12} /></span>}
          </div>
        ) : (
          <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
            <span style={note}>
              {db.targets.some(t => t.registered) && isProd ? "「本番の DB」の印が付いた DB が、まだありません。" : "SQL を流す DB が、まだ登録されていません。"}
            </span>
            <SmallBtn onClick={onRegister} disabled={busy}>DB を登録する</SmallBtn>
            {db.targets.length > 0 && <SmallBtn onClick={onManage} disabled={busy}>登録した DB を編集</SmallBtn>}
          </div>
        )}

        {/* ② 選んだ DB の状態と、次にすること */}
        {target && (
          <div data-infra-db-target={target.name} style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", ...note }}>
              {target.kind && <span>種類：{DB_KIND_LABEL[target.kind]}</span>}
              {target.relay && <span>つなぎ方：AWS の中の中継役を通す</span>}
              {target.isProduction && <Chip tone="amber">本番の DB</Chip>}
            </div>
            {target.relay && !target.relay.ready ? (
              <p style={warn}>「{target.name}」は、中継役の設定がまだ終わっていません（手順{target.relay.step}まで）。設定が終わるまでは、SQL は流れません。{canEdit && "「登録した DB を編集」から、続きを進めてください。"}</p>
            ) : !target.registered ? (
              <p style={warn}>「{target.name}」に、SQL を流すための接続文字列がありません。{canEdit && "「登録した DB を編集」から登録してください。"}</p>
            ) : target.confirmed ? (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", ...note }}>
                <span>✓ どの SQL まで実行済みかを確かめました（{target.checkedBy ?? "不明"}・{target.checkedAt ? dayTime(target.checkedAt) : ""}）</span>
                {canEdit && <SmallBtn onClick={() => onConfirm(target)} disabled={busy}>実行済みの SQL</SmallBtn>}
              </div>
            ) : (
              <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap", ...warn }}>
                <span>どの SQL まで実行済みかを、まだ確かめていません。確かめるまでは、SQL は流れません。</span>
                {canEdit && <SmallBtn onClick={() => onConfirm(target)} disabled={busy}>確かめる</SmallBtn>}
              </div>
            )}
            {via?.state === "failed" && <p style={warn}>つなぐ DB の切り替えに失敗したままなので、SQL は流れません。上の「DB を選ぶ」で、切り替え直してください。</p>}
          </div>
        )}

        {/* ③ マージのときに SQL を自動で流す */}
        {(target || env.saved) && (
          <div data-infra-db-auto={branch} style={{ marginTop: 4 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
            <label style={{ display: "flex", alignItems: "center", gap: 8, width: "fit-content", fontSize: 12.5, fontWeight: 600, color: "#1A1714", cursor: busy ? "progress" : canEdit && usable ? "pointer" : "not-allowed", opacity: busy || !(usable || auto) ? 0.55 : 1 }}>
              <input type="checkbox" checked={auto && usable} disabled={!canEdit || busy || (!usable && !auto)}
                onChange={e => void save({ auto: e.target.checked }, e.target.checked ? `${branch} は、マージのときに SQL を自動で流します` : `${branch} は、マージのときに SQL を流さないようにしました`)}
                style={{ width: 15, height: 15, accentColor: "#15803D", cursor: "inherit" }} />
              マージのときに SQL を自動で流す
            </label>
            {saving === "auto" && <span data-infra-db-saving="auto" style={savingStyle}><InlineLoading label="保存しています" size={12} /></span>}
            </div>
            <p style={{ ...note, marginTop: 2 }}>
              {!target ? "SQL を流す DB を選ぶと、オンにできます。"
                : !usable ? "どの SQL まで実行済みかを確かめると、オンにできます。"
                  : auto ? "マージの画面と、AIで実装の画面の「SQLも自動で実行する」に、初めからチェックが入ります。オフにすると、SQL は流れません。"
                    : env.auto === null ? "今は、マージの画面で毎回チェックを入れると流れます。オンにすると、初めからチェックが入ります。"
                      : "オフなので、マージしても SQL は流れません。"}
            </p>
          </div>
        )}
      </div>
      {error && <ErrorNote>{error}</ErrorNote>}
    </div>
  );
}
