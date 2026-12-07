import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t, useI18nStore } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { ModelReassignPicker, type ReassignAction } from "./ModelReassignPicker";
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

function openPicker(action: ReassignAction) {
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
    return <ModelReassignPicker mission={current} task={task} action={action} onClose={onClose} />;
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
    click(ui.container.querySelector("button")!);
    await flushAsync();
    expect(control.mock.calls.map(([params]) => params.binding_id)).toEqual([first.id]);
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
