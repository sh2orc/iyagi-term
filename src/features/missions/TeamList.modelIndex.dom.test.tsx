import { act } from "react";
import { expect, it, vi } from "vitest";
import { TeamList, TEAM_LIST_PAGE } from "./TeamList";
import { useMissionStore } from "./store";
import { fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

it("동기화 알림만으로 전체 작업의 모델을 다시 읽지 않고 새 실행 데이터는 반영한다", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resetAllMissionState();
  const mission = fakeMission();
  const tasks = Array.from({ length: 300 }, (_, ordinal) => fakeTask(mission.id, "succeeded", { ordinal }));
  let reads = 0;
  const runs = tasks.map(task => ({
    ...fakeRun(mission.id, task, "succeeded"),
    get observed_model() { reads++; return "original-model"; },
  }));
  seedStore({ missions: [mission], tasks, runs });
  useMissionStore.setState({ sync: { [mission.id]: {
    atSeq: "1", revision: "1", loading: false, error: null, dirty: false, hintSeq: null,
  } } });
  const view = renderUi(
    <TeamList missionId={mission.id} selectedTaskId={null} filter="all" search=""
      onSelectTask={vi.fn()} onFilterChange={vi.fn()} onSearchChange={vi.fn()} />,
  );
  try {
    const models = () => view.container.querySelectorAll(".mission-task-model");
    expect(models()).toHaveLength(TEAM_LIST_PAGE);
    expect(models()[0].textContent).toBe("original-model");
    reads = 0;
    act(() => {
      for (let seq = 2; seq <= 11; seq++) useMissionStore.getState().applyEventHint(mission.id, String(seq));
    });
    expect(useMissionStore.getState().sync[mission.id].hintSeq).toBe("11");
    expect(reads).toBe(0);
    act(() => seedStore({ runs: [{ ...runs[0], observed_model: "updated-model" }] }));
    expect(models()[0].textContent).toBe("updated-model");
  } finally {
    view.unmount();
    resetAllMissionState();
    vi.unstubAllGlobals();
  }
});
