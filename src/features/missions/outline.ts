import type { RequirementDraft } from "./createDraft";

export interface OutlineStep {
  text: string;
  /** One-based positions of earlier steps. */
  after: number[];
}

// 결합 문자는 원문에 남기고, 필수 입력에 보이는 문자가 있는지만 확인한다.
export const outlineContent = /[^\s\p{Cc}\p{Default_Ignorable_Code_Point}]/u;
export const isEmptyStep = (step: OutlineStep) => !outlineContent.test(step.text);

export interface MissionOutline {
  goal: string;
  steps: OutlineStep[];
  requirements: string[];
  advice?: string;
}

export interface OutlineRequest {
  current: MissionOutline;
  instruction: string;
  language: string;
  model: string;
  base_url: string;
  repository: { path: string; oid: string } | null;
}

export interface OutlineSelection {
  keepGoal?: boolean;
  editedGoal?: string;
  keepSteps?: boolean;
  keepRequirements?: boolean;
  excludedSteps?: number[];
  excludedRequirements?: number[];
}

export interface OutlineProposal {
  selection?: OutlineSelection;
  before: MissionOutline;
  proposed: MissionOutline;
  source: string;
  instruction?: string;
  history?: Array<{ selection?: OutlineSelection; proposed: MissionOutline; instruction?: string; source: string; oid?: string }>;
  path: string;
  oid?: string;
}

export function validOutlineGoal(goal: unknown): goal is string {
  return typeof goal === "string" && !!goal.trim() && new TextEncoder().encode(goal).length <= 16384;
}

export function validOutline(value: unknown, source: "local" | "ai" = "local"): value is MissionOutline {
  const outline = value as MissionOutline | null;
  const bytes = new TextEncoder();
  const line = (text: unknown) => typeof text === "string" && !!text.trim()
    && !/[\u0000-\u001f\u007f]/.test(text) && bytes.encode(text).length <= 2048
    // AI 요청·응답은 데몬의 char::is_control 검사와 맞추되 기존 로컬 템플릿은 계속 읽는다.
    && (source !== "ai" || !/[\u0080-\u009f]/.test(text));
  return !!outline && validOutlineGoal(outline.goal)
    && (outline.advice === undefined || line(outline.advice))
    && Array.isArray(outline.requirements) && outline.requirements.length <= 32
    && outline.requirements.every(line)
    && Array.isArray(outline.steps) && outline.steps.length <= 32
    && outline.steps.every((step, i) => line(step?.text) && Array.isArray(step.after)
      && new Set(step.after).size === step.after.length
      && step.after.every(n => Number.isInteger(n) && n > 0 && n <= i));
}

// Refuse moves across dependencies. Deleting a step passes its prerequisites
// to dependents instead of leaving references to an unrelated position.
export function moveStep(steps: OutlineStep[], from: number, to: number | null): OutlineStep[] | null {
  if (!steps[from] || (to !== null && !steps[to])) return null;
  const order = steps.map((_, i) => i + 1);
  order.splice(from, 1);
  if (to !== null) order.splice(to, 0, from + 1);
  const next = order.map(id => {
    const step = steps[id - 1];
    const deps = step.after.flatMap(n => n === from + 1 && to === null ? steps[from].after : [n]);
    return { ...step, after: [...new Set(deps.map(n => order.indexOf(n) + 1))].sort((a, b) => a - b) };
  });
  return next.some((step, i) => step.after.some(n => n > i)) ? null : next;
}

export function goalWithSteps(goal: string, steps: OutlineStep[], language: string): string {
  if (!steps.length) return goal;
  const ko = language === "ko";
  const heading = ko ? "계획에 반영할 세부 작업과 선행 조건" : "Tasks and prerequisites for the plan";
  const lines = steps.map(({ text, after }, i) => {
    const deps = after.length ? " (" + (ko ? "선행 " : "after ") + after.join(", ") + ")" : "";
    return (i + 1) + ". " + text.trim() + deps;
  });
  return [goal.trimEnd(), "", heading, ...lines].join("\n");
}

export function outlineRequirements(previous: RequirementDraft[], proposed: string[], nextKey: () => number) {
  const remaining = [...previous];
  const rows = proposed.map(text => {
    const index = remaining.findIndex(item => item.text.trim() === text.trim());
    return index < 0 ? { key: nextKey(), text, human: true, verificationId: "" } : remaining.splice(index, 1)[0];
  });
  // Never silently rebind a verification command to different text or drop it.
  // Empty rows are omitted from both the editable outline and mission.create.
  return rows.concat(remaining.filter(item => item.verificationId && item.text.trim()));
}

// Selection uses zero-based indexes into the original proposal. Never send these
// indexes over RPC. Each new version has its own positions and selection.
export function toggleOutlineStep(steps: OutlineStep[], excluded: number[], index: number): number[] {
  const omitted = new Set(excluded);
  if (omitted.has(index)) {
    const required = new Set([index]);
    for (let i = index; i >= 0; i--) {
      if (!required.has(i)) continue;
      omitted.delete(i);
      for (const id of steps[i].after) required.add(id - 1);
    }
  } else {
    omitted.add(index);
    for (let i = index + 1; i < steps.length; i++) {
      if (steps[i].after.some(id => omitted.has(id - 1))) omitted.add(i);
    }
  }
  return [...omitted].sort((a, b) => a - b);
}

export function selectedOutline({ before, proposed, selection }: OutlineProposal): MissionOutline {
  if (!selection) return proposed;
  const numbers = new Map<number, number>();
  const steps: OutlineStep[] = [];
  if (!selection.keepSteps) {
    proposed.steps.forEach((step, i) => {
      if (selection.excludedSteps?.includes(i)) return;
      const after = step.after.map(id => numbers.get(id));
      if (after.some(id => id === undefined)) return;
      numbers.set(i + 1, steps.length + 1);
      steps.push({ text: step.text, after: after.filter((id): id is number => id !== undefined) });
    });
  }
  return {
    ...proposed,
    goal: selection.keepGoal ? before.goal : selection.editedGoal ?? proposed.goal,
    steps: selection.keepSteps ? before.steps : steps,
    requirements: selection.keepRequirements ? before.requirements
      : proposed.requirements.filter((_, i) => !selection.excludedRequirements?.includes(i)),
  };
}
