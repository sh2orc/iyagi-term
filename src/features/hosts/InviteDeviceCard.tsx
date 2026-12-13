import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { DaemonClient, PairingOffer, RemoteAccessStatus, RemoteDevice } from "../daemon/client";
import { createVisibleTicker } from "../visibleTicker";
import { lastTransportStatus, subscribeTransportStatus } from "../daemon/transportFeed";
import { hostErrorText } from "./hostErrors";
import { invitationText } from "./invitation";

const QRCode = lazy(async () => ({ default: (await import("qrcode.react")).QRCodeCanvas }));
const tick = createVisibleTicker(1000);

export function InviteDeviceCard({ client, onLocalId }: {
  client: DaemonClient;
  onLocalId: (id: string) => void;
}): JSX.Element {
  const { t } = useI18n();
  const [remote, setRemote] = useState<RemoteAccessStatus>();
  const [devices, setDevices] = useState<RemoteDevice[]>([]);
  const [listen, setListen] = useState<string>();
  const [offer, setOffer] = useState<PairingOffer>();
  const [revoke, setRevoke] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const revision = useRef(0);

  const refresh = useCallback(async () => {
    if (!client.remoteStatus) return;
    const request = ++revision.current;
    try {
      const status = await client.remoteStatus();
      if (request !== revision.current) return;
      setRefreshError("");
      setRemote(status);
      onLocalId(status.host_id);
      setOffer((current) => {
        if (!current || !status.enabled || status.listener.state !== "open" || current.host_id !== status.host_id) return undefined;
        // Older daemons do not report the pending code's expiry.
        if (status.pairing_expires_at_ms !== undefined && status.pairing_expires_at_ms !== current.expires_at_ms) return undefined;
        return current;
      });
      const next = await client.remoteDevices?.();
      if (request === revision.current && next) setDevices(next);
    } catch (cause) {
      if (request === revision.current) setRefreshError(hostErrorText(cause));
    }
  }, [client, onLocalId]);

  useEffect(() => {
    void refresh();
    const events = client.events.subscribe((event) => {
      if (event.kind === "remote.state_changed") void refresh();
    });
    let last = lastTransportStatus();
    const unsubscribe = subscribeTransportStatus((next) => {
      if (!next.connected) setOffer(undefined);
      else if (!last?.connected || next.generation !== last.generation) void refresh();
      last = next;
    });
    return () => { revision.current++; unsubscribe(); events.dispose(); };
  }, [client, refresh]);

  const enabled = remote?.enabled;
  const address = remote?.enabled && remote.listener.state === "open" ? remote.listener.address : undefined;
  const candidates = remote?.listen_candidates ?? [];
  const reason = remote?.listener.reason;
  const manualAddress = listen ?? remote?.listen ?? "";
  const pending = remote?.pairing_expires_at_ms;
  const loopback = address?.startsWith("127.") || address?.startsWith("[::1]");
  const chooseAddress = !address && !!candidates.length && (enabled || candidates.length > 1 || !!manualAddress);

  useEffect(() => {
    if (!pending) return;
    const timer = setTimeout(() => void refresh(), Math.max(0, pending - Date.now()) + 100);
    return () => clearTimeout(timer);
  }, [pending, refresh]);

  useEffect(() => {
    // The enable reply can precede the bind. Older daemons don't emit events.
    if (!enabled || address || reason || remote?.pairing_expires_at_ms !== undefined) return;
    const timer = setTimeout(() => void refresh(), 1000);
    return () => clearTimeout(timer);
  }, [remote, enabled, address, reason, refresh]);

  const run = async (action: () => Promise<void>) => {
    if (busy) return;
    setError("");
    setBusy(true);
    try {
      await action();
      await refresh();
    } catch (cause) {
      setError(hostErrorText(cause));
    } finally {
      setBusy(false);
    }
  };
  const enable = (addr: string) => run(async () => {
    await client.remoteEnable?.(addr.trim());
    setListen(undefined);
    setOffer(undefined);
  });

  return (
    <section className="hosts-card host-invite" aria-labelledby="remote-access-title">
      <h3 id="remote-access-title">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2" /><path d="M8 21h8m-4-4v4m-3-11h6m-3-3v6" /></svg>
        {t("hosts.remoteAccess")}
      </h3>
      {error && <p role="alert">{error}</p>}
      {refreshError && <div className="host-actions">
        <p role="alert">{refreshError}</p>
        <button type="button" onClick={() => void refresh()}>{t("hosts.refresh")}</button>
      </div>}
      {!remote && !refreshError && <p className="muted">{t("hosts.loading")}</p>}
      {remote && (
        <>
          <div className="host-local">
            <strong>{remote.host_name}</strong>
            <span className="host-state" data-active={!!address}>
              {t(address ? "hosts.ready" : !enabled ? "hosts.off" : reason ? "hosts.checkNetwork" : "hosts.opening")}
            </span>
          </div>
          {!enabled && <p className="muted">{t("hosts.enableHint")}</p>}
          {chooseAddress && <div className="host-manual">
            <p>{t("hosts.chooseAddress")}</p>
            {candidates.map((candidate) => (
              <button key={candidate} type="button" disabled={busy} aria-pressed={!enabled && candidate === manualAddress}
                onClick={() => enabled ? void enable(candidate) : setListen(candidate)}>{candidate}</button>
            ))}
          </div>}
          {enabled && reason && (
            <div className="host-manual" role="status">
              <p>{t(remote.listener.state === "bind_failed" ? "hosts.bindFailed" : "hosts.listenFailed")}</p>
              <details><summary>{t("hosts.diagnostics")}</summary><small className="muted">{reason}</small></details>
            </div>
          )}
          {address && (
            <>
              <small className="muted">{address} · <code>{remote.host_id.slice(0, 8)}…{remote.host_id.slice(-8)}</code></small>
              {loopback && <p className="host-warning">{t("hosts.loopback")}</p>}
              {offer ? <Invitation key={offer.expires_at_ms} offer={offer} address={address} /> : <p className="muted">{t(pending ? "hosts.pendingInvite" : "hosts.inviteHint")}</p>}
            </>
          )}
          <div className="host-actions">
            {!enabled ? (
              <button type="button" className="primary" disabled={busy || !client.remoteEnable || (chooseAddress && !manualAddress.trim())} onClick={() => void enable(manualAddress)}>{t("hosts.enable")}</button>
            ) : (
              <>
                {address && <button type="button" className={offer ? "" : "primary"} disabled={busy || !client.remotePairBegin}
                  onClick={() => void run(async () => setOffer(await client.remotePairBegin?.()))}>
                  {t(offer || pending ? "hosts.reissue" : "hosts.newPairing")}
                </button>}
                {pending && client.remotePairCancel && <button type="button" disabled={busy}
                  onClick={() => void run(async () => {
                    await client.remotePairCancel?.(pending);
                    setOffer(undefined);
                  })}>{t("hosts.cancelInvite")}</button>}
                <button type="button" disabled={busy || !client.remoteDisable} onClick={() => void run(async () => {
                  await client.remoteDisable?.();
                  setOffer(undefined);
                })}>{t("hosts.disable")}</button>
              </>
            )}
          </div>
          <details className="host-network">
            <summary>{t("hosts.networkDetails")}</summary>
            <div className="host-manual">
              <div className="host-local">
                <strong>{t("hosts.localCheck")}</strong>
                <button type="button" disabled={busy} onClick={() => void refresh()}>{t("hosts.refresh")}</button>
              </div>
              {remote.interface_scan_ok !== undefined && <p className={candidates.length ? "muted" : "host-warning"}>
                {t(!remote.interface_scan_ok ? "hosts.scanFailed" : candidates.length ? "hosts.networkFound" : "hosts.networkMissing", { count: candidates.length })}
              </p>}
              {remote.daemon_build && <small>{t("hosts.daemonBuild")} · {remote.daemon_build}</small>}
              <small>{t("hosts.listener")} · {address ?? t(enabled ? "hosts.checkNetwork" : "hosts.off")}</small>
              <small>{t("hosts.endpointId")} <code>{remote.host_id}</code></small>
              <label>{t("hosts.listen")}<input value={manualAddress} onChange={(event) => setListen(event.target.value)}
                disabled={busy || !!address} placeholder="100.x.y.z:47391" /></label>
              {address && <small className="muted">{t("hosts.editListen")}</small>}
              {enabled && !address && <button type="button" disabled={busy} onClick={() => void enable(manualAddress)}>{t("hosts.retry")}</button>}
            </div>
          </details>
          {devices.length > 0 && (
            <div>
              <h4>{t("hosts.devices")} · {devices.length}</h4>
              {devices.map((device) => (
                <div className="device-row" key={device.device_id}>
                  <div className="host-row-main">
                    <span title={device.device_id}>{device.name} <code>{device.device_id.slice(0, 8)}</code></span>
                    <small>{remote.connected_devices.includes(device.device_id) ? t("hosts.connected")
                      : t("hosts.lastSeen", { time: new Date(device.last_seen_ms).toLocaleString() })}</small>
                  </div>
                  {revoke === device.device_id ? <>
                    <small>{t("hosts.revokeHint")}</small>
                    <button type="button" disabled={busy} onClick={() => setRevoke(undefined)}>{t("settings.cancel")}</button>
                    <button type="button" className="danger" disabled={busy} onClick={() => void run(async () => {
                      await client.remoteRevoke?.(device.device_id);
                      setRevoke(undefined);
                    })}>{t("hosts.confirmRevoke")}</button>
                  </> : <button type="button" disabled={busy || !client.remoteRevoke} onClick={() => setRevoke(device.device_id)}>{t("hosts.revoke")}</button>}
                </div>
              ))}
            </div>
          )}
        </>
      )}
    </section>
  );
}

