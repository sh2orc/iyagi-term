import { useRef } from "react";
import { useI18n } from "../../i18n";
import { toggleOutlineStep, type MissionOutline, type OutlineProposal, type OutlineSelection } from "./outline";

interface Props {
  proposal: OutlineProposal;
  selected: MissionOutline;
  disabled: boolean;
  retained: string[];
  onSelect: (selection: OutlineSelection) => void;
}

// 같은 문구도 실제로 적용할 항목 하나당 원본 한 건만 대응시킨다.
function removedItems(before: string[], applied: string[]) {
  const remaining = [...applied];
  return before.filter(text => {
    const index = remaining.indexOf(text);
    if (index < 0) return true;
    remaining.splice(index, 1);
    return false;
  });
}

export function OutlineReview({ proposal, selected, disabled, retained, onSelect }: Props) {
  const { language } = useI18n();
  const selectionStatus = useRef<HTMLElement>(null);
  const goalInput = useRef<HTMLTextAreaElement>(null);
  const ko = language === "ko";
  const { proposed, before, selection = {} } = proposal;
  const excluded = selection.excludedSteps ?? [];
  const omitted = selection.excludedRequirements ?? [];
  const hasOmissions = selection.keepGoal || selection.keepSteps || selection.keepRequirements
    || excluded.length > 0 || omitted.length > 0;
  const update = (patch: OutlineSelection) => onSelect({ ...selection, ...patch });
  const tasks = ko ? "세부 작업" : "Tasks";
  const conditions = ko ? "완료 조건" : "Acceptance criteria";
  const removed = ko ? "제외" : "Removed";
  const kept = ko ? "원본 유지" : "Keep original";
  const edited = selected.goal !== proposed.goal;
  const goalLabel = edited ? (ko ? "직접 수정한 목표" : "Edited goal")
    : proposal.instruction !== undefined ? (ko ? "AI 제안 목표" : "AI-suggested goal")
    : (ko ? "템플릿 목표" : "Template goal");
  const steps = selection.keepSteps ? before.steps : proposed.steps;
  const requirements = selection.keepRequirements ? before.requirements : proposed.requirements;
  const count = selected.requirements.length + retained.length;
  const section = (label: string, keep: boolean | undefined, setKeep: (value: boolean) => void, changed: boolean) => (
    <div className="outline-review-title">
      <strong>{label}</strong>
      {changed && <label>
        <input type="checkbox" checked={!!keep} aria-label={label + " · " + kept}
          onChange={e => setKeep(e.target.checked)} />{kept}
      </label>}
    </div>
  );

  return <fieldset disabled={disabled} className="outline-review">
    <legend>{ko ? "적용할 내용 선택" : "Select changes"}</legend>
    {/* 재작성 결과가 원본과 같아져도 선택을 해제하고 같은 체크박스에서 탐색을 이어갈 수 있게 한다. */}
    {section(ko ? "목표" : "Goal", selection.keepGoal, keepGoal => update({ keepGoal }),
      !!before.goal.trim() && (before.goal !== proposed.goal || selection.editedGoal !== undefined || selection.keepGoal !== undefined))}
    {selection.keepGoal ? <p>{before.goal}</p> : <>
      <label className="outline-request">{goalLabel}
        <textarea ref={goalInput} rows={3} value={selected.goal}
          onChange={e => update({ editedGoal: e.currentTarget.value })} />
      </label>
      {edited && <button type="button" className="link" onClick={event => {
        update({ editedGoal: undefined });
        if (event.detail === 0) goalInput.current?.focus();
      }}>
        {ko ? "제안 목표로 되돌리기" : "Restore suggested goal"}
      </button>}
    </>}
    {section(tasks, selection.keepSteps, keepSteps => update({ keepSteps }), !!before.steps.length || !!proposed.steps.length)}
    {!selection.keepSteps && steps.some(step => step.after.length > 0) && <small className="muted">
      {ko ? "선행 작업을 빼면 그에 의존하는 작업도 빠집니다. 다시 선택하면 필요한 선행 작업이 함께 선택됩니다."
        : "Removing a prerequisite excludes dependent tasks. Selecting a task restores its prerequisites."}
    </small>}
    {steps.map((step, i) => {
      const active = selection.keepSteps || !excluded.includes(i);
      return <label key={i} className="outline-review-item" data-omitted={!active || undefined}>
        {!selection.keepSteps && <input type="checkbox" checked={active} data-testid={"outline-select-step-" + i}
          onChange={() => update({ excludedSteps: toggleOutlineStep(steps, excluded, i) })} />}
        <span className={active && (step.text !== before.steps[i]?.text || step.after.join() !== before.steps[i]?.after.join()) ? "changed" : ""}>
          {i + 1}. {step.text}
          {!!step.after.length && <small> · {ko ? "선행" : "After"} {step.after.join(", ")}</small>}
        </span>
      </label>;
    })}
    {removedItems(before.steps.map(step => step.text), selected.steps.map(step => step.text)).map((text, i) =>
      <del key={i}>{removed} · {text}</del>)}
    {section(conditions, selection.keepRequirements, keepRequirements => update({ keepRequirements }),
      !!before.requirements.length || !!proposed.requirements.length)}
    {requirements.map((text, i) => {
      const active = selection.keepRequirements || !omitted.includes(i);
      return <label key={i} className="outline-review-item" data-omitted={!active || undefined}>
        {!selection.keepRequirements && <input type="checkbox" checked={active} data-testid={"outline-select-condition-" + i}
          aria-label={conditions + " " + (i + 1) + " · " + text}
          onChange={e => update({ excludedRequirements: e.target.checked ? omitted.filter(n => n !== i) : [...omitted, i] })} />}
        <span className={active && !before.requirements.includes(text) ? "changed" : ""}>{text}</span>
      </label>;
    })}
    {removedItems(before.requirements, [...selected.requirements.map(text => text.trim()), ...retained]).map((text, i) =>
      <del key={i}>{removed} · {text}</del>)}
    {!count && <small className="muted">{ko ? "완료 시 목표 달성을 직접 확인합니다." : "You will verify the goal at completion."}</small>}
    <div className="outline-actions">
      <strong ref={selectionStatus} role="status" tabIndex={-1}>{tasks} {selected.steps.length} · {conditions} {count}</strong>
      {hasOmissions && <button type="button" className="link" onClick={event => {
        onSelect({ editedGoal: selection.editedGoal });
        if (event.detail === 0) selectionStatus.current?.focus();
      }}>
        {ko ? "제안 전체 선택" : "Select full proposal"}
      </button>}
    </div>
  </fieldset>;
}
