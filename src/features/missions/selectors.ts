/**
 * missionStore selectors(05-ui §5 label 규칙).
 *
 * 모두 원시값(string/number)을 반환한다 — 객체를 새로 만들면 Object.is 비교가
 * 항상 실패해 모든 mission 탭이 매 store 갱신마다 다시 그려진다. 탭 배지는
 * 개수가 바뀔 때만 리렌더되어야 한다(U12와 같은 이유).
 */

import type { RunState } from "../../generated/RunState";
import type { Decision } from "../../generated/Decision";
import type { Finding } from "../../generated/Finding";
import type { Message } from "../../generated/Message";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { isInternalIntegration, waitingForQuota } from "./executionKind";
import { automaticWaitKey } from "./orchestrationLanes";
import type { Verification } from "../../generated/Verification";
import type { MissionStoreState } from "./store";

/** live Run(실행 N의 정의, 05 §5): prepared/starting/running/awaiting_input/stopping. */
export const LIVE_RUN_STATES: readonly RunState[] = [
  "prepared",
  "starting",
  "running",
  "awaiting_input",
  "stopping",
];

/** mission 제목 — snapshot을 뽑지 않았거나 사라진 mission이면 null. */
export function selectMissionTitle(state: MissionStoreState, missionId: string): string | null {
  return state.missions[missionId]?.title ?? null;
}

// 실행·메시지만 바뀔 때는 같은 작업 목록의 필터링과 정렬을 반복하지 않는다.
const tasksBySnapshot = new WeakMap<MissionStoreState["tasks"], Map<string, readonly Task[]>>();

/** plan ordinal 순서의 task 목록(05 §5: 새 task는 ordinal 위치에, 재정렬 금지). */
export function selectTaskList(state: Pick<MissionStoreState, "tasks">, missionId: string): readonly Task[] {
  let plans = tasksBySnapshot.get(state.tasks);
  if (!plans) {
    plans = new Map();
    tasksBySnapshot.set(state.tasks, plans);
  }
  const cached = plans.get(missionId);
  if (cached) return cached;
  const tasks = Object.values(state.tasks)
    .filter((task) => task.mission_id === missionId)
    .sort((a, b) => (a.ordinal !== b.ordinal ? a.ordinal - b.ordinal : a.id < b.id ? -1 : 1));
  plans.set(missionId, tasks);
  return tasks;
}

// 목록이 교체될 때만 다시 세고, 같은 스냅샷을 보는 탭들은 작업별 개수를 공유한다.
function countByMission<T extends { mission_id: string }>(matches: (item: T) => boolean) {
  const cache = new WeakMap<Record<string, T>, Map<string, number>>();
  return (items: Record<string, T>, missionId: string): number => {
    let counts = cache.get(items);
    if (!counts) {
      counts = new Map();
      for (const item of Object.values(items)) {
        if (!matches(item)) continue;
        counts.set(item.mission_id, (counts.get(item.mission_id) ?? 0) + 1);
      }
      cache.set(items, counts);
    }
    return counts.get(missionId) ?? 0;
  };
}

const liveRuns = countByMission<Run>(run => LIVE_RUN_STATES.includes(run.state));

/** `실행 N` — live Run 수(05 §5). */
export function selectLiveRunCount(state: Pick<MissionStoreState, "runs">, missionId: string): number {
  return liveRuns(state.runs, missionId);
}

/** 탭 배지도 배너에서 실제로 열 수 있는 요청만 센다. */
export function selectOpenDecisionCount(state: RequestState, missionId: string): number {
  return selectOpenDecisions(state, missionId).length;
}

const succeededTasks = countByMission<Task>(task => task.state === "succeeded");

/** `완료 N` — succeeded Task 수(05 §5: mission 최종 검증과 구분). */
export function selectSucceededTaskCount(state: MissionStoreState, missionId: string): number {
  return succeededTasks(state.tasks, missionId);
}

/** 목록 진입용: 저장된 mission 중 최신(생성 역순) 하나. */
export function selectFirstMission(state: MissionStoreState): Mission | null {
  const list = Object.values(state.missions);
  if (list.length === 0) return null;
  return list.reduce((newest, mission) =>
    mission.created_at > newest.created_at ? mission : newest,
  );
}

// 메시지 목록이 교체될 때까지 열어 본 대화의 필터링·정렬 결과를 재사용한다.
const messagesBySnapshot = new WeakMap<MissionStoreState["messages"], Map<string, readonly Message[]>>();

export function messageOrder(a: Message, b: Message): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

