/**
 * MissionPage 시험(05 §1·§7·§8·§9·§10): 결과 화면 자동 전환, 결정 배너의 다음 결정
 * 이동, 멈추는 중 제어 메뉴, 보관·되돌리기, 기록 없음 탭 닫기, 연결 끊김과 동기화
 * 지연 구분, 빈 선택 자동 채우기.
 *
 * 무거운 하위 화면(실행 상세·결과 검토·한도 편집기)은 자체 시험이 있어
 * 자리와 전달된 값만 남기는 대역으로 바꾼다.
 */

import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { RpcClientError } from "../daemon/client";
import { t } from "../../i18n";
import { modalControls } from "../../app/dialogFocus";
import { useWorkbenchHistory } from "../../app/workbenchHistory";
import { missionListReturn } from "./entryPoints";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { MissionPage } from "./MissionPage";
import { MissionList } from "./MissionList";
import { dismissArchiveUndoToast } from "./ArchiveUndoToast";
import { applyConnection, resetMissionConnectionForTests, useMissionConnectionStore } from "./missionConnection";
import { listAllMissions, startMissionSync, syncMissionFromHint, useMissionStore } from "./store";
import { selectOpenDecisionCount, selectOpenDecisions, selectMissionDecisions } from "./selectors";
import { updateAnswer } from "./decisionAnswers";
import { useMissionUiStore } from "./uiStore";
import {
  click,
  compatibleBinding,
  fakeDecision,
  fakeMessage,
  fakeMission,
  fakeRun,
  fakeTask,
  flushAsync,
  installMockClient,
  pressKey,
  renderUi,
  resetAllMissionState,
  seedStore,
  setValue,
  uploadMockText,
} from "./testSupport";

/** 결과 화면 대역의 링크가 가리킬 대상(시험마다 채운다). */
const resultLinkTargets = vi.hoisted(() => ({ taskId: "", decisionId: "" }));

vi.mock("./RunDetail", async () => {
  const { createElement } = await import("react");
  return {
    AttemptRecord: (props: { runId: string }) =>
      createElement("div", { "data-testid": "attempt-record" }, props.runId),
    RunDetail: (props: { task: { id: string; title: string } }) =>
      createElement("div", { "data-testid": "run-detail", "data-task-id": props.task.id }, props.task.title),
  };
});

vi.mock("./ResultReview", async () => {
  const { createElement } = await import("react");
  type Props = {
    onOpenTask?: (taskId: string) => void;
    onOpenDecision?: (decisionId: string) => void;
    onRequestChanges?: () => void;
    onArchived?: () => void;
  };
  const link = (testId: string, run: (() => void) | undefined) =>
    run ? createElement("button", { type: "button", "data-testid": testId, onClick: run }, testId) : null;
  return {
    ResultReview: (props: Props & { mission: { id: string } }) =>
      createElement(
        "div",
        { "data-testid": "result-review" },
        link("result-open-task", props.onOpenTask && (() => props.onOpenTask?.(resultLinkTargets.taskId))),
        link("result-open-decision", props.onOpenDecision && (() => props.onOpenDecision?.(resultLinkTargets.decisionId))),
        link("result-request-changes", props.onRequestChanges),
        link("result-archived", props.onArchived),
      ),
  };
});


vi.mock("./CostPolicyEditor", async () => {
  const { createElement } = await import("react");
  return {
    PolicyLimitsEditor: () => createElement("div", { "data-testid": "policy-limits-editor" }),
    CostPolicyEditor: () => null,
  };
});

const TAB_ID = "tab-mission";

function setViewportWidth(width: number): void {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

function openTab(mission: Mission): void {
  useWorkbenchStore.setState({
    tabs: [{ kind: "mission", id: TAB_ID, title: mission.title, missionId: mission.id }],
    activeTabId: TAB_ID,
    modal: null,
    toast: null,
  });
}

function query(container: ParentNode, testId: string): HTMLElement | null {
  return container.querySelector<HTMLElement>(`[data-testid='${testId}']`);
}

function ui(missionId: string) {
  return useMissionUiStore.getState().getUi(missionId);
}

const realSyncMission = useMissionStore.getState().syncMission;

/** 동기화를 대역으로 바꾼다(데몬 없이 결과만 store에 반영). 호출된 mission id를 모은다. */
function fakeSync(apply: (missionId: string) => void = () => undefined): string[] {
  const calls: string[] = [];
  useMissionStore.setState({
    syncMission: async (missionId: string) => {
      calls.push(missionId);
      apply(missionId);
    },
  });
  return calls;
}

function setSyncError(missionId: string, error: string): void {
  useMissionStore.setState((state) => ({
    sync: { ...state.sync, [missionId]: { atSeq: "1", revision: "1", loading: false, error, dirty: false, hintSeq: null } },
  }));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  useMissionStore.setState({ syncMission: realSyncMission });
  resetMissionConnectionForTests();
  setViewportWidth(1280);
  useWorkbenchStore.setState({ page: "terminal", missionCreate: null, tabs: [], activeTabId: null, modal: null, toast: null });
});

afterEach(async () => {
  useMissionStore.setState({ syncMission: realSyncMission });
  dismissArchiveUndoToast();
  await flushAsync(1);
  vi.unstubAllGlobals();
});

it("시도 이력은 답변한 질문과 다음 실행을 구분하고 현재 할 일로 복귀한다", () => {
  fakeSync();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running", { attempt_count: 2 });
  const asking = fakeRun(mission.id, task, "succeeded", { attempt: 1, requested_model: "former" });
  const current = fakeRun(mission.id, task, "running", { requested_model: "current" });
  const question = fakeDecision(mission.id, { state: "answered", affected_task_ids: [task.id], requesting_run_id: asking.id });
  seedStore({ missions: [mission], tasks: [task], runs: [asking, current], decisions: [question] });
  openTab(mission);
  useMissionUiStore.getState().openTaskDetail(mission.id, task.id);
  const view = renderUi(<MissionPage missionId={mission.id} />);
  try {
    click(query(view.container, "attempt-toggle"));
    const row = [...query(view.container, "attempt-list")!.querySelectorAll("li")].find(li => li.textContent?.includes("former"))!;
    expect(row.textContent).toContain(t("missions.detail.questionReturned"));
    click(row.querySelector("button"));
    expect(query(view.container, "attempt-record")?.textContent).toBe(asking.id);
    expect(query(view.container, "run-detail")).toBeNull();
    click([...view.container.querySelectorAll("button")].find(b => b.textContent === t("missions.team.currentTask"))!);
    expect(ui(mission.id).selectedRunId).toBeNull();
    expect(query(view.container, "run-detail")?.dataset.taskId).toBe(task.id);
    act(() => useMissionUiStore.getState().selectTask(mission.id, task.id, { from: "board", runId: asking.id }));
    expect(query(view.container, "attempt-record")?.textContent).toBe(asking.id);
    click([...view.container.querySelectorAll("button")].find(b => b.textContent === t("missions.team.currentTask"))!);
    expect(view.container.querySelector(".mission-board-back")).not.toBeNull();
    expect(ui(mission.id).boardOrigin?.taskId).toBe(task.id);
  } finally { view.unmount(); }
});

it("실행 가능한 다른 일이 없을 때만 작업 제목 옆에 자동 대기 사유를 표시한다", () => {
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "transient_retry" });
  const next = fakeTask(mission.id, "blocked", { blocked_code: "awaiting_dependency", depends_on: [task.id] });
  seedStore({ missions: [mission], tasks: [task, next] });
  const ui = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const header = ui.container.querySelector(".mission-header-title")!;
    const state = header.querySelector(".mission-state")!;
    expect(state.textContent).toBe(t("missions.blocked.transientRetry"));
    expect(header.textContent).not.toContain(t("missions.phase.implementing"));
    const peer = fakeTask(mission.id, "ready");
    act(() => seedStore({ tasks: [peer] }));
    expect(state.textContent).toBe(t("missions.missionState.running"));
    act(() => seedStore({ tasks: [{ ...peer, state: "succeeded" }, { ...task, blocked_code: "provider_rate_limited" }] }));
    expect(state.textContent).toBe(t("missions.blocked.providerRateLimited"));
    act(() => seedStore({ missions: [{ ...mission, state: "paused" }] }));
    expect(state.textContent).toBe(t("missions.missionState.paused"));
  } finally { ui.unmount(); }
});

it("승인과 질문에 모두 응답해야 할 때만 실행 표시를 응답 필요로 바꾼다", () => {
  fakeSync();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const peer = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const other = fakeRun(mission.id, peer, "awaiting_input");
  const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
  const question = fakeDecision(mission.id, { requesting_run_id: other.id, affected_task_ids: [peer.id] });
  seedStore({ missions: [mission], tasks: [task, peer], runs: [run, other], decisions: [approval, question] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const header = handle.container.querySelector(".mission-header-title")!;
    const state = header.querySelector(".mission-state")!;
    expect(state.textContent).toBe(t("missions.taskStatus.awaitingInput"));
    expect(header.textContent).not.toContain(t("missions.phase.implementing"));
    act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
    expect(state.textContent).toBe(t("missions.missionState.running"));
    act(() => seedStore({
      tasks: [{ ...task, state: "succeeded", active_run_id: null }, { ...peer, state: "awaiting_input", active_run_id: null }],
      runs: [{ ...run, state: "succeeded" }, { ...other, state: "succeeded" }],
    }));
    expect(state.textContent).toBe(t("missions.taskStatus.awaitingInput"));
    act(() => seedStore({ missions: [{ ...mission, state: "paused" }] }));
    expect(state.textContent).toBe(t("missions.missionState.paused"));
  } finally { handle.unmount(); }
});

it("결정이 없어도 필수 작업이 멈춘 사유를 표시하고 다른 작업을 시작할 수 있으면 해제한다", () => {
  fakeSync();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "binding_changed" });
  seedStore({ missions: [mission], tasks: [task] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const status = handle.container.querySelector(".mission-header .mission-state")!;
    expect(status.textContent).toBe(t("missions.taskStatus.needsModel"));
    act(() => seedStore({ tasks: [{ ...task, state: "failed", blocked_code: null }] }));
    expect(status.textContent).toBe(t("missions.taskStatus.recovery"));
    act(() => seedStore({ tasks: [fakeTask(mission.id, "ready")] }));
    expect(status.textContent).toBe(t("missions.missionState.running"));
  } finally { handle.unmount(); }
});

it("실패 복구를 기다리는 동안 실행 표시를 바꾸고 병렬 실행이 있으면 실행 상태를 유지한다", () => {
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", role: "lead" });
  const run = fakeRun(mission.id, task, "failed");
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id,
    affected_task_ids: [task.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const header = handle.container.querySelector(".mission-header-title")!;
    expect(header.querySelector(".mission-state")?.textContent).toBe(t("missions.taskStatus.recovery"));
    expect(header.textContent).not.toContain(t("missions.phase.planning"));
    const peer = fakeTask(mission.id, "running");
    act(() => seedStore({ tasks: [peer], runs: [fakeRun(mission.id, peer, "running")] }));
    expect(header.querySelector(".mission-state")?.textContent).toBe(t("missions.missionState.running"));
  } finally { handle.unmount(); }
});

