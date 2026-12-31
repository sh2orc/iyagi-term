// 프로덕션은 작업 화면 문구를 늦게 읽는다. 미션 목록·관제는 작업 화면을 열기 전에도 그 문구를 쓴다.
import "./resultI18n";
import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type MutableRefObject, type Ref, type RefObject } from "react";
import { createPortal, flushSync } from "react-dom";
import { DeskFigure, DeskSymbols } from "../../app/office/Desk";
import type { Mission } from "../../generated/Mission";
import type { Message } from "../../generated/Message";
import type { Decision } from "../../generated/Decision";
import type { Run } from "../../generated/Run";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { authRecoveryHint } from "./authRecovery";
import { activityPreview, appendPreviewTail } from "./activityDisplay";
import { readArtifactText } from "./bodyCache";
import { getMissionClient, getMissionClientVersion, subscribeMissionClient } from "./clientAccess";
import { missionFailureSummary } from "./errors";
import { RequestModels, RequestPreview } from "./ChatRequests";
import { moreRequestsLabel, useReplyDrafts } from "./decisionAnswers";
import { summarizeUsage } from "./costs";
import { FleetAgentChat, FleetChatButton, FleetChatReturn, FleetNotePreview, ResumeAgentChat, type FleetRecipient } from "./FleetAgentChat";
import { FleetDecisionReview, reviewableRequest } from "./FleetDecisionReview";
import { replyIssues, savedReplyLabel } from "./ReplyIssues";
import { liveRecipient } from "./messageSubmission";
import { fleetShell } from "./fleetShell";
import { useKeptScroll } from "./keepScroll";
import {
  deliveryReviewLabel, fleetChatPosition, fleetInboxes, instructionReceipt, newerNote, pendingNotes, rememberNote,
  type FleetChatPosition, type NoteCursor, type NoteStamp, type NoteVisit,
} from "./fleetInbox";
import { cliName, compactBlockedReason, deliveryLabelKey, failureAttemptLabel, instructionTimingKey, missionStateLabelKey, missionTitleIds, phaseLabelKey, primaryCliNames, roleLabel, runCliNames, runStateLabel, runtimeNames, taskStatusDisplay } from "./labels";
import { assignmentKey, officeExecution } from "./officeAssignment";
import { repairLinks } from "./useRepairLinks";
import { missionReadGuard, syncRetryDelayMs, useMissionConnectionStore } from "./missionConnection";
import { fleetAttention, isFinishedMissionState, isRunningMissionState, missionListGroup, repositoryName } from "./missionStatus";
import { canOpenModelChoice, earlierWait, laneFor, lanes, modelChoiceTarget, needsModelChoice, sameModelHold, waitsForDependency, type ModelChoiceTarget } from "./orchestrationLanes";
import { AutomaticWaitSummary, automaticWaitText } from "./RateLimitNotice";
import { StalledMark } from "./RunLiveness";
import { closedProcessAt, STALLED_MS } from "./lastOutput";
import { ownedExec } from "./runReconciliation";
import { subscribeFleetMinute } from "./FleetProgress";
import type { ExecRecord } from "../../generated/ExecRecord";
import { currentRequestsForMission, displayRun, hasRepeatedInternalFailure, isCurrentRequest, isReconciledDecision,
  isReturnedQuestion, isTaskFailureDecision, LIVE_RUN_STATES, matchesTaskInput, planningSetupFailureKey, requestOrder,
  selectOpenDecisions, selectPriorAuthFailure, selectPrimaryRun, selectRepairOwners, taskDecisions } from "./selectors";
import { useBindingCatalog } from "./usePendingBinding";
import { collectSnapshotPages, upsertMissionSummaries, useMissionStore } from "./store";
import { formatClock } from "./viewUtils";

export const FLEET_PAGE_SIZE = 6;

function summarize(pages: SnapshotPage[], mission: Mission, inspector: boolean) {
  const missionId = mission.id;
  const tasks: Task[] = [];
  const requests: Decision[] = [];
  const messages: Message[] = [];
  const answers = new Map<string, Decision>();
  const receipts: Message[] = [];
  const activeRuns: Run[] = [];
  const execs: Record<string, ExecRecord> = Object.create(null);
  const pastRuns: Run[] = [];
  let latest: Run | null = null;
  for (const page of pages) {
    for (const entity of page.entities) {
      if (entity.kind === "exec" && entity.value.mission_id === missionId) execs[entity.value.id] = entity.value;
      if (inspector && entity.kind === "message" && entity.value.target_task_id) {
        if (entity.value.role !== "system") messages.push(entity.value);
        else if (entity.value.delivery === "unknown" || entity.value.delivery === "rejected") receipts.push(entity.value);
      }
      if (inspector && entity.kind === "decision" && entity.value.mission_id === missionId && entity.value.answer_message_id) {
        if (!answers.has(entity.value.answer_message_id)) answers.set(entity.value.answer_message_id, entity.value);
      }
      if (entity.kind === "task" && entity.value.mission_id === missionId) tasks.push(entity.value);
      if (entity.kind === "run") {
        const run = entity.value;
        if (run.mission_id !== missionId) continue;
        if (!LIVE_RUN_STATES.includes(run.state)) {
          pastRuns.push(run);
          continue;
        }
        activeRuns.push(run);
      }
      if (entity.kind === "decision" && entity.value.state === "open") {
        const decision = entity.value;
        if (decision.mission_id !== missionId) continue;
        requests.push(decision);
      }
    }
  }
  // Decisions and their tasks can arrive on separate snapshot pages.
  const byId = new Map(tasks.map(task => [task.id, task]));
  requests.sort(requestOrder);
  let runs: Record<string, Run> | undefined;
  const runIndex = () => {
    runs ??= Object.fromEntries([...pastRuns, ...activeRuns].map(run => [run.id, run]));
    return runs;
  };
  const primaryRun = (task: Task) => selectPrimaryRun({ runs: runIndex() }, task);
  const currentRequests = currentRequestsForMission(requests, mission, id => byId.get(id), primaryRun);
  // 상세 상단과 에이전트 행에서 같은 차단 요청을 먼저 열고, 지난 시도의 요청은 연결하지 않는다.
  const inputs = new Map<string, Pick<Decision, "id" | "kind"> & { count: number }>();
  for (const request of currentRequests) {
    const runId = request.requesting_run_id;
    if (!runId) continue;
    for (const taskId of request.affected_task_ids) {
      const task = byId.get(taskId);
      if (task?.active_run_id === runId && matchesTaskInput(task, request)) {
        const first = inputs.get(runId);
        if (first) first.count++;
        else inputs.set(runId, { id: request.id, kind: request.kind, count: 1 });
        break;
      }
    }
  }
  const inboxes = inspector ? fleetInboxes(missionId, messages,
    id => byId.get(id)?.active_run_id, id => answers.has(id)) : null;
  const pending = taskDecisions(byId, currentRequests);
  const counts = { attention: 0, running: 0, waiting: 0, finished: 0 };
  const runningIds = new Set<string>();
  const waitingRuns = new Set<string>();
  const saving = new Map<string, number>();
  const inputTasks = new Set<string>();
  for (const run of activeRuns) {
    const task = byId.get(run.task_id);
    // A partially answered approval can have a running provider. Keep stopping
    // runs out of both counts and never carry an old approval across retries.
    if (run.state === "awaiting_input" || (run.state === "running" && task?.active_run_id === run.id &&
        (inputs.has(run.id) || task.state === "awaiting_input"))) {
      waitingRuns.add(run.id);
      inputTasks.add(run.task_id);
    } else if (run.state === "running") {
      const ended = closedProcessAt(run, ownedExec(execs, run));
      if (task?.active_run_id === run.id && Number.isFinite(ended)) saving.set(run.id, ended);
      else runningIds.add(run.task_id);
    }
    // Prefer a process that can still produce output. A closed process can
    // have the newest timestamp when a parallel sibling is still working.
    if (!latest || saving.has(latest.id) !== saving.has(run.id)) {
      if (!latest || !saving.has(run.id)) latest = run;
    } else if ((run.last_activity_at ?? "") > (latest.last_activity_at ?? "") ||
        (!run.last_activity_at && !latest.last_activity_at && (run.started_at ?? "") > (latest.started_at ?? ""))) {
      latest = run;
    }
  }
  let dependency: { task: string; parentId: string } | undefined;
  let done = 0;
  let total = 0;
  let failedTasks = 0;
  let commonFailureCode: Run["failure_code"] = null;
  let commonSetupFailure: ReturnType<typeof planningSetupFailureKey> = null;
  let automaticWait: Task | undefined;
  let readyTask: string | undefined;
  let plannedTask: string | undefined;
  let awaitingInput: { title: string; approval: boolean } | undefined;
  let awaitingReview: string | undefined;
  let blocked: { title: string; needsDecision: boolean; unresolved?: Run["state"]; reconciled?: boolean; modelChoice?: ModelChoiceTarget } | undefined;
  let runFailure: { taskId: string; title: string; attempt: number; code: NonNullable<Run["failure_code"]>; authBinding: Run["binding_snapshot"];
    assignedId: Task["binding_id"];
    repeatedInternal: boolean } | undefined;
  let history: { runs: Record<string, Run>; tasks: Record<string, Task> } | undefined;
  let repairs: ReturnType<typeof repairLinks> | undefined;
  if (!mission.archived_at && ["running", "pausing", "paused"].includes(mission.state) &&
      tasks.some(task => task.failure_repair_run_ids?.length)) {
    history = { runs: runIndex(), tasks: Object.fromEntries(byId) };
    repairs = repairLinks(byId, selectRepairOwners(history, missionId), pending);
  }
  // A later repair can cover a different failure while the earlier failed
  // plan is still in history. Snapshot page order is not creation order.
  let plan: Task | undefined;
  if (repairs) {
    for (const id of repairs.sources.keys()) {
      const candidate = byId.get(id);
      if (candidate && (!plan || candidate.ordinal > plan.ordinal)) plan = candidate;
    }
  }
  const planId = plan?.id;
  const execution = plan && officeExecution(mission.state, plan, displayRun(plan, primaryRun(plan)));
  const repair = plan && repairs && {
    id: plan.id, cycle: plan.repair_cycle, count: repairs.sources.get(plan.id)?.length ?? 0,
    modelChoice: needsModelChoice(mission, { task: plan, decision: pending.get(plan.id) }) ? modelChoiceTarget(plan) : undefined,
    blocked: plan.state === "blocked" ? plan.blocked_code : null,
    status: repairs.applying.has(plan.id) ? "missions.requiredRepair.applyPending" as const
      : execution?.labelKey ?? taskStatusDisplay(plan, null).labelKey,
  };
  for (const task of tasks) {
    const needsDecision = pending.has(task.id);
    if (task.state === "failed") failedTasks++;
    if (task.state !== "cancelled" && task.state !== "superseded") total++;
    // The original failure remains in history. Only its Lead plan needs action.
    if (repairs?.waitingForPlan.has(task.id) || repairs?.applying.has(task.id)) {
      counts[needsDecision ? "attention" : "waiting"]++;
      continue;
    }
    const input = task.active_run_id ? inputs.get(task.active_run_id) : undefined;
    const approval = input?.kind === "approval";
    // A returned question can outlive the provider process.
    if (task.state === "awaiting_input" && !task.active_run_id) inputTasks.add(task.id);
    const waitingForInput = inputTasks.has(task.id);
    const lane = waitingForInput ? "attention"
      : !needsDecision && task.active_run_id && saving.has(task.active_run_id) ? "waiting"
      : task.id === planId && execution && !needsDecision
      ? execution.lane : laneFor(task, needsDecision);
    counts[lane]++;
    const dependencyWait = waitsForDependency(task);
    if (task.state === "blocked" && lane === "waiting" && !dependencyWait) {
      automaticWait = earlierWait(automaticWait, task);
      continue;
    }
    if (!needsDecision && task.state === "ready" && task.id !== planId) readyTask ??= task.title;
    if (!dependency && !needsDecision && (task.state === "planned" || dependencyWait)) {
      plannedTask ??= task.title;
      const parentId = task.depends_on.find(id => runningIds.has(id));
      if (parentId) dependency = { task: task.title, parentId };
    }
    if (needsDecision && waitingForInput) awaitingInput ??= { title: task.title, approval };
    if (task.state === "awaiting_review") awaitingReview ??= task.title;
    if (task.id !== planId && task.state === "blocked" && lane === "attention" && !blocked?.unresolved && !blocked?.needsDecision) {
      // A blocked dependant may precede the task that can actually be reassigned.
      if (needsDecision) blocked = { title: task.title, needsDecision, reconciled: isReconciledDecision(pending.get(task.id)) };
      else if (!blocked?.modelChoice && needsModelChoice(mission, { task })) {
        blocked = { title: `#${task.ordinal + 1} ${task.title}`, needsDecision, modelChoice: modelChoiceTarget(task) };
      } else blocked ??= { title: task.title, needsDecision };
    }
    if (task.state === "blocked" && task.blocked_code === "outcome_unknown" && !blocked?.unresolved) {
      const run = primaryRun(task);
      if ((run?.state === "unknown" || run?.state === "interrupted") && !run.reconciliation_ref) {
        blocked = { title: task.title, needsDecision, unresolved: run.state };
      }
    }
    if (task.state === "failed" && (failedTasks === 1 || commonFailureCode)) {
      const run = displayRun(task, primaryRun(task));
      // 하나라도 기록이 없거나 원인이 다르면 첫 할 일의 오류를 미션 전체에 적용하지 않는다.
      const code = run?.state === "failed" ? run.failure_code : null;
      commonFailureCode = failedTasks === 1 || commonFailureCode === code ? code : null;
      // 같은 INTERNAL이라도 CLI 전송 전 준비 단계와 전송 후 실패를 구분한다.
      if (failedTasks === 1) commonSetupFailure = planningSetupFailureKey(task, run);
      else if (commonSetupFailure && (!commonFailureCode || planningSetupFailureKey(task, run) !== commonSetupFailure)) {
        commonSetupFailure = null;
      }
      if (failedTasks === 1 && run?.state === "failed" && run.failure_code) {
        runFailure = { taskId: task.id, title: task.title, attempt: run.attempt, code: run.failure_code, assignedId: task.binding_id,
          repeatedInternal: hasRepeatedInternalFailure({ runs: runIndex() }, task, run),
          authBinding: run.failure_code === "AUTH_REQUIRED" ? run.binding_snapshot : null };
      }
    }
    if (task.state === "succeeded") done++;
  }
  // 최근 출력 바로 위에 해당 실행의 상태와 제목을 둔다.
  const activityRows = activeRuns.filter(run => run !== latest);
  if (latest) activityRows.push(latest);
  return {
    counts, done, total, failedTasks, commonFailureCode, commonSetupFailure, automaticWait, awaitingInput, awaitingReview, blocked, runFailure, repair,
    replyIssues: replyIssues(missionId, byId, receipts, id => answers.get(id)),
    decisionCount: requests.length === mission.open_decision_count ? currentRequests.length : mission.open_decision_count,
    requests: currentRequests.map(request => {
      const task = request.affected_task_ids.length === 1 ? byId.get(request.affected_task_ids[0]) : undefined;
      const author = request.requesting_run_id ? runIndex()[request.requesting_run_id] : undefined;
      const runtime = author && author.task_id === task?.id ? author.binding_snapshot?.runtime : undefined;
      const returned = !!task && !!author && isReturnedQuestion(request, task, author);
      const nextBindingId = returned ? task.binding_id : null;
      if (inspector && returned) history ??= { runs: runIndex(), tasks: Object.fromEntries(byId) };
      const previous = inspector && history && returned ? selectPriorAuthFailure(history, task, author) : null;
      return {
        id: request.id, kind: request.kind, blocking: request.blocking, task: task?.title, nextBindingId,
        failure: task && isTaskFailureDecision(request) ? { number: task.ordinal + 1, run: author } : null,
        review: inspector && reviewableRequest(request, task, author) ? request : undefined,
        reconciled: isReconciledDecision(request),
        authorAssignment: returned ? assignmentKey(author.binding_snapshot) : null,
        authorProvider: returned ? author.binding_snapshot?.provider_id : undefined,
        repairId: task && repairs?.sources.has(task.id) ? task.id : undefined,
        role: task?.role, cli: runtime && runtimeNames[runtime], createdAt: request.created_at,
        priorAuth: previous?.binding_snapshot ? runtimeNames[previous.binding_snapshot.runtime] : undefined,
        question: request.kind === "product" || request.kind === "approval" ? request.question_ref : null,
      };
    }),
    hasTasks: tasks.length > 0, live: activeRuns.length, latestId: latest?.id,
    executing: runningIds.size, inputCount: inputTasks.size, saving,
    awaitingOnly: inputTasks.size > 0 && waitingRuns.size === activeRuns.length,
    readyTask, waitingTask: dependency?.task ?? plannedTask,
    runningParent: dependency && byId.get(dependency.parentId)?.title,
    activityRows: activityRows.map(run => {
      const task = byId.get(run.task_id);
      const inbox = task?.active_run_id === run.id ? inboxes?.get(task.id) : undefined;
      const input = task?.active_run_id === run.id ? inputs.get(run.id) : undefined;
      return {
        id: run.id, state: run.state, title: task?.title ?? "", waitingForInput: waitingRuns.has(run.id),
        task, task_id: run.task_id, mission_id: run.mission_id, attempt: run.attempt,
        timing: inspector && !input && task?.state === "running" ? instructionTimingKey(mission, run) : undefined,
        cli: run.binding_snapshot && cliName(run.binding_snapshot),
        observedModel: run.observed_model?.trim(), requestedModel: run.requested_model?.trim(),
        assignedModel: run.binding_snapshot?.model_id?.trim(), effort: run.binding_snapshot?.effort,
        last: inbox?.last && { created_at: inbox.last.created_at, delivery: inbox.last.delivery, queued: inbox.queued },
        issue: inbox?.issues[0] && { id: inbox.issues[0].id, count: inbox.issues.length },
        peers: inbox?.peers.map(({ id, created_at }) => ({ id, created_at })) ?? [],
        input,
      };
    }),
    pastClis: runCliNames(pastRuns, 0),
    usage: summarizeUsage([...activeRuns, ...pastRuns]),
  };
}

