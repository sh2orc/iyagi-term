import { capabilityBlocked, isExperimentalBinding, resourcePolicyBlocked } from "./bindingSupport";
/**
 * TeamList(05-ui §5): 오른쪽 참여 작업 목록.
 *
 * - 행 key는 task_id, 정렬은 plan ordinal(상태 변화로 재정렬하지 않는다).
 * - 상태는 아이콘 글리프 + 텍스트로 표시(색 외 수단 — 05 §7).
 * - 12행 초과는 `더보기`로 노출을 늘린다(virtual list 대신 상한+확장).
 * - 필터 전체/실행 중/응답 필요/대기/완료, 검색은 title/role/model.
 *   `응답 필요`는 열린 결정이 영향을 주는 할 일이다(결정 N과 같은 기준).
 * - `실행 N`(live Run) `완료 N`(적용 대기 제외) `결정 N`(open Decision)
 *   카운터 — mission 최종 검증과 구분되는 문구(05 §5).
 * - 목록은 button 행의 list: arrow 탐색/Enter 선택/Escape 닫기.
 * - 재시도는 같은 행에서 attempt history를 펼친다. 남은 재시도는 작업 정책의
 *   할 일당 시도 한도로 센다.
 * - 좁은 목록(≤320px)에서는 제목을 첫 줄, 모델·상태를 둘째 줄에 둔다(CSS).
 */

