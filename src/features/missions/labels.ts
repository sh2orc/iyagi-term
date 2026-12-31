/**
 * mission 상태 → 사람 문구/아이콘 매핑(05-ui §5 상태표).
 *
 * 색 이외의 수단(아이콘 글리프 + 텍스트)으로 상태를 항상 표시한다.
 * 문구는 i18n 키를 반환하고 호출부가 t()로 바꾼다 — 이 파일 자체는
 * 순수 함수로 둬서 node 시험이 렌더 없이 계약을 검사할 수 있게 한다.
 */

import type { MessageDelivery } from "../../generated/MessageDelivery";
import type { Mission } from "../../generated/Mission";
import type { MissionState } from "../../generated/MissionState";
import type { Phase } from "../../generated/Phase";
import type { RuntimeKind } from "../../generated/RuntimeKind";
import type { Run } from "../../generated/Run";
import type { RunState } from "../../generated/RunState";
import type { TaskState } from "../../generated/TaskState";
import type { Task } from "../../generated/Task";
import { automaticWaitKey, waitsForDependency, type EditWait } from "./orchestrationLanes";
import type { VerificationStatus } from "../../generated/VerificationStatus";
import type { InputIntegrity } from "../../generated/InputIntegrity";
import type { DecisionOption } from "../../generated/DecisionOption";
import type { FindingSeverity } from "../../generated/FindingSeverity";
import type { Role } from "../../generated/Role";
import type { MessageParams } from "../../i18n";
import { LIVE_RUN_STATES } from "./selectors";
import type { TeamFilter } from "./uiStore";
import type { OfficeBinding } from "./officeAssignment";
import { otherLlm } from "./llmNames";

export const runtimeNames: Record<RuntimeKind, string> = {
  codex: "Codex", claude: "Claude Code", opencode: "OpenCode", gemini: "Gemini CLI", kimi: "Kimi", fake: "Fake",
};

// 검색어와 표시 문자열은 호출부에서 정규화한다. high로 xhigh 연결을 선택하지 않는다.
export function matchesModelTerm(fields: string, term: string) {
  return term === "high" ? /\bhigh\b/.test(fields) : fields.includes(term);
}

// "Effort low" refers to a level, even when a connection is called "Workflow".
// Keep partial queries searchable and accept additional levels reported by a CLI.
export function explicitEffort(terms: readonly string[], isLevel: (term: string) => boolean) {
  return terms.find((term, index) => terms[index - 1] === "effort" &&
    (/^(low|medium|high|xhigh|max|auto|minimal|none|ultra|persistent)$/.test(term) || isLevel(term)));
}