function Invitation({ offer, address }: { offer: PairingOffer; address: string }): JSX.Element {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [copy, setCopy] = useState<"idle" | "copied" | "manual">("idle");
  const [imageCopy, setImageCopy] = useState<"idle" | "copied" | "failed">("idle");
  const canvas = useRef<HTMLCanvasElement>(null);
  const value = invitationText(offer, address);
  const left = Math.ceil((offer.expires_at_ms - now) / 1000);
  const expired = left <= 0;
  useEffect(() => {
    if (!expired) return tick(() => setNow(Date.now()));
  }, [expired]);
  if (expired) return <p role="status">{t("hosts.expired")}</p>;

  return (
    <div className="pairing-offer">
      <div className="host-local">
        <strong>{t("hosts.singleUse")}</strong>
        <time>{Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")}</time>
      </div>
      <Suspense fallback={<p>{t("hosts.loading")}</p>}>
        <QRCode ref={canvas} value={value} role="img" aria-label={t("hosts.qrTitle")} level="M" marginSize={4} size={490} />
      </Suspense>
      <p>{t("hosts.shareHint")}</p>
      <button type="button" className="primary" onClick={async () => {
        if (Date.now() >= offer.expires_at_ms) { setNow(Date.now()); return; }
        try {
          await navigator.clipboard.writeText(value);
          setCopy("copied");
        } catch {
          setCopy("manual");
        }
      }}>{t(copy === "copied" ? "hosts.copied" : "hosts.copyInvite")}</button>
      {typeof ClipboardItem !== "undefined" && navigator.clipboard?.write && <button type="button" onClick={async () => {
        if (!canvas.current || Date.now() >= offer.expires_at_ms) return;
        try {
          const png = new Promise<Blob>((resolve, reject) => {
            canvas.current!.toBlob((blob) => blob ? resolve(blob) : reject(new Error()), "image/png");
          });
          await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
          setImageCopy("copied");
        } catch {
          setImageCopy("failed");
        }
      }}>{t(imageCopy === "copied" ? "hosts.qrCopied" : "hosts.copyQr")}</button>}
      {imageCopy === "failed" && <p role="alert">{t("hosts.copyQrFailed")}</p>}
      {copy === "manual" && <label>{t("hosts.selectCopy")}<input readOnly value={value} onFocus={(event) => event.target.select()} /></label>}
      <details>
        <summary>{t("hosts.manual")}</summary>
        <div className="host-manual"><strong>{offer.code}</strong><code>{offer.host_id}</code><code>{address}</code></div>
      </details>
    </div>
  );
}
