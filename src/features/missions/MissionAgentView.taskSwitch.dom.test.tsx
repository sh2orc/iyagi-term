import { act } from "react";
import { expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { MissionAgentView } from "./MissionAgentView";
import { useMissionStore } from "./store";
import { fakeMission, fakeTask, flushAsync, renderUi, resetAllMissionState, seedStore } from "./testSupport";

vi.mock("./RunDetail", async () => {
  const { createElement } = await import("react");
  return { RunDetail: (props: { task: { id: string } }) => createElement("div", { "data-testid": "run-detail" }, props.task.id) };
});

it("waits for a fresh sync before declaring another task in the same mission missing", async () => {
  const originalSync = useMissionStore.getState().syncMission;
  resetAllMissionState();
  const mission = fakeMission();
  const first = fakeTask(mission.id, "running");
  const next = fakeTask(mission.id, "running");
  seedStore({ missions: [mission], tasks: [first] });
  useMissionStore.setState({ sync: { [mission.id]: {
    atSeq: "5", revision: "5", loading: false, error: null, dirty: false, hintSeq: null,
  } } });
  let finish!: () => void;
  const sync = vi.fn()
    .mockResolvedValueOnce(undefined)
    .mockImplementationOnce(() => new Promise<void>((resolve) => { finish = resolve; }));
  useMissionStore.setState({ syncMission: sync });
  const ui = renderUi(<MissionAgentView missionId={mission.id} taskId={first.id} />);
  try {
    await flushAsync(1);
    expect(ui.container.querySelector("[data-testid=run-detail]")?.textContent).toBe(first.id);

    ui.rerender(<MissionAgentView missionId={mission.id} taskId={next.id} />);
    expect(sync).toHaveBeenCalledTimes(2);
    expect(ui.container.querySelector("[data-testid=mission-not-found]")).toBeNull();
    expect(ui.container.textContent).toContain(t("missions.sync.loading"));

    act(() => { seedStore({ tasks: [next] }); finish(); });
    await flushAsync(1);
    expect(ui.container.querySelector("[data-testid=run-detail]")?.textContent).toBe(next.id);
  } finally {
    ui.unmount();
    useMissionStore.setState({ syncMission: originalSync });
  }
});
