import { act, useState } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Binding } from "../../generated/Binding";
import type { Mission } from "../../generated/Mission";
import type { Task } from "../../generated/Task";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { BoardTaskActions, RunDetail } from "./RunDetail";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { useTaskSwitches } from "./taskSwitch";
import { click, compatibleBinding, fakeDecision, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  useTaskSwitches.setState({}, true);
  useWorkbenchStore.getState().setToast(null);
});

const current: Binding = { ...compatibleBinding(), id: "codex-now", label: "Codex", model_id: "gpt-now" };
const codex: Binding = { ...compatibleBinding(), id: "codex-next", revision: "2", label: "Codex", model_id: "gpt-next" };
const claude: Binding = { ...compatibleBinding(), id: "claude-next", revision: "3", label: "Claude", runtime: "claude", provider_id: "anthropic", model_id: "opus-next" };

type Surface = (props: { mission: Mission; task: Task }) => JSX.Element;
const Detail: Surface = props => <RunDetail {...props} detailTab="changes" onDetailTabChange={() => {}} />;
const Office: Surface = props => <RunDetail {...props} office detailTab="changes" onDetailTabChange={() => {}} />;
const Board: Surface = props => {
  const [picking, setPicking] = useState(false);
  return <BoardTaskActions {...props} pickerMode={picking ? "manual" : null} onPickerOpenChange={setPicking}
    onOpenLead={() => {}} onFocusTask={() => {}} />;
};

/** others: 지금 실행 중인 Codex 말고 이 작업에 허용된 연결. */
function open(runState: "running" | "awaiting_input" = "running", others: Binding[] | null = null, View = Detail) {
  const client = installMockClient({ resourceIntervalMs: 0 });
  const base = fakeMission();
  const mission = { ...base, policy: { ...base.policy, allowed_binding_ids: others ? [current, ...others].map(item => item.id) : [] } };
  const task = fakeTask(mission.id, "running", { attempt_count: 1, required: true, binding_id: others && current.id });
  const run = fakeRun(mission.id, task, runState, { binding_snapshot: others && current });
  if (others) vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, ...others] });
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const view = (current = task) => <View mission={mission} task={current} />;
  const ui = renderUi(view());
  const find = <T extends HTMLElement>(id: string) => ui.container.querySelector<T>(`[data-testid="${id}"]`);
  const end = (state: "cancelled" | "succeeded" | "ready") => {
    const ended = { ...task, state, active_run_id: null };
    act(() => seedStore({ tasks: [ended], runs: [{ ...run, state: state === "ready" ? "failed" : state, ended_at: "2026-09-13T01:05:00.000Z" }] }));
    return ended;
  };
  const finish = (state: "cancelled" | "succeeded" | "ready") => ui.rerender(view(end(state)));
  return { client, task, run, ui, view, find, end, finish, close: () => { ui.unmount(); client.dispose(); } };
}

it("실행 중에는 지시 입력창을 처음부터 보이고 단추는 커서를 옮긴 뒤 접는다", async () => {
  const { find, finish, close } = open();
  try {
    await flushAsync();
    const input = find<HTMLTextAreaElement>("task-composer-input")!;
    expect(input).not.toBeNull();
    expect(document.activeElement).not.toBe(input);
    click(find("instruct-toggle"));
    expect(document.activeElement).toBe(input);
    // 쓰는 중에 실행이 끝나 다시 대기해도 같은 입력창을 유지한다.
    finish("ready");
    expect(find("task-composer-input")).toBe(input);
    click(find("instruct-toggle"));
    expect(find("task-composer-input")).toBeNull();
  } finally { close(); }
});

it("답을 기다리는 실행에서는 지시 입력창을 저절로 열지 않는다", async () => {
  const { find, close } = open("awaiting_input");
  try {
    await flushAsync();
    expect(find("task-composer-input")).toBeNull();
  } finally { close(); }
});

it("CLI·모델 바꾸기는 실행을 멈춘 뒤 선택 창을 바로 연다", async () => {
  const { client, ui, find, finish, close } = open();
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never);
  try {
    await flushAsync();
    click(find("task-switch-model"));
    const confirm = find("task-cancel-confirm")!;
    expect(confirm.textContent).toContain(t("missions.cliSwitch.next"));
    expect(control).not.toHaveBeenCalled();
    click(confirm.querySelector("button.danger"));
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.action)).toEqual(["cancel"]);
    expect(find("reassign-picker")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.cliSwitch.next"));
    finish("cancelled");
    expect(find("reassign-picker")).not.toBeNull();
    expect(document.activeElement).toBe(find("reassign-picker"));
  } finally { close(); }
});