type FleetRequest = ReturnType<typeof summarize>["requests"][number];

const previewErrors = {
  POLICY_DENIED: "missions.fleet.activityDenied",
  AUTH_REQUIRED: "missions.fleet.activityAuthRequired",
  NOT_FOUND: "missions.fleet.activityMissing",
  BODY_MISSING: "missions.detail.activityBodyMissing",
} as const;
type PreviewStop = "complete" | { code: keyof typeof previewErrors };
const previewWaitMessages = {
  loading: "missions.detail.activityLoading",
  retrying: "missions.fleet.activityRetry",
  finalLoading: "missions.fleet.activityFinalLoading",
  finalRetrying: "missions.fleet.activityFinalRetry",
} as const;
type PreviewWait = keyof typeof previewWaitMessages;

type PreviewCursor = {
  offset: string; tail: string; failures: number; nextReadAt: number;
  missingBody?: boolean;
  revision?: string;
  stopped?: PreviewStop;
  ended?: boolean;
  pending?: ReturnType<DaemonClient["missionActivity"]>;
};

// 같은 화면에서 출처만 바뀌면 늦은 종료 응답을 받되, 화면을 닫거나 교체한 뒤에는 목록을 갱신하지 않는다.
function usePreviewSession(client: DaemonClient | null, source: string, enabled = true) {
  const session = useMemo(() => ({ cursors: new Map<string, PreviewCursor>(), active: false }), [client, source, enabled]);
  useLayoutEffect(() => {
    session.active = true;
    return () => { session.active = false; };
  }, [session]);
  return session;
}

// 긴 명령·경로와 결과를 분리한다. 검토와 도구 실패는 소요 시간만 있을 수 있다.
function ProblemLine({ text, heading }: { text: string; heading?: string }) {
  const result = / · (?:exit -?\d{1,19}(?: · \d{1,20} ms)?|\d{1,20} ms)$/.exec(text);
  return <>
    <span className="mission-fleet-issue-text">
      {heading && <><strong>{heading}</strong>{" "}</>}
      <bdi>{result ? text.slice(0, result.index) : text}</bdi>
    </span>
    {result && <bdi className="mission-fleet-exit" dir="ltr">{result[0]}</bdi>}
  </>;
}

// 재연결로 실행 영역 전체가 교체될 때도, 초점이 있는 조작이 사라지기 전에 패널로 돌린다.
function useInspectorOutputRef() {
  const control = useRef<HTMLElement | null>(null);
  return useCallback((node: HTMLElement | null) => {
    const previous = control.current;
    control.current = node;
    if (!node && previous && previous === document.activeElement) {
      previous.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
    }
  }, []);
}

