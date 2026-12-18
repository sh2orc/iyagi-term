/**
 * host 메모리 여유(headroom) 계산 — 상태 스트립과 대기열 drawer가 같은 값을
 * 보여 주도록 한곳에 둔다(03-resources §2 host 예비: max(2 GiB, 15%)).
 */

import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { metricNumber } from "./format";

export const HOST_RESERVE_MIN_BYTES = 2147483648;
export const HOST_RESERVE_PERCENT = 0.15;

/** macOS의 회수 가능 캐시 때문에 전체 − 가용은 OS가 보고한 사용량과 다를 수 있다. */
export function usedPhysicalMemory(host: HostSample): Metric<number> {
  const reported = host.physical_used_bytes;
  if (reported) {
    const used = metricNumber(reported);
    if (used !== null) return { ...reported, value: used };
  }
  const total = metricNumber(host.physical_total_bytes);
  const available = metricNumber(host.physical_available_bytes);
  if (total !== null && available !== null && available <= total) {
    return { value: total - available, quality: "estimated", source: host.physical_available_bytes.source, reason: null };
  }
  const missing = total === null ? host.physical_total_bytes : host.physical_available_bytes;
  return { ...missing, value: null, quality: "unavailable" };
}

/** host 예비 바이트 — 총량을 모르면 null. */
export function hostReserveBytes(totalBytes: number | null): number | null {
  if (totalBytes === null) return null;
  return Math.max(HOST_RESERVE_MIN_BYTES, Math.ceil(totalBytes * HOST_RESERVE_PERCENT));
}

/** 예비를 뺀 안전 여유(0 하한) — 측정값이 없으면 null(0으로 대체하지 않는다). */
export function safeAvailableBytes(host: HostSample | null): number | null {
  if (!host?.physical_total_bytes || !host.physical_available_bytes) return null;
  const total = metricNumber(host.physical_total_bytes);
  const available = metricNumber(host.physical_available_bytes);
  if (total === null || available === null || available > total) return null;
  const reserve = hostReserveBytes(total);
  return reserve !== null ? Math.max(0, available - reserve) : null;
}
