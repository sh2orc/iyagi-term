/**
 * 선택한 할 일(자동 선택·결정·대화 링크)이 첫 12행 밖이어도 목록에 보이고 선택 표시가 붙는다.
 * 예전에는 "더 보기" 뒤에 숨어 상세만 열리고 목록에는 선택된 행이 없었다.
 */

import { beforeEach, expect, it } from "vitest";
import { TeamList } from "./TeamList";
import { fakeMission, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(resetAllMissionState);

it("첫 쪽 밖의 선택한 할 일까지 펼쳐 보이고, 위쪽 행을 골라도 다시 접지 않는다", () => {
  const mission = fakeMission();
  const tasks = Array.from({ length: 15 }, () => fakeTask(mission.id, "planned"));
  seedStore({ missions: [mission], tasks });
  const list = (selectedTaskId: string | null) => (
    <TeamList
      missionId={mission.id}
      selectedTaskId={selectedTaskId}
      filter="all"
      search=""
      onSelectTask={() => undefined}
      onFilterChange={() => undefined}
      onSearchChange={() => undefined}
    />
  );
  const rows = () => ui.container.querySelectorAll("[data-testid='team-row']");
  const ui = renderUi(list(tasks[13].id));

  expect(rows().length).toBe(14);
  expect(ui.container.querySelector("[aria-current='true']")?.getAttribute("data-task-id")).toBe(tasks[13].id);
  expect(ui.container.querySelector("[data-testid='team-more']")).not.toBeNull();

  ui.rerender(list(tasks[2].id));
  expect(rows().length).toBe(14);
  ui.unmount();
});
