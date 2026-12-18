import type { InterfaceSample } from "../../generated/InterfaceSample";
import type { Metric } from "../../generated/Metric";
import { metricNumber } from "./format";

/** A host's network rates, added up the way the daemon's default aggregate is. */
export interface NetworkTotal {
  rx: Metric<number>;
  tx: Metric<number>;
  /** The busiest interface, then "+n" when n others carry traffic too; "" while all are idle. */
  label: string;
  /** The added-up interfaces' names, sorted: it changes when the set does, not with list order. */
  key: string;
}

/**
 * Links whose bytes a physical link counts again: VPN and other tunnels, bridges and
 * shared links (Internet Sharing `ap1`, bonds, VLANs), VM and container links (Windows
 * "vEthernet" too), packet taps. Adding them up showed about twice the traffic while a
 * VPN was on. AirDrop's `awdl0`/`llw0` carry their own bytes and stay counted.
 * shortcut: names only, so a renamed link (a WireGuard tunnel called "office", a
 * Windows adapter's own name) still adds up; move this to the daemon sampler, which
 * can ask the OS for the link type, once `sampler.rs` is free to change.
 */
const DUPLICATING_LINK =
  /^(utun|ipsec|ppp|gif|stf|tun|tap|wg|tailscale|zt|zerotier|ap\d|bridge|br-|br\d|vmbr|virbr|bond|team|vlan|vmenet|vmnet|feth|vnet|veth|docker|podman|cni|flannel|cali|lxcbr|lxdbr|vboxnet|virtualbox|vmware|pktap|iptap)/i;

/**
 * Adds up the physical interfaces, the contract's default aggregate
 * (`InterfaceSample.is_loopback`: loopback and virtual interfaces are left out).
 * The daemon flags only loopback, so tunnels and bridges are told apart by name here.
 * It lists interfaces in hash order, so "the first non-loopback one" was arbitrary:
 * on a Mac an idle `anpi0` while `en0` carried the traffic.
 */
export function networkTotal(interfaces: readonly InterfaceSample[]): NetworkTotal | null {
  const nonLoopback = interfaces.filter((link) => !link.is_loopback);
  if (nonLoopback.length === 0) return null;
  // A VLAN such as eth0.100 repeats traffic counted by eth0. Keep it when
  // the parent is absent, including in a namespace exposing only the VLAN.
  const names = new Set(nonLoopback.map(link => link.name));
  const distinct = nonLoopback.filter(({ name }) => {
    const vlan = /^(.+)\.(\d{1,4})$/.exec(name);
    return !vlan || Number(vlan[2]) > 4094 || !names.has(vlan[1]);
  });
  const physical = distinct.filter((link) => !DUPLICATING_LINK.test(link.name));
  // A host that lists nothing else still shows its traffic rather than none.
  const links = physical.length > 0 ? physical : distinct;
  const traffic = (link: InterfaceSample) =>
    (metricNumber(link.rx_bytes_per_sec) ?? 0) + (metricNumber(link.tx_bytes_per_sec) ?? 0);
  const busy = links.filter((link) => traffic(link) > 0).sort((a, b) =>
    traffic(b) - traffic(a) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    rx: sumRates(links.map((link) => link.rx_bytes_per_sec)),
    tx: sumRates(links.map((link) => link.tx_bytes_per_sec)),
    label: busy.length === 0 ? "" : busy.length === 1 ? busy[0].name : `${busy[0].name} +${busy.length - 1}`,
    key: links.map((link) => link.name).sort().join("\n"),
  };
}

/** The daemon aggregate's quality rule: estimated once any part is not a measured value. */
function sumRates(rates: Metric<number>[]): Metric<number> {
  const values = rates.map((rate) => metricNumber(rate));
  const first = values.findIndex((value) => value !== null);
  // Nothing to add up (the first sample, for one): keep a rate's own reason.
  if (first < 0) {
    const rate = rates.find(item => item.reason?.trim()) ?? rates[0];
    return { ...rate, value: null, quality: "unavailable" };
  }
  const sum = values.reduce<number>((total, value) => total + (value ?? 0), 0);
  const degraded = rates.filter((rate, i) => values[i] === null || rate.quality !== "measured").length;
  const { source } = rates[first];
  return degraded === 0
    ? { value: sum, source, quality: "measured", reason: null }
    : { value: sum, source, quality: "estimated", reason: `${degraded} of ${rates.length} interfaces unavailable or estimated` };
}