// Only path-like terms search assigned scopes. A folder named "high" must
// not turn an effort search into a match. Never treat a sibling as a child.
export function matchingTaskPath(paths: readonly string[] | undefined, word: string, wait?: EditWait) {
  if (!/[./\\]/.test(word)) return;
  const query = word.replaceAll("\\", "/").replace(/^\.\//, "");
  if (!query || query.split("/").includes("..")) return;
  // Prefer a matching filename over a containing directory, even when the
  // task was assigned just that directory and only its peer named the file.
  let folder: string | undefined;
  const matches = (path: string) => {
    const scope = path.normalize("NFC").toLowerCase();
    if (scope.endsWith("/") && query.startsWith(scope)) folder ??= path;
    return scope.includes(query);
  };
  if (wait) {
    for (const entry of wait) {
      const shared = entry.paths.find(matches);
      if (shared) return shared;
    }
  }
  return paths?.find(matches) ?? folder;
}

export function previewEditPaths(paths: readonly string[], words: readonly string[]) {
  if (paths.length < 2) return paths;
  for (const word of words) {
    const match = matchingTaskPath(paths, word);
    if (match) return match === paths[0] ? paths : [match, ...paths.filter(path => path !== match)];
  }
  return paths;
}

export function matchesTaskWords(ordinal: number, words: string[], fields: string, paths?: readonly string[], wait?: EditWait) {
  return words.every(word => /^#\d+$/.test(word)
    ? ordinal + 1 === Number(word.slice(1)) : matchesModelTerm(fields, word) || !!matchingTaskPath(paths, word, wait));
}

// 같은 제목의 작업도 관제와 오피스에서 동일한 작업 번호로 구분한다.
export function taskDisplayNames(tasks: readonly Task[], format: (task: Task) => string = task => task.title) {
  const labels = new Map<string, string>();
  const reserved = new Set<string>(), repeated = new Set<string>();
  for (const task of tasks) {
    const name = format(task);
    if (reserved.has(name)) repeated.add(name);
    reserved.add(name);
    labels.set(task.id, name);
  }
  for (const task of tasks) {
    const name = labels.get(task.id)!;
    if (!repeated.has(name)) continue;
    const number = "#" + (task.ordinal + 1);
    let suffix = number;
    while (reserved.has(name + " · " + suffix)) suffix = "(" + suffix + ")";
    const label = name + " · " + suffix;
    labels.set(task.id, label);
    reserved.add(label);
  }
  return labels;
}

/** The LLM a connection runs, as people name it: GLM and MiniMax, not the Claude Code that launches them. */
export function llmName(binding: Pick<OfficeBinding, "runtime" | "provider_id">): string {
  return otherLlm(binding.runtime, binding.provider_id) ?? runtimeNames[binding.runtime];
}

/** Under a "CLI" label and in the CLI search: the CLI, with the LLM it launches when that is not its own. */
export function cliName(binding: Pick<OfficeBinding, "runtime" | "provider_id">): string {
  const other = otherLlm(binding.runtime, binding.provider_id);
  return runtimeNames[binding.runtime] + (other ? ` (${other})` : "");
}

export function modelText(binding?: OfficeBinding | null, model: string | null | undefined = binding?.model_id) {
  return [binding && llmName(binding), model, binding?.effort && "Effort " + binding.effort]
    .filter(Boolean).join(" · ");
}

// 저장된 다음 배정에서만 기본 강도를 표시한다. 과거 실행에 기록이 없으면 추정하지 않는다.
export function nextModelText(t: LabelTranslate, binding?: OfficeBinding | null, previousProvider?: string) {
  if (!binding) return t("missions.office.modelUnknown");
  const provider = previousProvider && previousProvider !== binding.provider_id ? binding.provider_id : null;
  return [modelText(binding), !binding.effort && "Effort " + t("missions.settings.effortDefault"), provider]
    .filter(Boolean).join(" · ");
}

// An earlier attempt keeps its own runtime, model and effort even after reassignment.
export function runModelText(run: Run) {
  return modelText(run.binding_snapshot, run.observed_model?.trim() || run.requested_model?.trim() || undefined);
}

type NamedBinding = OfficeBinding & { label: string };

/** Keep named connections distinct without repeating an auto-generated CLI or model. */
export function bindingLabel(binding: NamedBinding) {
  const label = binding.label.trim();
  const runtime = runtimeNames[binding.runtime];
  const parts = label.split(" · ");
  return [parts[0] === runtime ? "" : runtime, label, parts.at(-1) === binding.model_id ? "" : binding.model_id,
    binding.effort && "Effort " + binding.effort]
    .filter(Boolean).join(" · ");
}

// Keep the same suffix across role, backup and transfer lists. Only compare the
// displayed names, never use credentials, paths or endpoints to tell them apart.
export function distinctBindingNames(bindings: readonly NamedBinding[]) {
  const ids = missionTitleIds(bindings.map(binding => ({ id: binding.id, title: bindingLabel(binding) })), "");
  return (binding: NamedBinding, label = bindingLabel(binding)) => {
    const suffix = ids.get(binding.id);
    return suffix ? label + " · " + suffix : label;
  };
}

export function repeatedMissionTitles(missions: readonly Pick<Mission, "title">[], fallback: string) {
  const seen = new Set<string>();
  const repeated = new Set<string>();
  for (const mission of missions) {
    const title = mission.title || fallback;
    if (seen.has(title)) repeated.add(title);
    seen.add(title);
  }
  return repeated;
}

/** 같은 영역에 표시되는 동명 작업만 구분한다. 끝 여섯 자리도 겹치면 해당 작업들은 전체 ID를 쓴다. */
export function missionTitleIds(missions: readonly Pick<Mission, "id" | "title">[], fallback: string) {
  const labels = new Map<string, string>();
  if (missions.length < 2) return labels;
  const repeated = repeatedMissionTitles(missions, fallback);
  if (!repeated.size) return labels;
  const owners = new Map<string, string>();
  for (const { title, id } of missions) {
    if (!repeated.has(title || fallback)) continue;
    const suffix = id.slice(-6);
    const key = `${title || fallback} · ${suffix}`;
    const first = owners.get(key);
    if (first === undefined) {
      owners.set(key, id);
      labels.set(id, suffix);
    } else {
      labels.set(first, first);
      labels.set(id, id);
    }
  }
  return labels;
}

export function primaryCliNames(mission: Pick<Mission, "role_bindings">, cliByBinding: ReadonlyMap<string, string> | null): string {
  if (!cliByBinding) return "";
  return [...new Set(mission.role_bindings
    .flatMap(binding => [binding.primary_binding_id, ...(binding.pool_binding_ids ?? [])]).map(id => cliByBinding.get(id)).filter(Boolean))].join(", ");
}

export function runCliNames(runs: readonly Run[], liveCount: number): string {
  const names = new Set<string>();
  for (const run of runs) {
    if (liveCount && !LIVE_RUN_STATES.includes(run.state)) continue;
    if (run.binding_snapshot) names.add(cliName(run.binding_snapshot));
  }
  return [...names].join(", ");
}

export interface TaskStatusDisplay {
  /** 할 일 또는 실행 상태의 i18n 키. */
  labelKey: `missions.taskStatus.${Exclude<TaskState, "awaiting_input" | "awaiting_review"> | "awaitingInput" | "awaitingReview" | "starting"}`
    | "missions.runState.stopping" | "missions.blocked.awaitingDependency" | "missions.requiredRepair.assigned"
    | "missions.requiredRepair.applyPending"
    | NonNullable<ReturnType<typeof automaticWaitKey>>;
  /** 색 외 수단용 글리프(아이콘 역할). */
  glyph: string;
}

/** Task 상태 → 표시(05 §5 표). running은 Run 상태와 조합해 별도 키를 쓴다. */
export function taskStatusDisplay(task: TaskState | Task, liveRunState: RunState | null, approvalPending = false): TaskStatusDisplay {
  const automatic = typeof task !== "string" && automaticWaitKey(task);
  if (automatic) return { labelKey: automatic, glyph: "◷" };
  if (typeof task !== "string" && waitsForDependency(task)) {
    return { labelKey: "missions.blocked.awaitingDependency", glyph: "◷" };
  }
  const state = typeof task === "string" ? task : task.state;
  // 중단 요청이 수락되면 실행이 종료되기 전에 할 일부터 cancelled가 된다.
  if ((state === "running" || state === "cancelled") && liveRunState === "stopping") {
    return { labelKey: RUN_STATE_KEYS.stopping, glyph: "◼" };
  }
  if (state === "running" && liveRunState !== null) {
    if (liveRunState === "awaiting_input" || (liveRunState === "running" && approvalPending)) {
      return { labelKey: "missions.taskStatus.awaitingInput", glyph: "?" };
    }
    if (liveRunState === "prepared" || liveRunState === "starting") {
      return { labelKey: "missions.taskStatus.starting", glyph: "◔" };
    }
    return { labelKey: "missions.taskStatus.running", glyph: "▶" };
  }
  switch (state) {
    case "planned":
      // 선행 작업이 없으면 기다리는 것은 실행 자리뿐이다. 데몬은 시작 전까지 planned로 둔다.
      // shortcut: 선행 작업이 모두 끝난 planned는 아직 "선행 할 일 대기"로 보인다, 호출부가 선행 상태를 넘길 수 있게 되면 넓힌다.
      if (typeof task !== "string" && task.depends_on.length === 0) return { labelKey: "missions.taskStatus.ready", glyph: "…" };
      return { labelKey: "missions.taskStatus.planned", glyph: "◷" };
    case "ready":
      return { labelKey: "missions.taskStatus.ready", glyph: "…" };
    case "running":
      return { labelKey: "missions.taskStatus.running", glyph: "▶" };
    case "awaiting_input":
      return { labelKey: "missions.taskStatus.awaitingInput", glyph: "?" };
    case "awaiting_review":
      return { labelKey: "missions.taskStatus.awaitingReview", glyph: "◸" };
    case "blocked":
      return { labelKey: "missions.taskStatus.blocked", glyph: "⊘" };
    case "succeeded":
      return { labelKey: "missions.taskStatus.succeeded", glyph: "✓" };
    case "failed":
      return { labelKey: "missions.taskStatus.failed", glyph: "✗" };
    case "cancelled":
      return { labelKey: "missions.taskStatus.cancelled", glyph: "—" };
    case "superseded":
      return { labelKey: "missions.taskStatus.superseded", glyph: "↘" };
  }
}

/** 필터 매칭(05 §5: 전체/실행 중/응답 필요/대기/완료). */
export function taskMatchesFilter(state: TaskState, filter: TeamFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return state === "running";
    case "awaiting":
      return state === "awaiting_input";
    case "waiting":
      return state === "planned" || state === "ready" || state === "blocked" || state === "awaiting_review";
    case "done":
      return state === "succeeded";
  }
}

