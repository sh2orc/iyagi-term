/**
 * 자동 입력 화면의 폼 모델(순수 — 컴포넌트 밖에서 시험한다).
 *
 * 폼은 사람이 고치기 쉬운 모양(값 + 단위 문자열, 대상 종류, CLI 필터 방식)을 들고, 보낼 때만
 * 계약의 `AutomationSpec`으로 바꾼다. "한 번(시각)"은 규칙이 아니라 예약 명령(`schedule.create`)
 * 이므로 따로 다룬다.
 */
import type { HandoffTarget } from "../terminal/handoff";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import type { AutomationTrigger } from "../../generated/AutomationTrigger";
import type { PaneMeta, TabState, WorkbenchState } from "../../store/workbenchStore";
import { workloadHostId } from "../../store/workloadMemory";
import { scopedWorkloadKey } from "../bridge/hostKeys";
import { listLeaves } from "../terminal/splitTree";
import { numberDuplicateLabels } from "../terminal/numberDuplicateLabels";
import { terminalDisplayTitle } from "../terminal/shellEnvironment";
import { layoutTabName } from "../terminal/layoutDrag";
import { COMMAND_MAX_BYTES, MAX_HORIZON_MS, fromLocalInputValue, toLocalInputValue, utf8ByteLength } from "../schedule/scheduleText";
import {
  AUTOMATION_LIMITS,
  automationSpecError,
  commitOptions,
  splitDuration,
  specCommitsEnabled,
  specFullAccess,
  withFullAccess,
  UNIT_MS,
  type DurationUnit,
} from "./automationSpec";

/** 처음 열 때 "한 번(시각)"의 기본값: 5분 뒤. */
export const DEFAULT_ONCE_LEAD_MS = 5 * 60 * 1_000;

export type TriggerChoice = "manual_context" | "agent_done" | "every" | "idle" | "output" | "once";
export const TRIGGER_CHOICES: readonly TriggerChoice[] = ["agent_done", "idle", "every", "output", "once", "manual_context"];

/**
 * 데몬이 응답 완료를 감지하는 CLI. Claude Code는 세션 상태, Codex는 세션 기록,
 * OpenCode는 플러그인 이벤트를 사용한다.
 */
const TURN_SIGNALING_AGENTS: ReadonlySet<string> = new Set(["claude", "codex", "opencode"]);

export function defaultTriggerForAgents(agents: readonly (string | null)[]): "agent_done" | "idle" {
  return agents.length > 0 && agents.every(agent => agent !== null && TURN_SIGNALING_AGENTS.has(agent))
    ? "agent_done" : "idle";
}

/** AI CLI 필터 방식: 가리지 않음(None) · AI CLI가 돌 때만(Some([])) · 고른 CLI만(Some([..])). */
export type AgentMode = "any" | "anyAi" | "only";

/**
 * 보낼 텍스트 방식: 같은 텍스트 되풀이 · 차례대로(보낼 때마다 다음 단계, 다 보내면 끝) · AI가
 * 작성(보낼 때마다 목표와 화면을 AI 연결에 보내 받은 다음 지시).
 */
export type TextMode = "same" | "steps" | "ai";

