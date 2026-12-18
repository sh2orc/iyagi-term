import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { RpcClientError } from "../daemon/client";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { useMissionStore } from "./store";
import { click, fakeMission, flushAsync, installMockClient, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

it("한도 저장 충돌을 동기화하는 동안 연결이 바뀌면 이전 연결로 재전송하지 않고 편집값을 유지한다", async () => {
  resetAllMissionState();
  const first = installMockClient({ resourceIntervalMs: 0 });
  const mission = fakeMission({ revision: "5" });
  seedStore({ missions: [mission] });
  const result = { mission_id: mission.id, revision: "9", event_seq: "9", entity_ids: [] };
  const oldSave = vi.spyOn(first, "missionPolicyUpdate")
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "moved"))
    .mockResolvedValue(result);
  const original = useMissionStore.getState().syncMission;
  let next: ReturnType<typeof installMockClient> | undefined;
  useMissionStore.setState({ syncMission: async () => {
    next = installMockClient({ resourceIntervalMs: 0 });
    useMissionStore.setState({ missions: { [mission.id]: { ...mission, revision: "8" } } });
  } });
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  try {
    const cost = ui.container.querySelector<HTMLInputElement>("[data-testid=limits-cost]")!;
    const save = ui.container.querySelector<HTMLButtonElement>("[data-testid=limits-save]")!;
    setValue(cost, "3.25");
    click(save);
    await flushAsync();
    expect(oldSave).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[role=alert]")?.textContent).toContain(t("missions.error.stale"));
    expect(cost.value).toBe("3.25");
    expect(save.disabled).toBe(false);
    const newSave = vi.spyOn(next!, "missionPolicyUpdate").mockResolvedValue(result);
    click(save);
    await flushAsync();
    expect(newSave).toHaveBeenCalledTimes(1);
    expect(newSave.mock.calls[0][0]).toMatchObject({
      expected_revision: "8", policy: { max_cost_usd_micros: "3250000" },
    });
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=limits-saved]")).not.toBeNull();
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: original });
    first.dispose();
    next?.dispose();
    resetAllMissionState();
  }
});
