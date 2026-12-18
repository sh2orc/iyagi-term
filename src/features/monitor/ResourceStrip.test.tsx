import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { t } from "../../i18n";
import { ResourceStrip } from "./ResourceStrip";
import { GraphCollector, resourceHistory } from "./graphRing";
import { GraphDrawer } from "./GraphDrawer";
import { formatCores } from "./format";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import type { QueueEntry } from "../../generated/QueueEntry";

// SSR normally reads Zustand's initial snapshot; select the test's current sample.
vi.mock("../../store/workbenchStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../store/workbenchStore")>();
  const store = actual.useWorkbenchStore;
  return { ...actual, useWorkbenchStore: Object.assign((selector: (state: ReturnType<typeof store.getState>) => unknown) => selector(store.getState()), store) };
});

const metric = <T,>(value: T): Metric<T> => ({ value, source: "test", quality: "measured", reason: null });
function sample(percent: number): HostSample {
  return {
    monotonic_ms: 1000,
    logical_cpu_count: 10,
    cpu_cores_used: metric(percent / 10),
    physical_total_bytes: metric("1000"),
    physical_available_bytes: metric(String(1000 - percent * 10)),
    swap_used_bytes: metric("0"),
    pressure: "NORMAL",
    cpu_pressure: "NORMAL",
    disks: [{ mount: "/", capacity_bytes: metric("1000"), free_bytes: metric(String(1000 - percent * 10)) }],
    // Rates alone cannot establish a network utilization percentage.
    interfaces: [{ name: "en0", is_loopback: false, rx_bytes_per_sec: metric(1e9), tx_bytes_per_sec: metric(1e9) }],
  };
}
function highLabels(host: HostSample | null): string[] {
  useWorkbenchStore.setState({ host });
  const html = renderToStaticMarkup(<ResourceStrip />);
  // 클래스가 더 붙어도(예: 디스크 부족 강조) 찾는다.
  return [...html.matchAll(/class="strip-segment[^"]*strip-segment-high[^"]*"[^>]*><span class="strip-label">([^<]+)/g)].map(m => m[1]);
}

