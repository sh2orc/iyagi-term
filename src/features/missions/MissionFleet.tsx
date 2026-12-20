import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { authRecoveryHint } from "./authRecovery";
import { activityPreview } from "./activityDisplay";
import { readArtifactText } from "./bodyCache";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { missionError } from "./errors";
import { summarizeUsage } from "./costs";
import { missionStateLabelKey, missionTitleIds, phaseLabelKey, primaryCliNames, runCliNames, runStateLabel, runtimeNames } from "./labels";
import { missionReadGuard, syncRetryDelayMs, useMissionConnectionStore } from "./missionConnection";
import { fleetAttention, isFinishedMissionState, missionListGroup, repositoryName } from "./missionStatus";
import { laneFor, lanes } from "./orchestrationLanes";
import { AutomaticWaitSummary } from "./RateLimitNotice";
import { LIVE_RUN_STATES, selectPrimaryRun } from "./selectors";
import { collectSnapshotPages, upsertMissionSummaries, useMissionStore } from "./store";

export const FLEET_PAGE_SIZE = 6;

function summarize(pages: SnapshotPage[]) {
  const tasks: Task[] = [];
  const pending = new Set<string>();
  const activeRuns: Run[] = [];
  const pastRuns: Run[] = [];
  let latest: Run | null = null;
  for (const page of pages) {
    for (const entity of page.entities) {
      if (entity.kind === "task") tasks.push(entity.value);
      if (entity.kind === "run") {
        const run = entity.value;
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
        for (const id of entity.value.affected_task_ids) pending.add(id);
      }
    }
  }
  const counts = { attention: 0, running: 0, waiting: 0, finished: 0 };
  const titles = new Map<string, string>();
  const runningIds = new Set(activeRuns.filter(run => run.state === "running").map(run => run.task_id));
  let dependency: { task: string; parentId: string } | undefined;
  let done = 0;
  let total = 0;
  let automaticWait: Task | undefined;
  let earliest = Infinity;
  let readyTask: string | undefined;
  let plannedTask: string | undefined;
  let awaitingInput: string | undefined;
  let awaitingReview: string | undefined;
  let blocked: { title: string; needsDecision: boolean; unresolved?: Run["state"] } | undefined;
  let runFailure: { title: string; code: NonNullable<Run["failure_code"]>; authBinding: Run["binding_snapshot"] } | undefined;
  let runs: Record<string, Run> | undefined;
  const primaryRun = (task: Task) => {
    runs ??= Object.fromEntries([...pastRuns, ...activeRuns].map(run => [run.id, run]));
    return selectPrimaryRun({ runs }, task);
  };
  for (const task of tasks) {
    titles.set(task.id, task.title);
    const needsDecision = pending.has(task.id);
    const lane = laneFor(task, needsDecision);
    counts[lane]++;
    if (task.state !== "cancelled" && task.state !== "superseded") total++;
    if (task.state === "blocked" && lane === "waiting") {
      const after = Number(task.dispatch_after_unix_ms ?? Infinity);
      if (!automaticWait || after < earliest) {
        automaticWait = task;
        earliest = Number.isFinite(after) ? after : Infinity;
      }
      continue;
    }
    if (!needsDecision && task.state === "ready") readyTask ??= task.title;
    if (!dependency && !needsDecision && task.state === "planned") {
      plannedTask ??= task.title;
      const parentId = task.depends_on.find(id => runningIds.has(id));
      if (parentId) dependency = { task: task.title, parentId };
    }
    if (needsDecision && task.state === "awaiting_input") awaitingInput ??= task.title;
    if (task.state === "awaiting_review") awaitingReview ??= task.title;
    if (task.state === "blocked" && (!blocked || (needsDecision && !blocked.needsDecision && !blocked.unresolved))) {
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
  return {
    counts, done, total, automaticWait, awaitingInput, awaitingReview, blocked, runFailure,
    hasTasks: tasks.length > 0, live: activeRuns.length, latestId: latest?.id,
    readyTask, waitingTask: dependency?.task ?? plannedTask,
    runningParent: dependency && titles.get(dependency.parentId),
    activityRows: activityRows.map(run => ({
      id: run.id, state: run.state, title: titles.get(run.task_id) ?? "",
      cli: run.binding_snapshot && runtimeNames[run.binding_snapshot.runtime],
      observedModel: run.observed_model?.trim(), requestedModel: run.requested_model?.trim(),
    })),
    pastClis: runCliNames(pastRuns, 0),
    usage: summarizeUsage([...activeRuns, ...pastRuns]),
  };
}

type PreviewCursor = {
  offset: string; tail: string; lastLine: string; failures: number; retryAt: number;
  pending?: ReturnType<DaemonClient["missionActivity"]>;
};

// 좁은 카드에서는 긴 명령과 경로만 줄이고 종료 코드와 소요 시간은 남긴다.
function ProblemLine({ text, heading }: { text: string; heading?: string }) {
  const result = / · exit -?\d{1,19}(?: · \d{1,20} ms)?$/.exec(text);
  return <>
    <span className="mission-fleet-issue-text">
      {heading && <><strong>{heading}</strong>{" "}</>}
      <bdi>{result ? text.slice(0, result.index) : text}</bdi>
    </span>
    {result && <bdi className="mission-fleet-exit" dir="ltr">{result[0]}</bdi>}
  </>;
}

// 카드와 상세 패널에서 각각 한 실행만 따라간다. 출력은 미션 버전과 별도로 갱신된다.
function ActivityPreview({ client, id, runId, hidden, inspector, cursors, statusRef }: {
  client: DaemonClient; id: string; runId: string; hidden: boolean; cursors: Map<string, PreviewCursor>;
  inspector: boolean;
  statusRef: RefObject<HTMLSpanElement>;
}) {
  const { t } = useI18n();
  const [output, setOutput] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "retrying" | "complete">("loading");
  const disconnected = useMissionConnectionStore(state => state.status === "disconnected");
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
    let { offset = "0", tail = "", lastLine = "", failures = 0, retryAt: nextReadAt = 0 } = cursors.get(runId) ?? {};
    let pending: PreviewCursor["pending"];
    if (failures) {
      setStatus("retrying");
      setOutput(tail.trimEnd() || lastLine);
    }
    // 재연결 직후 빈 로그가 확인돼도 단절 전의 출력과 문제 표시를 함께 지운다.
    let displayed: string | undefined;
    let restoring = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let stopped = false;
    let observer: IntersectionObserver | undefined;
    let inView = true;
    const visibility = visibilityRef.current;
    const visible = () => !visibility.hidden && inView && !document.hidden && canRead();
    const stop = () => {
      if (stopped) return;
      stopped = true;
      visibility.poll = undefined;
      clearTimeout(timer);
      observer?.disconnect();
      document.removeEventListener("visibilitychange", poll);
    };
    const poll = async () => {
      clearTimeout(timer);
      if (stopped || reading || !visible()) return;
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
      }
      let complete = false;
      let requestingPage = false;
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
          if (stopped || !canRead()) return;
          const advanced = page.next_offset !== offset;
          const body = page.body_ref ? await readArtifactText(client, page.body_ref.id, Number(page.body_ref.bytes)) : "";
          if (stopped || !canRead()) return;
          // 보존 범위가 넘어가면 빈 줄만 도착해도 이전 구간의 출력을 남기지 않는다.
          if (advanced && BigInt(page.next_offset) > BigInt(offset) + BigInt(page.body_ref?.bytes ?? "0")) {
            tail = "";
            lastLine = "";
          }
          if (body) {
            tail = (tail + body.slice(-2048)).slice(-2048);
            const trimmed = tail.trimEnd();
            if (trimmed) lastLine = trimmed.slice(Math.max(trimmed.lastIndexOf("\n"), trimmed.lastIndexOf("\r")) + 1);
          }
          offset = page.next_offset;
          pending = undefined;
          failures = 0;
          if (page.complete) {
            complete = true;
            break;
          }
          // UTF-8 문자 경계에서 최대 3바이트 일찍 끊긴 페이지도 이어 읽는다.
          if (!advanced || !page.body_ref || Number(page.body_ref.bytes) < maxBytes - 3) break;
        }
        restoring = false;
      } catch (cause) {
        // 활동 조회가 거부한 위치만 초기화한다. 본문 읽기 실패는 같은 위치에서 이어 읽는다.
        if (requestingPage && offset !== "0" && cause instanceof RpcClientError && cause.code === "INVALID_ARGUMENT") {
          offset = "0";
          tail = "";
          lastLine = "";
        }
        failures++;
      } finally {
        reading = false;
        // 아직 다른 실행을 보는 중이라면 끝난 요청을 보관하지 않는다.
        if (stopped && pending) {
          const saved = cursors.get(runId);
          if (saved?.pending === pending) delete saved.pending;
        }
        pending = undefined;
        if (!stopped && canRead()) {
          // 복원 중 여러 페이지를 받아도 같은 실행의 출력과 최근 문제를 한 번에 반영한다.
          const recent = tail.trimEnd() || lastLine;
          if (recent !== displayed) {
            displayed = recent;
            setOutput(recent);
          }
          setStatus(failures ? "retrying" : complete ? "complete" : "ready");
          if (complete) {
            stop();
            // 변경 알림을 놓쳐도 실행 종료 시 서버에서 미션의 실제 상태를 확인한다.
            void useMissionStore.getState().refreshSummaries();
          } else {
            const delay = failures ? syncRetryDelayMs(failures - 1) : 1000;
            nextReadAt = Date.now() + delay;
            if (visible()) timer = setTimeout(poll, delay);
          }
        }
      }
    };
    visibility.poll = poll;
    document.addEventListener("visibilitychange", poll);
    // 출력이 비거나 오류 안내로 바뀌어도 사라지지 않는 카드·상세 패널을 관찰한다.
    const host = statusRef.current?.closest(".mission-list-open, .fleet-inspector");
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
        cursors.set(runId, { offset, tail, lastLine, failures, retryAt: failures ? nextReadAt : 0, pending });
      }
      stop();
    };
  }, [client, id, runId, cursors, statusRef, disconnected]);
  const preview = useMemo(() => activityPreview(output, t), [output, t]);
  // 새 실행 현황을 기다리는 동안에도 같은 실행의 로그 읽기 위치는 유지한다.
  if (hidden) return null;
  if (status === "retrying" && !disconnected) return <>
    <span className="muted" role={inspector ? "status" : undefined}>{t("missions.fleet.activityRetry")}</span>
    {/* 재시도 중에는 마지막으로 읽은 줄을 실시간 출력이나 새 문제로 표시하지 않는다. */}
    {inspector && preview.latest && <span className="muted" data-last-output>
      {t("missions.fleet.previousOutput")} · <bdi>{preview.latest}</bdi>
    </span>}
  </>;
  if (inspector && !disconnected && !preview.latest) {
    const notice = status === "loading" ? "missions.detail.activityLoading"
      : status === "complete" ? "missions.detail.activityFinishedEmpty" : "missions.fleet.waitingOutput";
    return <span role="status" className="muted" aria-busy={status === "loading"}>{t(notice)}</span>;
  }
  return preview.latest ? <>
    {disconnected && <span className="muted">{t("missions.fleet.lastOutput")}</span>}
    {inspector && !disconnected && status === "complete" &&
      <span role="status" className="muted">{t("missions.detail.activityFinished")}</span>}
    <span className="mission-fleet-output" dir="auto" title={preview.latest}
      data-problem={preview.isProblem || undefined}>
      {preview.isProblem ? <ProblemLine text={preview.latest} /> : preview.latest}
    </span>
    {preview.earlier && <span className="mission-fleet-recent-issue" title={preview.earlier}>
      <ProblemLine text={preview.earlier} heading={t("missions.fleet.recentIssue")} />
    </span>}
  </> : null;
}

