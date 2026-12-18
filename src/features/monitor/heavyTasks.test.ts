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

it("작업 500건을 호스트별로 20번 조회해도 목록마다 한 번만 읽고 새 목록은 즉시 반영한다", () => {
  let reads = 0;
  const workloads = Array.from({ length: 500 }, (_, index) => ({
    workload_id: String(index),
    get state() { reads++; return "RUNNING"; },
    hostId: index % 2 ? "build-box" : "local",
    heavy_task: index === 0 ? "cargo" : index === 1 ? "vitest" : null,
  } as unknown as WorkloadSummary));
  for (let i = 0; i < 10; i++) {
    expect(heavyTasks(workloads)).toEqual(["cargo"]);
    expect(heavyTasks(workloads, "build-box")).toEqual(["vitest"]);
  }
  expect(reads).toBe(500);
  const updated = [workload({ heavy_task: null }), ...workloads.slice(1)];
  expect(heavyTasks(updated)).toEqual([]);
  expect(heavyTasks(updated, "build-box")).toEqual(["vitest"]);
});