/** Mission 상태 → 표시 문구 키. */
export function missionStateLabelKey(state: MissionState): string {
  switch (state) {
    case "draft":
      return "missions.missionState.draft";
    case "running":
      return "missions.missionState.running";
    case "pausing":
      return "missions.missionState.pausing";
    case "paused":
      return "missions.missionState.paused";
    case "stopping":
      return "missions.missionState.stopping";
    case "completed":
      return "missions.missionState.completed";
    case "failed":
      return "missions.missionState.failed";
    case "cancelled":
      return "missions.missionState.cancelled";
  }
}

/** 빠른 모드에서 엔진이 잠시 거치는 reviewing은 리뷰어가 실행 중인 단계가 아니다. */
export function activePhaseLabelKey(mission: Mission): string | null {
  if (mission.state !== "running" || (mission.phase === "reviewing" && !mission.policy.require_independent_review)) return null;
  return phaseLabelKey(mission.phase);
}

/** 결정·결과 확인 표시 뒤에 붙이는 작업 상태. 멈춘 작업은 답한 뒤에도 재개해야 이어진다. */
export function withHeldState(t: LabelTranslate, label: string, { state }: Mission): string {
  return state === "paused" || state === "pausing" || state === "stopping" ? `${label} · ${t(missionStateLabelKey(state))}` : label;
}

