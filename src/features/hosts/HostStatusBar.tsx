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
    const refresh = () => void manager.statuses().then((next) => { if (active) setStatuses(next); });
    refresh();
    const timer = setInterval(refresh, 2000);
    return () => { active = false; clearInterval(timer); };
  }, [manager]);
  const remote = statuses.filter((status) => status.hostId !== "local");
  if (remote.length === 0) return null;
  return (
    <div className="hosts-status" aria-label={t("settings.hosts")}>
      {remote.map((status) => {
        const host = hosts.find((candidate) => candidate.host_id === status.hostId);
        const connected = status.controlAlive && status.dataAlive;
        return (
          <span key={status.hostId} className={connected ? "host-connected" : "host-disconnected"}
            title={status.error ?? (connected ? status.hostId : t("hosts.notConnected"))}>
            {host?.name ?? status.hostId.slice(0, 8)} · {connected ? "●" : "○"}
          </span>
        );
      })}
    </div>
  );
}