import { memo, useEffect, useId, useMemo, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { useShallow } from "zustand/react/shallow";
import type { Decision } from "../../generated/Decision";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import type { Run } from "../../generated/Run";
import { useI18n } from "../../i18n";
import { createVisibleTicker } from "../visibleTicker";
import { useMissionStore, type MissionStoreState } from "./store";
import { useHostWaitText } from "./hostWait";
import { useResultSaveStatus } from "./lastOutput";
import { useEditWaits } from "./useEditWaits";
import { useReplyDrafts } from "./decisionAnswers";
import { EditOwnerContact, EditWaitLinks, WaitingDecision } from "./TaskPrerequisites";
import { TaskDeliveryLink, TeamDeliveryIssues, type OpenTaskInstructions } from "./TaskDeliveryLink";
import { ReplyIssues } from "./ReplyIssues";
import {
  firstBlockingDecision,
  selectLiveRunCount,
  displayRun,
  runHoldsTask,
  runReportLabelKey,
  selectOpenDecisions,
  selectPrimaryRun,
  selectSucceededTaskCount,
  selectTaskList,
  selectTaskRuns,
  taskDecisions,
} from "./selectors";
import { blockedReasonLabel, matchesTaskWords, modelText, nextModelText, roleLabel, runModelText, runStateLabel, taskMatchesFilter, taskStatusDisplay } from "./labels";
import { hasPendingAssignment, pendingModelLabel, runModelDisplay, teamBindingId, type OfficeBinding } from "./officeAssignment";
import { automaticWaitKey, waitsForDependency, type EditWait } from "./orchestrationLanes";
import { AutomaticWaitText, automaticWaitText } from "./RateLimitNotice";
import { repairDisplay, useRepairLinks } from "./useRepairLinks";
import type { TeamFilter } from "./uiStore";
import "./integration.css";

/** 12개 초과부터 단순 상한+더보기(05 §5). */
export const TEAM_LIST_PAGE = 12;
/** 이 시간 동안 활동이 없어야 `상태 확인 중`으로 표시한다. */
export const STALE_ACTIVITY_MS = 3 * 60_000;
/** 경과 시간 표시 갱신 주기. */
const subscribeActivityClock = createVisibleTicker(30_000);

export type ReplyOwnerTarget = { waitingId: string; instructRunId?: string };

export interface TeamListProps {
  missionId: string;
  disconnected?: boolean;
  models?: ReadonlyMap<string, OfficeBinding>;
  selectedTaskId: string | null;
  filter: TeamFilter;
  search: string;
  onSelectTask: (taskId: string, waitingId?: string) => void;
  onOpenInstructions?: OpenTaskInstructions;
  onOpenReply?: (taskId: string, runId: string | undefined, messageId: string, owner?: ReplyOwnerTarget) => void;
  returnReplyId?: string;
  returnInstructRunId?: string;
  revealTaskId?: string;
  onOpenAttempt?: (run: Run) => void;
  onOpenDecision?: (id: string) => void;
  /** 상세가 목록을 대체하는 화면에서는 Enter·Space로만 선택을 확정한다. */
  focusOnlyOnMove?: boolean;
  onFilterChange: (filter: TeamFilter) => void;
  onSearchChange: (search: string) => void;
  /** Escape — 중간 폭 side sheet 닫기(05 §7). */
  onRequestCloseSheet?: () => void;
}

const FILTERS: readonly TeamFilter[] = ["all", "running", "awaiting", "waiting", "done"];
const NO_DEPENDENCIES: ReadonlyMap<string, Task> = new Map();
const fold = (text: string): string => text.normalize("NFC").toLowerCase();
const searchTerm = (text: string): string => fold(text.trim());

export function TeamList(props: TeamListProps): JSX.Element {
  const i18n = useI18n();
  const { t } = i18n;
  const tasks = useMissionStore(useShallow((s) => selectTaskList(s, props.missionId)));
  // Before the first snapshot, no tasks means not read yet, not an empty mission.
  const unread = useMissionStore(s => {
    const sync = s.sync[props.missionId];
    if (tasks.length || !sync || sync.hasSnapshot) return null;
    return props.disconnected || sync.error !== null ? "missions.sync.failed" : "missions.sync.loading";
  });
  const liveRuns = useMissionStore((s) => selectLiveRunCount(s, props.missionId));
  const doneTasks = useMissionStore((s) => selectSucceededTaskCount(s, props.missionId));
  const openDecisions = useMissionStore(useShallow(s => selectOpenDecisions(s, props.missionId)));
  const mission = useMissionStore(s => s.missions[props.missionId]);
  const missionState = mission?.state;
  const [visible, setVisible] = useState(TEAM_LIST_PAGE);
  const listRef = useRef<HTMLUListElement | null>(null);
  const searchRef = useRef<HTMLInputElement | null>(null);
  const statusId = useId();

  const modelByTask = useMissionModelIndex(tasks, mission?.role_bindings, props.models);
  const taskById = useMemo(() => new Map(tasks.map((task) => [task.id, task])), [tasks]);
  const pending = useMemo(() => taskDecisions(taskById, openDecisions), [taskById, openDecisions]);
  const drafts = useReplyDrafts(pending.size ? props.missionId : undefined);
  const repairs = useRepairLinks(props.missionId, pending);
  const editing = useEditWaits(props.disconnected ? undefined : mission, taskById, pending, repairs);
  const gate = missionState === "running" && !props.disconnected
    ? firstBlockingDecision(props.missionId, openDecisions, id => taskById.get(id)) : undefined;
  const waitingRuns = useMissionStore(useShallow(s => {
    const waiting = new Set<string>();
    if (props.filter === "running") {
      for (const task of tasks) {
        if (task.state !== "running" || !task.active_run_id) continue;
        const run = s.runs[task.active_run_id];
        if (run && run.task_id === task.id && run.mission_id === props.missionId &&
          (run.state === "awaiting_input" || (run.state === "running" && pending.get(task.id)?.kind === "approval"))) waiting.add(task.id);
      }
    }
    return waiting;
  }));
  const missionPaused = missionState === "paused" || missionState === "pausing";
  // Don't poll for host capacity when every ready task is waiting on an edit or a decision.
  const hostWait = useHostWaitText(missionState === "running" && !props.disconnected && !gate &&
    tasks.some(task => task.state === "ready" && !task.dispatch_after_unix_ms && !editing.has(task.id) && !pending.has(task.id)));
  const readyReason = (task: Task) => task.state !== "ready" || gate || editing.has(task.id) ? undefined
    : props.disconnected ? t("missions.office.unconfirmed")
    : missionPaused ? t("missions.team.pausedReady")
    : task.dispatch_after_unix_ms ? t("missions.talk.delayed")
    : hostWait ?? t("missions.team.readyReason");
  const replyWaitReason = (task: Task, disabled: boolean) => {
    if (missionPaused) return t("missions.team.pausedReady");
    if (editing.has(task.id)) return t("missions.team.editWait");
    if (gate && task.state === "ready") return t("missions.error.reason.openDecisions");
    if (disabled) return;
    if (automaticWaitKey(task)) return automaticWaitText(task, i18n);
    if (task.state === "blocked") return blockedReasonLabel(t, task.blocked_code);
    if (task.state === "planned") return t("missions.taskStatus.planned");
    return readyReason(task);
  };
  const describeWaitingReply = (task: Task, messageId: string, isCurrent: () => boolean) => {
    if (props.disconnected) return <small>{t("missions.office.unconfirmed")}</small>;
    if (task.active_run_id || !["ready", "planned", "blocked"].includes(task.state) ||
        (!missionPaused && missionState !== "running")) return null;
    // Only a saved task assignment is a preview. Never use the previous run or a role default.
    const binding = task.binding_id ? props.models?.get(task.binding_id) : undefined;
    const model = binding?.enabled === false ? t("missions.detail.connectionOff", { model: nextModelText(t, binding) })
      : binding && t("missions.office.assignedModel") + " · " + nextModelText(t, binding);
    const detail = [model, replyWaitReason(task, binding?.enabled === false)].filter(Boolean).join(" · ");
    const wait = editing.get(task.id);
    const stillEditing = (ownerId: string) => {
      const state = useMissionStore.getState();
      const owner = taskById.get(ownerId);
      if (!isCurrent() || !owner || state.tasks[task.id] !== task || state.tasks[ownerId] !== owner ||
          state.missions[props.missionId] !== mission) return false;
      return selectTaskRuns(state, ownerId).some(run => run.mission_id === props.missionId && runHoldsTask(run));
    };
    return <>
      {detail && <small>{detail}</small>}
      {wait && <EditWaitLinks source="team" wait={wait}
        locate={ownerId => {
          if (stillEditing(ownerId)) props.onOpenReply?.(ownerId, undefined, messageId, { waitingId: task.id });
        }}
        contact={owner => props.onOpenInstructions && <EditOwnerContact
          owner={owner} waitingId={task.id} decisions={openDecisions} showDelivery={false}
          openDecision={props.onOpenDecision && (id => {
            if (stillEditing(owner.id)) props.onOpenDecision?.(id);
          })}
          instruct={() => {
            if (!owner.active_run_id || !stillEditing(owner.id)) return;
            props.onOpenReply?.(owner.id, undefined, messageId, { waitingId: task.id, instructRunId: owner.active_run_id });
          }} />} />}
    </>;
  };

  const needle = searchTerm(props.search);
  // 모델 인덱스가 교체돼도 작업과 모델이 같은 행의 검색 문자열은 재사용한다.
  const searchText = useMemo(() => {
    const cache = new WeakMap<Task, { model: string; text: string }>();
    return (task: Task, model: string) => {
      const cached = cache.get(task);
      if (cached?.model === model) return cached.text;
      const text = fold([task.title, task.role ?? "", roleLabel(t, task.role), model].join(" "));
      cache.set(task, { model, text });
      return text;
    };
  }, [t]);
  const filtered = useMemo(() => {
    const words = needle.split(/\s+/);
    return tasks.filter((task) => {
      const matches = props.filter === "awaiting" ? pending.has(task.id)
        : repairs.waitingForPlan.has(task.id) || repairs.applying.has(task.id)
          ? props.filter === "all" || (props.filter === "waiting" && !pending.has(task.id))
        : taskMatchesFilter(task.state, props.filter) && !waitingRuns.has(task.id);
      if (!matches) return false;
      if (needle.length === 0) return true;
      const fields = searchText(task, modelByTask[task.id] ?? "");
      return matchesTaskWords(task.ordinal, words, fields, task.contract.allowed_paths, editing.get(task.id));
    });
  }, [tasks, props.filter, needle, searchText, modelByTask, pending, waitingRuns, repairs, editing]);

  // 선택한 할 일(자동 선택·결정·대화 링크)이 펼친 행 밖이면 그 행까지 펼친다 — "더 보기" 뒤에 숨어 선택 표시가 안 보였다.
  const returnIndex = props.revealTaskId ? filtered.findIndex(task => task.id === props.revealTaskId) : -1;
  const revealIndex = returnIndex >= 0 ? returnIndex
    : props.selectedTaskId === null ? -1 : filtered.findIndex(task => task.id === props.selectedTaskId);
  if (revealIndex >= visible) setVisible(revealIndex + 1);
  const rows = filtered.slice(0, visible);
  const expand = () => setVisible(v => v + TEAM_LIST_PAGE);
  const resetPage = () => {
    setVisible(TEAM_LIST_PAGE);
    if (listRef.current) listRef.current.scrollTop = 0;
  };

  // keyboard: arrow로 선택 이동, Home/End는 첫·마지막 행(알림 패널·셸 선택기와 같다), Enter는 선택(이미 button이 처리), Escape 닫기.
  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === "Escape" && props.onRequestCloseSheet) {
      props.onRequestCloseSheet();
      return;
    }
    if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    // Tab으로 행이나 행 안의 보조 단추에 이동해도 선택은 그대로일 수 있다.
    const focusedId = (event.target as Element).closest(".mission-team-row-wrap")
      ?.querySelector<HTMLElement>("[data-task-id]")?.dataset.taskId;
    const index = rows.findIndex((task) => task.id === (focusedId ?? props.selectedTaskId));
    const delta = event.key === "ArrowDown" ? 1 : -1;
    const next = rows.length === 0 ? -1
      : event.key === "Home" ? 0
        : event.key === "End" ? rows.length - 1
          : Math.min(filtered.length - 1, Math.max(0, index + delta));
    if (next >= 0 && filtered[next]) {
      // 다음 묶음으로 넘어갈 때 초점을 받을 행을 먼저 렌더링한다.
      if (next === rows.length) flushSync(expand);
      if (!props.focusOnlyOnMove) props.onSelectTask(filtered[next].id);
      const node = listRef.current?.querySelector<HTMLButtonElement>(
        `[data-task-id="${filtered[next].id}"]`,
      );
      node?.focus();
    }
  };

  return (
    <section className="mission-team" aria-label={t("missions.team.listAria")}>
      <header className="mission-team-header">
        <div className="mission-team-title-row">
          <h3 className="mission-team-title">{t("missions.page.teamTitle")}</h3>
          {!unread && <span className="mission-team-counters" data-testid="team-counters">
            <span className="counter-live">{t("missions.team.liveCount", { count: liveRuns })}</span>
            <span className="counter-done">{t("missions.team.doneCount", { count: doneTasks - repairs.applying.size })}</span>
            <span className="counter-decisions">{t("missions.team.decisionCount", { count: openDecisions.length })}</span>
          </span>}
        </div>
        <div className="mission-team-filters" role="group" aria-label={t("missions.list.filterAria")}>
          {FILTERS.map((filter) => (
            <button
              key={filter}
              type="button"
              className={`mission-filter-chip${props.filter === filter ? " active" : ""}`}
              aria-pressed={props.filter === filter}
              data-testid={`filter-${filter}`}
              onClick={() => {
                props.onFilterChange(filter);
                if (filter !== props.filter) resetPage();
              }}
            >
              {t(`missions.team.filter.${filter}`)}
            </button>
          ))}
        </div>
        <input
          type="search"
          ref={searchRef}
          className="mission-team-search"
          placeholder={t("missions.team.searchPlaceholder")}
          aria-label={t("missions.team.searchLabel")}
          aria-describedby={rows.length === 0 ? statusId : undefined}
          value={props.search}
          data-testid="team-search"
          onKeyDown={event => {
            if (event.key !== "Escape" || !props.search || event.defaultPrevented ||
                event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
            event.preventDefault();
            if (event.repeat) return;
            props.onSearchChange("");
            resetPage();
          }}
          onChange={(e) => {
            const search = e.currentTarget.value;
            props.onSearchChange(search);
            if (searchTerm(search) !== needle) resetPage();
          }}
        />
        {/* One shortcut for the whole queue, even if search hides every waiting task. */}
        {gate && props.onOpenDecision && tasks.some(task => task.state === "ready" || task.state === "planned" || waitsForDependency(task)) &&
          <WaitingDecision source="team" missionId={props.missionId} decisions={openDecisions} open={props.onOpenDecision}
            shown={rows.map(task => pending.get(task.id)?.id)}
            owners={props.onOpenInstructions ? rows.flatMap(task => editing.get(task.id)?.map(entry => entry.owner) ?? []) : undefined} />}
        {!props.disconnected && props.onOpenInstructions &&
          <TeamDeliveryIssues key={props.missionId} missionId={props.missionId} open={props.onOpenInstructions} />}
        {props.onOpenReply && <ReplyIssues key={"replies-" + props.missionId} missionId={props.missionId}
          waiting={{ describe: describeWaitingReply, openTask: (taskId, id) => props.onOpenReply?.(taskId, undefined, id),
            returnOwnerId: props.returnReplyId ? props.selectedTaskId ?? undefined : undefined,
            returnInstructRunId: props.returnInstructRunId }}
          tasks={taskById} open={props.onOpenReply} returnMessageId={props.returnReplyId} fallbackFocus={searchRef} />}
      </header>
      <p className={rows.length === 0 ? "mission-team-empty muted" : "mission-sr-only"}>
        <span id={statusId} role="status">
          {rows.length === 0 && t(unread ?? (tasks.length === 0 ? "missions.team.empty" : "missions.team.noMatch"))}
        </span>
        {rows.length === 0 && tasks.length > 0 && <>{" "}
          <button type="button" onClick={() => {
            // 초점이 돌아갈 때 이전 검색어와 결과 없음 안내가 읽히지 않도록 한다.
            flushSync(() => {
              props.onSearchChange("");
              props.onFilterChange("all");
              resetPage();
            });
            searchRef.current?.focus();
          }}>{t("missions.team.resetFilters")}</button>
        </>}
      </p>
      {rows.length > 0 && (
        <ul
          className="mission-team-list"
          ref={listRef}
          onKeyDown={onKeyDown}
          data-testid="team-list"
        >
          {rows.map((task) => (
            <TeamRow
              key={task.id}
              task={task}
              repairOwner={repairs.waitingForPlan.get(task.id)}
              applying={repairs.applying.has(task.id)}
              missionId={props.missionId}
              selected={task.id === props.selectedTaskId}
              model={modelByTask[task.id] ?? null}
              assigned={task.binding_id ? props.models?.get(task.binding_id) : undefined}
              editWait={editing.get(task.id)}
              editSearch={editing.has(task.id) ? needle : undefined}
              ownerDecisions={editing.has(task.id) ? openDecisions : undefined}
              onOpenInstructions={props.disconnected ? undefined : props.onOpenInstructions}
              readyReason={readyReason(task)}
              taskById={task.state === "blocked" && task.blocked_code === "dependency_failed" ? taskById : NO_DEPENDENCIES}
              onSelect={props.onSelectTask}
              onOpenAttempt={props.onOpenAttempt}
              decision={pending.get(task.id)}
              resumeDraft={drafts.has(pending.get(task.id)?.id ?? "")}
              onOpenDecision={props.onOpenDecision}
            />
          ))}
        </ul>
      )}
      {filtered.length > rows.length ? (
        <button
          type="button"
          className="mission-team-more"
          onClick={event => {
            if (event.detail !== 0) return expand();
            // 키보드로 펼치면 더 보기 단추가 사라져도 첫 추가 행에서 탐색을 이어 간다.
            flushSync(expand);
            listRef.current?.children[rows.length]?.querySelector<HTMLButtonElement>(".mission-team-row")?.focus();
          }}
          data-testid="team-more"
        >
          {t("missions.team.more")}
        </button>
      ) : null}
    </section>
  );
}