export interface AutomationFormState {
  /** 고치는 중인 규칙(없으면 새 규칙). */
  editingRuleId: string | null;
  /** 편집을 시작했을 때의 설정. 새 목록이 와도 초안과 함께 유지한다. */
  editBase?: AutomationSpec;
  /** "복사해서 만들기"의 원래 규칙 — 끝난 터미널 안내가 초안과 함께 남는다(화면을 닫았다 열어도). */
  copiedFromRuleId?: string;
  /** 데몬 재시작으로 끝난 대상 대신 이어서 열린 터미널로 담은 세션 — 안내가 초안과 함께 남는다. */
  resumedSessionIds?: readonly string[];
  /** 작성 중 선택한 뒤 종료돼 제외한 세션 — 남은 대상으로 저장하기 전에 알리고 초안과 함께 유지한다. */
  endedSessionIds?: readonly string[];
  name: string;
  /** 같은 터미널에서 동시에 맞는 규칙의 실행 순서(작은 값이 먼저). */
  priority: string;
  targetKind: "sessions" | "all";
  sessionIds: string[];
  agentMode: AgentMode;
  agents: string[];
  trigger: TriggerChoice;
  everyValue: string;
  everyUnit: DurationUnit;
  idleValue: string;
  idleUnit: DurationUnit;
  phrase: string;
  /** `datetime-local` 값(로컬 시각). */
  onceAt: string;
  /** 서머타임 종료로 같은 로컬 시각이 반복될 때 빠른 예약이 가리킨 실제 시각. */
  onceAtMs?: number;
  text: string;
  textMode: TextMode;
  /** 차례대로 보낼 단계(빈 칸은 보낼 때 뺀다). */
  steps: string[];
  /** AI가 작성할 때 맡기는 목표·지침. */
  goal: string;
  continuous: boolean;
  suggestCommits: boolean;
  protected: boolean;
  /**
   * FULL ACCESS — 사람의 승인 대기 없이 끝까지 진행한다(데몬이 승인 대기를 만들지 않고,
   * 화면의 CLI 승인 메뉴·암호 입력 가드에 자동 응답한다). `manual_context`와는 함께 쓸 수 없다.
   */
  fullAccess: boolean;
  handoffChoice: "" | "auto" | HandoffTarget;
  submit: boolean;
  stopPhrase: string;
  maxFires: string;
  /** 변경 없는 차례 한도(""면 보지 않음). */
  stallLimit: string;
  /** 끝낼 시각(`datetime-local` 값, ""면 없음). */
  endAt: string;
  /** 같은 현지 시각이 두 번 오는 날에도 바로 고른 종료 시점을 유지한다. */
  endAtMs?: number;
  /** 화면에 없는 옛 설정 — 저장 호환 필드다. 저장된 값을 그대로 돌려보내 옛 규칙의 설정
   *  비교(고치면 다시 시작하는지)와 이전 데몬이 바뀌지 않게 한다. */
  pauseOnUserInput: boolean;
  /** 위와 같은 옛 설정(ms 문자열, "0"이면 다시 돌지 않음). */
  resumeAfterInput: string;
}

/** 대상으로 고를 수 있는 살아 있는 터미널 하나(탭 순서·분할 순서). */
export interface LiveTerminal {
  leafId: string;
  sessionId: string;
  tabId: string;
  tabName: string;
  title: string;
  /** 감지된 AI CLI id(claude·codex·opencode·kimi). */
  agent: string | null;
  cwd: string | null;
}

/** 탭에 놓인 pane 가운데 세션이 살아 있는 것 — 데몬이 받아 주는 대상만 고르게 한다. */
export function liveTerminals(
  tabs: readonly TabState[],
  panes: Readonly<Record<string, PaneMeta>>,
  keepReconnecting?: readonly string[],
): LiveTerminal[] {
  const out: LiveTerminal[] = [];
  for (const tab of tabs) {
    if (tab.kind !== "terminal" || !tab.root) continue;
    const tabName = layoutTabName(tabs, tab.id);
    for (const leaf of listLeaves(tab.root)) {
      const pane = panes[leaf.id];
      if (!pane || pane.sessionId == null || pane.phase === "exited") continue;
      if (pane.phase === "failed" && !(pane.reconnecting && keepReconnecting?.includes(pane.sessionId))) continue;
      out.push({
        leafId: pane.leafId,
        sessionId: pane.sessionId,
        tabId: tab.id,
        tabName,
        title: terminalDisplayTitle(pane.terminalTitle ?? pane.title),
        agent: pane.agent?.agent ?? null,
        cwd: pane.cwd ?? null,
      });
    }
  }
  return out;
}