// 카드와 상세 패널에서 각각 한 실행만 따라간다. 출력은 미션 버전과 별도로 갱신된다.
function ActivityPreview({ client, id, runId, revision, hidden, surface, session, statusRef, speech }: {
  client: DaemonClient; id: string; runId: string; hidden: boolean; session: ReturnType<typeof usePreviewSession>;
  revision?: string;
  surface: "card" | "inspector" | "team";
  speech?: boolean;
  statusRef: RefObject<HTMLSpanElement>;
}) {
  const { cursors } = session;
  const { t } = useI18n();
  const errorId = useId();
  const refreshRef = useInspectorOutputRef();
  const [refresh, setRefresh] = useState(0);
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState<PreviewWait | "ready" | PreviewStop>("loading");
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  // 미션 갱신으로 폴링을 다시 시작하지 않고, 조회를 시작한 시점의 버전만 기록한다.
  const revisionRef = useRef(revision);
  useLayoutEffect(() => { revisionRef.current = revision; }, [revision]);
  // 실행 현황을 다시 확인할 때는 이미 요청한 페이지와 다음 조회 시각을 유지한 채 폴링만 멈춘다.
  const visibilityRef = useRef<{ hidden: boolean; poll?: () => void }>({ hidden });
  useLayoutEffect(() => {
    visibilityRef.current.hidden = hidden;
    visibilityRef.current.poll?.();
  }, [hidden]);
  useEffect(() => {
    // 마지막 출력은 화면에 두고 폴링 타이머와 관찰자만 정리한다.
    if (disconnected) return;
    const canRead = missionReadGuard(client);
    // 다른 실행을 보는 동안에는 요청을 멈추고, 돌아오면 마지막으로 읽은 본문 다음부터 확인한다.
    let offset = "0", tail = "", failures = 0, nextReadAt = 0;
    let missingBody = false;
    // 실행 종료는 마지막 페이지에서 확인한다. 본문을 다 읽어야 출력 조회도 끝난다.
    let ended = false;
    const waitingStatus = (): PreviewWait => {
      if (failures) return ended ? "finalRetrying" : "retrying";
      return ended ? "finalLoading" : "loading";
    };
    let readRevision: string | undefined;
    let pending: PreviewCursor["pending"];
    let restored: PreviewCursor | undefined;
    let savedOnStop: PreviewCursor | undefined;
    // 재연결 뒤 빈 응답도 단절 전의 출력을 지울 수 있도록 처음에는 미표시 상태로 둔다.
    let displayed: string | undefined;
    const displayTail = () => {
      const recent = tail.trimEnd();
      if (recent === displayed) return;
      displayed = recent;
      setOutput(recent);
    };
    const restoreCursor = () => {
      const saved = cursors.get(runId);
      if (!saved || saved === restored) return;
      restored = saved;
      ({ offset, tail, failures, nextReadAt, revision: readRevision, ended = false } = saved);
      missingBody = saved.missingBody ?? false;
      // 새 활동이 확인되면 정상 조회만 앞당긴다. 오류 재시도는 원래 대기 시간을 지킨다.
      if (!failures && readRevision !== revisionRef.current) nextReadAt = 0;
      // 조회 시각이 지났거나 응답을 기다리는 중이면 이전 출력을 최신으로 표시하지 않는다.
      const current = !saved.pending && nextReadAt > Date.now();
      const restoredStatus = saved.stopped ?? (!failures && current ? "ready" : waitingStatus());
      setStatus(restoredStatus);
      if (restoredStatus !== "loading" || surface !== "card") displayTail();
      return saved;
    };
    if (restoreCursor()?.stopped) return;
    let restoring = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let resumeBody: (() => void) | undefined;
    let stopped = false;
    let observer: IntersectionObserver | undefined;
    let inView = true;
    let paused = false;
    const visibility = visibilityRef.current;
    const visible = () => !visibility.hidden && inView && !document.hidden && canRead();
    // 같은 요청을 여러 번 인계해도 마지막으로 저장한 화면만 늦은 응답을 반영한다.
    const ownsRequest = () => session.active && canRead() &&
      (!stopped || (!!savedOnStop?.pending && cursors.get(runId) === savedOnStop));
    const stop = () => {
      if (stopped) return;
      stopped = true;
      visibility.poll = undefined;
      resumeBody?.();
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", poll);
    };
    const poll = async () => {
      clearTimeout(timer);
      if (stopped) return;
      if (!visible()) {
        paused = true;
        return;
      }
      // 화면 밖에서 조회 시각이 지났다면 응답 전까지 이전 출력과 문제를 최신으로 표시하지 않는다.
      if (paused && !failures && nextReadAt && nextReadAt <= Date.now()) setStatus(waitingStatus());
      paused = false;
      if (reading) {
        resumeBody?.();
        return;
      }
      // 패널을 다시 열고 화면에 보이기 전까지 이전 요청이 실패했을 수도 있다.
      if (restoring && restoreCursor()?.stopped) {
        stop();
        return;
      }
      // 스크롤이나 창 전환이 반복돼도 조회·재시도 간격을 지킨다.
      const remaining = nextReadAt - Date.now();
      if (remaining > 0) {
        timer = setTimeout(poll, remaining);
        return;
      }
      reading = true;
      // 화면에 보이기 전에 완료된 요청은 이전 조회가 정리할 수 있도록 실제 폴링 때 넘겨받는다.
      if (restoring) {
        pending = cursors.get(runId)?.pending;
        cursors.delete(runId);
        restored = undefined;
      }
      if (!pending) readRevision = revisionRef.current;
      let stopReason: PreviewStop | undefined;
      let requestingPage = false;
      const pollInterval = 1000;
      let deferredPollAt: number | undefined;
      try {
        const maxBytes = 65536;
        // 복원 시 데몬의 보존 범위(1MiB)를 UTF-8 경계에서 짧아진 페이지까지 읽는다.
        // 이후에는 계속 출력되는 실행이 조회를 독점하지 않도록 기존 한도를 유지한다.
        const pageLimit = restoring || offset === "0" ? Math.ceil(1024 * 1024 / (maxBytes - 3)) : 4;
        for (let i = 0; i < pageLimit && visible(); i++) {
          requestingPage = true;
          // 다른 실행을 잠깐 본 뒤 돌아오면 같은 위치의 조회와 본문 읽기를 이어받는다.
          pending ??= client.missionActivity({ mission_id: id, run_id: runId, after_offset: offset, max_bytes: maxBytes });
          const page = await pending;
          requestingPage = false;
          if (!ownsRequest()) return;
          if (page.complete && !ended) {
            ended = true;
            void useMissionStore.getState().refreshSummaries();
          }
          const advanced = page.next_offset !== offset;
          // 본문 읽기가 늦어지거나 실패해도 보존 범위를 벗어난 출력은 복원하지 않는다.
          const gap = advanced && BigInt(page.next_offset) > BigInt(offset) + BigInt(page.body_ref?.bytes ?? "0");
          if (gap) {
            tail = "";
            if (!stopped && displayed) {
              displayTail();
              setStatus(waitingStatus());
            }
          }
          if (page.complete && page.body_ref && !stopped) setStatus(waitingStatus());
          // 페이지를 기다리던 사이 화면에서 사라졌다면 본문 요청은 복귀 후에만 시작한다.
          // 숨김과 복귀가 연달아 일어나거나 실행이 교체될 수 있어 깨어날 때마다 다시 확인한다.
          deferredPollAt = undefined;
          while (!stopped && page.body_ref && !visible()) {
            deferredPollAt ??= Date.now() + pollInterval;
            await new Promise<void>(resolve => { resumeBody = resolve; });
            resumeBody = undefined;
            if (!ownsRequest()) return;
          }
          // 출처를 바꾼 뒤에는 본문을 새로 읽지 않는다. 만료된 구간은 복귀 시에도 숨긴다.
          if (stopped && page.body_ref) {
            if (page.complete) {
              // 종료는 먼저 반영하고 마지막 본문은 이 실행으로 돌아올 때 같은 참조로 읽는다.
              cursors.set(runId, { offset, tail, failures: 0, missingBody, nextReadAt: 0, revision: readRevision, ended, pending });
            } else if (gap) cursors.set(runId, { offset, tail, failures, missingBody, nextReadAt: 0, revision: readRevision, ended });
            return;
          }
          if (deferredPollAt !== undefined && displayed) setStatus(waitingStatus());
          const body = page.body_ref ? await readArtifactText(client, page.body_ref.id, Number(page.body_ref.bytes)) : "";
          if (!ownsRequest()) return;
          if (body) tail = appendPreviewTail(tail, body, gap);
          offset = page.next_offset;
          if (page.complete) {
            stopReason = "complete";
            break;
          }
          // UTF-8 문자 경계에서 최대 3바이트 일찍 끊긴 페이지도 이어 읽는다.
          const fullPage = Number(page.body_ref?.bytes ?? 0) >= maxBytes - 3;
          if (stopped) {
            // 빈 응답과 이미 읽은 본문도 같은 실행에만 반영한다. 다음 페이지는 복귀 즉시 이어간다.
            cursors.set(runId, {
              offset, tail, failures: 0, revision: readRevision, ended,
              nextReadAt: fullPage ? 0 : deferredPollAt ?? Date.now() + pollInterval,
            });
            return;
          }
          pending = undefined;
          failures = 0;
          missingBody = false;
          // 다음 조회 시각이 이미 지났다면 보류했던 출력만 최신으로 표시하지 않고 한 번 더 읽는다.
          if (!advanced || !page.body_ref) break;
          const overdue = deferredPollAt !== undefined && Date.now() >= deferredPollAt;
          if (!overdue && !fullPage) break;
        }
        restoring = false;
      } catch (cause) {
        // 본문이 사라진 경우에는 같은 위치에서 페이지를 다시 받으면 복구될 수 있다.
        const unavailableBody = !requestingPage && cause instanceof RpcClientError &&
          (cause.code === "CONTENT_EXPIRED" || cause.code === "NOT_FOUND");
        if (cause instanceof RpcClientError && (cause.code === "POLICY_DENIED" || cause.code === "AUTH_REQUIRED" ||
          (requestingPage && cause.code === "NOT_FOUND" && !cause.retryable))) {
          stopReason = { code: cause.code };
          tail = "";
        } else if (missingBody && unavailableBody) {
          // 같은 위치에서 재조회해도 본문이 없으면 수동 갱신으로 전환한다.
          stopReason = { code: "BODY_MISSING" };
        } else {
          if (requestingPage && offset !== "0" && cause instanceof RpcClientError && cause.code === "INVALID_ARGUMENT") {
            offset = "0";
            tail = "";
            missingBody = false;
          }
          if (unavailableBody) missingBody = true;
          failures++;
        }
        // 다른 실행으로 전환해도 아직 인계되지 않은 같은 요청의 오류와 대기 시간을 보존한다.
        if (!stopReason && stopped && ownsRequest()) {
          cursors.set(runId, {
            offset, tail, revision: readRevision, failures, missingBody, ended,
            nextReadAt: Date.now() + syncRetryDelayMs(failures - 1),
          });
        }
      } finally {
        reading = false;
        // 종료 응답은 출처가 바뀌어도 한 번만 저장하고, 현재 화면의 출력은 해당 실행만 갱신한다.
        if (stopReason && ownsRequest()) {
          cursors.set(runId, { offset, tail, failures: 0, nextReadAt: 0, ended, stopped: stopReason });
          if (!ended && stopReason !== "complete" && stopReason.code === "NOT_FOUND") {
            void useMissionStore.getState().refreshSummaries();
          }
        }
        // 새로 저장한 마지막 페이지나 다른 화면이 인계한 요청은 건드리지 않는다.
        if (savedOnStop) delete savedOnStop.pending;
        pending = undefined;
        if (!stopped && session.active && canRead()) {
          // 복원 중 여러 페이지를 받아도 같은 실행의 출력과 최근 문제를 한 번에 반영한다.
          displayTail();
          setStatus(stopReason ?? (failures ? waitingStatus() : "ready"));
          if (stopReason) {
            stop();
          } else {
            // 화면 밖에서 이미 지난 정상 조회 간격은 다시 기다리지 않는다.
            const now = Date.now();
            nextReadAt = failures ? now + syncRetryDelayMs(failures - 1) : deferredPollAt ?? now + pollInterval;
            if (visible()) timer = setTimeout(poll, Math.max(0, nextReadAt - now));
          }
        }
      }
    };
    visibility.poll = poll;
    document.addEventListener("visibilitychange", poll);
    // 출력이 비거나 오류 안내로 바뀌어도 사라지지 않는 카드·상세 패널을 관찰한다.
    const host = statusRef.current?.closest(".mission-list-open, .fleet-inspector, .team-speaker");
    if (host && typeof IntersectionObserver !== "undefined") {
      inView = false;
      observer = new IntersectionObserver(entries => {
        const entry = entries.at(-1);
        if (stopped || !entry || entry.isIntersecting === inView) return;
        inView = entry.isIntersecting;
        void poll();
      });
      observer.observe(host);
    } else {
      // StrictMode에서 바로 정리된 효과는 poll의 stopped 검사로 걸러낸다.
      void Promise.resolve().then(poll);
    }
    return () => {
      if (!stopped && !cursors.has(runId)) {
        savedOnStop = { offset, tail, failures, missingBody, nextReadAt, revision: readRevision, ended, pending };
        cursors.set(runId, savedOnStop);
      }
      stop();
    };
  }, [client, id, runId, session, cursors, statusRef, disconnected, refresh, surface]);
  const preview = useMemo(() => activityPreview(output, t, speech), [output, t, speech]);
  // 새 실행 현황을 기다리는 동안에도 같은 실행의 로그 읽기 위치는 유지한다.
  if (hidden) return null;
  const detailed = surface !== "card";
  if (typeof status === "object") {
    const missing = status.code === "BODY_MISSING";
    const speaker = surface === "team" && missing ? statusRef.current?.closest<HTMLButtonElement>(".team-speaker") : null;
    const refreshButton = <button ref={refreshRef} type="button" aria-describedby={errorId} aria-disabled={disconnected}
        className={speaker ? "team-speaker-review" : undefined}
        onClick={event => {
          // 말풍선은 대화 버튼 안에 있다. 포털의 클릭이 대화까지 열지 않도록 한다.
          if (speaker) event.stopPropagation();
          if (disconnected) return;
          (speaker ?? statusRef.current?.closest<HTMLElement>(".fleet-inspector"))?.focus({ preventScroll: true });
          const saved = cursors.get(runId);
          if (missing && saved) {
            cursors.set(runId, { ...saved, stopped: undefined });
            setStatus(saved.ended ? "finalLoading" : "loading");
          } else {
            cursors.delete(runId);
            setStatus("loading");
          }
          setRefresh(value => value + 1);
        }}>{t("missions.detail.activityRefresh")}</button>;
    return <>
      <span id={errorId} className="muted" role={detailed ? "status" : undefined}>
        {missing && !detailed ? t("missions.fleet.outputMissing", { toggle: t("missions.fleet.liveOutput") })
          : t(previewErrors[status.code])}
      </span>
      {missing && preview.latest && <span className="muted" data-last-output>
        {t("missions.fleet.previousOutput")} · <bdi>{preview.latest}</bdi>
      </span>}
      {surface === "inspector" ? refreshButton : speaker?.parentElement && createPortal(refreshButton, speaker.parentElement)}
    </>;
  }
  if (!disconnected && status !== "ready" && status !== "complete") {
    const loading = status === "loading" || status === "finalLoading";
    if (status === "loading" && !detailed && !preview.latest) return null;
    return <>
      <span className="muted" role={detailed ? "status" : undefined} aria-busy={loading || undefined}>
        {t(previewWaitMessages[status])}
      </span>
      {/* 이전 출력은 실시간 출력이나 새 문제로 표시하지 않는다. */}
      {detailed && preview.latest && <span className="muted" data-last-output>
        {t("missions.fleet.previousOutput")} · <bdi>{preview.latest}</bdi>
      </span>}
    </>;
  }
  if (detailed && !disconnected && !preview.latest) {
    const notice = status === "complete" ? "missions.detail.activityFinishedEmpty" : "missions.fleet.waitingOutput";
    return <span role="status" className="muted">{t(notice)}</span>;
  }
  const issueCount = preview.problemCount > 1
    ? t("missions.fleet.recentIssues", { count: preview.problemCount }) : undefined;
  const issueTitle = (text: string) => issueCount ? issueCount + " · " + text : text;
  return preview.latest ? <>
    {disconnected && <span className="muted">{t("missions.fleet.lastOutput")}</span>}
    {detailed && !disconnected && status === "complete" &&
      <span role="status" className="muted">{t("missions.detail.activityFinished")}</span>}
    <span className="mission-fleet-output" dir="auto" title={preview.isProblem ? issueTitle(preview.latest) : preview.latest}
      data-problem={preview.isProblem || undefined}>
      {preview.isProblem ? <ProblemLine text={preview.latest} heading={issueCount} /> : preview.latest}
    </span>
    {preview.legacyNotice && <small className="muted">{preview.legacyNotice}</small>}
    {preview.earlier && <span className="mission-fleet-recent-issue" title={issueTitle(preview.earlier)}>
      <ProblemLine text={preview.earlier} heading={issueCount ?? t("missions.fleet.recentIssue")} />
    </span>}
  </> : null;
}

