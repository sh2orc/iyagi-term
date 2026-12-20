import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { ModelReassignPicker, type ReassignAction } from "./ModelReassignPicker";
import { RunDetail } from "./RunDetail";
import { useMissionStore } from "./store";
import {
  click, compatibleBinding, fakeMission, fakeTask, flushAsync, installMockClient,
  renderUi, resetAllMissionState, seedStore,
} from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

function openPicker(action: ReassignAction, office = false) {
  const client = installMockClient();
  const first = { ...compatibleBinding(), label: "First" };
  const second = { ...compatibleBinding(), label: "Second" };
  const disabled = { ...compatibleBinding(), label: "Disabled", enabled: false };
  client.bindingList = vi.fn(async () => ({ bindings: [first, second, disabled] }));
  const mission = fakeMission({ revision: "5" });
  mission.policy.allowed_binding_ids = [first.id];
  const task = fakeTask(mission.id, "failed", { active_run_id: null });
  seedStore({ missions: [mission], tasks: [task] });
  const onClose = vi.fn();
  function Picker() {
    const current = useMissionStore((state) => state.missions[mission.id]);
    return <ModelReassignPicker office={office} mission={current} task={task} action={action} onClose={onClose} />;
  }
  const ui = renderUi(<Picker />);
  function updatePolicy() {
    seedStore({ missions: [{
      ...mission, revision: "6",
      policy: { ...mission.policy, allowed_binding_ids: [second.id, disabled.id] },
    }] });
  }
  return { client, first, second, mission, ui, onClose, updatePolicy };
}