/**
 * 데몬 재시작으로 끝난 대상 세션 → 그 터미널에서 이어서 열린 살아 있는 세션. 끝난 작업을 어느 새
 * 작업이 이어받았는지는 작업 기억(`recoveredBy`)만 알고, 그 작업이 어느 pane에 붙었는지는 pane이
 * 안다. 이어받은 작업도 끝났으면(재시작이 거듭난 경우) 그다음 이어받은 작업까지 따라간다.
 */
export function resumedSessions(
  sessionIds: readonly string[],
  live: readonly LiveTerminal[],
  state: Pick<WorkbenchState, "workloadBySession" | "workloadMemory" | "panes">,
): Map<string, string> {
  const sessionOfLive = new Map<string, string>();
  for (const terminal of live) {
    const pane = state.panes[terminal.leafId];
    if (pane?.workloadId) sessionOfLive.set(scopedWorkloadKey(pane.hostId, pane.workloadId), terminal.sessionId);
  }
  const out = new Map<string, string>();
  for (const sessionId of sessionIds) {
    const ended = state.workloadBySession.get(sessionId);
    let workload = ended && scopedWorkloadKey(workloadHostId(ended), ended.workload_id);
    // 실제 연결은 두세 칸을 넘지 않는다 — 칸 수를 묶어 둔 것은 저장이 깨져 서로를 가리킬 때를 위해서다.
    for (let hops = 0; workload && hops < 16; hops++) {
      const session = sessionOfLive.get(workload);
      if (session !== undefined) { out.set(sessionId, session); break; }
      workload = Object.hasOwn(state.workloadMemory, workload)
        ? state.workloadMemory[workload].recoveredBy ?? undefined : undefined;
    }
  }
  return out;
}

/**
 * 새 규칙의 기본값. 화면을 연 자리의 터미널을 고르고, 거기서 AI CLI가 돌면 "AI CLI가 돌 때만"을
 * 기본으로 한다 — CLI가 끝난 뒤 맨 셸에 continue 같은 텍스트가 들어가지 않게. 응답 끝을 알리는
 * CLI면 조건도 "응답이 끝나면"으로 둔다.
 */
export function defaultForm(preselect: LiveTerminal | null, nowMs: number): AutomationFormState {
  return {
    editingRuleId: null,
    name: "",
    priority: "0",
    targetKind: "sessions",
    sessionIds: preselect ? [preselect.sessionId] : [],
    agentMode: preselect?.agent ? "anyAi" : "any",
    agents: [],
    trigger: defaultTriggerForAgents([preselect?.agent ?? null]),
    everyValue: "10",
    everyUnit: "m",
    idleValue: "5",
    idleUnit: "m",
    phrase: "",
    ...oncePreset(nowMs + DEFAULT_ONCE_LEAD_MS),
    text: "",
    textMode: "same",
    steps: ["", ""],
    goal: "",
    continuous: false,
    suggestCommits: true,
    protected: false,
    fullAccess: false,
    handoffChoice: "",
    submit: true,
    stopPhrase: "",
    maxFires: "",
    stallLimit: "",
    endAt: "",
    endAtMs: undefined,
    pauseOnUserInput: true,
    resumeAfterInput: String(AUTOMATION_LIMITS.DEFAULT_RESUME_AFTER_INPUT_MS),
  };
}

/**
 * 새 규칙의 대상에 AI CLI가 도는 터미널이 새로 들어오거나 "모든 터미널"로 바꾸면, "가리지 않음"을 "AI CLI가 돌 때만"으로
 * 둔다 — CLI가 끝난 뒤 맨 셸에 글이 들어가 명령으로 실행되지 않게(AI CLI 터미널에서 연 폼의 기본값과 같다). 고치는 규칙은
 * 저장된 값을 그대로 두고, 맨 셸만 고르면 바꾸지 않는다.
 */
