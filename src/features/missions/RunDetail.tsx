/**
 * RunDetail(05-ui §6): 선택한 task/실행의 상세.
 *
 * - header: 작업명/역할/모델/시도/실행 상태 + 상태 안내(한 줄 + 행동 + 자세히)
 *   + task 제어(할 일 취소/담당 실행 중단, 다시 시도, 모델 변경). 비활성 버튼은
 *   아래 한 줄로 이유를 보여 준다.
 * - 탭 활동/실행/변경/검증(tablist·arrow 탐색). `실행` 탭은 검증된 native
 *   terminal attach가 있을 때만 보인다 — 가짜 terminal 금지(05 §6).
 * - 활동: mission.activity 꼬리를 읽어 새 출력을 따라간다(위로 스크롤하면 멈춤).
 * - 변경/검증: 작업 전체 결과(candidate)를 보여 주므로 탭 이름에 "전체"를 붙이고,
 *   이 할 일에 해당하는 항목을 먼저 보여 준다.
 * - `이 담당에게 추가 지시`: task명·모델이 고정된 별도 입력창(별도 draft).
 * - mutation은 mutateWithResync, 오류는 MissionErrorNotice. 낭독 영역 없음.
 */

import { Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { create } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { cyclePanelTab } from "../../app/dialogFocus";
import type { ArtifactRef } from "../../generated/ArtifactRef";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import type { Verification } from "../../generated/Verification";
import { useI18n } from "./resultI18n";
import { activityFilters, activityWindow, activityWithContext, type ActivityFilter } from "./activityDisplay";
import { RunResult } from "./RunResult";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { CLI_KIND_LABELS } from "../profiles/types";
import { bindingSupportsTask, capabilityBlocked, isExperimentalBinding } from "./bindingSupport";
import { discardArtifactText, readArtifactText } from "./bodyCache";
import { CapabilityNotice } from "./CapabilityNotice";
import { StatusNotice } from "./StatusNotice";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";
import { RpcClientError } from "../daemon/client";
import { MissionErrorNotice, missionError, withSupportedActions, type MissionUiError } from "./errors";
import { taskRunsInPhase } from "./executionKind";
import {
  blockedReasonLabel,
  inputIntegrityNoteKey,
  roleLabel,
  runtimeNames,
  runStateLabel,
  taskStatusDisplay,
  verificationStatusLabelKey,
} from "./labels";
import { manifestChangeLabelKey, parseCandidateManifest, type ManifestEntry } from "./manifest";
import { ManifestFileList } from "./ManifestFileList";
import { MessageComposer } from "./MessageComposer";
import { useMissionConnectionStore } from "./missionConnection";
import { useHostWait } from "./hostWait";
import { isFinishedMissionState } from "./missionStatus";
import { ModelReassignPicker, type ReassignAction } from "./ModelReassignPicker";
import { mutateWithResync } from "./mutation";
import { officeAssignment, officeExecution, type OfficeBinding } from "./officeAssignment";
import { PlanRepairNotice } from "./PlanRepairNotice";
import { RateLimitNotice, RetryNotice } from "./RateLimitNotice";
import { RecoveryNotice } from "./RecoveryNotice";
import { RequiredRepairNotice, requiredRepairOwner } from "./RequiredRepairNotice";
import { RunAttestedNotice, RunExitAttestation } from "./RunExitAttestation";
import { runUserAttested } from "./runReconciliation";
import {
  runHoldsTask,
  selectCandidateVerifications,
  selectPrimaryRun,
  selectTaskActionGuard,
  selectTaskRuns,
  taskActionGuardHolds,
  type TaskActionGuard,
} from "./selectors";
import { syncMissionFromHint, useMissionStore } from "./store";
import type { DetailTab } from "./uiStore";
import { formatElapsedTime, isDeterministicIntegration, newRequestId, useArtifactText } from "./viewUtils";
import "./decisions.css";

const TERMINAL_TASK_STATES = new Set(["succeeded", "failed", "cancelled", "superseded"]);

export interface RunDetailProps {
  office?: boolean;
  officeAssignment?: OfficeBinding;
  mission: Mission;
  task: Task;
  revealComposer?: boolean;
  detailTab: DetailTab;
  onDetailTabChange: (tab: DetailTab) => void;
  /** 비활성 사유의 "Lead 대화에서 대체 계획 요청" 링크 대상(없으면 링크 없이 문구만). */
  onOpenLead?: () => void;
}

const ALL_TABS: readonly DetailTab[] = ["activity", "exec", "changes", "verification"];

/** 검증된 native terminal attach가 있는 실행인가(없으면 `실행` 탭을 숨긴다). */
function hasNativeAttach(run: Run | null): boolean {
  return run?.binding_snapshot?.capabilities?.native_terminal_attach?.supported === true;
}

function WaitingDetails({ mission, task }: { mission: Mission; task: Task }) {
  const { t } = useI18n();
  const parents = useMissionStore(useShallow(s => task.depends_on.map(id => s.tasks[id])));
  const canQueue = mission.state === "running" && !task.dispatch_after_unix_ms &&
    parents.every(parent => parent?.mission_id === mission.id && parent.state === "succeeded");
  const ready = canQueue && task.state === "ready" && !mission.open_decision_count && !task.blocked_code;
  const { reason: hostWait, queue: rank } = useHostWait(canQueue, mission.id, task.id);
  if (!rank && task.state !== "ready" && task.state !== "planned") return null;
  return <div className="muted" data-testid="detail-waiting">
    {t("missions.board.planOrder", { position: task.ordinal + 1 })}
    {rank && <div role="status" data-testid="detail-queue-position">
      {t("missions.detail.queuePosition", rank)}
    </div>}
    {parents.map((parent, i) => {
      if (!parent || parent.mission_id !== mission.id) return <div key={task.depends_on[i]}>{t("missions.board.missing")}</div>;
      if (parent.state === "succeeded") return null;
      return <div key={parent.id}>
        {t("missions.board.requires")} · {parent.title} · {t(taskStatusDisplay(parent.state, null).labelKey)}
      </div>;
    })}
    {mission.state === "paused" && <div>{t("missions.team.pausedReady")}</div>}
    {ready && <div>{hostWait ? t("missions.detail.hostWait", { reason: hostWait }) : t("missions.team.readyReason")}</div>}
  </div>;
}

export function RunDetail(props: RunDetailProps): JSX.Element {
  const { t } = useI18n();
  const idPrefix = props.office ? "office-" : "";
  const task = props.task;
  const mission = props.mission;
  const latestRun = useMissionStore((s) => selectPrimaryRun(s, task));
  const assignment = props.office ? officeAssignment(task, latestRun, props.officeAssignment) : null;
  const primaryRun = assignment ? assignment.run : latestRun;
  // 준비된 실행도 복구 후 자원 배정을 다시 기다릴 수 있다. 순위는 데몬 응답만 사용한다.
  const mayWait = task.state === "planned" || task.state === "ready" || primaryRun?.state === "prepared" ||
    (task.state === "blocked" && (!task.blocked_code || ["awaiting_dependency", "dependency_failed", "resume_pending"].includes(task.blocked_code)));
  const failedRun = task.state === "failed" && primaryRun?.state === "failed" ? primaryRun : null;
  const failureCode = failedRun?.failure_code;
  // TaskActions와 CapabilityNotice가 별도 복구 안내를 제공하는 경우에는 중복 표시하지 않는다.
  const hasFailureNotice =
    (failureCode === "PROVIDER_UNAVAILABLE" && failedRun?.binding_snapshot && failedRun.binding_snapshot.runtime !== "fake") ||
    (failureCode === "CAPABILITY_UNSUPPORTED" && failedRun?.retry_evidence?.basis === "request_not_submitted");
  const liveRunState = primaryRun && ["prepared", "starting", "running", "awaiting_input", "stopping"].includes(primaryRun.state)
    ? primaryRun.state
    : null;
  const displayedBinding = assignment ? assignment.binding : primaryRun?.binding_snapshot;
  const execution = props.office ? officeExecution(mission.state, task, primaryRun) : null;
  const display = execution ?? taskStatusDisplay(task.state, liveRunState);
  const stateClass = execution?.lane === "attention" ? "blocked" : execution?.lane === "waiting" ? "ready" : task.state;
  const model = assignment ? assignment.model
    : primaryRun?.observed_model ?? primaryRun?.requested_model ?? primaryRun?.binding_snapshot?.model_id ?? null;
  const titleRef = useRef<HTMLHeadingElement>(null);
  const tabRefs = useRef<Record<string, HTMLButtonElement | null>>({});
  const [instructExpanded, setInstructOpen] = useState(false);
  const instructOpen = instructExpanded || !!props.revealComposer;
  useEffect(() => {
    if (props.revealComposer) setInstructOpen(true);
  }, [props.revealComposer]);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [changesAttempt, setChangesAttempt] = useState(0);
  // Keep safety checks against the latest known run even when its details are hidden.
  const controls = useTaskControls(mission, task, latestRun);
  const candidateId = mission.candidate_id;
  const hasCandidate = useMissionStore((s) => (candidateId ? s.candidates[candidateId] !== undefined : false));
  const hasVerifications = useMissionStore((s) =>
    candidateId ? Object.values(s.verifications).some((verification) => verification.candidate_id === candidateId) : false);
  const tabs = ALL_TABS.filter((tab) => tab !== "exec" || hasNativeAttach(primaryRun));
  // 이 할 일에 필요한 기능을 사용자 동의로 연 연결(11 §8 — 선택 기능은 배지를 만들지 않는다).
  const experimental = isExperimentalBinding(primaryRun?.binding_snapshot, task.kind);
  // 사용자 확인으로 정리된 실행은 데몬이 종료를 관측했다는 안내 대신 미확인 안내를 보인다(계약 C).
  const userAttested = runUserAttested(primaryRun);
  const activeTab: DetailTab = tabs.includes(props.detailTab) ? props.detailTab : "activity";
  const hadExecFocus = useRef(false);
  useLayoutEffect(() => {
    // ref는 일반 갱신에도 다시 연결되므로 실행 탭이 실제로 사라진 경우만 복귀한다.
    if (hadExecFocus.current && !tabRefs.current.exec && document.activeElement === document.body) {
      tabRefs.current[activeTab]?.focus();
    }
    hadExecFocus.current = false;
  });

  useEffect(() => {
    setPickerOpen(false);
  }, [task.id]);

  const officeCanAssign = !props.office || (controls.reassign.visible && !controls.reassign.disabled);
  useEffect(() => {
    if (!officeCanAssign) setPickerOpen(false);
  }, [officeCanAssign]);

  const changeModel = controls.reassign.visible && !controls.reassign.disabled ? () => setPickerOpen(true) : undefined;
  const openSettings = () => useWorkbenchStore.getState().openSettings("missions");

  const tabLabel = (tab: DetailTab): string => {
    if (tab === "changes" && hasCandidate) return t("missions.detail.tab.changesAll");
    if (tab === "verification" && hasVerifications) return t("missions.detail.tab.verificationAll");
    return t(`missions.detail.tab.${tab}`);
  };

  const selectAndFocusTab = (tab: DetailTab) => {
    props.onDetailTabChange(tab);
    tabRefs.current[tab]?.focus();
  };

  const onTabKeyDown = (event: React.KeyboardEvent) => {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowRight", "ArrowLeft", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const index = tabs.indexOf(activeTab);
    const delta = event.key === "ArrowRight" ? 1 : -1;
    const next = event.key === "Home" ? tabs[0]
      : event.key === "End" ? tabs[tabs.length - 1]
        : tabs[(index + delta + tabs.length) % tabs.length];
    selectAndFocusTab(next);
  };

  return (
    <section className="mission-detail" data-testid="run-detail">
      <header className="mission-detail-header">
        <div className="mission-detail-title-row">
          <h3 ref={titleRef} tabIndex={-1} className="mission-detail-title">{task.title}</h3>
          <span className={`mission-task-state-label state-${stateClass}`}>{t(display.labelKey)}</span>
          {experimental ? (
            <span className="mission-experimental-badge" title={t("missions.experimentalRun.tooltip")} data-testid="detail-experimental-badge">
              {t("missions.experimental.badge")}
              <span className="mission-sr-only"> · {t("missions.experimentalRun.tooltip")}</span>
            </span>
          ) : null}
        </div>
        <dl className="mission-detail-meta">
          <div>
            <dt>{t("missions.detail.role")}</dt>
            <dd data-testid="detail-role">{roleLabel(t, task.role)}</dd>
          </div>
          {displayedBinding && <div>
            <dt>CLI</dt>
            <dd>{runtimeNames[displayedBinding.runtime]}</dd>
          </div>}
          <div>
            <dt>{t(assignment?.labelKey ?? "missions.detail.model")}</dt>
            <dd data-testid="detail-model">{model ?? t(assignment && (task.binding_id || task.active_run_id)
              ? "missions.office.modelUnknown" : "missions.detail.noModel")}</dd>
          </div>
          {assignment?.differentRequest && <div>
            <dt>{t("missions.office.requestedModel")}</dt>
            <dd data-testid="detail-requested-model">{assignment.differentRequest}</dd>
          </div>}
          <div>
            <dt>{t("missions.detail.attempt", { n: task.attempt_count })}</dt>
            <dd data-testid="detail-run-state">{primaryRun ? runStateLabel(t, primaryRun.state) : "—"}</dd>
          </div>
          <div>
            <dt>{t("missions.detail.elapsed")}</dt>
            <dd data-testid="detail-elapsed">{primaryRun ? formatElapsedTime(primaryRun.active_time_ms) : "—"}</dd>
            <span
              className="mission-info-icon"
              role="img"
              tabIndex={0}
              title={t("missions.time.savedNote")}
              aria-label={`${t("missions.detail.savedNoteLabel")}: ${t("missions.time.savedNote")}`}
              data-testid="detail-saved-note"
            >
              ⓘ
            </span>
          </div>
        </dl>
        {mayWait && (mission.state === "running" || mission.state === "paused") &&
          <WaitingDetails key={`waiting-${task.id}`} task={task} mission={mission} />}
        {task.integration ? <IntegratorAssignment task={task} /> : null}
        <BlockedReason task={task} run={primaryRun} />
        {failedRun && failureCode && !hasFailureNotice ? (
          <StatusNotice
            key={failedRun.id}
            testId={failureCode === "AUTH_REQUIRED" ? "run-auth-required" : "run-failure"}
            line={missionError(t, { code: failureCode, message: "" }).message}
            details={failureCode === "AUTH_REQUIRED" && !failedRun.binding_snapshot && <p>{t("missions.error.loginHelp")}</p>}
          />
        ) : null}
        <RateLimitNotice task={task} onChangeModel={changeModel} />
        <RetryNotice task={task} onChangeModel={changeModel} />
        <PlanRepairNotice task={task} run={primaryRun} />
        <RequiredRepairNotice mission={mission} task={task} />
        {userAttested ? <RunAttestedNotice /> : <RecoveryNotice run={primaryRun} />}
        <RunExitAttestation mission={mission} run={primaryRun} />
        <CapabilityNotice task={task} run={primaryRun} onChangeModel={changeModel} onOpenSettings={openSettings} />
        <TaskActions
          key={task.id}
          office={props.office}
          mission={mission}
          task={task}
          controls={controls}
          pickerOpen={pickerOpen && officeCanAssign}
          onPickerOpenChange={setPickerOpen}
          onOpenLead={props.onOpenLead}
          onOpenSettings={openSettings}
          onFocusTask={() => titleRef.current?.focus()}
        />
        {isDeterministicIntegration(task) ? (
          <p className="muted" data-testid="integration-instructions">
            {t("missions.detail.integrationInstructions")}
          </p>
        ) : (
          <>
            <button
              type="button"
              className="mission-instruct-toggle"
              aria-expanded={instructOpen}
              onClick={() => setInstructOpen(!instructOpen)}
              data-testid="instruct-toggle"
            >
              {t("missions.detail.instruct")}
            </button>
            {instructOpen ? (
              // 수신자가 바뀌면 이전 입력창의 초점과 IME 조합 상태를 넘기지 않는다.
              <TaskComposer key={task.id} mission={mission} task={task} model={model} />
            ) : null}
          </>
        )}
      </header>
      <div className="mission-detail-tabs" role="tablist" aria-label={task.title} onKeyDown={onTabKeyDown}>
        {tabs.map((tab) => (
          <button
            key={tab}
            ref={(node) => {
              if (tab === "exec" && !node) hadExecFocus.current = document.activeElement === tabRefs.current.exec;
              tabRefs.current[tab] = node;
            }}
            type="button"
            role="tab"
            id={`${idPrefix}mission-detail-tab-${tab}`}
            aria-selected={activeTab === tab}
            aria-controls={`${idPrefix}mission-detail-panel-${tab}`}
            tabIndex={activeTab === tab ? 0 : -1}
            className={`mission-detail-tab${activeTab === tab ? " active" : ""}`}
            data-testid={`detail-tab-${tab}`}
            onClick={() => props.onDetailTabChange(tab)}
          >
            {tabLabel(tab)}
          </button>
        ))}
      </div>
      <div className="mission-detail-body">
        {/* 활동 탭은 같은 실행의 로그와 읽은 위치를 유지하고, 숨겨진 동안 조회만 멈춘다. */}
        {tabs.filter((tab) => tab !== activeTab && tab !== "activity").map((tab) => (
          <div key={tab} role="tabpanel" id={`${idPrefix}mission-detail-panel-${tab}`} aria-labelledby={`${idPrefix}mission-detail-tab-${tab}`} hidden />
        ))}
        <div role="tabpanel" id={`${idPrefix}mission-detail-panel-activity`} aria-labelledby={`${idPrefix}mission-detail-tab-activity`} hidden={activeTab !== "activity"}>
          {primaryRun?.result_ref && (task.state === "succeeded" || task.state === "failed") && primaryRun.state === task.state && (
            <RunResult key={`result-${primaryRun.id}`} task={task} artifact={primaryRun.result_ref} />
          )}
          <ActivityTab
            key={primaryRun?.id}
            active={activeTab === "activity"}
            missionId={mission.id}
            runId={primaryRun?.id ?? null}
            onRetry={() => tabRefs.current.activity?.focus({ preventScroll: true })}
          />
        </div>
        {activeTab === "exec" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-exec`} aria-labelledby={`${idPrefix}mission-detail-tab-exec`}>
            <p className="mission-exec-note">{t("missions.detail.execUnsupported")}</p>
            <p className="muted">{t("missions.detail.execNoAttachNote")}</p>
            {/* macOS WebKit에서도 Tab으로 닿게 하고, 패널이 사라지면 선택한 탭으로 초점을 옮긴다. */}
            <button type="button" tabIndex={0} onClick={() => selectAndFocusTab("activity")} data-testid="open-activity">
              {t("missions.detail.execOpenActivity")}
            </button>
          </div>
        ) : null}
        {activeTab === "changes" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-changes`} aria-labelledby={`${idPrefix}mission-detail-tab-changes`}>
            <ChangesTab
              key={JSON.stringify([task.id, candidateId, changesAttempt])}
              mission={mission}
              task={task}
              onRetry={() => {
                tabRefs.current.changes?.focus({ preventScroll: true });
                setChangesAttempt((attempt) => attempt + 1);
              }}
            />
          </div>
        ) : null}
        {activeTab === "verification" ? (
          <div role="tabpanel" id={`${idPrefix}mission-detail-panel-verification`} aria-labelledby={`${idPrefix}mission-detail-tab-verification`}>
            <VerificationTab mission={mission} task={task} />
          </div>
        ) : null}
      </div>
    </section>
  );
}