it("실행 중 단계만 바뀌어도 같은 상태 영역에서 알리고 조작 중인 버튼의 초점을 유지한다", () => {
  const mission = fakeMission({ state: "running", phase: "implementing", revision: "5" });
  seedStore({ missions: [mission] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const header = handle.container.querySelector(".mission-header-title")!;
    const phase = [...header.querySelectorAll('[role="status"], [aria-live="polite"]')]
      .find(node => node.textContent?.includes(t("missions.phase.implementing")));
    expect(phase).toBeDefined();
    const toggle = query(handle.container, "mission-quick-toggle") as HTMLButtonElement;
    toggle.focus();
    act(() => seedStore({ missions: [{ ...mission, phase: "integrating", revision: "6" }] }));
    expect(phase?.isConnected).toBe(true);
    expect(phase?.textContent).toContain(t("missions.phase.integrating"));
    expect(phase?.querySelector('[data-testid="mission-elapsed"]')).toBeNull();
    expect(document.activeElement).toBe(toggle);
  } finally {
    handle.unmount();
  }
});

it.each(["completed", "failed", "cancelled"] as const)("%s 전환 시 헤더에서 진행 단계 안내를 거두고 최종 상태만 알린다", state => {
  const mission = fakeMission({ state: "running", phase: "implementing" });
  seedStore({ missions: [mission] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const header = handle.container.querySelector(".mission-header-title")!;
    const stateLabel = header.querySelector(".mission-state[role=status]")!;
    expect(stateLabel.textContent).toBe(t("missions.missionState.running"));
    expect(header.textContent).toContain(t("missions.phase.implementing"));

    // 실패·취소 시 데몬은 마지막 실행 단계를 그대로 둔다.
    const phase = state === "completed" ? "done" : mission.phase;
    act(() => seedStore({ missions: [{ ...mission, state, phase, revision: "6" }] }));
    expect(stateLabel.isConnected).toBe(true);
    expect(stateLabel.textContent).toBe(t(`missions.missionState.${state}`));
    expect([...header.querySelectorAll("[role=status]")].map(node => node.textContent).filter(Boolean))
      .toEqual([stateLabel.textContent]);
  } finally {
    handle.unmount();
  }
});

it("제목 없는 미션도 탐색 영역에 기본 이름이 있고 선택한 화면 하나만 눌림 상태로 알린다", () => {
  const mission = fakeMission({ title: "", phase: "implementing" });
  seedStore({ missions: [mission] });
  const handle = renderUi(<MissionPage missionId={mission.id} />);
  try {
    const nav = handle.container.querySelector("nav.mission-workspace-nav")!;
    expect(nav.getAttribute("aria-label")).toBe(t("missions.tabTitle"));
    const selected = () => [...nav.querySelectorAll('button[aria-pressed="true"]')].map(button => button.textContent);
    expect(selected()).toEqual([t("missions.workspace.team")]);
    click(query(nav, "toggle-lead")!);
    expect(selected()).toEqual([t("missions.workspace.lead")]);
  } finally { handle.unmount(); }
});

async function waitForResultReview() {
  await act(async () => { await import("./ResultReview"); });
}

describe("결과 화면 자동 전환(05 §9)", () => {
  it("인수 대기로 바뀌는 순간 한 번 결과로 전환하고, 그 뒤 사용자 선택을 존중한다", async () => {
    const mission = fakeMission({ phase: "implementing" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(query(handle.container, "toggle-detail")?.getAttribute("aria-pressed")).toBe("true");
    expect(query(handle.container, "result-pending-dot")).toBeNull();

    act(() => seedStore({ missions: [{ ...mission, phase: "awaiting_acceptance", revision: "6" }] }));
    expect(query(handle.container, "toggle-result")?.getAttribute("aria-pressed")).toBe("true");
    await waitForResultReview();
    expect(query(handle.container, "result-review")).not.toBeNull();
    // 결과 토글에 확정 대기 점.
    expect(query(query(handle.container, "toggle-result")!, "result-pending-dot")?.textContent).toBe(
      t("missions.page.resultPending"),
    );

    click(query(handle.container, "toggle-detail")!);
    act(() => seedStore({ missions: [{ ...mission, phase: "awaiting_acceptance", revision: "7" }] }));
    expect(query(handle.container, "toggle-detail")?.getAttribute("aria-pressed")).toBe("true");
    expect(ui(mission.id).rightPane).toBe("detail");
    handle.unmount();
  });

  it("좁은 화면에서도 결과 탭으로 전환한다", async () => {
    setViewportWidth(700);
    const mission = fakeMission({ phase: "reviewing" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(query(handle.container, "toggle-detail")?.getAttribute("aria-pressed")).toBe("true");
    const main = () => {
      const landmarks = handle.container.querySelectorAll<HTMLElement>('main, [role="main"]');
      expect(landmarks).toHaveLength(1);
      return landmarks[0];
    };
    const team = main();
    expect(team.getAttribute("aria-label")).toBe(t("missions.workspace.team"));
    team.focus();
    expect(document.activeElement).toBe(team);
    act(() => seedStore({ missions: [{ ...mission, phase: "awaiting_acceptance" }] }));
    expect(query(handle.container, "toggle-result")?.getAttribute("aria-pressed")).toBe("true");
    await waitForResultReview();
    expect(query(handle.container, "result-review")).not.toBeNull();
    expect(main()).toBe(query(handle.container, "right-bottom"));
    expect(query(query(handle.container, "toggle-result")!, "result-pending-dot")).not.toBeNull();
    click(query(handle.container, "toggle-detail")!);
    expect(main().getAttribute("aria-label")).toBe(t("missions.workspace.team"));
    handle.unmount();
  });
});

describe("결과 화면 링크 연결", () => {
  function seedResult() {
    const mission = fakeMission({ phase: "awaiting_acceptance" });
    const task = fakeTask(mission.id, "succeeded", { title: "검토 대상" });
    const decision = fakeDecision(mission.id, { kind: "budget", blocking: true });
    seedStore({ missions: [mission], tasks: [task], decisions: [decision] });
    resultLinkTargets.taskId = task.id;
    resultLinkTargets.decisionId = decision.id;
    return { mission, task, decision };
  }

  it.each([1280, 700])("%ipx: 할 일·결정 링크는 상세와 결정 패널을 연다", async (width) => {
    setViewportWidth(width);
    const { mission, task, decision } = seedResult();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await waitForResultReview();
    click(query(handle.container, "result-open-decision")!);
    expect(query(handle.container, "decision-question")?.id).toBe(`decision-question-${decision.id}`);
    click(query(handle.container, "result-open-task")!);
    expect(ui(mission.id)).toMatchObject({ selectedTaskId: task.id, rightPane: "detail", sheetOpen: true });
    expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(task.id);
    handle.unmount();
  });

  it("수정 요청 직후 미션 탭을 닫으면 입력창 초점 재시도 타이머를 남기지 않는다", async () => {
    setViewportWidth(700);
    const { mission } = seedResult();
    openTab(mission);
    vi.useFakeTimers();
    try {
      const handle = renderUi(<MissionPage missionId={mission.id} />);
      await waitForResultReview();
      click(query(handle.container, "result-request-changes")!);
      act(() => useWorkbenchStore.getState().closeTab(TAB_ID));
      handle.unmount();
      const timers = vi.spyOn(globalThis, "setTimeout");
      try {
        vi.advanceTimersByTime(1000);
        expect(timers.mock.calls.filter(([, delay]) => delay === 50)).toHaveLength(0);
      } finally {
        timers.mockRestore();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it("수정 요청은 좁은 화면에서 대화 영역으로 바꾸고 입력창에 초점을 준다", async () => {
    setViewportWidth(700);
    const { mission } = seedResult();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await waitForResultReview();
    expect(query(handle.container, "toggle-result")?.getAttribute("aria-pressed")).toBe("true");
    click(query(handle.container, "result-request-changes")!);
    await flushAsync(2);
    expect(query(handle.container, "toggle-lead")?.getAttribute("aria-pressed")).toBe("true");
    // 입력창은 초안 복원이 끝나야 활성화된다 — 그 뒤에 초점이 간다.
    await vi.waitFor(() => expect(document.activeElement).toBe(query(handle.container, "lead-composer")), { timeout: 2000 });
    handle.unmount();
  });

  it("결과 버리기로 보관되면 보관과 같은 경로로 탭을 닫고 되돌리기 토스트를 띄운다", async () => {
    const { mission } = seedResult();
    openTab(mission);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await waitForResultReview();
    click(query(handle.container, "result-archived")!);
    await flushAsync(1);
    expect(useWorkbenchStore.getState().tabs.some((tab) => tab.id === TAB_ID)).toBe(false);
    expect(query(document.body, "archive-undo-toast")).not.toBeNull();
    handle.unmount();
  });
});

describe("결정 배너(05 §8)", () => {
  it("탭과 배너, 우선 확인은 현재 시도의 복구만 남기고 새 시도가 시작되면 닫는다", () => {
    fakeSync();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "failed", { attempt_count: 2 });
    const old = fakeRun(mission.id, task, "failed", { attempt: 1 });
    const run = fakeRun(mission.id, task, "failed");
    task.active_run_id = null;
    const recovery = fakeDecision(mission.id, { kind: "recovery", blocking: true, requesting_run_id: run.id,
      affected_task_ids: [task.id], options: [{ id: "stop_failed_mission", label: "Stop" }] });
    const previous = { ...recovery, id: "previous", requesting_run_id: old.id };
    const general = { ...recovery, id: "general", requesting_run_id: null };
    const outdated = { ...recovery, id: "outdated", plan_revision: mission.plan_revision - 1 };
    const budget = fakeDecision(mission.id, { kind: "budget" });
    const decisions = [previous, general, outdated, recovery, budget];
    seedStore({ missions: [mission], tasks: [task], runs: [old, run], decisions });
    useMissionUiStore.getState().patchUi(mission.id, { rightPane: "board" });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const open = () => selectOpenDecisions(useMissionStore.getState(), mission.id);
    const rows = () => [...handle.container.querySelectorAll<HTMLButtonElement>("[data-attention-decision]")];
    try {
      expect(selectOpenDecisionCount(useMissionStore.getState(), mission.id)).toBe(2);
      expect(query(handle.container, "decision-banner-text")?.textContent).toBe(t("missions.banner.decision",
        { count: 2, question: t("missions.decision.failureSummary") }));
      expect(rows().map(row => row.dataset.attentionDecision)).toEqual([recovery.id, budget.id]);
      click(rows()[0]);
      expect(ui(mission.id).decisionPanelId).toBe(recovery.id);
      act(() => seedStore({ tasks: [{ ...task, state: "ready" }] }));
      expect(ui(mission.id).decisionPanelId).toBeNull();
      expect(open()).toEqual([budget]);
      expect(rows().map(row => row.dataset.attentionDecision)).toEqual([budget.id]);
      expect(selectMissionDecisions(useMissionStore.getState(), mission.id)).toHaveLength(decisions.length);
    } finally { handle.unmount(); }
  });

  function seedDecisions() {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "blocked", { title: "계획 검토 대상" });
    const first = fakeDecision(mission.id, { kind: "plan", created_at: "2026-09-13T01:00:00.000Z", affected_task_ids: [task.id] });
    const second = fakeDecision(mission.id, { kind: "product", created_at: "2026-09-13T01:05:00.000Z" });
    seedStore({ missions: [mission], tasks: [task], decisions: [first, second] });
    return { mission, task, first, second };
  }

  it("종류별 짧은 제목을 보이고 열기/접기 라벨을 바꾼다", () => {
    const { mission, first } = seedDecisions();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const text = query(handle.container, "decision-banner-text");
    expect(text?.textContent).toBe(t("missions.banner.decision", { count: 2, question: t("missions.banner.kind.plan") }));
    expect(text?.getAttribute("aria-live")).toBe("polite");
    // 낭독 영역은 배너 한 곳뿐이다.
    expect(handle.container.querySelectorAll("[aria-live]").length).toBe(1);

    const toggle = query(handle.container, "decision-banner-open")!;
    expect(toggle.textContent).toBe(t("missions.banner.open"));
    click(toggle);
    expect(toggle.textContent).toBe(t("missions.banner.close"));
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(query(handle.container, "decision-question")?.id).toBe(`decision-question-${first.id}`);
    click(toggle);
    expect(query(handle.container, "decision-panel")).toBeNull();
    expect(toggle.textContent).toBe(t("missions.banner.open"));
    handle.unmount();
  });

  it("배너에서 같은 이름의 에이전트 요청을 골라 답변 초안을 이어 쓰고 선택하지 않은 질문은 읽지 않는다", async () => {
    const client = installMockClient();
    fakeSync();
    const mission = fakeMission();
    const tasks = [0, 1, 2].map(ordinal => fakeTask(mission.id, "awaiting_input", { title: "API", ordinal }));
    const runs = tasks.map(task => fakeRun(mission.id, task, "awaiting_input"));
    const requests = await Promise.all(tasks.map(async (task, i) => fakeDecision(mission.id, {
      options: [], affected_task_ids: [task.id], requesting_run_id: runs[i].id,
      question_ref: await uploadMockText(client, "질문 " + i),
      created_at: `2026-09-13T01:0${i}:00.000Z`, blocking: i === 2,
    })));
    const [first, untouched, blocker] = requests;
    seedStore({ missions: [mission], tasks, runs, decisions: requests });
    const read = vi.spyOn(client, "artifactRead");
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const toggle = () => handle.container.querySelector<HTMLButtonElement>(".mission-request-toggle")!;
    const rows = () => [...handle.container.querySelectorAll<HTMLButtonElement>("[data-banner-request]")];
    const input = () => handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
    try {
      expect(rows()).toHaveLength(0);
      click(query(handle.container, "decision-banner-open"));
      await flushAsync();
      expect(ui(mission.id).decisionPanelId).toBe(blocker.id);
      setValue(input(), "비공개 초안");
      click(toggle());
      expect(rows().map(row => row.dataset.bannerRequest)).toEqual([first.id, untouched.id]);
      expect(rows()[0].textContent).toContain("#1");
      expect(rows()[1].textContent).toContain("#2");
      click(rows()[0]);
      await flushAsync();
      expect(input().value).toBe("");
      expect(toggle().textContent).toContain(t("missions.decision.draftCount", { count: 1 }));
      click(toggle());
      expect(rows()[0].dataset.bannerRequest).toBe(blocker.id);
      expect(rows()[0].textContent).toContain(t("missions.decision.resumeDraft"));
      expect(rows()[0].textContent).not.toContain("비공개 초안");
      click(rows()[0]);
      await flushAsync();
      expect(input().value).toBe("비공개 초안");
      expect(document.activeElement).toBe(input());
      expect(input().selectionStart).toBe(input().value.length);
      expect(read.mock.calls.some(([params]) => params.artifact_id === untouched.question_ref.id)).toBe(false);
      expect(answer).not.toHaveBeenCalled();
      click(query(handle.container, "decision-banner-open"));
      expect(query(handle.container, "decision-banner-open")?.textContent).toBe(t("missions.decision.resumeDraft"));
      click(query(handle.container, "decision-banner-open"));
      await flushAsync();
      expect(document.activeElement).toBe(input());
    } finally {
      handle.unmount();
      updateAnswer(blocker, { text: "" });
      client.dispose();
    }
  });

  it("요청 목록에서 Esc와 실시간 종료는 다른 요청을 열지 않고 초점을 돌려준다", () => {
    const { mission, first, second } = seedDecisions();
    const last = fakeDecision(mission.id, { created_at: "2026-09-13T01:10:00.000Z" });
    seedStore({ decisions: [last] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const toggle = () => handle.container.querySelector<HTMLButtonElement>(".mission-request-toggle");
    const row = () => handle.container.querySelector<HTMLButtonElement>("[data-banner-request]")!;
    try {
      click(toggle());
      row().focus();
      pressKey(row(), "Escape");
      expect(document.activeElement).toBe(toggle());
      expect(row()).toBeNull();
      click(toggle());
      row().focus();
      act(() => seedStore({ decisions: [{ ...second, state: "answered" }] }));
      expect(document.activeElement).toBe(toggle());
      expect(row().dataset.bannerRequest).toBe(last.id);
      row().focus();
      act(() => seedStore({ decisions: [{ ...last, state: "obsolete" }] }));
      expect(toggle()).toBeNull();
      expect(document.activeElement).toBe(query(handle.container, "decision-banner-open"));
      expect(ui(mission.id).decisionPanelId).toBeNull();
      expect(selectOpenDecisions(useMissionStore.getState(), mission.id)).toEqual([first]);
    } finally { handle.unmount(); }
  });

  it("승인 배너를 읽는 중 패널을 열면 요청 한 번으로 제목과 변경 내역을 표시한다", async () => {
    const client = installMockClient();
    const mission = fakeMission();
    const question = {
      type: "file_change",
      reason: "파서 수정",
      grant_root: "/workspace",
      details_available: true,
      changes: [{ path: "parser.ts", kind: { type: "add" }, diff: "+parse()" }],
    };
    const ref = await uploadMockText(client, JSON.stringify({ question: JSON.stringify(question) }));
    const decision = fakeDecision(mission.id, { kind: "approval", question_ref: ref });
    seedStore({ missions: [mission], decisions: [decision] });
    fakeSync();

    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const originalRead = client.artifactRead.bind(client);
    const read = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
      await gate;
      return originalRead(params);
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "decision-banner-open")!);
      release();
      await flushAsync();
      expect(query(handle.container, "decision-banner-text")?.textContent).toContain(t("missions.decision.fileChange"));
      expect(query(handle.container, "decision-panel")?.textContent).toContain("parser.ts");
      expect(read.mock.calls.filter(([params]) => params.artifact_id === ref.id)).toHaveLength(1);
    } finally {
      release();
      handle.unmount();
    }
  });

  it("같은 질문이 갱신되면 초안을 유지하고 다음 질문으로 이동하면 빈 답변으로 시작한다", async () => {
    const client = installMockClient();
    fakeSync();
    const mission = fakeMission();
    const first = fakeDecision(mission.id, { options: [], question_ref: await uploadMockText(client, "어디에 배포할까요?") });
    const second = fakeDecision(mission.id, {
      options: [], question_ref: await uploadMockText(client, "기존 API는 어떻게 할까요?"), created_at: "2026-09-13T01:05:00.000Z",
    });
    seedStore({ missions: [mission], decisions: [first, second] });

    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const input = () => handle.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
    const send = () => handle.container.querySelector<HTMLButtonElement>("[data-testid=decision-text-send]")!;
    try {
      click(query(handle.container, "decision-banner-open")!);
      await flushAsync();
      setValue(input(), "staging에 배포");
      act(() => seedStore({ decisions: [{ ...first, blocking: true }] }));
      expect(input().value).toBe("staging에 배포");
      expect(send().disabled).toBe(false);

      act(() => seedStore({ decisions: [{ ...first, state: "answered" }] }));
      expect(query(handle.container, "decision-question")?.id).toBe(`decision-question-${second.id}`);
      expect(input().value).toBe("");
      expect(send().disabled).toBe(true);
      setValue(input(), "기존 API 유지");
      expect(send().disabled).toBe(true);
      await flushAsync();
      expect(send().disabled).toBe(false);
    } finally {
      handle.unmount();
    }
  });

  it("새 시도의 질문이 오면 이전 답변창을 닫고 다음 작업 번호를 안내한다", () => {
    fakeSync();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input", { ordinal: 2, title: "API" });
    const oldRun = fakeRun(mission.id, task, "succeeded");
    task.active_run_id = null;
    const old = fakeDecision(mission.id, { requesting_run_id: oldRun.id, affected_task_ids: [task.id], blocking: true });
    seedStore({ missions: [mission], tasks: [task], runs: [oldRun], decisions: [old] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const banner = () => query(handle.container, "decision-banner-open")!;
      expect(banner().getAttribute("aria-label")).toContain("#3 API");
      click(banner());
      const question = query(handle.container, "decision-question")!;
      question.focus();
      act(() => seedStore({ tasks: [{ ...task, binding_id: "codex" }] }));
      expect(ui(mission.id).decisionPanelId).toBe(old.id);
      const next = { ...task, binding_id: "codex", attempt_count: 2 };
      const run = fakeRun(mission.id, next, "succeeded");
      next.active_run_id = null;
      const current = fakeDecision(mission.id, { requesting_run_id: run.id, affected_task_ids: [task.id] });
      act(() => seedStore({ tasks: [next], runs: [run], decisions: [current] }));
      expect(query(handle.container, "decision-panel")).toBeNull();
      expect(document.activeElement).toBe(banner());
      const message = query(handle.container, "decision-banner-text")!.textContent;
      expect(message).toContain(t("missions.banner.closed"));
      expect(message).not.toContain(t("missions.banner.saved"));
      expect(message).toContain("#3 API");
      expect(selectOpenDecisions(useMissionStore.getState(), mission.id)).toEqual([current]);
      click(banner());
      expect(ui(mission.id).decisionPanelId).toBe(current.id);
      expect(selectMissionDecisions(useMissionStore.getState(), mission.id)).toHaveLength(2);
    } finally { handle.unmount(); }
  });

  it("승인을 검토하던 중 실행이 교체되면 이전 실행의 패널을 닫는다", () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input");
    const run = fakeRun(mission.id, task, "awaiting_input");
    const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [approval] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "decision-banner-open"));
      expect(ui(mission.id).decisionPanelId).toBe(approval.id);
      const reassigned = { ...task };
      const current = fakeRun(mission.id, reassigned, "awaiting_input");
      act(() => seedStore({ tasks: [reassigned], runs: [current] }));
      expect(ui(mission.id).decisionPanelId).toBeNull();
      expect(query(handle.container, "decision-panel")).toBeNull();
      expect(query(handle.container, "decision-banner-open")).toBeNull();
      expect(query(handle.container, "decision-closed")?.textContent).toBe(t("missions.banner.closed"));
    } finally { handle.unmount(); }
  });

  it.each([
    ["approval", "approval"], ["product", "approval"], ["approval", "product"],
  ] as const)("같은 실행의 요청을 이어서 검토하고 새 차단 요청을 우선한다 (%s → %s)", (kind, nextKind) => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input");
    const run = fakeRun(mission.id, task, "awaiting_input");
    const first = fakeDecision(mission.id, { kind, requesting_run_id: run.id, affected_task_ids: [task.id] });
    const other = fakeDecision(mission.id, { created_at: "2026-09-13T01:01:00.000Z" });
    const second = { ...first, kind: nextKind, id: "second", created_at: "2026-09-13T01:02:00.000Z" };
    const third = { ...first, id: "third", created_at: "2026-09-13T01:03:00.000Z" };
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [first, other, second, third] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "decision-banner-open"));
      expect(ui(mission.id).decisionPanelId).toBe(first.id);
      const header = handle.container.querySelector(".mission-decision-header");
      expect(header?.textContent).toContain(t("missions.role.builder"));
      expect(header?.querySelector("[data-testid=decision-affected-task]")?.textContent).toBe(task.title);
      expect(handle.container.querySelectorAll("[data-testid=decision-affected-task]")).toHaveLength(1);
      act(() => seedStore({ decisions: [{ ...first, state: "answered" }] }));
      expect(ui(mission.id).decisionPanelId).toBe(second.id);
      const blocker = fakeDecision(mission.id, { kind: "budget", blocking: true });
      act(() => seedStore({ decisions: [{ ...second, state: "answered" }, blocker] }));
      expect(ui(mission.id).decisionPanelId).toBe(blocker.id);
    } finally { handle.unmount(); }
  });

  it("차단 요청을 먼저 안내하고 직접 연 질문에 답한 뒤에도 가장 오래된 차단 요청으로 이어진다", () => {
    const { mission, first, second } = seedDecisions();
    const blocker = { ...second, blocking: true };
    const later = fakeDecision(mission.id, { blocking: true, created_at: "2026-09-13T01:10:00.000Z" });
    seedStore({ decisions: [later, blocker] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "decision-banner-open")!);
      expect(ui(mission.id).decisionPanelId).toBe(blocker.id);
      act(() => useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: first.id }));
      expect(query(handle.container, "decision-question")?.id).toBe(`decision-question-${first.id}`);
      const older = fakeDecision(mission.id, { created_at: "2026-09-13T01:02:00.000Z" });
      act(() => seedStore({ decisions: [older, { ...first, state: "answered" }] }));
      expect(ui(mission.id).decisionPanelId).toBe(blocker.id);
      act(() => seedStore({ decisions: [{ ...blocker, state: "answered" }] }));
      expect(ui(mission.id).decisionPanelId).toBe(later.id);
    } finally { handle.unmount(); }
  });

  it("답하면 다음 열린 결정으로 넘어가고, 마지막 답 뒤에는 배너를 닫고 저장만 알린다", () => {
    const { mission, first, second } = seedDecisions();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "decision-banner-open")!);

    act(() => seedStore({ decisions: [{ ...first, state: "answered", selected_option_id: "keep" }] }));
    expect(query(handle.container, "decision-question")?.id).toBe(`decision-question-${second.id}`);
    expect(document.activeElement).toBe(query(handle.container, "decision-question"));
    const text = query(handle.container, "decision-banner-text")?.textContent ?? "";
    expect(text).toContain(t("missions.banner.saved"));
    expect(text).toContain(t("missions.banner.decision", { count: 1, question: t("missions.banner.kind.product") }));

    act(() => seedStore({ decisions: [{ ...second, state: "answered", selected_option_id: "keep" }] }));
    expect(query(handle.container, "decision-banner")).toBeNull();
    expect(query(handle.container, "decision-panel")).toBeNull();
    expect(query(handle.container, "decision-saved")?.textContent).toBe(t("missions.banner.saved"));
    handle.unmount();
  });

  it("다음 질문을 연 뒤에도 답변을 보낸 작업의 전달 상태만 갱신한다", () => {
    fakeSync();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input", { ordinal: 2 });
    const other = fakeTask(mission.id, "awaiting_input", { ordinal: 4 });
    const asking = fakeRun(mission.id, task, "awaiting_input");
    const second = fakeRun(mission.id, other, "awaiting_input");
    const first = fakeDecision(mission.id, { requesting_run_id: asking.id, affected_task_ids: [task.id] });
    const next = fakeDecision(mission.id, { requesting_run_id: second.id, affected_task_ids: [other.id],
      created_at: "2026-09-13T02:00:00.000Z" });
    const reply = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" });
    seedStore({ missions: [mission], tasks: [task, other], runs: [asking, second], decisions: [first, next] });
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const receipt = () => view.container.querySelector(".mission-saved-reply")?.textContent;
    try {
      click(query(view.container, "decision-banner-open"));
      act(() => seedStore({ decisions: [{ ...first, state: "answered", answer_message_id: reply.id }] }));
      expect(receipt()).toBe("#3 · " + t("missions.office.replySaved"));
      expect(query(view.container, "decision-banner-text")?.textContent).toContain("#5 " + other.title);
      const question = query(view.container, "decision-question");
      expect(question?.id).toBe("decision-question-" + next.id);
      act(() => seedStore({ messages: [reply] }));
      expect(receipt()).toContain(t("missions.talk.answerQueued"));
      const delivered = { ...reply, delivery: "delivered" as const };
      for (const run of [asking, second]) {
        act(() => seedStore({ messages: [{ ...delivered, run_id: run.id }] }));
        expect(receipt()).not.toContain(t("missions.delivery.delivered"));
      }
      const receiver = fakeRun(mission.id, { ...task }, "running", { attempt: 2 });
      act(() => seedStore({ messages: [{ ...delivered, run_id: receiver.id }], runs: [receiver] }));
      expect(receipt()).toContain(t("missions.delivery.delivered"));
      expect(document.activeElement).toBe(question);
    } finally { view.unmount(); }
  });

  it("승인 거절을 저장한 뒤 전달이 실패하면 배너와 팀 목록에 알린다", () => {
    fakeSync();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "awaiting_input");
    const run = fakeRun(mission.id, task, "awaiting_input");
    const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id,
      affected_task_ids: [task.id], options: [{ id: "accept", label: "허용" }, { id: "decline", label: "거절" }] });
    const reply = fakeMessage(mission.id, "system", { target_task_id: task.id, run_id: run.id, delivery: "rejected" });
    seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [approval] });
    const view = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(view.container, "decision-banner-open"));
      act(() => seedStore({ decisions: [{ ...approval, state: "answered", selected_option_id: "decline",
        answer_message_id: reply.id }], messages: [reply] }));
      const notice = query(view.container, "decision-saved");
      expect(notice?.dataset.replyDelivery).toBe("rejected");
      expect(notice?.textContent).toContain(t("missions.office.denySaved"));
      expect(notice?.textContent).toContain(t("missions.delivery.rejected"));
      expect(view.container.querySelector(".reply-issues summary")?.textContent)
        .toContain(t("missions.office.replyIssues", { count: 1 }));
    } finally { view.unmount(); }
  });

  it("결정 패널의 할 일 링크는 그 할 일을 선택하고 상세를 연다", () => {
    const { mission, task } = seedDecisions();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "decision-banner-open")!);
    click(query(handle.container, "decision-affected-task")!);
    expect(ui(mission.id)).toMatchObject({ selectedTaskId: task.id, rightPane: "detail", sheetOpen: true, selectedByUser: true });
    expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(task.id);
    handle.unmount();
  });
});

