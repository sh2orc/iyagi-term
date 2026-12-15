import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { t, useI18nStore } from "../../i18n";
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
  Reflect.deleteProperty(document, "hidden");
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

it("정지 중 언어를 바꾸면 표본과 장치는 그대로 두고 그래프 제목과 측정 불가 안내만 번역한다", () => {
  const { language, setLanguage } = useI18nStore.getState();
  onTestFinished(() => setLanguage(language));
  act(() => {
    setLanguage("ko");
    resourceHistory.push({
      ...sample(3),
      interfaces: [],
      disks: [{ mount: "/data", capacity_bytes: measured("4096"),
        free_bytes: { value: null, source: "host", quality: "unavailable", reason: null } }],
    });
  });
  const grid = host.querySelector(".graph-grid")!;
  const toggle = liveUpdates();
  act(() => toggle.click());
  const curve = grid.querySelector("path")!.getAttribute("d");
  const readCpu = vi.spyOn(resourceHistory.rings.cpuCores, "toArray");
  expect(grid.textContent).toContain(t("monitor.graph.diskFreeMount", { mount: "/data" }));

  act(() => resourceHistory.push(sample(7, "en2")));
  act(() => setLanguage("en"));
  expect(toggle.checked).toBe(false);
  expect(readCpu).not.toHaveBeenCalled();
  expect(grid.querySelector("path")!.getAttribute("d")).toBe(curve);
  expect(grid.textContent).toContain(cpuSummary(3, 3));
  expect(grid.textContent).toContain(t("monitor.graph.cpu"));
  expect(grid.textContent).toContain(t("monitor.graph.ram"));
  expect(grid.textContent).toContain(t("monitor.graph.diskFreeMount", { mount: "/data" }));
  expect(grid.textContent).toContain(t("monitor.graph.noMetrics"));
  const disk = grid.querySelector<HTMLElement>("figure:last-child .graph-source")!;
  expect(disk.title).toBe(t("monitor.graph.cannotMeasure", { source: "host" }));
  expect(disk.textContent).toContain(disk.title);

  act(() => toggle.click());
  expect(grid.textContent).toContain(cpuSummary(7, 7));
  expect(grid.textContent).toContain("en2");
  expect(grid.textContent).not.toContain("/data");
  expect(grid.textContent).toContain(t("monitor.graph.diskFree"));
});

it("숨은 창에서는 그래프를 다시 읽지 않고 돌아오면 그동안의 표본까지 갱신한다", () => {
  let hidden = false;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  const readCpu = vi.spyOn(resourceHistory.rings.cpuCores, "toArray");
  const subscribe = vi.spyOn(resourceHistory, "subscribe");
  const grid = host.querySelector(".graph-grid")!;
  const before = grid.innerHTML;
  hidden = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  act(() => {
    resourceHistory.push(sample(8));
    resourceHistory.push(sample(1));
  });
  expect(readCpu).not.toHaveBeenCalled();
  expect(grid.innerHTML).toBe(before);

  hidden = false;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(grid.textContent).toContain(cpuSummary(1, 8));
  expect(readCpu).toHaveBeenCalledTimes(1);
  expect(subscribe).toHaveBeenCalledTimes(1);
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(subscribe).toHaveBeenCalledTimes(1);
  act(() => resourceHistory.push(sample(4)));
  expect(grid.textContent).toContain(cpuSummary(4, 8));

  act(() => liveUpdates().click());
  const paused = grid.innerHTML;
  hidden = true;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  act(() => resourceHistory.push(sample(6)));
  hidden = false;
  act(() => document.dispatchEvent(new Event("visibilitychange")));
  expect(grid.innerHTML).toBe(paused);
  expect(subscribe).toHaveBeenCalledTimes(1);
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

it("CPU·RAM·디스크 선은 전체 용량을 위끝으로 그려 그 높이가 사용 비율이고, 전체를 함께 적는다 — NET은 최고값 기준이다", () => {
  const cells = () => [...host.querySelectorAll("figure.graph-cell")];
  const lastY = (cell: Element) => Number(cell.querySelector("path")!.getAttribute("d")!.split(",").pop()!.replace(/[^\d.]/g, ""));
  const [cpu, ram, rx] = cells();
  // 8코어 중 2코어: 아래에서 1/4(28px 상자에서 y=21). 예전에는 최고값 기준이라 늘 맨 위(y=0)였다.
  expect(lastY(cpu)).toBeCloseTo(21, 1);
  expect(cpu.querySelector("small")!.textContent).toBe(`${cpuSummary(2, 2)} · ${t("monitor.graph.total", { total: formatCores(8) })}`);
  // 4 KiB 중 3 KiB 사용: 3/4 높이.
  expect(lastY(ram)).toBeCloseTo(7, 1);
  expect(ram.querySelector("small")!.textContent).toContain(t("monitor.graph.total", { total: "4 KiB" }));
  // 망 속도에는 전체가 없다 — 지금까지의 최고값이 위끝이다.
  expect(lastY(rx)).toBeCloseTo(0, 1);
  expect(rx.querySelector("small")!.textContent).not.toContain(t("monitor.graph.total", { total: "" }).trim());

  // 디스크 여유는 용량 기준, 전체를 넘는 값(측정 어긋남)은 위로 빠져나가지 않고 그 값이 위끝이 된다.
  act(() => resourceHistory.push({
    ...sample(10),
    disks: [{ mount: "/", capacity_bytes: measured(String(1000 * 1024 ** 3)), free_bytes: measured(String(250 * 1024 ** 3)) }],
  }));
  const [cpuAfter, , , , disk] = cells();
  expect(lastY(disk)).toBeCloseTo(21, 1);
  expect(disk.querySelector("small")!.textContent).toContain(t("monitor.graph.total", { total: "1000 GiB" }));
  expect(lastY(cpuAfter)).toBeCloseTo(0, 1);
});
