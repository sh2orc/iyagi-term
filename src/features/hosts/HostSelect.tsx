import { useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import { LOCAL_HOST_ID, type HostClientManager } from "../bridge/hostClients";

export function HostSelect({ manager, value, onChange, allowLocal = true }: {
  manager: HostClientManager;
  value: string;
  onChange(hostId: string): void;
  allowLocal?: boolean;
}): JSX.Element | null {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  if (!allowLocal && hosts.length === 0) return null;
  return (
    <select
      className="host-select"
      aria-label={t("hosts.select")}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {allowLocal ? <option value={LOCAL_HOST_ID}>{t("hosts.local")}</option> : null}
      {hosts.map((host) => <option key={host.host_id} value={host.host_id}>{host.name}</option>)}
    </select>
  );
}