describe("실행 제어 메뉴(05 §8)", () => {
  function press(key: string, options: KeyboardEventInit = {}) {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    act(() => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  }

  it("방향키로 실행 제어 메뉴를 열고 항목을 순환하며 Esc로 메뉴 단추에 돌아온다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const trigger = query(handle.container, "mission-control")!;
    try {
      trigger.focus();
      expect(press("ArrowDown", { altKey: true })).toBe(false);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      expect(press("ArrowDown")).toBe(true);
      const first = query(handle.container, "mission-pause")!;
      const last = query(handle.container, "mission-team")!;
      expect(document.activeElement).toBe(first);
      press("ArrowUp");
      expect(document.activeElement).toBe(last);
      press("ArrowDown");
      expect(document.activeElement).toBe(first);
      press("End");
      expect(document.activeElement).toBe(last);
      press("Home");
      press("ArrowDown");
      expect(document.activeElement).toBe(query(handle.container, "mission-cancel"));
      expect(press("Escape", { isComposing: true })).toBe(false);
      expect(trigger.getAttribute("aria-expanded")).toBe("true");
      expect(press("Escape")).toBe(true);
      expect(document.activeElement).toBe(trigger);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
      press("ArrowUp");
      expect(document.activeElement).toBe(query(handle.container, "mission-team"));
      expect(press("Tab", { shiftKey: true })).toBe(false);
      expect(trigger.getAttribute("aria-expanded")).toBe("false");
    } finally {
      handle.unmount();
    }
  });

  it.each([["running", "pause"], ["paused", "resume"]] as const)(
    "%s 상태에서 %s 실행 제어를 선택하면 메뉴 단추로 초점이 돌아온다",
    async (state, action) => {
      const client = installMockClient();
      const mission = fakeMission({ state });
      seedStore({ missions: [mission] });
      const control = vi.spyOn(client, "missionControl")
        .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] });
      const handle = renderUi(<MissionPage missionId={mission.id} />);
      try {
        const trigger = query(handle.container, "mission-control")!;
        trigger.focus();
        press("ArrowDown");
        const item = query(handle.container, "mission-" + action)!;
        expect(document.activeElement).toBe(item);
        click(item);
        await flushAsync();
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ action }));
        expect(trigger.getAttribute("aria-expanded")).toBe("false");
        expect(document.activeElement === trigger).toBe(true);
        press("ArrowDown");
        expect(trigger.getAttribute("aria-expanded")).toBe("true");
      } finally {
        handle.unmount();
      }
    },
  );

  it("실행 제어 메뉴에 대기 안내만 있어도 Esc로 빠져나온다", () => {
    const mission = fakeMission({ state: "stopping" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const trigger = query(handle.container, "mission-control")!;
    try {
      click(trigger);
      expect(document.activeElement).toBe(query(handle.container, "mission-control-menu"));
      press("Escape");
      expect(document.activeElement).toBe(trigger);
    } finally {
      handle.unmount();
    }
  });

  it("멈추는 중에는 제어 대신 종료 확인을 기다리는 실행과 첫 실행 열기를 보인다", () => {
    const mission = fakeMission({ state: "stopping" });
    const task = fakeTask(mission.id, "running", { title: "멈추는 실행" });
    const run = fakeRun(mission.id, task, "stopping");
    seedStore({ missions: [mission], tasks: [task], runs: [run] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-control")!);
    const menu = query(handle.container, "mission-control-menu")!;
    expect(query(menu, "control-waiting")?.textContent).toBe(t("missions.control.waitingRuns", { count: 1 }));
    expect(document.activeElement).toBe(query(menu, "control-open-first-run"));
    expect(query(menu, "mission-cancel")).toBeNull();
    expect(query(menu, "mission-pause")).toBeNull();
    click(query(menu, "control-open-first-run")!);
    expect(ui(mission.id)).toMatchObject({ selectedTaskId: task.id, rightPane: "detail" });
    expect(query(handle.container, "mission-control-menu")).toBeNull();
    handle.unmount();
  });

  it("메뉴에서 이 작업의 한도 편집기를 연다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-control")!);
    click(query(handle.container, "mission-limits")!);
    expect(query(handle.container, "policy-limits-editor")).not.toBeNull();
    handle.unmount();
  });

  it("팀 기본 모델과 다른 기존 배정을 열면 해당 할 일 상세로 이동하고 변경 초안을 유지한다", async () => {
    fakeSync();
    const client = installMockClient();
    const current = compatibleBinding();
    const next = compatibleBinding();
    client.bindingList = async () => ({ bindings: [current, next] });
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const mission = fakeMission({ role_bindings: [
      { role: "lead", primary_binding_id: current.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: current.id, fallback_binding_ids: [] },
    ] });
    mission.policy.allowed_roles = ["lead", "builder"];
    mission.policy.require_independent_review = false;
    const task = fakeTask(mission.id, "ready", { binding_id: current.id });
    seedStore({ missions: [mission], tasks: [task] });
    useMissionUiStore.getState().patchUi(mission.id, { rightPane: "board" });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-control"));
      click(query(handle.container, "mission-team"));
      await flushAsync();
      setValue(query(handle.container, "team-common") as HTMLSelectElement, next.id);
      click(handle.container.querySelector(".mission-team-exceptions summary"));
      click(handle.container.querySelector(".mission-team-exceptions button"));
      await flushAsync();
      expect(query(handle.container, "mission-team-popover")).toBeNull();
      expect(ui(mission.id)).toMatchObject({ rightPane: "detail", selectedTaskId: task.id, sheetOpen: true });
      expect(ui(mission.id).teamEdits?.builder?.value).toBe(next.id);
      expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(task.id);
      expect(update).not.toHaveBeenCalled();
    } finally { handle.unmount(); }
  });

  it.each(["닫기", "Escape", "다른 미션"])("팀 편집 중 %s 후 다시 열면 해당 미션의 미저장 배정만 복원한다", async exit => {
    fakeSync();
    const client = installMockClient();
    const current = compatibleBinding();
    const next = compatibleBinding();
    client.bindingList = vi.fn(async () => ({ bindings: [current, next] }));
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const mission = fakeMission({ state: "running", role_bindings: [
      { role: "builder", primary_binding_id: current.id, fallback_binding_ids: [] },
    ] });
    const other = { ...mission, id: crypto.randomUUID() };
    seedStore({ missions: [mission, other] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const open = async () => {
      click(query(handle.container, "mission-control")!);
      click(query(handle.container, "mission-team")!);
      await flushAsync();
      return query(handle.container, "team-pick-builder") as HTMLSelectElement;
    };
    const status = () => query(handle.container, "mission-team-editor")
      ?.querySelector('.mission-limits-actions [role="status"]')?.textContent;
    try {
      const builder = await open();
      setValue(builder, next.id);
      expect(builder.value).toBe(next.id);
      if (exit === "다른 미션") {
        handle.rerender(<MissionPage missionId={other.id} />);
        expect((await open()).value).toBe(current.id);
        expect(status()).toBe("");
        handle.rerender(<MissionPage missionId={mission.id} />);
      } else if (exit === "Escape") {
        act(() => { builder.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      } else {
        click(query(handle.container, "team-close")!);
      }
      expect(query(handle.container, "mission-team-editor")).toBeNull();
      const restored = await open();
      expect(restored.value).toBe(next.id);
      expect(status()).toBe(t("missions.team.unsaved"));
      setValue(restored, current.id);
      expect(status()).toBe("");
      expect(update).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
    }
  });

  it("메뉴에서 이 작업의 팀 편집기를 연다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-control")!);
    click(query(handle.container, "mission-team")!);
    expect(query(handle.container, "mission-team-editor")).not.toBeNull();
    handle.unmount();
  });

  it("중단 확인창은 제목을 이름으로 갖는다 — 보관 확인창처럼 낭독기가 무엇을 묻는지 읽는다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-control")!);
    click(query(handle.container, "mission-cancel")!);
    const confirm = query(handle.container, "mission-cancel-confirm")!;
    const labelId = confirm.getAttribute("aria-labelledby");
    expect(labelId).toBeTruthy();
    expect(confirm.querySelector(`[id="${labelId}"]`)?.textContent).toBe(t("missions.control.cancelTitle"));
    handle.unmount();
  });

  // 예전에는 확인창이 열려도 초점이 밖(중단은 사라진 메뉴 항목이라 문서 맨 앞)에 남았고, 취소하면 문서 맨 앞으로 빠졌다.
  it.each([
    ["상단 중단", () => fakeMission({ state: "running" }), ["mission-quick-stop"], "mission-cancel-confirm", "mission-quick-stop"],
    ["중단", () => fakeMission({ state: "running" }), ["mission-control", "mission-cancel"], "mission-cancel-confirm", "mission-control"],
    ["보관", () => fakeMission({ state: "completed", phase: "done" }), ["mission-archive"], "mission-archive-confirm", "mission-archive"],
    ["초안 삭제", () => fakeMission({ state: "draft" }), ["mission-draft-delete"], "mission-draft-delete-confirm", "mission-draft-delete"],
  ])("%s 확인창은 열리면 취소에 초점을 두고, 취소하면 연 단추로 초점을 돌려준다", (_name, make, openPath, confirmId, opener) => {
    const mission = make();
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    for (const id of openPath) {
      query(handle.container, id)!.focus();
      click(query(handle.container, id)!);
    }
    const confirm = query(handle.container, confirmId)!;
    const cancel = [...confirm.querySelectorAll("button")].find((b) => b.textContent === t("missions.common.cancel"))!;
    expect(document.activeElement).toBe(cancel);
    expect(document.getElementById(confirm.getAttribute("aria-describedby")!)?.textContent).toBeTruthy();
    const tab = (shiftKey: boolean) => act(() => {
      document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey, bubbles: true, cancelable: true }));
    });
    tab(false);
    expect(document.activeElement).toBe(confirm.querySelector("button"));
    tab(true);
    expect(document.activeElement).toBe(cancel);
    click(cancel);
    expect(query(handle.container, confirmId)).toBeNull();
    expect(document.activeElement).toBe(query(handle.container, opener));
    handle.unmount();
  });

  it("중단 응답의 변경 이벤트가 누락돼도 중단 중 상태를 읽고 종료 확인 뒤 중단됨으로 갱신한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const snapshot = (state: typeof mission.state, revision: string) => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission" as const, value: { ...mission, state, revision } }],
    });
    const read = vi.spyOn(client, "missionSnapshot").mockResolvedValue(snapshot("running", "5"));
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(async () => {
      read.mockResolvedValue(snapshot("stopping", "6"));
      return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const status = () => handle.container.querySelector(".mission-header .mission-state")?.textContent;
    try {
      await flushAsync(3);
      click(query(handle.container, "mission-quick-stop"));
      expect(control).not.toHaveBeenCalled();
      click(query(handle.container, "mission-cancel-ok"));
      await flushAsync(4);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: mission.id, expected_revision: "5", action: "cancel",
      }));
      expect(status()).toBe(t("missions.missionState.stopping"));
      expect(query(handle.container, "mission-quick-stop")).toBeNull();
      read.mockResolvedValue(snapshot("cancelled", "7"));
      act(() => useMissionStore.getState().applyEventHint(mission.id, "7"));
      await flushAsync(4);
      expect(status()).toBe(t("missions.missionState.cancelled"));
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("일시정지 실패 시 상태를 유지하고 재시도 성공 시 변경 이벤트 없이도 상세와 목록을 갱신한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const paused = { ...mission, state: "paused" as const, revision: "6" };
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = (value: typeof mission) => ({
      mission_id: value.id, snapshot_id: value.revision, at_seq: value.revision, revision: value.revision,
      expires_at: value.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value }],
    });
    const read = vi.spyOn(client, "missionSnapshot").mockResolvedValue(snapshot(mission));
    vi.spyOn(client, "missionControl").mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        read.mockResolvedValue(snapshot(paused));
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
    const stop = startMissionSync(client);
    const handle = renderUi(<><MissionPage missionId={mission.id} /><MissionList onClose={() => undefined} /></>);
    const check = (label: string) => {
      expect(query(handle.container, "mission-quick-toggle")?.textContent).toBe(label);
      expect(query(handle.container, "mission-list-toggle")?.textContent).toBe(label);
    };
    try {
      await flushAsync(3);
      check(t("missions.control.pause"));
      const status = handle.container.querySelector(".mission-header .mission-state[role='status']");
      expect(status?.textContent).toBe(t("missions.missionState.running"));
      click(query(handle.container, "mission-quick-toggle"));
      await flushAsync(3);
      expect(query(handle.container, "mission-control-error")).not.toBeNull();
      check(t("missions.control.pause"));
      expect(status?.textContent).toBe(t("missions.missionState.running"));
      click(query(handle.container, "mission-quick-toggle"));
      await flushAsync(3);
      expect(query(handle.container, "mission-control-error")).toBeNull();
      check(t("missions.control.resume"));
      expect(status?.isConnected).toBe(true);
      expect(status?.textContent).toBe(t("missions.missionState.paused"));
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["running", "paused"] as const)("상단에서 메뉴 없이 %s 작업을 제어한다", async state => {
    const client = installMockClient();
    const mission = fakeMission({ state });
    seedStore({ missions: [mission] });
    fakeSync();
    const control = vi.spyOn(client, "missionControl").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [],
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-quick-toggle")!);
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    expect(control.mock.calls[0][0]).toMatchObject({
      mission_id: mission.id, action: state === "running" ? "pause" : "resume",
    });
    expect(query(handle.container, "mission-control-menu")).toBeNull();
    handle.unmount();
  });

  it.each([
    ["running", "pause", "paused", "실패 전"],
    ["running", "pause", "paused", "실패 후"],
    ["paused", "resume", "running", "실패 전"],
    ["paused", "resume", "running", "실패 후"],
    ["running", "pause", "completed", "실패 전"],
    ["paused", "resume", "completed", "실패 전"],
  ] as const)("%s에서 %s 요청 뒤 %s 상태가 %s에 도착하면 재시도를 거둔다", async (state, action, next, order) => {
    const client = installMockClient();
    const mission = fakeMission({ state, revision: "5" });
    seedStore({ missions: [mission] });
    fakeSync();
    let reject!: (error: Error) => void;
    const control = vi.spyOn(client, "missionControl").mockImplementation(() =>
      new Promise((_, fail) => { reject = fail; }),
    );
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const sync = () => act(() => seedStore({ missions: [{
        ...mission, state: next, phase: next === "completed" ? "done" : mission.phase, revision: "6",
      }] }));
      click(query(handle.container, "mission-quick-toggle")!);
      await flushAsync();
      if (order === "실패 전") {
        const header = handle.container.querySelector(".mission-header")!;
        const pending = t(action === "pause" ? "missions.control.pausePending" : "missions.control.resumePending");
        expect(header.textContent).toContain(pending);
        sync();
        expect(header.querySelector(".mission-state[role=status]")?.textContent).toBe(t(`missions.missionState.${next}`));
        expect(header.textContent).not.toContain(pending);
      }
      await act(async () => { reject(new RpcClientError("INTERNAL", "failed")); });
      if (order === "실패 후") {
        expect(query(handle.container, "mission-error-action")).not.toBeNull();
        sync();
      }
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0].action).toBe(action);
    } finally {
      handle.unmount();
    }
  });

  it.each([
    ["pause", "INTERNAL"],
    ["cancel", "INTERNAL"],
    ["pause", "AUTH_REQUIRED"],
  ] as const)("%s 실패 후 연결이 복구되어야 다시 시도할 수 있다 (%s)", async (action, code) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    fakeSync();
    const control = vi.spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError(code, "control failed"))
      .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const find = (id: string) => query(handle.container, id) as HTMLButtonElement;
      click(find(action === "cancel" ? "mission-quick-stop" : "mission-quick-toggle"));
      if (action === "cancel") click(find("mission-cancel-ok"));
      await flushAsync();
      const retry = find("mission-control-error").querySelector<HTMLButtonElement>('button[data-action="retry"]')!;
      expect(retry.disabled).toBe(false);
      act(() => applyConnection("disconnected", 1));
      if (code === "AUTH_REQUIRED") {
        expect(find("mission-error-action").dataset.action).toBe("login");
        expect(find("mission-error-action").disabled).toBe(false);
      }
      act(() => retry.click());
      expect(control).toHaveBeenCalledTimes(1);
      expect(find("mission-cancel-confirm")).toBeNull();
      expect(retry.disabled).toBe(true);
      act(() => applyConnection("connected", 2));
      await flushAsync();
      expect(retry.disabled).toBe(false);
      click(retry);
      if (action === "cancel") {
        expect(control).toHaveBeenCalledTimes(1);
        click(find("mission-cancel-ok"));
      }
      await flushAsync();
      expect(control.mock.calls.map(([request]) => request.action)).toEqual([action, action]);
      expect(find("mission-control-error")).toBeNull();
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it("중단 응답보다 취소됨 상태가 먼저 도착하면 요청 중 안내를 거두고 늦은 실패에도 재시도를 표시하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    seedStore({ missions: [mission] });
    fakeSync();
    let reject!: (error: Error) => void;
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(() =>
      new Promise((_, fail) => { reject = fail; }),
    );
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const header = handle.container.querySelector(".mission-header")!;
      click(query(handle.container, "mission-quick-stop")!);
      click(query(handle.container, "mission-cancel-ok")!);
      await flushAsync();
      expect(header.textContent).toContain(t("missions.control.cancelPending"));
      act(() => seedStore({ missions: [{ ...mission, state: "cancelled", revision: "6" }] }));
      expect(header.querySelector(".mission-state")?.textContent).toBe(t("missions.missionState.cancelled"));
      expect(header.textContent).not.toContain(t("missions.control.cancelPending"));
      await act(async () => { reject(new RpcClientError("INTERNAL", "reply lost")); });
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(query(handle.container, "mission-quick-stop")).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      handle.unmount();
    }
  });

  it.each(["stopping", "cancelled", "failed"] as const)("중단 요청 실패 뒤 %s 상태로 동기화되면 중단 재시도를 거둔다", async state => {
    const client = installMockClient();
    const mission = fakeMission({ state: "running", revision: "5" });
    seedStore({ missions: [mission] });
    fakeSync();
    const control = vi.spyOn(client, "missionControl").mockRejectedValue(new RpcClientError("INTERNAL", "cancel failed"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-quick-stop")!);
      click(query(handle.container, "mission-cancel-ok")!);
      await flushAsync();
      const retry = query(handle.container, "mission-error-action")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      if (state === "failed" || state === "stopping") {
        click(retry);
        expect(query(handle.container, "mission-cancel-confirm")?.contains(document.activeElement)).toBe(true);
        if (state === "stopping") query(handle.container, "mission-control")!.focus();
      }
      act(() => seedStore({ missions: [{ ...mission, state, revision: "6" }] }));
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(query(handle.container, "mission-cancel-confirm")).toBeNull();
      if (state === "failed") {
        expect(document.activeElement === handle.container.querySelector(".mission-header .mission-state")).toBe(true);
      } else if (state === "stopping") {
        expect(document.activeElement === query(handle.container, "mission-control")).toBe(true);
      }
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0].action).toBe("cancel");
    } finally {
      handle.unmount();
    }
  });

  it("일시정지는 최신 revision으로 보내고 충돌이면 다시 동기화 뒤 한 번 더 보낸다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "running", revision: "5" });
    seedStore({ missions: [mission] });
    const control = vi
      .spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "stale"))
      .mockResolvedValueOnce({ mission_id: mission.id, revision: "7", event_seq: "1", entity_ids: [] });
    let daemonRevision = "5";
    fakeSync(() => seedStore({ missions: [{ ...mission, revision: daemonRevision }] }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    // 화면이 모르는 사이 데몬 revision이 올라갔다.
    daemonRevision = "6";
    click(query(handle.container, "mission-control")!);
    click(query(handle.container, "mission-pause")!);
    await flushAsync(6);
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[0][0]).toMatchObject({ action: "pause", expected_revision: "5" });
    expect(control.mock.calls[1][0]).toMatchObject({ action: "pause", expected_revision: "6" });
    expect(control.mock.calls[0][0].request_id).not.toBe(control.mock.calls[1][0].request_id);
    expect(query(handle.container, "mission-control-error")).toBeNull();
    handle.unmount();
  });
});

