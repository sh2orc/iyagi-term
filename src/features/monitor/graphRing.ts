/**
 * In-memory 5-minute resource graphs: fixed 300-sample rings
 * (defaults.json graph_samples). Kept OUTSIDE the zustand store — the store
 * holds only the latest selected sample (04-ui.md §4).
 */

import type { DiskSample } from "../../generated/DiskSample";
import type { HostSample } from "../../generated/HostSample";
import type { Metric } from "../../generated/Metric";
import { t } from "../../i18n";
import { metricNumber } from "./format";
import { usedPhysicalMemory } from "./headroom";
import { journalDisk } from "./journalDisk";
import { networkTotal } from "./networkTotal";

export const GRAPH_SAMPLES = 300;

export class SampleRing {
  private readonly values: Array<number | null> = [];
  private readonly capacity: number;

  constructor(capacity = GRAPH_SAMPLES) {
    this.capacity = capacity;
  }

  push(value: number | null): void {
    this.values.push(value);
    if (this.values.length > this.capacity) this.values.shift();
  }

  toArray(): Array<number | null> {
    return [...this.values];
  }

  clear(): void {
    this.values.length = 0;
  }

  get length(): number {
    return this.values.length;
  }

  get last(): number | null {
    return this.values.length > 0 ? this.values[this.values.length - 1] : null;
  }
}

export type GraphMetricKey = "cpuCores" | "ramUsedGiB" | "netRxBytesPerSec" | "netTxBytesPerSec" | "diskFreeGiB";

export interface GraphMetricMeta {
  label: string;
  unit: string;
  source: string | null;
  quality: string | null;
  unavailableReason: string | null;
  /** 세로축 위끝 = 전체 용량(코어 수·전체 메모리·디스크 용량, 같은 단위). null이면 그 구간의 최고값(NET). */
  scaleMax: number | null;
}

type Listener = () => void;

export class GraphCollector {
  readonly rings: Record<GraphMetricKey, SampleRing>;
  private readonly listeners = new Set<Listener>();
  private meta: Record<GraphMetricKey, GraphMetricMeta> | null = null;
  /** `NetworkTotal.key`: a new set of interfaces starts the NET lines anew. */
  private interfaceKey: string | null = null;
  private diskMount: string | null = null;

  constructor(capacity = GRAPH_SAMPLES) {
    const make = () => new SampleRing(capacity);
    this.rings = {
      cpuCores: make(),
      ramUsedGiB: make(),
      netRxBytesPerSec: make(),
      netTxBytesPerSec: make(),
      diskFreeGiB: make(),
    };
  }

  push(sample: HostSample, journalMount: string | null = null): void {
    const GiB = 1024 ** 3;
    const ramUsed = usedPhysicalMemory(sample);

    const net = networkTotal(sample.interfaces);
    if (net && net.key !== this.interfaceKey) {
      this.rings.netRxBytesPerSec.clear();
      this.rings.netTxBytesPerSec.clear();
      this.interfaceKey = net.key;
    }
    this.rings.cpuCores.push(metricNumber(sample.cpu_cores_used));
    this.rings.ramUsedGiB.push(ramUsed.value !== null ? ramUsed.value / GiB : null);
    this.rings.netRxBytesPerSec.push(net ? metricNumber(net.rx) : null);
    this.rings.netTxBytesPerSec.push(net ? metricNumber(net.tx) : null);
    const totalBytes = metricNumber(sample.physical_total_bytes);
    this.meta = {
      cpuCores: metricMeta(() => t("monitor.graph.cpu"), sample.cpu_cores_used, sample.logical_cpu_count),
      ramUsedGiB: metricMeta(() => t("monitor.graph.ram"), ramUsed, totalBytes !== null ? totalBytes / GiB : null, "GiB"),
      netRxBytesPerSec: net
        ? metricMeta(`NET ↓ ${net.label ? `${net.label} ` : ""}(B/s)`, net.rx)
        : metricMeta("NET ↓"),
      netTxBytesPerSec: net
        ? metricMeta(`NET ↑ ${net.label ? `${net.label} ` : ""}(B/s)`, net.tx)
        : metricMeta("NET ↑"),
      diskFreeGiB: this.recordDisk(journalDisk(sample.disks, journalMount)),
    };
    for (const listener of this.listeners) listener();
  }

  // Host information can arrive after the first sample. Switch only the disk series.
  refreshDisk(sample: HostSample, journalMount: string | null): void {
    const disk = journalDisk(sample.disks, journalMount);
    if (!this.meta || !disk || disk.mount === this.diskMount) return;
    this.meta = { ...this.meta, diskFreeGiB: this.recordDisk(disk) };
    for (const listener of this.listeners) listener();
  }

  private recordDisk(disk: DiskSample | undefined): GraphMetricMeta {
    const GiB = 1024 ** 3;
    if (disk && disk.mount !== this.diskMount) {
      this.rings.diskFreeGiB.clear();
      this.diskMount = disk.mount;
    }

    const diskFreeBytes = disk ? metricNumber(disk.free_bytes) : null;
    this.rings.diskFreeGiB.push(diskFreeBytes !== null ? diskFreeBytes / GiB : null);

    const capacityBytes = disk ? metricNumber(disk.capacity_bytes) : null;
    const mount = disk?.mount;
    return metricMeta(
      () => mount === undefined ? t("monitor.graph.diskFree") : t("monitor.graph.diskFreeMount", { mount }),
      disk?.free_bytes,
      capacityBytes !== null ? capacityBytes / GiB : null,
    );
  }

  metrics(): Record<GraphMetricKey, GraphMetricMeta> | null {
    return this.meta;
  }

  subscribe(listener: Listener): { dispose(): void } {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  }
}

// 정지한 그래프에서도 언어를 바꿀 수 있다. 표본 정보는 고정하고 문구는 읽을 때 번역한다.
function metricMeta(
  label: string | (() => string),
  metric?: Metric<number | string>,
  scaleMax: number | null = null,
  unit = "",
): GraphMetricMeta {
  const source = metric?.source ?? null;
  const reason = metric?.reason;
  const unavailable = metric?.value === null || metric?.quality === "unavailable";
  return {
    get label() { return typeof label === "string" ? label : label(); },
    unit,
    source,
    quality: metric?.quality ?? null,
    get unavailableReason() {
      if (source === null) return t("monitor.graph.noMetrics");
      return unavailable ? (reason ?? t("monitor.graph.cannotMeasure", { source })) : null;
    },
    scaleMax: scaleMax !== null && Number.isFinite(scaleMax) && scaleMax > 0 ? scaleMax : null,
  };
}

/** App-wide singleton (module scope, outside React state). */
export const resourceHistory = new GraphCollector();
