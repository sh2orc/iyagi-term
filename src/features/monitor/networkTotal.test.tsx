import { afterEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { HostSample } from "../../generated/HostSample";
import type { InterfaceSample } from "../../generated/InterfaceSample";
import type { Metric } from "../../generated/Metric";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { formatGiB } from "./format";
import { GraphCollector } from "./graphRing";
import { networkTotal } from "./networkTotal";
import { ResourceStrip } from "./ResourceStrip";

// SSR normally reads Zustand's initial snapshot; select the test's current sample.
vi.mock("../../store/workbenchStore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../store/workbenchStore")>();
  const store = actual.useWorkbenchStore;
  return { ...actual, useWorkbenchStore: Object.assign((selector: (state: ReturnType<typeof store.getState>) => unknown) => selector(store.getState()), store) };
});

const rate = (value: number | null, quality: Metric<number>["quality"] = "measured", reason: string | null = null): Metric<number> =>
  ({ value, source: "sysinfo", quality, reason });
const link = (name: string, rx: number, tx: number, is_loopback = false): InterfaceSample =>
  ({ name, is_loopback, rx_bytes_per_sec: rate(rx), tx_bytes_per_sec: rate(tx) });

/** A real Mac's list in the daemon's (hash) order, 2026-12-12: the traffic is on en0, last. */
const MAC_ORDER = [
  "anpi0", "gif0", "en3", "en2", "ap1", "utun4", "lo0", "utun3", "anpi1", "en1",
  "awdl0", "utun0", "utun2", "stf0", "en4", "utun1", "llw0", "bridge0", "en0",
];
function macInterfaces(): InterfaceSample[] {
  return MAC_ORDER.map((name) =>
    name === "en0" ? link(name, 7916.5, 20946.3) : name === "lo0" ? link(name, 342.9, 342.9, true) : link(name, 0, 0));
}
function host(interfaces: InterfaceSample[]): HostSample {
  const measured = <T,>(value: T): Metric<T> => ({ value, source: "sysinfo", quality: "measured", reason: null });
  return {
    monotonic_ms: 1000, logical_cpu_count: 8, cpu_cores_used: measured(1),
    physical_total_bytes: measured("4096"), physical_available_bytes: measured("1024"), swap_used_bytes: measured("0"),
    pressure: "NORMAL", cpu_pressure: "NORMAL", disks: [], interfaces,
  };
}
/** The NET segment of the status strip as plain text. */
function netSegment(sample: HostSample): string {
  useWorkbenchStore.setState({ host: sample });
  const html = renderToStaticMarkup(<ResourceStrip />);
  const chunk = html.split('<span class="strip-segment').slice(1).find((part) => part.includes('<span class="strip-label">NET</span>'));
  if (!chunk) throw new Error("NET segment not rendered");
  // NET is the last segment of the metrics button; what follows belongs to other controls.
  return chunk.split("</button>")[0].replace(/^[^>]*>/, "").replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
}
afterEach(() => useWorkbenchStore.setState({ host: null }));

/** The same Mac with a VPN up: the tunnel's bytes are the ones en0 already carries, encrypted. */
function withVpn(): InterfaceSample[] {
  return macInterfaces().map((it) => (it.name === "utun4" ? link("utun4", 1000, 2000) : it));
}