export function withAgentGuard(
  before: AutomationFormState,
  after: AutomationFormState,
  live: readonly LiveTerminal[],
): AutomationFormState {
  if (after.editingRuleId !== null || after.agentMode !== "any") return after;
  const toAll = after.targetKind === "all" && before.targetKind !== "all";
  const addsAi = after.targetKind === "sessions" && after.sessionIds.some((id) => !before.sessionIds.includes(id)
    && live.some((terminal) => terminal.sessionId === id && terminal.agent !== null));
  return toAll || addsAi ? { ...after, agentMode: "anyAi" } : after;
}

/**
 * 규칙을 고치는 폼. 이미 끝난 터미널은 대상에서 뺀다(데몬이 거절한다). `substitutes`(끝난 세션 →
 * 이어서 열린 세션, `resumedSessions`)가 있으면 그 자리에서 대신 고른다.
 */
export function formFromRule(
  rule: AutomationRule,
  live: readonly LiveTerminal[],
  nowMs: number,
  substitutes?: ReadonlyMap<string, string>,
): AutomationFormState {
  const spec = rule.spec;
  const base = defaultForm(null, nowMs);
  const liveIds = new Set(live.map((terminal) => terminal.sessionId));
  const targets = new Set((spec.target.kind === "sessions" ? spec.target.session_ids : []).flatMap((id) => {
    const resumed = substitutes?.get(id);
    return liveIds.has(id) ? [id] : resumed !== undefined && liveIds.has(resumed) ? [resumed] : [];
  }));
  const resumedSessionIds = [...new Set(substitutes?.values() ?? [])].filter((id) => targets.has(id));
  const form: AutomationFormState = {
    ...base,
    editingRuleId: rule.rule_id,
    editBase: structuredClone(spec),
    name: spec.name,
    priority: String(spec.priority ?? 0),
    targetKind: spec.target.kind,
    sessionIds: [...targets],
    ...(resumedSessionIds.length > 0 ? { resumedSessionIds } : {}),
    agentMode: spec.agents == null ? "any" : spec.agents.length === 0 ? "anyAi" : "only",
    agents: spec.agents ?? [],
    trigger: spec.trigger.kind,
    text: spec.text,
    textMode: spec.writer != null ? "ai" : spec.steps != null ? "steps" : "same",
    steps: spec.steps != null && spec.steps.length > 0 ? [...spec.steps] : base.steps,
    goal: spec.writer?.goal ?? "",
    continuous: spec.writer?.continuous === true,
    suggestCommits: specCommitsEnabled(spec),
    protected: spec.protected === true,
    fullAccess: specFullAccess(spec),
    submit: spec.submit || specFullAccess(spec),
    stopPhrase: spec.stop_phrase ?? "",
    maxFires: spec.max_fires != null ? String(spec.max_fires) : "",
    stallLimit: spec.stall_limit != null ? String(spec.stall_limit) : "",
    endAt: spec.end_at_ms != null ? toLocalInputValue(spec.end_at_ms) : "",
    endAtMs: spec.end_at_ms ?? undefined,
    pauseOnUserInput: spec.pause_on_user_input,
    resumeAfterInput: String(spec.resume_after_input_ms ?? AUTOMATION_LIMITS.DEFAULT_RESUME_AFTER_INPUT_MS),
  };
  if (spec.trigger.kind === "every") {
    const { value, unit } = splitDuration(spec.trigger.interval_ms);
    form.everyValue = String(value);
    form.everyUnit = unit;
  } else if (spec.trigger.kind === "idle") {
    const { value, unit } = splitDuration(spec.trigger.quiet_ms);
    form.idleValue = String(value);
    form.idleUnit = unit;
  } else if (spec.trigger.kind === "output") {
    form.phrase = spec.trigger.phrase;
  }
  return form;
}

/**
 * 쓰다 만 규칙이 있는가 — 화면을 떠나도 남길 가치가 있는 입력(보낼 글·목표·단계·이름·문구)이
 * 하나라도 있거나, 고치던 규칙이다. 대상·시각 같은 기본값만 있는 폼은 초안이 아니다.
 */
