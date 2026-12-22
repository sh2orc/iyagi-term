/**
 * 관리 실행 한눈에 보기(대기열 서랍 맨 위: 상태별 개수·진행 막대·새 실행)와
 * 대기 행의 우선순위 변경(`workload.reprioritize` — 데몬은 QUEUED에서만 받는다).
 *
 * 셸 터미널은 "끝나는 작업"이 아니므로 세지 않는다(자원 스트립의 관리 실행 수와 같은 기준).
 * 서랍은 진행 중인 작업 전부와 "최근 종료"에 보이는 행만 넘긴다 — 센 작업은 모두 아래 목록에 있다.
 * AI 작업 실행(`aiRunning`)은 같은 동시 실행 자리를 쓰므로 실행 중과 전체에 더한다.
 * 여기까지는 모두 아래 목록의 행 수다. 데몬 장부가 센 자리(`slots`)는 목록에 없는 작업도 포함하므로
 * 따로 적는다 — 두 수를 합치거나 맞추려고 행을 만들지 않는다.
 */

import { useState } from "react";
import type { QueueEntry } from "../../generated/QueueEntry";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useController } from "../../app/controllerContext";
import { useI18n } from "../../i18n";
import type { LedgerUsage } from "../missions/hostWait";
import { scopedWorkloadKey } from "../bridge/hostKeys";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { workloadHostId, type WorkloadMemory } from "../../store/workloadMemory";
import { isFinishedWorkload } from "../../store/workloadState";

export type JobCounts = { total: number; queued: number; running: number; suspended: number; finished: number; failed: number };

// 요약 객체는 바뀌면 통째로 교체된다 — 기록이 쌓여도 작업 갱신마다 ID로 키를 다시 만들지 않는다.
const memoryKeys = new WeakMap<WorkloadSummary, string>();
function memoryKey(workload: WorkloadSummary): string {
  let key = memoryKeys.get(workload);
  if (key === undefined) memoryKeys.set(workload, key = scopedWorkloadKey(workloadHostId(workload), workload.workload_id));
  return key;
}

/** 관리 실행을 상태별로 센다. 일시정지는 실행 중과 따로, 실패·중단은 종료 안에서 따로 센다. */
export function jobCounts(workloads: readonly WorkloadSummary[], memory: WorkloadMemory): JobCounts {
  const counts: JobCounts = { total: 0, queued: 0, running: 0, suspended: 0, finished: 0, failed: 0 };
  for (const workload of workloads) {
    if (workload.mode !== "managed") continue;
    // 복구·재실행으로 새 작업이 이어받은 작업은 그 새 작업으로 센다("최근 종료" 목록과 같은 규칙).
    const key = memoryKey(workload);
    if (Object.hasOwn(memory, key) && memory[key].recoveredBy) continue;
    counts.total++;
    if (isFinishedWorkload(workload.state)) {
      counts.finished++;
      if (workload.state === "FAILED" || workload.state === "INTERRUPTED") counts.failed++;
    } else if (workload.state === "QUEUED") counts.queued++;
    else if (workload.guard?.kind === "SUSPENDED") counts.suspended++;
    else counts.running++;
  }
  return counts;
}

export function JobOverview(props: {
  workloads: readonly WorkloadSummary[];
  memory: WorkloadMemory;
  aiRunning?: number;
  slots?: LedgerUsage | null;
}): JSX.Element {
  const { t } = useI18n();
  const openModal = useWorkbenchStore((s) => s.openModal);
  const counts = jobCounts(props.workloads, props.memory);
  counts.running += props.aiRunning ?? 0;
  counts.total += props.aiRunning ?? 0;
  const progress = t("queue.overview.finished", { done: counts.finished, total: counts.total });
  return (
    <section className="job-overview" aria-label={t("queue.overview.title")}>
      <div className="job-overview-head">
        <h3>{t("queue.overview.title")}</h3>
        <button type="button" onClick={() => openModal({ kind: "managed-run" })}>{t("palette.managedRun")}</button>
      </div>
      <p className="job-overview-counts">
        <span>{t("monitor.state.running")} {counts.running}</span>
        <span>{t("monitor.state.queued")} {counts.queued}</span>
        {counts.suspended > 0 ? <span className="notice-warn">{t("queue.overview.suspended", { n: counts.suspended })}</span> : null}
        {counts.failed > 0 ? <span className="notice-warn">{t("queue.overview.failed", { n: counts.failed })}</span> : null}
        {counts.total > 0 ? <span>{progress}</span> : null}
        {props.slots ? <span className="job-overview-slots" title={t("queue.overview.slots.hint")}>
          {t("queue.overview.slots", {
            used: props.slots.concurrency === null ? props.slots.active : `${props.slots.active}/${props.slots.concurrency}`,
          })}
        </span> : null}
      </p>
      {counts.total > 0 ? <progress value={counts.finished} max={counts.total} aria-label={progress} /> : null}
    </section>
  );
}

export function QueuedPrioritySelect(props: {
  entry: QueueEntry;
  workload: WorkloadSummary | undefined;
  title: string;
}): JSX.Element {
  const { entry, workload, title } = props;
  const { t } = useI18n();
  const controller = useController();
  const [pending, setPending] = useState(false);
  return (
    <select value={Math.min(entry.priority, 2)}
      // 요청 중에 잠그면 초점을 잃는다 — 잠그지 않고 겹친 변경만 버린다(값은 데몬의 대기열을 따른다).
      disabled={!workload || workload.cancel_requested}
      aria-label={t("queue.workloadAction", { title, id: entry.workload_id, action: t("managed.priority") })}
      onChange={(event) => {
        if (pending) return;
        setPending(true);
        void controller.reprioritize(entry.workload_id, Number(event.target.value)).finally(() => setPending(false));
      }}>
      <option value={0}>{t("managed.priorityHigh")}</option>
      <option value={1}>{t("managed.priorityNormal")}</option>
      <option value={2}>{t("managed.priorityLow")}</option>
    </select>
  );
}