/** Mission phase → 표시 문구 키(05 §1 헤더). */
export function phaseLabelKey(phase: Phase): string {
  switch (phase) {
    case "planning":
      return "missions.phase.planning";
    case "implementing":
      return "missions.phase.implementing";
    case "integrating":
      return "missions.phase.integrating";
    case "validating":
      return "missions.phase.validating";
    case "reviewing":
      return "missions.phase.reviewing";
    case "awaiting_acceptance":
      return "missions.phase.awaitingAcceptance";
    case "done":
      return "missions.phase.done";
  }
}

/** 메시지 전달 상태 → 정직한 문구 키(05 §4: queued ≠ delivered). */
export function deliveryLabelKey(delivery: MessageDelivery): string {
  switch (delivery) {
    case "queued":
      return "missions.delivery.queued";
    case "delivered":
      return "missions.delivery.delivered";
    case "rejected":
      return "missions.delivery.rejected";
    case "unknown":
      return "missions.delivery.unknown";
  }
}

/** 검증 상태 문구 키. */
export function verificationStatusLabelKey(status: VerificationStatus): string {
  switch (status) {
    case "passed":
      return "missions.verification.passed";
    case "failed":
      return "missions.verification.failed";
    case "cancelled":
      return "missions.verification.cancelled";
    case "unknown":
      return "missions.verification.unknown";
  }
}

