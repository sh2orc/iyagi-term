import { act } from "react";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { newBinding } from "./configuration";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { MissionAgentView } from "./MissionAgentView";
import { startMissionSync, useMissionStore } from "./store";
import { useMissionUiStore } from "./uiStore";
import { notifyBindingEdited } from "./usePendingBinding";
import {
  click, compatibleBinding, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient,
  renderUi, resetAllMissionState, seedStore, uploadMockText,
} from "./testSupport";

it("별도 탭에서 질문한 모델과 같은 연결의 새 배정을 구분하고 해당 결정만 연다", async () => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ open_decision_count: 2, goal_ref: await uploadMockText(client, "목표") });
  const binding = { ...compatibleBinding(), model_id: "current-codex", effort: "high" };
  const task = fakeTask(mission.id, "awaiting_input", { binding_id: binding.id, attempt_count: 3 });
  const previous = fakeRun(mission.id, task, "failed", {
    attempt: 1, failure_code: "AUTH_REQUIRED", binding_snapshot: newBinding("claude"),
  });
  const asking = fakeRun(mission.id, task, "succeeded", {
    requested_model: "asking-codex", binding_snapshot: { ...binding, model_id: "asking-codex", effort: "low" },
  });
  task.active_run_id = null;
  const question = fakeDecision(mission.id, {
    affected_task_ids: [task.id], requesting_run_id: asking.id, question_ref: await uploadMockText(client, "Claude 인증을 복원할까요?"),
  });
  const other = fakeDecision(mission.id, { blocking: true });
  vi.spyOn(client, "missionSnapshot").mockResolvedValue({
    mission_id: mission.id, snapshot_id: "snapshot", at_seq: mission.revision, revision: mission.revision,
    expires_at: mission.created_at, next_cursor: null,
    entities: [
      { kind: "mission", value: mission }, { kind: "task", value: task },
      { kind: "run", value: previous }, { kind: "run", value: asking },
      { kind: "decision", value: other }, { kind: "decision", value: question },
    ],
  });
  const catalog = vi.spyOn(client, "bindingList").mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue({ bindings: [binding] });
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
  const read = vi.spyOn(client, "artifactRead");
  const answer = vi.spyOn(client, "missionDecisionAnswer");
  const control = vi.spyOn(client, "missionTaskControl");
  const original = useWorkbenchStore.getState().openMissionTab;
  const open = vi.fn().mockReturnValueOnce(null).mockReturnValue("mission-tab");
  useWorkbenchStore.setState({ openMissionTab: open });
  useMissionUiStore.setState({ showFleetOutput: false });
  useMissionUiStore.getState().patchUi(mission.id, { decisionPanelId: other.id });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
  try {
    await flushAsync(4);
    const selected = () => useMissionUiStore.getState().getUi(mission.id).decisionPanelId;
    const button = () => ui.container.querySelector("[data-testid=detail-answer-question]");
    const notice = ui.container.querySelector(".mission-catalog-error");
    expect(notice?.textContent).toContain(t("missions.talk.afterReply", { model: t("missions.office.modelUnknown") }));
    click(notice!.querySelector("button"));
    await flushAsync();
    expect(catalog).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector(".mission-catalog-error")).toBeNull();
    expect(ui.container.querySelector("[data-testid=detail-model]")?.textContent).toBe("current-codex");
    expect(ui.container.querySelector("[data-testid=detail-effort]")?.textContent).toBe("high");
    expect(ui.container.querySelector("[data-testid=question-history]")?.textContent).toContain("asking-codex · Effort low");
    catalog.mockResolvedValue({ bindings: [{ ...binding, enabled: false }] });
    act(() => notifyBindingEdited(client, binding.id));
    await flushAsync();
    const disabled = () => ui.container.querySelector(".mission-detail-request [data-testid=disabled-connection]");
    expect(disabled()?.textContent).toContain("Codex · current-codex · Effort high");
    expect(button()).not.toBeNull();
    catalog.mockResolvedValue({ bindings: [binding] });
    act(() => notifyBindingEdited(client, binding.id));
    await flushAsync();
    expect(disabled()).toBeNull();
    expect(ui.container.querySelector(".fleet-question-preview")).toBeNull();
    expect(read.mock.calls.some(([p]) => p.artifact_id === question.question_ref.id)).toBe(false);
    click(button());
    expect(selected()).toBe(other.id);
    act(() => useMissionUiStore.setState({ showFleetOutput: true }));
    await flushAsync();
    expect(ui.container.querySelector(".fleet-question-history")?.textContent).toBe(t("missions.talk.authHistory", { runtime: "Claude Code" }));
    expect(ui.container.querySelector(".fleet-question-preview")?.textContent).toContain("Claude 인증");
    click(button());
    expect(open).toHaveBeenCalledWith(mission.id, mission.title);
    expect(selected()).toBe(question.id);
    await flushAsync();
    expect(answer).not.toHaveBeenCalled();
    expect(control).not.toHaveBeenCalled();
    act(() => applyConnection("disconnected", 1));
    expect(button()).toBeNull();
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    useWorkbenchStore.setState({ openMissionTab: original });
    resetMissionConnectionForTests();
    resetAllMissionState();
  }
});