describe("최근 자원 그래프", () => {
  afterEach(() => {
    useWorkbenchStore.getState().setGraphDrawer(false);
    Object.values(resourceHistory.rings).forEach((ring) => ring.clear());
  });

  it("디스크 여유가 하한으로 회복돼도 최저값은 하한 미만으로 구분한다", () => {
    useWorkbenchStore.getState().setGraphDrawer(true);
    const host = sample(50);
    host.disks[0].capacity_bytes = metric(String(100 * 1024 ** 3));
    for (const free of [2 * 1024 ** 3 - 1, 2 * 1024 ** 3]) {
      host.disks[0].free_bytes = metric(String(free));
      resourceHistory.push(host);
    }
    expect(renderToStaticMarkup(<GraphDrawer />)).toContain(
      t("monitor.graph.currentLow", { current: "2 GiB", extreme: "&lt;2 GiB" }));
  });

  it("실측값만으로 최고·최저를 표시하고 중간에 빠진 측정 구간은 선으로 잇지 않는다", () => {
    useWorkbenchStore.getState().setGraphDrawer(true);
    resourceHistory.push(sample(80));
    const missing = sample(99);
    missing.cpu_cores_used.quality = "unavailable";
    resourceHistory.push(missing);
    let html = renderToStaticMarkup(<GraphDrawer />);
    expect(html).toContain(t("monitor.graph.currentHigh", { current: "—", extreme: formatCores(8) }));
    resourceHistory.push(sample(0));
    html = renderToStaticMarkup(<GraphDrawer />);
    expect(html).toContain(t("monitor.graph.currentHigh", { current: formatCores(0), extreme: formatCores(8) }));
    expect(html).toContain(t("monitor.graph.currentLow", { current: "1000 B", extreme: "10 B" }));
    const cpuPath = html.match(/<path d="([^"]+)"/)?.[1];
    expect(cpuPath?.match(/M/g)).toHaveLength(2);
    expect(cpuPath).not.toContain("L");
  });

  it("표본이 오지 않은 시간은 모든 자원 그래프에서 빈 구간으로 남긴다", () => {
    const graph = new GraphCollector();
    graph.push(sample(80));
    graph.push({ ...sample(50), monotonic_ms: 2040 });
    graph.push({ ...sample(20), monotonic_ms: 5010 });
    expect(graph.rings.cpuCores.toArray()).toEqual([8, 5, null, null, 2]);
    for (const ring of Object.values(graph.rings)) {
      expect(ring.toArray().slice(2, 4)).toEqual([null, null]);
      expect(ring.last).not.toBeNull();
    }
  });

  it("5분 넘게 표본이 없으면 예전 최고값과 최저값을 새 측정에 포함하지 않는다", () => {
    useWorkbenchStore.getState().setGraphDrawer(true);
    resourceHistory.push(sample(80));
    resourceHistory.push({ ...sample(20), monotonic_ms: 302000 });
    const html = renderToStaticMarkup(<GraphDrawer />);
    expect(html).toContain(t("monitor.graph.currentHigh", { current: formatCores(2), extreme: formatCores(2) }));
    expect(html).toContain(t("monitor.graph.currentLow", { current: "800 B", extreme: "800 B" }));
  });

  it("측정 간격이 1.1초여도 최근 5분 안의 최고·최저값만 표시한다", () => {
    useWorkbenchStore.getState().setGraphDrawer(true);
    resourceHistory.push(sample(80));
    resourceHistory.push({ ...sample(60), monotonic_ms: 2100 });
    for (let i = 2; i <= 273; i++) {
      resourceHistory.push({ ...sample(20), monotonic_ms: 1000 + i * 1100 });
    }
    // 첫 표본은 300.3초 전, 둘째 표본은 299.2초 전이다.
    const html = renderToStaticMarkup(<GraphDrawer />);
    expect(html).toContain(t("monitor.graph.currentHigh", { current: formatCores(2), extreme: formatCores(6) }));
    expect(html).toContain(t("monitor.graph.currentLow", { current: "800 B", extreme: "400 B" }));
  });

  it("마지막 한 칸까지는 이전 측정값을 유지하고 보관 범위를 벗어날 때만 제거한다", () => {
    const graph = new GraphCollector(4);
    graph.push(sample(80));
    graph.push({ ...sample(0), monotonic_ms: 4000 });
    expect(graph.rings.cpuCores.toArray()).toEqual([8, null, null, 0]);
    graph.push({ ...sample(20), monotonic_ms: 5000 });
    expect(graph.rings.cpuCores.toArray()).toEqual([null, null, 0, 2]);
    graph.push({ ...sample(30), monotonic_ms: 9000 });
    expect(graph.rings.cpuCores.toArray()).toEqual([3]);
  });

  it("측정 시계가 처음부터 다시 시작하면 이전 시계의 표본을 섞지 않는다", () => {
    const graph = new GraphCollector();
    graph.push({ ...sample(80), monotonic_ms: 60000 });
    graph.push(sample(20));
    expect(graph.rings.cpuCores.toArray()).toEqual([2]);
    for (const ring of Object.values(graph.rings)) expect(ring.length).toBe(1);
  });

  it("인터페이스·디스크가 바뀌면 이전 장치의 극값을 새 장치에 포함하지 않는다", () => {
    const graph = new GraphCollector();
    graph.push(sample(80));
    const next = sample(20);
    next.interfaces[0].name = "en2";
    next.interfaces[0].rx_bytes_per_sec = metric(4096);
    next.disks[0].mount = "/work";
    graph.push(next);
    expect(graph.rings.netRxBytesPerSec.toArray()).toEqual([4096]);
    expect(graph.rings.netTxBytesPerSec.length).toBe(1);
    expect(graph.rings.diskFreeGiB.toArray()).toEqual([800 / 1024 ** 3]);
    expect(graph.rings.cpuCores.toArray()).toEqual([8, 2]);
  });
});
/** label → { title, extra } (SSR 마크업을 세그먼트 단위로 쪼갠다). */
function segment(host: HostSample, label: string): { title: string; extra: string } {
  useWorkbenchStore.setState({ host });
  const html = renderToStaticMarkup(<ResourceStrip />);
  const chunk = html
    .split('<span class="strip-segment')
    .slice(1)
    .find((part) => /<span class="strip-label">([^<]+)</.exec(part)?.[1] === label);
  if (!chunk) throw new Error(`segment ${label} not rendered`);
  return {
    title: /^[^"]*" title="([^"]*)"/.exec(chunk)?.[1] ?? "",
    extra: /<span class="strip-extra">(.*?)<\/span>/.exec(chunk)?.[1] ?? "",
  };
}
afterEach(() => useWorkbenchStore.setState({ host: null }));