describe("보관(05 §2)", () => {
  it("보관 요청 실패 시 목록과 탭을 유지하고 보관 실패 사유를 알린 뒤 재시도 전에 다시 확인한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    let fail!: () => void;
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new RpcClientError("INTERNAL", "server error"));
    }));
    const handle = renderUi(<><MissionPage missionId={mission.id} /><MissionList onClose={vi.fn()} /></>);
    try {
      await flushAsync();
      const archive = query(handle.container, "mission-archive")!;
      click(archive);
      click(query(handle.container, "mission-archive-ok"));
      expect(control.mock.calls[0][0].action).toBe("archive");
      expect(archive.getAttribute("aria-busy")).toBe("true");
      await act(async () => fail());
      expect(archive.getAttribute("aria-busy")).toBe("false");
      expect(archive.getAttribute("aria-disabled")).toBe("false");
      expect(useWorkbenchStore.getState().activeTabId).toBe(TAB_ID);
      expect(query(handle.container, "mission-list-row")?.dataset.missionId).toBe(mission.id);
      expect(query(handle.container, "mission-list-unarchive")).toBeNull();
      expect(query(document.body, "archive-undo-toast")).toBeNull();
      const error = query(handle.container, "mission-control-error")!;
      const alert = error.querySelector('[role="alert"]');
      expect(alert?.textContent).toContain(t("missions.error.code.internal"));
      expect(alert?.textContent).toContain("보관 요청이 실패했습니다");
      click(query(error, "mission-error-action"));
      expect(query(handle.container, "mission-archive-confirm")).not.toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it.each(["성공", "실패"])("보관 중 연결이 바뀌면 이전 요청의 %s 응답이 새 탭과 안내를 바꾸지 않는다", async (outcome) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(async () => {
      await pending;
      if (outcome === "실패") throw new RpcClientError("INTERNAL", "server error");
      return { mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] };
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    let replacement: typeof client | undefined;
    try {
      click(query(handle.container, "mission-archive")!);
      click(query(handle.container, "mission-archive-ok")!);
      expect(control).toHaveBeenCalledTimes(1);
      act(() => { replacement = installMockClient({ resourceIntervalMs: 0 }); });
      await act(async () => finish());
      expect.soft(useWorkbenchStore.getState().activeTabId).toBe(TAB_ID);
      expect(query(document.body, "archive-undo-toast")).toBeNull();
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(query(handle.container, "mission-archive-confirm")).toBeNull();
    } finally {
      handle.unmount();
      replacement?.dispose();
      client.dispose();
    }
  });

  it("확인 뒤 보관하고 탭을 닫으며, 되돌리기는 보관을 해제하고 탭을 다시 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    const control = vi
      .spyOn(client, "missionControl")
      .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);

    click(query(handle.container, "mission-archive")!);
    const confirm = query(handle.container, "mission-archive-confirm")!;
    expect(confirm.textContent).toContain(t("missions.control.archiveBody"));
    expect(control).not.toHaveBeenCalled();
    click(query(confirm, "mission-archive-ok")!);
    await flushAsync(4);
    expect(control.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, action: "archive" });
    expect(useWorkbenchStore.getState().tabs.some((tab) => tab.id === TAB_ID)).toBe(false);

    const toast = query(document.body, "archive-undo-toast")!;
    expect(toast.textContent).toContain(t("missions.control.archived"));
    click(query(toast, "archive-undo")!);
    await flushAsync(4);
    expect(control.mock.calls[1][0]).toMatchObject({ mission_id: mission.id, action: "unarchive" });
    expect(
      useWorkbenchStore.getState().tabs.some((tab) => tab.kind === "mission" && tab.missionId === mission.id),
    ).toBe(true);
    expect(query(document.body, "archive-undo-toast")).toBeNull();
    handle.unmount();
  });

  it("되돌리기 실패 알림(alert)은 토스트의 status 낭독 영역 안에 중첩되지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    vi.spyOn(client, "missionControl")
      .mockResolvedValueOnce({ mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] })
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "unarchive failed"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-archive")!);
    click(query(query(handle.container, "mission-archive-confirm")!, "mission-archive-ok")!);
    await flushAsync(4);
    const toast = query(document.body, "archive-undo-toast")!;
    expect(toast.getAttribute("role")).toBeNull();
    expect(toast.querySelector("[role=status]")?.textContent).toBe(t("missions.control.archived"));
    click(query(toast, "archive-undo")!);
    await flushAsync(4);
    expect(toast.querySelector("[role=alert]")).not.toBeNull();
    expect(toast.querySelector("[role=status] [role=alert]")).toBeNull();
    handle.unmount();
  });

  it("보관 해제 대상이 없으면 탭을 다시 열지 않고 오류에서 목록으로 돌아간다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    const control = vi.spyOn(client, "missionControl")
      .mockResolvedValueOnce({ mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] })
      .mockRejectedValueOnce(new RpcClientError("NOT_FOUND", "mission not found"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-archive"));
      click(query(handle.container, "mission-archive-ok"));
      await flushAsync(4);
      const toast = query(document.body, "archive-undo-toast")!;
      click(query(toast, "archive-undo"));
      await flushAsync(4);
      expect(useWorkbenchStore.getState().tabs.some(tab => tab.kind === "mission" && tab.missionId === mission.id)).toBe(false);
      expect(toast.querySelector('[role="status"]')?.textContent).toBe(t("missions.control.undoUnconfirmed"));
      const alert = toast.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain(t("missions.error.code.notFound"));
      const list = alert.querySelector('[data-action="open_list"]');
      expect(list?.textContent).toBe(t("missions.error.action.openList"));
      click(list);
      await flushAsync(4);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      expect(toast.isConnected).toBe(false);
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(["archive", "unarchive"]);
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it("이미 보관된 작업이면 보관 버튼을 숨긴다", () => {
    const mission = fakeMission({ state: "failed", archived_at: "2026-09-13T02:00:00.000Z" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(query(handle.container, "mission-archive")).toBeNull();
    handle.unmount();
  });
});

describe("기록 없음·연결 상태(05 §10)", () => {
  it("목록 요약만 있으면 첫 상세 조회와 실패·재시도 중 빈 팀을 표시하지 않는다", async () => {
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    seedStore({ missions: [mission] });
    openTab(mission);
    const client = installMockClient({ resourceIntervalMs: 0 });
    let fail!: () => void;
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockImplementationOnce(() => new Promise((_, reject) => {
        fail = () => reject(new RpcClientError("BUSY", "daemon busy"));
      }))
      .mockResolvedValueOnce({
        mission_id: mission.id, snapshot_id: "fresh", at_seq: "5", revision: mission.revision,
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }],
      });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const check = (message: string) => {
        expect(handle.container.querySelector("h2")?.textContent).toBe(mission.title);
        expect(handle.container.textContent).not.toContain(t("missions.team.empty"));
        expect(handle.container.textContent).not.toContain(t("missions.detail.noSelection"));
        const statuses = handle.container.querySelectorAll('[role="status"]');
        expect(Array.from(statuses, node => node.textContent)).toContain(message);
      };
      check(t("missions.sync.loading"));
      await act(async () => fail());
      check(t("missions.sync.delayed"));
      const retry = query(handle.container, "sync-retry")!;
      retry.focus();
      click(retry);
      check(t("missions.sync.loading"));
      const page = query(handle.container, "mission-page")!;
      expect(document.activeElement === page).toBe(true);
      expect(page.getAttribute("aria-label")).toBe(mission.title);
      await flushAsync(3);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(document.activeElement === page).toBe(true);
      expect(query(handle.container, "team-row")?.textContent).toContain(task.title);
      expect(handle.container.textContent).not.toContain(t("missions.sync.loading"));

      snapshot.mockRejectedValueOnce(new RpcClientError("BUSY", "refresh failed"));
      await act(async () => useMissionStore.getState().syncMission(mission.id));
      expect(query(handle.container, "sync-delayed")).not.toBeNull();
      expect(query(handle.container, "team-row")?.textContent).toContain(task.title);

      snapshot.mockImplementationOnce(() => new Promise((_, reject) => {
        fail = () => reject(new RpcClientError("STORAGE_UNAVAILABLE", "retry failed"));
      }));
      const refresh = query(handle.container, "sync-retry")!;
      refresh.focus();
      click(refresh);
      const progress = () => Array.from(handle.container.querySelectorAll('[role="status"]'))
        .filter(node => node.textContent === t("missions.sync.loading"));
      expect(progress()).toHaveLength(1);
      expect(query(handle.container, "team-row")?.textContent).toContain(task.title);
      expect(query(handle.container, "sync-retry")).toBeNull();
      await act(async () => fail());
      expect(progress()).toHaveLength(0);
      const error = query(handle.container, "sync-error")!;
      const retryAgain = query(error, "mission-error-action") as HTMLButtonElement;
      expect(document.activeElement === retryAgain).toBe(true);
      expect(retryAgain.disabled).toBe(false);
      expect(retryAgain.dataset.action).toBe("retry");
      snapshot.mockResolvedValueOnce(await snapshot.mock.results[1].value);
      click(retryAgain);
      expect(progress()).toHaveLength(1);
      await flushAsync(3);
      expect(snapshot).toHaveBeenCalledTimes(5);
      expect(progress()).toHaveLength(0);
      expect(query(handle.container, "sync-error")).toBeNull();
      expect(query(handle.container, "team-row")?.textContent).toContain(task.title);
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("첫 조회의 일시 오류와 재시도 진행을 같은 상태 영역에서 안내한다", async () => {
    const mission = fakeMission();
    openTab(mission);
    const client = installMockClient({ resourceIntervalMs: 0 });
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockRejectedValueOnce(new RpcClientError("BUSY", "daemon busy"))
      .mockResolvedValueOnce({
        mission_id: mission.id, snapshot_id: "fresh", at_seq: "5", revision: mission.revision,
        expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
      });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const status = handle.container.querySelector('.mission-page-loading [role="status"]');
      await flushAsync(2);
      const notice = query(handle.container, "sync-delayed")!;
      expect(notice.textContent).toContain(t("missions.sync.delayed"));
      expect(status?.textContent).toBe(t("missions.sync.delayed"));
      click(query(notice, "sync-retry")!);
      expect(status?.isConnected).toBe(true);
      expect(status?.textContent).toBe(t("missions.sync.loading"));
      await flushAsync(2);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(query(handle.container, "mission-page")?.querySelector("h2")?.textContent).toBe(mission.title);
      expect(query(handle.container, "sync-delayed")).toBeNull();
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("첫 스냅샷에 미션이 없으면 로딩을 끝내고 재시도 후 할 일이 없는 미션을 표시한다", async () => {
    const mission = fakeMission();
    openTab(mission);
    const client = installMockClient({ resourceIntervalMs: 0 });
    const page = {
      mission_id: mission.id, snapshot_id: "empty", at_seq: "5", revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null,
    };
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockResolvedValueOnce({ ...page, entities: [] })
      .mockResolvedValueOnce({ ...page, snapshot_id: "fresh", entities: [{ kind: "mission", value: mission }] });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(2);
      expect(handle.container.textContent).not.toContain(t("missions.sync.loading"));
      const retry = query(handle.container, "mission-error-action")!;
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));
      click(retry);
      await flushAsync(2);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(query(handle.container, "sync-error")).toBeNull();
      expect(query(handle.container, "mission-page")?.querySelector("h2")?.textContent).toBe(mission.title);
      expect(handle.container.textContent).toContain(t("missions.team.empty"));
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("미션 상세 첫 조회에서 커서가 반복되면 같은 탭에서 처음부터 다시 불러올 수 있다", async () => {
    const mission = fakeMission();
    openTab(mission);
    const client = installMockClient({ resourceIntervalMs: 0 });
    const page = {
      mission_id: mission.id, snapshot_id: "partial", at_seq: "5", revision: mission.revision,
      expires_at: mission.created_at, next_cursor: "stuck", entities: [{ kind: "mission" as const, value: mission }],
    };
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, entities: [] })
      .mockResolvedValueOnce({ ...page, snapshot_id: "fresh", next_cursor: null });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(2);
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(query(handle.container, "mission-page")).toBeNull();
      const error = query(handle.container, "sync-error")!;
      expect(error.textContent).toContain(t("missions.error.generic"));
      expect(error.querySelector("details")?.textContent).toContain("Mission snapshot cursor repeated");
      const retry = query(error, "mission-error-action");
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));

      retry!.focus();
      click(retry!);
      expect(handle.container.textContent).toContain(t("missions.sync.loading"));
      expect(document.activeElement?.classList.contains("mission-page-loading")).toBe(true);
      expect(query(handle.container, "sync-error")).toBeNull();
      await flushAsync(2);
      expect(snapshot).toHaveBeenCalledTimes(3);
      expect(snapshot).toHaveBeenLastCalledWith({ mission_id: mission.id, snapshot_id: null, cursor: null });
      expect(document.activeElement === query(handle.container, "mission-page")).toBe(true);
      expect(query(handle.container, "mission-page")?.querySelector("h2")?.textContent).toBe(mission.title);
      expect(query(handle.container, "sync-error")).toBeNull();
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("NOT_FOUND 작업 탭은 재시도 대신 탭 닫기를 권한다", async () => {
    const mission = fakeMission();
    openTab(mission);
    fakeSync((missionId) => setSyncError(missionId, "NOT_FOUND: mission not found"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    const alert = query(handle.container, "mission-not-found")?.querySelector('[role="alert"]');
    expect(alert?.querySelector("h2")?.textContent).toBe(t("missions.notFound.title"));
    expect(alert?.textContent).toContain(t("missions.notFound.body"));
    expect(alert?.contains(query(handle.container, "not-found-close"))).toBe(false);
    expect(handle.container.textContent).not.toContain(t("missions.sync.retry"));
    click(query(handle.container, "not-found-close")!);
    expect(useWorkbenchStore.getState().tabs).toEqual([]);
    handle.unmount();
  });

  it("일시 오류는 연결 끊김이 아니라 동기화 지연으로 표시한다", async () => {
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    const calls = fakeSync((missionId) => setSyncError(missionId, "BUSY: daemon busy"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    expect(query(handle.container, "sync-delayed")?.textContent).toContain(t("missions.sync.delayed"));
    expect(query(handle.container, "connection-lost")).toBeNull();
    expect(handle.container.textContent).not.toContain(t("missions.disconnected"));
    const before = calls.length;
    click(query(handle.container, "sync-retry")!);
    await flushAsync(3);
    expect(calls.length).toBe(before + 1);
    handle.unmount();
  });

  it.each(["BUSY", "INTERNAL"] as const)("보드 갱신 실패 시 이전 상태임을 알리고 재시도 완료까지 카드를 유지한다 (%s)", async code => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ revision: "5" });
    const task = fakeTask(mission.id, "ready");
    const base = { mission_id: mission.id, expires_at: mission.created_at, next_cursor: null };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const read = vi.spyOn(client, "missionSnapshot")
      .mockResolvedValueOnce({
        ...base, snapshot_id: "initial", revision: "5", at_seq: "5",
        entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }],
      })
      .mockRejectedValueOnce(new RpcClientError(code, "fixture"))
      .mockImplementationOnce(async () => {
        await pending;
        return {
          ...base, snapshot_id: "fresh", revision: "6", at_seq: "6",
          entities: [{ kind: "mission", value: { ...mission, revision: "6" } },
            { kind: "task", value: { ...task, state: "succeeded" } }],
        };
      });
    openTab(mission);
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(4);
      const { container } = handle;
      click(query(container, "toggle-board"));
      expect(query(container, "board-overview")?.getAttribute("aria-pressed")).toBe("true");
      expect(container.querySelector(`[data-overview-seat="${task.id}"]`)?.getAttribute("data-tone")).toBe("waiting");
      click(query(container, "board-detailed"));
      const lane = () => container.querySelector(`[data-board-task="${task.id}"]`)?.closest("[data-lane]")?.getAttribute("data-lane");
      expect(lane()).toBe("waiting");
      await act(async () => { await syncMissionFromHint(mission.id, "6"); });
      expect(lane()).toBe("waiting");
      const notice = query(container, code === "BUSY" ? "sync-delayed" : "sync-error")!;
      const message = notice.querySelector(code === "BUSY" ? '[role="status"]' : '[role="alert"]')?.textContent;
      expect(message).toContain(t("missions.board.refreshFailed"));
      const retry = query(notice, code === "BUSY" ? "sync-retry" : "mission-error-action")!;
      click(retry);
      expect(read).toHaveBeenCalledTimes(3);
      expect(lane()).toBe("waiting");
      expect(container.textContent).toContain(t("missions.sync.loading"));
      await act(async () => finish());
      await flushAsync(2);
      expect(lane()).toBe("finished");
      expect(container.querySelector(".mission-sync-delayed, .mission-sync-error")).toBeNull();
      expect(read).toHaveBeenCalledTimes(3);
    } finally {
      finish();
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["failed", "missing"] as const)("서버 재시작 후 보드의 이전 실행 카드를 최신 응답으로 교체한다 (%s)", async outcome => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const snapshot = {
      mission_id: mission.id, snapshot_id: "initial", at_seq: mission.revision, revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null,
    };
    const read = vi.spyOn(client, "missionSnapshot").mockResolvedValueOnce({
      ...snapshot, entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }, { kind: "run", value: run }],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    read.mockImplementation(async () => {
      await pending;
      if (outcome === "missing") throw new RpcClientError("NOT_FOUND", "mission not found");
      return {
        ...snapshot, snapshot_id: "fresh", at_seq: "6", revision: "6",
        entities: [
          { kind: "mission", value: { ...mission, revision: "6" } },
          { kind: "task", value: { ...task, state: "failed", active_run_id: null } },
          { kind: "run", value: { ...run, state: "failed", failure_code: "PROVIDER_UNAVAILABLE" } },
        ],
      };
    });
    const control = vi.spyOn(client, "missionTaskControl");
    openTab(mission);
    const stop = startMissionSync(client);
    applyConnection("connected", 1);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(4);
      click(query(handle.container, "toggle-board"));
      click(query(handle.container, "board-detailed"));
      const card = () => handle.container.querySelector(`[data-board-task="${task.id}"]`);
      expect(card()?.closest("[data-lane]")?.getAttribute("data-lane")).toBe("running");
      act(() => applyConnection("connected", 2));
      await flushAsync(4);
      expect(card()?.closest("[data-lane]")?.getAttribute("data-lane")).toBe("running");
      const loading = () => [...handle.container.querySelectorAll('[role="status"]')]
        .some(node => node.textContent === t("missions.sync.loading"));
      expect(loading()).toBe(true);
      await act(async () => finish());
      await flushAsync(4);
      expect(loading()).toBe(false);
      expect(handle.container.querySelector('[data-lane="running"] [data-board-task]')).toBeNull();
      if (outcome === "missing") {
        expect(read).toHaveBeenCalledTimes(2);
        expect(card()).toBeNull();
        expect(query(handle.container, "mission-control")).toBeNull();
        expect(query(handle.container, "mission-not-found")?.textContent).toContain(t("missions.notFound.title"));
        click(query(handle.container, "not-found-close"));
        expect(useWorkbenchStore.getState().tabs).toEqual([]);
      } else {
        expect(card()?.textContent).toContain(t("missions.error.code.providerUnavailable"));
        expect(card()?.textContent).toContain(t("missions.board.recoveryOptions"));
      }
      expect(control).not.toHaveBeenCalled();
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("재접속 시 초기 조회를 기다리지 않고 최신 상세를 복원하며 이전 응답은 무시한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    openTab(mission);
    const snapshot = (value: Mission) => ({
      mission_id: value.id, snapshot_id: value.revision, at_seq: value.revision, revision: value.revision,
      expires_at: value.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value }],
    });
    let finish!: () => void;
    const read = vi.spyOn(client, "missionSnapshot")
      .mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve(snapshot(mission)); }))
      .mockResolvedValue(snapshot({ ...mission, state: "failed", revision: "6" }));
    const stop = startMissionSync(client);
    applyConnection("connected", 1);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      expect(read).toHaveBeenCalledTimes(1);
      act(() => applyConnection("connected", 2));
      await flushAsync();
      expect(handle.container.querySelector(".mission-state.state-failed")).not.toBeNull();
      await act(async () => finish());
      expect(read).toHaveBeenCalledTimes(2);
      expect(useMissionStore.getState().sync[mission.id]).toMatchObject({ revision: "6", loading: false, error: null });
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["closed", "connected", "disconnected"] as const)("재연결 동기화가 늦게 실패하면 연결된 열린 화면에서만 재시도한다 (%s)", async state => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    openTab(mission);
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const syncMission = vi.fn(async () => {});
    useMissionStore.setState({ syncMission });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    act(() => applyConnection("disconnected", 1));
    syncMission.mockClear().mockImplementationOnce(async () => {
      await pending;
      setSyncError(mission.id, "connection lost");
    });
    act(() => applyConnection("connected", 2));
    expect(syncMission).toHaveBeenCalledTimes(1);
    const closed = state === "closed";
    if (state === "disconnected") act(() => applyConnection("disconnected", 2));
    if (closed) {
      act(() => useWorkbenchStore.getState().closeTab(TAB_ID));
      handle.unmount();
    }
    await act(async () => finish());
    try {
      expect(syncMission).toHaveBeenCalledTimes(state === "connected" ? 2 : 1);
      if (state === "disconnected") {
        expect(query(handle.container, "connection-lost")).not.toBeNull();
        act(() => applyConnection("connected", 3));
        expect(syncMission).toHaveBeenCalledTimes(2);
        expect(syncMission).toHaveBeenLastCalledWith(mission.id, "reconnect");
        expect(query(handle.container, "connection-lost")).toBeNull();
      }
    } finally {
      if (!closed) handle.unmount();
    }
  });

  it("연결이 끊기면 흐리게 하고 변경 요청을 막으며, 재연결되면 다시 동기화한다", async () => {
    const mission = fakeMission({ state: "running" });
    const decision = fakeDecision(mission.id);
    seedStore({ missions: [mission], decisions: [decision, fakeDecision(mission.id)] });
    const calls = fakeSync();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    const before = calls.length;
    // 기본 우측창은 이제 리드 대화가 아니다(5f30ca9) — 리드 패널로 직접 바꿔야
    // lead-send·composer-offline가 렌더된다.
    act(() => click(query(handle.container, "toggle-lead")!));
    await flushAsync(3);
    click(handle.container.querySelector(".mission-request-toggle"));
    handle.container.querySelector<HTMLButtonElement>("[data-banner-request]")!.focus();

    act(() => applyConnection("disconnected", 1));
    const page = query(handle.container, "mission-page")!;
    expect(page.classList.contains("offline")).toBe(true);
    expect(query(handle.container, "connection-lost")?.textContent).toBe(t("missions.disconnected"));
    expect((query(handle.container, "mission-control") as HTMLButtonElement).disabled).toBe(true);
    expect((query(handle.container, "decision-banner-open") as HTMLButtonElement).disabled).toBe(true);
    expect(handle.container.querySelector(".mission-request-toggle")).toBeNull();
    expect(handle.container.querySelector(".mission-request-list")).toBeNull();
    expect(document.activeElement).toBe(query(handle.container, "toggle-lead"));
    expect((query(handle.container, "lead-send") as HTMLButtonElement).disabled).toBe(true);
    expect(query(handle.container, "composer-offline")?.textContent).toBe(t("missions.composer.lockedOffline"));

    act(() => applyConnection("connected", 2));
    expect(useMissionConnectionStore.getState().reconnects).toBe(1);
    await flushAsync(3);
    expect(calls.length).toBe(before + 1);
    expect(query(handle.container, "connection-lost")).toBeNull();
    expect(handle.container.querySelector(".mission-request-toggle")?.getAttribute("aria-expanded")).toBe("false");
    expect(page.classList.contains("offline")).toBe(false);
    handle.unmount();
  });
});

