import { useCallback, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type Ref, type RefObject } from "react";
import { flushSync } from "react-dom";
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
import { missionError } from "./errors";
import { RequestPreview } from "./ChatRequests";
import { summarizeUsage } from "./costs";
import { FleetAgentChat, FleetChatButton, FleetChatReturn, FleetNotePreview, type FleetRecipient } from "./FleetAgentChat";
import { liveRecipient } from "./messageSubmission";
import { fleetShell } from "./fleetShell";
import {
  fleetChatPosition, fleetInboxes, instructionReceipt, newerNote, pendingNotes, rememberNote,
  type FleetChatPosition, type NoteCursor, type NoteStamp, type NoteVisit,
} from "./fleetInbox";
import { missionStateLabelKey, missionTitleIds, phaseLabelKey, primaryCliNames, roleLabel, runCliNames, runStateLabel, runtimeNames } from "./labels";
import { missionReadGuard, syncRetryDelayMs, useMissionConnectionStore } from "./missionConnection";
import { fleetAttention, isFinishedMissionState, missionListGroup, repositoryName } from "./missionStatus";
import { laneFor, lanes, waitsForDependency } from "./orchestrationLanes";
import { AutomaticWaitSummary } from "./RateLimitNotice";
import { isCurrentRequest, isReturnedQuestion, LIVE_RUN_STATES, matchesTaskInput, requestOrder,
  selectPriorAuthFailure, selectPrimaryRun, taskDecisions } from "./selectors";
import { usePendingBindings } from "./usePendingBinding";
import { collectSnapshotPages, upsertMissionSummaries, useMissionStore } from "./store";
import { formatClock } from "./viewUtils";

export const FLEET_PAGE_SIZE = 6;