const LIVE_STATES: readonly Run["state"][] = ["prepared", "starting", "running", "awaiting_input", "stopping"];

const TeamRow = memo(function TeamRow(props: {
  task: Task;
  onOpenAttempt?: (run: Run) => void;
  repairOwner?: Task;
  applying: boolean;
  decision?: Decision;
  resumeDraft: boolean;
  onOpenDecision?: (id: string) => void;
  missionId: string;
  selected: boolean;
  model: string | null;
  assigned?: OfficeBinding;
  editWait?: EditWait;
  editSearch?: string;
  ownerDecisions?: readonly Decision[];
  onOpenInstructions?: OpenTaskInstructions;
  readyReason?: string;
  taskById: ReadonlyMap<string, Task>;
  onSelect: TeamListProps["onSelectTask"];
}): JSX.Element {
  const { t } = useI18n();
  const task = props.task;
  const primaryRun = useMissionStore((s) => displayRun(task, selectPrimaryRun(s, task)));
  const runs = useMissionStore(useShallow((s) => selectTaskRuns(s, task.id)));
  const liveRunState: Run["state"] | null =
    primaryRun && LIVE_STATES.includes(primaryRun.state) ? primaryRun.state : null;
  const { repairOwner, applying } = props;
  const display = repairOwner || applying ? repairDisplay(task)
    : taskStatusDisplay(task, liveRunState, props.decision?.kind === "approval");
  const dependencyWait = waitsForDependency(task) || (!!repairOwner && task.state === "blocked");
  const automatic = automaticWaitKey(task);
  const saving = useResultSaveStatus(task.state === "running" && primaryRun?.id === task.active_run_id &&
    display.labelKey !== "missions.taskStatus.awaitingInput" ? primaryRun : null);
  const stateClass = saving ? "saving" : display.labelKey === "missions.taskStatus.awaitingInput" || (applying && props.decision)
    ? "awaiting_input" : dependencyWait || automatic || repairOwner || applying ? "planned" : task.state;
  const decision = props.decision;
  const action = decision && t(applying && decision.kind === "plan" ? "missions.requiredRepair.review"
    : decision.kind === "approval" ? "missions.talk.reviewApproval"
    : props.resumeDraft ? "missions.decision.resumeDraft" : "missions.board.decide");
  const [historyOpen, setHistoryOpen] = useState(false);
  const historyDecisions = useMissionStore(s => historyOpen ? s.decisions : null);
  const pending = hasPendingAssignment(task, primaryRun, props.assigned);
  const showHistory = task.attempt_count > 1 || runs.length > 1 || (pending && runs.length > 0);
  // 어느 시도든 이 할 일에 필요한 기능을 사용자 동의로 연 연결로 실행했으면 표시한다(11 §8).
  const experimental = runs.some((run) => isExperimentalBinding(run.binding_snapshot, task.kind));

  return (
    <li className="mission-team-row-wrap">
      <button
        type="button"
        className={`mission-team-row${props.selected ? " selected" : ""} task-state-${stateClass}`}
        data-task-id={task.id}
        aria-current={props.selected ? "true" : undefined}
        title={[`#${task.ordinal + 1}`, task.title, roleLabel(t, task.role), props.model].filter(Boolean).join(" · ")}
        onClick={() => props.onSelect(task.id)}
        data-testid="team-row"
      >
        <span className={`mission-task-status status-${stateClass}`} aria-hidden="true">
          {saving ? "◷" : display.glyph}
        </span>
        <span className="mission-task-title">{task.title}</span>
        <span className="mission-task-meta">
          {props.model && <span className="mission-task-model">
            {pending && t(pendingModelLabel(task)) + " · "}
            {props.model}
          </span>}
          {experimental ? (
            <span className="mission-experimental-badge" title={t("missions.experimentalRun.tooltip")} data-testid="team-row-experimental">
              {t("missions.experimental.badge")}
              <span className="mission-sr-only"> · {t("missions.experimentalRun.tooltip")}</span>
            </span>
          ) : null}
          {task.attempt_count > 1 ? (
            <span className="mission-task-attempt">{t("missions.team.attempt", { n: task.attempt_count })}</span>
          ) : null}
        </span>
        <span className={`mission-task-state-label state-${stateClass}`}>
          {t(saving ?? (props.editWait ? "missions.team.editWait" : automatic ? "missions.flow.waiting" : display.labelKey))}
        </span>
      </button>
      {/* 보조 정보(05 §5 상태표의 추가 정보 열) */}
      <div className="mission-task-extra" data-testid="team-row-extra">
        {repairOwner && <button type="button" className="mission-team-request" data-team-repair={repairOwner.id}
          aria-label={t("missions.requiredRepair.view") + " · " + task.title}
          onClick={() => props.onSelect(repairOwner.id)}>{t("missions.requiredRepair.view")} ↗</button>}
        {decision && props.onOpenDecision && <button key={decision.id} type="button" className="mission-team-request"
          aria-label={action + " · " + task.title} onClick={() => props.onOpenDecision?.(decision.id)}>{action} ↗</button>}
        {automatic ? <span className="muted"><AutomaticWaitText task={task} /></span> : task.state === "blocked" && !dependencyWait ? (
          <BlockedReason task={task} taskById={props.taskById} onSelect={props.onSelect} />
        ) : null}
        {task.failure_repair_run_ids?.length ? <span className="muted">{t("missions.requiredRepair.short", { cycle: task.repair_cycle })}</span> : null}
        {!props.editWait && (task.state === "planned" || dependencyWait) && task.depends_on.length > 0 ? (
          <span className="muted">{t("missions.team.dependsOn", { count: task.depends_on.length })}</span>
        ) : null}
        {props.editWait && <EditWaitLinks source="team" wait={props.editWait} search={props.editSearch} locate={id => props.onSelect(id, task.id)}
          contact={owner => props.onOpenInstructions && props.ownerDecisions &&
            <EditOwnerContact owner={owner} waitingId={task.id} decisions={props.ownerDecisions}
              instruct={props.onOpenInstructions} openDecision={props.onOpenDecision} />} />}
        {props.readyReason && !decision &&
          <span className="muted" data-testid="ready-reason">{props.readyReason}</span>}
        {props.onOpenInstructions && (task.active_run_id ? liveRunState : taskMatchesFilter(task.state, "waiting")) &&
          <TaskDeliveryLink task={task} open={props.onOpenInstructions} />}
        {!saving && task.state === "running" && primaryRun && liveRunState && stateClass !== "awaiting_input" ? (
          <RunningActivity run={primaryRun} />
        ) : null}
        {showHistory ? (
          <button
            type="button"
            className="mission-team-history-toggle"
            aria-label={`${t("missions.team.attemptHistory")} · ${task.title}`}
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen(!historyOpen)}
            data-testid="attempt-toggle"
          >
            {t("missions.team.attemptHistory")}
          </button>
        ) : null}
      </div>
      {historyOpen && showHistory ? (
        <ul className="mission-attempt-list" data-testid="attempt-list">
          {runs.length === 0 && <li><span role="status">{t("missions.team.emptyAttempts")}</span></li>}
          {runs.map((run) => {
            const report = historyDecisions && runReportLabelKey(historyDecisions, task, run);
            const blocked = report === "missions.blocked.providerBlocked";
            const model = runModelText(run);
            return <li key={run.id} className={`run-state-${blocked ? "blocked" : report ? "awaiting_input" : run.state}`}>
              <span aria-hidden="true">
                {blocked ? "!" : report ? "?" : run.state === "succeeded" ? "✓" : run.state === "failed" ? "✗" : run.state === "running" ? "▶" : "·"}
              </span>{" "}
              {props.onOpenAttempt ? <button type="button" className="link"
                aria-label={[task.title, t("missions.team.attempt", { n: run.attempt }), t("missions.detail.tab.activity")].join(" · ")}
                onClick={() => props.onOpenAttempt?.(run)}>{t("missions.team.attempt", { n: run.attempt })} ↗</button>
                : t("missions.team.attempt", { n: run.attempt })}
              {model && <> · {model}</>}
              <span className="muted"> · {report ? t(report) : saving && run.id === primaryRun?.id ? t(saving) : runStateLabel(t, run.state)}</span>
            </li>;
          })}
        </ul>
      ) : null}
    </li>
  );
});

