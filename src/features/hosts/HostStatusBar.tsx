import { useEffect, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostTransportStatus } from "../bridge/hostClients";
import "./hosts.css";

export function HostStatusBar({ manager }: { manager: HostClientManager }): JSX.Element | null {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const [statuses, setStatuses] = useState<HostTransportStatus[]>([]);
  useEffect(() => {
    let active = true;
    let requested = 0;
    let applied = 0;
    const refresh = () => {
      const request = ++requested;
      void manager.statuses().then((next) => {
        if (!active || request <= applied) return;
        applied = request;
        setStatuses(next);
      }).catch(() => {
        // Keep the last known status until the next successful poll.
      });
    };
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [manager]);
  const remote = statuses.filter((status) => status.hostId !== "local");
  if (remote.length === 0) return null;
  return (
    <div className="hosts-status" aria-label={t("settings.hosts")}>
      {statuses.map((status) => {
        const host = hosts.find((candidate) => candidate.host_id === status.hostId);
        const connected = status.controlAlive && status.dataAlive;
        const label = status.hostId === "local" ? t("hosts.local") : host?.name ?? status.hostId.slice(0, 8);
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
