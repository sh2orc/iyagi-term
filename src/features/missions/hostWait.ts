/**
 * 호스트 용량 대기 사유(02-engine §3: 자리 부족은 ready 유지 + queue reason 표시).
 *
 * 데몬은 마지막 배정에서 실행을 붙잡아 둔 사유를 host.info의 `mission_wait_v1`로
 * 알린다. 그 키가 없으면(붙잡은 실행이 없거나 구 데몬) null — 호출부가 일반 문구를 쓴다.
 * 문구는 상태 줄과 같은 queueWaitText(04-ui §7)를 쓴다.
 */

import { useEffect, useState } from "react";
import type { HostInfo } from "../daemon/client";
import type { HostSample } from "../../generated/HostSample";
import type { QueueReason } from "../../generated/QueueReason";
import { t } from "../../i18n";
import { formatGiB, parseU64 } from "../monitor/format";
import { safeAvailableBytes } from "../monitor/headroom";
import { queueWaitText } from "../monitor/statusStrings";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { createVisibleTicker } from "../visibleTicker";
import { getMissionClient, subscribeMissionClient } from "./clientAccess";

/** 기다리는 동안의 재조회 간격 — 사유는 이벤트 없이 바뀐다. */
export const HOST_WAIT_POLL_MS = 5_000;
const subscribeHostWait = createVisibleTicker(HOST_WAIT_POLL_MS);

/** 작업 공간 디스크가 데몬 바닥 아래 — 실행 대기열(QueueReason)에는 없는, 미션 배정만의 사유. */
const DISK_WAIT = "WAIT_DISK_HEADROOM";

export interface HostWait {
  reason: QueueReason | typeof DISK_WAIT | "WAIT_SLO_COST" | "WAIT_SLO_THROUGHPUT" | "WAIT_SLO_MEMORY" | "WAIT_SLO_QUALITY";
  /** 판정이 센 실행 수. */
  runningManaged: number | null;
  /** 붙잡힌 실행의 예약 크기. 디스크 대기에서는 바닥. */
  needBytes: number | null;
  freeBytes: number | null;
}

/** host.info 응답(형식 없는 JSON)에서 대기 사유를 꺼낸다 — 모양이 다르면 null. */
export function hostWaitOf(info: unknown): HostWait | null {
  const wait = (info as { mission_wait_v1?: unknown } | null)?.mission_wait_v1;
  if (typeof wait !== "object" || wait === null) return null;
  const { reason, active, need_bytes: need, free_bytes: free } = wait as Record<string, unknown>;
  if (typeof reason !== "string") return null;
  return {
    // 모르는 사유는 queueWaitText가 "확인 중" 문구로 받는다.
    reason: reason as HostWait["reason"],
    runningManaged: typeof active === "number" ? active : null,
    needBytes: typeof need === "string" ? parseU64(need) : null,
    freeBytes: typeof free === "string" ? parseU64(free) : null,
  };
}

/** 대기 사유 문구 — `host`는 그 사유를 알린 호스트의 표본(안전 여유 계산용). */
export function hostWaitText(wait: HostWait | null, host: HostSample | null): string | null {
  if (!wait) return null;
  if (wait.reason === "WAIT_SLO_COST") return t("monitor.queue.sloCost");
  if (wait.reason === "WAIT_SLO_THROUGHPUT") return t("monitor.queue.sloThroughput");
  if (wait.reason === "WAIT_SLO_MEMORY") return t("monitor.queue.sloMemory");
  if (wait.reason === "WAIT_SLO_QUALITY") return t("monitor.queue.sloQuality");
  if (wait.reason === DISK_WAIT) {
    return t("monitor.queue.diskHeadroom", { floor: formatGiB(wait.needBytes), free: formatGiB(wait.freeBytes) });
  }
  return queueWaitText(wait.reason, { ...wait, safeAvailableBytes: safeAvailableBytes(host) });
}