it("shows a remote queue reason without borrowing local memory or other hosts' running counts", () => {
  const remote = { workload_id: "remote-wait", hostId: "remote", mode: "managed", state: "QUEUED", reservation_bytes: String(2 * 1024 ** 3) } as unknown as WorkloadSummary;
  const localRunning = { ...remote, workload_id: "local-run", hostId: "local", state: "RUNNING" } as WorkloadSummary;
  const remoteRunning = { ...remote, workload_id: "remote-run", state: "RUNNING" } as WorkloadSummary;
  const queue = { workload_id: "remote-wait", wait_reason: "WAIT_MEMORY_HEADROOM" } as QueueEntry;
  const local = sample(50);
  local.physical_total_bytes = metric(String(8 * 1024 ** 3));
  local.physical_available_bytes = metric(String(3 * 1024 ** 3));
  try {
    useWorkbenchStore.setState({ host: local, queue: [queue], workloads: [remote, localRunning, remoteRunning] });
    let html = renderToStaticMarkup(<ResourceStrip />);
    expect(html).toContain(t("monitor.queue.memoryHeadroom", { need: "2 GiB", safe: "—" }));
    useWorkbenchStore.setState({ queue: [{ ...queue, wait_reason: "WAIT_CONCURRENCY" }] });
    html = renderToStaticMarkup(<ResourceStrip />);
    expect(html).toContain(t("monitor.queue.concurrency", { count: 1 }));
  } finally {
    useWorkbenchStore.setState({ host: null, queue: [], workloads: [] });
  }
});

describe("resource strip utilization colors", () => {
  it("turns CPU, RAM and disk red at 80% and restores normal color below it", () => {
    expect(highLabels(sample(79.9))).toEqual([]);
    expect(highLabels(sample(80))).toEqual(["CPU", "RAM", "Disk"]);
    expect(highLabels(sample(100))).toEqual(["CPU", "RAM", "Disk"]);
    expect(highLabels(sample(50))).toEqual([]);
  });
  it("does not flag missing or unavailable samples", () => {
    expect(highLabels(null)).toEqual([]);
    const host = sample(90);
    host.cpu_cores_used.quality = "unavailable";
    host.physical_available_bytes.quality = "unavailable";
    host.disks[0].capacity_bytes.quality = "unavailable";
    expect(highLabels(host)).toEqual([]);
  });
  it("does not derive percentages from zero capacities or inconsistent samples", () => {
    const host = sample(90);
    host.logical_cpu_count = 0;
    host.physical_total_bytes.value = "0";
    host.disks[0].free_bytes.value = "2000";
    expect(highLabels(host)).toEqual([]);
  });
});