describe("동기화 실패 재시도 간격(05 §10)", () => {
  it("dirty인 채 실패하면 곧바로 다시 뽑지 않고 1s→2s→4s로 늘려 기다리며, 성공하면 처음 간격으로 돌아간다", async () => {
    vi.useFakeTimers();
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    let fail = true;
    const calls: string[] = [];
    const setStatus = (missionId: string, patch: Partial<{ loading: boolean; error: string | null; dirty: boolean; hintSeq: string | null }>) =>
      useMissionStore.setState((state) => ({
        sync: {
          ...state.sync,
          [missionId]: { atSeq: "1", revision: "1", loading: false, error: null, dirty: true, hintSeq: "2", ...patch },
        },
      }));
    // 실제 syncMission처럼 loading을 켰다가 끝에 결과를 남긴다(실패해도 dirty는 그대로).
    useMissionStore.setState({
      syncMission: async (missionId: string) => {
        calls.push(missionId);
        setStatus(missionId, { loading: true });
        await Promise.resolve();
        if (fail) setStatus(missionId, { error: "BUSY: daemon busy" });
        else setStatus(missionId, { dirty: false, hintSeq: null });
      },
    });
    const advance = async (ms: number) => {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    };
    let handle: ReturnType<typeof renderUi> | null = null;
    try {
      handle = renderUi(<MissionPage missionId={mission.id} />);
      await advance(0);
      expect(calls).toHaveLength(1);
      // 실패 직후 다시 뽑지 않는다(이전에는 loading이 풀릴 때마다 즉시 재시도했다).
      await advance(999);
      expect(calls).toHaveLength(1);
      await advance(1);
      expect(calls).toHaveLength(2);
      await advance(1999);
      expect(calls).toHaveLength(2);
      await advance(1);
      expect(calls).toHaveLength(3);
      await advance(3999);
      expect(calls).toHaveLength(3);
      await advance(1);
      expect(calls).toHaveLength(4);
      // 다음은 8s 뒤 — 이번에는 성공한다.
      fail = false;
      await advance(8000);
      expect(calls).toHaveLength(5);
      expect(useMissionStore.getState().sync[mission.id]).toMatchObject({ dirty: false, error: null });
      await advance(60_000);
      expect(calls).toHaveLength(5);
      // 새 힌트는 곧바로 뽑고, 다시 실패하면 간격이 처음(1s)부터 시작한다.
      fail = true;
      act(() => useMissionStore.getState().applyEventHint(mission.id, "5"));
      await advance(0);
      expect(calls).toHaveLength(6);
      await advance(999);
      expect(calls).toHaveLength(6);
      await advance(1);
      expect(calls).toHaveLength(7);
    } finally {
      handle?.unmount();
      vi.useRealTimers();
    }
  });
});