// 접은 카드의 조회는 중단하고 같은 실행을 다시 펼칠 때만 읽던 위치에서 이어 간다.
export function useTeamOutputSession(missionId: string, enabled: boolean, roster: readonly { task: Task }[]) {
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(state => state.reconnects);
  const client = getMissionClient();
  const source = `${clientVersion}:${reconnects}:${missionId}`;
  const session = usePreviewSession(client, source, enabled);
  useEffect(() => {
    if (!session.cursors.size) return;
    const active = new Set(roster.map(({ task }) => task.active_run_id));
    for (const id of session.cursors.keys()) if (!active.has(id)) session.cursors.delete(id);
  }, [roster, session]);
  return { missionId, source, client, session };
}

export function TeamOutput({ output, runId }: { output: ReturnType<typeof useTeamOutputSession>; runId: string }) {
  const { missionId, source, client, session } = output;
  const statusRef = useRef<HTMLSpanElement>(null);
  if (!client?.missionActivity) return null;
  return <span ref={statusRef} className="team-bubble">
    <ActivityPreview key={source + ":" + runId} id={missionId} runId={runId} client={client} statusRef={statusRef}
      hidden={false} surface="team" speech session={session} />
  </span>;
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

// 관제에서 본 미션을 모두 상세 동기화 대상으로 등록하지 않고 현재 페이지의 집계만 보관한다.
function useFleetSnapshot(mission: Mission, showOutput: boolean, selectedRunId: string, inspector: boolean) {
  const { id, revision } = mission;
  const semantic = mission.semantic_revision ?? revision;
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  const canRead = useMemo(() => missionReadGuard(client), [client]);
  const [result, setResult] = useState<{
    client: DaemonClient; revision: string; semantic: string; newer?: Mission;
    summary: ReturnType<typeof summarize> | null; retryDelay?: number;
  } | null>(null);
  const snapshot = result?.client === client ? result : null;
  // 시간·활동만 바뀌면 집계는 그대로다. 여러 실행 중 최신 출력을 고를 때만 활동 시각도 필요하다.
  const selected = selectedRunId ? snapshot?.summary?.activityRows.find(run => run.id === selectedRunId) : undefined;
  const multipleRuns = (snapshot?.summary?.live ?? 0) > 1;
  // A checkpoint cannot change the automatic source when at most one
  // process remains. Keep the other logs available for manual selection.
  const trackLatest = showOutput && !selected && !!snapshot?.summary &&
    snapshot.summary.live - snapshot.summary.saving.size > 1;
  // 시간·활동 알림이 자동 재시도 한도를 우회하지 않도록 최종 실패도 같은 상태로 유지한다.
  const sameTasks = snapshot?.revision === revision || !!(snapshot &&
    snapshot.semantic === semantic && BigInt(snapshot.revision) < BigInt(revision));
  const current = sameTasks && (!trackLatest || snapshot?.revision === revision);
  const deferred = useSyncExternalStore(subscribeVisibility, () => !current && document.hidden);
  const pending = useRef<{ client: DaemonClient; id: string; semantic: string; active: boolean } | null>(null);
  const retries = useRef(0);
  useEffect(() => { retries.current = 0; }, [client, id, semantic]);
  useEffect(() => {
    if (disconnected || !current || snapshot?.retryDelay === undefined) return;
    const retry = () => {
      if (document.hidden || !canRead()) return;
      setResult(previous => previous === snapshot ? null : previous);
    };
    const timer = setTimeout(() => {
      if (document.hidden) document.addEventListener("visibilitychange", retry);
      else retry();
    }, snapshot.retryDelay);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", retry);
    };
  }, [snapshot, current, disconnected, canRead]);
  useEffect(() => {
    if (!client) {
      pending.current = null;
      setResult(null);
      return;
    }
    if (disconnected || !canRead() || current) return;
    if (snapshot?.newer && BigInt(snapshot.revision) > BigInt(revision)) {
      upsertMissionSummaries([snapshot.newer]);
      return;
    }
    // 활동 알림이 페이지 수집보다 빨라도 같은 작업 상태의 조회는 끝까지 받는다.
    // 응답이 목록보다 뒤처지면 current 비교로 최신 버전만 한 번 더 조회한다.
    const previous = pending.current;
    if (previous?.client === client && previous.id === id && previous.semantic === semantic) {
      previous.active = true;
      return () => { previous.active = false; };
    }
    // 진행 중인 조회는 마치되 숨겨진 동안 쌓인 변경은 복귀할 때 한 번에 읽는다.
    if (deferred) return;
    const request = { client, id, semantic, active: true };
    pending.current = request;
    const active = () => request.active && canRead();
    void collectSnapshotPages(client, id, active).then(pages => {
      if (!active()) return;
      // 목록 조회 뒤 상태가 바뀌면 스냅샷의 미션과 실행 집계를 같은 버전으로 반영한다.
      const head = pages[0].entities[0];
      const newer = head?.kind === "mission" && head.value.id === id && BigInt(head.value.revision) > BigInt(revision)
        ? head.value : undefined;
      const summary = summarize(pages, newer ?? mission, inspector);
      retries.current = 0;
      pending.current = null;
      setResult({ client, revision: newer?.revision ?? revision,
        semantic: newer ? newer.semantic_revision ?? newer.revision : semantic, newer, summary });
    }).catch(error => {
      if (!active()) return;
      // 만료된 스냅샷은 collectSnapshotPages가 이미 재시도한다.
      const retryDelay = error instanceof RpcClientError && error.retryable &&
        error.code !== "SNAPSHOT_EXPIRED" && retries.current < 2
        ? syncRetryDelayMs(retries.current++) : undefined;
      setResult({ client, revision, semantic, summary: null, retryDelay });
    }).finally(() => {
      if (pending.current === request) pending.current = null;
    });
    return () => { request.active = false; };
  }, [client, id, revision, semantic, snapshot, current, deferred, disconnected, canRead, inspector, mission]);
  // 병렬 실행의 최신 활동을 확인하는 동안에도 유효한 집계는 유지한다.
  const summary = sameTasks ? snapshot?.summary : undefined;
  // 배지와 로그 조회는 같은 실행을 따른다. 갱신 중에는 이미 확인한 실행만 유지하고,
  // 출력을 다시 켜거나 숨긴 창에 복귀하면 최신 실행이 확인될 때까지 기다린다.
  const candidate = showOutput && !deferred ? selected?.id ?? snapshot?.summary?.latestId : undefined;
  // 고정한 동안에는 활동 시각을 갱신하지 않는다. 자동으로 돌아갈 때 이전 출처를 재사용하지 않는다.
  const sourceKey = candidate && (selected ? "selected:" : "latest:") + candidate;
  const [confirmedSource, setConfirmedSource] = useState<string>();
  const runId = current || sourceKey === confirmedSource ? candidate : undefined;
  useEffect(() => { setConfirmedSource(runId ? sourceKey : undefined); }, [runId, sourceKey]);
  const retrying = summary === null && snapshot?.retryDelay !== undefined;
  const retry = useCallback(() => {
    if (!canRead()) return;
    retries.current = 0;
    setResult(previous => previous === snapshot ? null : previous);
  }, [canRead, snapshot]);
  return { client, summary, runId, selected, multipleRuns, retrying, disconnected, reload: retry,
    retry: summary === null && !retrying ? retry : undefined };
}

function SnapshotRetry({ retry, focusTarget, description, count, retryCard }: {
  retry?: () => void;
  focusTarget: () => HTMLElement | null;
  description?: string;
  count?: number;
  retryCard?: string;
}) {
  const { t } = useI18n();
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  const focused = useRef<HTMLElement | null>(null);
  // 상세 패널 안에서 다시 읽을 때는 본문 위치를 유지하고 방향키 탐색을 이어간다.
  const focus = (target: HTMLElement | null) => target?.focus({ preventScroll: count === undefined });
  useLayoutEffect(() => {
    const previous = focused.current;
    if (!previous) return;
    if (retry) {
      focused.current = focusTarget();
      return;
    }
    focused.current = null;
    if (document.activeElement === document.body) focus(previous.isConnected ? previous : focusTarget());
  });
  if (!retry) return null;
  return <div className="fleet-progress-notice">
    <button type="button" data-retry-snapshot data-retry-card={retryCard}
      aria-disabled={disconnected} title={description} aria-description={description}
      onFocus={() => { focused.current = focusTarget(); }}
      onBlur={event => { if (event.relatedTarget) focused.current = null; }}
      onClick={() => {
        if (disconnected) return;
        focus(focusTarget());
        retry();
      }}>
      {count === undefined ? t("missions.fleet.retrySnapshot") : t("missions.fleet.retrySnapshots", { count })}
    </button>
  </div>;
}

type ExecutionProps = {
  mission: Mission;
  continuation?: JSX.Element;
  primaryClis: string;
  showOutput: boolean;
  onDecision?: (id: string) => void;
  onRepair?: (taskId: string) => void;
  onModelChoice?: (target: ModelChoiceTarget) => void;
};

// 복귀 기록에는 탐색에 필요한 ID, 메모 시각과 로그 추적 방식만 남긴다.
export type FleetInspectorPosition = {
  missionId: string;
  // 빈 문자열은 최신 활동 추적이다. 같은 실행도 직접 고정했는지 대화를 따라왔는지 구분한다.
  source?: string;
  followChat?: boolean;
  chat?: FleetChatPosition;
  notes?: NoteVisit;
};
export type FleetInspectorReader = () => FleetInspectorPosition | undefined;
type ReviewPosition = "first" | { request: string; receipt: string | null };

