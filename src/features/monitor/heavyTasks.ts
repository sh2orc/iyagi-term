import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { workloadHostId } from "../../store/workloadMemory";

/** 이 호스트의 셸에서 지금 도는 빌드·시험 도구 이름(중복 없이, 먼저 시작한 터미널부터). */
export function heavyTasks(workloads: readonly WorkloadSummary[], hostId = "local"): string[] {
  return [
    ...new Set(
      workloads.flatMap((workload) =>
        workload.state === "RUNNING" && workload.heavy_task && workloadHostId(workload) === hostId ? [workload.heavy_task] : [],
      ),
    ),
  ];
}