export function formHasDraft(form: AutomationFormState): boolean {
  return (
    form.editingRuleId !== null
    || form.priority !== "0"
    || (form.textMode === "ai" && Boolean(form.handoffChoice))
    || [form.text, form.goal, form.name, form.phrase, form.stopPhrase, ...form.steps]
      .some((value) => value.trim() !== "")
  );
}

/** "값 + 단위"를 ms로. 숫자가 아니면 NaN(검증이 간격 오류로 잡는다). */
function durationMs(value: string, unit: DurationUnit): number {
  const trimmed = value.trim();
  if (trimmed === "") return Number.NaN;
  const n = Number(trimmed);
  return Number.isFinite(n) ? Math.round(n * UNIT_MS[unit]) : Number.NaN;
}

/** 폼 → 계약의 규칙 정의("한 번" 말고). 문구·이름의 앞뒤 공백은 보이지 않으므로 걷는다. */
export function specFromForm(form: AutomationFormState): AutomationSpec {
  let trigger: AutomationTrigger;
  if (form.trigger === "manual_context") {
    trigger = { kind: "manual_context" };
  } else if (form.trigger === "every") {
    trigger = { kind: "every", interval_ms: durationMs(form.everyValue, form.everyUnit) };
  } else if (form.trigger === "idle") {
    trigger = { kind: "idle", quiet_ms: durationMs(form.idleValue, form.idleUnit) };
  } else if (form.trigger === "agent_done") {
    trigger = { kind: "agent_done" };
  } else {
    trigger = { kind: "output", phrase: form.phrase.trim() };
  }
  const maxFires = form.maxFires.trim();
  const stallLimit = form.stallLimit.trim();
  const endAt = form.endAt.trim();
  // 현지 시각 입력은 서머타임 중복 시각과 밀리초를 구분하지 못한다.
  // 종료 시각을 그대로 둔 편집은 저장된 시점을 유지한다.
  const savedEnd = form.endAtMs ?? form.editBase?.end_at_ms;
  const endAtMs = endAt === "" ? null
    : savedEnd != null && toLocalInputValue(savedEnd) === endAt ? savedEnd
    : fromLocalInputValue(endAt);
  const stopPhrase = form.stopPhrase.trim();
  const steps = form.textMode === "steps" ? form.steps.filter((step) => step.trim() !== "") : null;
  const continuous = form.textMode === "ai" && form.continuous;
  const full = form.fullAccess && trigger.kind !== "manual_context";
  const submit = form.submit || full;
  const writer = form.textMode === "ai" ? {
    goal: form.goal,
    ...(continuous ? { continuous: true } : {}),
    ...(submit && trigger.kind !== "manual_context" ? commitOptions(full, form.suggestCommits) : {}),
  } : null;
  const priority = Number(form.priority.trim());
  // AI가 쓴 글이 맨 셸에 닿으면 그대로 셸 명령이 된다 — "모든 터미널"을 겨눈 AI 규칙은 사람이 먼저 본다.
  const aiOnAnyTerminal = writer !== null && form.agentMode === "any";
  const spec: AutomationSpec = {
    name: form.name.trim(),
    ...(form.priority.trim() !== "" && priority !== 0 ? { priority } : {}),
    target: form.targetKind === "all" ? { kind: "all" } : { kind: "sessions", session_ids: [...form.sessionIds] },
    agents: form.agentMode === "any" ? null : form.agentMode === "anyAi" ? [] : [...form.agents],
    trigger,
    text: steps === null && writer === null ? form.text : "",
    steps,
    writer,
    protected: form.trigger === "manual_context" || form.protected || aiOnAnyTerminal,
    // manual context는 사람이 지시를 넣는 방식이라 데몬이 FULL ACCESS와의 조합을 거절한다 — 보내지 않는다.
    submit,
    stop_phrase: stopPhrase === "" ? null : stopPhrase,
    max_fires: continuous || maxFires === "" ? null : Number(maxFires),
    stall_limit: stallLimit === "" ? null : Number(stallLimit),
    end_at_ms: endAtMs,
    pause_on_user_input: form.pauseOnUserInput,
    resume_after_input_ms: Number(form.resumeAfterInput),
  };
  // "전송 전 검토"(manual context)는 사람이 지시를 넣는 규칙이라 데몬이 FULL ACCESS와의 조합을 거절한다.
  return form.trigger === "manual_context" ? spec : withFullAccess(spec, form.fullAccess);
}