/**
 * 막힌 이유. 다음 행동 안내가 붙은 기존 짧은 문구(호환성·제공자 한도·자동 재시도·
 * 계획 형식 수리)는 그대로 쓰고, 나머지는 공용 이유 문구로 바꾼다. 선행 작업
 * 실패는 실패한 선행 할 일 이름을 눌러 그 할 일로 이동한다.
 */
function BlockedReason(props: {
  task: Task;
  taskById: ReadonlyMap<string, Task>;
  onSelect: (taskId: string) => void;
}): JSX.Element {
  const { t } = useI18n();
  const code = props.task.blocked_code;
  if (capabilityBlocked(code)) return <span className="muted">{t(resourcePolicyBlocked(code) ? "missions.blocked.resourcePolicy" : "missions.compatibility.short")}</span>;
  if (code === "provider_rate_limited") return <span className="muted">{t("missions.quota.short")}</span>;
  if (code === "transient_retry") return <span className="muted">{t("missions.retry.short")}</span>;
  if (code === "plan_format_repair") return <span className="muted">{t("missions.planRepair.short")}</span>;
  const reason = blockedReasonLabel(t, code);
  if (code !== "dependency_failed") {
    return <span className="muted" data-testid="blocked-reason">{reason}</span>;
  }
  const dependencies = props.task.depends_on
    .map((id) => props.taskById.get(id))
    .filter((dependency): dependency is Task => dependency !== undefined);
  const failed = dependencies.filter((dependency) => dependency.state === "failed" || dependency.state === "cancelled");
  const links = failed.length > 0 ? failed : dependencies;
  return (
    <span className="muted mission-blocked-reason" data-testid="blocked-reason">
      {reason}
      {links.map((dependency, index) => (
        <span key={dependency.id}>
          {index === 0 ? " · " : ", "}
          <button
            type="button"
            className="link mission-task-dependency"
            aria-label={t("missions.team.openDependency", { title: dependency.title })}
            onClick={() => props.onSelect(dependency.id)}
            data-testid="dependency-link"
          >
            {dependency.title}
          </button>
        </span>
      ))}
    </span>
  );
}

