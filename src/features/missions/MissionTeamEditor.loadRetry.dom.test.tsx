import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MissionTeamEditor } from "./MissionTeamEditor";
import {
  click, compatibleBinding, fakeMission, flushAsync, installMockClient, renderUi,
  resetAllMissionState, seedStore,
} from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
});
afterEach(() => vi.unstubAllGlobals());

it("retries a failed model list without presenting it as an empty list", async () => {
  const client = installMockClient();
  const model = compatibleBinding();
  const mission = fakeMission();
  mission.role_bindings = [
    { role: "lead", primary_binding_id: model.id, fallback_binding_ids: [] },
    { role: "builder", primary_binding_id: model.id, fallback_binding_ids: [] },
  ];
  seedStore({ missions: [mission] });
  let finish!: (result: { bindings: typeof model[] }) => void;
  client.bindingList = vi.fn()
    .mockRejectedValueOnce(new Error("network unavailable"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
    expect(ui.container.querySelector('[data-testid="team-pick-lead"]')).toBeNull();
    expect(ui.container.querySelector<HTMLButtonElement>('[data-testid="team-save"]')!.disabled).toBe(true);
    click(ui.container.querySelector('[data-action="retry"]')!);
    expect(client.bindingList).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    await flushAsync();
    finish({ bindings: [model] });
    await flushAsync();
    expect(ui.container.querySelector<HTMLSelectElement>('[data-testid="team-pick-lead"]')?.value).toBe(model.id);
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
  } finally {
    ui.unmount();
  }
});

it("can load the team after the daemon client becomes available", async () => {
  const mission = fakeMission();
  const ui = renderUi(<MissionTeamEditor mission={mission} />);
  try {
    await flushAsync();
    expect(ui.container.querySelector('[role="alert"]')).not.toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).toBeNull();
    const client = installMockClient();
    client.bindingList = vi.fn(async () => ({ bindings: [] }));
    click(ui.container.querySelector('[data-action="retry"]')!);
    await flushAsync();
    expect(client.bindingList).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector('[role="alert"]')).toBeNull();
    expect(ui.container.querySelector('[data-testid="team-no-bindings"]')).not.toBeNull();
  } finally {
    ui.unmount();
  }
});