/** PTY 쓰기(inject.rs)가 거절하는 문자 — CR/LF을 제외한 ASCII 제어 문자(탭·Ctrl 조합·DEL). */
function hasTerminalControl(text: string): boolean {
  for (const char of text) {
    const code = char.charCodeAt(0);
    if ((code < 0x20 && char !== "\r" && char !== "\n") || code === 0x7f) return true;
  }
  return false;
}

/** 규칙 폼의 첫 문제(i18n 키). */
export function ruleFormError(form: AutomationFormState, nowMs: number = Date.now()): string | null {
  const priority = form.priority.trim();
  if (priority !== "" && !Number.isSafeInteger(Number(priority))) return "automation.error.priority";
  if (form.agentMode === "only" && form.agents.length === 0) return "automation.error.agents";
  const spec = specFromForm(form);
  const error = automationSpecError(spec);
  if (error) return error;
  // 저장 검사(길이·NUL)는 통과하지만 데몬은 보내는 때에만 이 문자들을 거절한다 — 그대로 저장하면 규칙이 매회 실패한다.
  // shortcut: 문구는 예약용 키("예약할 텍스트")를 그대로 쓴다, 규칙용 문구 키를 넣을 수 있으면 바꾼다.
  if (hasTerminalControl(spec.text) || spec.steps?.some(hasTerminalControl)) return "automation.error.onceControl";
  if (spec.end_at_ms != null && spec.end_at_ms <= nowMs) return "automation.error.endPast";
  return null;
}

/** `nowMs` 뒤에 처음 오는 로컬 `hour`시 정각(끝낼 시각 바로 고르기 — "아침 7시"). */
export function nextLocalHour(nowMs: number, hour: number): number {
  const at = new Date(nowMs);
  at.setHours(hour, 0, 0, 0);
  if (at.getTime() <= nowMs) at.setDate(at.getDate() + 1);
  return at.getTime();
}

/** "한 번(시각)" 예약 요청 — 고른 터미널마다 하나. */
export interface OncePlan {
  sessionIds: string[];
  command: string;
  fireAtMs: number;
}

/** 시계가 뒤로 돌아간 뒤 직접 입력한 시각은 현재 오프셋의 미래 시점으로 고정한다. */
export function repeatedLocalTime(value: string, now = Date.now()): number | undefined {
  const first = fromLocalInputValue(value);
  if (!Number.isFinite(first) || first > now) return undefined;
  const offsetChange = new Date(now).getTimezoneOffset() - new Date(first).getTimezoneOffset();
  const later = first + offsetChange * 60_000;
  return later > now && toLocalInputValue(later) === toLocalInputValue(first) ? later : undefined;
}

export function endPreset(ms: number) {
  const endAtMs = Math.ceil(ms / 1000) * 1000;
  return { endAt: toLocalInputValue(endAtMs), endAtMs };
}

export function oncePreset(ms: number) {
  const onceAtMs = Math.ceil(ms / 1000) * 1000;
  return { onceAt: toLocalInputValue(onceAtMs), onceAtMs };
}

export function onceFireTime(form: AutomationFormState): number {
  return form.onceAtMs !== undefined && toLocalInputValue(form.onceAtMs) === form.onceAt
    ? form.onceAtMs : fromLocalInputValue(form.onceAt);
}