/** 경과 시간 짧은 표기(분 단위). */
function elapsedLabel(t: (key: string, params?: Record<string, string | number>) => string, ms: number): string {
  if (!Number.isFinite(ms) || ms < 60_000) return t("missions.team.elapsedUnderMinute");
  return t("missions.team.elapsedMinutes", { minutes: Math.floor(ms / 60_000) });
}

/**
 * 실행 중 표시: 마지막 활동이 3분 이상 없을 때만 `상태 확인 중`, 그 전에는
 * `실행 중 · {경과}`. 시작 전 실행(준비·시작 중)은 상태 문구가 이미 말해 준다.
 */
export function RunningActivity(props: { run: Run }): JSX.Element | null {
  const { t } = useI18n();
  const run = props.run;
  // 경과 표시만 공유 시계를 구독해 갱신 때마다 펼쳐진 목록 전체를 다시 그리지 않는다.
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => subscribeActivityClock(() => setNow(Date.now())), []);
  const lastSeen = run.last_activity_at ?? run.started_at;
  const lastSeenMs = lastSeen ? Date.parse(lastSeen) : Number.NaN;
  const idleMs = Number.isNaN(lastSeenMs) ? null : now - lastSeenMs;
  if (idleMs !== null && idleMs >= STALE_ACTIVITY_MS) {
    return (
      <span className="muted" data-testid="running-activity" data-stale="true">
        {t("missions.team.staleActivity", { minutes: Math.floor(idleMs / 60_000) })}
      </span>
    );
  }
  if (run.state !== "running" && run.state !== "awaiting_input") return null;
  const startedMs = run.started_at ? Date.parse(run.started_at) : Number.NaN;
  if (Number.isNaN(startedMs)) return null;
  return (
    <span className="muted" data-testid="running-activity" data-stale="false">
      {t("missions.team.runningFor", { elapsed: elapsedLabel(t, now - startedMs) })}
    </span>
  );
}