// 디스크 여유가 데몬 하한(2 GiB) 아래로 떨어지면 기록 저장·터미널 시작이 실패하기 시작한다.
// 데몬은 그 상태를 로그에만 남기므로, 표시줄이 실패 전에 알려야 한다. 사용률 80% 강조로는
// 안 된다 — 큰 디스크에서는 수십 GiB가 남아도 늘 켜져 있다.
describe("resource strip disk space low", () => {
  const GiB = 1024 ** 3;
  function withDisk(freeBytes: number, capacityBytes = 500 * GiB): HostSample {
    const host = sample(50);
    host.disks[0] = {
      mount: "/",
      capacity_bytes: metric(String(capacityBytes)),
      free_bytes: metric(String(freeBytes)),
    };
    return host;
  }
  function diskHtml(host: HostSample, journalDiskMount: string | null = null): string {
    useWorkbenchStore.setState({ host, journalDiskMount });
    const html = renderToStaticMarkup(<ResourceStrip />);
    const chunk = html.split('<span class="strip-segment').slice(1).find((part) => part.includes('<span class="strip-label">Disk</span>'));
    return chunk ?? "";
  }

  afterEach(() => useWorkbenchStore.setState({ journalDiskMount: null }));

  function twoDisks(): HostSample {
    const host = withDisk(40 * GiB);
    host.disks.push({ ...withDisk(1.5 * GiB, 100 * GiB).disks[0], mount: "/home" });
    return host;
  }

  it("저널이 두 번째 디스크 /home에 있으면 1.5 GiB 부족 경고와 그래프를 표시한다", () => {
    const host = twoDisks();
    const chunk = diskHtml(host, "/home");
    expect(chunk).toContain("strip-segment-critical");
    expect(chunk).toContain(t("monitor.strip.diskLowDetail", { floor: "2 GiB", free: "1.5 GiB" }));
    const graph = new GraphCollector();
    graph.push(host);
    graph.refreshDisk(host, "/home");
    expect(graph.rings.diskFreeGiB.toArray()).toEqual([1.5]);
    expect(graph.rings.cpuCores.length).toBe(1);
    graph.push(host, "/home");
    expect(graph.rings.diskFreeGiB.toArray()).toEqual([1.5, 1.5]);
    expect(graph.metrics()?.diskFreeGiB.scaleMax).toBe(100);
    expect(graph.metrics()?.diskFreeGiB.label).toBe(t("monitor.graph.diskFreeMount", { mount: "/home" }));
  });

  it("디스크 순서가 반대이고 저널이 /에 있으면 40 GiB를 표시하고 경고하지 않는다", () => {
    const host = twoDisks();
    host.disks.reverse();
    const chunk = diskHtml(host, "/");
    expect(chunk).toContain("40 GiB");
    expect(chunk).not.toContain("strip-segment-critical");
    expect(chunk).not.toContain(t("monitor.strip.diskLow"));
    const graph = new GraphCollector();
    graph.push(host, "/");
    expect(graph.rings.diskFreeGiB.last).toBe(40);
    expect(graph.metrics()?.diskFreeGiB.scaleMax).toBe(500);
  });

  it.each([null, "", "/missing"])("저널 마운트 %s를 찾을 수 없으면 첫 디스크를 쓴다", (mount) => {
    const host = twoDisks();
    expect(diskHtml(host, mount)).toContain("40 GiB");
    const graph = new GraphCollector();
    graph.push(host, mount);
    expect(graph.rings.diskFreeGiB.last).toBe(40);
  });

  it("여유가 2 GiB 아래면 Disk 항목에 '디스크 공간 부족'을 위험색으로 붙이고 이유와 할 일을 tooltip에 적는다", () => {
    const free = 1.5 * GiB;
    const chunk = diskHtml(withDisk(free));
    expect(chunk).toContain("strip-segment-critical");
    expect(chunk).toContain(t("monitor.strip.diskLow"));
    expect(chunk).toContain(t("monitor.strip.diskLowDetail", { floor: "2 GiB", free: "1.5 GiB" }));
    // 사용률도 함께 적힌다(기존 tooltip 뒤에 이어 붙는다).
    expect(chunk).toContain(t("monitor.strip.diskUtilization", { percent: 99.7 }));
  });

  it("부족 경고가 켜진 값을 반올림해 하한과 같은 2 GiB로 표시하지 않는다", () => {
    const chunk = diskHtml(withDisk(2 * GiB - 32 * 1024 ** 2));
    expect(chunk).toContain(t("monitor.strip.disk", { rw: "—", free: "&lt;2 GiB" }));
    expect(chunk).toContain(t("monitor.strip.diskLowDetail", { floor: "2 GiB", free: "&lt;2 GiB" }));
    expect(diskHtml(withDisk(2 * GiB))).toContain(t("monitor.strip.disk", { rw: "—", free: "2 GiB" }));
  });

  it("2 GiB 이상이면 붙이지 않는다 — 사용률이 80%를 넘더라도 강조는 기존 것뿐이다", () => {
    // 500 GiB 중 40 GiB 여유: 사용률 92%라 기존 80% 강조는 켜져 있다.
    const plenty = diskHtml(withDisk(40 * GiB));
    expect(plenty).toContain("strip-segment-high");
    expect(plenty).not.toContain("strip-segment-critical");
    expect(plenty).not.toContain(t("monitor.strip.diskLow"));
    // 경계: 하한과 같으면 정상.
    expect(diskHtml(withDisk(2 * GiB))).not.toContain("strip-segment-critical");
    expect(diskHtml(withDisk(2 * GiB - 1))).toContain("strip-segment-critical");
  });

  it("여유를 잴 수 없으면 부족하다고 하지 않는다", () => {
    const missing = withDisk(1 * GiB);
    missing.disks[0].free_bytes.value = null;
    expect(diskHtml(missing)).not.toContain("strip-segment-critical");
    const host = withDisk(1 * GiB);
    host.disks[0].free_bytes.quality = "unavailable";
    expect(diskHtml(host)).not.toContain("strip-segment-critical");
  });
});

