/**
 * Lead의 필수 할 일 수정 계획이 채택되면(실패한 할 일이 대체됨) 그 Lead에 "수정 계획 진행 중"을
 * 더 보이지 않는다. 계획 결과를 내면 Lead는 바로 succeeded가 되므로, 적용 승인을 기다리는
 * 동안(실패한 할 일이 아직 failed)에는 계속 보인다.
 */

import { beforeEach, expect, it } from "vitest";
import { RequiredRepairNotice } from "./RequiredRepairNotice";
import { fakeMission, fakeRun, fakeTask, renderUi, resetAllMissionState, seedStore } from "./testSupport";
import { t } from "../../i18n";

beforeEach(resetAllMissionState);

function noticeLine(sourceState: "failed" | "superseded"): string | null {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, sourceState);
  const run = fakeRun(mission.id, failed, "failed");
  const repair = fakeTask(mission.id, "succeeded", { kind: "plan", role: "lead", repair_cycle: 1, failure_repair_run_ids: [run.id] });
  seedStore({ missions: [mission], tasks: [failed, repair], runs: [run] });
  const ui = renderUi(<RequiredRepairNotice mission={mission} task={repair} />);
  const line = ui.container.querySelector('[data-testid="required-repair-notice-line"]')?.textContent ?? null;
  ui.unmount();
  return line;
}

it("채택된 수정 계획의 Lead에는 진행 중 안내가 남지 않는다", () => {
  expect(noticeLine("superseded")).toBeNull();
});

it.each(["run", "task"])("원본 %s 기록이 없으면 완료된 Lead 계획을 진행 중으로 표시하지 않는다", missing => {
  const mission = fakeMission();
  const failed = fakeTask(mission.id, "failed");
  const run = fakeRun(mission.id, failed, "failed");
  const repair = fakeTask(mission.id, "succeeded", {
    kind: "plan", role: "lead", repair_cycle: 1, failure_repair_run_ids: [run.id],
  });
  seedStore({
    missions: [mission],
    tasks: missing === "task" ? [repair] : [failed, repair],
    runs: missing === "run" ? [] : [run],
  });
  const ui = renderUi(<RequiredRepairNotice mission={mission} task={repair} />);
  try {
    expect(ui.container.textContent).toBe("");
  } finally {
    ui.unmount();
  }
});

it("적용 승인을 기다리는 수정 계획의 Lead에는 계속 진행 중으로 보인다", () => {
  const limit = fakeMission().policy.max_repair_cycles;
  expect(noticeLine("failed")).toBe(t("missions.notice.requiredRepairWorking", { cycle: 1, limit }));
});
