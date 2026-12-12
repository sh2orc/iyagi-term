import { expect, it } from "vitest";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { heavyTasks } from "./heavyTasks";

const workload = (patch: Record<string, unknown>) => ({ workload_id: "w", state: "RUNNING", ...patch }) as unknown as WorkloadSummary;

it("이 호스트에서 실행 중인 터미널의 빌드·시험만 중복 없이 센다", () => {
  const workloads = [
    workload({ heavy_task: "cargo" }),
    workload({ heavy_task: "vitest" }),
    workload({ heavy_task: "cargo" }),
    workload({ heavy_task: null }),
    workload({}), // 구 데몬은 필드를 보내지 않는다.
    workload({ heavy_task: "tsc", state: "INTERRUPTED" }),
    workload({ heavy_task: "rustc", hostId: "build-box" }),
  ];
  expect(heavyTasks(workloads)).toEqual(["cargo", "vitest"]);
  expect(heavyTasks(workloads, "build-box")).toEqual(["rustc"]);
  expect(heavyTasks(workloads, "other")).toEqual([]);
  expect(heavyTasks([])).toEqual([]);
});