/**
 * 입력 무결성 문구 키(05 §9: observed는 보장이 아니라 관찰).
 * 무결성 수준만 말한다 — 검증 결과(통과/실패)는 verificationStatusLabelKey로 따로 붙인다.
 * 실패한 검증 옆에도 놓일 수 있으므로 "통과 · " 같은 결과 접두어를 넣지 않는다.
 */
export function inputIntegrityLabelKey(integrity: InputIntegrity): string {
  switch (integrity) {
    case "enforced":
      return "missions.integrity.enforced";
    case "observed":
      return "missions.integrity.observed";
    case "unknown":
      return "missions.integrity.unknown";
  }
}

// ---------------------------------------------------------------- 사람 문구(t 주입)
//
// 아래 함수는 문구 자체를 돌려준다(t 주입) — 원문 enum/slug를 화면에 노출하지
// 않기 위한 공용 매핑이다. 모르는 값은 원문 대신 안전한 일반 문구로 떨어진다.

/** labels 함수가 받는 번역 함수(useI18n().t 또는 전역 t). */
export type LabelTranslate = (key: string, params?: MessageParams) => string;

const ROLE_KEYS: Record<Role, string> = {
  lead: "missions.role.lead",
  researcher: "missions.role.researcher",
  architect: "missions.role.architect",
  builder: "missions.role.builder",
  test_author: "missions.role.testAuthor",
  reviewer: "missions.role.reviewer",
  specialist: "missions.role.specialist",
  diagnostician: "missions.role.diagnostician",
  integrator: "missions.role.integrator",
  documenter: "missions.role.documenter",
};

export function instructionDeliveryKey(mission: Mission, run: Run | null | undefined, questionKind?: string, waiting = false) {
  if (questionKind) return questionKind === "approval" ? "missions.talk.separateApproval" : "missions.talk.separateAnswer";
  if (mission.state !== "running") return "missions.team.pausedReady";
  const steer = run?.binding_snapshot?.capabilities?.steer?.supported;
  if (steer && run?.dispatch_state === "acknowledged" && (run.state === "running" || run.state === "awaiting_input")) {
    return "missions.talk.now";
  }
  return waiting || steer === false ? "missions.talk.next" : "missions.talk.delivery";
}

// Only describe confirmed delivery modes. A missing capability or a pending
// dispatch is not evidence that this run can accept an instruction now.
export function instructionTimingKey(mission: Mission, run: Run | null) {
  if (run?.state !== "running") return;
  const timing = instructionDeliveryKey(mission, run);
  if (timing === "missions.talk.now") return "missions.talk.liveInput";
  if (timing === "missions.talk.next") return "missions.talk.queuedInput";
}

/** 역할 → 사람 문구. null(자동 단계)은 "자동". */
export function roleLabel(t: LabelTranslate, role: Role | string | null | undefined): string {
  if (role === null || role === undefined) return t("missions.role.automatic");
  const key = (ROLE_KEYS as Record<string, string>)[role];
  return key ? t(key) : role;
}

const RUN_STATE_KEYS = {
  prepared: "missions.runState.prepared",
  starting: "missions.runState.starting",
  running: "missions.runState.running",
  awaiting_input: "missions.runState.awaitingInput",
  stopping: "missions.runState.stopping",
  succeeded: "missions.runState.succeeded",
  failed: "missions.runState.failed",
  cancelled: "missions.runState.cancelled",
  interrupted: "missions.runState.interrupted",
  unknown: "missions.runState.unknown",
} as const satisfies Record<RunState, string>;

