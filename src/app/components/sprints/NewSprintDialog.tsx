import { useState, useEffect, useRef } from "react";
import { AlertCircle, MapPin } from "lucide-react";
import { supabase, isSupabaseEnabled } from "@/lib/supabase";
import { usePlan } from "@/app/contexts/PlanContext";
import { DialogShell } from "@/app/components/shared/DialogShell";
import { BtnPrimary } from "@/app/components/shared/BtnPrimary";
import { BtnSecondary } from "@/app/components/shared/BtnSecondary";
import { FieldInput } from "@/app/components/shared/FieldInput";
import { FieldTextarea } from "@/app/components/shared/FieldTextarea";
import { DatePicker } from "@/app/components/shared/DatePicker";
import { useAuth } from "@/app/contexts/AuthContext";
import { useToast } from "@/app/contexts/ToastContext";
import { insertSprintIntoOrder } from "@/app/lib/sprintOrder";

const ErrMsg = ({ msg }: { msg: string }) => (
  <p style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "#DC2626", marginTop: 4 }}>
    <AlertCircle style={{ width: 11, height: 11, flexShrink: 0 }} />{msg}
  </p>
);

// zIndex: 別のダイアログの手前に重ねて開くとき用（チケット詳細の移動ダイアログは 320）。省略時は DialogShell の既定値（BRU20-003）
// KAIZEN202612-011: スプリント管理の「新規スプリント」からは、追加する場所を選ぶモーダルのあとに開く。
//   onBack         … 「← 戻る」でモーダルへ戻る。渡さなければ「戻る」は出さない
//   placementLabel … フォームの上に出す追加する場所（例:「Sprint 3」の下に追加します）
//   afterSprintId  … 置く位置。null ならいちばん上。undefined（渡さない）なら並び順は触らない（いちばん下に出る）
//   baseSprintIds  … 並び順を作る元。プロジェクトのスプリントを既定の順（開始日の順）に並べたもの
//   バックログ・チケット詳細の移動ダイアログは、これらを渡さないので今までと同じ動き
export function NewSprintDialog({ onClose, projectId, onCreated, currentSprintCount, zIndex, onBack, placementLabel, afterSprintId, baseSprintIds }: {
  onClose: () => void; projectId: string; onCreated?: (sprintId?: string) => void; currentSprintCount?: number; zIndex?: number;
  onBack?: () => void; placementLabel?: string; afterSprintId?: string | null; baseSprintIds?: string[];
}) {
  const { plan } = usePlan();
  const { userId, userName } = useAuth();
  const { toast } = useToast();
  // await を挟むので二重実行よけは ref で行う（BUG-05）。saving は表示用
  const savingRef = useRef(false);
  const [name, setName] = useState("");
  const [goal, setGoal] = useState("");
  const [startDate, setStartDate] = useState("");
  const [endDate, setEndDate] = useState("");
  const [identifier, setIdentifier] = useState("");
  const [saving, setSaving] = useState(false);
  const [attempted, setAttempted] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // 🌟 追加: 識別子の重複状態を管理するステート
  const [isDuplicateIdentifier, setIsDuplicateIdentifier] = useState(false);

  // 🌟 追加: 識別子が入力されるたびに、同じプロジェクト内での重複をリアルタイムチェックする
  useEffect(() => {
    const trimmedIdentifier = identifier.trim();
    if (!trimmedIdentifier || !isSupabaseEnabled) {
      setIsDuplicateIdentifier(false);
      return;
    }

    const checkDuplicate = async () => {
      const { data, error } = await supabase!
        .from("sprints")
        .select("id")
        .eq("project_id", projectId)
        .eq("identifier", trimmedIdentifier)
        .limit(1);

      if (!error && data && data.length > 0) {
        setIsDuplicateIdentifier(true);
      } else {
        setIsDuplicateIdentifier(false);
      }
    };

    // 入力中の連続クエリを防ぐため、簡易的なデバウンス（300ms）を挟む
    const timer = setTimeout(checkDuplicate, 300);
    return () => clearTimeout(timer);
  }, [identifier, projectId]);

  // 🌟 修正: 識別子が重複している場合は canSubmit を false にして作成できないようにする
  const canSubmit = name.trim() !== "" && identifier.trim() !== "" && !isDuplicateIdentifier;

  const handleSave = async () => {
    if (savingRef.current) return;
    setAttempted(true);
    if (!canSubmit) return;
    if (plan.maxSprintsPerProject !== null && currentSprintCount !== undefined && currentSprintCount >= plan.maxSprintsPerProject) {
      setErrorMsg(`現在のプランのスプリント上限（${plan.maxSprintsPerProject}件/プロジェクト）に達しています`);
      return;
    }
    setErrorMsg(null);
    let createdSprintId: string | undefined; // 作成後スクロール&強調のため親へ返す（BRU5-034）
    if (isSupabaseEnabled) {
      savingRef.current = true;
      setSaving(true);
      try {
        const { data: inserted, error } = await supabase!.from("sprints").insert({
          id: `S-${Date.now()}`, project_id: projectId, name, goal,
          start_date: startDate || null, end_date: endDate || null, status: "planning",
          identifier: identifier.trim(),
        }).select("id");
        if (error || !inserted?.length) {
          setErrorMsg(`作成に失敗しました: ${error?.message ?? "0件挿入 (RLS ポリシー不足の可能性)"}`);
          return;
        }
        createdSprintId = inserted[0].id;
        // 選んだ位置に入れた並び順を保存する（KAIZEN202612-011）。
        // 失敗してもスプリントは消さずに残し（いちばん下に出る）、保存できなかったことだけを知らせる
        if (afterSprintId !== undefined && createdSprintId) {
          try {
            await insertSprintIntoOrder(projectId, userId || null, baseSprintIds ?? [], createdSprintId, afterSprintId, userName);
          } catch {
            toast("スプリントは作成しましたが、追加する場所（並び順）を保存できませんでした。いちばん下に表示されます", "error");
          }
        }
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    }
    onCreated?.(createdSprintId);
    onClose();
  };

  return (
    <DialogShell title="新規スプリント作成" onClose={onClose} zIndex={zIndex}
      // 🌟 修正: disabled 条件に「!canSubmit」を適用し、未入力や重複時はボタンを非活性にする
      footer={<>
        {onBack && <span style={{ marginRight: "auto" }}><BtnSecondary onClick={onBack} disabled={saving}>← 戻る</BtnSecondary></span>}
        <BtnSecondary onClick={onClose}>キャンセル</BtnSecondary><BtnPrimary onClick={handleSave} disabled={saving || !canSubmit}>{saving ? "作成中..." : "作成する"}</BtnPrimary>
      </>}>
      {placementLabel && (
        <div style={{ display: "flex", alignItems: "center", gap: 7, padding: "9px 12px", borderRadius: 10, background: "#ECFDF5", border: "1px solid rgba(5,150,105,0.25)", color: "#065F46", fontSize: 12 }}>
          <MapPin style={{ width: 13, height: 13, flexShrink: 0 }} />
          <span>追加する場所：{placementLabel}</span>
        </div>
      )}
      <div>
        <FieldInput label="スプリント名" placeholder="例: Sprint 5: リリース準備" required value={name} onChange={setName} />
        {attempted && !name.trim() && <ErrMsg msg="スプリント名を入力してください" />}
      </div>
      <div>
        <FieldInput label="スプリント識別子" placeholder="例: SP5, S1（URLに使用）" required value={identifier} onChange={v => setIdentifier(v.toUpperCase())} />
        <p style={{ fontSize: 10, color: "#9CA3AF", marginTop: 3 }}>URLに使用されます。英字は大文字になります（例: SP5, S1, Q1）</p>
        {/* 🌟 修正: 識別子が存在する場合の重複バリデーションメッセージをオリジナルUIで即時表示 */}
        {isDuplicateIdentifier ? (
          <ErrMsg msg="他スプリントで使っている識別子は利用できません" />
        ) : (
          attempted && !identifier.trim() && <ErrMsg msg="スプリント識別子を入力してください" />
        )}
      </div>
      <FieldTextarea label="ゴール" placeholder="このスプリントで達成するゴールを入力..." value={goal} onChange={setGoal} onSubmit={() => { if (!saving && canSubmit) void handleSave(); }} />
      <div className="grid grid-cols-2 gap-3">
        <DatePicker label="開始日 *" value={startDate} onChange={setStartDate} placeholder="年/月/日" />
        <DatePicker label="終了日 *" value={endDate} onChange={setEndDate} placeholder="年/月/日" min={startDate || undefined} />
      </div>
      {errorMsg && (
        <div style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "10px 14px", borderRadius: 10, background: "#FEF2F2", border: "1px solid rgba(220,38,38,0.25)", color: "#DC2626", fontSize: 12 }}>
          <AlertCircle style={{ width: 14, height: 14, flexShrink: 0, marginTop: 1 }} />
          {errorMsg}
        </div>
      )}
    </DialogShell>
  );
}