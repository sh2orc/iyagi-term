import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import type { Task } from "../../generated/Task";
import { useI18n } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { authRecoveryHint } from "./authRecovery";
import { readArtifactText } from "./bodyCache";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { missionError } from "./errors";
import { missionStateLabelKey, phaseLabelKey, primaryCliNames, runCliNames, runStateLabel } from "./labels";
import { syncRetryDelayMs } from "./missionConnection";
import { fleetAttention, isFinishedMissionState, missionListGroup, repositoryName } from "./missionStatus";
import { laneFor, lanes } from "./orchestrationLanes";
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
    counts[laneFor(task, needsDecision)]++;
    if (!needsDecision && task.state === "ready") readyTask ??= task.title;
    if (!dependency && !needsDecision && task.state === "planned") {
      plannedTask ??= task.title;
      const parentId = task.depends_on.find(id => runningIds.has(id));
      if (parentId) dependency = { task: task.title, parentId };
    }
    if (needsDecision && task.state === "awaiting_input") awaitingInput ??= task.title;
    if (task.state === "awaiting_review") awaitingReview ??= task.title;
    if (task.state === "blocked") blocked ??= { title: task.title, needsDecision };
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
    counts, done, awaitingInput, awaitingReview, blocked, runFailure, hasTasks: tasks.length > 0, live: activeRuns.length, latestId: latest?.id,
    readyTask, waitingTask: dependency?.task ?? plannedTask,
    runningParent: dependency && titles.get(dependency.parentId),
    activityRows: activityRows.map(run => ({
      id: run.id, state: run.state, title: titles.get(run.task_id),
      observedModel: run.observed_model?.trim(), requestedModel: run.requested_model?.trim(),
    })),
    activeClis: runCliNames(activeRuns, activeRuns.length),
    pastClis: runCliNames(pastRuns, 0),
  };
}

// 한 카드에서 가장 최근에 활동한 실행만 따라간다. 출력은 미션 버전과 별도로 갱신된다.
function ActivityPreview({ client, id, runId, hidden }: { client: DaemonClient; id: string; runId: string; hidden: boolean }) {
  const { t } = useI18n();
  const [line, setLine] = useState("");
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let failures = 0;
    let offset = "0";
    let tail = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let stopped = false;
    const stop = () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
    const poll = async () => {
      clearTimeout(timer);
      if (stopped || reading || document.hidden) return;
      reading = true;
      try {
        const maxBytes = 65536;
        // 복원 시 데몬의 보존 범위(1MiB)를 UTF-8 경계에서 짧아진 페이지까지 읽는다.
        // 이후에는 계속 출력되는 실행이 조회를 독점하지 않도록 기존 한도를 유지한다.
        const pageLimit = offset === "0" ? Math.ceil(1024 * 1024 / (maxBytes - 3)) : 4;
        for (let i = 0; i < pageLimit && !document.hidden; i++) {
          const page = await client.missionActivity({ mission_id: id, run_id: runId, after_offset: offset, max_bytes: maxBytes });
          if (stopped) return;
          if (page.body_ref) {
            const body = await readArtifactText(client, page.body_ref.id, Number(page.body_ref.bytes));
            if (stopped) return;
            if (BigInt(page.next_offset) > BigInt(offset) + BigInt(page.body_ref.bytes)) tail = "";
            tail = (tail + body).slice(-512);
            const last = tail.trimEnd().split(/[\r\n]/).pop();
            if (last) setLine(Array.from(last).slice(-160).join(""));
          }
          const advanced = page.next_offset !== offset;
          offset = page.next_offset;
          failures = 0;
          setFailed(false);
          if (page.complete) {
            stop();
            // 변경 알림을 놓쳐도 실행 종료 시 서버에서 미션의 실제 상태를 확인한다.
            void useMissionStore.getState().refreshSummaries();
            break;
          }
          // UTF-8 문자 경계에서 최대 3바이트 일찍 끊긴 페이지도 이어 읽는다.
          if (!advanced || !page.body_ref || Number(page.body_ref.bytes) < maxBytes - 3) break;
        }
      } catch {
        failures++;
        if (!stopped) setFailed(true);
      } finally {
        reading = false;
        if (!stopped && !document.hidden) timer = setTimeout(poll, failures ? syncRetryDelayMs(failures - 1) : 1000);
      }
    };
    document.addEventListener("visibilitychange", poll);
    // StrictMode에서 바로 정리된 효과는 poll의 stopped 검사로 걸러낸다.
    void Promise.resolve().then(poll);
    return stop;
  }, [client, id, runId]);
  // 새 실행 현황을 기다리는 동안에도 같은 실행의 로그 읽기 위치는 유지한다.
  if (hidden) return null;
  if (failed) return <span className="muted">{t("missions.fleet.activityRetry")}</span>;
  return line ? <span className="mission-fleet-output" dir="auto" title={line}>{line}</span> : null;
}

