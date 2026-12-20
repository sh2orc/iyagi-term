import { expect, it } from "vitest";
import { taskRunsInPhase } from "./executionKind";
import { fakeMission, fakeTask } from "./testSupport";

it("이전 시도 횟수와 관계없이 현재 작업 단계에 맞는 계획만 실행할 수 있다", () => {
  const mission = fakeMission({ phase: "planning" });
  const task = fakeTask(mission.id, "failed", { kind: "plan", attempt_count: 12 });
  expect(taskRunsInPhase(task, mission)).toBe(true);
  expect(taskRunsInPhase(task, { ...mission, phase: "validating" })).toBe(false);
});