describe("참여 작업 필터와 더 보기(05 §5)", () => {
  it("검색 결과가 비어 있어도 새 실행을 막는 결정을 한 곳에서 열 수 있다", () => {
    fakeSync();
    const mission = fakeMission();
    const tasks = [fakeTask(mission.id, "ready"), fakeTask(mission.id, "ready")];
    const gate = fakeDecision(mission.id, { kind: "plan", blocking: true });
    const replies = tasks.map(task => fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" }));
    const answers = tasks.map((task, i) => fakeDecision(mission.id, {
      state: "answered", affected_task_ids: [task.id], answer_message_id: replies[i].id,
    }));
    seedStore({ missions: [mission], tasks, messages: replies, decisions: [gate, ...answers] });
    const filters = { filter: "done", search: "missing" } as const;
    useMissionUiStore.getState().patchUi(mission.id, filters);
    const view = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const group = view.container.querySelector<HTMLDetailsElement>(".reply-issues")!;
      act(() => {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      });
      expect(group.textContent).toContain(t("missions.error.reason.openDecisions"));
      expect(query(view.container, "team-row")).toBeNull();
      expect(view.container.querySelectorAll("[data-team-gate]")).toHaveLength(1);
      click(view.container.querySelector("[data-team-gate]"));
      expect(ui(mission.id)).toMatchObject({ ...filters, decisionPanelId: gate.id });
      expect(group.open).toBe(true);
      act(() => seedStore({ decisions: [{ ...gate, state: "answered" }] }));
      expect(view.container.querySelector("[data-team-gate]")).toBeNull();
      expect(group.textContent).not.toContain(t("missions.error.reason.openDecisions"));
      expect(group.textContent).toContain(t("missions.team.queuedReplies", { count: 2 }));
    } finally { view.unmount(); }
  });

  it("대기 답변에서 편집 담당자의 현재 승인을 먼저 열고 같은 질문의 초안을 이어 쓴다", async () => {
    fakeSync();
    const client = installMockClient();
    const mission = fakeMission();
    const waiting = fakeTask(mission.id, "ready");
    waiting.contract.allowed_paths = ["src/form.ts"];
    const owner = fakeTask(mission.id, "awaiting_input", { attempt_count: 2 });
    owner.contract.allowed_paths = ["src/"];
    const run = fakeRun(mission.id, owner, "awaiting_input");
    const reply = fakeMessage(mission.id, "system", { target_task_id: waiting.id, delivery: "queued" });
    const answered = fakeDecision(mission.id, { state: "answered", affected_task_ids: [waiting.id], answer_message_id: reply.id });
    const request = { affected_task_ids: [owner.id], requesting_run_id: run.id };
    const question = fakeDecision(mission.id, { ...request, options: [], question_ref: await uploadMockText(client, "어디에 배포할까요?") });
    const approval = fakeDecision(mission.id, { ...request, kind: "approval", blocking: true,
      options: [{ id: "accept", label: "허용" }, { id: "decline", label: "거절" }] });
    const obsolete = { ...approval, id: "older", requesting_run_id: "past-run", created_at: "2026-09-12T00:00:00Z" };
    const answer = vi.spyOn(client, "missionDecisionAnswer");
    const send = vi.spyOn(client, "missionMessage");
    seedStore({ missions: [mission], tasks: [waiting, owner], runs: [run], messages: [reply],
      decisions: [answered, obsolete, question, approval] });
    useMissionUiStore.getState().patchUi(mission.id, { search: "missing" });
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = view.container.querySelector<HTMLDetailsElement>(".reply-issues")!;
    const contact = () => group.querySelector<HTMLButtonElement>("[data-contact-owner]");
    const field = () => view.container.querySelector<HTMLTextAreaElement>("[data-testid=decision-text]")!;
    try {
      act(() => {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      });
      expect(contact()?.textContent).toContain(t("missions.talk.reviewApproval"));
      click(contact());
      expect(ui(mission.id).decisionPanelId).toBe(approval.id);
      act(() => seedStore({ decisions: [{ ...approval, state: "answered" }] }));
      await flushAsync();
      expect(ui(mission.id).decisionPanelId).toBe(question.id);
      setValue(field(), "검토 서버에서 먼저");
      click(query(view.container, "decision-banner-open"));
      expect(contact()?.textContent).toContain(t("missions.decision.resumeDraft"));
      expect(group.textContent).not.toContain("검토 서버에서 먼저");
      click(contact());
      await flushAsync();
      expect(field().value).toBe("검토 서버에서 먼저");
      expect(document.activeElement).toBe(field());
      expect(field().selectionStart).toBe(field().value.length);
      const sameField = field();
      sameField.setSelectionRange(0, 0);
      contact()!.focus();
      click(contact());
      expect(field()).toBe(sameField);
      expect(document.activeElement).toBe(sameField);
      expect(sameField.selectionStart).toBe(sameField.value.length);
      act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
      expect(contact()).toBeNull();
      expect(group.querySelector("[data-team-owner]")).not.toBeNull();
      expect(answer).not.toHaveBeenCalled();
      expect(send).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      updateAnswer(question, { text: "" });
      client.dispose();
    }
  });

  it("답변 대기의 겹친 경로마다 담당자를 열고 점유가 풀리면 같은 답변으로 돌아온다", () => {
    fakeSync();
    setViewportWidth(700);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "ready");
    task.contract.allowed_paths = ["src/"];
    const owners = ["src/form.ts", "src/list.ts", "src2/other.ts"].map((path, ordinal) => {
      const owner = fakeTask(mission.id, "running", { ordinal });
      owner.contract.allowed_paths = [path];
      return owner;
    });
    const runs = owners.map(owner => fakeRun(mission.id, owner, "running"));
    const reply = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" });
    const answered = fakeDecision(mission.id, { state: "answered", affected_task_ids: [task.id], answer_message_id: reply.id });
    seedStore({ missions: [mission], tasks: [task, ...owners], runs, messages: [reply], decisions: [answered] });
    const filters = { filter: "done", search: "missing" } as const;
    useMissionUiStore.getState().patchUi(mission.id, filters);
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = () => view.container.querySelector<HTMLDetailsElement>(".reply-issues")!;
    const ownerLink = (i: number) => group().querySelector<HTMLButtonElement>(`[data-team-owner="${owners[i].id}"]`);
    const back = () => click(view.container.querySelector(`[data-return-waiting="${task.id}"]`));
    try {
      act(() => {
        group().open = true;
        group().dispatchEvent(new Event("toggle"));
      });
      expect(group().querySelectorAll("[data-team-owner]")).toHaveLength(2);
      expect(ownerLink(1)?.closest(".edit-wait-owner")?.textContent).toContain("src/list.ts");
      expect(ownerLink(2)).toBeNull();
      const contact = () => ownerLink(1)?.closest(".edit-wait-owner")?.querySelector("[data-contact-owner]");
      expect(contact()?.textContent).toContain(t("missions.team.instructOwner"));
      click(contact()!);
      expect(ui(mission.id)).toMatchObject({ ...filters, selectedTaskId: owners[1].id, sheetOpen: true });
      back();
      expect(document.activeElement).toBe(contact());
      click(contact()!);
      const retry = { ...owners[1], attempt_count: 2 };
      const newRun = fakeRun(mission.id, retry, "running");
      act(() => seedStore({ tasks: [retry], runs: [{ ...runs[1], state: "failed" }, newRun] }));
      back();
      expect(document.activeElement).toBe(ownerLink(1));
      expect(contact()?.getAttribute("data-instruct-run")).toBe(newRun.id);
      click(ownerLink(1));
      expect(ui(mission.id)).toMatchObject({ ...filters, selectedTaskId: owners[1].id, selectedRunId: null });
      back();
      expect(group().open).toBe(true);
      expect(document.activeElement).toBe(ownerLink(1));
      click(ownerLink(1));
      act(() => seedStore({ runs: [{ ...newRun, state: "succeeded" }] }));
      back();
      expect(ownerLink(1)).toBeNull();
      expect(ownerLink(0)).not.toBeNull();
      expect(document.activeElement).toBe(group().querySelector(".reply-task"));
      expect(ui(mission.id)).toMatchObject({ ...filters, sheetOpen: false });
      ownerLink(0)!.focus();
      act(() => seedStore({ runs: [{ ...runs[0], state: "succeeded" }] }));
      expect(group().querySelector(".edit-wait-links")).toBeNull();
      expect(document.activeElement).toBe(group().querySelector(".reply-task"));
    } finally { view.unmount(); }
  });

  it("답변 대기 중에는 저장된 배정을 보여 주고 실행이 연결되면 해당 시도의 기록만 연다", async () => {
    fakeSync();
    setViewportWidth(700);
    const client = installMockClient();
    const next = { ...compatibleBinding(), model_id: "next-codex", effort: "high" };
    const changed = { ...compatibleBinding(), model_id: "changed-codex", effort: "medium" };
    client.bindingList = async () => ({ bindings: [next, changed] });
    const send = vi.spyOn(client, "missionMessage");
    const mission = fakeMission({ state: "paused" });
    const task = fakeTask(mission.id, "ready", { binding_id: next.id });
    const asking = fakeRun(mission.id, { ...task }, "succeeded", { requested_model: "former-model" });
    const reply = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" });
    const decision = fakeDecision(mission.id, { state: "answered", requesting_run_id: asking.id,
      affected_task_ids: [task.id], answer_message_id: reply.id });
    seedStore({ missions: [mission], tasks: [task], runs: [asking], messages: [reply], decisions: [decision] });
    const filters = { filter: "done", search: "missing" } as const;
    useMissionUiStore.getState().patchUi(mission.id, filters);
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = () => view.container.querySelector<HTMLDetailsElement>(".reply-issues");
    const link = () => group()?.querySelector<HTMLButtonElement>("[data-reply-id]") ?? null;
    try {
      await flushAsync();
      expect(group()?.textContent).toBe(t("missions.team.queuedReplies", { count: 1 }));
      act(() => {
        group()!.open = true;
        group()!.dispatchEvent(new Event("toggle"));
      });
      expect(group()?.textContent).not.toContain(t("missions.office.checkBeforeResending"));
      expect(group()?.textContent).toContain("Codex · next-codex · Effort high");
      expect(group()?.textContent).not.toContain("former-model");
      expect(group()?.textContent).toContain(t("missions.team.pausedReady"));
      const reassigned = { ...task, binding_id: changed.id, dispatch_after_unix_ms: "2000000000000" };
      act(() => seedStore({ missions: [{ ...mission, state: "running" }], tasks: [reassigned] }));
      await flushAsync();
      expect(group()?.textContent).toContain("Codex · changed-codex · Effort medium");
      expect(group()?.textContent).not.toContain("next-codex");
      expect(group()?.textContent).toContain(t("missions.talk.delayed"));
      click(link());
      expect(ui(mission.id)).toMatchObject({ ...filters, selectedTaskId: task.id, selectedRunId: null, sheetOpen: true });
      click(query(view.container, "toggle-detail"));
      expect(document.activeElement).toBe(link());
      const running = { ...reassigned, state: "running" as const, attempt_count: 2, dispatch_after_unix_ms: null };
      const run = fakeRun(mission.id, running, "running", { requested_model: "actual-model" });
      const bound = { ...reply, run_id: run.id };
      act(() => seedStore({ tasks: [running], messages: [bound], runs: [run] }));
      expect(link()?.textContent).toContain("actual-model");
      expect(group()?.textContent).not.toContain("changed-codex");
      click(link());
      expect(query(view.container, "attempt-record")?.textContent).toBe(run.id);
      act(() => seedStore({ messages: [{ ...bound, delivery: "delivered" }] }));
      click(query(view.container, "toggle-detail"));
      expect(group()).toBeNull();
      expect(ui(mission.id)).toMatchObject(filters);
      expect(send).not.toHaveBeenCalled();
    } finally { view.unmount(); client.dispose(); }
  });

  it("전달 문제를 대기 건보다 먼저 표시하고 다른 실행으로 넘어간 승인에는 링크를 주지 않는다", () => {
    fakeSync();
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const asking = fakeRun(mission.id, task, "running");
    const approval = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" });
    const failed = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "rejected", run_id: asking.id });
    const plan = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "queued" });
    const answered = fakeDecision(mission.id, { kind: "approval", state: "answered", selected_option_id: "accept",
      requesting_run_id: asking.id, affected_task_ids: [task.id], answer_message_id: approval.id });
    seedStore({ missions: [mission], tasks: [task], runs: [asking], messages: [approval, failed, plan],
      decisions: [answered, { ...answered, id: "failure", answer_message_id: failed.id },
        { ...answered, id: "plan", kind: "plan", answer_message_id: plan.id }] });
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = view.container.querySelector<HTMLDetailsElement>(".reply-issues")!;
    try {
      expect(group.textContent).toContain(t("missions.office.replyIssues", { count: 1 }));
      expect(group.textContent).toContain(t("missions.team.queuedReplies", { count: 1 }));
      act(() => {
        group.open = true;
        group.dispatchEvent(new Event("toggle"));
      });
      const links = () => Array.from(group.querySelectorAll<HTMLElement>("[data-reply-id]"), b => b.dataset.replyId);
      expect(links()).toEqual([failed.id, approval.id]);
      const retry = { ...task, attempt_count: 2 };
      const latest = fakeRun(mission.id, retry, "running");
      act(() => seedStore({ tasks: [retry], runs: [latest] }));
      expect(links()).toEqual([failed.id]);
      expect(group.textContent).toContain(t("missions.office.replyRunMissing"));
      act(() => seedStore({ messages: [{ ...failed, delivery: "delivered" }] }));
      expect(group.textContent).not.toContain(t("missions.office.checkBeforeResending"));
    } finally { view.unmount(); }
  });

  it("좁은 목록에서 검색 조건 밖의 답변도 수신 시도로 열고 문제 해결 후 검색으로 복귀한다", () => {
    fakeSync();
    setViewportWidth(700);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running", { attempt_count: 3 });
    const asking = fakeRun(mission.id, task, "succeeded", { attempt: 1 });
    const receiver = fakeRun(mission.id, task, "failed", { attempt: 2 });
    const latest = fakeRun(mission.id, task, "running");
    const reply = fakeMessage(mission.id, "system", { target_task_id: task.id, delivery: "unknown", run_id: receiver.id });
    const answered = fakeDecision(mission.id, { state: "answered", affected_task_ids: [task.id],
      requesting_run_id: asking.id, answer_message_id: reply.id });
    seedStore({ missions: [mission], tasks: [task], runs: [asking, receiver, latest], messages: [reply], decisions: [answered] });
    const filters = { filter: "done", search: "missing" } as const;
    useMissionUiStore.getState().patchUi(mission.id, filters);
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = () => view.container.querySelector<HTMLDetailsElement>(".reply-issues");
    const record = () => view.container.querySelector<HTMLButtonElement>(".reply-record");
    try {
      expect(record()).toBeNull();
      act(() => {
        group()!.open = true;
        group()!.dispatchEvent(new Event("toggle"));
      });
      expect(group()?.textContent).toContain(t("missions.delivery.unknown"));
      click(record());
      expect(query(view.container, "attempt-record")?.textContent).toBe(receiver.id);
      click(query(view.container, "toggle-detail"));
      expect(group()?.open).toBe(true);
      expect(document.activeElement).toBe(record());
      act(() => seedStore({ messages: [{ ...reply, delivery: "delivered" }] }));
      expect(group()).toBeNull();
      expect(document.activeElement).toBe(query(view.container, "team-search"));
      expect(ui(mission.id)).toMatchObject(filters);
    } finally { view.unmount(); }
  });

  it("좁은 화면에서 전송 문제를 열고 돌아오면 검색과 필터를 유지하며 남은 지시로 복귀한다", () => {
    fakeSync();
    setViewportWidth(700);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "ready");
    const one = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "unknown" });
    const two = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "rejected",
      created_at: "2026-09-13T02:00:00Z" });
    seedStore({ missions: [mission], tasks: [task], messages: [one, two] });
    const filters = { filter: "done", search: "missing" } as const;
    useMissionUiStore.getState().patchUi(mission.id, filters);
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const group = () => view.container.querySelector<HTMLDetailsElement>(".team-delivery-issues");
    const issue = (id: string) => view.container.querySelector(`[data-team-issue="${id}"]`);
    try {
      group()!.open = true;
      click(issue(two.id));
      expect(ui(mission.id)).toMatchObject({ ...filters, sheetOpen: true, selectedTaskId: task.id });
      click(query(view.container, "toggle-detail"));
      expect(group()?.open).toBe(true);
      expect(document.activeElement).toBe(issue(two.id));
      click(issue(two.id));
      act(() => seedStore({ messages: [{ ...two, delivery: "delivered" }] }));
      click(query(view.container, "toggle-detail"));
      expect(document.activeElement).toBe(issue(one.id));
      click(issue(one.id));
      act(() => seedStore({ messages: [{ ...one, delivery: "delivered" }] }));
      click(query(view.container, "toggle-detail"));
      expect(group()).toBeNull();
      expect(ui(mission.id)).toMatchObject(filters);
      expect(document.activeElement).toBe(query(view.container, "team-search"));
    } finally { view.unmount(); }
  });

  it("좁은 화면에서 배정 전 지시를 확인하면 같은 전달 상태로 돌아가고 상태가 사라지면 작업에 초점을 둔다", () => {
    fakeSync();
    setViewportWidth(700);
    const mission = fakeMission();
    const task = fakeTask(mission.id, "ready");
    const queued = fakeMessage(mission.id, "user", { target_task_id: task.id, delivery: "queued" });
    seedStore({ missions: [mission], tasks: [task], messages: [queued] });
    const view = renderUi(<MissionPage missionId={mission.id} />);
    const link = () => view.container.querySelector("[data-task-delivery]");
    try {
      expect(link()?.getAttribute("data-delivery")).toBe("queued");
      click(link());
      expect(ui(mission.id).sheetOpen).toBe(true);
      click(query(view.container, "toggle-detail"));
      expect(document.activeElement).toBe(link());
      click(link());
      act(() => seedStore({ messages: [{ ...queued, run_id: "prior", delivery: "delivered" }] }));
      click(query(view.container, "toggle-detail"));
      expect(link()).toBeNull();
      expect(document.activeElement).toBe(query(view.container, "team-row"));
    } finally { view.unmount(); }
  });

  it("좁은 목록에서 편집 담당자를 확인한 뒤 필터와 펼친 대기 작업으로 돌아간다", () => {
    fakeSync();
    setViewportWidth(700);
    const mission = fakeMission();
    const owner = fakeTask(mission.id, "running", { ordinal: 0 });
    owner.contract.allowed_paths = ["src/"];
    const run = fakeRun(mission.id, owner, "running");
    const tasks = Array.from({ length: 13 }, (_, index) => {
      const task = fakeTask(mission.id, "ready", { ordinal: index + 1 });
      task.contract.allowed_paths = [`src/${index}.ts`];
      return task;
    });
    seedStore({ missions: [mission], tasks: [owner, ...tasks], runs: [run] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const last = () => handle.container.querySelector(`[data-task-id="${tasks[12].id}"]`)
      ?.closest(".mission-team-row-wrap")?.querySelector("[data-team-owner]");
    try {
      click(query(handle.container, "filter-waiting"));
      click(query(handle.container, "team-more"));
      click(last()!);
      expect(ui(mission.id).selectedTaskId).toBe(owner.id);
      expect(query(handle.container, "team-list")).toBeNull();
      click(query(handle.container, "toggle-detail"));
      expect(ui(mission.id).filter).toBe("waiting");
      expect(last()).toBeTruthy();
      expect(document.activeElement).toBe(last());
      const contact = () => last()?.closest(".edit-wait-owner")?.querySelector("[data-contact-owner]");
      click(contact()!);
      expect(ui(mission.id).selectedTaskId).toBe(owner.id);
      click(handle.container.querySelector("[data-return-waiting]"));
      expect(contact()).toBeTruthy();
      expect(document.activeElement).toBe(contact());
      click(contact()!);
      act(() => seedStore({ tasks: [{ ...tasks[12], state: "running" }] }));
      click(handle.container.querySelector("[data-return-waiting]"));
      expect(ui(mission.id).selectedTaskId).toBe(tasks[12].id);
      expect(ui(mission.id).sheetOpen).toBe(true);
      expect(ui(mission.id).filter).toBe("waiting");
      act(() => seedStore({ tasks: [tasks[12]] }));
      click(query(handle.container, "toggle-detail"));
      click(contact()!);
      act(() => seedStore({ runs: [{ ...run, state: "succeeded" }] }));
      click(handle.container.querySelector("[data-return-waiting]"));
      expect(handle.container.querySelector("[data-contact-owner]")).toBeNull();
      expect(document.activeElement).toBe(handle.container.querySelector(`[data-task-id="${tasks[12].id}"]`));
    } finally { handle.unmount(); }
  });

  it("긴 참여 작업 목록에서 선택을 바꿔도 나머지 행의 제목은 다시 읽지 않는다", () => {
    const mission = fakeMission();
    const reads = new Set<number>();
    const tasks = Array.from({ length: 120 }, (_, i) => ({
      ...fakeTask(mission.id, "succeeded", { ordinal: i }),
      get title() { reads.add(i); return `작업 ${i}`; },
    }));
    seedStore({ missions: [mission], tasks });
    useMissionUiStore.getState().selectTask(mission.id, tasks[119].id);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const rows = handle.container.querySelectorAll("[data-testid='team-row']");
      expect(rows).toHaveLength(tasks.length);
      click(rows[0]);
      reads.clear();
      const times = Array.from({ length: 9 }, (_, i) => {
        const start = performance.now();
        click(rows[(i + 1) % 2]);
        return performance.now() - start;
      });
      console.info(`[team-selection] median=${times.sort((a, b) => a - b)[4].toFixed(2)}ms titles=${reads.size}`);
      expect(rows[0].hasAttribute("aria-current")).toBe(false);
      expect(rows[1].getAttribute("aria-current")).toBe("true");
      expect(query(handle.container, "run-detail")?.textContent).toBe("작업 1");
      expect(reads.size).toBe(2);
    } finally {
      handle.unmount();
    }
  });

  it("같은 조건을 다시 적용하면 펼친 행을 유지하고, 검색이나 상태를 초기화하면 첫 12행부터 보여 준다", () => {
    const mission = fakeMission();
    const running = Array.from({ length: 15 }, (_, i) => fakeTask(mission.id, "running", { title: `API 구현 ${i}` }));
    const other = fakeTask(mission.id, "running", { title: "문서화" });
    const done = fakeTask(mission.id, "succeeded", { title: "API 구현 완료" });
    seedStore({ missions: [mission], tasks: [...running, other, done] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const rows = () => handle.container.querySelectorAll("[data-testid='team-row']");
    const more = () => query(handle.container, "team-more");
    const search = handle.container.querySelector<HTMLInputElement>("[data-testid='team-search']")!;
    try {
      click(query(handle.container, "filter-running")!);
      setValue(search, "api 구현");
      expect(rows()).toHaveLength(12);
      click(more()!);
      expect(rows()).toHaveLength(15);

      click(query(handle.container, "filter-running")!);
      expect(rows()).toHaveLength(15);
      const equivalent = " API 구현 ".normalize("NFD");
      setValue(search, equivalent);
      expect(search.value).toBe(equivalent);
      expect(rows()).toHaveLength(15);
      expect(more()).toBeNull();

      setValue(search, "");
      expect(rows()).toHaveLength(12);
      click(more()!);
      expect(rows()).toHaveLength(16);
      click(query(handle.container, "filter-all")!);
      expect(rows()).toHaveLength(12);
      click(more()!);
      expect(rows()).toHaveLength(17);
    } finally {
      handle.unmount();
    }
  });
});

describe("빈 선택 자동 채우기(05 §5)", () => {
  it("선택이 없으면 실행 중인 Lead의 실행 내용을 본문에 바로 표시한다", () => {
    setViewportWidth(900);
    const mission = fakeMission();
    const builder = fakeTask(mission.id, "running", { title: "구현", ordinal: 1 });
    const lead = fakeTask(mission.id, "running", { title: "계획", kind: "plan", role: "lead", ordinal: 2 });
    seedStore({ missions: [mission], tasks: [builder, lead], runs: [fakeRun(mission.id, builder, "running"), fakeRun(mission.id, lead, "running")] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(ui(mission.id)).toMatchObject({ selectedTaskId: lead.id, sheetOpen: false, selectedByUser: false });
    expect(query(handle.container, "side-sheet")).toBeNull();
    expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(lead.id);
    handle.unmount();
  });

  it("사용자가 고른 할 일은 유지한다", () => {
    const mission = fakeMission();
    const done = fakeTask(mission.id, "succeeded", { title: "조사" });
    const running = fakeTask(mission.id, "running", { title: "구현" });
    seedStore({ missions: [mission], tasks: [done, running], runs: [fakeRun(mission.id, running, "running")] });
    useMissionUiStore.getState().selectTask(mission.id, done.id);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(ui(mission.id).selectedTaskId).toBe(done.id);
    expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(done.id);
    click(query(handle.container, "toggle-lead")!);
    expect(query(handle.container, "run-detail")).toBeNull();
    click(handle.container.querySelector<HTMLButtonElement>(`button[data-task-id="${done.id}"]`)!);
    expect(query(handle.container, "run-detail")?.getAttribute("data-task-id")).toBe(done.id);

    handle.unmount();
  });

  it("중간 폭에서도 팀 탐색과 실행 본문을 나란히 표시한다", () => {
    setViewportWidth(900);
    const mission = fakeMission();
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(handle.container.querySelector(".mission-workspace-team")).not.toBeNull();
    expect(handle.container.querySelector(".mission-workspace-content")).not.toBeNull();
    expect(handle.container.querySelector(".mission-detail-empty")).not.toBeNull();
    handle.unmount();
  });
});

describe("종료 확인 대기와 멈춘 실행(계약 C)", () => {
  it("멈추는 중에는 종료 증거 없는 불확실 실행도 대기 수에 넣고, 첫 실행 열기는 그 실행을 먼저 연다", () => {
    const mission = fakeMission({ state: "stopping" });
    const live = fakeTask(mission.id, "running", { title: "멈추는 실행" });
    const liveRun = fakeRun(mission.id, live, "stopping", { started_at: "2026-09-13T01:00:00.000Z" });
    const stuck = fakeTask(mission.id, "blocked", { title: "종료 불명 실행", blocked_code: "outcome_unknown" });
    const stuckRun = fakeRun(mission.id, stuck, "unknown", { started_at: "2026-09-13T02:00:00.000Z" });
    const ended = fakeTask(mission.id, "blocked", { title: "종료 확인된 실행", blocked_code: "outcome_unknown_ended" });
    const endedRun = fakeRun(mission.id, ended, "interrupted");
    endedRun.reconciliation_ref = endedRun.context_ref;
    seedStore({ missions: [mission], tasks: [live, stuck, ended], runs: [liveRun, stuckRun, endedRun] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-control")!);
    const menu = query(handle.container, "mission-control-menu")!;
    expect(query(menu, "control-waiting")?.textContent).toBe(t("missions.control.waitingRuns", { count: 2 }));
    click(query(menu, "control-open-first-run")!);
    expect(ui(mission.id)).toMatchObject({ selectedTaskId: stuck.id, rightPane: "detail" });
    handle.unmount();
  });
});

describe("초안 저장소 변경", () => {
  it.each([false, true])("재연결 후 입력 경로를 유지하고 새 연결에서 확인한 커밋만 저장한다 (이전 응답 지연 %s)", async delayed => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0, requirements: [] });
    seedStore({ missions: [mission] });
    fakeSync();
    applyConnection("connected", 1);
    const repo = await client.repositoryInspect({ path: "/replacement" });
    const fresh = { ...repo, head_oid: "c".repeat(40) };
    let finish!: () => void;
    const old = new Promise<typeof repo>(resolve => { finish = () => resolve(repo); });
    const inspect = vi.spyOn(client, "repositoryInspect").mockReturnValueOnce(old).mockResolvedValue(fresh);
    const update = vi.spyOn(client, "missionPolicyUpdate").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-control"));
      click(query(handle.container, "mission-change-repo"));
      const path = query(handle.container, "draft-repo-path") as HTMLInputElement;
      const submit = query(handle.container, "draft-repo-submit") as HTMLButtonElement;
      setValue(path, "/replacement");
      click(submit);
      if (!delayed) {
        finish();
        await flushAsync();
        expect(submit.textContent).toBe(t("missions.draft.saveRepo"));
      }
      act(() => applyConnection("connected", 2));
      await flushAsync();
      expect(path.value).toBe("/replacement");
      expect(submit.disabled).toBe(false);
      expect(submit.textContent).toBe(t("missions.create.inspect"));
      click(submit);
      await flushAsync();
      expect(inspect).toHaveBeenCalledTimes(2);
      expect(update).not.toHaveBeenCalled();
      if (delayed) {
        finish();
        await flushAsync();
      }
      expect(submit.textContent).toBe(t("missions.draft.saveRepo"));
      click(submit);
      await flushAsync();
      expect(update).toHaveBeenCalledOnce();
      expect(update.mock.calls[0][0].repository_change?.head_oid).toBe(fresh.head_oid);
    } finally { handle.unmount(); client.dispose(); }
  });

  it.each(["Tab", "Escape"])("IME 조합 중 %s 입력 시 저장소 경로와 초점을 유지하고 일반 Escape로 닫는다", async key => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0 });
    seedStore({ missions: [mission] });
    fakeSync();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const trigger = query(handle.container, "mission-control")!;
      click(trigger);
      click(query(handle.container, "mission-change-repo"));
      const path = query(handle.container, "draft-repo-path") as HTMLInputElement;
      const dialog = path.closest('[role="dialog"]')!;
      expect(dialog.getAttribute("aria-label")).toBe(t("missions.draft.changeRepo"));
      setValue(path, "/작업");
      for (const options of [{ isComposing: true }, { isComposing: false, keyCode: 229 }]) {
        pressKey(path, key, options);
        expect(dialog.isConnected).toBe(true);
        expect(document.activeElement).toBe(path);
        expect(path.value).toBe("/작업");
      }
      if (key === "Escape") {
        // 조합을 취소한 키를 아직 떼지 않은 상태에서 반복 이벤트가 도착한다.
        act(() => { path.dispatchEvent(new KeyboardEvent("keydown", {
          key: "Escape", repeat: true, bubbles: true, cancelable: true,
        })); });
        expect(dialog.isConnected).toBe(true);
        expect(document.activeElement).toBe(path);
        expect(ui(mission.id).repositoryDraft?.path).toBe("/작업");
      }
      pressKey(path, "Escape");
      expect(dialog.isConnected).toBe(false);
      expect(ui(mission.id).repositoryDraft).toBeUndefined();
      await act(async () => { await new Promise(resolve => requestAnimationFrame(resolve)); });
      expect(document.activeElement).toBe(trigger);
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it("탭 이동과 뒤로 가기 후 경로만 복원하고 취소하면 폐기한다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0, requirements: [] });
    seedStore({ missions: [mission] });
    fakeSync();
    openTab(mission);
    const state = history.state;
    const url = location.href;
    history.replaceState(null, "");
    useWorkbenchStore.setState(s => ({
      tabs: [...s.tabs, { kind: "terminal", id: "other", title: "other", root: null }],
    }));
    function Tabs() {
      useWorkbenchHistory();
      const active = useWorkbenchStore(s => s.activeTabId);
      return active === TAB_ID ? <MissionPage missionId={mission.id} /> : null;
    }
    const handle = renderUi(<Tabs />);
    const open = () => {
      click(query(handle.container, "mission-control"));
      click(query(handle.container, "mission-change-repo"));
      return query(handle.container, "draft-repo-path") as HTMLInputElement;
    };
    try {
      setValue(open(), "/unsaved");
      click(query(handle.container, "draft-repo-submit"));
      await flushAsync();
      expect(query(handle.container, "draft-repo-submit")?.textContent).toBe(t("missions.draft.saveRepo"));
      act(() => useWorkbenchStore.getState().setActiveTab("other"));
      expect(query(handle.container, "draft-repo-path")).toBeNull();
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(false);
      await act(async () => history.back());
      const restored = open();
      expect(restored.value).toBe("/unsaved");
      expect(query(handle.container, "draft-repo-submit")?.textContent).toBe(t("missions.create.inspect"));
      act(() => { restored.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
      expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
      expect(open().value).toBe(mission.repository_path);
    } finally {
      handle.unmount();
      history.replaceState(state, "", url);
      client.dispose();
    }
  });

  it("검사한 대상만 저장하고 실패하면 입력을 유지해 재검사한 뒤 헤더까지 갱신한다", async () => {
    const client = installMockClient();
    const template = fakeMission();
    await client.missionCreate({
      request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
      expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: [],
      policy: template.policy, role_bindings: template.role_bindings,
    });
    const mission = client.missions[0];
    seedStore({ missions: [mission] });
    const stop = startMissionSync(client);
    const update = vi.spyOn(client, "missionPolicyUpdate").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "repository_target_changed" }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const find = (id: string) => query(handle.container, id)!;
    try {
      await flushAsync(4);
      click(find("mission-control"));
      click(find("mission-change-repo"));
      const path = find("draft-repo-path") as HTMLInputElement;
      const submit = find("draft-repo-submit") as HTMLButtonElement;
      const dialog = submit.closest('[role="dialog"]')!;
      const status = () => dialog.querySelector('[role="status"]')?.textContent;
      expect(path.value).toBe(mission.repository_path);
      for (const empty of ["", "   "]) {
        setValue(path, empty);
        expect(submit.disabled).toBe(true);
        const alert = dialog.querySelector('[role="alert"]');
        expect(alert?.textContent).toBe(t("missions.create.repoRequired"));
        expect(path.required).toBe(true);
        expect(path.getAttribute("aria-invalid")).toBe("true");
        expect(document.getElementById(path.getAttribute("aria-describedby")!)).toBe(alert);
      }
      vi.spyOn(client, "repositoryInspect").mockRejectedValueOnce(
        new RpcClientError("INVALID_ARGUMENT", "not a repository", false, { reason_code: "not_a_repository" }),
      );
      setValue(path, "/not-a-repo");
      act(() => submit.focus());
      click(submit);
      await flushAsync();
      expect(document.activeElement?.getAttribute("data-testid")).toBe("draft-repo-path");
      expect(path.value).toBe("/not-a-repo");
      expect(path.getAttribute("aria-invalid")).toBe("true");
      const pathError = document.getElementById(path.getAttribute("aria-describedby")!);
      expect(pathError?.getAttribute("role")).toBe("alert");
      expect(pathError?.textContent).toBe(t("missions.error.reason.notRepository"));
      vi.mocked(client.repositoryInspect).mockRejectedValueOnce(
        new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "repository_changed" }),
      );
      setValue(path, "/work/replaced");
      act(() => submit.focus());
      click(submit);
      await flushAsync();
      expect(document.activeElement).toBe(path);
      expect(path.getAttribute("aria-invalid")).toBe("true");
      expect(document.getElementById(path.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.error.reason.repositoryChanged"));
      expect(update).not.toHaveBeenCalled();
      setValue(path, "/work/first");
      expect(path.hasAttribute("aria-invalid")).toBe(false);
      expect(path.hasAttribute("aria-describedby")).toBe(false);
      expect(dialog.querySelector('[role="alert"]')).toBeNull();
      expect(submit.disabled).toBe(false);
      click(submit);
      expect.soft(status()).toBe(t("missions.draft.checkingRepo"));
      await flushAsync();
      expect(status()).toContain("/work/first");
      expect(submit.textContent).toBe(t("missions.draft.saveRepo"));
      setValue(path, "/work/second");
      expect(submit.textContent).toBe(t("missions.create.inspect"));
      click(submit);
      await flushAsync();
      expect(update).not.toHaveBeenCalled();
      click(submit);
      expect.soft(status()).toBe(t("missions.common.saving"));
      await flushAsync();
      expect(path.value).toBe("/work/second");
      expect(dialog.querySelector('[role="alert"]')?.textContent).toBe(t("missions.draft.repoChanged"));
      expect(document.getElementById(path.getAttribute("aria-describedby")!)).toBe(dialog.querySelector('[role="alert"]'));
      expect(status()).toBeFalsy();
      expect(useWorkbenchStore.getState().toast).toBeNull();
      expect(client.missions[0].repository_path).toBe(mission.repository_path);
      expect(submit.textContent).toBe(t("missions.create.inspect"));
      click(submit);
      await flushAsync();
      click(submit);
      await flushAsync(4);
      expect(update).toHaveBeenCalledTimes(2);
      expect(client.missions[0]).toMatchObject({ id: mission.id, repository_path: "/work/second",
        repository_id: update.mock.calls[1][0].repository_change!.repository_id, base_oid: "b".repeat(40) });
      expect(handle.container.querySelector(".mission-header-repo")?.getAttribute("title")).toBe("/work/second");
      expect(query(handle.container, "draft-repo-path")).toBeNull();
      expect(useWorkbenchStore.getState().toast).toBe(t("missions.draft.repoSaved"));
      expect(ui(mission.id).repositoryDraft).toBeUndefined();
    } finally { handle.unmount(); stop(); client.dispose(); }
  });

  it("기존 저장소의 검증 명령이 있으면 다른 저장소로 변경하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0 });
    seedStore({ missions: [mission] });
    fakeSync();
    const update = vi.spyOn(client, "missionPolicyUpdate");
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-control"));
      click(query(handle.container, "mission-change-repo"));
      setValue(query(handle.container, "draft-repo-path") as HTMLInputElement, "/another");
      click(query(handle.container, "draft-repo-submit"));
      await flushAsync();
      expect(handle.container.querySelector('[role="dialog"] [role="alert"]')?.textContent).toBe(t("missions.draft.repoVerification"));
      expect(update).not.toHaveBeenCalled();
    } finally { handle.unmount(); client.dispose(); }
  });

  it("시작 충돌 재조회에서 저장소가 바뀌면 새 경로로 자동 시작하지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0 });
    seedStore({ missions: [mission] });
    let changed = false;
    fakeSync(() => {
      if (changed) seedStore({ missions: [{ ...mission, revision: "6", repository_path: "/other" }] });
    });
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      changed = true;
      throw new RpcClientError("REVISION_CONFLICT", "changed");
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-start"));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(handle.container.textContent).toContain(t("missions.error.stale"));
    } finally { handle.unmount(); client.dispose(); }
  });
});

