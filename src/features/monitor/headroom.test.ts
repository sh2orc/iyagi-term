import { describe, expect, it } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { HOST_RESERVE_MIN_BYTES, hostReserveBytes, safeAvailableBytes } from "./headroom";

const metric = <T,>(value: T): Metric<T> => ({ value, source: "test", quality: "measured", reason: null });
/** 측정 실패(value null)는 quality unavailable + reason으로 표현한다. */
const bytes = (value: string | null): Metric<string> =>
  value === null
    ? { value: null, source: "test", quality: "unavailable", reason: "test" }
    : metric(value);
function host(total: string | null, available: string | null): HostSample {
  return {
    monotonic_ms: 0,
    logical_cpu_count: 8,
    cpu_cores_used: metric(1),
    physical_total_bytes: bytes(total),
    physical_available_bytes: bytes(available),
    swap_used_bytes: metric("0"),
    pressure: "NORMAL",
    cpu_pressure: "NORMAL",
    disks: [],
    interfaces: [],
  };
}

describe("safeAvailableBytes", () => {
  it("예비(max(2 GiB, 15%))를 뺀 여유를 돌려준다", () => {
    const total = 32 * 1024 ** 3;
    expect(hostReserveBytes(total)).toBe(Math.ceil(total * 0.15));
    expect(hostReserveBytes(8 * 1024 ** 3)).toBe(HOST_RESERVE_MIN_BYTES);
    expect(safeAvailableBytes(host(String(8 * 1024 ** 3), String(3 * 1024 ** 3)))).toBe(1024 ** 3);
  });

  it("데몬과 같이 소수점 이하는 올리고 그 예비를 안전 여유에서 뺀다", () => {
    const total = 16 * 1024 ** 3 + 3;
    const expected = Math.ceil(total * 0.15);
    expect(hostReserveBytes(total)).toBe(expected);
    expect(safeAvailableBytes(host(String(total), String(expected)))).toBe(0);
  });

  it("측정값이 없으면 0이 아니라 null", () => {
    expect(safeAvailableBytes(null)).toBeNull();
    expect(safeAvailableBytes(host(null, "100"))).toBeNull();
    expect(safeAvailableBytes(host(String(8 * 1024 ** 3), String(1024 ** 3)))).toBe(0);
  });

  it("가용 메모리가 총량보다 큰 표본은 작업에 쓸 수 있는 여유로 표시하지 않는다", () => {
    expect(safeAvailableBytes(host(String(8 * 1024 ** 3), String(9 * 1024 ** 3)))).toBeNull();
  });
});
