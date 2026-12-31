import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { workloadHostId } from "../../store/workloadMemory";
import { isFinishedWorkload } from "../../store/workloadState";

const key = (workload: WorkloadSummary) => JSON.stringify([workloadHostId(workload), workload.workload_id]);

/**
 * 화면이 뜰 때 데몬에 있었지만 아직 뜨지 않은 일반 셸(QUEUED·STARTING)과, 복원이 그 셸에 내준 자리.
 *
 * 새 터미널의 실행 요청을 보낸 뒤 응답 전에 새로고침하면 그 자리는 저장되지 않는다(세션을 받기 전이다). 실행은
 * 데몬에 남는다. 복원은 이미 뜬 자리 없는 세션만 새 탭에 붙였으므로, 그때 뜨는 중이던 셸은 창 없이 남았고(빈
 * 화면이면 앱이 첫 터미널을 하나 더 연다) STARTING은 준비 전 세션에 붙으려다 거절당해 실패한 창이 됐다. 복원이
 * 그 셸에 "시작 중" 자리를 먼저 주고, 떴다는 통지에 붙인다.
 *
 * shortcut: 스냅샷에 아직 없던 실행(요청이 데몬에 등록되기 전에 화면이 떴다)은 이 화면이 방금 연 터미널이나 다른
 * 기기가 연 터미널과 구별할 근거가 없어 입양하지 않는다, 데몬이 작업 요약에 실행 요청 ID를 실으면 저장한 요청 ID로 찾는다.
 */
export class LateShells {
  private readonly places = new Map<string, string>();

  /** 스냅샷에서 아직 뜨지 않은 일반 셸. 차례를 기다리는 관리 실행은 대기열이 다룬다. */
  static notStarted(snapshot: readonly WorkloadSummary[]): WorkloadSummary[] {
    return snapshot.filter((workload) => workload.mode === "shell" && (workload.state === "QUEUED" || workload.state === "STARTING"));
  }

  /** 이 셸이 뜨기를 기다릴 자리를 `open`으로 만든다. 이미 내준 자리가 있으면(실패한 복원을 다시 할 때) 또 만들지 않는다. */
  wait(workload: WorkloadSummary, open: () => string): void {
    if (!this.places.has(key(workload))) this.places.set(key(workload), open());
  }

  /** 바뀐 작업 가운데 기다리던 셸이 떴거나 뜨지 못하고 끝났으면, 내준 자리와 함께 한 번만 돌려준다. */
  settled(changed: readonly WorkloadSummary[]): Array<{ workload: WorkloadSummary; leafId: string; started: boolean }> {
    const settled: Array<{ workload: WorkloadSummary; leafId: string; started: boolean }> = [];
    // 기다리는 셸이 없는 평소에는 통지마다 하는 일이 없다.
    if (this.places.size === 0) return settled;
    for (const workload of changed) {
      const leafId = this.places.get(key(workload));
      const started = workload.state === "RUNNING" && Boolean(workload.session_id);
      if (leafId === undefined || !(started || isFinishedWorkload(workload.state))) continue;
      this.places.delete(key(workload));
      settled.push({ workload, leafId, started });
    }
    return settled;
  }
}