// 08-pressure-relief §1: CPU 압력은 데몬의 히스테리시스 판정이라 값만으로는
// 읽을 수 없다 — RAM과 같은 자리에 문구로, 근거는 tooltip으로 보여 준다.
describe("resource strip CPU pressure", () => {
  it("shows the daemon's CPU pressure next to the cores, with its basis in the tooltip", () => {
    const host = sample(50);
    host.cpu_pressure = "WARNING";
    const cpu = segment(host, "CPU");
    expect(cpu.extra).toContain("압력 경고");
    expect(cpu.title).toContain(
      "CPU 압력: 사용 코어/전체 코어 비율 · 85% 경고 · 95% 위험 · 70% 이하 10초 지속 시 회복",
    );
    // 기존 출처 표기(measured/source)는 그대로 남는다.
    expect(cpu.title).toContain("test · measured");
    // RAM 압력(순간 분류)과는 서로 독립이다.
    expect(segment(host, "RAM").extra).toContain("압력 보통");
  });

  it("shows the normal label when the daemon reports NORMAL", () => {
    expect(segment(sample(50), "CPU").extra).toContain("압력 보통");
  });

  it("falls back to NORMAL when an older daemon omits cpu_pressure", () => {
    const { cpu_pressure: _omitted, ...withoutCpuPressure } = sample(50);
    expect(segment(withoutCpuPressure as HostSample, "CPU").extra).toContain("압력 보통");
  });
});

// RAM은 시스템 전체 물리 메모리(사용/전체)다. '사용'은 OS의 used_memory를
// 우선 쓰고(활성 모니터와 같음), 없는 옛 데몬만 total-available로 되돌린다.
describe("resource strip RAM basis", () => {
  it("uses the same RAM sample in the five-minute graph and the strip, including measured zero", () => {
    const graph = new GraphCollector();
    const host = sample(20);
    for (const used of [450, 0]) {
      host.physical_used_bytes = { ...metric(String(used)), source: "os" };
      graph.push(host);
      expect(graph.rings.ramUsedGiB.last).toBe(used / 1024 ** 3);
      expect(graph.metrics()?.ramUsedGiB).toMatchObject({ source: "os", quality: "measured" });
      expect(segment(host, "RAM").title).toContain(`사용률 ${used / 10}%`);
    }
  });

  it("estimates missing OS usage for older daemons and leaves a missing sample when available memory cannot be measured", () => {
    const graph = new GraphCollector();
    const host = sample(20);
    graph.push(host);
    expect(graph.rings.ramUsedGiB.last).toBe(200 / 1024 ** 3);
    expect(graph.metrics()?.ramUsedGiB?.quality).toBe("estimated");
    host.physical_available_bytes = { ...metric("800"), quality: "unavailable", reason: "no reading" };
    graph.push(host);
    expect(graph.rings.ramUsedGiB.last).toBeNull();
    expect(graph.metrics()?.ramUsedGiB?.unavailableReason).toBe("no reading");
    expect(segment(host, "RAM").title).toBe("no reading");
  });

  it("shows the daemon-reported used figure over total - available", () => {
    const host = sample(20); // available=800 → total-available=200
    host.physical_used_bytes = metric("450"); // OS used differs from 200
    const ram = segment(host, "RAM");
    expect(ram.title).toContain("시스템 전체 물리 메모리");
    // 450/1000 = 45% 사용률 (200/1000이 아니라).
    expect(ram.title).toContain("사용률 45%");
  });

  it("falls back to total - available when an older daemon omits physical_used_bytes", () => {
    const { physical_used_bytes: _omitted, ...legacy } = sample(20);
    // available=800 → used 200 → 20%.
    expect(segment(legacy as HostSample, "RAM").title).toContain("사용률 20%");
  });
});