// Keep old attempts available in history, outside the search index for the next dispatch.
export function useMissionModelIndex(tasks: readonly Task[], roles: Mission["role_bindings"] | undefined,
  models?: ReadonlyMap<string, OfficeBinding>, enabled = true,
  formatModel: typeof modelText = modelText): Record<string, string> {
  const selectModels = useMemo(() => {
    // 동기화 알림만 바뀐 경우 작업과 실행은 같은 스냅샷이다.
    let cached: Pick<MissionStoreState, "runs"> & { index: Record<string, string> } | undefined;
    return (s: MissionStoreState) => {
      if (cached && cached.runs === s.runs) return cached.index;
      const index: Record<string, string> = {};
      if (!enabled) return index;
      for (const task of tasks) {
        const run = displayRun(task, selectPrimaryRun(s, task));
        const assigned = models?.get(teamBindingId(task, roles ?? []) ?? "");
        const model = hasPendingAssignment(task, run, assigned)
          ? formatModel(assigned)
          : run ? formatModel(run.binding_snapshot, runModelDisplay(run).model) : "";
        if (model) index[task.id] = model;
      }
      cached = { runs: s.runs, index };
      return index;
    };
  }, [tasks, roles, models, enabled, formatModel]);
  return useMissionStore(useShallow(selectModels));
}