// ---------------------------------------------------------------- 헤더 보조

function IntegratorAssignment({ task }: { task: Task }): JSX.Element {
  const { t } = useI18n();
  const [binding, setBinding] = useState<Binding | null>(null);
  useEffect(() => {
    let alive = true;
    setBinding(null);
    void getMissionClient()?.bindingList().then(result => {
      if (alive) setBinding(result.bindings.find(b => b.id === task.binding_id) ?? null);
    }, () => { if (alive) setBinding(null); });
    return () => { alive = false; };
  }, [task.binding_id]);
  return <p className="muted" data-testid="integration-assignment">{t("missions.integration.assignment", {
    model: binding ? `${binding.label} · ${binding.model_id}` : t("missions.integration.bindingUnavailable"),
  })}</p>;
}

/** 전용 안내가 따로 있는 blocked code — 이유 줄을 중복해 보여 주지 않는다. */
function blockedReasonCoveredByNotice(task: Task, run: Run | null): boolean {
  const code = task.blocked_code;
  if (code === null) return false;
  if (["provider_rate_limited", "transient_retry", "plan_format_repair"].includes(code) || capabilityBlocked(code)) return true;
  return (code === "outcome_unknown" || code === "outcome_unknown_ended") && run !== null && ["unknown", "interrupted"].includes(run.state);
}

