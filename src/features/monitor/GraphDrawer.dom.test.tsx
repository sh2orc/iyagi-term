import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { formatCores } from "./format";
import { GraphDrawer } from "./GraphDrawer";
import { resourceHistory } from "./graphRing";

const measured = <T,>(value: T): Metric<T> => ({ value, source: "host", quality: "measured", reason: null });
function sample(cores: number, name = "en0"): HostSample {
  return {
    monotonic_ms: 1000, logical_cpu_count: 8, cpu_cores_used: measured(cores),
    physical_total_bytes: measured("4096"), physical_available_bytes: measured("1024"), swap_used_bytes: measured("0"),
    pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [],
    interfaces: [{ name, is_loopback: false, rx_bytes_per_sec: measured(256), tx_bytes_per_sec: measured(512) }],
  };
}

let host: HTMLDivElement;
let root: Root;
const liveUpdates = () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
const cpuSummary = (current: number, peak: number) => t("monitor.graph.currentHigh", {
  current: formatCores(current), extreme: formatCores(peak),
});

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  resourceHistory.push(sample(2));
  useWorkbenchStore.getState().setGraphDrawer(true);
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(<GraphDrawer />));
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().setGraphDrawer(false);
  vi.restoreAllMocks();
  Object.values(resourceHistory.rings).forEach((ring) => ring.clear());
  vi.unstubAllGlobals();
});

it("실시간 갱신을 끄면 곡선·수치·장치명이 고정되고 다시 켜면 정지 중의 최고값까지 표시한다", () => {
  const toggle = liveUpdates();
  expect(toggle.labels?.[0]?.textContent).toContain(t("monitor.graph.liveUpdates"));
  expect(toggle.checked).toBe(true);
  toggle.focus();
  act(() => toggle.click());
  expect(toggle.checked).toBe(false);
  const grid = host.querySelector(".graph-grid")!;
  expect(grid.textContent).toContain(cpuSummary(2, 2));
  expect(grid.textContent).toContain("en0");
  const frozen = grid.innerHTML;
  const readCpu = vi.spyOn(resourceHistory.rings.cpuCores, "toArray");
  act(() => {
    resourceHistory.push(sample(8, "en2"));
    resourceHistory.push(sample(1, "en2"));
  });
  expect(readCpu).not.toHaveBeenCalled();
  expect(grid.innerHTML).toBe(frozen);

  act(() => toggle.click());
  expect(toggle.checked).toBe(true);
  expect(document.activeElement).toBe(toggle);
  expect(grid.textContent).toContain(cpuSummary(1, 8));
  expect(grid.textContent).toContain("en2");
  expect(grid.textContent).not.toContain("en0");
  act(() => resourceHistory.push(sample(4, "en2")));
  expect(grid.textContent).toContain(cpuSummary(4, 8));
});

it("정지한 그래프를 닫았다 열면 닫힌 동안의 샘플부터 실시간으로 보여준다", () => {
  act(() => liveUpdates().click());
  act(() => host.querySelector<HTMLButtonElement>(`button[aria-label="${t("monitor.graph.close")}"]`)!.click());
  expect(host.querySelector("aside")).toBeNull();
  act(() => resourceHistory.push(sample(6)));
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  expect(liveUpdates().checked).toBe(true);
  expect(host.textContent).toContain(cpuSummary(6, 6));
  act(() => resourceHistory.push(sample(1)));
  expect(host.textContent).toContain(cpuSummary(1, 6));
});
