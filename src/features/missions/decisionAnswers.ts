import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { MissionUiError } from "./errors";
import type { LabelTranslate } from "./labels";
import type { OfficeBinding } from "./officeAssignment";

type AnswerState = {
  text: string;
  draftContext?: string;
  draftBinding?: string | null;
  assignmentDraft?: boolean;
  busy: boolean;
  error: MissionUiError | null;
  lastAnswer: {
    context?: string;
    optionId: string | null;
    withText: boolean;
    bindingId?: string | null;
    rejectedSession?: { runId: string; model: OfficeBinding };
  } | null;
};
type MissionAnswers = {
  entries: ReadonlyMap<string, AnswerState>;
  drafts: ReadonlySet<string>;
};
const emptyAnswer: AnswerState = { text: "", busy: false, error: null, lastAnswer: null };
const noDrafts: ReadonlySet<string> = new Set();
const useAnswers = create<Map<string, MissionAnswers>>(() => new Map());

export function useDecisionAnswer(decision: Decision) {
  return useAnswers(state => state.get(decision.mission_id)?.entries.get(decision.id) ?? emptyAnswer);
}

export function answerBusy(decision: Decision) {
  return useAnswers.getState().get(decision.mission_id)?.entries.get(decision.id)?.busy;
}

export function hasReplyDraft(missionId: string, decisionId: string) {
  return useAnswers.getState().get(missionId)?.drafts.has(decisionId) ?? false;
}

// Lists subscribe to IDs only. Typing more text in an existing draft does not redraw the office.
export function useReplyDrafts(missionId?: string): ReadonlySet<string> {
  return useAnswers(state => missionId ? state.get(missionId)?.drafts ?? noDrafts : noDrafts);
}

// 관제에는 본문을 전달하지 않는다. 같은 답변을 계속 입력하는 동안 ID 집합은 그대로다.
export function useReplyDraftIndex(exclude?: string) {
  return useAnswers(useShallow(state => {
    const index = new Map<string, ReadonlySet<string>>();
    for (const [id, answers] of state) if (id !== exclude && answers.drafts.size) index.set(id, answers.drafts);
    return index;
  }));
}

export function moreRequestsLabel(t: LabelTranslate, rest: readonly Pick<Decision, "kind" | "id">[], drafts: ReadonlySet<string>) {
  const label = t("missions.office.moreRequests", { count: rest.length });
  if (!drafts.size) return label;
  const count = rest.filter(d => d.kind === "product" && drafts.has(d.id)).length;
  return count ? label + " · " + t("missions.decision.draftCount", { count }) : label;
}

export function updateAnswer(decision: Decision, patch: Partial<AnswerState>) {
  const { mission_id: missionId, id } = decision;
  useAnswers.setState(current => {
    const previous = current.get(missionId);
    const entries = new Map(previous?.entries);
    const entry = { ...(entries.get(id) ?? emptyAnswer), ...patch };
    if (entry.busy || entry.text || entry.error) entries.set(id, entry);
    else entries.delete(id);

    let drafts = previous?.drafts ?? noDrafts;
    const visible = decision.kind === "product" && !entry.busy && !!entry.text.trim();
    if (drafts.has(id) !== visible) {
      const updated = new Set(drafts);
      if (visible) updated.add(id);
      else updated.delete(id);
      drafts = updated.size ? updated : noDrafts;
    }
    const next = new Map(current);
    if (entries.size) next.set(missionId, { entries, drafts });
    else next.delete(missionId);
    return next;
  }, true);
}