describe("networkTotal", () => {
  it("adds up the physical interfaces, whatever the list order, and names the busiest", () => {
    const total = networkTotal(macInterfaces())!;
    expect(total.rx).toEqual(rate(7916.5));
    expect(total.tx).toEqual(rate(20946.3));
    expect(total.label).toBe("en0");
    const wired = macInterfaces().map((it) => (it.name === "en1" ? link("en1", 1000, 2000) : it));
    const both = networkTotal(wired)!;
    expect([both.rx.value, both.tx.value, both.label]).toEqual([8916.5, 22946.3, "en0 +1"]);
  });

  it("leaves out a VPN tunnel's bytes instead of counting them twice", () => {
    const total = networkTotal(withVpn())!;
    expect([total.rx.value, total.tx.value, total.label]).toEqual([7916.5, 20946.3, "en0"]);
  });

  it("keeps the key for another order or a new tunnel or bridge, and changes it for a new physical link", () => {
    const key = networkTotal(macInterfaces())!.key;
    expect(networkTotal([...macInterfaces()].reverse())!.key).toBe(key);
    expect(networkTotal([...macInterfaces(), link("utun5", 0, 0), link("bridge100", 0, 0)])!.key).toBe(key);
    expect(networkTotal([...macInterfaces(), link("en5", 0, 0)])!.key).not.toBe(key);
  });

  it("is estimated when a counted part has no value, and keeps the reason when none has", () => {
    const fresh = macInterfaces().map((it) =>
      it.name === "en3" ? { ...it, rx_bytes_per_sec: rate(null, "unavailable", "first sample") } : it);
    expect(networkTotal(fresh)!.rx).toEqual({
      value: 7916.5, source: "sysinfo", quality: "estimated", reason: "1 of 9 interfaces unavailable or estimated",
    });
    // A tunnel that just came up has no rate yet; it is not counted, so the total stays measured.
    const newTunnel = macInterfaces().map((it) =>
      it.name === "utun4" ? { ...it, rx_bytes_per_sec: rate(null, "unavailable", "first sample") } : it);
    expect(networkTotal(newTunnel)!.rx).toEqual(rate(7916.5));
    const first = macInterfaces().map((it) => ({ ...it, rx_bytes_per_sec: rate(null, "unavailable", "first sample") }));
    expect(networkTotal(first)!.rx).toEqual(rate(null, "unavailable", "first sample"));
  });

  it("has no total without a non-loopback interface, and no name while all are idle", () => {
    expect(networkTotal([link("lo0", 5, 5, true)])).toBeNull();
    expect(networkTotal([link("en0", 0, 0), link("en1", 0, 0)])!.label).toBe("");
  });

  it("adds up the tunnels when a host lists nothing else", () => {
    const total = networkTotal([link("lo0", 5, 5, true), link("tun0", 300, 100)])!;
    expect([total.rx.value, total.tx.value, total.label]).toEqual([300, 100, "tun0"]);
  });

  it("tells physical links from tunnels, bridges and VM links on Linux, Windows and macOS hosts", () => {
    const counted = (names: string[]) => networkTotal(names.map((name) => link(name, 1, 1)))!.key.split("\n");
    // A Linux host with Docker, libvirt, Kubernetes and VPNs.
    expect(counted([
      "eth0", "eno1", "enp3s0", "wlp2s0", "wwan0", "docker0", "veth1a2b3c", "br-5f3e2a", "br0", "virbr0", "vnet3",
      "vmbr0", "tun0", "tap0", "wg0", "tailscale0", "ztabc12345", "cni0", "flannel.1", "cali1234", "bond0", "vlan100", "ppp0",
    ])).toEqual(["eno1", "enp3s0", "eth0", "wlp2s0", "wwan0"]);
    // Windows lists adapters by their friendly names.
    expect(counted([
      "Ethernet", "Wi-Fi", "vEthernet (WSL)", "Tailscale", "ZeroTier One [8056c2e21c000001]",
      "VirtualBox Host-Only Network", "VMware Network Adapter VMnet8",
    ])).toEqual(["Ethernet", "Wi-Fi"]);
    // macOS VM networking, Internet Sharing and a packet tap; AirDrop's links carry their own bytes.
    expect(counted([
      "en0", "en5", "awdl0", "llw0", "anpi0", "vmenet0", "bridge100", "feth0", "vmnet8", "ipsec0", "ap1", "pktap0",
    ])).toEqual(["anpi0", "awdl0", "en0", "en5", "llw0"]);
  });
});

