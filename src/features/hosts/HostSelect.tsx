import { useId, useMemo, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { LOCAL_HOST_ID, type HostClientManager, type HostDescriptor } from "../bridge/hostClients";
export const AUTO_HOST_ID = "__auto__";
export const AUTO_ARM64_HOST_ID = "__auto_aarch64__";
export const AUTO_X64_HOST_ID = "__auto_x86_64__";
export const AUTO_TWO_CPU_HOST_ID = "__auto_two_cpu__";
export const AUTO_GPU_HOST_ID = "__auto_gpu_v1__";
export const AUTO_FOUR_GIB_HOST_ID = "__auto_four_gib__";
export const AUTO_JOURNAL_GIB_HOST_ID = "__auto_journal_gib__";
export const AUTO_COMBINED_HOST_ID = "__auto_gpu_cpu_memory_journal_v1__";
export const AUTO_CUSTOM_HOST_ID = "__auto_custom_resources__";

export function isAutoHostId(id: string): boolean {
  return id === AUTO_HOST_ID || id === AUTO_ARM64_HOST_ID || id === AUTO_X64_HOST_ID || id === AUTO_TWO_CPU_HOST_ID || id === AUTO_GPU_HOST_ID || id === AUTO_FOUR_GIB_HOST_ID || id === AUTO_JOURNAL_GIB_HOST_ID || id === AUTO_COMBINED_HOST_ID || id === AUTO_CUSTOM_HOST_ID;
}

export function automaticJournalBytes(id: string): number | undefined {
  return id === AUTO_JOURNAL_GIB_HOST_ID || id === AUTO_COMBINED_HOST_ID ? 1024 ** 3 : undefined;
}

export function automaticMemoryBytes(id: string): number | undefined {
  return id === AUTO_FOUR_GIB_HOST_ID || id === AUTO_COMBINED_HOST_ID ? 4 * 1024 ** 3 : undefined;
}

export function automaticGpu(id: string): boolean {
  return id === AUTO_GPU_HOST_ID || id === AUTO_COMBINED_HOST_ID;
}

export function automaticCpuSlots(id: string): number | undefined {
  return id === AUTO_TWO_CPU_HOST_ID || id === AUTO_COMBINED_HOST_ID ? 2 : undefined;
}

export function automaticArchitecture(id: string): "aarch64" | "x86_64" | undefined {
  if (id === AUTO_ARM64_HOST_ID) return "aarch64";
  if (id === AUTO_X64_HOST_ID) return "x86_64";
  return undefined;
}

/** 선택 목록과 대기열 모두 이름이 겹칠 때만 주소를, 주소도 겹치면 ID까지 표시한다. */
export function formatHostLabel(host: HostDescriptor, hosts: readonly HostDescriptor[], reservedLabels: readonly string[]): string {
  const sameName = hosts.filter((other) => other.name === host.name);
  const needsAddress = sameName.length > 1 || reservedLabels.includes(host.name);
  const sameAddress = sameName.some((other) => other.host_id !== host.host_id && other.direct_addr === host.direct_addr);
  return displayLabel(host, needsAddress, sameAddress, label => hosts.some(other => other.name === label));
}

function displayLabel(
  host: HostDescriptor, needsAddress: boolean, sameAddress: boolean, isHostName: (label: string) => boolean,
): string {
  if (!needsAddress) return host.name;
  let label = `${host.name} — ${host.direct_addr}`;
  if (sameAddress) label += ` (${host.host_id})`;
  // 주소나 ID를 붙인 표시명 자체가 다른 호스트의 이름일 수도 있다.
  while (isHostName(label)) label += ` (${host.host_id})`;
  return label;
}

/** 같은 이름의 주소별 개수를 한 번만 세어 대기열과 선택 목록에서 사용한다. */
export function buildHostLabels(hosts: readonly HostDescriptor[], reservedLabels: readonly string[]): Map<string, string> {
  const addresses = new Map<string, Map<string, number>>();
  for (const { name, direct_addr } of hosts) {
    const counts = addresses.get(name) ?? new Map<string, number>();
    counts.set(direct_addr, (counts.get(direct_addr) ?? 0) + 1);
    addresses.set(name, counts);
  }
  const labels = new Map<string, string>();
  const isHostName = (label: string) => addresses.has(label);
  for (const host of hosts) {
    const counts = addresses.get(host.name)!;
    const shared = counts.get(host.direct_addr)! > 1;
    const label = displayLabel(host, shared || counts.size > 1 || reservedLabels.includes(host.name), shared, isHostName);
    labels.set(host.host_id, label);
  }
  return labels;
}

export function HostSelect({ manager, value, onChange, allowLocal = true, allowAuto = false, disabled = false, ariaLabel }: {
  manager: HostClientManager;
  value: string;
  onChange(hostId: string): void;
  allowLocal?: boolean;
  allowAuto?: boolean;
  disabled?: boolean;
  ariaLabel?: string;
}): JSX.Element | null {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const detailId = useId();
  const combinedLabel = `${t("hosts.auto")} · CPU × 2 · RAM 4 GiB · GPU × 1 · Journal 1 GiB`;
  const { labels, options } = useMemo(() => {
    const reservedLabels = [
      ...(allowLocal ? [t("hosts.local")] : []),
      ...(allowAuto ? [t("hosts.auto"), t("hosts.customResources"), `${t("hosts.auto")} · ARM64`, `${t("hosts.auto")} · x86-64`, `${t("hosts.auto")} · CPU × 2`, `${t("hosts.auto")} · GPU × 1`, `${t("hosts.auto")} · RAM 4 GiB`, `${t("hosts.auto")} · Journal 1 GiB`, combinedLabel] : []),
    ];
    const labels = buildHostLabels(hosts, reservedLabels);
    const options = hosts.map(host =>
      <option key={host.host_id} value={host.host_id}>{labels.get(host.host_id)}</option>);
    return { labels, options };
  }, [hosts, allowLocal, allowAuto, t, combinedLabel]);
  if (!allowLocal && hosts.length === 0) return null;
  const selectedHost = hosts.find((host) => host.host_id === value);
  const label = ariaLabel ?? t("hosts.select");
  const local = value === LOCAL_HOST_ID;
  return (
    // 좁은 창의 상단에서는 이 컴퓨터가 아이콘만 남는다(hosts.css) — 무엇인지 툴팁으로 읽을 수 있게 한다.
    <span className={local ? "host-select-control is-local" : "host-select-control"} title={local ? `${label}: ${t("hosts.local")}` : undefined}>
      <select
        className="host-select"
        aria-label={label}
        aria-describedby={selectedHost ? detailId : undefined}
        title={selectedHost ? labels.get(value) : value === AUTO_COMBINED_HOST_ID ? combinedLabel : undefined}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value)}
      >
        {allowLocal ? <option value={LOCAL_HOST_ID}>{t("hosts.local")}</option> : null}
        {value && !local && !isAutoHostId(value) && !selectedHost ? (
          <option value={value} disabled>{t("hosts.notConnected")} · {value}</option>
        ) : null}
        {allowAuto ? <option value={AUTO_HOST_ID}>{t("hosts.auto")}</option> : null}
        {allowAuto ? <option value={AUTO_ARM64_HOST_ID}>{t("hosts.auto")} · ARM64</option> : null}
        {allowAuto ? <option value={AUTO_X64_HOST_ID}>{t("hosts.auto")} · x86-64</option> : null}
        {allowAuto ? <option value={AUTO_TWO_CPU_HOST_ID}>{t("hosts.auto")} · CPU × 2</option> : null}
        {allowAuto ? <option value={AUTO_GPU_HOST_ID}>{t("hosts.auto")} · GPU × 1</option> : null}
        {allowAuto ? <option value={AUTO_FOUR_GIB_HOST_ID}>{t("hosts.auto")} · RAM 4 GiB</option> : null}
        {allowAuto ? <option value={AUTO_JOURNAL_GIB_HOST_ID}>{t("hosts.auto")} · Journal 1 GiB</option> : null}
        {allowAuto ? <option value={AUTO_COMBINED_HOST_ID}>{combinedLabel}</option> : null}
        {allowAuto ? <option value={AUTO_CUSTOM_HOST_ID}>{t("hosts.customResources")}</option> : null}
        {options}
      </select>
      {local ? (
        <svg className="host-select-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="4" width="18" height="12" rx="1.5" />
          <path d="M12 16v4M8 20h8" />
        </svg>
      ) : null}
      {selectedHost ? (
        <span id={detailId} className="host-select-detail">
          {selectedHost.name} · {selectedHost.direct_addr} · {selectedHost.host_id}
        </span>
      ) : null}
    </span>
  );
}