/** 실행 상태 → 사람 문구. */
export function runStateLabel(t: LabelTranslate, state: RunState | string): string {
  const key = (RUN_STATE_KEYS as Record<string, string>)[state];
  return key ? t(key) : t("missions.runState.unknown");
}

export function attemptInternalLabel(t: LabelTranslate, run: Run): string {
  const reason = t("missions.detail.attemptInternal");
  return run.dispatch_state === "unsent" && run.binding_snapshot
    ? reason + " · " + t("missions.notice.cliNotSent") : reason;
}

const SEVERITY_KEYS: Record<FindingSeverity, string> = {
  blocking: "missions.severity.blocking",
  major: "missions.severity.major",
  minor: "missions.severity.minor",
  note: "missions.severity.note",
};

/** 리뷰 지적 심각도 → 차단/주요/보통/참고. */
export function severityLabel(t: LabelTranslate, severity: FindingSeverity | string): string {
  const key = (SEVERITY_KEYS as Record<string, string>)[severity];
  return key ? t(key) : t("missions.severity.note");
}

const BLOCKED_KEYS: Record<string, string> = {
  dependency_failed: "missions.blocked.dependencyFailed",
  awaiting_dependency: "missions.blocked.awaitingDependency",
  outcome_unknown: "missions.blocked.outcomeUnknown",
  outcome_unknown_ended: "missions.blocked.outcomeUnknownEnded",
  recovery_held: "missions.blocked.recoveryHeld",
  integration_conflict: "missions.blocked.integrationConflict",
  active_time_limit: "missions.blocked.activeTimeLimit",
  automatic_start_limit: "missions.blocked.automaticStartLimit",
  attempt_limit: "missions.blocked.attemptLimit",
  cost_limit: "missions.blocked.costLimit",
  cost_unknown: "missions.blocked.costUnknown",
  provider_rate_limited: "missions.blocked.providerRateLimited",
  transient_retry: "missions.blocked.transientRetry",
  cli_exit_retry: "missions.blocked.exitRetry",
  plan_format_repair: "missions.blocked.planFormatRepair",
  "provider_blocked:implementation_dead_end": "missions.blocked.technical",
  "provider_blocked:task_split": "missions.blocked.split",
  binding_missing: "missions.blocked.bindingMissing",
  binding_unavailable: "missions.blocked.bindingUnavailable",
  binding_changed: "missions.blocked.bindingChanged",
  // 저장된 연결의 resource_policy가 범위 밖(디스패치) — capability_ 접두사 문장보다 먼저 본다.
  capability_resource_policy: "missions.blocked.resourcePolicy",
  // 실행 실패 code가 그대로 blocked_code로 남는 경우(SCREAMING_SNAKE로 정규화).
  AUTH_REQUIRED: "missions.blocked.authRequired",
  MODEL_UNAVAILABLE: "missions.blocked.modelUnavailable",
  CAPABILITY_UNSUPPORTED: "missions.blocked.capability",
  PROVIDER_RATE_LIMITED: "missions.blocked.providerRateLimited",
  PROVIDER_UNAVAILABLE: "missions.blocked.providerUnavailable",
  OUTCOME_UNKNOWN: "missions.blocked.outcomeUnknown",
};

