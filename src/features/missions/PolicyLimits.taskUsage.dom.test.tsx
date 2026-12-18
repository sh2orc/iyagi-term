import { act } from "react";
import { beforeEach, expect, it } from "vitest";
import { t } from "../../i18n";
import { PolicyLimitsEditor } from "./CostPolicyEditor";
import { fakeMission, fakeTask, renderUi, resetAllMissionState, seedStore, setValue } from "./testSupport";

beforeEach(resetAllMissionState);

it("한도 입력 중에는 할 일을 다시 집계하지 않고 할 일이 바뀌면 두 최댓값을 갱신한다", () => {
  const mission = fakeMission();
  let reads = 0;
  const tasks = Array.from({ length: 256 }, () => ({
    ...fakeTask(mission.id, "succeeded"),
    get repair_cycle() { reads++; return 1; },
    get attempt_count() { reads++; return 2; },
  }));
  const other = fakeTask("other", "failed", { repair_cycle: 8, attempt_count: 9 });
  seedStore({ missions: [mission], tasks: [...tasks, other] });
  const ui = renderUi(<PolicyLimitsEditor mission={mission} />);
  const usage = (field: string) =>
    ui.container.querySelector(`[data-testid="limits-row-${field}"] .mission-limits-usage`)?.textContent;
  const checkUsage = (repair: number, attempts: number) => {
    expect(usage("repair")).toBe(t("missions.limits.usage", { used: repair, limit: mission.policy.max_repair_cycles }));
    expect(usage("attempts")).toBe(t("missions.limits.usage", { used: attempts, limit: mission.policy.max_attempts_per_task }));
  };
  try {
    checkUsage(1, 2);
    const input = ui.container.querySelector<HTMLInputElement>('[data-testid="limits-starts"]')!;
    reads = 0;
    for (const value of ["12", "123", "12", "128"]) setValue(input, value);
    expect(input.value).toBe("128");
    expect(reads).toBe(0);
    act(() => seedStore({ tasks: [{ ...tasks[0], repair_cycle: 3, attempt_count: 4 }] }));
    checkUsage(3, 4);
    expect(input.value).toBe("128");
  } finally {
    ui.unmount();
  }
});