/** 제공자 결과(AgentResult JSON)가 blocked면 그 보고 artifact. */
function blockedReportRef(text: string | null): ArtifactRef | null {
  if (!text) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (!value || typeof value !== "object") return null;
    const record = value as { kind?: unknown; report_ref?: unknown };
    const ref = record.report_ref as Partial<ArtifactRef> | undefined;
    return record.kind === "blocked" && ref && typeof ref.id === "string" && typeof ref.bytes === "string" ? (ref as ArtifactRef) : null;
  } catch {
    return null;
  }
}

function BlockedReason({ task, run }: { task: Task; run: Run | null }): JSX.Element | null {
  const { t } = useI18n();
  const blocked = task.state === "blocked";
  const providerBlocked = blocked && (task.blocked_code?.startsWith("provider_blocked:") ?? false);
  const reasonRef = useRef<HTMLParagraphElement>(null);
  const [attempt, setAttempt] = useState(0);
  const resultRef = providerBlocked ? run?.result_ref ?? null : null;
  const result = useArtifactText(resultRef, attempt);
  const reportRef = resultRef ? blockedReportRef(result.text) : null;
  const report = useArtifactText(reportRef, attempt);
  if (!blocked || blockedReasonCoveredByNotice(task, run)) return null;
  return (
    <div data-testid="blocked-reason">
      <p ref={reasonRef} tabIndex={-1} className="mission-blocked-reason">{t("missions.detail.blockedReason", { reason: blockedReasonLabel(t, task.blocked_code) })}</p>
      {result.error || report.error ? (
        <>
          <p className="mission-area-error" role="alert">{t("missions.detail.blockedReportError")}</p>
          <button type="button" onClick={() => {
            reasonRef.current?.focus();
            setAttempt(value => value + 1);
          }}>{t("missions.common.retry")}</button>
        </>
      ) : (resultRef && result.text === null) || (reportRef && report.text === null) ? (
        <p className="muted" role="status">{t("missions.detail.blockedReportLoading")}</p>
      ) : report.text ? (
        <details open>
          <summary>{t("missions.detail.blockedReport")}</summary>
          <pre className="mission-blocked-report" data-testid="blocked-report">{report.text}</pre>
        </details>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- 활동 탭

const emptyOutput = { text: "", truncated: false };
const initialActivity = { latest: emptyOutput, visible: emptyOutput, following: true, issue: null as { index: number } | null };

function ActivityTab(props: { active: boolean; missionId: string; runId: string | null; onRetry: () => void }): JSX.Element | null {
  const { t } = useI18n();
  const [activity, setActivity] = useState(initialActivity);
  const { visible, following } = activity;
  const logId = useId();
  const [selected, setSelected] = useState<ActivityFilter | null>(null);
  const filter = selected ?? "all";
  const [showContext, setShowContext] = useState(false);
  const expanded = filter !== "all" && showContext;
  const view = expanded ? filter + ":context" : filter;
  const { rows, hasEvents } = useMemo(() => activityWindow(visible.text, t), [visible.text, t]);
  // 앞뒤 기록으로만 표시된 문제는 현재 필터의 탐색 대상에 포함하지 않는다.
  const issues = useMemo(() => filter === "all" || filter === "problems"
    ? rows.problems : rows[filter].filter(line => line.problem), [rows, filter]);
  const currentIssue = activity.issue && issues[activity.issue.index];
  // 읽던 화면이 유지되는 동안에만 최신 표시 범위의 문제를 따로 집계한다.
  const held = visible !== activity.latest;
  const latestProblems = useMemo(() => held ? activityWindow(activity.latest.text, t).rows.problems.length : 0,
    [held, activity.latest, t]);
  const display = useMemo(() => {
    const matches = rows[filter];
    if (!matches.length) return t("missions.activity.empty", { filter: t("missions.activity.filter." + filter) });
    const lines = expanded ? activityWithContext(rows.all, matches, t) : matches;
    if (!hasEvents) return lines.map(line => line.text).join("\n");
    return lines.map((line, index) => {
      const { text, label, problem, context } = line;
      const newline = index ? "\n" : "";
      if (!label && !context) return newline + text;
      return <Fragment key={index}>{newline}
        <span className={context ? "mission-activity-context" : undefined} data-current-issue={line === currentIssue || undefined}>
          {label && <strong data-activity-match={(filter !== "all" && !context) || undefined}
            className={problem ? "is-problem" : undefined}>{label}</strong>}{text}
        </span>
      </Fragment>;
    });
  }, [rows, hasEvents, filter, expanded, currentIssue, t]);
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState<"missions.detail.activityError" | "missions.detail.activityOffsetError" | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const nextOffset = useRef<string | null>("0");
  const reconnects = useMissionConnectionStore((s) => s.reconnects);
  const [complete, setComplete] = useState(false);
  const logRef = useRef<HTMLPreElement | null>(null);
  const latestButton = useRef<HTMLButtonElement | null>(null);
  const focusedAction = useRef<HTMLElement | null>(null);
  const readingTop = useRef<Record<string, number>>({});
  const contextAnchor = useRef<{ index: number; top: number } | null>(null);

  useEffect(() => {
    // A reconnect resumes the same run from its committed offset, even after a failed read.
    if (!props.active || complete) return;
    setLoaded(false);
    setError(null);
    const runId = props.runId;
    if (runId === null) return;
    const client = getMissionClient();
    if (!client) {
      setError("missions.detail.activityError");
      return;
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    let stopped = false;
    const stopPolling = () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", poll);
    };
    const poll = async (): Promise<void> => {
      clearTimeout(timer);
      if (stopped || document.hidden || reading) return;
      reading = true;
      let requestingPage = false;
      try {
        // Commit the current page and its offset together, even if the window hides during the read.
        for (let i = 0; i < 4 && !document.hidden; i++) {
          const restart = nextOffset.current === null;
          const offset = nextOffset.current ?? "0";
          requestingPage = true;
          const page = await client.missionActivity({ mission_id: props.missionId, run_id: runId, after_offset: offset, max_bytes: 65536 });
          requestingPage = false;
          if (stopped) return;
          let text = "";
          if (page.body_ref) {
            text = await readArtifactText(client, page.body_ref.id, Number(page.body_ref.bytes));
            if (stopped) return;
          }
          let gap = false;
          try {
            gap = BigInt(page.next_offset) > BigInt(offset) + BigInt(page.body_ref?.bytes ?? "0");
          } catch { /* Invalid offsets remain the daemon's error to report. */ }
          if (restart) {
            readingTop.current = {};
            setActivity(initialActivity);
          }
          if (text || gap) setActivity((current) => {
            const previous = current.latest;
            const separator = gap && previous.text
              ? `${previous.text.endsWith("\n") ? "" : "\n"}${t("missions.result.logOmitted")}\n`
              : "";
            const output = previous.text + separator + text;
            // 긴 줄은 앞에서 한 번만 훑고, 200줄을 넘을 때만 뒤에서 표시할 경계를 찾는다.
            const end = output.length - (output.endsWith("\n") ? 1 : 0);
            let cut = Math.max(0, output.length - 262144);
            let cursor = cut;
            let breaks = 0;
            while (breaks < 200) {
              const newline = output.indexOf("\n", cursor);
              if (newline < 0 || newline >= end) break;
              cursor = newline + 1;
              breaks++;
            }
            if (breaks === 200) {
              let boundary = end;
              for (let line = 0; line < 200; line++) boundary = output.lastIndexOf("\n", boundary - 1);
              cut = boundary + 1;
            }
            const latest = { text: output.slice(cut), truncated: previous.truncated || gap || cut > 0 };
            // 문제를 탐색하거나 앞줄이 잘리면 읽던 화면을 보관하고 새 기록은 별도로 받는다.
            const hold = !current.following && (current.issue !== null || cut > 0 || current.visible !== previous);
            return { ...current, latest, visible: hold ? current.visible : latest };
          });
          const advanced = page.next_offset !== offset;
          nextOffset.current = page.next_offset;
          if (page.complete) {
            setComplete(true);
            stopPolling();
            break;
          }
          if (!advanced || !page.body_ref) break;
        }
        setError(null);
        setLoaded(true);
        if (!stopped && !document.hidden) timer = setTimeout(poll, 1000);
      } catch (cause) {
        if (!stopped) {
          stopPolling();
          // 활동 조회에서 거부된 위치만 초기화한다. 본문 읽기 실패는 같은 위치에서 재시도한다.
          const invalidOffset = requestingPage && nextOffset.current !== null && nextOffset.current !== "0"
            && cause instanceof RpcClientError && cause.code === "INVALID_ARGUMENT";
          if (invalidOffset) nextOffset.current = null;
          setError(invalidOffset ? "missions.detail.activityOffsetError" : "missions.detail.activityError");
        }
      } finally {
        reading = false;
      }
    };
    document.addEventListener("visibilitychange", poll);
    void poll();
    return stopPolling;
  }, [props.active, props.missionId, props.runId, refreshKey, reconnects, complete]);

  // 앞뒤 기록을 펼치거나 접어도 읽던 첫 일치 항목을 같은 높이에 둔다.
  const toggleContext = () => {
    if (!rows[filter].length) return;
    const log = logRef.current;
    if (log && !following) {
      const { top, bottom } = log.getBoundingClientRect();
      const matches = log.querySelectorAll<HTMLElement>("[data-activity-match]");
      for (let index = 0; index < matches.length; index++) {
        const rect = matches[index].getBoundingClientRect();
        if (rect.top >= bottom) break;
        if (rect.bottom <= top) continue;
        contextAnchor.current = { index, top: rect.top - top };
        break;
      }
    }
    setShowContext(value => !value);
  };

  // 다른 상세 탭에서 돌아올 때도 읽던 위치 또는 최신 출력을 복원한다.
  useLayoutEffect(() => {
    const log = logRef.current;
    const anchor = contextAnchor.current;
    contextAnchor.current = null;
    if (!props.active || !log) return;
    if (activity.issue) {
      const label = log.querySelector<HTMLElement>("[data-current-issue] strong");
      if (label) {
        log.scrollTop += label.getBoundingClientRect().top - log.getBoundingClientRect().top - log.clientHeight / 3;
        readingTop.current[view] = log.scrollTop;
        return;
      }
    }
    if (!following && anchor) {
      const match = log.querySelectorAll<HTMLElement>("[data-activity-match]")[anchor.index];
      if (match) {
        log.scrollTop += match.getBoundingClientRect().top - log.getBoundingClientRect().top - anchor.top;
        readingTop.current[view] = log.scrollTop;
        return;
      }
    }
    log.scrollTop = following ? log.scrollHeight : (readingTop.current[view] ?? 0);
  }, [props.active, visible, following, view, activity.issue]);

  // 표시 범위나 자동 추적 상태가 바뀌어 사라진 버튼의 초점만 복원한다.
  useLayoutEffect(() => {
    if (!focusedAction.current || focusedAction.current.isConnected) return;
    focusedAction.current = null;
    if (document.activeElement === document.body) {
      (latestButton.current ?? logRef.current)?.focus({ preventScroll: true });
    }
  }, [props.active, following, latestProblems, filter, issues.length, hasEvents]);

  const setFollowing = (follow: boolean) => {
    if (follow) readingTop.current = {};
    setActivity(current => ({
      ...current, following: follow, visible: follow ? current.latest : current.visible, issue: null,
    }));
  };

  const onScroll = () => {
    const log = logRef.current;
    if (!log) return;
    // 필터 전환이나 문제 탐색으로 프로그램이 스크롤한 경우 자동 추적을 다시 켜지 않는다.
    if (!following && (log.scrollHeight <= log.clientHeight || log.scrollTop === readingTop.current[view])) return;
    readingTop.current[view] = log.scrollTop;
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight <= 24;
    if (atBottom !== following) setFollowing(atBottom);
  };

  const jumpToLatest = (target: ActivityFilter) => {
    if (target !== filter) setSelected(target);
    setFollowing(true);
    logRef.current?.focus({ preventScroll: true });
  };

  const moveIssue = (step: -1 | 1) => {
    if (!issues.length) return;
    setActivity(current => {
      const from = current.issue?.index ?? (step === 1 ? -1 : 0);
      const index = (from + step + issues.length) % issues.length;
      return { ...current, following: false, issue: { index } };
    });
  };

  if (!props.active) return null;
  if (props.runId === null) {
    return <p className="muted" data-testid="activity-empty">{t("missions.detail.activityNoRun")}</p>;
  }
  const requestNotice = error ? (
    <div>
      <p className="mission-area-error" role="alert">{t(error)}</p>
      <button type="button" onClick={() => {
        props.onRetry();
        setRefreshKey((k) => k + 1);
      }}>
        {t("missions.detail.activityRefresh")}
      </button>
    </div>
  ) : !loaded ? (
    <p className="muted" role="status" data-testid="activity-loading">{t("missions.detail.activityLoading")}</p>
  ) : null;
  const truncatedNotice = visible.truncated ? (
    <p className="muted" role="note" data-testid="activity-truncated">{t("missions.detail.activityTruncated")}</p>
  ) : null;
  if (!visible.text && requestNotice) return <>{truncatedNotice}{requestNotice}</>;
  if (!visible.text) return (
    <>
      {truncatedNotice}
      <p className="muted" role="status" data-testid="activity-empty">
        {t(complete ? "missions.detail.activityFinishedEmpty" : "missions.detail.activityEmpty")}
      </p>
    </>
  );
  const problemAction = latestProblems > 0 ? t("missions.detail.activityLatestProblems", { count: latestProblems }) : null;
  return (
    <div className="mission-activity" onKeyDown={event => {
      if (!issues.length || event.key !== "F8" || event.defaultPrevented || event.ctrlKey || event.altKey ||
        event.metaKey || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
      event.preventDefault();
      if (!event.repeat) moveIssue(event.shiftKey ? -1 : 1);
    }}>
      {truncatedNotice}
      {(hasEvents || selected !== null) && (
        <div className="mission-activity-filters" role="group" aria-label={t("missions.activity.filters")}
          onFocus={event => { focusedAction.current = event.target; }}
          onBlur={event => { if (event.relatedTarget) focusedAction.current = null; }}>
          {activityFilters.map(key => (
            <button key={key} type="button" data-activity-filter={key} aria-pressed={filter === key}
              aria-controls={logId} onClick={() => {
                if (key !== filter && activity.issue) setActivity(current => ({ ...current, issue: null }));
                setSelected(key);
              }}>
              {t("missions.activity.filter." + key)}
              {key !== "all" && <span className={key === "problems" && rows[key].length ? "is-problem" : undefined}> {rows[key].length}</span>}
            </button>
          ))}
          {issues.length > 0 && <span className="mission-activity-issues">
            <button type="button" aria-controls={logId} aria-keyshortcuts="Shift+F8"
              aria-label={t("missions.activity.previousIssue")} title={t("missions.activity.previousIssue") + " (Shift+F8)"}
              onClick={() => moveIssue(-1)}>↑</button>
            <span role="status" aria-atomic="true">
              {activity.issue && currentIssue ? <>
                {activity.issue.index + 1}/{issues.length}
                <span className="mission-sr-only"> {currentIssue.label}{currentIssue.text}</span>
              </> : t("missions.activity.filter.problems")}
            </span>
            <button type="button" aria-controls={logId} aria-keyshortcuts="F8"
              aria-label={t("missions.activity.nextIssue")} title={t("missions.activity.nextIssue") + " (F8)"}
              onClick={() => moveIssue(1)}>↓</button>
          </span>}
          {filter !== "all" && <button type="button" data-activity-context aria-pressed={showContext}
            aria-disabled={!rows[filter].length} aria-controls={logId} onClick={toggleContext}>
            {t("missions.activity.context")}
          </button>}
        </div>
      )}
      <pre id={logId} ref={logRef} className="mission-activity-log" data-testid="activity-log" tabIndex={0} onScroll={onScroll}
        role="log" aria-label={filter === "all" ? t("missions.detail.tab.activity")
          : t("missions.detail.tab.activity") + " · " + t("missions.activity.filter." + filter)}
        aria-live={following ? "polite" : "off"} aria-atomic="false">
        {display}
      </pre>
      {!following && (
        <div className="mission-activity-actions"
          onFocus={event => { focusedAction.current = event.target; }}
          onBlur={event => { if (event.relatedTarget) focusedAction.current = null; }}>
          <button type="button" ref={latestButton} aria-controls={logId}
            onClick={() => jumpToLatest(filter)} data-testid="activity-latest">
            {filter === "problems" && problemAction ? problemAction
              : t(held ? "missions.detail.activityNewOutput" : "missions.detail.activityLatest")}
          </button>
          {problemAction && filter !== "problems" && (
            <button type="button" className="is-problem" aria-controls={logId}
              onClick={() => jumpToLatest("problems")} data-testid="activity-latest-problems">
              {problemAction}
            </button>
          )}
        </div>
      )}
      {requestNotice ?? (
        <span className="muted" role="status" data-testid="activity-status">
          {t(complete ? "missions.detail.activityFinished" : "missions.detail.activityUpdating")}
        </span>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- 변경 탭

/** allowed_paths 한 항목이 path를 덮는가(`dir`, `dir/`, `dir/**` 형식). */
function pathInScope(path: string, scope: string): boolean {
  const base = scope.replace(/\/\*\*?$/, "").replace(/\*\*?$/, "").replace(/\/+$/, "");
  if (base === "" || base === ".") return true;
  return path === base || path.startsWith(`${base}/`);
}

function ManifestEntryList({ entries }: { entries: readonly ManifestEntry[] }): JSX.Element {
  const { t } = useI18n();
  return (
    <ManifestFileList entries={entries}>
      {(entry) => {
        const kind = entry.change === "added" ? "add" : entry.change === "deleted" ? "delete" : "modify";
        const labelKey = manifestChangeLabelKey(entry.change);
        return (
          <li key={entry.path} className={`change-${kind}`} data-testid="changes-entry">
            <span aria-hidden="true" title={labelKey ? t(labelKey) : entry.change}>
              {kind === "add" ? "+" : kind === "delete" ? "-" : "~"}
            </span>{" "}
            {entry.path}
          </li>
        );
      }}
    </ManifestFileList>
  );
}

function ChangesTab(props: { mission: Mission; task: Task; onRetry: () => void }): JSX.Element {
  const { t } = useI18n();
  const candidateId = props.mission.candidate_id;
  const candidate = useMissionStore((s) => (candidateId ? s.candidates[candidateId] ?? null : null));
  const manifest = useArtifactText(candidate ? candidate.manifest_ref : null);
  const { entries, unreadable } = useMemo(() => parseCandidateManifest(manifest.text), [manifest.text]);
  const scopes = props.task.contract.allowed_paths;
  const { scoped, others } = useMemo(() => {
    const scoped: ManifestEntry[] = [];
    if (!scopes.length) return { scoped, others: entries };
    const others: ManifestEntry[] = [];
    for (const entry of entries) {
      if (scopes.some(scope => pathInScope(entry.path, scope))) scoped.push(entry);
      else others.push(entry);
    }
    return { scoped, others };
  }, [entries, scopes]);
  const taskRunIds = useMissionStore(useShallow((s) => selectTaskRuns(s, props.task.id).map((run) => run.id)));

  const inFlight =
    props.mission.phase === "implementing" || props.mission.phase === "integrating";

  if (!candidate) {
    return (
      <p className={inFlight ? "mission-changes-progress" : "muted"} data-testid="changes-state">
        {inFlight ? t("missions.detail.changesInProgress") : t("missions.detail.noChanges")}
      </p>
    );
  }
  const commit = candidate.commit_oid.slice(0, 10);
  const included = candidate.source_run_ids.some((id) => taskRunIds.includes(id));
  return (
    <div>
      {manifest.error || (manifest.text !== null && unreadable) ? (
        <>
          <p className="mission-area-error" role="alert" data-testid="changes-state">
            {t("missions.result.changesUnreadable", { commit })}
          </p>
          <button type="button" onClick={() => {
            if (manifest.text !== null) discardArtifactText(getMissionClient(), candidate.manifest_ref.id, manifest.text);
            props.onRetry();
          }}>{t("missions.common.retry")}</button>
        </>
      ) : (
        <p role="status" className={manifest.text === null ? "muted" : undefined} data-testid="changes-state">
          {manifest.text === null
            ? t("missions.result.changesLoading", { commit })
            : t("missions.detail.changesCaptured", { count: entries.length })}
        </p>
      )}
      {taskRunIds.length > 0 ? (
        <p className="muted" data-testid="changes-task-inclusion">
          {t(included ? "missions.detail.changes.taskIncluded" : "missions.detail.changes.taskNotIncluded")}
        </p>
      ) : null}
      {scoped.length > 0 ? (
        <div data-testid="changes-task-scope">
          <p className="mission-detail-section-title">{t("missions.detail.changes.taskScope")}</p>
          <ManifestEntryList entries={scoped} />
        </div>
      ) : null}
      {others.length > 0 ? (
        <div data-testid="changes-other">
          {scoped.length > 0 ? <p className="mission-detail-section-title">{t("missions.detail.changes.otherFiles")}</p> : null}
          <ManifestEntryList entries={others} />
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- 검증 탭

function VerificationRow({ verification }: { verification: Verification }): JSX.Element {
  const { t } = useI18n();
  return (
    <li className={`verification-${verification.status}`} data-testid="verification-row">
      <span aria-hidden="true">{verification.status === "passed" ? "✓" : verification.status === "failed" ? "✗" : "?"}</span>{" "}
      <span data-testid="verification-status">{t(verificationStatusLabelKey(verification.status))}</span>
      {/* 입력 무결성은 결과와 별개의 보장 수준이다 — "통과"를 섞지 않는다. */}
      <span className="muted" data-testid="verification-integrity"> · {t(inputIntegrityNoteKey(verification.input_integrity))}</span>
      {verification.exit_code !== null ? (
        <span className="muted"> · {t("missions.detail.verification.exit", { code: verification.exit_code })}</span>
      ) : null}
    </li>
  );
}

function VerificationTab(props: { mission: Mission; task: Task }): JSX.Element {
  const { t } = useI18n();
  const candidateId = props.mission.candidate_id;
  const verifications = useMissionStore(useShallow((s) =>
    candidateId ? selectCandidateVerifications(s, candidateId) : []));
  if (verifications.length === 0) {
    return <p className="muted" data-testid="verification-empty">{t("missions.detail.verificationEmpty")}</p>;
  }
  const requirementIds = props.task.contract.requirement_ids;
  const related = verifications.filter((verification) => verification.task_id === props.task.id
    || verification.requirement_ids.some((id) => requirementIds.includes(id)));
  const others = verifications.filter((verification) => !related.includes(verification));
  return (
    <div data-testid="verification-list">
      {related.length > 0 ? (
        <>
          <p className="mission-detail-section-title">{t("missions.detail.verification.task")}</p>
          <ul className="mission-verification-list" data-testid="verification-task">
            {related.map((verification) => <VerificationRow key={verification.id} verification={verification} />)}
          </ul>
        </>
      ) : null}
      {others.length > 0 ? (
        <>
          {related.length > 0 ? <p className="mission-detail-section-title">{t("missions.detail.verification.other")}</p> : null}
          <ul className="mission-verification-list" data-testid="verification-other">
            {others.map((verification) => <VerificationRow key={verification.id} verification={verification} />)}
          </ul>
        </>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------- task 제어

interface DisabledReason {
  key: string;
  /** 링크 "Lead 대화에서 대체 계획 요청"을 붙인다. */
  askLead?: boolean;
}

interface ControlState {
  hasLiveRun: boolean;
  cancel: { visible: boolean; labelKey: string };
  retry: { visible: boolean; disabled: boolean; reason: DisabledReason | null };
  reassign: { visible: boolean; disabled: boolean; reason: DisabledReason | null; action: ReassignAction; labelKey: string };
  requiredCancelled: boolean;
}

/** 할 일 제어 버튼의 표시/활성/비활성 사유(RunDetail 헤더와 notice 행동이 같이 쓴다). */
function useTaskControls(mission: Mission, task: Task, primaryRun: Run | null): ControlState {
  const repairOwner = useMissionStore((s) => requiredRepairOwner(s, task));
  const integrationConflict = useMissionStore((s) => isDeterministicIntegration(task) && Object.values(s.decisions).some((d) =>
    d.mission_id === mission.id && d.kind === "conflict" && d.state === "open"
    && d.requesting_run_id !== null && s.runs[d.requesting_run_id]?.task_id === task.id));
  const hasLiveRun = runHoldsTask(primaryRun);
  const terminal = ["succeeded", "cancelled", "superseded"].includes(task.state);
  const missionActive = ["running", "paused", "pausing"].includes(mission.state);
  const canRetryMission = missionActive && repairOwner === null;
  const cancelledInPhase = task.state === "cancelled" && task.active_run_id === null && taskRunsInPhase(task, mission);
  const canAssignIntegrator = task.integration != null && integrationConflict;
  const canReassignWithoutRetry = canAssignIntegrator || ["planned", "ready"].includes(task.state)
    || (task.state === "blocked" && (capabilityBlocked(task.blocked_code)
      || ["cost_limit", "cost_unknown", "provider_rate_limited", "transient_retry", "plan_format_repair", "outcome_unknown_ended"].includes(task.blocked_code ?? "")));

  const liveReason: DisabledReason | null = hasLiveRun
    ? { key: primaryRun && ["stopping", "unknown", "interrupted"].includes(primaryRun.state) ? "missions.detail.disabled.stopping" : "missions.detail.disabled.running" }
    : null;
  const missionReason: DisabledReason | null = !canRetryMission
    ? { key: repairOwner !== null ? "missions.detail.disabled.repairOwner" : "missions.detail.disabled.missionState" }
    : null;
  const laterPhase: DisabledReason = { key: "missions.detail.disabled.laterPhase", askLead: true };

  const retryVisible = task.state === "failed" || task.state === "cancelled";
  const retryReason: DisabledReason | null = liveReason ?? missionReason
    ?? (integrationConflict ? { key: "missions.detail.disabled.integrationConflict" } : null)
    ?? (task.state === "cancelled" && !cancelledInPhase ? laterPhase : null);

  const reassignVisible = !isDeterministicIntegration(task) || canAssignIntegrator;
  const quiet = task.state === "succeeded" || task.state === "superseded";
  const reassignReason: DisabledReason | null = task.kind === "verify" ? { key: "missions.detail.disabled.verify" }
    : liveReason ?? missionReason
    ?? (!canReassignWithoutRetry && task.state !== "failed" && !cancelledInPhase
      ? (task.state === "cancelled" ? laterPhase : { key: "missions.detail.disabled.notChangeable" })
      : null);

  return {
    hasLiveRun,
    cancel: { visible: !terminal && !isFinishedMissionState(mission.state), labelKey: hasLiveRun ? "missions.detail.actionCancel" : "missions.detail.actionCancelTask" },
    retry: { visible: retryVisible, disabled: retryReason !== null, reason: retryReason },
    reassign: {
      visible: reassignVisible,
      disabled: reassignReason !== null,
      reason: quiet ? null : reassignReason,
      action: canReassignWithoutRetry ? "reassign" : "retry",
      labelKey: canReassignWithoutRetry ? "missions.cost.changeModel" : "missions.detail.actionReassign",
    },
    requiredCancelled: task.state === "cancelled" && task.required && canRetryMission,
  };
}

/** 보드에서도 실행 상세와 같은 재배정·재시도 조건과 취소 확인을 사용한다. */
export function BoardTaskActions({ mission, task, onOpenLead, onFocusTask }: {
  mission: Mission;
  task: Task;
  onOpenLead: () => void;
  onFocusTask: () => void;
}) {
  const primary = useMissionStore(s => selectPrimaryRun(s, task));
  const controls = useTaskControls(mission, task, primary);
  const [pickerOpen, setPickerOpen] = useState(false);
  return <>
    {runUserAttested(primary) ? <RunAttestedNotice /> : <RunExitAttestation mission={mission} run={primary} />}
    <TaskActions mission={mission} task={task} controls={controls}
      pickerOpen={pickerOpen} onPickerOpenChange={setPickerOpen} onFocusTask={onFocusTask}
      onOpenLead={onOpenLead} onOpenSettings={() => useWorkbenchStore.getState().openSettings("missions")} />
  </>;
}

// 관리 패널을 다시 열거나 상세 화면으로 이동해도 같은 연결의 작업 제어는 한 번만 보낸다.
type PendingControl = {
  client: ReturnType<typeof getMissionClient>;
  taskId: string;
  action: "retry" | "cancel" | "model";
};
const usePendingControls = create<PendingControl[]>(() => []);

function TaskActions(props: {
  office?: boolean;
  mission: Mission;
  task: Task;
  controls: ControlState;
  pickerOpen: boolean;
  onPickerOpenChange: (open: boolean) => void;
  onOpenLead?: () => void;
  onOpenSettings: () => void;
  onFocusTask: () => void;
}): JSX.Element {
  const { t } = useI18n();
  const { controls } = props;
  const failedRun = useMissionStore((state) => selectPrimaryRun(state, props.task));
  // 프로세스 시작 거부와 실행 중 연결 실패가 같은 코드로 온다. 미전송은 어댑터가 증명한 경우에만 표시한다.
  const failedCli = props.task.state === "failed" && failedRun?.state === "failed"
    && failedRun.failure_code === "PROVIDER_UNAVAILABLE" ? failedRun.binding_snapshot : null;
  const needsInstallationCheck = failedRun?.failure_code === "CAPABILITY_UNSUPPORTED"
    && failedRun.retry_evidence?.basis === "request_not_submitted";
  const connection = useSyncExternalStore(subscribeMissionClient, getMissionClient, getMissionClient);
  const matchesTask = (entry: PendingControl) => entry.client === connection && entry.taskId === props.task.id;
  const pendingAction = usePendingControls(entries => entries.find(matchesTask)?.action ?? null);
  const busy = pendingAction !== null;
  const [failure, setFailure] = useState<{
    error: MissionUiError;
    action: "cancel" | "retry";
    labelKey: string;
    guard: TaskActionGuard;
  } | null>(null);
  // 오류 안내에서도 기본 재시도 버튼의 제한과 원래 실행의 유효성을 확인한다.
  const staleRetry = useMissionStore(state =>
    failure?.error.action === "retry" && (
      (failure.action === "cancel" && !controls.cancel.visible)
      || (failure.action === "retry" && (!controls.retry.visible || controls.retry.disabled))
      || !taskActionGuardHolds(state, failure.guard)
    ));
  /** 확인창을 열 때 본 동작과 대상을 함께 보존한다. */
  const [pendingCancel, setPendingCancel] = useState<{ guard: TaskActionGuard; labelKey: string } | null>(null);
  const confirmId = useId();
  const pickerId = useId();
  const cancelTrigger = useRef<HTMLButtonElement>(null);
  const captureGuard = () => selectTaskActionGuard(useMissionStore.getState(), props.task);
  const dependentCount = useDependentCount(props.mission.id, props.task.id);

  const dismissCancel = () => {
    setPendingCancel(null);
    if (cancelTrigger.current && !cancelTrigger.current.matches(":disabled")) {
      cancelTrigger.current.focus();
    } else {
      props.onFocusTask();
    }
  };

  const beginControl = (action: PendingControl["action"]) => {
    if (usePendingControls.getState().some(matchesTask)) return false;
    usePendingControls.setState(entries => [...entries, { client: connection, taskId: props.task.id, action }], true);
    setFailure(null);
    return true;
  };
  const endControl = () => {
    usePendingControls.setState(entries => entries.filter(entry => !matchesTask(entry)), true);
  };

  const control = async (action: "cancel" | "retry", guard: TaskActionGuard) => {
    if (!beginControl(action)) return;
    try {
      const client = getMissionClient();
      if (!client) throw new Error(t("missions.sync.noClient"));
      if (action === "retry" && needsInstallationCheck) {
        const bindingId = failedRun?.binding_snapshot?.id;
        if (!bindingId) throw new Error(t("missions.compatibility.recheckMissing"));
        const result = await client.bindingProbe({ binding_id: bindingId });
        if (result.installation !== "verified") {
          throw new Error(t(`missions.settings.probeStatus.${result.installation}`));
        }
        if (!bindingSupportsTask(result.binding, props.task.kind)) {
          throw new Error(t("missions.compatibility.recheckUnsupported"));
        }
        // Probe persists fresh daemon-owned evidence. Retry still checks that
        // this is the same failed task and uses the latest mission revision.
        await useMissionStore.getState().syncMission(props.mission.id);
      }
      const result = await mutateWithResync(props.mission.id, (latest) => {
        // 누른 순간과 할 일 상태·배정·실행·시도 수가 달라졌으면 보내지 않는다(재동기화 뒤 재전송 포함).
        if (isFinishedMissionState(latest.state) || !taskActionGuardHolds(useMissionStore.getState(), guard)) return null;
        return client.missionTaskControl({
          request_id: newRequestId(),
          mission_id: latest.id,
          expected_revision: latest.revision,
          task_id: props.task.id,
          action,
          binding_id: null,
        });
      });
      if (client === getMissionClient()) {
        await syncMissionFromHint(props.mission.id, result.event_seq);
      }
    } catch (cause) {
      const labelKey = action === "cancel" ? controls.cancel.labelKey : "missions.detail.actionRetry";
      setFailure({ error: missionError(t, cause), action, labelKey, guard });
    } finally {
      endControl();
    }
  };

  // 같은 이유는 한 번만 보여 준다(다시 시도·모델 변경이 같은 이유로 막힌 경우).
  const reasons: DisabledReason[] = [];
  for (const [visible, reason] of [
    [controls.retry.visible, controls.retry.reason],
    [controls.reassign.visible, controls.reassign.reason],
  ] as const) {
    if (visible && reason && !reasons.some((existing) => existing.key === reason.key)) reasons.push(reason);
  }

  return (
    <div className="mission-task-actions">
      {pendingAction === "retry" && !needsInstallationCheck && (
        <span role="status">{t("missions.detail.retryPending")}</span>
      )}
      {pendingAction === "cancel" && (
        <span role="status">{t(controls.hasLiveRun ? "missions.control.cancelPending" : "missions.detail.cancelPending")}</span>
      )}
      {failedCli && failedCli.runtime !== "fake" && (
        <StatusNotice
          key={failedRun?.id}
          testId="cli-failure"
          line={<>
            {t("missions.notice.cliFailed", { cli: CLI_KIND_LABELS[failedCli.runtime] })}
            {failedRun?.retry_evidence?.basis === "request_not_submitted" && <> · {t("missions.notice.cliNotSent")}</>}
          </>}
          actions={<button type="button" disabled={busy} onClick={props.onOpenSettings}>{t("missions.create.openSettings")}</button>}
          details={<>
            <p>{t("missions.notice.cliCheck")}</p>
            {failedCli.program && <code>{failedCli.program}</code>}
          </>}
        />
      )}
      {controls.requiredCancelled ? (
        <p data-testid="required-cancelled-notice">{t("missions.detail.requiredCancelled")}</p>
      ) : null}
      {controls.cancel.visible ? (
        <button
          ref={cancelTrigger}
          type="button"
          className="danger"
          disabled={busy}
          aria-haspopup="dialog"
          aria-expanded={pendingCancel !== null}
          aria-controls={pendingCancel ? confirmId : undefined}
          onClick={() => {
            if (pendingCancel) dismissCancel();
            else setPendingCancel({ guard: captureGuard(), labelKey: controls.cancel.labelKey });
          }}
          data-testid="task-cancel"
        >
          {t(controls.cancel.labelKey)}
        </button>
      ) : null}
      {controls.retry.visible ? (
        <button
          type="button"
          disabled={busy || controls.retry.disabled}
          onClick={() => {
            props.onFocusTask();
            void control("retry", captureGuard());
          }}
          data-testid="task-retry"
        >
          {t(needsInstallationCheck ? (pendingAction === "retry" ? "missions.compatibility.rechecking" : "missions.compatibility.recheckRetry") : "missions.detail.actionRetry")}
        </button>
      ) : null}
      {controls.reassign.visible ? (
        <button
          type="button"
          disabled={busy || controls.reassign.disabled}
          aria-expanded={props.pickerOpen}
          aria-controls={props.pickerOpen ? pickerId : undefined}
          onClick={() => props.onPickerOpenChange(true)}
          data-testid="task-reassign"
        >
          {t(props.office && controls.reassign.action === "reassign" ? "missions.office.assign" : controls.reassign.labelKey)}
        </button>
      ) : null}
      {reasons.map((reason) => (
        <p key={reason.key} className="mission-disabled-reason" data-testid="task-disabled-reason">
          {t(reason.key)}
          {reason.askLead && props.onOpenLead ? (
            <button type="button" className="link" onClick={props.onOpenLead} data-testid="task-ask-lead">
              {t("missions.detail.askLeadReplan")}
            </button>
          ) : null}
        </p>
      ))}
      {pendingCancel && controls.cancel.visible ? (
        <div
          id={confirmId}
          className="mission-inline-confirm"
          role="alertdialog"
          aria-modal={false}
          aria-labelledby={`${confirmId}-title`}
          aria-describedby={props.task.required ? `${confirmId}-impact ${confirmId}-required` : `${confirmId}-impact`}
          data-testid="task-cancel-confirm"
          onKeyDown={(event) => {
            if (event.key === "Tab") return cyclePanelTab(event);
            if (event.key !== "Escape" || event.defaultPrevented) return;
            event.preventDefault();
            event.stopPropagation();
            dismissCancel();
          }}
        >
          <h4 id={`${confirmId}-title`}>{t(pendingCancel.labelKey)} · {props.task.title}</h4>
          <p id={`${confirmId}-impact`}>
            {dependentCount > 0
              ? t("missions.detail.actionCancelConfirm", { count: dependentCount })
              : t("missions.detail.actionCancelConfirmPlain")}
          </p>
          {props.task.required ? <p id={`${confirmId}-required`}>{t("missions.detail.requiredCancelled")}</p> : null}
          <button
            type="button"
            className="danger"
            onClick={() => {
              setPendingCancel(null);
              props.onFocusTask();
              void control("cancel", pendingCancel.guard);
            }}
          >
            {t("missions.common.ok")}
          </button>
          <button type="button" autoFocus onClick={dismissCancel}>
            {t("missions.common.cancel")}
          </button>
        </div>
      ) : null}
      {props.pickerOpen ? (
        <ModelReassignPicker
          key={props.office ? controls.reassign.action : undefined}
          office={props.office}
          id={pickerId}
          mission={props.mission}
          task={props.task}
          action={controls.reassign.action}
          taskControl={{ busy, begin: () => beginControl("model"), end: endControl }}
          onDone={() => {
            // 재배정 중 선택기에서 벗어난 사용자의 초점은 유지한다.
            if (document.activeElement?.id === pickerId) props.onFocusTask();
          }}
          onClose={() => props.onPickerOpenChange(false)}
        />
      ) : null}
      {failure && !staleRetry ? (
        <MissionErrorNotice
          heading={t("missions.detail.controlFailed", { task: props.task.title, action: t(failure.labelKey) })}
          actionContext={failure.action === "cancel" ? `${props.task.title} · ${t(failure.labelKey)}` : props.task.title}
          error={withSupportedActions(failure.error, ["resync", "retry", "open_settings", ...(controls.reassign.visible && !controls.reassign.disabled ? ["change_model" as const] : [])])}
          onRetry={() => {
            // 재시도하면 오류 단추가 사라져도 상세 화면에서 Escape로 돌아갈 수 있게 한다.
            props.onFocusTask();
            void control(failure.action, failure.guard);
          }}
          onAction={(action) => {
            if (action === "resync") void useMissionStore.getState().syncMission(props.mission.id);
            else if (action === "open_settings") props.onOpenSettings();
            else if (action === "change_model") props.onPickerOpenChange(true);
          }}
        />
      ) : null}
    </div>
  );
}

/** 이 task에 의존하는(아직 끝나지 않은) task 수 — cancel 확인 문구용(05 §8). */
function useDependentCount(missionId: string, taskId: string): number {
  return useMissionStore((s) => {
    let count = 0;
    for (const task of Object.values(s.tasks)) {
      if (task.mission_id !== missionId) continue;
      if (task.id === taskId) continue;
      if (TERMINAL_TASK_STATES.has(task.state)) continue;
      if (task.depends_on.includes(taskId)) count += 1;
    }
    return count;
  });
}

/**
 * `이 담당에게 추가 지시` 입력창 — 수신자(task명·모델)가 고정되고 draft도
 * Lead composer와 분리된다(05 §4).
 */
function TaskComposer(props: { mission: Mission; task: Task; model: string | null }): JSX.Element {
  const { t } = useI18n();
  return <MessageComposer mission={props.mission} task={props.task}
    recipient={t("missions.detail.instructRecipient", { task: props.task.title, model: props.model ?? t("missions.detail.noModel") })}
    placeholder={t("missions.detail.instructPlaceholder")} />;
}
