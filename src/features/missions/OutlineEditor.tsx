import { memo, useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { AutomationAiConfig } from "../../generated/AutomationAiConfig";
import type { AutomationAiConfigResult } from "../../generated/AutomationAiConfigResult";
import { useI18n } from "../../i18n";
import { isOutlineUnsupportedError, RpcClientError } from "../daemon/client";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { OutlineReview } from "./OutlineReview";
import { isEmptyStep, moveStep, outlineContent, outlineRequirements, selectedOutline, validOutline, validOutlineGoal, type MissionOutline, type OutlineProposal, type OutlineStep } from "./outline";
import type { RequirementDraft } from "./createDraft";
import "./outline.css";

// automation.ai.outline validates the UTF-8 byte length, not the character count.
const instructionLimit = 8192;
const outlineJsonLimit = 49152;
const activationGuardMs = 250;
const lineSeparator = /[\u2028\u2029]/;
const invalidProposalLine = (text: string) => !outlineContent.test(text) || lineSeparator.test(text);
const validGoalContent = (text: string) => outlineContent.test(text)
  && !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(text);

function validAiDraft(value: unknown): value is MissionOutline {
  return validOutline(value, "ai") && validGoalContent(value.goal)
    && !value.steps.some(step => invalidProposalLine(step.text))
    && !value.requirements.some(invalidProposalLine);
}

// 데몬의 Outline·Step과 동일하게 응답에 정의되지 않은 필드는 거부한다.
function validAiProposal(value: unknown): value is MissionOutline {
  return validAiDraft(value) && value.steps.length > 0 && value.requirements.length > 0
    && (value.advice === undefined || !lineSeparator.test(value.advice))
    && Object.keys(value).every(key => ["goal", "steps", "requirements", "advice"].includes(key))
    && value.steps.every(step => Object.keys(step).every(key => key === "text" || key === "after"));
}

const copy = {
  ko: {
    open: "AI로 구체화", tasks: "세부 작업", add: "작업 추가", remove: "삭제", up: "위로", down: "아래로",
    after: "선행 작업", independent: "독립 실행 가능", split: "세분화", splitRequest: "번 작업을 더 작은 작업으로 나눠 줘. 다른 작업과 선행 관계는 유지해 줘.",
    instructionTooLong: (extra: number) => `추가 요청은 UTF-8 기준 최대 ${instructionLimit.toLocaleString("ko")}바이트입니다. ${extra.toLocaleString("ko")}바이트 이상 줄여 주세요.`,
    prompt: "추가 요청", placeholder: "예) 화면은 그대로 두고 데이터 처리만 개선해 줘.",
    write: "초안 작성", revise: "다시 작성", working: "AI가 작업을 정리하고 있습니다…", stop: "요청 취소",
    cancelled: "AI 초안 작성 요청을 취소했습니다.",
    ready: "AI 변경안이 준비되었습니다. 검토 후 적용하세요.",
    clearTasks: "적용하면 기존 세부 작업이 모두 삭제됩니다.", clearConditions: "적용하면 기존 완료 조건이 모두 삭제됩니다.",
    keepHint: "남기려면 해당 항목에서 ‘원본 유지’를 선택하세요.",
    goal: "목표", review: "적용 전에 변경 항목을 검토하세요.", unchanged: "선택한 내용이 원본과 같습니다.",
    applied: "변경안을 적용했습니다.",
    info: "목표, 세부 작업, 완료 조건과 추가 요청을 자동입력 모델에 보냅니다. 요약 호출 한도를 공유하며 비용이 발생할 수 있습니다.",
    repo: "저장소 최상위 이름 포함 (커밋 기준, 최대 64개)", refresh: "연결 다시 읽기", setup: "자동입력 설정",
    loading: "모델 확인 중…", missing: "자동입력에 모델을 연결해 주세요.",
    unavailable: "현재 데몬은 AI 초안 작성을 지원하지 않습니다. 직접 편집하거나 앱과 데몬을 업데이트한 뒤 ‘연결 다시 읽기’를 선택하세요.",
    configFailed: "모델 연결 정보를 불러오지 못했습니다. ‘연결 다시 읽기’를 눌러 다시 시도하세요.",
    failed: "초안을 받지 못했습니다. 연결 상태를 확인하고 다시 시도하세요.", invalid: "초안 형식이 올바르지 않습니다. 다시 작성해 주세요.",
    invalidAdvice: (action: string) => `AI의 실행 설정 제안 형식이 올바르지 않아 초안을 적용하지 않았습니다. ‘${action}’을 눌러 다시 시도하세요.`,
    limit: "시간당 요약 호출 한도에 도달했습니다.", connection: "모델 연결이 바뀌었거나 일시정지 상태입니다. 연결을 다시 확인하세요.",
    providerLimit: "AI 서비스의 요청 또는 사용 한도에 도달했습니다. 사용량을 확인하고 한도가 풀리면 다시 시도하세요.",
    server: "AI 서비스에 오류가 발생했습니다. 잠시 후 다시 시도하세요.",
    timeout: "AI 초안 요청이 제한 시간을 초과했습니다. 잠시 후 다시 시도하세요.",
    auth: "AI 서비스의 인증 정보와 접근 권한을 확인한 뒤 다시 시도하세요.",
    rejected: "AI 서비스가 요청을 거부했습니다. 모델과 API 주소 등 연결 설정을 확인하세요.",
    input: "세부 작업과 완료 조건은 각각 최대 32개이며 한 항목은 UTF-8 기준 2,048바이트까지 입력할 수 있습니다. 목표와 작성한 각 항목에 보이는 문자가 있는지, 목표나 추가 요청이 너무 길지 않은지 확인하세요.",
    outlineSize: "초안 전체가 전송 한도인 49,152바이트를 초과했습니다. 목표, 세부 작업 또는 완료 조건을 줄인 후 다시 시도하세요.",
    repoError: "저장소를 다시 확인하거나 최상위 이름 포함을 해제하세요.",
    preview: "변경안", original: "현재 내용 보기", apply: "적용", dismiss: "버리기", conditions: "완료 조건",
    stale: "작성 중 내용 또는 저장소가 바뀌었습니다. 변경안을 버리고 현재 내용으로 다시 작성하세요.",
    linked: "검증 명령에 연결된 조건은 변경안에서 빠져도 유지됩니다.", tooMany: "유지할 조건을 합치면 32개가 넘습니다.",
    templates: "내 템플릿", save: "저장", name: "템플릿 이름", local: "목표, 세부 작업과 완료 조건 문구만 이 기기에 저장합니다.",
    storage: "이름이 중복되거나 저장 공간이 부족합니다.", removed: "제외", close: "접기",
    readFailed: "템플릿 목록을 읽지 못했습니다. 저장소를 확인하고 다시 시도하세요.",
    permanent: "이 환경에서는 영구 삭제되며 되돌릴 수 없습니다.",
    undoLimit: "이 편집기를 닫기 전까지 마지막 삭제만 취소할 수 있습니다.",
    deleted: "삭제한 템플릿", undoDelete: "삭제 실행 취소", restored: "템플릿을 복원했습니다.",
    conflict: "같은 이름의 템플릿이 있어 복원하지 않았습니다. 현재 템플릿은 그대로 유지됩니다.",
    restoreFailed: "복원하지 못했습니다. 저장 공간과 권한을 확인한 뒤 다시 시도하세요.",
    templateUnavailable: "템플릿 목록을 변경할 수 없습니다. 잠시 후 다시 시도하세요.",
    deleteChanged: "템플릿이 변경되었거나 이미 삭제되었습니다. 최신 목록을 확인하세요.",
    deleteFailed: "템플릿을 삭제하지 못했습니다. 저장소 접근 권한을 확인한 뒤 다시 시도하세요.",
    plan: "세부 작업과 순서는 Lead가 실행 계획을 만들 때 참고합니다.", manual: "직접 추가",
  },
  en: {
    open: "Expand with AI", tasks: "Tasks", add: "Add task", remove: "Delete", up: "Move up", down: "Move down",
    after: "Prerequisites", independent: "Independent", split: "Split", splitRequest: " into smaller steps, keeping other tasks and dependencies intact.",
    instructionTooLong: (extra: number) => `Additional instructions are limited to ${instructionLimit.toLocaleString("en")} UTF-8 bytes. Remove at least ${extra.toLocaleString("en")} ${extra === 1 ? "byte" : "bytes"}.`,
    prompt: "Additional instructions", placeholder: "For example, improve data processing without changing the UI.",
    write: "Draft with AI", revise: "Revise draft", working: "Drafting tasks…", stop: "Cancel request",
    cancelled: "AI draft request cancelled.",
    ready: "The AI draft is ready. Review it before applying.",
    clearTasks: "Applying this removes all existing tasks.", clearConditions: "Applying this removes all existing acceptance criteria.",
    keepHint: "Select “Keep original” in the section you want to preserve.",
    goal: "Goal", review: "Review these changes before applying.", unchanged: "Your selection matches the original.",
    applied: "Changes applied.",
    info: "Sends the goal, tasks, conditions and instructions to the Auto Input model. Uses the hourly summary budget and may incur costs.",
    repo: "Include up to 64 top-level names from the commit", refresh: "Reload connection", setup: "Auto Input settings",
    loading: "Checking model…", missing: "Connect a model in Auto Input.",
    unavailable: "This daemon does not support AI drafts. Edit manually or update the app and daemon, then select “Reload connection”.",
    configFailed: "Could not load the model connection. Select “Reload connection” to try again.",
    failed: "Could not draft. Check the connection and try again.", invalid: "Invalid draft format. Try drafting again.",
    invalidAdvice: (action: string) => `The AI returned invalid settings advice. No changes were applied. Select “${action}” to try again.`,
    limit: "Hourly summary call limit reached.", connection: "The model changed or is paused. Check your connection.",
    providerLimit: "The AI service reached a rate or usage limit. Check your usage and retry when the limit clears.",
    server: "The AI service encountered an error. Try again later.",
    timeout: "The AI draft request timed out. Try again in a moment.",
    auth: "Check your AI service credentials and access permissions, then try again.",
    rejected: "The AI service rejected the request. Check the model and API URL in your connection settings.",
    input: "You can enter up to 32 tasks and 32 conditions, each limited to 2,048 UTF-8 bytes. Check that the goal and each item contain visible text and that the goal and instructions are within their length limits.",
    outlineSize: "The draft exceeds the 49,152-byte limit. Shorten the goal, tasks, or acceptance criteria and try again.",
    repoError: "Check the repository again or exclude the top-level names.",
    preview: "Proposed changes", original: "View current draft", apply: "Apply", dismiss: "Discard", conditions: "Acceptance criteria",
    stale: "The draft or repository changed. Discard this proposal and draft again.",
    linked: "Conditions linked to verification commands are retained even when omitted.", tooMany: "More than 32 conditions after retaining linked ones.",
    templates: "My templates", save: "Save", name: "Template name", local: "Only goal, tasks and condition text are saved on this device.",
    storage: "Duplicate name or insufficient storage.", removed: "Removed", close: "Collapse",
    readFailed: "Could not read the template list. Check storage and try again.",
    permanent: "Deletion is permanent here and cannot be undone.",
    undoLimit: "Only the last deletion can be undone before leaving this editor.",
    deleted: "Deleted template", undoDelete: "Undo deletion", restored: "Template restored.",
    conflict: "A template with this name already exists. It was left unchanged.",
    restoreFailed: "Could not restore the template. Check storage space and permissions and try again.",
    templateUnavailable: "Could not update the template list. Please try again shortly.",
    deleteChanged: "The template changed or was already deleted. Check the updated list.",
    deleteFailed: "Could not delete the template. Check storage permissions and try again.",
    plan: "The Lead uses these tasks and their order to plan execution.", manual: "Add manually",
  },
};

type DraftError = "input" | "outlineSize" | "limit" | "invalid" | "invalidAdvice" | "connection" | "repoError" | "unavailable" | "failed"
  | "providerLimit" | "server" | "auth" | "rejected" | "timeout";

type Props = {
  current: MissionOutline;
  path: string;
  root?: string;
  oid?: string;
  instruction: string;
  templateName?: [string, (name: string) => void];
  setInstruction: (text: string, expected?: string) => void;
  proposal: OutlineProposal | null;
  setProposal: (value: OutlineProposal | null) => void;
  busy: boolean;
  setBusy: (value: boolean) => void;
  focusGoal?: () => void;
  focusEmptyStep?: React.Ref<() => void>;
  focusInstruction?: React.Ref<() => void>;
  instructionReasonId?: string;
  emptyStepErrorId?: string;
  disabled: boolean;
  requirements: RequirementDraft[];
  undo?: () => void;
  apply: (value: MissionOutline) => void;
  setSteps: (steps: OutlineStep[]) => void;
  configureParallel?: (count: number) => void;
  setup: () => void;
};

const storageKey = "iyagi.mission.outlines.v1";
type Template = { name: string; outline: MissionOutline };

function loadTemplates(): Template[] | null {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return Array.isArray(data) && data.every(item => typeof item?.name === "string" && validOutline(item.outline)) ? data : null;
  } catch { return null; }
}

