import { useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import { useHostStatuses } from "./useHostStatuses";
import "./hosts.css";

export function HostStatusBar({ manager }: { manager: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const statuses = useHostStatuses(manager);
  if (hosts.length === 0) return null;
  const byId = new Map(statuses.map(status => [status.hostId, status]));
  const rows = hosts.map(host => ({ id: host.host_id, label: host.name }));
  if (byId.has("local")) rows.unshift({ id: "local", label: t("hosts.local") });
  return (
    <div className="hosts-status" aria-label={t("settings.hosts")}>
      {rows.map(({ id, label }) => {
        const status = byId.get(id);
        if (!status) return <span key={id} aria-busy="true">{label} · {t("hosts.loading")}</span>;
        const connected = status.controlAlive && status.dataAlive;
        return (
          <span key={status.hostId} className={connected && !status.daemonOutdated ? "host-connected" : "host-disconnected"}
            title={status.error ?? (status.daemonOutdated ? t("hosts.updateRequired") : connected ? status.hostId : t("hosts.notConnected"))}>
            {label} · {t(connected ? "hosts.connected" : "hosts.notConnected")}{status.daemonOutdated ? ` · ${t("hosts.updateRequired")}` : ""}
          </span>
        );
      })}
    </div>
  );
}
