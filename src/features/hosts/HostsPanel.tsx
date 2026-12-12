import { useEffect, useState, useSyncExternalStore } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient, PairingOffer, RemoteAccessStatus, RemoteDevice } from "../daemon/client";
import { hostErrorText } from "./hostErrors";
import "./hosts.css";

export function HostsPanel({ manager, client, allowLocalRemote = true }: { manager: HostClientManager; client: DaemonClient; allowLocalRemote?: boolean }): JSX.Element {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const [hostId, setHostId] = useState("");
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [listen, setListen] = useState("");
  const [remote, setRemote] = useState<RemoteAccessStatus | null>(null);
  const [devices, setDevices] = useState<RemoteDevice[]>([]);
  const [offer, setOffer] = useState<PairingOffer | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, setConfirmRemove] = useState<string | null>(null);

  const refreshRemote = async () => {
    if (!allowLocalRemote || !client.remoteStatus) return;
    try {
      setRemote(await client.remoteStatus());
      setDevices(await client.remoteDevices?.() ?? []);
    } catch (cause) {
      setError(hostErrorText(cause));
    }
  };

  useEffect(() => {
    void manager.refresh().catch(() => undefined);
    void refreshRemote();
  }, [manager, client, allowLocalRemote]);

  useEffect(() => {
    if (!allowLocalRemote) return;
    const subscription = client.events.subscribe((event) => {
      if (event.kind === "remote.state_changed") void refreshRemote();
    });
    return () => subscription.dispose();
  }, [client, allowLocalRemote]);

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

  const add = () => run(async () => {
    await manager.add({
      host_id: hostId.trim(),
      direct_addr: address.trim(),
      pairing_code: code.trim().toUpperCase(),
      ...(name.trim() ? { name: name.trim() } : {}),
    });
    setHostId("");
    setAddress("");
    setCode("");
    setName("");
    setNotice(t("hosts.added"));
  });

  return (
    <div className="hosts-panel">
      <h2>{t("settings.hosts")}</h2>
      <p className="muted">{t("settings.hostsHint")}</p>
      {error ? <p role="alert">{error}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}

      <section className="hosts-card" aria-labelledby="hosts-add-title">
        <h3 id="hosts-add-title">{t("hosts.addTitle")}</h3>
        <label>{t("hosts.endpointId")}<input value={hostId} onChange={(event) => setHostId(event.target.value)} autoComplete="off" /></label>
        <label>{t("hosts.directAddress")}<input value={address} onChange={(event) => setAddress(event.target.value)} placeholder="100.x.y.z:47391" autoComplete="off" /></label>
        <label>{t("hosts.pairingCode")}<input value={code} onChange={(event) => setCode(event.target.value)} maxLength={8} autoComplete="off" /></label>
        <label>{t("hosts.optionalName")}<input value={name} onChange={(event) => setName(event.target.value)} maxLength={64} /></label>
        <button type="button" className="primary" disabled={busy || !hostId.trim() || !address.trim()} onClick={() => void add()}>
          {t("hosts.add")}
        </button>
      </section>

      <section className="hosts-card" aria-labelledby="hosts-list-title">
        <h3 id="hosts-list-title">{t("hosts.registered")}</h3>
        {hosts.length === 0 ? <p className="muted">{t("hosts.empty")}</p> : null}
        {hosts.map((host) => (
          <div className="host-row" key={host.host_id} data-host-id={host.host_id}>
            <span className="host-color" style={{ backgroundColor: host.color }} aria-hidden="true" />
            <div className="host-row-main">
              <HostNameInput
                host={host}
                disabled={busy}
                onRename={(next) => void run(() => manager.rename(host.host_id, next))}
              />
              <small title={host.host_id}>{host.direct_addr} · {host.daemon_version || t("hosts.notConnected")}</small>
            </div>
            {confirmRemove === host.host_id ? (
              <>
                <small>{t("hosts.removeLocalNotice")}</small>
                <button type="button" aria-label={`${t("settings.cancel")}: ${host.name} — ${host.direct_addr}`} onClick={() => setConfirmRemove(null)}>{t("settings.cancel")}</button>
                <button type="button" className="danger" aria-label={`${t("hosts.confirmRemove")}: ${host.name} — ${host.direct_addr}`} onClick={() => void run(async () => {
                  await manager.remove(host.host_id);
                  setConfirmRemove(null);
                })}>{t("hosts.confirmRemove")}</button>
              </>
            ) : (
              <button type="button" aria-label={`${t("hosts.remove")}: ${host.name} — ${host.direct_addr}`} onClick={() => setConfirmRemove(host.host_id)}>{t("hosts.remove")}</button>
            )}
          </div>
        ))}
      </section>

      {allowLocalRemote && client.remoteStatus ? (
        <section className="hosts-card" aria-labelledby="remote-access-title">
          <h3 id="remote-access-title">{t("hosts.remoteAccess")}</h3>
          <p className="muted">{remote ? `${remote.host_name} · ${remote.host_id}` : t("hosts.loading")}</p>
          {remote?.listener.reason ? <p role="status">{remote.listener.reason}</p> : null}
          <label>{t("hosts.listen")}<input value={listen} onChange={(event) => setListen(event.target.value)} placeholder={remote?.listen || "100.x.y.z:47391"} /></label>
          <button type="button" disabled={busy} onClick={() => void run(async () => {
            const next = remote?.enabled ? await client.remoteDisable?.() : await client.remoteEnable?.(listen.trim() || undefined);
            setRemote(next ?? null);
            setListen(next?.listen ?? listen);
          })}>{remote?.enabled ? t("hosts.disable") : t("hosts.enable")}</button>
          <button type="button" disabled={busy || !remote?.enabled} onClick={() => void run(async () => {
            setOffer(await client.remotePairBegin?.("paired device") ?? null);
          })}>{t("hosts.newPairing")}</button>
          {offer ? (
            <div className="pairing-offer" role="status">
              <strong>{offer.code}</strong>
              <span>{offer.host_id}</span>
              <span>{offer.listen || remote?.listener.address || ""}</span>
              <small>{t("hosts.pairingExpiry", { time: new Date(offer.expires_at_ms).toLocaleTimeString() })}</small>
            </div>
          ) : null}
          <h4>{t("hosts.devices")}</h4>
          {devices.map((device) => (
            <div className="device-row" key={device.device_id}>
              <span>{device.name || device.device_id}</span>
              <button type="button" disabled={busy} onClick={() => void run(async () => {
                await client.remoteRevoke?.(device.device_id);
                setDevices(await client.remoteDevices?.() ?? []);
              })}>{t("hosts.revoke")}</button>
            </div>
          ))}
        </section>
      ) : null}
    </div>
  );
}


function HostNameInput({ host, disabled, onRename }: { host: HostDescriptor; disabled: boolean; onRename(name: string): void }): JSX.Element {
  const { t } = useI18n();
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
      aria-label={t("hosts.nameFor", { name: host.name })}
      value={value}
      disabled={disabled}
      maxLength={64}
      onChange={(event) => setValue(event.target.value)}
      onBlur={commit}
      onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }}
    />
  );
}