// 08-pressure-relief §2: 양보가 걸려 있으면 CPU 압력 문구 옆에 그 수를 잇는다.
describe("resource strip yielded count", () => {
  afterEach(() => useWorkbenchStore.setState({ workloads: [] }));

  function withWorkloads(relief: Array<{ kind: "NONE" } | { kind: "YIELDED" }>): string {
    useWorkbenchStore.setState({
      workloads: relief.map((r, index) => ({
        workload_id: `w${index}`,
        session_id: `s${index}`,
        mode: "shell",
        state: "RUNNING",
        priority: 1,
        title: "zsh",
        cwd: "/w",
        program: "/bin/zsh",
        reservation_bytes: "0",
        cpu_slots: 1,
        enforcement: "observe",
        root_exited: false,
        cancel_requested: false,
        connection: "attached",
        relief: r.kind === "YIELDED" ? { kind: "YIELDED", since_ms: "1", manual: false, partial: false } : { kind: "NONE" },
        protected: false,
      })) as unknown as ReturnType<typeof useWorkbenchStore.getState>["workloads"],
    });
    return segment(sample(50), "CPU").extra;
  }

  it("양보 중인 세션 수를 압력 문구 뒤에 적는다", () => {
    const extra = withWorkloads([{ kind: "YIELDED" }, { kind: "NONE" }, { kind: "YIELDED" }]);
    expect(extra).toContain("압력 보통");
    expect(extra).toContain("양보 2");
  });

  it("양보가 없으면 아무것도 덧붙이지 않는다", () => {
    expect(withWorkloads([{ kind: "NONE" }])).not.toContain("양보");
  });
});

// 08-pressure-relief §5: 가드가 일시정지한 작업 수 — 큐 서랍 토글(관리 N 실행
// · N 대기)에 이어 붙는다. 정지된 백그라운드 탭은 활동 점이 꺼지므로 이 배지가
// 사용자가 볼 수 있는 유일한 상시 단서다.
describe("resource strip suspended count", () => {
  afterEach(() => useWorkbenchStore.setState({ workloads: [] }));

  function htmlWithGuard(guards: Array<"NONE" | "SUSPENDED">): string {
    useWorkbenchStore.setState({
      workloads: guards.map((kind, index) => ({
        workload_id: `w${index}`,
        session_id: `s${index}`,
        mode: "shell",
        state: "RUNNING",
        priority: 1,
        title: "zsh",
        cwd: "/w",
        program: "/bin/zsh",
        reservation_bytes: "0",
        cpu_slots: 1,
        enforcement: "observe",
        root_exited: false,
        cancel_requested: false,
        connection: "attached",
        relief: { kind: "NONE" },
        protected: false,
        guard: kind === "SUSPENDED"
          ? { kind: "SUSPENDED", since_ms: "1", reason: "cpu_limit", manual: false, partial: false }
          : { kind: "NONE" },
      })) as unknown as ReturnType<typeof useWorkbenchStore.getState>["workloads"],
    });
    useWorkbenchStore.setState({ host: sample(50) });
    return renderToStaticMarkup(<ResourceStrip />);
  }

  it("가드가 정지한 작업 수를 큐 토글에 경고색으로 적는다", () => {
    const html = htmlWithGuard(["SUSPENDED", "NONE", "SUSPENDED"]);
    expect(html).toContain("strip-suspended");
    expect(html).toContain(t("monitor.strip.suspended", { n: 2 }));
    expect(html).toContain(t("monitor.strip.suspendedTitle", { n: 2 }));
  });

  it("정지가 없으면 배지를 그리지 않는다", () => {
    const html = htmlWithGuard(["NONE"]);
    expect(html).not.toContain("strip-suspended");
    // 구 데몬처럼 guard 필드 자체가 없어도 세지 않는다.
    const htmlLegacy = (() => {
      const workloads = [
        { workload_id: "w0", session_id: "s0", mode: "shell", state: "RUNNING" },
      ] as unknown as ReturnType<typeof useWorkbenchStore.getState>["workloads"];
      useWorkbenchStore.setState({ workloads });
      return renderToStaticMarkup(<ResourceStrip />);
    })();
    expect(htmlLegacy).not.toContain("strip-suspended");
  });
});