/** 예약 폼 → 요청(또는 첫 문제의 i18n 키). "모든 터미널"은 지금 열린 터미널 전부다. */
export function oncePlan(
  form: AutomationFormState,
  live: readonly LiveTerminal[],
  nowMs: number,
): OncePlan | { error: string } {
  const liveIds = new Set(live.map((terminal) => terminal.sessionId));
  const sessionIds =
    form.targetKind === "all" ? [...liveIds] : [...new Set(form.sessionIds)].filter((id) => liveIds.has(id));
  if (sessionIds.length === 0) return { error: "automation.error.targets" };
  if (form.text.trim() === "") return { error: "automation.error.onceText" };
  if (utf8ByteLength(form.text) > COMMAND_MAX_BYTES || form.text.includes("\0")) {
    return { error: "automation.error.text" };
  }
  // 예약 실행의 PTY 쓰기(inject.rs)는 CR/LF를 제외한 ASCII 제어 문자를 거절한다.
  // 저장 뒤 실행 시각에 실패하는 대신 사용자가 예약하기 전에 고칠 수 있게 한다.
  if (hasTerminalControl(form.text)) return { error: "automation.error.onceControl" };
  const fireAtMs = onceFireTime(form);
  if (!Number.isFinite(fireAtMs) || fireAtMs <= nowMs) return { error: "automation.error.past" };
  if (fireAtMs - nowMs > MAX_HORIZON_MS) return { error: "schedule.error.tooFar" };
  return { sessionIds, command: form.text, fireAtMs };
}

/** 탭별로 묶은 대상 목록(고르기 화면). */
export function groupByTab(visible: readonly LiveTerminal[], live = visible): { tabId: string; tabName: string; items: LiveTerminal[] }[] {
  // 검색으로 다른 탭이 숨겨져도 같은 탭의 선택 단추는 같은 번호로 읽힌다.
  const names = numberDuplicateLabels(new Map(live.map(({ tabId, tabName }) => [tabId, tabName])));
  const groups: { tabId: string; tabName: string; items: LiveTerminal[] }[] = [];
  for (const terminal of visible) {
    const last = groups[groups.length - 1];
    if (last && last.tabId === terminal.tabId) last.items.push(terminal);
    else groups.push({ tabId: terminal.tabId, tabName: names.get(terminal.tabId) ?? terminal.tabName, items: [terminal] });
  }
  return groups;
}

/**
 * 목록(규칙 카드·예약·기록)에서 터미널을 부를 이름. 제목이 하나뿐이면 제목만, 다른 탭과 겹치면
 * 탭 이름을 앞에 붙이고, 같은 탭 안에서도 겹치면 배치 순번(#1, #2…)을 붙인다 — 열 개 pane이
 * 모두 "claude"여도 어느 터미널인지 읽힌다.
 */
export function terminalLabels(live: readonly LiveTerminal[]): Map<string, string> {
  const byTitle = new Map<string, LiveTerminal[]>();
  for (const terminal of live) {
    // 화면과 접근성 이름에서 하나로 표시되는 공백은 중복 판정에서도 합친다.
    const title = terminal.title.trim().replace(/\s+/g, " ");
    const group = byTitle.get(title);
    if (group) group.push(terminal);
    else byTitle.set(title, [terminal]);
  }
  const labels = new Map<string, string>();
  for (const [title, group] of byTitle) {
    if (group.length === 1) {
      labels.set(group[0].sessionId, title);
      continue;
    }
    // 번호는 탭이 아니라 "탭 이름 · 제목"마다 센다 — 이름이 같은 두 탭(같은 프로젝트를 두 번 연 탭)의 터미널이 같은 이름이 됐다.
    const perBase = new Map<string, number>();
    const baseOf = (terminal: LiveTerminal): string => `${terminal.tabName} · ${title}`;
    for (const terminal of group) perBase.set(baseOf(terminal), (perBase.get(baseOf(terminal)) ?? 0) + 1);
    const seen = new Map<string, number>();
    for (const terminal of group) {
      const base = baseOf(terminal);
      if ((perBase.get(base) ?? 0) < 2) {
        labels.set(terminal.sessionId, base);
        continue;
      }
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      labels.set(terminal.sessionId, `${base} #${n}`);
    }
  }
  return numberDuplicateLabels(labels);
}
