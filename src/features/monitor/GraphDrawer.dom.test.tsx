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

it("그래프 안에서 일반 Esc만 처리해 패널을 닫고 바깥 단축키에는 간섭하지 않는다", () => {
  const grid = host.querySelector<HTMLElement>(".graph-grid")!;
  const escape = (target: HTMLElement, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  expect(escape(document.body)).toBe(false);
  grid.focus();
  for (const init of [{ repeat: true }, { shiftKey: true }, { isComposing: true }, { keyCode: 229 }]) {
    expect(escape(grid, init)).toBe(false);
  }
  expect(grid.isConnected).toBe(true);
  expect(escape(grid)).toBe(true);
  expect(host.querySelector(".graph-drawer")).toBeNull();
});

it("그래프 이미지만 탐색해도 같은 방향의 지표를 구별하고 갱신된 수치를 읽을 수 있다", () => {
  for (const cores of [2, 4]) {
    act(() => resourceHistory.push(sample(cores)));
    const [cpu, ram] = host.querySelectorAll('.graph-cell svg[role="img"]');
    expect(cpu.getAttribute("aria-label")).toContain(t("monitor.graph.cpu"));
    expect(ram.getAttribute("aria-label")).toContain(t("monitor.graph.ram"));
    for (const image of [cpu, ram]) {
      const summary = document.getElementById(image.getAttribute("aria-describedby") ?? "");
      expect(summary).toBe(image.closest("figure")!.querySelector("small"));
    }
    expect(document.getElementById(cpu.getAttribute("aria-describedby")!)?.textContent).toContain(cpuSummary(cores, cores));
  }
});

it("그래프의 마지막 선분 방향을 읽을 수 있고 측정 공백은 연결하지 않는다", () => {
  const cpu = () => host.querySelector(".graph-cell svg")!;
  expect(cpu().getAttribute("aria-hidden")).toBe("true");
  act(() => resourceHistory.push(sample(8)));
  expect(cpu().getAttribute("role")).toBe("img");
  expect(cpu().getAttribute("aria-label")).toContain(t("monitor.graph.rising"));
  act(() => resourceHistory.push(sample(4)));
  expect(cpu().getAttribute("aria-label")).toContain(t("monitor.graph.falling"));
  act(() => resourceHistory.push(sample(4)));
  expect(cpu().getAttribute("aria-label")).toContain(t("monitor.graph.steady"));
  act(() => resourceHistory.push({ ...sample(4), cpu_cores_used: { ...measured(4), value: null } }));
  expect(cpu().getAttribute("aria-hidden")).toBe("true");
  act(() => resourceHistory.push(sample(2)));
  expect(cpu().hasAttribute("aria-label")).toBe(false);
  expect(cpu().getAttribute("aria-hidden")).toBe("true");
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

it("네트워크 장치 정보가 끊겨도 수신·송신 단위는 유지하고 복구되면 새 장치명을 표시한다", () => {
  const titles = () => [...host.querySelectorAll("figcaption")].slice(2, 4).map(caption => caption.firstChild?.textContent);
  expect(titles()).toEqual(["NET ↓ en0 (B/s)", "NET ↑ en0 (B/s)"]);
  act(() => resourceHistory.push({ ...sample(3), interfaces: [] }));
  expect(titles()).toEqual(["NET ↓ (B/s)", "NET ↑ (B/s)"]);
  for (const source of [...host.querySelectorAll(".graph-source")].slice(2, 4)) {
    expect(source.textContent).toContain(t("monitor.graph.noMetrics"));
  }
  act(() => resourceHistory.push(sample(4, "en2")));
  expect(titles()).toEqual(["NET ↓ en2 (B/s)", "NET ↑ en2 (B/s)"]);
});

it("모든 장치의 수신 측정이 실패하면 장치 순서가 바뀌어도 제공된 사유를 표시한다", () => {
  const first = sample(3, "en0").interfaces[0];
  const second = sample(3, "en1").interfaces[0];
  first.rx_bytes_per_sec = { value: null, source: "host", quality: "unavailable", reason: " " };
  second.rx_bytes_per_sec = { ...first.rx_bytes_per_sec, reason: "first sample" };
  for (const interfaces of [[second, first], [first, second]]) {
    act(() => resourceHistory.push({ ...sample(3), interfaces }));
    const source = host.querySelector<HTMLElement>("figure:nth-child(3) .graph-source")!;
    expect(source.textContent).toContain("first sample");
    expect(source.title).toBe("first sample");
  }
});

it("측정 실패와 자동 복구를 지표명과 함께 알리고 이전 최고값과 키보드 초점을 유지한다", () => {
  const grid = host.querySelector<HTMLElement>(".graph-grid")!;
  grid.focus();
  const cpu = grid.querySelector("figure")!;
  const caption = cpu.querySelector("figcaption")!;
  const missing = sample(1);
  missing.cpu_cores_used = { value: null, source: "host", quality: "unavailable", reason: "CPU offline" };
  act(() => resourceHistory.push(missing));
  expect(caption.textContent).toContain(t("monitor.graph.cpu"));
  expect(caption.textContent).toContain("CPU offline");
  expect(cpu.querySelector("small")?.textContent).toContain(t("monitor.graph.currentHigh", {
    current: formatCores(null), extreme: formatCores(2),
  }));
  expect(caption.getAttribute("aria-live")).toBe("polite");
  expect(caption.getAttribute("aria-atomic")).toBe("true");
  expect(cpu.querySelector("small")!.closest("[aria-live]")).toBeNull();

  act(() => resourceHistory.push(sample(1)));
  expect(caption.textContent).not.toContain("CPU offline");
  expect(caption.textContent).toContain("host · measured");
  expect(cpu.querySelector("small")?.textContent).toContain(cpuSummary(1, 2));
  expect(document.activeElement).toBe(grid);
});

it("수신 속도 측정 실패 사유가 비어도 기본 안내를 표시하고 다음 정상 표본에서 복구한다", () => {
  const missing = sample(3);
  missing.interfaces[0].rx_bytes_per_sec = { value: null, source: "host", quality: "unavailable", reason: "" };
  act(() => resourceHistory.push(missing));
  const source = host.querySelector<HTMLElement>("figure:nth-child(3) .graph-source")!;
  const reason = t("monitor.graph.cannotMeasure", { source: "host" });
  expect(source.textContent).toContain(reason);
  expect(source.title).toBe(reason);

  act(() => resourceHistory.push(sample(4)));
  expect(source.textContent).toBe("host · measured");
  expect(source.title).toBe("host");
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

it("그래프 제목은 측정 공백을 제외한 표본 수를 보여 주고 정지 중에는 그대로 유지한다", () => {
  const header = () => host.querySelector(".drawer-header span")?.textContent;
  expect(header()).toBe(t("monitor.graph.header", { samples: 1 }));
  act(() => resourceHistory.push({ ...sample(3), monotonic_ms: 4000 }));
  expect(header()).toBe(t("monitor.graph.header", { samples: 2 }));
  act(() => liveUpdates().click());
  act(() => resourceHistory.push({ ...sample(0), monotonic_ms: 5000 }));
  expect(header()).toBe(t("monitor.graph.header", { samples: 2 }));
  act(() => liveUpdates().click());
  expect(header()).toBe(t("monitor.graph.header", { samples: 3 }));
});

it("그래프를 열 때 300개 표본을 지표마다 한 번만 읽고 다음 표본도 반영한다", () => {
  act(() => useWorkbenchStore.getState().setGraphDrawer(false));
  for (let second = 2; second <= 300; second++) {
    resourceHistory.push({ ...sample(2), monotonic_ms: second * 1000 });
  }
  const reads = Object.values(resourceHistory.rings).map(ring => vi.spyOn(ring, "toArray"));
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  expect(host.querySelector("path")?.getAttribute("d")?.match(/[ML]/g)).toHaveLength(300);
  expect(reads.map(read => read.mock.calls.length)).toEqual([1, 1, 1, 1, 1]);
  act(() => resourceHistory.push({ ...sample(6), monotonic_ms: 301000 }));
  expect(host.textContent).toContain(cpuSummary(6, 6));
  expect(reads.map(read => read.mock.calls.length)).toEqual([2, 2, 2, 2, 2]);
});

it("300개 표본이 찬 뒤에는 공통 시간축을 재사용하고 세로 좌표만 다시 계산한다", () => {
  act(() => {
    for (let second = 2; second <= 300; second++) {
      resourceHistory.push({ ...sample(2), monotonic_ms: second * 1000 });
    }
  });
  const format = vi.spyOn(Number.prototype, "toFixed");
  act(() => resourceHistory.push({ ...sample(4), monotonic_ms: 301000 }));
  const calls = format.mock.calls.filter(([digits]) => digits === 2).length;
  format.mockRestore();
  const paths = host.querySelectorAll(".graph-cell path");
  expect(paths).toHaveLength(4);
  expect(paths[0].getAttribute("d")).toMatch(/L100\.00,14\.00$/);
  // CPU·RAM·송수신 각 300개 세로 좌표
  expect(calls).toBe(4 * 300);

  const paused = vi.spyOn(Number.prototype, "toFixed");
  act(() => liveUpdates().click());
  const recalculated = paused.mock.calls.filter(([digits]) => digits === 2).length;
  paused.mockRestore();
  expect(liveUpdates().checked).toBe(false);
  expect(recalculated).toBe(0);
});

it("네트워크 장치를 바꿔도 같은 시각의 CPU와 수신 속도 표본은 같은 가로 위치에 그린다", () => {
  const positions = (index: number) => {
    const path = host.querySelectorAll(".graph-cell")[index].querySelector("path")!;
    return [...path.getAttribute("d")!.matchAll(/[ML]([\d.]+),/g)].map(match => Number(match[1]));
  };
  act(() => {
    for (let second = 2; second < 300; second++) {
      resourceHistory.push({ ...sample(2), monotonic_ms: second * 1000 });
    }
    resourceHistory.push({ ...sample(3, "en1"), monotonic_ms: 300000 });
  });
  expect(positions(0)).toHaveLength(300);
  expect(positions(2)).toEqual([100]);
  act(() => resourceHistory.push({ ...sample(4, "en1"), monotonic_ms: 301000 }));
  expect(positions(2)).toEqual(positions(0).slice(-2));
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

it("첫 표본 없이 갱신을 재개하면 그래프 영역에 연결된 한 곳에서만 대기를 공지한다", () => {
  act(() => useWorkbenchStore.getState().setGraphDrawer(false));
  Object.values(resourceHistory.rings).forEach(ring => ring.clear());
  const metrics = vi.spyOn(resourceHistory, "metrics").mockReturnValue(null);
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  const grid = host.querySelector(".graph-grid")!;
  const toggle = liveUpdates();
  toggle.focus();
  act(() => toggle.click());
  const status = host.querySelector('[role="status"]')!;
  expect(status.textContent).toBe(t("monitor.graph.pausedEmpty"));
  act(() => toggle.click());
  const waiting = t("monitor.graph.awaitingSamples");
  expect(host.querySelector(".drawer-header span")?.textContent).toBe(t("monitor.graph.header", { samples: 0 }));
  const announcements = [...host.querySelectorAll('[role="status"], [aria-live="polite"]')]
    .filter(node => node.textContent?.includes(waiting));
  expect(announcements).toHaveLength(1);
  expect(announcements[0]).toBe(status);
  expect(document.getElementById(grid.getAttribute("aria-describedby") ?? "")).toBe(status);
  expect(document.activeElement).toBe(toggle);

  metrics.mockRestore();
  act(() => resourceHistory.push(sample(2)));
  expect(grid.hasAttribute("aria-describedby")).toBe(false);
  expect(host.contains(status)).toBe(false);
});

it("첫 표본 전에 갱신을 끄면 재개 방법을 안내하고 다시 켜면 수신한 표본을 표시한다", () => {
  act(() => useWorkbenchStore.getState().setGraphDrawer(false));
  Object.values(resourceHistory.rings).forEach(ring => ring.clear());
  const metrics = vi.spyOn(resourceHistory, "metrics").mockReturnValue(null);
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  act(() => liveUpdates().click());
  metrics.mockRestore();
  act(() => resourceHistory.push(sample(3, "en2")));
  expect(host.textContent).not.toContain(t("monitor.graph.awaitingSamples"));
  expect(host.querySelector('[role="status"]')?.textContent).toContain(t("monitor.graph.liveUpdates"));
  expect(host.textContent).not.toContain("en2");
  act(() => liveUpdates().click());
  expect(host.querySelector('[role="status"]')).toBeNull();
  expect(host.textContent).toContain("en2");
});

it("첫 CPU 표본이 유효하지 않으면 대기나 측정 성공 대신 측정 불가를 알리고 0은 정상 표시한다", () => {
  act(() => useWorkbenchStore.getState().setGraphDrawer(false));
  Object.values(resourceHistory.rings).forEach(ring => ring.clear());
  const metrics = vi.spyOn(resourceHistory, "metrics").mockReturnValue(null);
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  const cpu = host.querySelector(".graph-cell")!;
  const caption = cpu.querySelector('figcaption[aria-live="polite"]')!;
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("monitor.graph.awaitingSamples"));
  metrics.mockRestore();

  act(() => resourceHistory.push(sample(-1)));
  expect(cpu.querySelector(".sparkline-empty")).not.toBeNull();
  expect(host.textContent).not.toContain(t("monitor.graph.awaitingSamples"));
  expect(caption.textContent).toContain(t("monitor.graph.cannotMeasure", { source: "host" }));

  act(() => resourceHistory.push(sample(0)));
  expect(cpu.querySelector(".sparkline-empty")).toBeNull();
  expect(caption.textContent).toContain("host · measured");
  expect(cpu.textContent).toContain(cpuSummary(0, 0));
});

it("첫 표본을 기다릴 때도 지표명과 단위를 표시하고 수신 후 장치명을 반영한다", () => {
  act(() => useWorkbenchStore.getState().setGraphDrawer(false));
  Object.values(resourceHistory.rings).forEach(ring => ring.clear());
  const metrics = vi.spyOn(resourceHistory, "metrics").mockReturnValue(null);
  act(() => useWorkbenchStore.getState().setGraphDrawer(true));
  const titles = () => [...host.querySelectorAll("figcaption")].map(caption => caption.firstChild?.textContent);
  expect(titles()).toEqual([
    t("monitor.graph.cpu"), t("monitor.graph.ram"), "NET ↓ (B/s)", "NET ↑ (B/s)", t("monitor.graph.diskFree"),
  ]);
  expect(host.querySelector('[role="status"]')?.textContent).toBe(t("monitor.graph.awaitingSamples"));
  expect(host.querySelector(".graph-source")).toBeNull();

  metrics.mockRestore();
  act(() => resourceHistory.push(sample(3, "en2")));
  expect(titles()[2]).toBe("NET ↓ en2 (B/s)");
  expect(host.textContent).not.toContain(t("monitor.graph.awaitingSamples"));
});