describe("초안 시작·삭제", () => {
  it("팀 저장 중 편집기를 닫아도 초안 시작과 재시도를 막고 저장된 버전으로 시작한다", async () => {
    const client = installMockClient();
    const current = compatibleBinding();
    const next = compatibleBinding();
    client.bindingList = vi.fn(async () => ({ bindings: [current, next] }));
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0 });
    mission.policy.allowed_roles = ["lead", "builder"];
    mission.policy.require_independent_review = false;
    mission.policy.allowed_binding_ids = [current.id];
    mission.role_bindings = [
      { role: "lead", primary_binding_id: current.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: current.id, fallback_binding_ids: [] },
    ];
    seedStore({ missions: [mission] });
    fakeSync();
    const result = { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
    const control = vi.spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "offline"))
      .mockResolvedValue({ ...result, revision: "7", event_seq: "7" });
    let finish!: () => void;
    const save = vi.spyOn(client, "missionPolicyUpdate").mockImplementation(() =>
      new Promise(resolve => { finish = () => resolve(result); }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    const button = (id: string) => query(handle.container, id) as HTMLButtonElement;
    try {
      click(button("mission-start"));
      await flushAsync();
      click(button("mission-control"));
      click(button("mission-team"));
      await flushAsync();
      setValue(query(handle.container, "team-pick-builder") as HTMLSelectElement, next.id);
      click(button("team-save"));
      await flushAsync();
      const [request] = save.mock.calls[0];
      expect(request.role_bindings).toContainEqual(expect.objectContaining({ role: "builder", primary_binding_id: next.id }));
      click(button("team-close"));
      const retry = handle.container.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      expect(handle.container.querySelector(".mission-header-title")?.textContent).toContain(t("missions.common.saving"));
      expect(button("mission-start").disabled).toBe(true);
      expect(retry.disabled).toBe(true);
      click(button("mission-start"));
      click(retry);
      expect(control).toHaveBeenCalledTimes(1);
      await act(async () => {
        seedStore({ missions: [{ ...mission, revision: "6", policy: request.policy, role_bindings: request.role_bindings }] });
        finish();
      });
      expect(button("mission-start").disabled).toBe(false);
      click(button("mission-start"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(control.mock.calls[1][0]).toMatchObject({ mission_id: mission.id, expected_revision: "6", action: "start" });
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it("시작 응답과 변경 알림이 유실되면 실행 상태를 다시 읽고 중복 시작을 안내하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "draft", revision: "5" });
    const snapshot = (state: typeof mission.state, revision: string) => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission" as const, value: { ...mission, state, revision } }],
    });
    const read = vi.spyOn(client, "missionSnapshot").mockResolvedValue(snapshot("draft", "5"));
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(async () => {
      read.mockResolvedValue(snapshot("running", "6"));
      throw new Error("response lost");
    });
    const stop = startMissionSync(client);
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(3);
      click(query(handle.container, "mission-start"));
      await flushAsync(5);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0].action).toBe("start");
      expect(useMissionStore.getState().missions[mission.id].state).toBe("running");
      expect(query(handle.container, "mission-start")).toBeNull();
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(query(handle.container, "mission-quick-toggle")?.textContent).toBe(t("missions.control.pause"));
    } finally {
      handle.unmount();
      stop();
      client.dispose();
    }
  });

  it("시작 실패 후 재시도하면 제어 메뉴에 초점을 유지하고 대기 중 중복 시작을 막는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "draft", revision: "5" });
    seedStore({ missions: [mission] });
    fakeSync();
    let finish!: () => void;
    const control = vi.spyOn(client, "missionControl")
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "failed"))
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
      }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const start = query(handle.container, "mission-start") as HTMLButtonElement;
      act(() => { start.click(); start.click(); });
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(1);
      const error = query(handle.container, "mission-control-error")!;
      expect(error.querySelector('[role="alert"]')?.textContent).toContain(t("missions.create.startFailedLead"));
      const retry = error.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      act(() => { retry.click(); retry.click(); });
      expect(control.mock.calls.map(([request]) => request.action)).toEqual(["start", "start"]);
      expect(start.disabled).toBe(true);
      expect(start.textContent).toBe(t("missions.draft.starting"));
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(document.activeElement === query(handle.container, "mission-control")).toBe(true);
      await act(async () => finish());
      act(() => seedStore({ missions: [{ ...mission, state: "running", revision: "6" }] }));
      expect(query(handle.container, "mission-start")).toBeNull();
      expect(query(handle.container, "mission-quick-toggle")?.textContent).toBe(t("missions.control.pause"));
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it.each([
    ["start", "draft", "running"],
    ["archive", "cancelled", "cancelled"],
    ["draft-delete", "draft", "running"],
    ["draft-delete", "draft", "cancelled"],
  ] as const)("%s 요청 중 %s에서 %s 상태로 동기화되면 늦은 실패로 무효한 재시도를 표시하지 않는다", async (action, state, next) => {
    const client = installMockClient();
    const mission = fakeMission({ state, revision: "5" });
    seedStore({ missions: [mission] });
    fakeSync();
    let reject!: (error: Error) => void;
    const control = vi.spyOn(client, "missionControl").mockImplementation(() =>
      new Promise((_, fail) => { reject = fail; }),
    );
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, `mission-${action}`)!);
      if (action !== "start") click(query(handle.container, `mission-${action}-ok`)!);
      await flushAsync();
      const header = handle.container.querySelector(".mission-header")!;
      if (action === "start") expect(header.textContent).toContain(t("missions.draft.starting"));
      act(() => seedStore({ missions: [{
        ...mission, state: next, revision: "6", archived_at: next === "cancelled" ? mission.updated_at : null,
      }] }));
      if (action === "start") {
        expect(header.querySelector(".mission-state")?.textContent).toBe(t("missions.missionState.running"));
        expect(header.textContent).not.toContain(t("missions.draft.starting"));
      }
      await act(async () => { reject(new RpcClientError("INTERNAL", "late failure")); });
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally {
      handle.unmount();
    }
  });

  it.each([700, 1280])("첫 계획 대기 중과 도착 후 통합 관제 버튼은 이름이 있고 탭으로 접근할 수 있다 (%dpx)", width => {
    setViewportWidth(width);
    const mission = fakeMission({ state: "running", phase: "planning" });
    seedStore({ missions: [mission] });
    fakeSync();
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const buttons = modalControls(handle.container).filter(element =>
        element instanceof HTMLButtonElement && element.textContent === t("missions.fleet.title"));
      expect(buttons).toHaveLength(1);
      const [button] = buttons;
      expect(button.matches("[aria-label], [aria-labelledby]")).toBe(false);
      button.focus();
      expect(document.activeElement).toBe(button);
      const plan = fakeTask(mission.id, "ready", { kind: "plan", role: "lead" });
      act(() => seedStore({ missions: [{ ...mission, revision: "6" }], tasks: [plan] }));
      expect(query(handle.container, "team-list")).not.toBeNull();
      expect(modalControls(handle.container).includes(button)).toBe(true);
      expect(document.activeElement).toBe(button);
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => { button.dispatchEvent(enter); });
      expect(enter.defaultPrevented).toBe(false);
      // happy-dom은 Enter의 기본 버튼 클릭을 합성하지 않는다.
      click(button);
      expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(0);
    } finally { handle.unmount(); }
  });

  it("할 일이 없는 초안은 시작을 안내하고 첫 계획이 도착하면 목록에서 선택할 수 있다", async () => {
    const mission = fakeMission({ state: "draft", phase: "planning", plan_revision: 0 });
    seedStore({ missions: [mission] });
    fakeSync();
    const client = installMockClient({ resourceIntervalMs: 0 });
    const control = vi.spyOn(client, "missionControl").mockResolvedValueOnce({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const empty = () => handle.container.querySelector(".mission-detail-empty")?.textContent;
      const start = query(handle.container, "mission-start")!;
      const header = () => handle.container.querySelector(".mission-header-title")!.textContent;
      expect(header()).toContain(t("missions.missionState.draft"));
      expect(header()).not.toContain(t("missions.phase.planning"));
      expect(query(handle.container, "team-list")).toBeNull();
      expect(empty()).not.toBe(t("missions.detail.noSelection"));
      expect(empty()).toContain(start.textContent);
      expect(control).not.toHaveBeenCalled();

      click(start);
      await flushAsync(2);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, action: "start" });
      act(() => seedStore({ missions: [{ ...mission, state: "running", revision: "6" }] }));
      expect(header()).toContain(t("missions.phase.planning"));
      expect(empty()).toBe(t("missions.detail.noTasks", { lead: t("missions.workspace.lead") }));
      const plan = fakeTask(mission.id, "ready", { kind: "plan", role: "lead", title: "계획 수립" });
      act(() => seedStore({ missions: [{ ...mission, state: "running", revision: "6" }], tasks: [plan] }));
      expect(empty()).toBe(t("missions.detail.noSelection"));
      click(handle.container.querySelector<HTMLButtonElement>(`button[data-task-id="${plan.id}"]`)!);
      expect(query(handle.container, "run-detail")?.textContent).toBe(plan.title);
    } finally {
      handle.unmount();
      client.dispose();
    }
  });

  it("시작은 최신 revision으로 start를 보내고, 기준 커밋이 바뀌어 거절되면 같은 목표로 새 작업을 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", revision: "3" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    const control = vi
      .spyOn(client, "missionControl")
      .mockResolvedValueOnce({ mission_id: mission.id, revision: "4", event_seq: "1", entity_ids: [] })
      .mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "base moved", false, { reason_code: "base_changed" }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    expect(query(handle.container, "mission-start")?.textContent).toBe(t("missions.draft.start"));

    click(query(handle.container, "mission-start")!);
    await flushAsync(4);
    expect(control.mock.calls[0][0]).toMatchObject({ mission_id: mission.id, expected_revision: "3", action: "start" });
    expect(query(handle.container, "mission-control-error")).toBeNull();

    click(query(handle.container, "mission-start")!);
    await flushAsync(4);
    const error = query(handle.container, "mission-control-error")!;
    expect(query(error, "mission-error-message")?.textContent).toBe(t("missions.error.reason.baseChanged"));
    const recreate = query(error, "mission-start-recreate")!;
    expect(recreate.textContent).toBe(t("missions.outcome.sameGoal"));
    click(recreate);
    await flushAsync(4);
    expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create", repositoryPath: mission.repository_path });
    handle.unmount();
  });

  it.each([false, true])("저장소 교체로 시작이 거절되면 아직 유효한 초안의 목표만 복원한다 (상태 변경 %s)", async changed => {
    const client = installMockClient();
    const goal = "배포 안내 갱신";
    const mission = fakeMission({ state: "draft", phase: "planning", goal_ref: await uploadMockText(client, goal) });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    const control = vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("INVALID_STATE", "changed", false, { reason_code: "repository_changed" }),
    );
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync();
      click(query(handle.container, "mission-start"));
      await flushAsync();
      const recreate = query(handle.container, "mission-start-recreate")!;
      expect(recreate.textContent).toBe(t("missions.detail.chooseRepository"));
      click(recreate);
      if (changed) act(() => seedStore({ missions: [{ ...mission, state: "running", revision: "6" }] }));
      await flushAsync();
      expect(useWorkbenchStore.getState().missionCreate).toEqual(changed ? null : {
        kind: "mission-create", repositoryPath: null, goal, sameGoalOf: mission.id,
      });
      expect(control).toHaveBeenCalledOnce();
    } finally { handle.unmount(); client.dispose(); }
  });

  it("시작 시 CLI가 사라지면 초안에 설치·경로 안내를 표시하고 AI 작업 설정을 연다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    vi.spyOn(client, "missionControl").mockRejectedValueOnce(
      new RpcClientError("MODEL_UNAVAILABLE", "CLI missing", false, { reason_code: "cli_unavailable" }),
    );
    const ui = renderUi(<MissionPage missionId={mission.id} />);
    try {
      await flushAsync(3);
      click(query(ui.container, "mission-start"));
      await flushAsync(4);
      const error = query(ui.container, "mission-control-error")!;
      const message = query(error, "mission-error-message")!.textContent!;
      expect(message).toBe(t("missions.error.reason.cliUnavailable"));
      expect(message).toContain(t("missions.settings.advanced"));
      expect(message).toContain(t("missions.settings.savedModels"));
      expect(message).toContain(t("missions.settings.saveModel"));
      expect(message.indexOf(t("missions.settings.probeNow"))).toBeGreaterThan(message.indexOf(t("missions.settings.saveModel")));
      expect(query(ui.container, "mission-start")).not.toBeNull();
      click(error.querySelector('[data-action="open_settings"]'));
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "missions" });
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("시작 전 작업이 아니면 시작·초안 삭제 버튼이 없다", () => {
    const mission = fakeMission({ state: "running" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    expect(query(handle.container, "mission-start")).toBeNull();
    expect(query(handle.container, "mission-draft-delete")).toBeNull();
    handle.unmount();
  });

  it("초안 삭제 확인 중 다른 곳에서 끝난 작업을 이전 확인창으로 보관할 수 없다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    const control = vi.spyOn(client, "missionControl");
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-draft-delete")!);
      expect(query(handle.container, "mission-draft-delete-confirm")).not.toBeNull();
      act(() => seedStore({ missions: [{ ...mission, state: "completed", phase: "done", revision: "9" }] }));
      const stale = query(handle.container, "mission-draft-delete-ok");
      if (stale) click(stale);
      await flushAsync();
      expect(control).not.toHaveBeenCalled();
      expect(query(handle.container, "mission-draft-delete-confirm")).toBeNull();
      expect(query(handle.container, "mission-archive")).not.toBeNull();
      expect(useWorkbenchStore.getState().activeTabId).toBe(TAB_ID);
    } finally {
      handle.unmount();
    }
  });

  it.each([
    ["cancel", "성공"],
    ["archive", "성공"],
    ["archive", "실패"],
  ] as const)("초안 삭제의 %s 대기 중 연결을 바꾸면 이전 %s 응답으로 보관을 이어가거나 새 화면을 바꾸지 않는다", async (step, outcome) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "draft", phase: "planning", revision: "3" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
      if (action === step) await pending;
      if (action === step && outcome === "실패") throw new RpcClientError("INTERNAL", "archive failed");
      return { mission_id: mission.id, revision: action === "cancel" ? "4" : "5", event_seq: "1", entity_ids: [] };
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    let replacement: typeof client | undefined;
    try {
      click(query(handle.container, "mission-draft-delete")!);
      click(query(handle.container, "mission-draft-delete-ok")!);
      await flushAsync();
      const actions = step === "cancel" ? ["cancel"] : ["cancel", "archive"];
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(actions);
      act(() => { replacement = installMockClient({ resourceIntervalMs: 0 }); });
      await act(async () => finish());
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(actions);
      expect(useWorkbenchStore.getState().activeTabId).toBe(TAB_ID);
      expect(query(document.body, "archive-undo-toast")).toBeNull();
      expect(query(handle.container, "mission-control-error")).toBeNull();
    } finally {
      handle.unmount();
      replacement?.dispose();
      client.dispose();
    }
  });

  it("초안 중단 후 보관만 실패하면 다시 확인하고 보관만 재시도해 목록을 옮긴다", async () => {
    const client = installMockClient();
    const template = fakeMission();
    await client.missionCreate({
      request_id: crypto.randomUUID(), title: template.title, repository_path: template.repository_path,
      expected_base_oid: template.base_oid, goal_ref: template.goal_ref, requirements: template.requirements,
      policy: template.policy, role_bindings: template.role_bindings,
    });
    const mission = client.missions[0];
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync(() => seedStore({ missions: client.missions }));
    const persist = client.missionControl.bind(client);
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(persist)
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "archive failed"));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      click(query(handle.container, "mission-draft-delete")!);
      click(query(handle.container, "mission-draft-delete-ok")!);
      await flushAsync();
      expect(await listAllMissions(client, false)).toMatchObject([{ id: mission.id, state: "cancelled" }]);
      click(query(handle.container, "mission-error-action")!);
      expect(control).toHaveBeenCalledTimes(2);
      click(query(handle.container, "mission-archive-ok")!);
      await flushAsync();
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(["cancel", "archive", "archive"]);
      expect(await listAllMissions(client, false)).toEqual([]);
      expect(await listAllMissions(client, true)).toMatchObject([{ id: mission.id, state: "cancelled" }]);
      expect(useWorkbenchStore.getState().tabs.some(tab => tab.id === TAB_ID)).toBe(false);
    } finally {
      handle.unmount();
    }
  });

  it.each([false, true])("초안 삭제 확인창의 이름과 설명을 제공하고 Escape 후 초점을 복원한다 (연결 끊김 %s)", disconnected => {
    const control = vi.spyOn(installMockClient(), "missionControl");
    const mission = fakeMission({ state: "draft", phase: "planning" });
    seedStore({ missions: [mission] });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const remove = query(handle.container, "mission-draft-delete")!;
      remove.focus();
      click(remove);
      const panel = query(handle.container, "mission-draft-delete-confirm")!;
      expect(panel.getAttribute("role")).toBe("alertdialog");
      expect(document.getElementById(panel.getAttribute("aria-labelledby")!)?.textContent).toBe(t("missions.draft.deleteTitle"));
      expect(document.getElementById(panel.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.draft.deleteBody"));
      const cancel = panel.querySelector("button:not(.danger)")!;
      expect(document.activeElement).toBe(cancel);
      if (disconnected) act(() => applyConnection("disconnected", 1));
      const press = (key: string) => {
        const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
        act(() => { document.activeElement!.dispatchEvent(event); });
        expect(event.defaultPrevented).toBe(true);
      };
      press("Tab");
      expect(document.activeElement).toBe(disconnected ? cancel : query(panel, "mission-draft-delete-ok"));
      press("Escape");
      expect(panel.isConnected).toBe(false);
      expect(control).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(disconnected ? handle.container.querySelector(".mission-state") : remove);
    } finally { handle.unmount(); }
  });

  it("초안 삭제는 전송 전에만 취소할 수 있고 연속 확인은 한 번만 전송하며 중단 실패 후에는 다시 확인한다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning" });
    seedStore({ missions: [mission] });
    openTab(mission);
    let fail!: () => void;
    const control = vi.spyOn(client, "missionControl").mockImplementationOnce(() => new Promise((_, reject) => {
      fail = () => reject(new RpcClientError("INTERNAL", "stop failed"));
    }));
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    try {
      const remove = query(handle.container, "mission-draft-delete")!;
      const confirm = () => query(handle.container, "mission-draft-delete-confirm");
      click(remove);
      click(confirm()!.querySelector("button:not(.danger)")!);
      expect(control).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(remove);
      click(remove);
      const ok = query(handle.container, "mission-draft-delete-ok") as HTMLButtonElement;
      act(() => {
        ok.click();
        ok.click();
      });
      await flushAsync();
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(["cancel"]);
      expect(confirm()).toBeNull();
      expect(document.activeElement).toBe(handle.container.querySelector(".mission-state"));
      const status = () => [...handle.container.querySelectorAll('[role="status"]')].map(node => node.textContent);
      expect(status()).toContain(t("missions.draft.deleting"));
      await act(async () => fail());
      expect(status()).not.toContain(t("missions.draft.deleting"));
      click(query(handle.container, "mission-error-action")!);
      expect(confirm()).not.toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
      control.mockRejectedValueOnce(new RpcClientError("INTERNAL", "stop failed"));
      click(query(handle.container, "mission-draft-delete-ok")!);
      await flushAsync();
      expect(control.mock.calls.map(([params]) => params.action)).toEqual(["cancel", "cancel"]);
      expect(status()).not.toContain(t("missions.draft.deleting"));
    } finally {
      handle.unmount();
    }
  });

  it("초안 삭제 성공으로 탭이 닫히면 이웃 미션 탭에서 키보드 탐색을 이어간다", async () => {
    const { Workbench } = await import("../../app/Workbench");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "draft", phase: "planning", revision: "3" });
    const next = fakeMission({ id: "next-mission", title: "다음 작업" });
    seedStore({ missions: [mission, next] });
    openTab(mission);
    useWorkbenchStore.setState(s => ({
      tabs: [...s.tabs, { kind: "mission", id: "next", missionId: next.id, title: next.title }],
    }));
    fakeSync();
    vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => ({
      mission_id: mission.id, revision: action === "cancel" ? "4" : "5", event_seq: "1", entity_ids: [],
    }));
    const handle = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
    try {
      await act(async () => { await vi.dynamicImportSettled(); });
      click(query(handle.container, "mission-draft-delete")!);
      const confirm = query(handle.container, "mission-draft-delete-confirm")!;
      expect(document.getElementById(confirm.getAttribute("aria-labelledby")!)?.textContent).toBe(t("missions.draft.deleteTitle"));
      click(query(confirm, "mission-draft-delete-ok")!);
      await flushAsync(8);
      expect(useWorkbenchStore.getState().activeTabId).toBe("next");
      expect(document.activeElement?.getAttribute("data-tab-id")).toBe("next");
    } finally { handle.unmount(); }
  });

  it("초안 삭제는 확인 뒤 중단하고 보관하며 되돌리기로 보관만 해제됨을 알린다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "draft", phase: "planning", revision: "3" });
    seedStore({ missions: [mission] });
    openTab(mission);
    let daemon: Mission = mission;
    fakeSync(() => seedStore({ missions: [daemon] }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async (params) => {
      daemon = params.action === "cancel"
        ? { ...daemon, state: "cancelled", revision: "4" }
        : params.action === "unarchive" ? { ...daemon, archived_at: null, revision: "6" }
        : { ...daemon, archived_at: "2026-09-13T03:00:00.000Z", revision: "5" };
      return { mission_id: mission.id, revision: daemon.revision, event_seq: "1", entity_ids: [] };
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    await flushAsync(3);
    click(query(handle.container, "mission-draft-delete")!);
    const confirm = query(handle.container, "mission-draft-delete-confirm")!;
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain(t("missions.draft.deleteBody"));
    expect(confirm.textContent).toContain("초안으로 복원되지 않습니다");
    expect(control).not.toHaveBeenCalled();
    click(query(confirm, "mission-draft-delete-ok")!);
    await flushAsync(8);
    expect(control.mock.calls.map((call) => call[0].action)).toEqual(["cancel", "archive"]);
    expect(control.mock.calls[0][0]).toMatchObject({ expected_revision: "3" });
    expect(control.mock.calls[1][0]).toMatchObject({ expected_revision: "4" });
    expect(useWorkbenchStore.getState().tabs.some((tab) => tab.id === TAB_ID)).toBe(false);
    const toast = query(document.body, "archive-undo-toast")!;
    click(query(toast, "archive-undo")!);
    await flushAsync(8);
    expect(control.mock.calls.map(([params]) => params.action)).toEqual(["cancel", "archive", "unarchive"]);
    expect(daemon).toMatchObject({ state: "cancelled", archived_at: null });
    handle.unmount();
  });
});