it.each(["실패", "완료"])("중단이 %s로 끝나면 선택 창을 열지 않는다", async outcome => {
  const { client, ui, find, finish, close } = open();
  const control = vi.spyOn(client, "missionTaskControl");
  if (outcome === "실패") control.mockRejectedValue(new Error("offline"));
  else control.mockResolvedValue({ event_seq: "1" } as never);
  try {
    await flushAsync();
    click(find("task-switch-model"));
    click(find("task-cancel-confirm")!.querySelector("button.danger"));
    await flushAsync();
    expect(control).toHaveBeenCalled();
    finish(outcome === "실패" ? "cancelled" : "succeeded");
    expect(find("reassign-picker")).toBeNull();
    expect(ui.container.textContent).not.toContain(t("missions.cliSwitch.next"));
  } finally { close(); }
});

/** 확인 창에서 이어서 쓸 연결을 고르고 중단한다. */
async function switchTo(id: string, find: ReturnType<typeof open>["find"]) {
  await flushAsync();
  click(find("task-switch-model"));
  await flushAsync();
  setValue(find<HTMLSelectElement>("switch-target")!, id);
  click(find("task-cancel-confirm")!.querySelector("button.danger"));
  await flushAsync();
}

it("멈추기 전에 고른 CLI로 화면을 떠나 있어도 이어서 시작한다", async () => {
  const { client, task, run, ui, find, end } = open("running", [codex, { ...claude, id: "off", enabled: false }, claude]);
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never);
  try {
    await flushAsync();
    click(find("task-switch-model"));
    await flushAsync();
    const select = find<HTMLSelectElement>("switch-target")!;
    const confirm = find("task-cancel-confirm")!;
    // 꺼 둔 연결과 지금 쓰는 연결은 빼고, 다른 CLI를 먼저 보인다. 고르기 전에는 멈춘 뒤에 고르는 그대로다.
    expect([...select.options].map(option => option.value)).toEqual(["", claude.id, codex.id]);
    expect(confirm.textContent).toContain(t("missions.cliSwitch.next"));
    expect(confirm.textContent).toContain(t("missions.cliSwitch.fresh"));
    expect(confirm.textContent).toContain(t("missions.detail.requiredCancelled"));
    setValue(select, claude.id);
    expect(confirm.textContent).toContain(t("missions.cliSwitch.restart", { model: "Claude Code · opus-next" }));
    expect(confirm.textContent).not.toContain(t("missions.cliSwitch.next"));
    expect(confirm.textContent).not.toContain(t("missions.detail.requiredCancelled"));
    click(confirm.querySelector("button.danger"));
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.action)).toEqual(["cancel"]);
    expect(find("switch-planned")?.textContent).toContain("opus-next");
    ui.unmount();
    // 데몬은 할 일을 먼저 취소로 바꾸고 실행은 끝날 때까지 멈추는 중으로 둔다.
    act(() => seedStore({ tasks: [{ ...task, state: "cancelled", active_run_id: null }], runs: [{ ...run, state: "stopping" }] }));
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    end("cancelled");
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(2);
    expect(control.mock.calls[1][0]).toMatchObject({ action: "retry", task_id: task.id, binding_id: claude.id, expected_binding_revision: "3" });
    expect(useTaskSwitches.getState()).toEqual({});
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally { client.dispose(); }
});

it.each(["세션 확인을 거절당하면", "멈추는 동안 연결이 바뀌면"])("%s 이유를 알리고 전에 쓰던 연결로 시작하지 않는다", async cause => {
  const { client, ui, view, find, end } = open("running", [codex]);
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never);
  const changed = cause === "멈추는 동안 연결이 바뀌면";
  if (!changed) vi.spyOn(client, "bindingProbe").mockRejectedValue(
    new RpcClientError("MODEL_UNAVAILABLE", "model rejected", false, { reason_code: "codex_model" }));
  try {
    await switchTo(codex.id, find);
    if (changed) vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [current, { ...codex, revision: "9", model_id: "gpt-other" }] });
    ui.unmount();
    const ended = end("cancelled");
    await flushAsync();
    expect(useWorkbenchStore.getState().toast).toBe(t("missions.cliSwitch.failed", { task: ended.title, model: "Codex · gpt-next" }));
    // 할 일로 돌아오면 이유와 다시 고르는 단추가 남아 있다.
    const back = renderUi(view(ended));
    try {
      await flushAsync();
      const notice = back.container.querySelector('[data-testid="mission-error"]')!;
      expect(notice.textContent).toContain(t("missions.cliSwitch.action"));
      expect(notice.querySelector('[data-action="retry"]')).toBeNull();
      expect(back.container.querySelector<HTMLButtonElement>('[data-testid="task-reassign"]')?.disabled).toBe(false);
      expect(useTaskSwitches.getState()).toEqual({});
      expect(control.mock.calls.map(([request]) => request.action)).toEqual(["cancel"]);
    } finally { back.unmount(); }
  } finally { client.dispose(); }
});

