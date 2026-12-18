import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { workloadHostId } from "../../store/workloadMemory";

// 스토어는 작업 변경 시 배열을 교체한다. 같은 목록을 보는 표시줄과 대기열은 집계를 공유한다.
const tasksBySnapshot = new WeakMap<readonly WorkloadSummary[], Map<string, Set<string>>>();

/** 이 호스트의 셸에서 지금 도는 빌드·시험 도구 이름(중복 없이, 먼저 시작한 터미널부터). */
export function heavyTasks(workloads: readonly WorkloadSummary[], hostId = "local"): string[] {
  let byHost = tasksBySnapshot.get(workloads);
  if (!byHost) {
    byHost = new Map<string, Set<string>>();
    for (const workload of workloads) {
      if (workload.state !== "RUNNING" || !workload.heavy_task) continue;
      const host = workloadHostId(workload);
      let tasks = byHost.get(host);
      if (!tasks) {
        tasks = new Set<string>();
        byHost.set(host, tasks);
      }
      tasks.add(workload.heavy_task);
    }
    tasksBySnapshot.set(workloads, byHost);
  }
  const tasks = byHost.get(hostId);
  return tasks ? [...tasks] : [];
}