describe("ResourceStrip 빌드·시험", () => {
  afterEach(() => useWorkbenchStore.setState({ workloads: [] }));

  it("이 컴퓨터의 터미널에서 도는 빌드·시험 이름을 적고, 없거나 다른 호스트의 것이면 적지 않는다", () => {
    const render = (workloads: unknown[]) => {
      useWorkbenchStore.setState({ host: sample(10), workloads: workloads as never });
      return renderToStaticMarkup(<ResourceStrip />);
    };
    const shell = { workload_id: "w1", mode: "shell", state: "RUNNING" };
    const html = render([{ ...shell, heavy_task: "cargo" }, { ...shell, workload_id: "w2", heavy_task: "vitest" }]);
    const text = t("monitor.strip.heavy", { tasks: "cargo, vitest" });
    expect(html).toContain(`title="${t("monitor.strip.heavyTitle")}"> · ${text}</span>`);
    expect(html).toContain(`hidden="">${t("monitor.strip.noAgents")} · ${text}</span>`);
    for (const workloads of [[shell], [{ ...shell, heavy_task: "cargo", hostId: "build-box" }]]) {
      expect(render(workloads)).not.toContain(t("monitor.strip.heavyTitle"));
    }
  });
});

describe("ResourceStrip 에이전트 요약", () => {
  afterEach(() => useWorkbenchStore.setState({ panes: {}, workloads: [], queue: [] }));

  function livePane(leafId: string, agent: string | null, extra: Record<string, unknown> = {}) {
    return {
      leafId, viewId: `v-${leafId}`, sessionId: `s-${leafId}`, workloadId: `w-${leafId}`,
      title: "zsh", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false,
      agent: agent ? { agent, pid: 1, detected_at_ms: 1, ...extra } : null,
    };
  }

  it("감지한 에이전트 합계와 활동 수만 표시하고 종류별 수는 툴팁에 둔다", () => {
    useWorkbenchStore.setState({
      host: sample(10),
      panes: {
        a: livePane("a", "claude", { session_status: "busy" }),
        b: livePane("b", "claude", { model: "glm-5.3", session_status: "waiting" }),
        c: livePane("c", "codex"),
        d: livePane("d", null),
        e: livePane("e", "kimi", { provider: "Kimi Code" }),
        f: livePane("f", "kimi", { provider: "Kimi Code" }),
      } as never,
      workloads: [],
      queue: [],
    });
    const html = renderToStaticMarkup(<ResourceStrip />);
    expect(html).toContain('<span>AI 5</span><span class="strip-agents-working">▶1</span><span class="strip-agents-waiting">!1</span></button>');
    expect(html).toContain('title="AI 5 (Claude Code 1 · Z.ai 1 · Codex 1 · Kimi Code 2)');
    expect(html).toContain(t("monitor.strip.agentsWorking", { n: 1 }));
    expect(html).toContain(t("monitor.strip.agentsWaiting", { n: 1 }));
    expect(html).not.toContain(t("monitor.strip.managed", { running: 0, queued: 0 }));
  });

  it("에이전트가 없으면 없다고 적고, 관리 실행이 있으면 그 수를 덧붙인다", () => {
    useWorkbenchStore.setState({
      host: sample(10),
      panes: { d: livePane("d", null) } as never,
      workloads: [{ workload_id: "m1", mode: "managed", state: "RUNNING" }] as never,
      queue: [],
    });
    const html = renderToStaticMarkup(<ResourceStrip />);
    expect(html).toContain(t("monitor.strip.noAgents"));
    expect(html).toContain(t("monitor.strip.managed", { running: 1, queued: 0 }));
  });
});

describe("ResourceStrip 좁은 창: 평상시 압력 문구만 먼저 뺄 수 있게 표시한다", () => {
  /** 평상시 문구로 표시된(strip-segment-quiet) 항목의 라벨. */
  function quietSegments(host: HostSample): string[] {
    useWorkbenchStore.setState({ host, workloads: [] });
    const html = renderToStaticMarkup(<ResourceStrip />);
    return [...html.matchAll(/<span class="strip-segment[^"]*strip-segment-quiet"[^>]*><span class="strip-label">(\w+)</g)].map((m) => m[1]);
  }

  it("압력이 보통이면 CPU·RAM 항목을 평상시 문구로 표시한다 — Disk·NET은 압력 문구가 없다", () => {
    expect(quietSegments(sample(30))).toEqual(["CPU", "RAM"]);
  });

  it("높음·위험이면 그 항목의 압력 문구는 좁은 창에서도 남는다", () => {
    expect(quietSegments({ ...sample(30), pressure: "CRITICAL", cpu_pressure: "WARNING" })).toEqual([]);
    expect(quietSegments({ ...sample(30), pressure: "WARNING" })).toEqual(["CPU"]);
  });
});