function subscribeVisibility(notify: () => void) {
  document.addEventListener("visibilitychange", notify);
  return () => document.removeEventListener("visibilitychange", notify);
}

// 관제에서 본 미션을 모두 상세 동기화 대상으로 등록하지 않고 현재 페이지의 집계만 보관한다.
function useFleetSnapshot(mission: Mission, showOutput: boolean, selectedRunId: string) {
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
      const summary = summarize(pages);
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
  }, [client, id, revision, semantic, snapshot, current, deferred, disconnected, canRead]);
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
  return { client, summary, runId, selected, multipleRuns, retrying, disconnected,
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
};

// 같은 상세 패널을 새로고침하거나 재접속하면 선택만 유지하고 조회 결과와 로그 위치는 새로 받는다.
export function InspectorExecutionCounts({ refreshKey, ...props }: ExecutionProps & { refreshKey: string }) {
  // 빈 값은 자동 추적, null은 선택한 실행이 끝나 자동 추적으로 복귀한 상태다.
  const [source, setSource] = useState<string | null>("");
  return <ExecutionCounts key={refreshKey} {...props} source={source} onSourceChange={setSource} />;
}

function ExecutionCounts({
  mission, primaryClis, registerWaiting, registerFailure, showOutput, source = "", onSourceChange,
}: ExecutionProps & {
  registerWaiting?: () => () => void;
  registerFailure?: (id: string, retry: () => void) => () => void;
  source?: string | null;
  onSourceChange?: (id: string | null) => void;
}) {
  const { id } = mission;
  const { t, language } = useI18n();
  const { client, summary: snapshot, runId, selected, multipleRuns, retrying, disconnected, retry } =
    useFleetSnapshot(mission, showOutput, source ?? "");
  // 연결 전의 완료 수와 기록은 보존하고, 실행·대기·조치 안내는 연결된 동안만 표시한다.
  const summary = disconnected ? undefined : snapshot;
  const parallel = !!summary && multipleRuns;
  const unknownTask = t("missions.result.unknownTask");
  const runLabels = useMemo(() => parallel && summary ? missionTitleIds(summary.activityRows, unknownTask) : null,
    [parallel, summary, unknownTask]);
  const activeCli = summary?.activityRows.find(run => run.cli)?.cli;
  const statusRef = useRef<HTMLSpanElement>(null);
  const focusedPicker = useRef<HTMLSelectElement | null>(null);
  // 상태 갱신 중에도 선택란은 유지하되 이전 실행 목록은 새 응답이 오기 전까지 숨긴다.
  const pickerVisible = !!onSourceChange && showOutput && !disconnected && (multipleRuns || !!selected);
  useEffect(() => {
    if (!onSourceChange || !summary || selected || source === "") return;
    if (!summary.live) onSourceChange("");
    else if (source) onSourceChange(null);
  }, [source, summary, selected, onSourceChange]);
  useLayoutEffect(() => {
    if (pickerVisible || !focusedPicker.current) return;
    focusedPicker.current = null;
    if (document.activeElement === document.body) {
      statusRef.current?.closest<HTMLElement>(".fleet-inspector")?.focus({ preventScroll: true });
    }
  }, [pickerVisible]);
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
  const cursors = useMemo(() => new Map<string, PreviewCursor>(), [client, id, showOutput]);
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
      {mission.state === "running" && summary.awaitingInput && (
        <span className="mission-list-decisions">
          {t("missions.fleet.awaitingInput", { task: summary.awaitingInput, action: t("missions.board.decide") })}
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
      {missionListGroup(mission) === "decision" &&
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
    {pickerVisible && <label className="fleet-output-picker">
      {t("missions.fleet.outputSource")}
      <select value={selected?.id ?? ""} aria-busy={!summary || undefined}
        onChange={event => { if (summary) onSourceChange(event.currentTarget.value); }}
        onFocus={event => { focusedPicker.current = event.currentTarget; }}
        onBlur={event => { if (event.relatedTarget) focusedPicker.current = null; }}>
        {!summary ? <option value={selected?.id ?? ""}>{t("missions.fleet.loading")}</option> : <>
          <option value="">{t("missions.fleet.followLatest")}</option>
          {options.map(option => <option key={option.id} value={option.id}>{option.name}</option>)}
        </>}
      </select>
    </label>}
    {summary && <>
      {source === null && showOutput && summary.live > 0 &&
        <span role="status" className="muted">{t("missions.fleet.followResumed")}</span>}
      {rows.map(run => {
        const source = parallel && run.id === runId;
        const label = runLabels?.get(run.id);
        const title = run.title || (parallel ? unknownTask : "");
        return <span key={run.id} data-fleet-run={run.id} className={parallel ? "mission-fleet-run" : undefined}>
          {source && <><strong className="mission-fleet-log-source">{t("missions.fleet.outputSource")}</strong>{" "}</>}
          {parallel && run.cli && <><bdi>{run.cli}</bdi> · </>}
          {runStateLabel(t, run.state)}{title && <> · <bdi>{title}</bdi></>}
          {label && <> · <bdi dir="ltr" title={run.id}>{label}</bdi></>}
          {run.observedModel
            ? ` · ${t("missions.detail.model")} · ${run.observedModel}`
            : run.requestedModel && ` · ${t("missions.office.requestedModel")} · ${run.requestedModel}`}
        </span>;
      })}
    </>}
    {onSourceChange && showOutput && parallel && !runId &&
      <span className="muted" role="status" aria-busy="true">{t("missions.detail.activityLoading")}</span>}
    {client && runId && <ActivityPreview key={runId} client={client} id={id} runId={runId} inspector={!!onSourceChange}
      hidden={!snapshot} cursors={cursors} statusRef={statusRef} />}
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