/** `waiting`인 동안 대기 사유 문구를 돌려준다. 호스트가 붙잡지 않았으면 null. */
export function useHostWaitText(waiting: boolean): string | null {
  return useHostWait(waiting).reason;
}

/** 장부 응답이 이보다 오래되면(조회가 멈췄거나 답이 오지 않으면) 없는 것으로 보고 목록으로 센다. */
export const LEDGER_STALE_MS = 3 * HOST_WAIT_POLL_MS;

/** 자원 장부가 지금 쓰고 있는 동시 실행 자리와 그 상한(상한을 모르면 null). */
export interface LedgerUsage { active: number; concurrency: number | null }

/**
 * host.info `reservation_placement_v1`의 `active`/`concurrency` — 데몬이 동시 실행 상한과 비교하는
 * 바로 그 수다(관리 실행·AI 작업 프로세스·데몬의 AI 호출). 구 데몬·형식 오류는 null.
 */
export function ledgerUsageOf(info: HostInfo | null): LedgerUsage | null {
  const ledger = info?.reservation_placement_v1;
  const count = (value: unknown): number | null =>
    typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
  const active = count(ledger?.active);
  return active === null ? null : { active, concurrency: count(ledger?.concurrency) || null };
}

/** `enabled`인 동안의 장부 사용량. 응답 전·실패·오래된 응답은 null — 호출부가 목록으로 센다. */
export function useLedgerUsage(enabled: boolean): LedgerUsage | null {
  const info = useHostInfo(enabled);
  // 응답마다 새 객체다: 다음 응답이 오면 이 표시는 저절로 풀린다.
  const [stale, setStale] = useState<HostInfo | null>(null);
  useEffect(() => {
    if (!info) return;
    const timer = setTimeout(() => setStale(info), LEDGER_STALE_MS);
    return () => clearTimeout(timer);
  }, [info]);
  return info === stale ? null : ledgerUsageOf(info);
}

/** `enabled`인 동안 host.info를 5초마다(보이는 창에서만) 다시 읽는다. 응답 전·실패는 null. */
export function useHostInfo(enabled: boolean, missionId?: string, taskId?: string): HostInfo | null {
  const [info, setInfo] = useState<HostInfo | null>(null);
  useEffect(() => {
    setInfo(null);
    if (!enabled) return;
    let mounted = true;
    let requestId = 0;
    let lastApplied = 0;
    const poll = (): void => {
      // 최초 조회와 클라이언트 교체도 숨은 창에서는 복귀할 때까지 미룬다.
      if (document.hidden) return;
      const client = getMissionClient();
      const id = ++requestId;
      // 같은 client로 복구해도 이전 조회가 더 최근 결과를 덮어쓰지 않게 한다.
      const apply = (next: HostInfo | null): void => {
        if (!mounted || getMissionClient() !== client || id < lastApplied) return;
        lastApplied = id;
        setInfo(next);
      };
      if (!client?.hostInfo) return apply(null);
      const request = missionId && taskId
        ? client.hostInfo({ mission_id: missionId, task_id: taskId })
        : client.hostInfo();
      void request.then(apply, () => apply(null));
    };
    poll();
    const stopPolling = subscribeHostWait(poll);
    const unsubscribe = subscribeMissionClient(() => { setInfo(null); poll(); });
    return () => {
      mounted = false;
      stopPolling();
      unsubscribe();
    };
  }, [enabled, missionId, taskId]);
  return info;
}

export function useHostWait(waiting: boolean, missionId?: string, taskId?: string) {
  const host = useWorkbenchStore((s) => s.host);
  const active = useWorkbenchStore((s) => s.page === "terminal");
  const info = useHostInfo(waiting && active, missionId, taskId);
  const rank = active && waiting && missionId && taskId ? info?.mission_queue_v1 : undefined;
  const queue = rank && Number.isSafeInteger(rank.position) && Number.isSafeInteger(rank.total) &&
    rank.position > 0 && rank.position <= rank.total ? { position: rank.position, total: rank.total } : null;
  return { reason: hostWaitText(hostWaitOf(info), host), queue };
}