it("재연결 시 인증이 만료되면 기존 실행 기록을 유지하고 로그인 안내 후 같은 탭에서 다시 조회한다", async () => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state: "running", goal_ref: await uploadMockText(client, "목표") });
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const body = await uploadMockText(client, "진행 기록");
  vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
  const snapshot = (revision: string, state: typeof run.state) => ({
    mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
    expires_at: mission.created_at, next_cursor: null,
    entities: [
      { kind: "mission" as const, value: { ...mission, revision } },
      { kind: "task" as const, value: task },
      { kind: "run" as const, value: { ...run, state } },
    ],
  });
  const read = vi.spyOn(client, "missionSnapshot")
    .mockResolvedValueOnce(snapshot("5", "running"))
    .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "session expired"))
    .mockResolvedValue(snapshot("6", "awaiting_input"));
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
  try {
    await flushAsync(4);
    const log = ui.container.querySelector("[data-testid=activity-log]");
    expect(log?.textContent).toBe("진행 기록");
    act(() => applyConnection("disconnected", 1));
    act(() => applyConnection("connected", 2));
    await flushAsync(4);
    expect(useMissionStore.getState().sync[mission.id].error).toContain("AUTH_REQUIRED");
    const login = ui.container.querySelector("[data-action=login]");
    expect(login).not.toBeNull();
    click(login!);
    expect(ui.container.textContent).toContain(t("missions.error.loginHelp"));
    expect(read).toHaveBeenCalledTimes(2);
    click(ui.container.querySelector("[data-action=retry]")!);
    await flushAsync(4);
    expect(read).toHaveBeenCalledTimes(3);
    expect(ui.container.querySelector("[data-action=login]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.runState.awaitingInput"));
    expect(ui.container.querySelector("[data-testid=activity-log]")).toBe(log);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetMissionConnectionForTests();
    resetAllMissionState();
  }
});

it("재연결 시 놓친 실행 상태를 동기화하고 마지막으로 읽은 위치부터 진행 중 출력을 이어 받는다", async () => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state: "running", goal_ref: await uploadMockText(client, "목표") });
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  const first = await uploadMockText(client, "분석 중\n");
  const second = await uploadMockText(client, "승인 대기\n");
  const offset = String(Number(first.bytes) + Number(second.bytes));
  const snapshot = (revision: string, state: typeof run.state) => ({
    mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
    expires_at: mission.created_at, next_cursor: null,
    entities: [
      { kind: "mission" as const, value: { ...mission, revision } },
      { kind: "task" as const, value: task },
      { kind: "run" as const, value: { ...run, state } },
    ],
  });
  vi.spyOn(client, "missionSnapshot")
    .mockResolvedValueOnce(snapshot("5", "running"))
    .mockResolvedValue(snapshot("6", "awaiting_input"));
  const activity = vi.spyOn(client, "missionActivity")
    .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
    .mockRejectedValueOnce(new Error("disconnected"))
    .mockResolvedValueOnce({ body_ref: second, next_offset: offset, complete: false })
    .mockResolvedValue({ body_ref: null, next_offset: offset, complete: false });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
  const status = () => ui.container.querySelector("[data-testid=detail-run-state]")?.textContent;
  const log = () => ui.container.querySelector("[data-testid=activity-log]")?.textContent;
  try {
    await flushAsync(4);
    expect(status()).toBe(t("missions.runState.running"));
    expect(log()).toBe("분석 중\n");
    expect(ui.container.textContent).toContain(t("missions.detail.activityError"));
    act(() => applyConnection("disconnected", 1));
    act(() => applyConnection("connected", 2));
    await flushAsync(4);
    expect(log()).toBe("분석 중\n승인 대기\n");
    expect(status()).toBe(t("missions.runState.awaitingInput"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.activityError"));
    expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes, offset]);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetMissionConnectionForTests();
    resetAllMissionState();
  }
});