export function InspectorExecutionCounts({ refreshKey, initialPosition, initialReview, readPosition, canReview, focusRequest, afterRequests, ...props }: ExecutionProps & {
  canReview?: () => boolean;
  initialReview?: Decision;
  focusRequest?: boolean;
  afterRequests?: JSX.Element;
  refreshKey: string;
  initialPosition?: FleetInspectorPosition;
  readPosition?: Ref<FleetInspectorReader>;
}) {
  const missionId = props.mission.id;
  const [review, setReview] = useState<Decision | undefined>(initialReview);
  const returnReview = useRef<ReviewPosition | null>(focusRequest ? "first" : null);
  const openReview = canReview && props.onDecision ? (request: Decision) => {
    if (request.mission_id === missionId && canReview()) setReview(request);
  } : undefined;
  const initial = initialPosition?.missionId === missionId ? initialPosition : undefined;
  // null은 고정한 실행이 끝나 자동 추적으로 복귀했다는 안내를 표시하는 동안만 쓴다.
  const [{ source, followChat }, setLog] = useState<{ source?: string | null; followChat?: boolean }>({
    source: initial?.source, followChat: initial?.followChat,
  });
  const selectSource = useCallback((source: string | null | undefined, followChat = false) => {
    setLog({ source, followChat });
  }, []);
  const [pendingChat, setPendingChat] = useState(initial?.chat);
  const [missedChat, setMissedChat] = useState<FleetChatPosition>();
  const [chat, setChat] = useState<FleetRecipient | null>(null);
  const [preview, setPreview] = useState<(FleetRecipient & { arrival?: NoteCursor }) | null>(null);
  // null은 첫 조회에 메모가 없었던 경우다. 메모가 생기기 전에는 복귀 기록을 만들지 않는다.
  const [initialNotes, setInitialNotes] = useState<NoteVisit["initial"] | null | undefined>(initial?.notes?.initial);
  const [bookmarks, setBookmarks] = useState<NoteVisit["bookmarks"]>(() => initial?.notes?.bookmarks ?? new Map());
  const remember = useCallback((runId: string, cursor: NoteCursor, returning = false) => {
    // 대기 메모가 다른 실행으로 이동해도 이후 도착분을 셀 수 있도록 시각과 ID만 기억한다.
    const message = useMissionStore.getState().messages[cursor.latest];
    setBookmarks(previous => rememberNote(previous, runId, cursor, message, returning));
  }, []);
  const [returnRun, setReturnRun] = useState<string>();
  const chatRun = chat?.task.mission_id === props.mission.id ? chat.runId : undefined;
  useImperativeHandle(readPosition, () => () => {
    const recipient = chat && chatRun
      ? fleetChatPosition(chat.task.id, { ...chat, noteCursor: bookmarks.get(chatRun)?.cursor }) : pendingChat;
    const notes = initialNotes ? { initial: initialNotes, bookmarks } : undefined;
    // 대화 상대가 종료된 동안의 임시 출처를 사용자가 지정한 최신 활동 추적으로 저장하지 않는다.
    if (source === null && followChat) return recipient || notes ? { missionId, chat: recipient, notes } : undefined;
    if (source !== undefined || recipient || notes) {
      return { missionId, source: source === null ? "" : source, ...(followChat && { followChat }), chat: recipient, notes };
    }
  }, [missionId, source, followChat, chat, chatRun, pendingChat, bookmarks, initialNotes]);
  const addressPeer = useCallback((target: FleetRecipient) => {
    setPreview(null);
    setMissedChat(undefined);
    if (target.noteCursor) remember(target.runId, target.noteCursor, !target.restored);
    setChat(target);
    // 출력이 꺼져 있거나 아직 실행이 하나여도 다음에 보여 줄 대화 상대를 기억한다.
    if (source === undefined || followChat) selectSource(target.runId, true);
  }, [source, followChat, selectSource, remember]);
  const restoreChat = useCallback((target: FleetRecipient | null) => {
    setPendingChat(undefined);
    if (target) addressPeer(target);
    else {
      setMissedChat(pendingChat);
      setChat(null);
    }
  }, [addressPeer, pendingChat]);
  if (review?.mission_id === missionId && openReview && props.onDecision) {
    return <FleetDecisionReview key={review.id} mission={props.mission} target={review} next={openReview}
      openBoard={props.onDecision} afterRequests={afterRequests} close={() => {
        returnReview.current = { request: review.id, receipt: review.answer_message_id };
        setReview(undefined);
      }} />;
  }
  return <>
    <ExecutionCounts key={refreshKey} {...props} onReview={openReview} source={source} followChat={followChat} onSourceChange={selectSource}
      returnReview={returnReview}
      pendingChat={pendingChat} missedChat={missedChat} onRestoreChat={restoreChat} onReturnRunChange={setReturnRun}
      bookmarks={bookmarks} initialNotes={initialNotes} onInitialNotes={setInitialNotes}
      previewRun={preview?.runId} onPreview={(target, arrival) =>
        setPreview(!arrival && preview?.runId === target.runId ? null : { ...target, arrival })}
      chatRun={chatRun} onChat={target => {
        setPendingChat(undefined);
        if (chatRun === target.runId) setChat(null);
        else addressPeer(target);
      }} />
    {missedChat?.returnChat && <FleetChatReturn missionId={missionId} origin={missedChat.returnChat} onReply={addressPeer} />}
    {preview && preview.task.mission_id === missionId && <FleetNotePreview key={preview.runId}
      mission={props.mission} target={{ ...preview, noteCursor: bookmarks.get(preview.runId)?.cursor }}
      currentChat={chat && chatRun ? { taskId: chat.task.id, runId: chatRun, returnChat: chat.returnChat } : undefined}
      arrival={preview.arrival} lastSeen={bookmarks.get(preview.runId)?.lastSeen}
      refreshKey={chatRun ? undefined : refreshKey} showOutput={props.showOutput}
      onCursor={cursor => remember(preview.runId, cursor)} onReply={addressPeer} close={() => setPreview(null)} />}
    {chat && chatRun && <FleetAgentChat key={chatRun} mission={props.mission}
      target={{ ...chat, noteCursor: bookmarks.get(chatRun)?.cursor }} lastSeen={bookmarks.get(chatRun)?.lastSeen}
      showOutput={props.showOutput} onReply={addressPeer} onCursor={cursor => remember(chatRun, cursor)}
      showRecipientLog={props.showOutput && returnRun === chatRun
        ? () => selectSource(chatRun, true) : undefined}
      refreshKey={refreshKey} onDecision={openReview ? id => {
        const store = useMissionStore.getState();
        const request = store.decisions[id];
        if (request && reviewableRequest(request, store.tasks[chat.task.id], store.runs[chatRun])) openReview(request);
        else props.onDecision?.(id);
      } : props.onDecision} close={() => setChat(null)} />}
  </>;
}