/** 데몬이 Rust Debug 형식(`AuthRequired`, `Some(AuthRequired)`)으로 남긴 code를 wire 형식으로. */
export function normalizeDebugCode(code: string): string {
  const inner = /^Some\((.+)\)$/.exec(code)?.[1] ?? code;
  if (!/^[A-Z][A-Za-z]+$/.test(inner)) return inner;
  return inner.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

/** Task.blocked_code → 짧은 이유. 모르면 "진행 불가". */
export function blockedReasonLabel(t: LabelTranslate, code: string | null | undefined,
  fallback: "missions.blocked.unknown" | "missions.taskStatus.failed" = "missions.blocked.unknown"): string {
  if (!code) return t(fallback);
  const direct = Object.hasOwn(BLOCKED_KEYS, code) ? BLOCKED_KEYS[code] : undefined;
  if (direct) return t(direct);
  if (code.startsWith("capability_")) return t("missions.blocked.capability");
  if (code.startsWith("cost_")) return t("missions.blocked.cost");
  if (code.startsWith("provider_blocked:")) return t("missions.blocked.providerBlocked");
  const normalizedCode = normalizeDebugCode(code);
  const normalized = Object.hasOwn(BLOCKED_KEYS, normalizedCode) ? BLOCKED_KEYS[normalizedCode] : undefined;
  return normalized ? t(normalized) : t(fallback);
}

export function failureAttemptLabel(t: LabelTranslate, run: Run): string {
  const reason = run.failure_code === "INTERNAL" ? attemptInternalLabel(t, run)
    : blockedReasonLabel(t, run.failure_code, "missions.taskStatus.failed");
  return t("missions.team.attempt", { n: run.attempt }) + " · " + reason;
}

/** Buttons beside the status already explain how to recover. */
export function compactBlockedReason(t: LabelTranslate, code: string | null): string {
  if (code === "binding_changed") return t("missions.team.changed");
  if (code === "binding_unavailable") return t("missions.team.unavailable");
  return blockedReasonLabel(t, code);
}

/** 결정 선택지 id → i18n 키(데몬 slug 전체). */
const DECISION_OPTION_KEYS: Record<string, string> = {
  apply: "missions.decision.option.apply",
  revise: "missions.decision.option.revise",
  accept: "missions.decision.option.accept",
  decline: "missions.decision.option.decline",
  resume_unsent: "missions.decision.option.resumeUnsent",
  stop_mission: "missions.decision.option.stopMission",
  retry_with_instruction: "missions.decision.option.retryWithInstruction",
  change_model: "missions.decision.option.changeModel",
  replan: "missions.decision.option.replan",
  adjust_limits: "missions.decision.option.adjustLimits",
  retry_failed_task: "missions.decision.retryFailedTask",
  stop_failed_mission: "missions.decision.stopFailedMission",
  retry_reconciled_task: "missions.recovery.retry",
  stop_reconciled_mission: "missions.recovery.stop",
  resolve_and_reintegrate: "missions.integration.resolve",
  exclude_candidate: "missions.integration.exclude",
  stop_review_repair: "missions.requiredRepair.stopReview",
  stop_cost_mission: "missions.cost.stop",
};

/** 선택지 id를 알면 사람 문구, 모르면 데몬/모델이 준 label. */
export function decisionOptionLabel(t: LabelTranslate, option: DecisionOption, kind?: string | null): string {
  if (kind === "product" || !Object.hasOwn(DECISION_OPTION_KEYS, option.id)) return option.label;
  return t(DECISION_OPTION_KEYS[option.id]);
}

/** 선택지를 누르면 생기는 일(1줄). 모르는 선택지는 일반 문구. */
export function decisionOptionEffect(t: LabelTranslate, option: DecisionOption, kind?: string | null): string {
  return kind !== "product" && Object.hasOwn(DECISION_OPTION_KEYS, option.id)
    ? t(`missions.decision.effect.${option.id}`)
    : t("missions.decision.effect.default");
}

/** 검증 결과와 분리한 입력 무결성 문구 키(결과 "통과"와 섞지 않는다). */
export function inputIntegrityNoteKey(integrity: InputIntegrity): string {
  switch (integrity) {
    case "enforced":
      return "missions.integrity.note.enforced";
    case "observed":
      return "missions.integrity.note.observed";
    case "unknown":
      return "missions.integrity.note.unknown";
  }
}