/** Lead 대화 메시지(생성 순). ISO-8601 UTC는 문자열 비교가 시각 순서와 같다. */
export function selectMissionMessages(state: MissionStoreState, missionId: string): readonly Message[] {
  let conversations = messagesBySnapshot.get(state.messages);
  if (!conversations) {
    conversations = new Map();
    messagesBySnapshot.set(state.messages, conversations);
  }
  const cached = conversations.get(missionId);
  if (cached) return cached;
  const messages = Object.values(state.messages)
    .filter((message) => message.mission_id === missionId)
    .sort(messageOrder);
  conversations.set(missionId, messages);
  return messages;
}

// 스토어는 실행 목록을 갱신할 때 새 객체를 만든다. 같은 목록을 보는 행과 모델 검색이 이력을 공유한다.
const historiesBySnapshot = new WeakMap<MissionStoreState["runs"], Map<string, Run[]>>();

function historiesByTask(runs: MissionStoreState["runs"]): Map<string, Run[]> {
  const cached = historiesBySnapshot.get(runs);
  if (cached) return cached;
  const histories = new Map<string, Run[]>();
  for (const run of Object.values(runs)) {
    const history = histories.get(run.task_id);
    if (history) history.push(run);
    else histories.set(run.task_id, [run]);
  }
  for (const history of histories.values()) {
    history.sort((a, b) => a.attempt - b.attempt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  }
  historiesBySnapshot.set(runs, histories);
  return histories;
}

/** task 하나의 실행들(attempt 정렬 — 이력 확장용). */
export function selectTaskRuns(state: MissionStoreState, taskId: string): Run[] {
  return historiesByTask(state.runs).get(taskId)?.slice() ?? [];
}

// Follow only the explicit, like-for-like repair chain. Parallel tasks can share the same
// role and binding, but their login failures do not explain this worker's question.
export function selectPriorAuthFailure(state: Pick<MissionStoreState, "runs" | "tasks">, task: Task, asking: Run): Run | null {
  if (asking.task_id !== task.id || asking.mission_id !== task.mission_id) return null;
  const histories = historiesByTask(state.runs);
  const seen = new Set<string>();
  let source: Task | undefined = task;
  while (source && !seen.has(source.id)) {
    seen.add(source.id);
    const runs = histories.get(source.id) ?? [];
    for (let i = runs.length - 1; i >= 0; i--) {
      const run = runs[i];
      if (run.mission_id !== task.mission_id || (source.id === task.id && run.attempt >= asking.attempt)) continue;
      if (run.state === "failed" && run.failure_code === "AUTH_REQUIRED") return run;
    }
    source = source.replacement_of ? state.tasks[source.replacement_of] : undefined;
    if (source && (source.mission_id !== task.mission_id || source.state !== "superseded" ||
      source.kind !== task.kind || source.role !== task.role)) break;
  }
  return null;
}

/** task의 대표 실행: active_run_id 우선, 없으면 최근 attempt. */
export function selectPrimaryRun(state: Pick<MissionStoreState, "runs">, task: Task): Run | null {
  if (task.active_run_id) {
    const active = state.runs[task.active_run_id];
    if (active) return active;
  }
  const history = historiesByTask(state.runs).get(task.id);
  return history ? history[history.length - 1] : null;
}

const repairCache = new WeakMap<readonly Task[], {
  runs: MissionStoreState["runs"] | null;
  owners: ReadonlyMap<string, Task>;
}>();

// A repair belongs to specific failed attempts. Never attach a plan to a
// different worker with the same role, or to a later failure of the same task.
export function selectRepairOwners(state: Pick<MissionStoreState, "tasks" | "runs">, missionId: string): ReadonlyMap<string, Task> {
  const tasks = selectTaskList(state, missionId);
  const cached = repairCache.get(tasks);
  if (cached && (!cached.runs || cached.runs === state.runs)) return cached.owners;
  const owners = new Map<string, Task>();
  let hasSources = false;
  for (const plan of tasks) {
    if (plan.kind !== "plan" || plan.role !== "lead") continue;
    for (const id of plan.failure_repair_run_ids ?? []) {
      hasSources = true;
      const run = state.runs[id];
      if (run?.mission_id !== missionId || run.state !== "failed") continue;
      const task = state.tasks[run.task_id];
      if (!task?.required || task.mission_id !== missionId || task.state !== "failed" || task.kind === "plan" ||
          task.attempt_count !== run.attempt || selectPrimaryRun(state, task)?.id !== id) continue;
      // Revisions copy the source IDs and get a higher ordinal. A cancelled
      // revision must not revive the earlier, unapplied proposal.
      if (plan.state === "cancelled" || plan.state === "superseded") owners.delete(task.id);
      else owners.set(task.id, plan);
    }
  }
  repairCache.set(tasks, { runs: hasSources ? state.runs : null, owners });
  return owners;
}

// A task update can arrive before the matching run. The history fallback is
// still useful for control guards, but cannot identify the new worker.
export function displayRun(task: Task, run: Run | null): Run | null {
  if (!run || run.task_id !== task.id || run.mission_id !== task.mission_id) return null;
  // Failure and automatic waits clear active_run_id. Either update can arrive first.
  if (run.attempt !== task.attempt_count && (task.state === "failed" || automaticWaitKey(task))) return null;
  return task.active_run_id && run.id !== task.active_run_id ? null : run;
}

// 시도 횟수만으로 같은 오류의 반복을 추정하지 않는다. 직전 실행 기록이 있어야 한다.
export function hasRepeatedInternalFailure(state: Pick<MissionStoreState, "runs">, task: Task, run: Run | null): boolean {
  return selectPreviousInternalFailure(state, task, run) !== null;
}

export function selectPreviousInternalFailure(state: Pick<MissionStoreState, "runs">, task: Task, run: Run | null): Run | null {
  if (task.state !== "failed" || run?.state !== "failed" || run.failure_code !== "INTERNAL" ||
    run.attempt < 2 || run.attempt !== task.attempt_count || run.task_id !== task.id || run.mission_id !== task.mission_id) return null;
  return historiesByTask(state.runs).get(task.id)?.find(previous =>
    previous.mission_id === task.mission_id && previous.attempt === run.attempt - 1 &&
    previous.state === "failed" && previous.failure_code === "INTERNAL") ?? null;
}

export function planningSetupFailureKey(task: Task, run: Run | null) {
  if (task.state !== "failed" || run?.state !== "failed"
    || run.dispatch_state !== "unsent" || run.attempt !== task.attempt_count
    || run.task_id !== task.id || run.mission_id !== task.mission_id) return null;
  if (run.failure_code === "INTERNAL" && run.workspace_id != null && task.blocked_code === "workspace_directory_collision") {
    return "missions.detail.workspaceDirectoryCollision";
  }
  // WorkspaceBusy also covers worktree inspection and ownership checks before dispatch.
  if (run.failure_code === "WORKSPACE_BUSY" && run.workspace_id != null) {
    return "missions.detail.workspaceSetupFailed";
  }
  if (task.kind === "plan" && run.failure_code === "INVALID_STATE" && task.blocked_code === "planning_base_unavailable") {
    return "missions.detail.planBaseUnavailable";
  }
  if (run.failure_code !== "INTERNAL") return null;
  if (run.workspace_id != null && task.blocked_code === "git_worktrees_directory_collision") {
    return "missions.error.reason.gitWorktreesCollision";
  }
  if (run.workspace_id != null && task.blocked_code === "git_worktree_creation_failed") {
    return "missions.detail.worktreeCreationFailed";
  }
  if (task.kind === "plan" && run.workspace_id != null) return "missions.detail.planSetupFailed";
  // 검증 등 CLI 연결이 없는 작업에는 모델 관련 안내를 표시하지 않는다.
  return run.binding_snapshot ? "missions.detail.beforeDispatchFailure" : null;
}

// A successful CLI exit can leave the work unfinished. Preserve the agent's
// report in history even after a later attempt changes the task state.
const reportsByRun = new WeakMap<MissionStoreState["decisions"], Map<string, Decision>>();
export function runReportLabelKey(decisions: MissionStoreState["decisions"], task: Task, run: Run) {
  if (run.state !== "succeeded" || run.mission_id !== task.mission_id || run.task_id !== task.id) return null;
  if (run.attempt === task.attempt_count) {
    if (task.state === "blocked" && task.blocked_code?.startsWith("provider_blocked:")) return "missions.blocked.providerBlocked";
    if (task.state === "awaiting_input") return "missions.detail.questionReturned";
  }
  let reports = reportsByRun.get(decisions);
  if (!reports) {
    reports = new Map();
    for (const d of Object.values(decisions)) {
      if (!d.requesting_run_id || d.affected_task_ids.length !== 1) continue;
      // Match provider_blocks::is_provider_block_decision, including older stop-only reports.
      const blocked = d.kind === "recovery" && d.options.some(o => o.id === "stop_mission") &&
        d.options.every(o => ["retry_with_instruction", "change_model", "replan", "stop_mission"].includes(o.id));
      if (d.kind === "product" || blocked) reports.set(d.requesting_run_id, d);
    }
    reportsByRun.set(decisions, reports);
  }
  const report = reports.get(run.id);
  if (!report || report.mission_id !== run.mission_id || report.affected_task_ids[0] !== run.task_id) return null;
  return report.kind === "product" ? "missions.detail.questionReturned" : "missions.blocked.providerBlocked";
}

// Only a question returned by the last completed attempt can resume on a new binding.
export function isReturnedQuestion(decision: Decision, task: Task, run: Run): boolean {
  return decision.kind === "product" && decision.requesting_run_id === run.id &&
    decision.affected_task_ids.length === 1 && decision.affected_task_ids[0] === task.id &&
    task.state === "awaiting_input" && !task.active_run_id && run.state === "succeeded" &&
    run.task_id === task.id && run.mission_id === task.mission_id && task.mission_id === decision.mission_id &&
    run.attempt === task.attempt_count;
}

export function isReconciledDecision(decision: Decision | null | undefined): boolean {
  return decision?.kind === "recovery" && decision.options.some(option => option.id === "stop_reconciled_mission");
}

export function isTaskFailureDecision(decision: Decision | null | undefined): boolean {
  return decision?.kind === "recovery" && decision.options.some(option => option.id === "stop_failed_mission");
}

export function matchesFailureDecision(decision: Decision | undefined, mission: Mission, task: Task, runId: string | null) {
  return !!runId && decision?.state === "open" && isTaskFailureDecision(decision) &&
    decision.mission_id === mission.id && decision.plan_revision === mission.plan_revision &&
    decision.candidate_id === mission.candidate_id && decision.requesting_run_id === runId &&
    decision.affected_task_ids.length === 1 && decision.affected_task_ids[0] === task.id &&
    decision.options.some(option => option.id === "retry_failed_task");
}

/** 승인은 요청한 실행에만 유효하다. 질문을 반환하고 종료한 실행은 active_run_id가 비워진다. */
export function matchesTaskInput(task: Task, decision: Decision): boolean {
  if (decision.state !== "open" || decision.mission_id !== task.mission_id ||
    !decision.affected_task_ids.includes(task.id) ||
    (task.state !== "awaiting_input" && task.state !== "running")) return false;
  const sameRun = !!task.active_run_id && task.active_run_id === decision.requesting_run_id;
  if (decision.kind === "approval") return sameRun;
  return decision.kind === "product" && (sameRun ||
    (task.state === "awaiting_input" && (!task.active_run_id || !decision.requesting_run_id)));
}

export function matchesRequestPlan(mission: Mission, request: Decision) {
  return request.plan_revision === mission.plan_revision &&
    (request.candidate_id === null || request.candidate_id === mission.candidate_id);
}

export function agentRequest(request: Decision): request is Decision & {
  kind: "product" | "approval";
  requesting_run_id: string;
  affected_task_ids: [string];
} {
  return (request.kind === "product" || request.kind === "approval") &&
    !!request.requesting_run_id && request.affected_task_ids.length === 1;
}

/** 실행이 지정된 질문과 승인은 다른 실행의 조작으로 연결하지 않는다. */
export function isCurrentRequest(decision: Decision, lookup: (id: string) => Task | undefined): boolean {
  if (!agentRequest(decision) && (decision.kind !== "approval" || !decision.affected_task_ids.length)) return true;
  return decision.affected_task_ids.some(id => {
    const task = lookup(id);
    return task && matchesTaskInput(task, decision);
  });
}

function canHaveFailure(task: Task) {
  return task.state === "failed" || (task.state === "cancelled" && isInternalIntegration(task));
}

// Task, run and decision updates can arrive separately after a retry.
export function currentFailedRun(task: Task, primary: Run | null): Run | null {
  const run = displayRun(task, primary);
  if (!run || run.attempt !== task.attempt_count || !canHaveFailure(task)) return null;
  return run.state === "failed" || (run.state === "cancelled" && isInternalIntegration(task)) ? run : null;
}

/** Keep one recovery per failed task without folding unrelated questions or approvals into it. */
export function currentRequestsForMission(
  requests: readonly Decision[], mission: Mission, lookup: (id: string) => Task | undefined,
  primary: (task: Task) => Run | null,
): readonly Decision[] {
  const recoveries = new Map<string, Decision>();
  const bound = new Set<string>();
  for (const item of requests) {
    if (item.state !== "open" || item.mission_id !== mission.id || !isTaskFailureDecision(item) ||
        item.affected_task_ids.length !== 1 || item.plan_revision !== mission.plan_revision ||
        item.candidate_id !== mission.candidate_id) continue;
    const task = lookup(item.affected_task_ids[0]);
    if (!task || task.mission_id !== mission.id || !canHaveFailure(task)) continue;
    // Once a run is specified, wait for its matching record instead of reviving a generic prompt.
    if (item.requesting_run_id) {
      if (!bound.has(task.id)) recoveries.delete(task.id);
      bound.add(task.id);
      if (currentFailedRun(task, primary(task))?.id !== item.requesting_run_id) continue;
    } else if (bound.has(task.id)) continue;
    const previous = recoveries.get(task.id);
    if (!previous || requestOrder(item, previous) < 0) recoveries.set(task.id, item);
  }
  return requests.filter(item => {
    if (item.state !== "open" || item.mission_id !== mission.id) return false;
    if (isTaskFailureDecision(item)) return recoveries.get(item.affected_task_ids[0]) === item;
    if (!agentRequest(item)) return isCurrentRequest(item, lookup);
    const task = lookup(item.affected_task_ids[0]);
    if (!task || !matchesRequestPlan(mission, item) || !matchesTaskInput(task, item)) return false;
    const run = primary(task);
    // An active assignment can precede its run record. After exit only the
    // completed attempt can identify which question will resume the task.
    if (!run || run.id !== item.requesting_run_id) return task.active_run_id === item.requesting_run_id;
    return acceptsRunInput(task, run);
  });
}

/** The queue, phase panel and recipient should all offer the same next decision. */
export function firstBlockingDecision(missionId: string, decisions: readonly Decision[], lookup: (id: string) => Task | undefined) {
  let first: Decision | undefined;
  for (const item of decisions) {
    if (item.mission_id !== missionId || item.state !== "open" || !item.blocking || !isCurrentRequest(item, lookup)) continue;
    if (!first || decisionOrder(item, first) < 0) first = item;
  }
  return first;
}

function taskDecisionPriority(task: Task, item: Decision) {
  return item.blocking ? 0 : matchesTaskInput(task, item) ? 1 : 2;
}

/** 작업마다 차단 결정, 현재 실행의 입력 요청, 일반 결정 순으로 하나만 표시한다. */
export function taskDecisions(tasks: ReadonlyMap<string, Task>, decisions: readonly Decision[]) {
  const pending = new Map<string, Decision>();
  for (const decision of decisions) {
    if (decision.state !== "open") continue;
    // 통합 충돌의 결정은 충돌한 구현 할 일만 가리킨다. 멈춘 통합 할 일에서도 같은 결정을 열게 한다.
    const stopped = decision.kind === "conflict" ? [...tasks.values()].filter(task =>
      task.state === "failed" && task.blocked_code === "integration_conflict").map(task => task.id) : [];
    for (const id of [...decision.affected_task_ids, ...stopped]) {
      const task = tasks.get(id);
      if (!task || task.mission_id !== decision.mission_id) continue;
      if (decision.kind === "approval" && !matchesTaskInput(task, decision)) continue;
      const current = pending.get(id);
      // Snapshot pages need not arrive in creation order. Break ties the same way as taskInputs.
      if (!current || (taskDecisionPriority(task, decision) - taskDecisionPriority(task, current)
        || decisionOrder(decision, current)) < 0) pending.set(id, decision);
    }
  }
  return pending;
}

export function decisionOrder(a: Decision, b: Decision): number {
  if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
  return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
}

export function requestOrder(a: Decision, b: Decision): number {
  return Number(b.blocking) - Number(a.blocking) || decisionOrder(a, b);
}

// 어느 화면에서 열어도 같은 실행의 차단 요청부터, 같은 우선순위 안에서는 오래된 순으로 안내한다.
export function taskInputs(task: Task, decisions: readonly Decision[], runId?: string): Decision[] {
  return decisions.filter(d => (runId === undefined || d.requesting_run_id === runId) &&
    matchesTaskInput(task, d)).sort(requestOrder);
}

function acceptsRunInput(task: Task, run: Run): boolean {
  if (run.mission_id !== task.mission_id || run.task_id !== task.id || run.attempt !== task.attempt_count) return false;
  if (task.active_run_id) return run.id === task.active_run_id && (run.state === "awaiting_input" || run.state === "running");
  return task.state === "awaiting_input" && run.state === "succeeded";
}

/** 실행이 끝나면 그 시도에서 반환된 질문만 남고, 승인은 실행 중에만 유효하다. */
export function runInputs(task: Task, run: Run | null | undefined, decisions: readonly Decision[]): Decision[] {
  if (!run || !acceptsRunInput(task, run)) return [];
  return taskInputs(task, decisions, run.id);
}

// 배너와 작업 목록, 상세 패널이 같은 결정을 읽을 때 실행 로그마다 정렬하지 않는다.
type RequestState = Pick<MissionStoreState, "missions" | "decisions" | "tasks" | "runs">;
const openBySnapshot = new WeakMap<MissionStoreState["decisions"], Map<string, Decision[]>>();
const noRequests: readonly Decision[] = [];

/** 열린 결정 중 현재 배정에서 처리할 수 있는 요청을 생성 순으로 반환한다. */
export function selectOpenDecisions(state: RequestState, missionId: string): readonly Decision[] {
  let byMission = openBySnapshot.get(state.decisions);
  if (!byMission) {
    byMission = new Map();
    for (const item of Object.values(state.decisions)) {
      if (item.state !== "open") continue;
      const list = byMission.get(item.mission_id);
      if (list) list.push(item);
      else byMission.set(item.mission_id, [item]);
    }
    for (const list of byMission.values()) list.sort(decisionOrder);
    openBySnapshot.set(state.decisions, byMission);
  }
  const requests = byMission.get(missionId);
  if (!requests) return noRequests;
  if (!requests.some(d => d.kind === "approval" || agentRequest(d) || isTaskFailureDecision(d))) return requests;
  const mission = state.missions[missionId];
  return mission
    ? currentRequestsForMission(requests, mission, id => state.tasks[id], task => selectPrimaryRun(state, task))
    : requests.filter(d => isCurrentRequest(d, id => state.tasks[id]));
}

/** mission 전체 Decision 목록(생성 순) — obsolete 안내의 링크 대상 포함. */
export function selectMissionDecisions(state: MissionStoreState, missionId: string): Decision[] {
  return Object.values(state.decisions)
    .filter((decision) => decision.mission_id === missionId)
    .sort(decisionOrder);
}

/** candidate에 묶인 검증 목록(시작 순). */
export function selectCandidateVerifications(
  state: MissionStoreState,
  candidateId: string,
): Verification[] {
  return Object.values(state.verifications)
    .filter((verification) => verification.candidate_id === candidateId)
    .sort((a, b) => (a.started_at !== b.started_at ? (a.started_at < b.started_at ? -1 : 1) : a.id < b.id ? -1 : 1));
}

/**
 * candidate에 묶인 검증 목록(데몬 snapshot 순서 = store 삽입 순서). 확정 체크리스트의 무결성 검사가
 * 데몬 accept와 같은 "명령별 첫 통과 검증"을 고를 때 쓴다 — 화면 목록은 selectCandidateVerifications.
 */
export function selectCandidateVerificationsInSnapshotOrder(
  state: MissionStoreState,
  candidateId: string,
): Verification[] {
  return Object.values(state.verifications).filter((verification) => verification.candidate_id === candidateId);
}

/** candidate에 묶인 findings(severity 표시용, 순서는 생성순). */
export function selectCandidateFindings(state: MissionStoreState, candidateId: string): Finding[] {
  return Object.values(state.findings)
    .filter((finding) => finding.candidate_id === candidateId)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
}

const runsBySnapshot = new WeakMap<MissionStoreState["runs"], Map<string, readonly Run[]>>();

/** mission 소속 실행 전체(결과 화면의 실행 이력·사용량 집계용). */
export function selectMissionRuns(state: MissionStoreState, missionId: string): readonly Run[] {
  let histories = runsBySnapshot.get(state.runs);
  if (!histories) {
    histories = new Map();
    runsBySnapshot.set(state.runs, histories);
  }
  const cached = histories.get(missionId);
  if (cached) return cached;
  const runs = Object.values(state.runs)
    .filter((run) => run.mission_id === missionId)
    .sort((a, b) => (a.started_at ?? a.id) < (b.started_at ?? b.id) ? -1 : 1);
  histories.set(missionId, runs);
  return runs;
}

/**
 * 열린 결정이 영향을 주는 할 일 id — `응답 필요` 필터의 기준(05 §5). 원시값
 * 규칙을 지키려고 정렬된 id를 줄바꿈으로 이은 문자열을 반환한다(빈 문자열 = 없음).
 */
export function selectOpenDecisionTaskKey(state: MissionStoreState, missionId: string): string {
  const ids = new Set<string>();
  for (const decision of selectOpenDecisions(state, missionId)) {
    for (const taskId of decision.affected_task_ids) ids.add(taskId);
  }
  return [...ids].sort().join("\n");
}

/** selectOpenDecisionTaskKey 문자열 → 집합. */
export function taskKeySet(key: string): ReadonlySet<string> {
  return new Set(key.length === 0 ? [] : key.split("\n"));
}

/** live Run 중 가장 먼저 시작한 것의 id(종료 확인 대기 안내의 첫 실행). */
export function selectFirstLiveRunId(state: MissionStoreState, missionId: string): string | null {
  // 시작 전 실행(started_at 없음)은 시작한 실행 뒤로 보낸다.
  const startKey = (run: Run) => run.started_at ?? "￿";
  let first: Run | null = null;
  for (const run of Object.values(state.runs)) {
    if (run.mission_id !== missionId || !(LIVE_RUN_STATES as readonly string[]).includes(run.state)) continue;
    if (
      first === null ||
      startKey(run) < startKey(first) ||
      (startKey(run) === startKey(first) && run.id < first.id)
    ) {
      first = run;
    }
  }
  return first?.id ?? null;
}

/**
 * 이 실행이 아직 할 일을 붙잡고 있는가 — 끝나지 않았고, 종료 미확인(unknown/interrupted)이면
 * 종료 증거(reconciliation_ref)도 없는 경우. RunDetail 제어와 재전송 전제가 같이 쓴다.
 */
export function runHoldsTask(run: Run | null): boolean {
  if (run === null) return false;
  if (run.state === "succeeded" || run.state === "failed" || run.state === "cancelled") return false;
  return !((run.state === "unknown" || run.state === "interrupted") && run.reconciliation_ref);
}

/**
 * 할 일 제어(취소·다시 시도·모델 변경)를 누른 순간의 전제. 재동기화 뒤 자동 재전송은
 * 이 값이 그대로일 때만 보낸다 — 다르면 사용자가 본 화면과 다른 요청이 된다.
 */
export interface TaskActionGuard {
  taskId: string;
  state: Task["state"];
  bindingId: string | null;
  activeRunId: string | null;
  attemptCount: number;
  /** 실패한 실행은 슬롯을 반납한 뒤에도 재시도의 대상이다. */
  failedRunId: string | null;
  /** 복구 결정에서 시작한 재시도는 그 결정이 열려 있는 동안에만 유효하다. */
  failureDecisionId?: string;
  /** 모델 변경으로 진입한 경우에만 원래 연결을 제외한다. 로그인 복구는 같은 연결을 허용한다. */
  requireFailureAlternative?: boolean;
  /** 할 일을 붙잡고 있는 실행 id(없으면 null). */
  holdingRunId: string | null;
  quotaReset?: Task["dispatch_after_unix_ms"];
}

export function selectTaskActionGuard(state: MissionStoreState, task: Task): TaskActionGuard {
  const primary = selectPrimaryRun(state, task);
  return {
    taskId: task.id,
    state: task.state,
    bindingId: task.binding_id,
    activeRunId: task.active_run_id,
    attemptCount: task.attempt_count,
    failedRunId: task.state === "failed" && primary?.state === "failed" ? primary.id : null,
    holdingRunId: primary !== null && runHoldsTask(primary) ? primary.id : null,
    ...(waitingForQuota(task) && { quotaReset: task.dispatch_after_unix_ms }),
  };
}

/** 최신 store의 할 일이 guard와 같은가(할 일이 사라졌거나 전제가 바뀌었으면 false). */
export function taskActionGuardHolds(state: MissionStoreState, guard: TaskActionGuard): boolean {
  const task = state.tasks[guard.taskId];
  if (!task) return false;
  if (guard.failureDecisionId) {
    const decision = state.decisions[guard.failureDecisionId];
    const mission = state.missions[task.mission_id];
    if (!mission || !matchesFailureDecision(decision, mission, task, guard.failedRunId)) return false;
  }
  const now = selectTaskActionGuard(state, task);
  return now.state === guard.state
    && now.bindingId === guard.bindingId
    && now.activeRunId === guard.activeRunId
    && now.attemptCount === guard.attemptCount
    && now.quotaReset === guard.quotaReset
    && now.failedRunId === guard.failedRunId
    && now.holdingRunId === guard.holdingRunId;
}

/**
 * 선택이 비었을 때 자동으로 고를 할 일(05 §5 빈 상태): 실행 중인 Lead(계획 담당)를
 * 먼저, 없으면 plan 순서상 첫 실행 중 할 일. 실행 중인 것이 없으면 결정 배너가 가리키는
 * 할 일을 골라 멈춘 이유와 다시 시작할 방법을 바로 보인다. 그것도 없으면 null.
 */
export function selectAutoSelectTaskId(state: MissionStoreState, missionId: string): string | null {
  const tasks = selectTaskList(state, missionId);
  const running = tasks.filter(
    (task) => task.state === "running" || task.state === "awaiting_input",
  );
  const lead = running.find((task) => task.role === "lead" || task.kind === "plan");
  if (running.length) return (lead ?? running[0]).id;
  const open = selectOpenDecisions(state, missionId);
  const affected = (open.find((decision) => decision.blocking) ?? open[0])?.affected_task_ids;
  return tasks.find((task) => affected?.includes(task.id))?.id ?? null;
}

// 결정 목록이 교체될 때만 색인을 다시 만들고 모든 시스템 메시지가 공유한다.
const answersBySnapshot = new WeakMap<MissionStoreState["decisions"], Map<string, Map<string, Decision>>>();

// Other decisions can leave a system record with no delivery intent.
export function isTaskReply(message: Message, decision: Decision | null): decision is Decision {
  return message.role === "system" && !!message.target_task_id &&
    (decision?.kind === "product" || decision?.kind === "approval") &&
    decision.state === "answered" && decision.mission_id === message.mission_id &&
    decision.answer_message_id === message.id && decision.affected_task_ids.length === 1 &&
    decision.affected_task_ids[0] === message.target_task_id;
}

export function isTaskAnswer(message: Message, decision: Decision | null): decision is Decision {
  return decision?.kind === "product" && isTaskReply(message, decision);
}

type ReplyState = Pick<MissionStoreState, "runs" | "messages" | "decisions" | "tasks">;

// Recheck the link on click. The task may have started a later attempt since the receipt arrived.
export function replyRecipientRun(state: ReplyState, message: Message, decision: Decision) {
  const latest = state.messages[message.id];
  const linked = state.decisions[decision.id] ?? null;
  if (!latest || !isTaskReply(latest, linked) || !latest.run_id || latest.run_id !== message.run_id ||
      latest.target_task_id !== message.target_task_id || latest.mission_id !== message.mission_id ||
      latest.delivery !== message.delivery || linked.kind !== decision.kind ||
      linked.requesting_run_id !== decision.requesting_run_id) return null;
  const run = state.runs[latest.run_id];
  if (!run || run.mission_id !== latest.mission_id || run.task_id !== latest.target_task_id ||
      state.tasks[run.task_id]?.mission_id !== latest.mission_id) return null;
  // Approval goes to the requester. A product answer is input to a subsequent attempt.
  if (linked.kind === "approval") return run.id === linked.requesting_run_id ? run : null;
  const asking = linked.requesting_run_id ? state.runs[linked.requesting_run_id] : undefined;
  if (run.id === linked.requesting_run_id || (asking && (asking.mission_id !== run.mission_id ||
      asking.task_id !== run.task_id || run.attempt <= asking.attempt))) return null;
  return run;
}

export function answerRecipientRun(state: ReplyState, message: Message, decision: Decision) {
  return decision.kind === "product" ? replyRecipientRun(state, message, decision) : null;
}

/** 이 메시지를 답변 기록으로 남긴 결정(시스템 메시지 → 결정 카드). */
export function selectDecisionByAnswerMessage(
  state: Pick<MissionStoreState, "decisions">,
  missionId: string,
  messageId: string,
): Decision | null {
  let index = answersBySnapshot.get(state.decisions);
  if (!index) {
    index = new Map();
    for (const decision of Object.values(state.decisions)) {
      const id = decision.answer_message_id;
      if (id == null) continue;
      let answers = index.get(decision.mission_id);
      if (!answers) {
        answers = new Map();
        index.set(decision.mission_id, answers);
      }
      if (!answers.has(id)) answers.set(id, decision);
    }
    answersBySnapshot.set(state.decisions, index);
  }
  return index.get(missionId)?.get(messageId) ?? null;
}

/**
 * 사용자 의미의 할 일인가 — 대체된 할 일·검증·통합 단계는 계획 개수에서 뺀다. Lead가 계획을
 * 세우는 할 일(kind "plan": 시작할 때의 "Plan the mission", 다시 계획할 때마다 하나씩)도 계획이 아니다.
 */
export function isUserFacingTask(task: Task): boolean {
  return task.state !== "superseded" && task.kind !== "plan" && task.kind !== "verify" && task.kind !== "integrate";
}

/** 계획 카드의 `작업 N개` — isUserFacingTask 기준. */
export function selectUserFacingTaskCount(state: MissionStoreState, missionId: string): number {
  let count = 0;
  for (const task of Object.values(state.tasks)) {
    if (task.mission_id === missionId && isUserFacingTask(task)) count += 1;
  }
  return count;
}