it("재연결 전에 시작한 상태 조회가 늦게 끝나면 다시 읽되 완료된 로그는 재조회하지 않는다", async () => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  const client = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ state: "running", goal_ref: await uploadMockText(client, "목표") });
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const body = await uploadMockText(client, "작업 완료\n");
  const activity = vi.spyOn(client, "missionActivity")
    .mockResolvedValue({ body_ref: body, next_offset: body.bytes, complete: true });
  let fail!: (error: Error) => void;
  const read = vi.spyOn(client, "missionSnapshot")
    .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
    .mockResolvedValue({
      mission_id: mission.id, snapshot_id: "6", at_seq: "6", revision: "6",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission", value: { ...mission, revision: "6" } },
        { kind: "task", value: { ...task, state: "succeeded", active_run_id: null } },
        { kind: "run", value: { ...run, state: "succeeded" } },
      ],
    });
  const stop = startMissionSync(client);
  const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={task.id} />);
  try {
    await flushAsync(4);
    act(() => applyConnection("connected", 1));
    act(() => applyConnection("connected", 2));
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => fail(new Error("old connection")));
    await flushAsync(4);
    expect(read).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector("[data-testid=detail-run-state]")?.textContent).toBe(t("missions.runState.succeeded"));
    expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("작업 완료\n");
    expect(activity).toHaveBeenCalledTimes(1);
  } finally {
    ui.unmount();
    stop();
    client.dispose();
    resetMissionConnectionForTests();
    resetAllMissionState();
  }
});

it("같은 미션의 다른 실행을 열면 해당 활동 기록을 보고 돌아오면 이전 작업의 상세 탭을 유지한다", async () => {
  resetAllMissionState();
  const client = installMockClient();
  const mission = fakeMission({ state: "running" });
  const first = fakeTask(mission.id, "running");
  const second = fakeTask(mission.id, "running");
  const runs = [first, second].map(task => fakeRun(mission.id, task, "running"));
  seedStore({ missions: [mission], tasks: [first, second], runs });
  const body = await uploadMockText(client, "두 번째 작업 진행 중");
  const activity = vi.spyOn(client, "missionActivity")
    .mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: false })
    .mockResolvedValueOnce({ body_ref: body, next_offset: body.bytes, complete: false })
    .mockResolvedValue({ body_ref: null, next_offset: body.bytes, complete: false });
  const originalSync = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission: async () => {} });
  const view = (taskId: string) => <MissionAgentView missionId={mission.id} taskId={taskId} />;
  const ui = renderUi(view(first.id));
  try {
    await flushAsync();
    click(ui.container.querySelector("[data-testid=detail-tab-changes]"));
    ui.rerender(view(second.id));
    await flushAsync();
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: runs[1].id, after_offset: "0" }));
    expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("두 번째 작업 진행 중");
    expect(useMissionUiStore.getState().getUi(mission.id).detailTab).toBe("activity");

    ui.rerender(view(first.id));
    await flushAsync();
    expect(ui.container.querySelector("[data-testid=detail-tab-changes]")?.getAttribute("aria-selected")).toBe("true");
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: originalSync });
    resetAllMissionState();
  }
});
