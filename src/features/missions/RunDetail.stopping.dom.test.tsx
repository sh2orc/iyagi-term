import { act } from "react";
import { expect, it } from "vitest";
import { t } from "../../i18n";
import { RunDetail } from "./RunDetail";
import {
  fakeMission, fakeRun, fakeTask, installMockClient, renderUi, resetAllMissionState, seedStore,
} from "./testSupport";

it("실행 중단을 기다리는 동안 상세 제목과 실행 상태가 함께 중단 중으로 바뀐다", () => {
  resetAllMissionState();
  installMockClient();
  const mission = fakeMission();
  const task = fakeTask(mission.id, "running");
  const run = fakeRun(mission.id, task, "running");
  seedStore({ missions: [mission], tasks: [task], runs: [run] });
  const ui = renderUi(<RunDetail mission={mission} task={task} detailTab="activity" onDetailTabChange={() => {}} />);
  try {
    const status = () => ui.container.querySelector(".mission-task-state-label")?.textContent;
    expect(status()).toBe(t("missions.taskStatus.running"));
    act(() => seedStore({ runs: [{ ...run, state: "stopping" }] }));
    expect(ui.container.querySelector('[data-testid="detail-run-state"]')?.textContent).toBe(t("missions.runState.stopping"));
    expect(status()).toBe(t("missions.runState.stopping"));
  } finally {
    ui.unmount();
  }
});