it.each(["그만두기", "중단 실패", "먼저 완료", "다른 시도"])("%s 뒤에는 고른 CLI로 다시 시작하지 않는다", async outcome => {
  const { client, task, run, find, finish, close } = open("running", [claude]);
  const control = vi.spyOn(client, "missionTaskControl");
  if (outcome === "중단 실패") control.mockRejectedValue(new Error("offline"));
  else control.mockResolvedValue({ event_seq: "1" } as never);
  try {
    await switchTo(claude.id, find);
    if (outcome === "그만두기") click(find("switch-planned")!.querySelector("button"));
    expect(!!find("switch-planned")).toBe(outcome === "먼저 완료" || outcome === "다른 시도");
    if (outcome === "다른 시도") act(() => seedStore({ tasks: [{ ...task, attempt_count: 2, state: "cancelled", active_run_id: null }],
      runs: [{ ...run, attempt: 2, state: "cancelled", ended_at: "2026-09-13T01:05:00.000Z" }] }));
    else finish(outcome === "먼저 완료" ? "succeeded" : "cancelled");
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.action)).toEqual(["cancel"]);
    expect(useTaskSwitches.getState()).toEqual({});
    expect(useWorkbenchStore.getState().toast).toBeNull();
  } finally { close(); }
});

it.each([["고른 CLI로 시작한다", claude.id], ["고르는 창을 연다", ""]])("중단 응답보다 실행이 먼저 끝나도 %s", async (_, picked) => {
  const { client, find, finish, close } = open("running", [claude]);
  let reply = () => {};
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never)
    .mockImplementationOnce(() => new Promise(resolve => { reply = () => resolve({ event_seq: "1" } as never); }));
  try {
    await switchTo(picked, find);
    finish("cancelled");
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
    reply();
    await flushAsync();
    expect(control.mock.calls.map(([request]) => request.binding_id)).toEqual(picked ? [null, picked] : [null]);
    expect(!!find("reassign-picker")).toBe(!picked);
  } finally { close(); }
});

it.each(["멈추는 동안", "중단을 요청하는 동안"])("%s 연결이 끊기면 다시 시작했는지 모른다고 알린다", async when => {
  const { client, task, find, finish, close } = open("running", [claude]);
  let drop = () => {};
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never);
  if (when === "중단을 요청하는 동안") control.mockImplementationOnce(() => new Promise((_, reject) => { drop = () => reject(new Error("closed")); }));
  try {
    await switchTo(claude.id, find);
    act(() => applyConnection("disconnected", null));
    drop();
    await flushAsync();
    expect(useWorkbenchStore.getState().toast).toBe(t("missions.cliSwitch.lost", { task: task.title, model: "Claude Code · opus-next" }));
    act(() => applyConnection("connected", null));
    finish("cancelled");
    await flushAsync();
    expect(control).toHaveBeenCalledTimes(1);
  } finally { close(); }
});

it("바꿀 모델이 없으면 멈추기 전에 알린다", async () => {
  const { find, close } = open("running", []);
  try {
    await flushAsync();
    click(find("task-switch-model"));
    await flushAsync();
    expect(find("switch-target")).toBeNull();
    expect(find("switch-none")?.textContent).toContain(t("missions.cliSwitch.none"));
  } finally { close(); }
});

it.each([["팀 관제", Board], ["AI 오피스", Office]] as const)("%s에서도 실행 중인 할 일의 CLI를 한 번에 바꾼다", async (_, View) => {
  for (const picked of [claude.id, ""]) {
    const { client, find, finish, close } = open("running", [claude], View);
    const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({ event_seq: "1" } as never);
    try {
      await switchTo(picked, find);
      finish("cancelled");
      await flushAsync();
      expect(control.mock.calls.map(([request]) => request.binding_id)).toEqual(picked ? [null, picked] : [null]);
      expect(!!find("reassign-picker")).toBe(!picked);
    } finally { close(); }
  }
});

it("결과를 모른 채 끝난 실행에서 새 시도를 고르는 결정을 바로 연다", () => {
  installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown_ended", attempt_count: 1 });
  const run = fakeRun(mission.id, task, "unknown");
  task.active_run_id = null;
  run.reconciliation_ref = run.context_ref;
  const stop = { id: "stop_reconciled_mission", label: "Stop mission" };
  const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id],
    options: [{ id: "retry_reconciled_task", label: "Retry" }, stop] });
  seedStore({ missions: [mission], tasks: [task], runs: [run], decisions: [decision] });
  const onOpenQuestion = vi.fn();
  const view = (open?: (id: string) => void) => <RunDetail mission={mission} task={task} onOpenQuestion={open}
    detailTab="activity" onDetailTabChange={() => {}} />;
  const ui = renderUi(view(onOpenQuestion));
  const button = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=recovery-notice] button");
  try {
    expect(button()?.textContent).toBe(t("missions.board.recoveryOptions"));
    click(button());
    expect(onOpenQuestion).toHaveBeenCalledWith(decision.id);
    // 결정을 열 수 없는 화면이나 답한 뒤에는 단추를 남기지 않는다.
    ui.rerender(view());
    expect(button()).toBeNull();
    ui.rerender(view(onOpenQuestion));
    act(() => seedStore({ decisions: [{ ...decision, state: "answered" }] }));
    expect(button()).toBeNull();
  } finally { ui.unmount(); }
});