function summarize(pages: SnapshotPage[], missionId: string, inspector: boolean) {
  const tasks: Task[] = [];
  const requests: Decision[] = [];
  const messages: Message[] = [];
  const answers = new Set<string>();
  const activeRuns: Run[] = [];
  const pastRuns: Run[] = [];
  let latest: Run | null = null;
  for (const page of pages) {
    for (const entity of page.entities) {
      if (inspector && entity.kind === "message" && entity.value.role !== "system" && entity.value.target_task_id) {
        messages.push(entity.value);
      }
      if (inspector && entity.kind === "decision" && entity.value.mission_id === missionId && entity.value.answer_message_id) {
        answers.add(entity.value.answer_message_id);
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
        // 활동 기록이 있는 실행을 우선하고, 모두 출력 전일 때만 시작 시각을 비교한다.
        if (!latest || (run.last_activity_at ?? "") > (latest.last_activity_at ?? "") ||
            (!run.last_activity_at && !latest.last_activity_at && (run.started_at ?? "") > (latest.started_at ?? ""))) {
          latest = run;
        }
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
  const currentRequests = requests.filter(d => isCurrentRequest(d, id => byId.get(id)));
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
  const pending = taskDecisions(byId, requests);
  const counts = { attention: 0, running: 0, waiting: 0, finished: 0 };
  const runningIds = new Set(activeRuns.filter(run => run.state === "running" && !inputs.has(run.id) &&
    byId.get(run.task_id)?.state !== "awaiting_input")
    .map(run => run.task_id));
  const waitingRuns = new Map(activeRuns.filter(run => run.state === "awaiting_input" && run.mission_id === missionId)
    .map(run => [run.id, run.task_id]));
  let dependency: { task: string; parentId: string } | undefined;
  let done = 0;
  let total = 0;
  let automaticWait: Task | undefined;
  let earliest = Infinity;
  let readyTask: string | undefined;
  let plannedTask: string | undefined;
  let awaitingInput: { title: string; approval: boolean } | undefined;
  let awaitingReview: string | undefined;
  let blocked: { title: string; needsDecision: boolean; unresolved?: Run["state"] } | undefined;
  let runFailure: { title: string; code: NonNullable<Run["failure_code"]>; authBinding: Run["binding_snapshot"] } | undefined;
  let runs: Record<string, Run> | undefined;
  const runIndex = () => {
    runs ??= Object.fromEntries([...pastRuns, ...activeRuns].map(run => [run.id, run]));
    return runs;
  };
  const primaryRun = (task: Task) => selectPrimaryRun({ runs: runIndex() }, task);
  for (const task of tasks) {
    const needsDecision = pending.has(task.id);
    const input = task.active_run_id ? inputs.get(task.active_run_id) : undefined;
    const approval = input?.kind === "approval";
    const waitingForInput = !!input || task.state === "awaiting_input" || (task.state === "running" &&
      !!task.active_run_id && waitingRuns.get(task.active_run_id) === task.id);
    const lane = waitingForInput ? "attention" : laneFor(task, needsDecision);
    counts[lane]++;
    if (task.state !== "cancelled" && task.state !== "superseded") total++;
    const dependencyWait = waitsForDependency(task);
    if (task.state === "blocked" && lane === "waiting" && !dependencyWait) {
      const after = Number(task.dispatch_after_unix_ms ?? Infinity);
      if (!automaticWait || after < earliest) {
        automaticWait = task;
        earliest = Number.isFinite(after) ? after : Infinity;
      }
      continue;
    }
    if (!needsDecision && task.state === "ready") readyTask ??= task.title;
    if (!dependency && !needsDecision && (task.state === "planned" || dependencyWait)) {
      plannedTask ??= task.title;
      const parentId = task.depends_on.find(id => runningIds.has(id));
      if (parentId) dependency = { task: task.title, parentId };
    }
    if (needsDecision && waitingForInput) awaitingInput ??= { title: task.title, approval };
    if (task.state === "awaiting_review") awaitingReview ??= task.title;
    if (task.state === "blocked" && lane === "attention" && (!blocked || (needsDecision && !blocked.needsDecision && !blocked.unresolved))) {
      blocked = { title: task.title, needsDecision };
    }
    if (task.state === "blocked" && task.blocked_code === "outcome_unknown" && !blocked?.unresolved) {
      const run = primaryRun(task);
      if ((run?.state === "unknown" || run?.state === "interrupted") && !run.reconciliation_ref) {
        blocked = { title: task.title, needsDecision, unresolved: run.state };
      }
    }
    if (task.state === "failed" && !runFailure) {
      const run = primaryRun(task);
      if (run?.state === "failed" && run.failure_code) {
        runFailure = { title: task.title, code: run.failure_code,
          authBinding: run.failure_code === "AUTH_REQUIRED" ? run.binding_snapshot : null };
      }
    }
    if (task.state === "succeeded") done++;
  }
  // 최근 출력 바로 위에 해당 실행의 상태와 제목을 둔다.
  const activityRows = activeRuns.filter(run => run !== latest);
  if (latest) activityRows.push(latest);
  let history: { runs: Record<string, Run>; tasks: Record<string, Task> } | undefined;
  return {
    counts, done, total, automaticWait, awaitingInput, awaitingReview, blocked, runFailure,
    requests: currentRequests.map(request => {
      const task = request.affected_task_ids.length === 1 ? byId.get(request.affected_task_ids[0]) : undefined;
      const author = request.requesting_run_id ? runIndex()[request.requesting_run_id] : undefined;
      const runtime = author && author.task_id === task?.id ? author.binding_snapshot?.runtime : undefined;
      const returned = !!task && !!author && isReturnedQuestion(request, task, author);
      const nextBindingId = returned && author.binding_snapshot?.id !== task.binding_id ? task.binding_id : null;
      if (inspector && returned) history ??= { runs: runIndex(), tasks: Object.fromEntries(byId) };
      const previous = history && returned ? selectPriorAuthFailure(history, task, author) : null;
      return {
        id: request.id, kind: request.kind, blocking: request.blocking, task: task?.title, nextBindingId,
        role: task?.role, cli: runtime && runtimeNames[runtime], createdAt: request.created_at,
        priorAuth: previous?.binding_snapshot ? runtimeNames[previous.binding_snapshot.runtime] : undefined,
        question: request.kind === "product" || request.kind === "approval" ? request.question_ref : null,
      };
    }),
    hasTasks: tasks.length > 0, live: activeRuns.length, latestId: latest?.id,
    readyTask, waitingTask: dependency?.task ?? plannedTask,
    runningParent: dependency && byId.get(dependency.parentId)?.title,
    activityRows: activityRows.map(run => {
      const task = byId.get(run.task_id);
      const inbox = task?.active_run_id === run.id ? inboxes?.get(task.id) : undefined;
      const input = task?.active_run_id === run.id ? inputs.get(run.id) : undefined;
      return {
        id: run.id, state: run.state, title: task?.title ?? "",
        task, task_id: run.task_id, mission_id: run.mission_id,
        cli: run.binding_snapshot && runtimeNames[run.binding_snapshot.runtime],
        observedModel: run.observed_model?.trim(), requestedModel: run.requested_model?.trim(),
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
              cursors.set(runId, { offset, tail, failures: 0, nextReadAt: 0, revision: readRevision, ended, pending });
            } else if (gap) cursors.set(runId, { offset, tail, failures, nextReadAt: 0, revision: readRevision, ended });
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
          // 다음 조회 시각이 이미 지났다면 보류했던 출력만 최신으로 표시하지 않고 한 번 더 읽는다.
          if (!advanced || !page.body_ref) break;
          const overdue = deferredPollAt !== undefined && Date.now() >= deferredPollAt;
          if (!overdue && !fullPage) break;
        }
        restoring = false;
      } catch (cause) {
        // 본문이 사라진 경우에는 같은 위치에서 페이지를 다시 받으면 복구될 수 있다.
        if (cause instanceof RpcClientError && (cause.code === "POLICY_DENIED" || cause.code === "AUTH_REQUIRED" ||
          (requestingPage && cause.code === "NOT_FOUND" && !cause.retryable))) {
          stopReason = { code: cause.code };
          tail = "";
        } else {
          if (requestingPage && offset !== "0" && cause instanceof RpcClientError && cause.code === "INVALID_ARGUMENT") {
            offset = "0";
            tail = "";
          }
          failures++;
        }
        // 다른 실행으로 전환해도 아직 인계되지 않은 같은 요청의 오류와 대기 시간을 보존한다.
        if (!stopReason && stopped && ownsRequest()) {
          cursors.set(runId, {
            offset, tail, revision: readRevision, failures, ended,
            nextReadAt: Date.now() + syncRetryDelayMs(failures - 1),
          });
        }
      } finally {
        reading = false;
        // 종료 응답은 출처가 바뀌어도 한 번만 저장하고, 현재 화면의 출력은 해당 실행만 갱신한다.
        if (stopReason && ownsRequest()) {
          cursors.set(runId, { offset, tail, failures: 0, nextReadAt: 0, stopped: stopReason });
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
        savedOnStop = { offset, tail, failures, nextReadAt, revision: readRevision, ended, pending };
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
    return <>
      <span id={errorId} className="muted" role={detailed ? "status" : undefined}>{t(previewErrors[status.code])}</span>
      {surface === "inspector" && <button ref={refreshRef} type="button" aria-describedby={errorId} aria-disabled={disconnected}
        onClick={() => {
          if (disconnected) return;
          statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
          cursors.delete(runId);
          setStatus("loading");
          setRefresh(value => value + 1);
        }}>{t("missions.detail.activityRefresh")}</button>}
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

export function TeamOutput({ missionId, runId }: { missionId: string; runId: string }) {
  // 팀 대화는 재연결 때도 열린 채로 남는다. 말풍선의 조회와 읽기 위치만 새 연결에 맞춰 교체한다.
  const clientVersion = useSyncExternalStore(subscribeMissionClient, getMissionClientVersion, getMissionClientVersion);
  const reconnects = useMissionConnectionStore(state => state.reconnects);
  const client = getMissionClient();
  const source = `${clientVersion}:${reconnects}:${missionId}:${runId}`;
  const statusRef = useRef<HTMLSpanElement>(null);
  const session = usePreviewSession(client, source);
  if (!client?.missionActivity) return null;
  return <span ref={statusRef} className="team-bubble">
    <ActivityPreview key={source} id={missionId} runId={runId} client={client} statusRef={statusRef}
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
  const trackLatest = showOutput && !selected && multipleRuns;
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
      const summary = summarize(pages, id, inspector);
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
  }, [client, id, revision, semantic, snapshot, current, deferred, disconnected, canRead, inspector]);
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
  primaryClis: string;
  showOutput: boolean;
  onDecision?: (id: string) => void;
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

export function InspectorExecutionCounts({ refreshKey, initialPosition, readPosition, ...props }: ExecutionProps & {
  refreshKey: string;
  initialPosition?: FleetInspectorPosition;
  readPosition?: Ref<FleetInspectorReader>;
}) {
  const { t } = useI18n();
  const missionId = props.mission.id;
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
  return <>
    <ExecutionCounts key={refreshKey} {...props} source={source} followChat={followChat} onSourceChange={selectSource}
      pendingChat={pendingChat} onRestoreChat={restoreChat} onReturnRunChange={setReturnRun}
      bookmarks={bookmarks} initialNotes={initialNotes} onInitialNotes={setInitialNotes}
      previewRun={preview?.runId} onPreview={(target, arrival) =>
        setPreview(!arrival && preview?.runId === target.runId ? null : { ...target, arrival })}
      chatRun={chatRun} onChat={target => {
        setPendingChat(undefined);
        if (chatRun === target.runId) setChat(null);
        else addressPeer(target);
      }} />
    {missedChat && <small className="muted" role="status">{t("missions.fleet.previousChatEnded")}</small>}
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
      refreshKey={refreshKey} onDecision={props.onDecision} close={() => setChat(null)} />}
  </>;
}

function ExecutionCounts({
  mission, primaryClis, registerWaiting, registerFailure, showOutput, source, onSourceChange, onDecision, chatRun, onChat,
  pendingChat, onRestoreChat, onReturnRunChange, followChat, previewRun, onPreview, bookmarks, initialNotes, onInitialNotes,
}: ExecutionProps & {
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
  onRestoreChat?: (target: FleetRecipient | null) => void;
  onReturnRunChange?: (runId: string | undefined) => void;
}) {
  const { id } = mission;
  const { t, language } = useI18n();
  // 복귀할 대화를 확인하기 전에 다른 실행의 최신 로그를 먼저 요청하지 않는다.
  const waitForChat = !!pendingChat && source === undefined;
  const { client, summary: snapshot, runId, selected, multipleRuns, retrying, disconnected, retry, reload } =
    useFleetSnapshot(mission, showOutput && !waitForChat, source ?? "", !!onChat);
  // 연결 전의 완료 수와 기록은 보존하고, 실행·대기·조치 안내는 연결된 동안만 표시한다.
  const summary = disconnected ? undefined : snapshot;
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
  const requests = onDecision && missionListGroup(mission) === "decision" ? summary?.requests ?? [] : [];
  const request = requests[0];
  const [moreOpen, setMoreOpen] = useState(false);
  const assignments = usePendingBindings(requests.flatMap(item => item.nextBindingId ? [item.nextBindingId] : []));
  useEffect(() => {
    if (summary && requests.length < 2) setMoreOpen(false);
  }, [summary, requests.length]);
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
    onRestoreChat(run && task && task.id === pendingChat.taskId && liveRecipient(mission, task, run)
      ? { task, runId: run.id, cli: run.cli, label: runLabels?.get(run.id), restored: true,
          noteCursor: pendingChat.noteCursor, returnNote: pendingChat.returnNote, returnChat: pendingChat.returnChat } : null);
  }, [pendingChat, summary, mission, onRestoreChat, runLabels]);
  const activeCli = summary?.activityRows.find(run => run.cli)?.cli;
  const statusRef = useRef<HTMLSpanElement>(null);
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
      if (!run.peers.length || run.id === chatRun || !task || !liveRecipient(mission, task, run)) continue;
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
  const waiting = mission.state === "running" && mission.phase !== "awaiting_acceptance" && !mission.open_decision_count &&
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
  const runFailure = mission.failure_code ? undefined : snapshot?.runFailure;
  const code = mission.failure_code ?? runFailure?.code;
  const error = mission.state === "failed" && code ? missionError(t, { code, message: "" }) : null;
  const openRequest = (requestId: string, run?: { id: string; task_id: string }) => {
    const store = useMissionStore.getState();
    const latest = store.decisions[requestId];
    const sync = store.sync[id];
    const current = sync?.hasSnapshot && BigInt(sync.revision) >= BigInt(mission.revision);
    const task = run && store.tasks[run.task_id];
    const reassigned = current && run && (!task || !latest || latest.requesting_run_id !== run.id ||
      task.active_run_id !== run.id || !matchesTaskInput(task, latest));
    if (reassigned || (current && !latest) || (latest && (latest.mission_id !== id || latest.state !== "open" ||
        !isCurrentRequest(latest, taskId => store.tasks[taskId])))) {
      statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
      reload();
      return;
    }
    onDecision?.(requestId);
  };
  const decisionButton = (item: FleetRequest) => {
    const author = [item.role && roleLabel(t, item.role), item.task].filter(Boolean).join(" · ");
    const next = item.nextBindingId ? assignments?.get(item.nextBindingId) : null;
    const recipientCli = item.nextBindingId ? next && runtimeNames[next.runtime] : item.cli;
    // 대용량 변경 요청은 전체 결정을 열었을 때 읽는다.
    const preview = showOutput && (item === request || moreOpen) ? item.question : null;
    return <button type="button" key={item.id} className="fleet-open-decision" onClick={() => openRequest(item.id)}>
      <b>{item.blocking && t("missions.decision.blocking") + " · "}{t(`missions.banner.kind.${item.kind}`)}</b>
      <bdi>{author}{item.cli && " · " + t("missions.fleet.requestedBy", { cli: item.cli })}
        {item.nextBindingId && " → " + t("missions.talk.afterReply", {
          model: next ? [runtimeNames[next.runtime], next.model_id].filter(Boolean).join(" · ") : t("missions.office.modelUnknown"),
        })}</bdi>
      <time dateTime={item.createdAt}>{formatClock(item.createdAt)}</time>
      <span>{t(item.kind === "approval" ? "missions.talk.reviewApproval" : "missions.board.decide")} →</span>
      {preview && <RequestPreview kind={item.kind} question={preview}
        priorAuth={recipientCli && recipientCli !== item.priorAuth ? item.priorAuth : undefined} />}
    </button>;
  };
  return <>
    {mission.state === "failed" && (
      <span className="mission-list-decisions">
        {runFailure && `${runFailure.title} · ${t("missions.board.lastRun")} · `}
        {error ? error.message : snapshot && t("missions.outcome.failedNoCode")}{" "}
        {error?.action === "login" && <>{authRecoveryHint(snapshot?.runFailure?.authBinding ?? null, language)}{" "}</>}
        {error?.action === "change_model"
          ? t("missions.fleet.changeModel", { action: t("missions.outcome.sameGoal"), team: t("missions.create.team") })
          : t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") })}
      </span>
    )}
    {/* 포커스된 카드의 조회 상태만 알리고 실시간 출력은 반복해서 읽지 않는다. */}
    <span ref={statusRef} data-execution-status aria-atomic="true" aria-live={registerFailure ? undefined : "polite"}
      className={errorText ? "mission-list-decisions" : !summary ? "muted" : undefined}>
      {errorText ?? (retrying ? t("missions.fleet.retrying") : !summary ? t("missions.fleet.loading") :
        <strong>{t("missions.team.liveCount", { count: summary.live })} · {completed}</strong>)}
      {disconnected && completed && ` · ${completed}`}
    </span>
    {!registerFailure && <SnapshotRetry retry={retry}
      focusTarget={() => statusRef.current?.closest<HTMLElement>(".fleet-inspector") ?? null} />}
    {snapshot && snapshot.total > 0 && (
      <span aria-hidden="true" className="mission-fleet-progress">
        <span style={{ width: `${100 * snapshot.done / snapshot.total}%` }} />
      </span>
    )}
    {summary && <>
      {request && decisionButton(request)}
      {requests.length > 1 && <details className="fleet-other-requests" open={moreOpen}
        onToggle={event => setMoreOpen(event.currentTarget.open)}>
        <summary>{t("missions.office.moreRequests", { count: requests.length - 1 })}</summary>
        {requests.slice(1).map(decisionButton)}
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
      {summary.blocked && (mission.state === "running" || summary.blocked.unresolved) && (
        <span className="mission-list-decisions">
          {summary.blocked.unresolved && `${runStateLabel(t, summary.blocked.unresolved)} · `}
          {t("missions.fleet.blockedTask", {
            task: summary.blocked.title,
            action: t(summary.blocked.needsDecision ? "missions.board.decide" : "missions.board.blockedDetails"),
          })}
        </span>
      )}
      {!request && missionListGroup(mission) === "decision" &&
        !(mission.state === "running" && (summary.awaitingInput || summary.blocked?.needsDecision)) && (
          <span className="mission-list-decisions">
            {t("missions.fleet.openDecision", { action: t("missions.banner.open") })}
          </span>
        )}
      {mission.state === "running" && !mission.open_decision_count && mission.phase === "planning" && mission.plan_revision === 0 &&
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
      {mission.state === "running" && summary.automaticWait && <AutomaticWaitSummary task={summary.automaticWait} />}
      {waiting && !summary.automaticWait && <span><strong>{t("missions.board.waiting")}</strong> · {t("missions.fleet.waitingTasks")}</span>}
      {!parallel && activeCli && <span>CLI · {activeCli}</span>}
      {!activeCli && (summary.live > 0 || !summary.pastClis) && primaryClis &&
        <span>{t("missions.list.primaryCli", { names: primaryClis })}</span>}
    </>}
    {snapshot && <>
      {snapshot.pastClis && <span>{t("missions.list.cliHistory", { names: snapshot.pastClis })}</span>}
      {!registerWaiting && <span className="fleet-usage">
        {t("missions.fleet.tokens", {
          input: snapshot.usage.input.toLocaleString(language),
          output: snapshot.usage.output.toLocaleString(language),
        })}
        {(snapshot.usage.unknownInput > 0 || snapshot.usage.unknownOutput > 0) && " · " + t("missions.fleet.partial")}
      </span>}
    </>}
    {summary && <span className="mission-fleet-lanes">
      {lanes.map(lane => <span key={lane} data-lane={summary.counts[lane] ? lane : undefined}
        className={lane === "attention" && summary.counts.attention ? "mission-list-decisions" : undefined}>
        {t("missions.board." + lane)} <b>{summary.counts[lane]}</b>
      </span>)}
    </span>}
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
        const model = run.observedModel
          ? ` · ${t("missions.detail.model")} · ${run.observedModel}`
          : run.requestedModel && ` · ${t("missions.office.requestedModel")} · ${run.requestedModel}`;
        // 여러 승인 중 일부만 처리한 실행은 running으로 돌아와도 입력 대기일 수 있다.
        // 카드와 상세에서 현재 배정만 반영하고 중단 중인 실행의 상태는 유지한다.
        const input = run.input;
        const waitingForInput = run.state === "awaiting_input" ||
          (run.state === "running" && task?.active_run_id === run.id && (!!input || task.state === "awaiting_input"));
        const state = waitingForInput && input && input.count > 1 ? t("missions.tabBadge.decision", { count: input.count })
          : runStateLabel(t, waitingForInput ? "awaiting_input" : run.state);
        if (!onChat || !task || !liveRecipient(mission, task, run)) {
          return <span key={run.id} data-fleet-run={run.id} className={parallel ? "mission-fleet-run" : undefined}>
            {sourceTag}{cli}{state}{taskLabel}{model}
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
        return <div key={run.id} data-fleet-run={run.id} className="fleet-agent-run"
          style={fleetShell(task.binding_id ?? task.id)} data-chatting={selectedChat || undefined}>
          <DeskFigure compact role={task.role ?? undefined} prefix={prefix} />
          <div className="fleet-agent-info">
            <strong>{sourceTag}{role}{taskLabel}</strong>
            <small className="muted">{cli}{state}{model}</small>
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
          {!selectedChat && issue && (showOutput
            ? <button type="button" key={issue.id} className="link fleet-delivery-action"
                aria-label={t("missions.talk.reviewDelivery", { count: issue.count }) + " · " + name}
                onClick={() => onChat({ ...target, reviewId: issue.id })}>
                {t("missions.talk.reviewDelivery", { count: issue.count })} →
              </button>
            : <small className="fleet-delivery-action">{t("missions.office.reviewHidden", { count: issue.count })}</small>)}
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
  </>;
}

export function FleetMissionStatus({ mission }: { mission: Mission }) {
  const { t } = useI18n();
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
  const state = t(missionStateLabelKey(mission.state));
  const attention = fleetAttention(mission);
  return <>
    <span className="mission-fleet-state" data-attention={attention ?? undefined}>
      {attention === "decision" && <strong>{t("missions.list.group.decision")} · </strong>}
      {disconnected ? t("missions.fleet.lastKnownState", { state }) : state}
      {mission.state === "draft"
        ? ` · ${t("missions.fleet.startDraft", { start: t("missions.draft.start") })}`
        : !isFinishedMissionState(mission.state) && ` · ${t(phaseLabelKey(mission.phase))}`}
    </span>
    {attention === "acceptance" && (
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
  onOpen: (mission: Mission) => void;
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
    const dialog = grid.current.closest('[role="dialog"]');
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
        running: visible.filter(m => m.state === "running").length,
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
          onClick={() => onOpen(mission)}>
          <strong className="mission-list-title" title={mission.title}>{mission.title || fallbackTitle}</strong>
          {repositoryLabel(mission.repository_path)}
          {showId.has(mission.id) && <span className="muted">ID · {mission.id}</span>}
          <span id={descriptionPrefix + mission.id} style={{ display: "contents" }}>
            <FleetMissionStatus mission={mission} />
            {activated && <ExecutionCounts mission={mission} primaryClis={primaryCliNames(mission, cliByBinding)}
              registerWaiting={registerWaiting} registerFailure={registerFailure} showOutput={showOutput} />}
          </span>
          <span className="mission-fleet-link">{t("missions.workspace.board")} →</span>
        </button>;
      })}
    </div>
  </>;
}