// 관제에서 본 미션을 모두 상세 동기화 대상으로 등록하지 않고 현재 페이지의 집계만 보관한다.
function ExecutionCounts({ mission, primaryClis, registerWaiting }: {
  mission: Mission;
  primaryClis: string;
  registerWaiting: () => () => void;
}) {
  const { id, revision } = mission;
  const { t, language } = useI18n();
  const client = useSyncExternalStore(subscribeMissionClient, getMissionClient);
  const [result, setResult] = useState<{ client: DaemonClient; revision: string; newer?: Mission; summary: ReturnType<typeof summarize> | null } | null>(null);
  const pending = useRef<{ client: DaemonClient; id: string; revision: string; active: boolean } | null>(null);
  useEffect(() => {
    if (!client) {
      pending.current = null;
      setResult(null);
      return;
    }
    if (result?.client === client) {
      if (result.revision === revision) return;
      if (result.newer && BigInt(result.revision) > BigInt(revision)) {
        upsertMissionSummaries([result.newer]);
        return;
      }
    }
    // 같은 카드의 효과가 즉시 다시 연결되면 진행 중인 조회를 이어받는다.
    const previous = pending.current;
    if (previous?.client === client && previous.id === id && previous.revision === revision) {
      previous.active = true;
      return () => { previous.active = false; };
    }
    const request = { client, id, revision, active: true };
    pending.current = request;
    void collectSnapshotPages(client, id, () => request.active).then(pages => {
      if (!request.active || getMissionClient() !== client) return;
      // 목록 조회 뒤 상태가 바뀌면 스냅샷의 미션과 실행 집계를 같은 버전으로 반영한다.
      const head = pages[0].entities[0];
      const newer = head?.kind === "mission" && head.value.id === id && BigInt(head.value.revision) > BigInt(revision)
        ? head.value : undefined;
      setResult({ client, revision: newer?.revision ?? revision, newer, summary: summarize(pages) });
    }).catch(() => {
      if (request.active) setResult({ client, revision, summary: null });
    }).finally(() => {
      if (pending.current === request) pending.current = null;
    });
    return () => { request.active = false; };
  }, [client, id, revision, result]);
  const snapshot = result?.client === client ? result : null;
  const summary = snapshot?.revision === revision ? snapshot.summary : undefined;
  const waiting = mission.state === "running" && mission.phase !== "awaiting_acceptance" && !mission.open_decision_count &&
    summary?.live === 0 && summary.counts.waiting > 0 && !summary.counts.attention && !summary.counts.running;
  useLayoutEffect(() => {
    if (waiting) return registerWaiting();
  }, [waiting, registerWaiting]);
  const runId = snapshot?.summary?.latestId;
  const failed = !client || summary === null;
  const runFailure = mission.failure_code ? undefined : summary?.runFailure;
  const code = mission.failure_code ?? runFailure?.code;
  const error = mission.state === "failed" && code ? missionError(t, { code, message: "" }) : null;
  return <>
    {mission.state === "failed" && (
      <span className="mission-list-decisions">
        {runFailure && `${runFailure.title} · ${t("missions.board.lastRun")} · `}
        {error ? error.message : summary && t("missions.outcome.failedNoCode")}{" "}
        {error?.action === "login" && <>{authRecoveryHint(summary?.runFailure?.authBinding ?? null, language)}{" "}</>}
        {error?.action === "change_model"
          ? t("missions.fleet.changeModel", { action: t("missions.outcome.sameGoal"), team: t("missions.create.team") })
          : t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") })}
      </span>
    )}
    {/* 포커스된 카드의 조회 상태만 알리고 실시간 출력은 반복해서 읽지 않는다. */}
    <span data-execution-status aria-atomic="true"
      className={failed ? "mission-list-decisions" : !summary ? "muted" : undefined}>
      {failed ? t("missions.fleet.error") : !summary ? t("missions.fleet.loading") :
        <strong>{t("missions.team.liveCount", { count: summary.live })} · {t("missions.team.doneCount", { count: summary.done })}</strong>}
    </span>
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
      {waiting && <span><strong>{t("missions.board.waiting")}</strong> · {t("missions.fleet.waitingTasks")}</span>}
      {summary.activeClis && <span>CLI · {summary.activeClis}</span>}
      {!summary.activeClis && (summary.live > 0 || !summary.pastClis) && primaryClis &&
        <span>{t("missions.list.primaryCli", { names: primaryClis })}</span>}
      {summary.pastClis && <span>{t("missions.list.cliHistory", { names: summary.pastClis })}</span>}
      <span className="mission-fleet-lanes">
        {lanes.map(lane => <span key={lane} className={lane === "attention" && summary.counts.attention ? "mission-list-decisions" : undefined}>
          {t("missions.board." + lane)} <b>{summary.counts[lane]}</b>
        </span>)}
      </span>
      {summary.activityRows.map(run => (
        <span key={run.id}>
          {runStateLabel(t, run.state)}{run.title && ` · ${run.title}`}
          {run.observedModel
            ? ` · ${t("missions.detail.model")} · ${run.observedModel}`
            : run.requestedModel && ` · ${t("missions.office.requestedModel")} · ${run.requestedModel}`}
        </span>
      ))}
    </>}
    {client && runId && <ActivityPreview key={runId} client={client} id={id} runId={runId} hidden={!summary} />}
  </>;
}

export function MissionFleet({ missions, page, onPage, onOpen, cliByBinding }: {
  missions: Mission[];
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
    <div ref={grid} className="mission-fleet-grid">
      {visible.map(mission => {
        const attention = fleetAttention(mission);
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
            <span className="mission-fleet-state" data-attention={attention ?? undefined}>
              {attention === "decision" && <strong>{t("missions.list.group.decision")} · </strong>}
              {t(missionStateLabelKey(mission.state))}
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
              {t("missions.team.decisionCount", { count: mission.open_decision_count })} · {t("missions.create.parallel")} {mission.policy.max_parallel_runs}
            </span>
            <ExecutionCounts mission={mission} primaryClis={primaryCliNames(mission, cliByBinding)} registerWaiting={registerWaiting} />
          </span>
          <span className="mission-fleet-link">{t("missions.workspace.board")} →</span>
        </button>;
      })}
    </div>
  </>;
}