function ExecutionCounts({
  continuation,
  mission, primaryClis, registerWaiting, registerFailure, showOutput, source, onSourceChange, onDecision, onReview, onRepair, onModelChoice, chatRun, onChat,
  pendingChat, missedChat, onRestoreChat, onReturnRunChange, followChat, previewRun, onPreview, bookmarks, initialNotes, onInitialNotes, returnReview,
}: ExecutionProps & {
  onReview?: (request: Decision) => void;
  returnReview?: MutableRefObject<ReviewPosition | null>;
  registerWaiting?: () => () => void;
  registerFailure?: (id: string, retry: () => void) => () => void;
  source?: string | null;
  followChat?: boolean;
  onSourceChange?: (id: string | null | undefined, followChat?: boolean) => void;
  chatRun?: string;
  previewRun?: string;
  onPreview?: (target: FleetRecipient, arrival?: NoteCursor) => void;
  bookmarks?: NoteVisit["bookmarks"];
  initialNotes?: NoteVisit["initial"] | null;
  onInitialNotes?: (notes: NoteVisit["initial"] | null) => void;
  onChat?: (target: FleetRecipient) => void;
  pendingChat?: FleetInspectorPosition["chat"];
  missedChat?: FleetChatPosition;
  onRestoreChat?: (target: FleetRecipient | null) => void;
  onReturnRunChange?: (runId: string | undefined) => void;
}) {
  const { id } = mission;
  const i18n = useI18n();
  const { t, language } = i18n;
  // 복귀할 대화를 확인하기 전에 다른 실행의 최신 로그를 먼저 요청하지 않는다.
  const waitForChat = !!pendingChat && source === undefined;
  const { client, summary: snapshot, runId, selected, multipleRuns, retrying, disconnected, retry, reload } =
    useFleetSnapshot(mission, showOutput && !waitForChat, source ?? "", !!onChat);
  // 연결 전의 완료 수와 기록은 보존하고, 실행·대기·조치 안내는 연결된 동안만 표시한다.
  const summary = disconnected ? undefined : snapshot;
  // The fleet may only have paged RPC results, with no open task tab.
  // Refresh this card when an exit crosses the delay threshold, not per tick.
  const stalledThrough = useSyncExternalStore(subscribeFleetMinute, () => {
    let through = -Infinity;
    if (summary?.saving.size) {
      const cutoff = Date.now() - STALLED_MS;
      for (const ended of summary.saving.values()) {
        if (ended <= cutoff) through = Math.max(through, ended);
      }
    }
    return through;
  }, () => -Infinity);
  const saveLabel = t(stalledThrough > -Infinity ? "missions.process.resultStalled" : "missions.process.savingResult");
  // 처음 연 시점의 최신 메모만 기준으로 남긴다. 새로고침과 로그 변경은 읽음 처리하지 않는다.
  useLayoutEffect(() => {
    if (!onInitialNotes || initialNotes || !summary) return;
    if (initialNotes === null) {
      if (summary.activityRows.some(run => run.peers.length)) onInitialNotes(new Map());
      return;
    }
    const notes = new Map<string, NoteStamp>();
    for (const run of summary.activityRows) if (run.peers[0]) notes.set(run.id, run.peers[0]);
    onInitialNotes(notes.size ? notes : null);
  }, [summary, initialNotes, onInitialNotes]);
  const prefix = useId() + "-fleet-";
  const decisionCount = summary?.decisionCount ?? mission.open_decision_count;
  const statusMission = decisionCount === mission.open_decision_count ? mission : { ...mission, open_decision_count: decisionCount };
  const hasDecisions = missionListGroup(statusMission) === "decision";
  const requests = onDecision && hasDecisions ? summary?.requests ?? [] : [];
  const replyDrafts = useReplyDrafts(mission.id);
  const request = requests[0];
  const draft = onReview && replyDrafts.size ? requests.find(item =>
    item !== request && item.review && item.kind === "product" && replyDrafts.has(item.id)) : undefined;
  const rest = requests.filter(item => item !== request && item !== draft);
  const statusRef = useRef<HTMLSpanElement>(null);
  useKeptScroll(statusRef, ".fleet-inspector", !!summary);
  useLayoutEffect(() => {
    if (!summary || !returnReview?.current) return;
    const destination = returnReview.current;
    returnReview.current = null;
    // 목록을 다시 읽는 동안 사용자가 다른 곳으로 이동했다면 초점을 옮기지 않는다.
    const inspector = statusRef.current?.closest(".fleet-inspector");
    if (!inspector || document.activeElement !== inspector) return;
    const item = destination === "first" ? inspector.querySelector<HTMLButtonElement>("[data-fleet-decision]")
      : Array.from(inspector.querySelectorAll<HTMLButtonElement>("[data-fleet-reply], [data-fleet-draft], [data-fleet-decision]"))
        .find(({ dataset }) => destination.receipt ? dataset.fleetReply === destination.receipt
          : (dataset.fleetDraft ?? dataset.fleetDecision) === destination.request);
    if (!item) return;
    const panel = item.closest("details");
    if (panel) panel.open = true;
    item.focus();
  }, [summary, returnReview]);
  const repair = summary?.repair;
  const repairText = repair ? t("missions.requiredRepair.summary", {
    count: repair.count, cycle: repair.cycle,
    status: repair.blocked ? compactBlockedReason(t, repair.blocked) : t(repair.status),
  }) : "";
  const chooseModel = (target: ModelChoiceTarget, label: string) => (
    <button type="button" key={target.id} className="fleet-open-repair" data-fleet-model={target.id}
      onClick={() => {
        const store = useMissionStore.getState();
        const sync = store.sync[id];
        if (sync?.hasSnapshot && BigInt(sync.revision) >= BigInt(mission.revision) &&
            !sameModelHold(target, store.tasks[target.id])) {
          statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
          reload();
          return;
        }
        onModelChoice?.(target);
      }}>
      <bdi>{label}</bdi><span>{t(target.blocked_code === "provider_rate_limited"
        ? "missions.cost.changeModel" : "missions.board.chooseModel")} →</span>
    </button>
  );
  const [moreOpen, setMoreOpen] = useState(false);
  const { models: assignments, failed: catalogFailed, retry: retryCatalog } =
    useBindingCatalog(requests.flatMap(item => item.nextBindingId ? [item.nextBindingId] : []));
  useEffect(() => {
    if (summary && !rest.length) setMoreOpen(false);
  }, [summary, rest.length]);
  const parallel = !!summary && multipleRuns;
  // 자동 추적 중에는 선택값이 비어 있어도 출력 배지가 다른 담당자로 이동할 수 있다.
  const recipientRun = chatRun && runId && summary?.activityRows.some(
    run => run.id === chatRun && run.task && liveRecipient(mission, run.task, run),
  ) ? chatRun : undefined;
  const returnRun = recipientRun !== runId ? recipientRun : undefined;
  useLayoutEffect(() => {
    onReturnRunChange?.(returnRun);
  }, [onReturnRunChange, returnRun]);
  const unknownTask = t("missions.result.unknownTask");
  const runLabels = useMemo(() => parallel && summary ? missionTitleIds(summary.activityRows, unknownTask) : null,
    [parallel, summary, unknownTask]);
  useLayoutEffect(() => {
    if (!pendingChat || !summary || !onRestoreChat) return;
    const run = summary.activityRows.find(row => row.id === pendingChat.runId);
    const task = run?.task;
    onRestoreChat(run && !summary.saving.has(run.id) && task && task.id === pendingChat.taskId && liveRecipient(mission, task, run)
      ? { task, runId: run.id, cli: run.cli, label: runLabels?.get(run.id), restored: true,
          noteCursor: pendingChat.noteCursor, returnNote: pendingChat.returnNote, returnChat: pendingChat.returnChat } : null);
  }, [pendingChat, summary, mission, onRestoreChat, runLabels]);
  const activeCli = summary && summary.activityRows.find(run => run.cli && !summary.saving.has(run.id))?.cli;
  // The inspector already has a snapshot. Wait until chat opens to load a full conversation.
  const replacement = missedChat && summary && summary.activityRows.find(row => row.task && row.task.id === missedChat.taskId &&
    row.id !== missedChat.runId && !summary.saving.has(row.id) && liveRecipient(mission, row.task, row));
  const currentConnection = missedChat && missionReadGuard(client);
  const pickerRef = useInspectorOutputRef();
  const pinRef = useInspectorOutputRef();
  // 상태 갱신 중에도 선택란은 유지하되 이전 실행 목록은 새 응답이 오기 전까지 숨긴다.
  const pickerVisible = !!onSourceChange && showOutput && !disconnected && (multipleRuns || (!!selected && !followChat));
  useEffect(() => {
    if (!onSourceChange || !summary || selected || source === undefined || source === "") return;
    if (!summary.live) onSourceChange(undefined);
    else if (source) onSourceChange(null, followChat);
  }, [source, summary, selected, followChat, onSourceChange]);
  const options = useMemo(() => {
    if (!pickerVisible || !summary) return [];
    // 활동 알림으로 출력 순서가 바뀌어도 열려 있는 선택 목록의 순서는 유지한다.
    return summary.activityRows.map(run => ({
      id: run.id,
      // 좁은 화면에서 긴 제목이 잘려도 동명 실행은 구분할 수 있게 한다.
      name: [runLabels?.get(run.id), run.cli, run.title || unknownTask].filter(Boolean).join(" · "),
    })).sort((a, b) => a.name.localeCompare(b.name, language) || a.id.localeCompare(b.id));
  }, [pickerVisible, summary, unknownTask, runLabels, language]);
  // 로그 바로 위에 해당 실행을 배치한다. 자동 추적 시에는 집계 순서를 그대로 쓴다.
  const rows = useMemo(() => {
    const runs = summary?.activityRows ?? [];
    return showOutput && selected && summary && selected !== runs.at(-1)
      ? [...runs.filter(run => run !== selected), selected] : runs;
  }, [showOutput, summary, selected]);
  // 열린 대화의 메모는 그 대화에서 넘긴다. 다른 실행은 로그 표시 순서와 무관하게 먼저 온 한 건을 고른다.
  const arrivals = useMemo(() => {
    if (!bookmarks || !initialNotes || !summary) return;
    const counts = new Map<string, number>();
    let total = 0;
    let next: { note: NoteStamp; target: FleetRecipient } | undefined;
    for (const run of summary.activityRows) {
      const task = run.task;
      if (!run.peers.length || run.id === chatRun || !task || summary.saving.has(run.id) || !liveRecipient(mission, task, run)) continue;
      const pending = pendingNotes(run.peers, bookmarks.get(run.id), initialNotes.get(run.id));
      if (!pending) continue;
      counts.set(run.id, pending);
      total += pending;
      const note = run.peers[pending - 1];
      if (!next || newerNote(next.note, note)) {
        next = { note, target: { task, runId: run.id, cli: run.cli, label: runLabels?.get(run.id) } };
      }
    }
    if (!next) return;
    const { task, label } = next.target;
    const name = [task.title || roleLabel(t, task.role), label].filter(Boolean).join(" · ");
    return { counts, total, name, ...next };
  }, [summary, bookmarks, initialNotes, chatRun, mission, runLabels, t]);
  const session = usePreviewSession(client, id, showOutput);
  const { cursors } = session;
  useEffect(() => {
    if (!summary || !cursors.size) return;
    const live = new Set(summary.activityRows.map(run => run.id));
    for (const key of cursors.keys()) if (!live.has(key)) cursors.delete(key);
  }, [summary, cursors]);
  const waiting = mission.state === "running" && mission.phase !== "awaiting_acceptance" && !decisionCount &&
    summary?.live === 0 && summary.counts.waiting > 0 && !summary.counts.attention && !summary.counts.running;
  useLayoutEffect(() => {
    if (waiting) return registerWaiting?.();
  }, [waiting, registerWaiting]);
  useLayoutEffect(() => {
    if (retry) return registerFailure?.(id, retry);
  }, [id, retry, registerFailure]);
  const errorText = disconnected ? t("missions.office.offline")
    : !client ? t("missions.fleet.error") : retry ? t("missions.fleet.snapshotError") : null;
  const completed = snapshot && t("missions.team.doneCount", { count: snapshot.done }) +
    (snapshot.total > 0 ? ` / ${snapshot.total}` : "");
  const snapshotFailure = snapshot?.runFailure;
  // 실패 종료 시 데몬이 실행 오류를 미션에 복사한다. 여러 실패 중 어느 실행인지 추측하지 않는다.
  const matchingFailure = snapshot?.failedTasks === 1 && (!mission.failure_code || snapshotFailure?.code === mission.failure_code)
    ? snapshotFailure : undefined;
  const setupFailure = !mission.failure_code || mission.failure_code === snapshot?.commonFailureCode
    ? snapshot?.commonSetupFailure : null;
  const failedBinding = matchingFailure?.authBinding;
  const code = mission.failure_code ?? snapshot?.commonFailureCode;
  const error = mission.state === "failed" && code ? missionFailureSummary(t, code) : null;
  const openRequest = (requestId: string, run?: { id: string; task_id: string }) => {
    const store = useMissionStore.getState();
    const latest = store.decisions[requestId];
    const sync = store.sync[id];
    const current = sync?.hasSnapshot && BigInt(sync.revision) >= BigInt(mission.revision);
    const task = run && store.tasks[run.task_id];
    const reassigned = current && run && (!task || !latest || latest.requesting_run_id !== run.id ||
      task.active_run_id !== run.id || !matchesTaskInput(task, latest));
    const superseded = current && !selectOpenDecisions(store, id).some(item => item.id === requestId);
    if (reassigned || superseded || (latest && (latest.mission_id !== id || latest.state !== "open" ||
        !isCurrentRequest(latest, taskId => store.tasks[taskId])))) {
      statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
      reload();
      return;
    }
    const review = requests.find(item => item.id === requestId)?.review;
    if (onReview && review) onReview(review);
    else onDecision?.(requestId);
  };
  const decisionButton = (item: FleetRequest) => {
    const author = [item.failure && "#" + item.failure.number, item.role && roleLabel(t, item.role), item.task].filter(Boolean).join(" · ");
    const next = item.nextBindingId ? assignments?.get(item.nextBindingId) : null;
    // A CLI name, not the LLM: it is compared with `priorAuth`, and a sign-in belongs to the CLI.
    const recipientCli = item.nextBindingId ? next && runtimeNames[next.runtime] : item.cli;
    // 대용량 변경 요청은 전체 결정을 열었을 때 읽는다.
    const preview = showOutput && (item === request || moreOpen) ? item.question : null;
    const resume = item === request && item.kind === "product" && replyDrafts.has(item.id);
    return <button type="button" key={item.id} className="fleet-open-decision"
      data-fleet-decision={item.id}
      data-fleet-draft={resume ? item.id : undefined}
      onClick={() => openRequest(item.id)}>
      <b>{item.blocking && t("missions.decision.blocking") + " · "}
        {item.failure?.run ? failureAttemptLabel(t, item.failure.run)
          : t(item.reconciled ? "missions.recovery.summary" : `missions.banner.kind.${item.kind}`)}</b>
      <bdi>{author}{author && (item.cli || item.nextBindingId) && " · "}
        <RequestModels cli={item.cli} authorAssignment={item.authorAssignment}
          authorProvider={item.authorProvider} next={item.nextBindingId ? next ?? null : undefined} /></bdi>
      <time dateTime={item.createdAt}>{formatClock(item.createdAt)}</time>
      <span>{t(item.failure ? "missions.board.recoveryOptions"
        : item.repairId && item.kind === "plan" ? "missions.requiredRepair.review"
        : item.kind === "approval" ? "missions.talk.reviewApproval"
        : item.kind === "product" && replyDrafts.has(item.id) ? "missions.decision.resumeDraft"
        : onReview && item.review ? "missions.office.answerHere" : "missions.board.decide")} →</span>
      {preview && <RequestPreview kind={item.kind} question={preview}
        priorAuth={recipientCli && recipientCli !== item.priorAuth ? item.priorAuth : undefined} />}
    </button>;
  };
  const showInput = mission.state === "running" && !!summary?.inputCount;
  const savingOnly = summary?.saving.size && summary.saving.size === summary.live && !decisionCount && mission.state === "running";
  const missionStatus = <FleetMissionStatus mission={statusMission} awaitingOnly={showInput && summary?.awaitingOnly}
    // 작업 상세에는 결과를 바로 여는 단추가 있다.
    saving={savingOnly ? saveLabel : undefined} resultHint={!onChat} />;
  const stats = snapshot && <>
    {snapshot.pastClis && <span>{t("missions.list.cliHistory", { names: snapshot.pastClis })}</span>}
    {!registerWaiting && <span className="fleet-usage">
      {t("missions.fleet.tokens", {
        input: snapshot.usage.input.toLocaleString(language),
        output: snapshot.usage.output.toLocaleString(language),
      })}
      {(snapshot.usage.unknownInput > 0 || snapshot.usage.unknownOutput > 0) && " · " + t("missions.fleet.partial")}
    </span>}
    {summary && <span className="mission-fleet-lanes">
      {lanes.map(lane => <span key={lane} data-lane={summary.counts[lane] ? lane : undefined}
        className={lane === "attention" && summary.counts.attention ? "mission-list-decisions" : undefined}>
        {t("missions.board." + lane)} <b>{summary.counts[lane]}</b>
      </span>)}
    </span>}
  </>;
  return <>
    {onChat ? <div className="fleet-overview-status">{missionStatus}</div> : missionStatus}
    {mission.state === "failed" && (
      <span className="mission-list-decisions" data-failed-task-id={summary ? matchingFailure?.taskId : undefined}>
        {matchingFailure && `${matchingFailure.title} · ${t("missions.board.lastRun")} · ${t("missions.team.attempt", { n: matchingFailure.attempt })} · `}
        {setupFailure
          ? t(setupFailure, { missionId: mission.id, path: mission.repository_path, commit: mission.base_oid.slice(0, 12) })
          : matchingFailure?.repeatedInternal ? t("missions.detail.repeatedInternal")
          : error ? error.message
          : snapshot && snapshot.failedTasks > 1 ? t("missions.fleet.multipleFailures", { count: snapshot.failedTasks })
          : snapshot && t("missions.outcome.failedNoCode")}{" "}
        {error?.action === "login" && <>{failedBinding && matchingFailure?.assignedId && failedBinding.id !== matchingFailure.assignedId
          ? t("missions.talk.authHistory", { runtime: runtimeNames[failedBinding.runtime] })
          : authRecoveryHint(failedBinding ?? null, language)}{" "}</>}
        {!continuation && (error?.action === "change_model"
          ? t("missions.fleet.changeModel", { action: t("missions.outcome.sameGoal"), team: t("missions.create.team") })
          : t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") }))}
      </span>
    )}
    {continuation && <div className="fleet-continue">
      {continuation}
      {mission.state === "failed" && summary && matchingFailure && onRepair &&
        <button type="button" key={matchingFailure.taskId} data-fleet-failure={matchingFailure.taskId}
          onClick={() => onRepair(matchingFailure.taskId)}>{t("missions.fleet.inspectFailure")}</button>}
    </div>}
    {/* 포커스된 카드의 조회 상태만 알리고 실시간 출력은 반복해서 읽지 않는다. */}
    <span ref={statusRef} data-execution-status aria-atomic="true" aria-live={registerFailure ? undefined : "polite"}
      className={errorText ? "mission-list-decisions" : !summary ? "muted" : undefined}>
      {errorText ?? (retrying ? t("missions.fleet.retrying") : !summary ? t("missions.fleet.loading") :
        <strong>{summary.saving.size ? <>
          {t("missions.team.liveCount", { count: summary.executing })} · {saveLabel} {summary.saving.size}
          {showInput && <> · {t("missions.flow.waitingTasks", { count: summary.inputCount })}</>}
        </> : showInput ? <>
          {summary.executing > 0 && <>{t("missions.flow.runningTasks", { count: summary.executing })} · </>}
          <span className="mission-list-decisions">{t("missions.flow.waitingTasks", { count: summary.inputCount })}</span>
        </> : t("missions.team.liveCount", { count: summary.live })} · {completed}</strong>)}
      {disconnected && completed && ` · ${completed}`}
    </span>
    {!registerFailure && <SnapshotRetry retry={retry}
      focusTarget={() => statusRef.current?.closest<HTMLElement>(".fleet-inspector") ?? null} />}
    {snapshot && snapshot.total > 0 && (
      <span aria-hidden="true" className="mission-fleet-progress">
        <span style={{ width: `${100 * snapshot.done / snapshot.total}%` }} />
      </span>
    )}
    {missedChat && onChat && <ResumeAgentChat task={replacement?.task}
      model={replacement ? [replacement.cli, replacement.observedModel || replacement.requestedModel || replacement.assignedModel,
        replacement.effort && "Effort " + replacement.effort].filter(Boolean).join(" · ") : undefined}
      open={() => {
        if (!replacement?.task || !currentConnection?.()) return;
        const store = useMissionStore.getState();
        const sync = store.sync[id];
        const current = store.tasks[missedChat.taskId];
        if (sync?.hasSnapshot && BigInt(sync.revision) >= BigInt(mission.revision) &&
            (!current || !liveRecipient(mission, current, replacement))) {
          statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
          reload();
          return;
        }
        onChat({ task: replacement.task, runId: replacement.id, label: runLabels?.get(replacement.id), cli: replacement.cli,
          returnNote: missedChat.returnNote?.taskId !== missedChat.taskId ? missedChat.returnNote : undefined,
          returnChat: missedChat.returnChat?.taskId !== missedChat.taskId ? missedChat.returnChat : undefined });
      }} />}
    {summary && <>
      {catalogFailed && <div className="mission-catalog-error" role="alert">
        {t("missions.office.catalogError")}
        <button type="button" onClick={() => {
          // 다시 읽는 동안 단추가 사라진다 — 초점은 검사기에 둔다.
          statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
          retryCatalog();
        }}>{t("missions.detail.refreshBindings")}</button>
      </div>}
      {request && decisionButton(request)}
      {draft && <button type="button" className="link fleet-resume-reply" data-fleet-draft={draft.id}
        onClick={() => openRequest(draft.id)}>
        {[t("missions.decision.resumeDraft"), draft.role && roleLabel(t, draft.role), draft.task].filter(Boolean).join(" · ")} →
      </button>}
      {onReview && summary.replyIssues.length > 0 &&
        <details className="reply-issues fleet-reply-issues" onKeyDown={event => {
          if (!event.currentTarget.open || event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
          event.preventDefault();
          if (event.repeat) return;
          event.currentTarget.open = false;
          event.currentTarget.querySelector("summary")?.focus();
        }}>
          <summary>{t("missions.office.replyIssues", { count: summary.replyIssues.length })}</summary>
          <div>{summary.replyIssues.map(({ message, task, decision }) =>
            <button type="button" key={message.id} data-fleet-reply={message.id}
              onClick={() => onReview(decision)}>
              <strong>#{task.ordinal + 1} {roleLabel(t, task.role)} · {task.title}</strong>
              <small>{formatClock(message.created_at)} · {t(savedReplyLabel(decision))} · {t(deliveryLabelKey(message.delivery))} →</small>
            </button>)}</div>
        </details>}
      {repair && request?.repairId !== repair.id && (repair.modelChoice && onModelChoice
        ? chooseModel(repair.modelChoice, repairText)
        : onRepair
        ? <button type="button" key={repair.id} className="fleet-open-repair" data-repair-task={repair.id}
          onClick={() => onRepair(repair.id)}>
          {repairText}<span>{t("missions.requiredRepair.view")} →</span>
        </button>
        : <span className="fleet-repair">{repairText}</span>)}
      {rest.length > 0 && <details className="fleet-other-requests" open={moreOpen}
        onToggle={event => setMoreOpen(event.currentTarget.open)}>
        <summary>{moreRequestsLabel(t, rest, replyDrafts)}</summary>
        {rest.map(decisionButton)}
      </details>}
      {!request && mission.state === "running" && summary.awaitingInput && (
        <span className="mission-list-decisions">
          {t("missions.fleet.awaitingInput", { task: summary.awaitingInput.title,
            action: t(summary.awaitingInput.approval ? "missions.talk.reviewApproval" : "missions.board.decide") })}
        </span>
      )}
      {mission.state === "running" && summary.awaitingReview && (
        <span className="muted">
          {t("missions.fleet.reviewTask", { task: summary.awaitingReview, status: t("missions.taskStatus.awaitingReview") })}
        </span>
      )}
      {summary.blocked?.modelChoice
        ? onModelChoice
          ? chooseModel(summary.blocked.modelChoice, summary.blocked.title + " · " + compactBlockedReason(t, summary.blocked.modelChoice.blocked_code))
          : <span className="mission-list-decisions"><bdi>{summary.blocked.title}</bdi> · {compactBlockedReason(t, summary.blocked.modelChoice.blocked_code)}</span>
        : summary.blocked && (mission.state === "running" || summary.blocked.unresolved) && (
        <span className="mission-list-decisions">
          {summary.blocked.unresolved && `${runStateLabel(t, summary.blocked.unresolved)} · `}
          {summary.blocked.reconciled && !onDecision && `${t("missions.recovery.summary")} · `}
          {t("missions.fleet.blockedTask", {
            task: summary.blocked.title,
            action: t(summary.blocked.needsDecision ? "missions.board.decide" : "missions.board.blockedDetails"),
          })}
        </span>
      )}
      {!request && hasDecisions &&
        !(mission.state === "running" && (summary.awaitingInput || summary.blocked?.needsDecision)) && (
          <span className="mission-list-decisions">
            {t("missions.fleet.openDecision", { action: t("missions.banner.open") })}
          </span>
        )}
      {mission.state === "running" && !decisionCount && mission.phase === "planning" && mission.plan_revision === 0 &&
        !summary.hasTasks && summary.live === 0 && (
          <span className="muted">{t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") })}</span>
        )}
      {mission.state === "running" && mission.phase !== "awaiting_acceptance" && summary.live > 0 && summary.readyTask && (
        <span className="muted">{t("missions.fleet.readyTask", {
          task: summary.readyTask, section: t("missions.board.waiting"),
        })}</span>
      )}
      {mission.state === "running" && mission.phase !== "awaiting_acceptance" && summary.live > 0 &&
        summary.waitingTask && !summary.runningParent && (
          <span className="muted">{t("missions.fleet.plannedTask", {
            task: summary.waitingTask, section: t("missions.board.waiting"),
          })}</span>
        )}
      {mission.state === "running" && summary.waitingTask && summary.runningParent && (
        <span className="muted">{t("missions.fleet.waitingDependency", {
          task: summary.waitingTask, parent: summary.runningParent, section: t("missions.board.requires"),
        })}</span>
      )}
      {mission.state === "running" && summary.automaticWait && (onModelChoice && !request &&
        canOpenModelChoice(mission, { task: summary.automaticWait })
        ? chooseModel(modelChoiceTarget(summary.automaticWait),
          `#${summary.automaticWait.ordinal + 1} ${summary.automaticWait.title} · ${automaticWaitText(summary.automaticWait, i18n)}`)
        : <AutomaticWaitSummary task={summary.automaticWait} />)}
      {waiting && !summary.automaticWait && !repair && <span><strong>{t("missions.board.waiting")}</strong> · {t("missions.fleet.waitingTasks")}</span>}
      {!parallel && activeCli && <span>CLI · {activeCli}</span>}
      {!activeCli && (summary.live > 0 || !summary.pastClis) && primaryClis &&
        <span>{t("missions.list.primaryCli", { names: primaryClis })}</span>}
    </>}
    {!onChat && stats}
    {pickerVisible && <div className="fleet-output-picker">
      <div className="fleet-output-heading">
        <label htmlFor={prefix + "source"}>{t("missions.fleet.outputSource")}</label>
        {parallel && selected && recipientRun &&
          <label className="fleet-log-pin">
            <input ref={pinRef} type="checkbox" checked={!followChat}
              onChange={event => {
                if (event.currentTarget.checked) onSourceChange(selected.id);
                else onSourceChange(recipientRun, true);
              }} />
            {t("missions.fleet.pinChatLog")}
          </label>}
      </div>
      <select id={prefix + "source"} ref={pickerRef} value={selected?.id ?? ""} aria-busy={!summary || undefined}
        onChange={event => { if (summary) onSourceChange(event.currentTarget.value); }}>
        {!summary ? <option value={selected?.id ?? ""}>{t("missions.fleet.loading")}</option> : <>
          <option value="">{t("missions.fleet.followLatest")}</option>
          {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </>}
      </select>
    </div>}
    {summary && <>
      {source === null && showOutput && summary.live > 0 &&
        <span role="status" className="muted">{t("missions.fleet.followResumed")}</span>}
      {onChat && rows.length > 0 && <DeskSymbols prefix={prefix} />}
      {rows.map(run => {
        const source = parallel && run.id === runId;
        const label = runLabels?.get(run.id);
        const title = run.title || (parallel ? unknownTask : "");
        const task = run.task;
        const sourceTag = source && <><strong className="mission-fleet-log-source">{t("missions.fleet.outputSource")}</strong>{" "}</>;
        const cli = parallel && run.cli && <><bdi>{run.cli}</bdi> · </>;
        const taskLabel = <>
          {title && <> · <bdi>{title}</bdi></>}
          {label && <> · <bdi dir="ltr" title={run.id}>{label}</bdi></>}
        </>;
        const modelName = run.observedModel || run.requestedModel || run.assignedModel;
        const modelLabel = run.observedModel ? "missions.detail.model"
          : run.requestedModel ? "missions.office.requestedModel" : "missions.office.assignedModel";
        const model = <>{modelName && ` · ${t(modelLabel)} · ${modelName}`}{run.effort && " · Effort " + run.effort}</>;
        const { input, waitingForInput } = run;
        const ended = summary.saving.get(run.id);
        const state = ended !== undefined ? t(ended <= stalledThrough ? "missions.process.resultStalled" : "missions.process.savingResult")
          : waitingForInput && input && input.count > 1 ? t("missions.tabBadge.decision", { count: input.count })
          : runStateLabel(t, waitingForInput ? "awaiting_input" : run.state);
        if (ended !== undefined || !onChat || !task || !liveRecipient(mission, task, run)) {
          return <span key={run.id} data-fleet-run={run.id} className={parallel ? "mission-fleet-run" : undefined}>
            {sourceTag}{cli}{state}{ended === undefined && <StalledMark runId={run.id} />}{taskLabel}{model}
          </span>;
        }
        const role = roleLabel(t, task.role);
        const name = [role, title || unknownTask, label].filter(Boolean).join(" · ");
        const target = { task, runId: run.id, label, cli: run.cli };
        const selectedChat = chatRun === run.id;
        const pending = arrivals?.counts.get(run.id) ?? 0;
        const noteLabel = t("missions.talk.noteCount", { count: run.peers.length }) +
          (pending ? " · " + t("missions.talk.newPeers", { count: pending }) : "");
        const action = t(input?.kind === "approval" ? "missions.talk.reviewApproval" : "missions.talk.answer");
        const issue = run.issue;
        const reviewLabel = issue && deliveryReviewLabel(t, showOutput, issue.count);
        return <div key={run.id} data-fleet-run={run.id} className="fleet-agent-run"
          style={fleetShell(task.binding_id ?? task.id)} data-chatting={selectedChat || undefined}>
          <DeskFigure compact role={task.role ?? undefined} prefix={prefix} />
          <div className="fleet-agent-info">
            <strong>{sourceTag}{role}{taskLabel}</strong>
            <small className="muted">{cli}{state}<StalledMark runId={run.id} />{model}
              {!selectedChat && mission.state === "running" && run.timing && <> · {t(run.timing)}</>}
            </small>
            {!selectedChat && run.last && <small data-delivery={run.last.delivery}>
              {instructionReceipt(t, run.last, run.last.queued)}
            </small>}
          </div>
          <div className="fleet-agent-actions">
            <FleetChatButton task={task} name={name} selected={selectedChat} toggle={() => onChat(target)} />
            {input && onDecision && <button key={input.id} type="button" data-fleet-request={input.id} aria-label={action + " · " + name}
              onClick={() => openRequest(input.id, run)}>{action}</button>}
          </div>
          {!selectedChat && onPreview && run.peers.length > 0 &&
            <button type="button" className="link fleet-notes-action" data-fresh={pending > 0 || undefined}
              aria-expanded={previewRun === run.id} aria-label={noteLabel + " · " + name}
              onClick={() => onPreview(target)}>{noteLabel}</button>}
          {!selectedChat && issue && <button type="button" key={issue.id} className="link fleet-delivery-action"
            aria-label={reviewLabel + " · " + name}
            onClick={() => onChat({ ...target, reviewId: issue.id })}>
            {reviewLabel} →
          </button>}
        </div>;
      })}
    </>}
    {onSourceChange && showOutput && parallel && !runId &&
      <span className="muted" role="status" aria-busy="true">{t("missions.detail.activityLoading")}</span>}
    {client && runId && <ActivityPreview key={runId} client={client} id={id} runId={runId} revision={mission.revision}
      surface={onSourceChange ? "inspector" : "card"} speech={runId === chatRun}
      hidden={!snapshot} session={session} statusRef={statusRef} />}
    {onPreview && arrivals && <button type="button" className="fleet-next-note" key={arrivals.note.id}
      title={t("missions.talk.openArrival", { name: arrivals.name })}
      onClick={() => onPreview(arrivals.target, { id: arrivals.note.id, latest: arrivals.note.id })}>
      <span role="status">{t(chatRun ? "missions.talk.otherNotes" : "missions.talk.newPeers", { count: arrivals.total })}</span>
      <bdi>{t("missions.fleet.nextNote", { name: arrivals.name })}</bdi>
    </button>}
    {onChat && stats && <details className="fleet-run-stats">
      <summary>{t("missions.fleet.runStats")}</summary>
      <div>{stats}</div>
    </details>}
  </>;
}

export function FleetMissionStatus({ mission, awaitingOnly, saving, resultHint = true }: {
  mission: Mission; awaitingOnly?: boolean; saving?: string; resultHint?: boolean;
}) {
  const { t } = useI18n();
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  const state = t(missionStateLabelKey(mission.state));
  const attention = fleetAttention(mission);
  return <>
    <span className="mission-fleet-state" data-attention={attention ?? undefined}>
      {attention === "decision" && !awaitingOnly && <strong>{t("missions.list.group.decision")} · </strong>}
      {disconnected ? t("missions.fleet.lastKnownState", { state }) : awaitingOnly ? t("missions.taskStatus.awaitingInput") : saving ?? state}
      {mission.state === "draft"
        ? ` · ${t("missions.fleet.startDraft", { start: t("missions.draft.start") })}`
        : !awaitingOnly && !isFinishedMissionState(mission.state) && ` · ${t(phaseLabelKey(mission.phase))}`}
    </span>
    {attention === "acceptance" && resultHint && (
      <span className="mission-list-decisions">
        {t("missions.fleet.reviewResult", { result: t("missions.result.title") })}
      </span>
    )}
    <span className={mission.open_decision_count ? "mission-list-decisions" : "muted"}>
      {mission.policy.full_access && <span className="mission-full-access">{t("missions.create.fullAccess")}</span>}
      {t("missions.team.decisionCount", { count: mission.open_decision_count })} · {t("missions.create.parallel")} {mission.policy.max_parallel_runs}
    </span>
  </>;
}

export function MissionFleet({ missions, page, onPage, onOpen, cliByBinding, showOutput }: {
  missions: Mission[];
  showOutput: boolean;
  cliByBinding: ReadonlyMap<string, string> | null;
  page: number;
  onPage: (page: number) => void;
  onOpen: (mission: Mission, focusTaskId?: string) => void;
}) {
  const { t } = useI18n();
  const descriptionPrefix = useId();
  const total = Math.ceil(missions.length / FLEET_PAGE_SIZE);
  const index = Math.min(page, total - 1);
  const visible = missions.slice(index * FLEET_PAGE_SIZE, (index + 1) * FLEET_PAGE_SIZE);
  // 할 일 상태는 현재 페이지의 스냅샷에만 있다. 전체 필터 건수와 구분한다.
  const [waitingCount, setWaitingCount] = useState(0);
  const registerWaiting = useCallback(() => {
    setWaitingCount(count => count + 1);
    return () => setWaitingCount(count => count - 1);
  }, []);
  // 관리 카드는 자체가 버튼이므로 실패한 카드의 재조회는 격자 밖에서 제공한다.
  const [failures, setFailures] = useState(() => new Map<string, () => void>());
  const registerFailure = useCallback((id: string, retry: () => void) => {
    setFailures(previous => new Map(previous).set(id, retry));
    return () => setFailures(previous => {
      const next = new Map(previous);
      next.delete(id);
      return next;
    });
  }, []);
  const failed = visible.filter(m => failures.has(m.id));
  const firstFailed = failed.length ? visible.indexOf(failed[0]) : 0;
  // 다른 페이지에 같은 이름의 저장소가 있어도 관리 대상을 경로로 구분한다.
  const fallbackTitle = t("missions.tabTitle");
  // 같은 필터로 돌아오면 전체 페이지의 중복 판정을 재사용한다. 검색·요약 갱신 시 결과 배열이 바뀐다.
  const labelsByList = useMemo(() => new WeakMap<Mission[], {
    paths: Map<string, string | null>; showId: Set<string>;
  }>(), [fallbackTitle]);
  const { paths, showId } = useMemo(() => {
    const cached = labelsByList.get(missions);
    if (cached) return cached;
    const byName = new Map<string, string | null>();
    const firstByLabel = new Map<string, string>();
    const showId = new Set<string>();
    for (const { repository_path, title, id } of missions) {
      const name = repositoryName(repository_path);
      const previous = byName.get(name);
      byName.set(name, previous === undefined || previous === repository_path ? repository_path : null);
      const label = JSON.stringify([title || fallbackTitle, repository_path]);
      const first = firstByLabel.get(label);
      if (first === undefined) firstByLabel.set(label, id);
      else showId.add(first).add(id);
    }
    const labels = { paths: byName, showId };
    labelsByList.set(missions, labels);
    return labels;
  }, [missions, fallbackTitle, labelsByList]);
  function repositoryLabel(path: string) {
    const name = repositoryName(path);
    return paths.get(name) === null
      ? <span>{path}</span>
      : <span className="mission-list-repo" title={path}>{name}</span>;
  }
  const grid = useRef<HTMLDivElement>(null);
  // 작업별 요약만 보고 있을 때는 화면 밖의 실행 내역을 따로 조회하지 않는다.
  const [activated, setActivated] = useState(false);
  useLayoutEffect(() => {
    if (activated || !grid.current) return;
    const dialog = grid.current.closest('.mission-fleet-page, [role="dialog"]');
    const bottom = dialog?.getBoundingClientRect().bottom || window.innerHeight;
    if (typeof IntersectionObserver === "undefined" || grid.current.getBoundingClientRect().top < bottom) {
      setActivated(true);
      return;
    }
    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) setActivated(true);
    });
    observer.observe(grid.current);
    return () => observer.disconnect();
  }, [activated]);
  const movePage = (button: HTMLButtonElement, target: number) => {
    if (target < 0 || target >= total) return;
    if (document.activeElement === button && (target === 0 || target === total - 1)) {
      // 경계에서 누른 버튼이 비활성화되면 새 페이지의 첫 카드에서 탐색을 이어 간다.
      flushSync(() => onPage(target));
      grid.current?.querySelector<HTMLButtonElement>(".mission-list-open")?.focus();
    } else {
      onPage(target);
    }
  };
  return <>
    {total > 1 && <nav className="mission-fleet-pages" aria-label={t("missions.fleet.title")}>
      <button type="button" disabled={!index}
        aria-label={index ? t("missions.fleet.pageTarget", { action: t("missions.fleet.previous"), page: index }) : undefined}
        onClick={event => movePage(event.currentTarget, index - 1)}>{t("missions.fleet.previous")}</button>
      <span role="status">{index + 1} / {total}</span>
      <button type="button" disabled={index === total - 1}
        aria-label={index < total - 1 ? t("missions.fleet.pageTarget", { action: t("missions.fleet.next"), page: index + 2 }) : undefined}
        onClick={event => movePage(event.currentTarget, index + 1)}>{t("missions.fleet.next")}</button>
    </nav>}
    {waitingCount > 0 && <div role="status" data-testid="fleet-page-summary">
      {t("missions.fleet.pageSummary", {
        running: visible.filter(m => isRunningMissionState(m.state)).length,
        waiting: waitingCount,
        failed: visible.filter(m => m.state === "failed").length,
      })}
    </div>}
    <SnapshotRetry count={failed.length} retryCard={failed[0]?.id}
      description={failed.map(m => [m.title || fallbackTitle, m.repository_path, m.id].join(" · ")).join(", ")}
      focusTarget={() => grid.current?.querySelectorAll<HTMLButtonElement>(".mission-list-open")[firstFailed] ?? null}
      retry={failed.length ? () => { for (const mission of failed) failures.get(mission.id)?.(); } : undefined} />
    <div ref={grid} className="mission-fleet-grid">
      {visible.map(mission => {
        return <button key={mission.id} type="button" className="mission-list-open" data-mission-id={mission.id}
          aria-label={[mission.title || fallbackTitle, mission.repository_path,
            ...(showId.has(mission.id) ? [mission.id] : []), t("missions.workspace.board"), t("missions.board.manage")].join(" · ")}
          aria-describedby={descriptionPrefix + mission.id}
          onFocus={event => event.currentTarget.querySelector("[data-execution-status]")?.setAttribute("aria-live", "polite")}
          onBlur={event => event.currentTarget.querySelector("[data-execution-status]")?.removeAttribute("aria-live")}
          onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
          onClick={event => {
            const failure = event.currentTarget.querySelector<HTMLElement>("[data-failed-task-id]");
            onOpen(mission, failure?.dataset.failedTaskId);
          }}>
          <strong className="mission-list-title" title={mission.title}>{mission.title || fallbackTitle}</strong>
          {repositoryLabel(mission.repository_path)}
          {showId.has(mission.id) && <span className="muted">ID · {mission.id}</span>}
          <span id={descriptionPrefix + mission.id} style={{ display: "contents" }}>
            {!activated ? <FleetMissionStatus mission={mission} /> : <ExecutionCounts mission={mission} primaryClis={primaryCliNames(mission, cliByBinding)}
              registerWaiting={registerWaiting} registerFailure={registerFailure} showOutput={showOutput} />}
          </span>
          <span className="mission-fleet-link">{t("missions.workspace.board")} →</span>
        </button>;
      })}
    </div>
  </>;
}