it("상위 인터페이스와 VLAN이 함께 보고되어도 NET 전송량과 그래프 기록을 유지한다", () => {
  const parent = link("eth0", 8192, 4096);
  const vlan = link("eth0.100", 8192, 4096);
  const before = host([parent]);
  const after = host([vlan, parent]);
  expect(netSegment(after)).toBe(netSegment(before));

  const graph = new GraphCollector();
  graph.push(before);
  graph.push(after);
  expect(graph.rings.netRxBytesPerSec.toArray()).toEqual([8192, 8192]);
  expect(graph.rings.netTxBytesPerSec.toArray()).toEqual([4096, 4096]);
});

it("상위 인터페이스가 없는 VLAN과 별도 회선은 합산한다", () => {
  const total = networkTotal([link("eth0.100", 300, 100), link("eth1", 40, 20)])!;
  expect([total.rx.value, total.tx.value, total.label]).toEqual([340, 120, "eth0.100 +1"]);
});

it("본딩 인터페이스만 있는 경우에도 여러 VLAN의 트래픽을 다시 더하지 않는다", () => {
  const total = networkTotal([link("bond0", 600, 120), link("bond0.10", 300, 80), link("bond0.20", 200, 40)])!;
  expect([total.rx.value, total.tx.value, total.label]).toEqual([600, 120, "bond0"]);
});

it("keeps the NET label stable when equally busy interfaces arrive in a different order", () => {
  const a = link("en0", 300, 100);
  const b = link("en1", 100, 300);
  const first = netSegment(host([a, b]));
  expect(first).toContain("en0 +1");
  expect(netSegment(host([b, a]))).toBe(first);
  expect(netSegment(host([a, link("en1", 100, 301)]))).toContain("en1 +1");
});

it("the status strip shows the host's network rate, not the first listed interface's", () => {
  const physical = `NET ↓ ${formatGiB(7916.5)}/s ↑ ${formatGiB(20946.3)}/s · en0`;
  expect(netSegment(host(macInterfaces()))).toBe(physical);
  expect(netSegment(host(withVpn()))).toBe(physical);
  expect(netSegment(host([link("en0", 0, 0), link("lo0", 9, 9, true)]))).toBe("NET ↓ 0 B/s ↑ 0 B/s");
});

it("상태 표시줄도 1 B/s 미만인 실제 전송량을 0으로 접지 않는다", () => {
  // 그래프 drawer(formatBytesPerSec)와 같은 값은 같은 글자로 보인다 — 0.4 B/s는 "0 B/s"가 아니다.
  expect(netSegment(host([link("en0", 0.4, 0)]))).toBe("NET ↓ &lt;1 B/s ↑ 0 B/s · en0");
});

it("the graph records the host's network rate and restarts it only when the physical set changes", () => {
  const graph = new GraphCollector();
  graph.push(host(macInterfaces()));
  expect(graph.metrics()?.netRxBytesPerSec.label).toBe("NET ↓ en0 (B/s)");
  graph.push(host([...macInterfaces()].reverse()));
  expect(graph.rings.netRxBytesPerSec.toArray()).toEqual([7916.5, 7916.5]);
  expect(graph.rings.netTxBytesPerSec.toArray()).toEqual([20946.3, 20946.3]);
  // A VPN coming up neither doubles the line nor restarts it.
  graph.push(host([...withVpn(), link("utun5", 100, 0)]));
  expect(graph.rings.netRxBytesPerSec.toArray()).toEqual([7916.5, 7916.5, 7916.5]);
  expect(graph.metrics()?.netRxBytesPerSec.label).toBe("NET ↓ en0 (B/s)");
  graph.push(host([...macInterfaces(), link("en5", 100, 0)]));
  expect(graph.rings.netRxBytesPerSec.toArray()).toEqual([8016.5]);
  expect(graph.metrics()?.netRxBytesPerSec.label).toBe("NET ↓ en0 +1 (B/s)");
  graph.push(host([link("en0", 0, 0)]));
  expect(graph.metrics()?.netTxBytesPerSec.label).toBe("NET ↑ (B/s)");
});