type ChangedField = "goal" | "tasks" | "conditions";

export function OutlineEditor(props: Props) {
  const { language } = useI18n();
  const c = copy[language];
  const { current, busy, disabled, proposal, setProposal, setBusy, setSteps } = props;
  const { steps } = current;
  const localName = useState("");
  const [name, setName] = props.templateName ?? localName;
  const [open, setOpen] = useState(!!proposal || !!props.instruction || !!name || steps.length > 0);
  const [refresh, setRefresh] = useState(0);
  const [connection, setConnection] = useState<AutomationAiConfig | null | "failed">();
  const connectionRead = useRef<Promise<AutomationAiConfigResult> | null>(null);
  const config = connection === "failed" ? undefined : connection;
  const [includeNames, setIncludeNames] = useState(false);
  const [error, setError] = useState<string | { key: DraftError }>();
  const [announcement, setAnnouncement] = useState<"ready" | { applied: ChangedField[] } | "cancelled" | null>(null);
  const deleteHintId = useId();
  const [deleteTarget, setDeleteTarget] = useState<Template>();
  const [deleted, setDeleted] = useState<{ item: Template; index: number }>();
  const [restored, setRestored] = useState(false);
  const [writing, setWriting] = useState(false);
  const saveButton = useRef<HTMLButtonElement>(null);
  const focusSavedTemplate = useRef<Template | null>(null);
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  const [templates, setTemplates] = useState<Template[]>([]);
  const seq = useRef(0);
  const pending = useRef<AbortController | null>(null);
  const [compact, setCompact] = useState(steps.length > 3);
  const [removedStep, setRemovedStep] = useState<{ before: OutlineStep[]; after: OutlineStep[]; index: number }>();
  const [expandedDeps, setExpandedDeps] = useState<number | null>(null);
  const focusStep = useRef<number | null>(null);
  const editor = useRef<HTMLElement>(null);
  useImperativeHandle(props.focusEmptyStep, () => () => {
    const field = editor.current?.querySelector<HTMLInputElement>('.outline-step input[aria-invalid="true"]');
    if (field) return field.focus();
    // 접힌 상태나 간단히 보기에서는 입력란이 마운트될 때 초점을 옮긴다.
    focusStep.current = steps.findIndex(isEmptyStep);
    setCompact(false);
    setOpen(true);
  }, [steps]);
  const prompt = useRef<HTMLTextAreaElement>(null);
  const focusPromptOnShow = useRef(false);
  useImperativeHandle(props.focusInstruction, () => () => {
    if (prompt.current) return prompt.current.focus();
    focusPromptOnShow.current = true;
    setOpen(true);
  }, []);
  useLayoutEffect(() => {
    if (!open || proposal || !focusPromptOnShow.current) return;
    focusPromptOnShow.current = false;
    prompt.current?.focus({ preventScroll: true });
    prompt.current?.scrollIntoView?.({ block: "center" });
  }, [open, proposal]);
  const instructionErrorId = useId();
  const excess = useMemo(() => new TextEncoder().encode(props.instruction).length - instructionLimit, [props.instruction]);
  const generateButton = useRef<HTMLButtonElement>(null);
  const reloadButton = useRef<HTMLButtonElement>(null);
  const unsupportedId = useId();
  const focusedAtCompletion = useRef(false);
  useLayoutEffect(() => {
    if (busy || !focusedAtCompletion.current) return;
    focusedAtCompletion.current = false;
    // 취소 버튼이 비활성 작성 버튼으로 바뀔 때만 복구할 수 있는 위치로 이동한다.
    if (document.activeElement !== document.body && document.activeElement !== generateButton.current) return;
    if (typeof error === "object" && error.key === "unavailable") {
      reloadButton.current?.focus();
    } else if (error && !proposal && !current.goal.trim()) {
      props.focusGoal?.();
    }
  }, [busy, error, proposal, current.goal, props.focusGoal]);
  const lastActivation = useRef(-Infinity);
  const lastSpaceUp = useRef(-Infinity);
  const review = useRef<HTMLDivElement>(null);
  const reviewTitleId = useId();
  const reviewHintId = useId();
  const applyHintId = useId();
  const removalHintId = useId();
  const dismissHintId = useId();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const unsupported = client?.outlineUnsupported ?? (typeof error === "object" && error.key === "unavailable");
  const cancelPending = useCallback(() => {
    seq.current++;
    const controller = pending.current;
    pending.current = null;
    controller?.abort();
  }, []);
  useLayoutEffect(() => cancelPending, [cancelPending]);
  // 같은 클라이언트가 한 렌더 안에 다시 연결돼도 이전 요청은 무효다.
  useLayoutEffect(() => subscribeMissionClient(() => {
    connectionRead.current = null;
    setError(previous => typeof previous === "object" && previous.key === "unavailable" ? undefined : previous);
    if (!pending.current) return;
    cancelPending();
    setBusy(false);
    setError({ key: "connection" });
  }), [cancelPending, setBusy]);
  const stale = !!proposal && (props.path !== proposal.path || (proposal.oid && props.oid !== proposal.oid)
    || (proposal.before !== current && JSON.stringify(proposal.before) !== JSON.stringify(current)));
  // 작업을 편집하거나 기존 제안이 무효가 되면 늦은 응답이 편집 화면을 교체하지 않도록 한다.
  useLayoutEffect(() => {
    if (!pending.current) return;
    cancelPending();
    if (!disabled && !stale) setAnnouncement("cancelled");
    setBusy(false);
  }, [props.path, disabled, stale, steps, cancelPending, setBusy]);
  useEffect(() => {
    if (!open) return;
    const list = loadTemplates();
    if (list) setTemplates(list);
    else setError(c.readFailed);
    setConnection(undefined);
    let live = true;
    if (!client?.missionOutline) setConnection(null);
    else {
      // 접었다 다시 펼칠 때 진행 중인 조회만 공유한다. 완료된 설정은 보관하지 않는다.
      const read = connectionRead.current ??= client.automationAiGet();
      const finish = (value: AutomationAiConfig | null | "failed") => {
        if (connectionRead.current === read) connectionRead.current = null;
        if (live) setConnection(value);
      };
      void read.then(result => finish(result.config ?? null), () => finish("failed"));
    }
    return () => { live = false; };
  }, [open, refresh, client]);
  const shouldFocusReview = useCallback(() => {
    const focused = document.activeElement;
    // 재작성 중 원본이나 적용 결과를 살펴보고 있으면 초점은 유지하고 완료만 알린다.
    if (focused?.matches("summary")) return false;
    return focused === document.body || focused === generateButton.current || review.current?.contains(focused);
  }, []);
  useEffect(() => {
    if (!review.current || !shouldFocusReview()) return;
    review.current.focus({ preventScroll: true });
    review.current.scrollIntoView?.({ block: "start" });
  }, [proposal?.proposed, shouldFocusReview]);
  useEffect(() => { setIncludeNames(false); }, [props.path, props.oid]);
  useEffect(() => {
    if (!includeNames && typeof error === "object" && error.key === "repoError") setError(undefined);
  }, [includeNames, error]);

  const locked = disabled || busy;
  // 추가 요청을 입력해도 검토 중인 제안과 선택 내용은 바뀌지 않는다.
  const { candidate, retained, reviewFields, changed } = useMemo(() => {
    const changed: ChangedField[] = [];
    if (!proposal) return { candidate: current, retained: [], reviewFields: null, changed };
    const candidate = selectedOutline(proposal);
    const retained = proposal.selection?.keepRequirements ? []
      : outlineRequirements(props.requirements, candidate.requirements, () => -1)
        .slice(candidate.requirements.length).map(item => item.text.trim());
    const reviewFields = <OutlineReview proposal={proposal} selected={candidate} disabled={locked} retained={retained}
      onSelect={selection => setProposal({ ...proposal, selection })} />;
    const { before } = proposal;
    if (candidate.goal !== before.goal) changed.push("goal");
    if (candidate.steps.length !== before.steps.length || candidate.steps.some((step, i) =>
      step.text !== before.steps[i].text || step.after.join() !== before.steps[i].after.join())) changed.push("tasks");
    const conditions = [...candidate.requirements.map(text => text.trim()), ...retained];
    if (conditions.length !== before.requirements.length || conditions.some((text, i) => text !== before.requirements[i])) {
      changed.push("conditions");
    }
    return { candidate, retained, reviewFields, changed };
  }, [current, proposal, props.requirements, locked, setProposal]);
  const describeChanges = (message: string, fields: ChangedField[]) =>
    fields.length ? `${message} ${fields.map(field => c[field]).join(" · ")}` : c.unchanged;
  const invalidEdit = proposal?.selection?.editedGoal !== undefined && !proposal.selection.keepGoal
    && (!validOutlineGoal(candidate.goal) || !validGoalContent(candidate.goal));
  // Match mission.create without modifying the editable rows used by undo.
  const revision = useMemo(() => ({
    goal: candidate.goal,
    steps: candidate.steps.map(({ text, after }) => ({ text, after })),
    requirements: [...candidate.requirements.map(text => text.trim()), ...retained],
  }), [candidate, retained]);
  const generate = async () => {
    if (pending.current || busy || disabled || stale || unsupported || !config || !client?.missionOutline) return;
    if (excess > 0) {
      setError(undefined);
      prompt.current?.focus();
      return;
    }
    if (!validAiDraft(revision)) {
      setError({ key: "input" });
      return;
    }
    if (new TextEncoder().encode(JSON.stringify(revision)).length > outlineJsonLimit) {
      setError({ key: "outlineSize" });
      return;
    }
    const controller = new AbortController();
    pending.current = controller;
    const id = ++seq.current;
    const oid = includeNames ? props.oid : undefined;
    setBusy(true);
    setAnnouncement(null);
    setError(undefined);
    try {
      const proposed: unknown = await client.missionOutline({
        current: revision,
        language, instruction: props.instruction, model: config.model, base_url: config.base_url,
        repository: oid && props.root ? { path: props.root, oid } : null,
      }, controller.signal);
      if (seq.current !== id) return;
      if (client !== getMissionClient()) { setError({ key: "connection" }); return; }
      // 최초 요청은 목표만 있어도 되지만 제안에는 작업과 완료 조건이 모두 필요하다.
      if (!validAiProposal(proposed)) {
        const adviceOnly = proposed && typeof proposed === "object" && "advice" in proposed
          && validAiProposal({ ...proposed, advice: undefined });
        setError({ key: adviceOnly ? "invalidAdvice" : "invalid" });
        return;
      }
      const history = proposal ? [...(proposal.history ?? []), {
        selection: proposal.selection, proposed: proposal.proposed, instruction: proposal.instruction, source: proposal.source, oid: proposal.oid,
      }].slice(-5) : [];
      // 원본 유지와 목표 편집만 이어 받고 이전 제안의 작업·조건 번호는 초기화한다.
      const { keepGoal, editedGoal, keepSteps, keepRequirements } = proposal?.selection ?? {};
      // 이미 검토 영역에 초점이 있으면 다시 focus()해도 완료가 전달되지 않는다.
      const focusWillMove = shouldFocusReview() && document.activeElement !== review.current;
      setAnnouncement(focusWillMove ? null : "ready");
      setProposal({
        before: current, proposed, source: config.model, path: props.path, oid: oid ?? proposal?.oid,
        selection: keepGoal || editedGoal !== undefined || keepSteps || keepRequirements
          ? { keepGoal, editedGoal, keepSteps, keepRequirements } : undefined,
        instruction: props.instruction, history,
      });
      props.setInstruction("", props.instruction);
    } catch (cause) {
      if (seq.current !== id) return;
      const errors: Record<string, DraftError> = {
        outline_input: "input", outline_limit: "limit", outline_format: "invalid",
        outline_provider_limit: "providerLimit", outline_server: "server", outline_auth: "auth", outline_rejected: "rejected",
        outline_timeout: "timeout", "rpc timed out": "timeout",
        outline_connection: "connection", outline_repository: "repoError",
      };
      const message = cause instanceof Error ? cause.message : "";
      setError({ key: cause instanceof RpcClientError && isOutlineUnsupportedError(cause) ? "unavailable"
        : Object.hasOwn(errors, message) ? errors[message] : "failed" });
    } finally {
      if (seq.current === id) {
        focusedAtCompletion.current = document.activeElement === generateButton.current;
        pending.current = null;
        setBusy(false);
      }
    }
  };

  // 모든 창이 한 배열을 공유하므로 읽기부터 쓰기까지 같은 잠금 안에서 처리한다.
  const changeTemplates = (change: (list: Template[]) => void) => {
    if (writing) return;
    const update = () => {
      const list = loadTemplates();
      if (!list) { setError(c.readFailed); return; }
      change(list);
    };
    if (!locks) { update(); return; }
    setWriting(true);
    void locks.request(storageKey, { ifAvailable: true }, lock => {
      if (lock) update();
      else setError(c.templateUnavailable);
    }).catch(() => setError(c.templateUnavailable)).finally(() => setWriting(false));
  };
  const save = (next: Template[], failure: string = c.storage) => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(next));
      setTemplates(next);
      setDeleteTarget(undefined);
      setError(undefined);
      return true;
    } catch { setError(failure); return false; }
  };
  const add = () => {
    focusStep.current = steps.length;
    setCompact(false);
    setSteps([...steps, { text: "", after: [] }]);
    setOpen(true);
  };
  const move = (from: number, to: number | null) => {
    const next = moveStep(steps, from, to);
    if (!next) return;
    if (to === null) setRemovedStep({ before: steps, after: next, index: from });
    setExpandedDeps(null);
    focusStep.current = to ?? Math.min(from, next.length - 1);
    setSteps(next);
    if (!next.length) prompt.current?.focus();
  };
  const update = (index: number, step: OutlineStep) => setSteps(steps.map((s, i) => i === index ? step : s));
  const split = (i: number, step: OutlineStep) => {
    const request = (language === "ko" ? "" : "Split task ") + (i + 1) + c.splitRequest
      + (step.text.trim() ? " (“" + step.text.trim() + "”)" : "");
    props.setInstruction([props.instruction, request].filter(Boolean).join("\n"));
    prompt.current?.focus();
  };
  // 다시 그리지 않은 행에서도 최신 작업 목록과 추가 요청을 기준으로 편집한다.
  const actions = useRef({ move, update, split });
  useLayoutEffect(() => { actions.current = { move, update, split }; });
  const total = revision.requirements.length;
  const generateLabel = proposal || steps.length ? c.revise : c.write;
  const reviewable = !!proposal && !stale && !invalidEdit && total <= 32;
  const showReviewHint = reviewable && proposal.instruction !== undefined;
  const removalWarning = showReviewHint && [
    !candidate.steps.length && steps.some(step => !isEmptyStep(step)) && c.clearTasks,
    !total && current.requirements.length > 0 && c.clearConditions,
  ].filter(Boolean).join(" ");
  // 원문을 되돌려 기존 변경안이 다시 유효해져도 새 응답처럼 공지하지 않는다.
  useEffect(() => {
    if (announcement === "ready" && !reviewable) setAnnouncement(null);
  }, [announcement, reviewable]);

  return <section ref={editor} className="mission-outline" data-testid="mission-outline">
    <div className="outline-actions">
      <button type="button" disabled={locked || !!proposal} aria-expanded={open} data-testid="outline-open"
        onClick={() => setOpen(!open)}>{open ? c.close : c.open}</button>
      {steps.length > 0 && !proposal && <strong>{c.tasks} · {steps.length}</strong>}
      {open && !proposal && steps.length > 1 && <button type="button" className="link" disabled={locked}
        onClick={() => setCompact(!compact)}>
        {compact ? (language === "ko" ? "전체 편집" : "Edit all") : (language === "ko" ? "간단히 보기" : "Compact view")}
      </button>}
      {open && (proposal || steps.length > 3) && <button type="button" className="link" disabled={locked}
        onClick={() => prompt.current?.focus()}>{c.prompt} ↓</button>}
      {props.undo && !proposal && <button type="button" className="link" disabled={locked}
        data-testid="outline-undo" onClick={() => { setOpen(true); props.undo?.(); }}>{language === "ko" ? "적용 취소" : "Undo apply"}</button>}
      {!steps.length && !open && <button type="button" className="link" disabled={locked} onClick={add}>{c.manual}</button>}
    </div>
    {!steps.length && !proposal && props.configureParallel && <details className="outline-parallel">
      <summary>{language === "ko" ? "병렬 작업 구성" : "Plan parallel work"}</summary>
      <p className="muted">{language === "ko"
        ? "독립 작업 수를 고른 뒤 각 칸에 한 가지씩 적으세요. 모든 작업이 끝난 뒤 결과를 종합하는 단계를 추가합니다. 선택한 수로 병렬 실행 한도를 설정하고 Lead의 계획을 먼저 확인합니다."
        : "Choose a limit and fill in one independent task per field. A final step depends on all tasks. This sets the parallel run limit and asks you to approve the Lead’s plan."}</p>
      <div className="outline-actions">
        {[2, 3, 4].map(count => <button type="button" key={count} disabled={locked}
          data-testid={"parallel-plan-" + count}
          onClick={() => {
            const independent = Array.from({ length: count }, () => ({ text: "", after: [] }));
            focusStep.current = 0;
            setCompact(false);
            setExpandedDeps(null);
            setOpen(true);
            props.configureParallel?.(count);
            setSteps([...independent, {
              text: language === "ko" ? "각 작업의 결과를 종합하고 목표와 완료 조건에 비추어 누락과 충돌을 확인하세요."
                : "Combine the results and identify gaps or conflicts against the goal and acceptance criteria.",
              after: independent.map((_, i) => i + 1),
            }]);
          }}>{language === "ko" ? `최대 ${count}개 병렬` : `Up to ${count} in parallel`}</button>)}
      </div>
    </details>}
    {open && <>
      {!proposal && <>
        {steps.length > 0 && <small className="muted">{c.plan}</small>}
        {steps.map((step, i) => {
          if (compact && steps.length > 1) return <button type="button" key={i} className="outline-compact-step"
            disabled={disabled} onClick={() => { focusStep.current = i; setCompact(false); }}>
            <strong>{i + 1}</strong>
            <span>{step.text || (language === "ko" ? "작업 입력" : "Enter a task")}
              {!!step.after.length && <small className="muted"> · {c.after} {step.after.join(", ")}</small>}
            </span>
          </button>;
          return <StepRow key={i} i={i} step={step} c={c} locked={disabled} actions={actions}
            errorId={isEmptyStep(step) ? props.emptyStepErrorId : undefined}
            focusStep={focusStep} setExpandedDeps={setExpandedDeps}
            down={i + 1 < steps.length && !steps[i + 1].after.includes(i + 1)}
            dependencies={expandedDeps === i ? steps.slice(0, i) : undefined} />;
        })}
        <button type="button" disabled={locked || steps.length >= 32} onClick={add}>{c.add}</button>
        {removedStep?.after === steps && <button type="button" disabled={locked} data-testid="outline-undo-delete"
          onClick={() => {
            focusStep.current = removedStep.index;
            setCompact(false);
            setExpandedDeps(null);
            setSteps(removedStep.before);
            setRemovedStep(undefined);
          }}>{language === "ko" ? "세부 작업 삭제 취소" : "Undo task deletion"}</button>}
      </>}
      {proposal && <div ref={review} tabIndex={-1} role="region" aria-labelledby={reviewTitleId}
        aria-describedby={showReviewHint ? reviewHintId : undefined} className="outline-preview" data-testid="outline-preview">
        <strong id={reviewTitleId}>{c.preview} · {proposal.source}</strong>
        {showReviewHint && <p id={reviewHintId}>{describeChanges(c.review, changed)}</p>}
        {proposal.instruction && <p className="muted">{c.prompt} · {proposal.instruction}</p>}
        <details><summary>{c.original}</summary><PlanPreview plan={proposal.before} c={c} /></details>
        {!!proposal.history?.length && <button type="button" className="link" disabled={locked}
          data-testid="outline-previous" onClick={() => {
            const history = [...(proposal.history ?? [])];
            const previous = history.pop();
            if (previous) setProposal({ ...proposal, ...previous, history });
          }}>{language === "ko" ? "이전 변경안으로" : "Previous proposal"}</button>}
        {reviewFields}
        {candidate.advice && outlineContent.test(candidate.advice) &&
          <p className="muted">{language === "ko" ? "실행 설정 제안 (직접 설정)" : "Suggested settings (manual)"} · {candidate.advice}</p>}
        {retained.length > 0 && <p>{c.linked} {retained.join(" · ")}</p>}
        {stale && <p role="alert">{c.stale}</p>}
        {invalidEdit && <p role="alert">{language === "ko" ? "보이는 문자를 포함해 목표를 16,384바이트 이내로 입력하세요. 탭과 줄바꿈 외의 제어 문자는 제거하세요."
          : "Enter a goal with visible text, up to 16,384 bytes. Remove control characters other than tabs and line breaks."}</p>}
        {total > 32 && <p role="alert">{c.tooMany}</p>}
        {proposal.selection && <small className="muted">
          {language === "ko" ? "다시 작성할 때도 선택한 내용을 기준으로 합니다." : "Revisions also use your selection."}
        </small>}
        <details>
          <summary>{language === "ko" ? "적용 결과 미리보기" : "Preview selected result"}</summary>
          <PlanPreview plan={revision} c={c} />
        </details>
        <div aria-live="polite" aria-atomic="true">
          {removalWarning && <p id={removalHintId} className="mission-create-warning">{removalWarning} {c.keepHint}</p>}
        </div>
        <span hidden id={applyHintId}>{describeChanges(language === "ko"
          ? "선택한 변경안을 미션 초안에 반영합니다." : "Apply the selected changes to the mission draft.", changed)}</span>
        <span hidden id={dismissHintId}>{language === "ko"
          ? "변경안만 버리고 미션 초안의 입력값은 유지합니다." : "Discard the proposal and keep your mission draft unchanged."}</span>
        <div className="outline-actions">
          <button type="button" disabled={locked || stale || invalidEdit || total > 32} className="primary" data-testid="outline-apply"
            aria-describedby={removalWarning ? `${applyHintId} ${removalHintId}` : applyHintId}
            onClick={() => {
              // setRangeText처럼 input 없이 바뀐 목표는 이전 미리보기로 적용하지 않고 다시 검증한다.
              const edit = review.current?.querySelector<HTMLTextAreaElement>(".outline-review textarea");
              if (edit && edit.value !== candidate.goal && edit.value !== candidate.goal.replace(/\r\n?/g, "\n")) {
                setProposal({ ...proposal, selection: { ...proposal.selection, editedGoal: edit.value } });
                edit.focus();
                return;
              }
              setCompact(candidate.steps.length > 3);
              setExpandedDeps(null);
              props.apply(candidate);
              setAnnouncement({ applied: changed });
              setError(undefined);
            }}>{c.apply}</button>
          <button type="button" disabled={locked} aria-describedby={dismissHintId} onClick={event => {
            // 적용할 수 없는 변경안을 버려도 새 요청이 없으면 원래 지시로 다시 작성할 수 있다.
            if (stale && !props.instruction && proposal.instruction) props.setInstruction(proposal.instruction);
            focusPromptOnShow.current = event.detail === 0 || document.activeElement === event.currentTarget;
            setProposal(null);
            setError(undefined);
          }}>{c.dismiss}</button>
        </div>
      </div>}
      <label className="outline-request">{c.prompt}
        <textarea rows={2} ref={prompt} disabled={disabled} value={props.instruction} placeholder={c.placeholder}
          aria-invalid={excess > 0 || undefined} aria-describedby={excess > 0 ? instructionErrorId : props.instructionReasonId}
          data-testid="outline-instruction" onChange={e => props.setInstruction(e.target.value)} />
      </label>
      {excess > 0 && <p id={instructionErrorId} role="alert">{c.instructionTooLong(excess)}</p>}
      {config && <small className="muted">{config.model} · {config.base_url}<br />{c.info}</small>}
      {unsupported ? <p id={unsupportedId} role="alert">{c.unavailable}</p>
        : connection === "failed" ? <p role="alert">{c.configFailed}</p>
        : config === undefined ? <small>{c.loading}</small>
        : !config && <small role={refresh > 0 ? "alert" : undefined}>{client?.missionOutline ? c.missing : c.unavailable}</small>}
      {props.oid && <label><input type="checkbox" checked={includeNames} disabled={locked}
        onChange={e => setIncludeNames(e.target.checked)} />{c.repo}</label>}
      <div className="outline-actions">
        <span role="status" className={busy ? undefined : "mission-sr-only"}>
          {busy ? c.working
            : announcement === "cancelled" ? c.cancelled
            : announcement === "ready" && reviewable ? c.ready
            : announcement && typeof announcement === "object" && !proposal && props.undo
              ? describeChanges(c.applied, announcement.applied) : null}
        </span>
        <button ref={generateButton} type="button" data-testid={busy ? "outline-cancel" : "outline-generate"}
          disabled={!busy && (unsupported || !config || disabled || stale || invalidEdit || total > 32 || !candidate.goal.trim())}
          onBlur={event => {
            // 응답 직후 검토 영역으로 초점이 옮겨져도 같은 더블클릭은 이어진다.
            if (review.current && event.relatedTarget === review.current) return;
            lastActivation.current = -Infinity;
            lastSpaceUp.current = -Infinity;
          }}
          onKeyUp={event => {
            if (event.key === " ") lastSpaceUp.current = event.timeStamp;
          }}
          onKeyDown={event => {
            // 재작성 취소 후에도 같은 버튼에 초점이 남아 연타가 새 요청으로 이어질 수 있다.
            const guardRepeat = busy || (!!proposal && announcement === "cancelled");
            // Space는 키를 놓을 때 실행된다. Enter로 시작한 뒤 Space로 취소하는 동작은 유지한다.
            if (event.key === " " && guardRepeat && event.timeStamp - lastSpaceUp.current < activationGuardMs) {
              event.preventDefault();
            }
            if (event.key !== "Enter") return;
            // 작성 버튼이 취소로 바뀌어도 같은 연타가 요청을 취소하지 않도록 한다.
            if (event.repeat || (guardRepeat && event.timeStamp - lastActivation.current < activationGuardMs)) {
              event.preventDefault();
              lastActivation.current = event.timeStamp;
            }
          }}
          onClick={event => {
            // 터치에서는 열기 버튼에 이은 첫 작성도 detail이 2일 수 있다.
            if (event.detail > 1 && Number.isFinite(lastActivation.current)) return;
            if (busy) {
              // 첫 초안 취소 시 목표로 돌아가고 기존 제안의 재작성 취소 시에는 버튼에 남는다.
              if (!proposal && document.activeElement === event.currentTarget) props.focusGoal?.();
              // 초점 이동으로 onBlur가 기록을 지워도 취소 더블클릭이 새 작성을 시작하지 않게 한다.
              lastActivation.current = event.timeStamp;
              cancelPending();
              setAnnouncement("cancelled");
              setBusy(false);
            } else {
              lastActivation.current = event.timeStamp;
              void generate();
            }
          }}>{busy ? c.stop : generateLabel}</button>
        <button ref={reloadButton} type="button" className="link" disabled={locked} aria-disabled={connection === undefined || undefined}
          aria-describedby={unsupported ? unsupportedId : undefined}
          onClick={() => {
            if (connection === undefined) return;
            setError(undefined);
            setRefresh(n => n + 1);
          }}>{c.refresh}</button>
        <button type="button" className="link" disabled={locked} onClick={props.setup}>{c.setup}</button>
      </div>
      {!proposal && <details>
        <summary>{c.templates} · {templates.length}</summary>
        <small className="muted">{c.local}</small>
        <div role="status">{deleted ? `${c.deleted} · ${deleted.item.name}` : restored ? c.restored : null}</div>
        {deleted && locks && <button type="button" autoFocus disabled={locked} aria-disabled={writing || undefined} onClick={() => changeTemplates(list => {
          if (list.some(t => t.name === deleted.item.name)) {
            setTemplates(list);
            setDeleteTarget(undefined);
            setError(c.conflict);
            return;
          }
          list.splice(deleted.index, 0, deleted.item);
          if (save(list, c.restoreFailed)) {
            setDeleted(undefined);
            setRestored(true);
          }
        })}>{c.undoDelete}</button>}
        <div className="outline-actions">
          <input type="text" disabled={disabled || writing} value={name} maxLength={60} aria-label={c.name} placeholder={c.name}
            onChange={e => setName(e.target.value)} />
          <button ref={saveButton} type="button" disabled={locked || !name.trim() || !current.goal.trim()} aria-disabled={writing || undefined} onClick={() => changeTemplates(list => {
            if (list.some(item => item.name === name.trim())) { setError(c.storage); return; }
            if (!validOutline(current)) { setError(c.input); return; }
            const item = { name: name.trim(), outline: current };
            if (!save([...list, item])) return;
            // 이름을 비우면 저장 버튼이 비활성화된다. 저장 중 다른 곳으로 이동한 초점은 유지한다.
            if (document.activeElement === saveButton.current) focusSavedTemplate.current = item;
            setName("");
          })}>{c.save}</button>
        </div>
        {templates.map(item => <div key={item.name} className="outline-actions">
          <button type="button" disabled={locked || writing} ref={button => {
            if (!button || writing || focusSavedTemplate.current !== item) return;
            focusSavedTemplate.current = null;
            if (document.activeElement === document.body || document.activeElement === saveButton.current) button.focus();
          }} onClick={() => setProposal({
            before: current, proposed: item.outline, source: item.name, path: props.path,
          })}>{item.name}</button>
          <button type="button" disabled={locked || writing} onClick={() => {
            setRestored(false);
            setDeleteTarget(deleteTarget === item ? undefined : item);
            if (error === c.deleteFailed || error === c.deleteChanged) setError(undefined);
          }}>{deleteTarget === item ? (language === "ko" ? "취소" : "Cancel") : c.remove}</button>
          {deleteTarget === item && <small id={deleteHintId}>{locks ? c.undoLimit : c.permanent}</small>}
          {deleteTarget === item && <button type="button" aria-describedby={deleteHintId} disabled={locked || writing} onClick={() => changeTemplates(list => {
            const target = list.find(t => t.name === item.name);
            if (!target || JSON.stringify(target.outline) !== JSON.stringify(item.outline)) {
              setTemplates(list);
              setDeleteTarget(undefined);
              setError(c.deleteChanged);
              return;
            }
            if (save(list.filter(t => t !== target), c.deleteFailed) && locks) {
              setDeleted({ item: target, index: list.indexOf(target) });
            }
          })}>{language === "ko" ? "삭제 확인" : "Confirm delete"}</button>}
        </div>)}
      </details>}
      {error && (typeof error === "string" || error.key !== "unavailable") &&
        <p role="alert">{typeof error === "string" ? error
          : error.key === "invalidAdvice" ? c.invalidAdvice(generateLabel) : c[error.key]}</p>}
    </>}
  </section>;
}