describe("본문 고정(04 §8)", () => {
  const pinnedAt = "2026-09-13T03:00:00.000Z";
  /** 요청을 반영하고 다음 동기화에서 돌려주는 데몬. */
  function pinnable(patch: Partial<Mission>) {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "completed", phase: "done", revision: "5", ...patch });
    seedStore({ missions: [mission] });
    useMissionStore.setState({
      sync: { [mission.id]: { atSeq: "1", revision: "5", loading: false, error: null, dirty: false, hintSeq: null } },
    });
    const daemon = { mission };
    fakeSync(() => seedStore({ missions: [daemon.mission] }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
      const revision = String(Number(daemon.mission.revision) + 1);
      daemon.mission = { ...daemon.mission, revision, content_pinned_at: action === "pin" ? pinnedAt : null };
      return { mission_id: mission.id, revision, event_seq: "9", entity_ids: [] };
    });
    const handle = renderUi(<MissionPage missionId={mission.id} />);
    return { mission, daemon, control, handle, button: () => query(handle.container, "mission-pin") };
  }

  it.each([
    ["completed", null], ["failed", null], ["cancelled", null], ["completed", pinnedAt],
  ] as const)("끝난 작업(%s, 보관 %s)의 본문을 고정하고, 해제는 확인을 받은 뒤 보낸다", async (state, archived_at) => {
    const { control, handle, button } = pinnable({ state, archived_at });
    try {
      expect(button()!.textContent).toBe("본문 고정");
      expect(query(handle.container, "mission-content-pinned")).toBeNull();
      button()!.focus();
      click(button());
      await flushAsync(6);
      expect(control.mock.calls.map(([p]) => [p.action, p.expected_revision])).toEqual([["pin", "5"]]);
      expect(query(handle.container, "mission-content-pinned")!.textContent).toBe("본문 고정됨");
      expect(button()!.textContent).toBe("본문 고정 해제");

      click(button());
      const confirm = query(handle.container, "mission-unpin-confirm")!;
      expect(document.getElementById(confirm.getAttribute("aria-describedby")!)!.textContent).toContain("되돌릴 수 없습니다");
      expect(document.activeElement?.textContent).toBe(t("missions.common.cancel"));
      click(document.activeElement);
      expect(query(handle.container, "mission-unpin-confirm")).toBeNull();
      expect(document.activeElement).toBe(button());
      click(button());
      act(() => { document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
      expect(query(handle.container, "mission-unpin-confirm")).toBeNull();
      expect(document.activeElement).toBe(button());
      expect(control).toHaveBeenCalledTimes(1);

      click(button());
      click(query(handle.container, "mission-unpin-ok"));
      expect(document.activeElement).toBe(button());
      await flushAsync(6);
      expect(control.mock.calls.map(([p]) => [p.action, p.expected_revision])).toEqual([["pin", "5"], ["unpin", "6"]]);
      expect(query(handle.container, "mission-content-pinned")).toBeNull();
      expect(button()!.textContent).toBe("본문 고정");
    } finally { handle.unmount(); }
  });

  it.each(["draft", "running", "paused", "stopping"] as const)("끝나지 않은 작업(%s)에는 고정 단추가 없다", state => {
    const { handle, button } = pinnable({ state });
    expect(button()).toBeNull();
    handle.unmount();
  });

  it("응답이 오기 전에 다시 눌러도 한 번만 보낸다", async () => {
    const { control, handle, button } = pinnable({});
    try {
      let finish!: () => void;
      const applied = control.getMockImplementation()!;
      control.mockImplementationOnce(async params => {
        await new Promise<void>(resolve => { finish = resolve; });
        return applied(params);
      });
      click(button());
      expect(button()!.getAttribute("aria-disabled")).toBe("true");
      expect(handle.container.textContent).toContain(t("missions.control.pinPending"));
      click(button());
      expect(control).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      await flushAsync(6);
      expect(control).toHaveBeenCalledTimes(1);
      expect(query(handle.container, "mission-unpin-confirm")).toBeNull();
      expect(query(handle.container, "mission-content-pinned")).not.toBeNull();
    } finally { handle.unmount(); }
  });

  it("처리된 뒤 응답만 유실되면 오류 대신 고정된 상태를 보여 준다", async () => {
    const { daemon, mission, control, handle } = pinnable({});
    try {
      control.mockImplementationOnce(async () => {
        daemon.mission = { ...mission, revision: "6", content_pinned_at: pinnedAt };
        throw new RpcClientError("DAEMON_UNAVAILABLE", "timeout");
      });
      click(query(handle.container, "mission-pin"));
      await flushAsync(6);
      expect(query(handle.container, "mission-control-error")).toBeNull();
      expect(query(handle.container, "mission-content-pinned")).not.toBeNull();
    } finally { handle.unmount(); }
  });

  it("실패하면 이유를 알리고, 해제 재시도는 다시 확인을 받는다", async () => {
    const { control, handle, button } = pinnable({ content_pinned_at: pinnedAt });
    try {
      control.mockRejectedValueOnce(new RpcClientError("INTERNAL", "server error"));
      click(button());
      click(query(handle.container, "mission-unpin-ok"));
      await flushAsync(6);
      const error = query(handle.container, "mission-control-error")!;
      expect(error.textContent).toContain(t("missions.control.unpinFailed"));
      expect(query(handle.container, "mission-content-pinned")).not.toBeNull();
      click(query(error, "mission-error-action"));
      expect(control).toHaveBeenCalledTimes(1);
      expect(query(handle.container, "mission-unpin-confirm")).not.toBeNull();
    } finally { handle.unmount(); }
  });

  it.each([
    ["INVALID_ARGUMENT", "params mismatch: unknown variant `pin`, expected one of `start`, `pause`, `resume`, `cancel`, `archive`, `unarchive`", "missions.control.pinUnsupported"],
    ["CONTENT_EXPIRED", "the mission's content has already expired", "missions.error.code.contentExpired"],
  ] as const)("고정할 수 없으면(%s) 고정했다고 표시하지 않고 원인을 알린다", async (code, message, key) => {
    const { control, handle, button } = pinnable({});
    try {
      control.mockRejectedValueOnce(new RpcClientError(code, message));
      click(button());
      await flushAsync(6);
      const error = query(handle.container, "mission-control-error")!;
      expect(error.textContent).toContain(t("missions.control.pinFailed"));
      expect(error.textContent).toContain(t(key));
      expect(button()!.textContent).toBe("본문 고정");
      expect(query(handle.container, "mission-content-pinned")).toBeNull();
    } finally { handle.unmount(); }
  });
});

describe("보관 뒤 작업 공간 정리 안내(계약 D)", () => {
  it("정리할 수 있으면 되돌리기 토스트에 짧은 안내와 목록 열기를 덧붙이고, 조회 실패면 붙이지 않는다", async () => {
    const client = installMockClient();
    const mission = fakeMission({ state: "completed", phase: "done" });
    seedStore({ missions: [mission] });
    openTab(mission);
    fakeSync();
    vi.spyOn(client, "missionControl").mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "1", entity_ids: [] });
    const usage = vi.fn(async (_params: { mission_id: string | null }) => ({
      missions: [{ mission_id: mission.id, workspaces: 2, bytes: String(3 * 1024 * 1024), cleanable: true, blocked_reason: null }],
      total_bytes: String(3 * 1024 * 1024),
    }));
    Object.assign(client, { workspaceUsage: usage });
    let handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-archive")!);
    click(query(query(handle.container, "mission-archive-confirm")!, "mission-archive-ok")!);
    await flushAsync(6);
    expect(usage).toHaveBeenCalledWith({ mission_id: mission.id });
    const hint = query(document.body, "archive-cleanup-hint")!;
    expect(hint.textContent).toContain(t("missions.workspaceCleanup.archivedHint", { size: "3 MB" }));
    click(query(hint, "archive-cleanup-open-list")!);
    expect(useWorkbenchStore.getState().modal).toMatchObject({ kind: "mission-list" });
    handle.unmount();
    dismissArchiveUndoToast();
    await flushAsync(1);

    Object.assign(client, { workspaceUsage: vi.fn(async () => { throw new RpcClientError("INTERNAL", "no usage"); }) });
    seedStore({ missions: [{ ...mission, archived_at: null }] });
    openTab(mission);
    handle = renderUi(<MissionPage missionId={mission.id} />);
    click(query(handle.container, "mission-archive")!);
    click(query(query(handle.container, "mission-archive-confirm")!, "mission-archive-ok")!);
    await flushAsync(6);
    expect(query(document.body, "archive-undo-toast")).not.toBeNull();
    expect(query(document.body, "archive-cleanup-hint")).toBeNull();
    handle.unmount();
  });
});
