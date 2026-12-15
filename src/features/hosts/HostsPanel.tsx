import { useEffect, useState, useSyncExternalStore } from "react";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { hostErrorText, isPairingError } from "./hostErrors";
import { JoinHostCard } from "./JoinHostCard";
import { InviteDeviceCard } from "./InviteDeviceCard";
import { HostDiagnostics } from "./HostDiagnostics";
import { useHostStatuses } from "./useHostStatuses";
import "./hosts.css";

export function HostsPanel({ manager, client, allowLocalRemote = true }: { manager: HostClientManager; client: DaemonClient; allowLocalRemote?: boolean }): JSX.Element {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const statuses = useHostStatuses(manager);
  const [localId, setLocalId] = useState<string>();
  const [connecting, setConnecting] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  useEffect(() => {
    void manager.refresh().catch((cause) => setError(hostErrorText(cause)));
  }, [manager]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      setError(hostErrorText(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="hosts-panel">
      <h2>{t("settings.hosts")}</h2>
      {error && <p role="alert">{error}</p>}
      {notice && <p role="status" className="host-notice">{notice}</p>}
      {connecting && <p role="status">{t("hosts.connecting")}</p>}

      <div className="hosts-setup">
        <JoinHostCard busy={busy} localId={allowLocalRemote ? localId : undefined} retryKey={manager}
          add={(input, reset, onPairingRejected) => void run(async () => {
            setConnecting(true);
            try {
              await manager.add(input);
              reset();
              setNotice(t("hosts.added"));
            } catch (cause) {
              if (isPairingError(cause)) onPairingRejected?.();
              throw cause;
            } finally {
              setConnecting(false);
            }
          })}
        />
        {allowLocalRemote && client.remoteStatus && <InviteDeviceCard client={client} onLocalId={setLocalId} />}
      </div>

      <section className="hosts-card" aria-labelledby="hosts-list-title">
        <div className="host-local">
          <h3 id="hosts-list-title">{t("hosts.registered")} <span className="host-count">{hosts.length}</span></h3>
          <button type="button" disabled={busy} onClick={() => void run(() => manager.refresh())}>{t("hosts.refresh")}</button>
        </div>
        {hosts.length === 0 ? <p className="muted">{t("hosts.empty")}</p> : null}
        {hosts.map((host) => {
          const status = statuses.find((item) => item.hostId === host.host_id);
          const live = status ? status.controlAlive && status.dataAlive : host.control_alive && host.data_alive;
          const confirming = confirmRemove === host.host_id;
          const actionLabel = t(confirming ? "settings.cancel" : "hosts.remove");
          return (
            <div className="host-row" key={host.host_id} data-host-id={host.host_id}>
              <span className="host-color" style={{ backgroundColor: host.color }} aria-hidden="true" />
              <div className="host-row-main">
                <HostNameInput
                  host={host}
                  disabled={busy}
                  onRename={(next) => void run(() => manager.rename(host.host_id, next))}
                />
                <small title={host.host_id}>{host.direct_addr}{host.daemon_version ? ` · ${host.daemon_version}` : ""}</small>
              </div>
              <span className="host-state" data-active={live && !status?.daemonOutdated}>
                {t(status?.daemonOutdated ? "hosts.updateRequired" : live ? "hosts.connected" : "hosts.notConnected")}
              </span>
              {confirming ? <small>{t("hosts.removeLocalNotice")}</small>
                : <HostDiagnostics key={host.direct_addr} manager={manager} host={host} disabled={busy} />}
              <button type="button" disabled={busy} aria-label={`${actionLabel}: ${host.name} — ${host.direct_addr}`}
                onClick={() => setConfirmRemove(confirming ? null : host.host_id)}>{actionLabel}</button>
              {confirming && (
                <button type="button" disabled={busy} className="danger" aria-label={`${t("hosts.confirmRemove")}: ${host.name} — ${host.direct_addr}`} onClick={() => void run(async () => {
                  await manager.remove(host.host_id);
                  setConfirmRemove(null);
                })}>{t("hosts.confirmRemove")}</button>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}


function HostNameInput({ host, disabled, onRename }: { host: HostDescriptor; disabled: boolean; onRename(name: string): void }): JSX.Element {
  const { t } = useI18n();
  const compositionKeys = useCompositionKeys();
  const [value, setValue] = useState(host.name);
  useEffect(() => setValue(host.name), [host.name]);
  const commit = () => {
    const next = value.trim();
    if (!next) {
      setValue(host.name);
      return;
    }
    if (next !== host.name) onRename(next);
  };
  return (
    <input
      {...compositionKeys}
      aria-label={t("hosts.nameFor", { name: host.name })}
      value={value}
      disabled={disabled}
      maxLength={64}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.key !== "Enter" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        event.currentTarget.blur();
      }}
    />
  );
}