const PlanPreview = memo(function PlanPreview({ plan, c }: {
  plan: MissionOutline;
  c: (typeof copy)[keyof typeof copy];
}) {
  return (
    <>
      <p>{plan.goal}</p>
      <strong>{c.tasks}</strong>
      <ol>{plan.steps.map((step, i) => <li key={i}>
        {step.text}{step.after.length > 0 && <small> · {c.after} {step.after.join(", ")}</small>}
      </li>)}</ol>
      <strong>{c.conditions}</strong>
      <ul>{plan.requirements.map((item, i) => <li key={i}>{item}</li>)}</ul>
    </>
  );
});

const StepRow = memo(function StepRow({ i, step, c, locked, actions, focusStep, setExpandedDeps, down, dependencies, errorId }: {
  i: number;
  errorId?: string;
  step: OutlineStep;
  c: (typeof copy)[keyof typeof copy];
  locked: boolean;
  actions: { current: {
    move: (from: number, to: number | null) => void;
    update: (index: number, step: OutlineStep) => void;
    split: (index: number, step: OutlineStep) => void;
  } };
  focusStep: { current: number | null };
  setExpandedDeps: React.Dispatch<React.SetStateAction<number | null>>;
  down: boolean;
  dependencies?: OutlineStep[];
}) {
  const up = i > 0 && !step.after.includes(i);
  return <fieldset disabled={locked} className="outline-step">
    <legend>{c.tasks} {i + 1}</legend>
    <input type="text" required ref={field => {
      if (field && focusStep.current === i) {
        focusStep.current = null;
        field.focus();
      }
    }} aria-label={c.tasks + " " + (i + 1)} value={step.text} data-testid={"outline-step-" + i}
      aria-invalid={errorId ? true : undefined} aria-describedby={errorId}
      onChange={e => actions.current.update(i, { ...step, text: e.target.value })} />
    {i > 0 && <details open={!!dependencies} onToggle={event => {
      const expanded = event.currentTarget.open;
      setExpandedDeps(previous => expanded ? i : previous === i ? null : previous);
    }}>
      <summary>{step.after.length ? c.after + " " + step.after.join(", ") : c.independent}</summary>
      {dependencies?.map((previous, j) => <label key={j}>
        <input type="checkbox" checked={step.after.includes(j + 1)}
          onChange={e => actions.current.update(i, { ...step, after: e.target.checked ? [...step.after, j + 1] : step.after.filter(n => n !== j + 1) })} />
        {j + 1}. {previous.text}
      </label>)}
    </details>}
    <div className="outline-actions">
      <button type="button" aria-label={c.up + " " + (i + 1)} disabled={!up} onClick={() => actions.current.move(i, i - 1)}>↑</button>
      <button type="button" aria-label={c.down + " " + (i + 1)} disabled={!down} onClick={() => actions.current.move(i, i + 1)}>↓</button>
      <button type="button" onClick={() => actions.current.split(i, step)}>{c.split}</button>
      <button type="button" onClick={event => {
        if (event.detail <= 1) actions.current.move(i, null);
      }}>{c.remove}</button>
    </div>
  </fieldset>;
});