it("모델 선택지에서 Escape로 재배정을 취소하면 선택기를 연 버튼으로 초점이 돌아간다", async () => {
  const opener = document.body.appendChild(document.createElement("button"));
  opener.focus();
  const { ui, client, onClose } = openPicker("reassign");
  const control = vi.spyOn(client, "missionTaskControl");
  try {
    await flushAsync();
    const choice = ui.container.querySelector("button")!;
    choice.focus();
    const escape = (isComposing: boolean) => new KeyboardEvent("keydown", {
      key: "Escape", bubbles: true, cancelable: true, isComposing,
    });
    act(() => { choice.dispatchEvent(escape(true)); });
    expect(onClose).not.toHaveBeenCalled();
    const event = escape(false);
    act(() => { choice.dispatchEvent(event); });
    expect(onClose).toHaveBeenCalledOnce();
    expect(event.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(opener);
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
    opener.remove();
  }
});

it.each(["ko", "en"] as const)("%s 재연결 후 목록을 다시 읽고 허용된 모델이 없는 경우를 안내한다", async language => {
  useI18nStore.setState({ language });
  const mission = fakeMission();
  const task = fakeTask(mission.id, "failed");
  const onClose = vi.fn();
  const ui = renderUi(<ModelReassignPicker mission={mission} task={task} action="retry" onClose={onClose} />);
  try {
    expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.detail.reassignLoadFailed"));
    expect(ui.container.textContent).toContain(t("missions.sync.noClient"));
    expect(ui.container.textContent).not.toContain(t("missions.detail.reassignEmpty"));

    const client = installMockClient();
    const list = vi.spyOn(client, "bindingList");
    let finish!: (result: Awaited<ReturnType<typeof client.bindingList>>) => void;
    list.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const control = vi.spyOn(client, "missionTaskControl");
    click(ui.container.querySelector('[data-action="retry"]')!);
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.reassignLoading"));
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    const cancel = ui.container.querySelector("button")!;
    cancel.focus();
    await act(async () => { finish({ bindings: [compatibleBinding()] }); });
    expect(ui.container.querySelector('[role="status"]')?.textContent).toBe(t("missions.detail.reassignEmpty"));
    expect(document.activeElement).toBe(cancel);
    expect(list).toHaveBeenCalledTimes(1);
    expect(control).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

it("실행 상세의 모델 재배정 버튼은 선택기의 펼침 상태를 알리고 Escape 후 닫힘 상태로 돌아온다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ state: "paused" });
  const task = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const binding = compatibleBinding();
  mission.policy.allowed_binding_ids = [binding.id];
  seedStore({ missions: [mission], tasks: [task] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />);
  try {
    const trigger = ui.container.querySelector<HTMLButtonElement>("[data-testid=task-reassign]")!;
    trigger.focus();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    click(trigger);
    await flushAsync();
    const picker = ui.container.querySelector<HTMLElement>("[data-testid=reassign-picker]")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.getElementById(trigger.getAttribute("aria-controls")!)).toBe(picker);
    const choice = picker.querySelector("button")!;
    choice.focus();
    act(() => { choice.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(trigger.hasAttribute("aria-controls")).toBe(false);
  } finally {
    ui.unmount();
  }
});

it("이전 할 일의 모델 배정이 늦게 끝나도 현재 할 일의 선택기와 초점을 유지한다", async () => {
  const client = installMockClient();
  const mission = fakeMission({ state: "paused" });
  const first = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const second = fakeTask(mission.id, "ready", { attempt_count: 0 });
  const binding = compatibleBinding();
  mission.policy.allowed_binding_ids = [binding.id];
  seedStore({ missions: [mission], tasks: [first, second] });
  vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [binding] });
  let finish!: () => void;
  const pending = new Promise<void>(resolve => { finish = resolve; });
  const control = vi.spyOn(client, "missionTaskControl").mockImplementation(async params => {
    if (params.task_id === first.id) await pending;
    return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [params.task_id] };
  });
  const detail = (task: typeof first) =>
    <RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => undefined} />;
  const ui = renderUi(detail(first));
  const open = async () => {
    click(ui.container.querySelector("[data-testid=task-reassign]"));
    await flushAsync();
    return ui.container.querySelector<HTMLButtonElement>("[data-testid=reassign-picker] button")!;
  };
  try {
    click(await open());
    expect(control).toHaveBeenCalledTimes(1);
    ui.rerender(detail(second));
    const choice = await open();
    choice.focus();
    await act(async () => finish());
    expect(choice.isConnected).toBe(true);
    expect(document.activeElement).toBe(choice);
    expect(control).toHaveBeenCalledTimes(1);

    click(choice);
    await flushAsync();
    expect(control.mock.calls.map(([p]) => [p.task_id, p.action, p.binding_id])).toEqual([
      [first.id, "reassign", binding.id], [second.id, "reassign", binding.id],
    ]);
    expect(ui.container.querySelector("[data-testid=reassign-picker]")).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("오피스에서 선택한 모델이 정책에서 제외됐다가 다시 허용되면 새로 선택해야 확정할 수 있다", async () => {
  const { client, mission, ui, updatePolicy } = openPicker("reassign", true);
  const control = vi.spyOn(client, "missionTaskControl");
  const confirm = () => ui.container.querySelector("button.primary");
  const choice = () => ui.container.querySelector("button[aria-pressed]")!;
  try {
    await flushAsync();
    click(choice());
    expect(confirm()?.textContent).toContain("First");
    act(updatePolicy);
    expect(choice().textContent).toContain("Second");
    expect(confirm()).toBeNull();
    act(() => seedStore({ missions: [{ ...mission, revision: "7" }] }));
    expect(choice().textContent).toContain("First");
    expect(choice().getAttribute("aria-pressed")).toBe("false");
    expect(confirm()).toBeNull();
    click(choice());
    expect(confirm()?.textContent).toContain("First");
    expect(control).not.toHaveBeenCalled();
  } finally {
    ui.unmount();
  }
});

it("열린 선택기에 새로 허용된 모델을 즉시 표시하고 최신 리비전으로 재배정한다", async () => {
  const { client, second, mission, ui, onClose, updatePolicy } = openPicker("reassign");
  const control = vi.spyOn(client, "missionTaskControl").mockResolvedValue({
    mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [],
  });
  try {
    await flushAsync();
    expect(ui.container.querySelector("button")?.textContent).toContain("First");
    act(updatePolicy);
    const pick = ui.container.querySelector("button")!;
    expect(pick.textContent).toContain("Second");
    expect(ui.container.textContent).not.toContain("First");
    expect(ui.container.textContent).not.toContain("Disabled");
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    click(pick);
    await flushAsync();
    expect(control).toHaveBeenCalledWith(expect.objectContaining({
      action: "reassign", binding_id: second.id, expected_revision: "6",
    }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
  }
});

it("충돌 후 허용 목록에서 빠진 모델로 재시도하지 않고 새 모델을 고를 수 있다", async () => {
  const { client, first, second, mission, ui, onClose, updatePolicy } = openPicker("retry");
  const previousSync = useMissionStore.getState().syncMission;
  useMissionStore.setState({ syncMission: async () => updatePolicy() });
  const control = vi.spyOn(client, "missionTaskControl")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "policy changed"))
    .mockResolvedValue({ mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [] });
  try {
    await flushAsync();
    const original = ui.container.querySelector("button")!;
    original.focus();
    click(original);
    await flushAsync();
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id]);
    expect(original.isConnected).toBe(false);
    expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=reassign-picker]"));
    expect(ui.container.querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.stale"));
    expect(onClose).not.toHaveBeenCalled();
    const pick = ui.container.querySelector("button")!;
    expect(pick.textContent).toContain("Second");
    click(pick);
    await flushAsync();
    expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
      action: "retry", binding_id: second.id, expected_revision: "6",
    }));
    expect(onClose).toHaveBeenCalledOnce();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: previousSync });
  }
});
