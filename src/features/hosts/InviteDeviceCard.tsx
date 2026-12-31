import { lazy, memo, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { DaemonClient, PairingOffer, RemoteAccessStatus, RemoteDevice } from "../daemon/client";
import { createVisibleTicker } from "../visibleTicker";
import { lastTransportStatus, subscribeTransportStatus } from "../daemon/transportFeed";
import { hostErrorText } from "./hostErrors";
import { invitationText } from "./invitation";
import { InputHistory } from "./InputHistory";

const QRCode = memo(lazy(async () => ({ default: (await import("qrcode.react")).QRCodeCanvas })));
const tick = createVisibleTicker(1000);

// 같은 기기를 다시 등록하면 이전 등록의 해제 확인과 응답을 적용하지 않는다.
function registrationKey(device: RemoteDevice): string {
  return `${device.device_id}:${device.paired_at_ms}`;
}

export function InviteDeviceCard({ client, onLocalId }: {
  client: DaemonClient;
  onLocalId: (id: string) => void;
}): JSX.Element {
  const { t, language } = useI18n();
  const [remote, setRemote] = useState<RemoteAccessStatus>();
  const [devices, setDevices] = useState<RemoteDevice[]>();
  const [listen, setListen] = useState<string>();
  const [lastOffer, setOffer] = useState<PairingOffer>();
  const [pairingUncertain, setPairingUncertain] = useState(false);
  const [revoke, setRevoke] = useState<{ key: string; version: number; error?: string }>();
  const devicesHeading = useRef<HTMLHeadingElement>(null);
  const cancelRevoke = useRef<HTMLButtonElement>(null);
  // 기기 줄의 단추를 누른 수단은 pointerdown에서 읽는다 — WebKit은 두드림의 클릭을 mouse로 알린다.
  const rowPointer = useRef("");
  const rowTapAt = useRef(-Infinity);
  const [busy, setBusy] = useState(false);
  const issueFocus = useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (busy) return;
    const button = issueFocus.current;
    issueFocus.current = null;
    if (button?.isConnected && document.activeElement === document.body) button.focus();
  }, [busy]);
  const actionVersion = useRef<number | null>(null);
  const [error, setError] = useState("");
  const [refreshError, setRefreshError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const revision = useRef(0);
  const connectionVersion = useRef(0);
  // 원격 접속 설정과 짝짓기는 화면의 접속 상태를 확인한 연결에서만 변경한다.
  const [pairingVersion, setPairingVersion] = useState<number | null>(null);

  const refresh = useCallback(async (manual = false) => {
    if (!client.remoteStatus) return;
    const request = ++revision.current;
    if (manual) {
      setRefreshing(true);
      setRefreshError("");
    }
    try {
      const status = await client.remoteStatus();
      if (request !== revision.current) return;
      // 새 연결의 상태를 확인하면 이전 연결의 응답을 기다릴 필요가 없다.
      if (actionVersion.current !== null && actionVersion.current !== connectionVersion.current) {
        actionVersion.current = null;
        setBusy(false);
      }
      setRefreshError("");
      setRemote(status);
      setPairingVersion(connectionVersion.current);
      if (status.pairing_expires_at_ms !== undefined) {
        setPairingUncertain(false);
      }
      onLocalId(status.host_id);
      setOffer((current) => {
        if (!current || !status.enabled || status.listener.state !== "open" || current.host_id !== status.host_id) return undefined;
        // Older daemons do not report the pending code's expiry.
        if (status.pairing_expires_at_ms !== undefined && status.pairing_expires_at_ms !== current.expires_at_ms) return undefined;
        return current;
      });
      const next = await client.remoteDevices?.();
      if (request === revision.current && next) {
        setDevices(next);
        // 목록에서 사라진 기기가 돌아와도 이전 해제 확인을 되살리지 않는다.
        setRevoke(current => current && next.some(device => registrationKey(device) === current.key)
          ? current : undefined);
      }
    } catch (cause) {
      if (request === revision.current) setRefreshError(hostErrorText(cause));
    } finally {
      if (request === revision.current) setRefreshing(false);
    }
  }, [client, onLocalId]);

  useEffect(() => {
    void refresh();
    const events = client.events.subscribe((event) => {
      if (event.kind === "remote.state_changed") void refresh();
    });
    let last = lastTransportStatus();
    const unsubscribe = subscribeTransportStatus((next) => {
      // 재연결 후에는 이전 데몬이 발급한 코드와 취소 대상을 신뢰할 수 없다.
      if (!next.connected || (last && (!last.connected || next.generation !== last.generation))) {
        connectionVersion.current++;
        revision.current++;
        setRefreshing(false);
        setListen(undefined);
        setRevoke(undefined);
        setDevices(undefined);
        setOffer(undefined);
        setPairingVersion(null);
        setPairingUncertain(true);
      }
      if (next.connected && (!last?.connected || next.generation !== last.generation)) void refresh();
      last = next;
    });
    return () => { connectionVersion.current++; revision.current++; unsubscribe(); events.dispose(); };
  }, [client, refresh]);

  const enabled = remote?.enabled;
  const address = remote?.enabled && remote.listener.state === "open" ? remote.listener.address : undefined;
  const candidates = remote?.listen_candidates ?? [];
  const reason = remote?.listener.reason;
  const manualAddress = listen ?? remote?.listen ?? "";
  const offer = pairingUncertain ? undefined : lastOffer;
  const pending = pairingUncertain ? undefined : remote?.pairing_expires_at_ms;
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

  const run = async (
    action: (version: number) => Promise<void>,
    version: number | null,
    onError: (message: string) => void = setError,
  ) => {
    // 버튼 비활성화가 렌더되기 전에도 두 번째 발급으로 첫 코드를 교체하지 않는다.
    if (busy || actionVersion.current !== null || version !== connectionVersion.current) return;
    actionVersion.current = version;
    setError("");
    setBusy(true);
    try {
      await action(version);
      if (version === connectionVersion.current) await refresh();
    } catch (cause) {
      if (version === connectionVersion.current) onError(hostErrorText(cause));
    } finally {
      if (actionVersion.current === version) {
        actionVersion.current = null;
        setBusy(false);
      }
    }
  };
  const enable = (addr: string) => run(async version => {
    if (!client.remoteEnable) return;
    const status = await client.remoteEnable(addr.trim());
    if (version !== connectionVersion.current) return;
    setRemote(status);
    setPairingVersion(version);
    setListen(undefined);
    setOffer(undefined);
  }, pairingVersion);

  const issue = () => run(async version => {
    if (!client.remotePairBegin) return;
    let issued: PairingOffer;
    try {
      issued = await client.remotePairBegin();
    } catch (cause) {
      if (version !== connectionVersion.current) return;
      // 응답 유실 전에 코드가 교체됐을 수 있다. run의 후속 조회로 만료 시각을 확인할 때까지
      // 이전 코드와 취소 동작을 숨기고 발급 요청 자체는 반복하지 않는다.
      setPairingUncertain(true);
      setError(t("hosts.issueFailed", { reason: hostErrorText(cause) }));
      return;
    }
    if (version !== connectionVersion.current) return;
    setPairingUncertain(false);
    setOffer(issued);
    // 만료 시각은 취소할 초대의 식별자다. 후속 상태 조회가 실패해도 발급 응답을 반영한다.
    setRemote(current => current?.host_id === issued.host_id && current.pairing_expires_at_ms !== undefined
      ? { ...current, pairing_expires_at_ms: issued.expires_at_ms } : current);
  }, pairingVersion);

  return (
    <section className="hosts-card host-invite" aria-labelledby="remote-access-title">
      <h3 id="remote-access-title">
        <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="2" y="4" width="20" height="13" rx="2" /><path d="M8 21h8m-4-4v4m-3-11h6m-3-3v6" /></svg>
        {t("hosts.remoteAccess")}
      </h3>
      {error && <p role="alert">{error}</p>}
      {refreshError && <div className="host-actions">
        <p role="alert">{refreshError}</p>
        <button type="button" onClick={() => void refresh(true)}>{t("hosts.refresh")}</button>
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
              <button key={candidate} type="button" disabled={busy || pairingVersion === null} aria-pressed={!enabled && candidate === manualAddress}
                onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                onClick={event => {
                  if (event.defaultPrevented || event.detail > 1 || pairingVersion !== connectionVersion.current) return;
                  if (enabled) void enable(candidate);
                  else setListen(candidate);
                }}>{candidate}</button>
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
              {offer ? (
                <Invitation key={offer.expires_at_ms} offer={offer} address={address}
                  isCurrent={() => pairingVersion === connectionVersion.current} />
              ) : <p className="muted">{t(pending ? "hosts.pendingInvite" : "hosts.inviteHint")}</p>}
            </>
          )}
          <div className="host-actions">
            {!enabled ? (
              <button type="button" className="primary" aria-disabled={busy || undefined}
                disabled={pairingVersion === null || !client.remoteEnable || (chooseAddress && !manualAddress.trim())}
                onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                onClick={event => { if (!event.defaultPrevented && event.detail <= 1) void enable(manualAddress); }}>{t("hosts.enable")}</button>
            ) : (
              <>
                {address && <button type="button" className={offer ? "" : "primary"} disabled={busy || pairingVersion === null || !client.remotePairBegin}
                  onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                  onClick={event => {
                    if (event.defaultPrevented || event.detail > 1) return;
                    if (document.activeElement === event.currentTarget) issueFocus.current = event.currentTarget;
                    void issue();
                  }}>
                  {t(pairingUncertain || offer || pending ? "hosts.reissue" : "hosts.newPairing")}
                </button>}
                {pending && client.remotePairCancel && <button type="button" disabled={busy}
                  onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                  onClick={event => !event.defaultPrevented && event.detail <= 1 && void run(async version => {
                    try {
                      await client.remotePairCancel?.(pending);
                    } catch (cause) {
                      if (version !== connectionVersion.current) return;
                      // 취소가 이미 처리됐을 수 있다. run의 후속 조회로 확인할 때까지 코드를 숨긴다.
                      setPairingUncertain(true);
                      setError(hostErrorText(cause));
                      return;
                    }
                    if (version !== connectionVersion.current) return;
                    setOffer(undefined);
                    setRemote(current => current?.pairing_expires_at_ms === pending
                      ? { ...current, pairing_expires_at_ms: null } : current);
                  }, pairingVersion)}>{t("hosts.cancelInvite")}</button>}
                <button type="button" aria-disabled={busy || undefined} disabled={pairingVersion === null || !client.remoteDisable}
                  onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                  onClick={event => !event.defaultPrevented && event.detail <= 1 && void run(async version => {
                    if (!client.remoteDisable) return;
                    const status = await client.remoteDisable();
                    if (version !== connectionVersion.current) return;
                    setRemote(status);
                    setOffer(undefined);
                  }, pairingVersion)}>{t("hosts.disable")}</button>
              </>
            )}
          </div>
          <details className="host-network">
            <summary>{t("hosts.networkDetails")}</summary>
            <div className="host-manual">
              <div className="host-local">
                <strong>{t("hosts.localCheck")}</strong>
                <button type="button" disabled={busy || refreshing} onClick={() => void refresh(true)}>{t("hosts.refresh")}</button>
              </div>
              {remote.interface_scan_ok !== undefined && <p className={candidates.length ? "muted" : "host-warning"}>
                {t(!remote.interface_scan_ok ? "hosts.scanFailed" : candidates.length ? "hosts.networkFound" : "hosts.networkMissing", { count: candidates.length })}
              </p>}
              {remote.daemon_build && <small>{t("hosts.daemonBuild")} · {remote.daemon_build}</small>}
              <small>{t("hosts.listener")} · {address ?? t(enabled ? "hosts.checkNetwork" : "hosts.off")}</small>
              <small>{t("hosts.endpointId")} <code>{remote.host_id}</code></small>
              <label>{t("hosts.listen")}<input value={manualAddress}
                onChange={event => { if (pairingVersion === connectionVersion.current) setListen(event.target.value); }}
                disabled={busy || pairingVersion === null || !!address} placeholder="100.x.y.z:47391" /></label>
              {address && <small className="muted">{t("hosts.editListen")}</small>}
              {enabled && !address && <button type="button" disabled={busy || pairingVersion === null}
                onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                onClick={event => { if (!event.defaultPrevented && event.detail <= 1) void enable(manualAddress); }}>{t("hosts.retry")}</button>}
            </div>
          </details>
          {client.remoteDevices && (!devices || refreshing) && !refreshError && (
            <p className="muted" role="status">{t("hosts.devices")} · {t("hosts.loading")}</p>
          )}
          {devices && (
            <div>
              <h4 ref={devicesHeading} tabIndex={-1}>{t("hosts.devices")} · {devices.length}</h4>
              {devices.map((device) => (
                <div className="device-row" key={registrationKey(device)}
                  onKeyDown={event => {
                    // 해제·취소·해제 확인은 새로 누른 것만 받는다 — 길게 누른 Enter의 반복이 확인을 여닫지 않게 한다.
                    if (event.key === "Enter" && event.repeat) event.preventDefault();
                    if (event.key !== "Escape" || revoke?.key !== registrationKey(device) ||
                        event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
                    event.preventDefault();
                    if (busy || event.repeat) return;
                    cancelRevoke.current?.focus();
                    setRevoke(undefined);
                  }}
                  onPointerDownCapture={event => { rowPointer.current = event.pointerType; }}
                  onClickCapture={event => {
                    // 더블클릭·더블탭의 둘째 누름도 같다 — 확인이 열리며 그 자리에 온 해제 확인에 닿아 기기를 해제했다.
                    // shortcut: 터치는 둘째 두드림이 누름 횟수 1로 오기도 해(WebKit) 0.5초 안의 새 두드림도 받지 않는다, 횟수 2로 알리면 뺀다.
                    const tap = event.detail > 0 && rowPointer.current === "touch";
                    if (event.detail > 1 || (tap && event.timeStamp - rowTapAt.current < 500)) event.stopPropagation();
                    else rowTapAt.current = tap ? event.timeStamp : -Infinity;
                  }}>
                  <div className="host-row-main">
                    <span title={device.device_id}>{device.name} <code>{device.device_id.slice(0, 8)}</code></span>
                    <small>{remote.connected_devices.includes(device.device_id) ? t("hosts.connected")
                      : t("hosts.lastSeen", { time: new Date(device.last_seen_ms).toLocaleString(language) })}</small>
                  </div>
                  {revoke?.key === registrationKey(device) && <small>{t("hosts.revokeHint")}</small>}
                  {revoke?.key === registrationKey(device) && revoke.error && !busy && (
                    <small role="alert">{revoke.error}</small>
                  )}
                  <button type="button" disabled={busy || !client.remoteRevoke}
                    ref={revoke?.key === registrationKey(device) ? cancelRevoke : null}
                    aria-keyshortcuts={revoke?.key === registrationKey(device) ? "Escape" : undefined}
                    onClick={() => {
                      if (pairingVersion !== connectionVersion.current) return;
                      const key = registrationKey(device);
                      setRevoke(revoke?.key === key ? undefined : { key, version: pairingVersion });
                    }}>{t(revoke?.key === registrationKey(device) ? "settings.cancel" : "hosts.revoke")}</button>
                  {revoke?.key === registrationKey(device) && (
                    <button type="button" className="danger" aria-disabled={busy || undefined}
                      onKeyDown={event => { if (event.key === "Enter" && event.repeat) event.preventDefault(); }}
                      onClick={event => {
                        if (event.defaultPrevented || event.detail > 1) return;
                        const confirm = event.currentTarget;
                        void run(async version => {
                          // 화면 갱신 전의 확인 클릭과 이전 연결의 늦은 해제 응답을 모두 거른다.
                          if (!client.remoteRevoke) return;
                          await client.remoteRevoke(device.device_id);
                          if (version !== connectionVersion.current) return;
                          if (document.activeElement === confirm) devicesHeading.current?.focus();
                          // false도 이미 해제된 기기다. 후속 목록 조회가 실패해도 해제 결과를 유지한다.
                          setDevices(current => current?.filter(item => registrationKey(item) !== registrationKey(device)));
                          setRevoke(undefined);
                        }, revoke.version, message => {
                          // 같은 연결에서도 재등록되면 이전 확인의 실패를 새 기기에 표시하지 않는다.
                          setRevoke(current => current === revoke ? { ...revoke, error: message } : current);
                        });
                      }}>{t("hosts.confirmRevoke")}</button>
                  )}
                </div>
              ))}
            </div>
          )}
          {client.remoteInputSources && <InputHistory client={client} devices={devices} />}
        </>
      )}
    </section>
  );
}

function Invitation({ offer, address, isCurrent }: {
  offer: PairingOffer;
  address: string;
  isCurrent: () => boolean;
}): JSX.Element {
  const { t } = useI18n();
  const [now, setNow] = useState(Date.now);
  const [copy, setCopy] = useState<"idle" | "copying" | "copied" | "manual" | "qrCopied" | "qrFailed">("idle");
  const [canvas, setCanvas] = useState<HTMLCanvasElement | null>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const focusManualCopy = useCallback((input: HTMLInputElement | null) => {
    if (input && document.activeElement === copyButton.current) input.focus();
  }, []);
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
        <QRCode ref={setCanvas} value={value} role="img" aria-label={t("hosts.qrTitle")} level="M" marginSize={4} size={490} />
      </Suspense>
      <p>{t("hosts.shareHint")}</p>
      <button ref={copyButton} type="button" className="primary" aria-disabled={copy === "copying"} onClick={async event => {
        if (event.defaultPrevented || copy === "copying" || !isCurrent()) return;
        if (Date.now() >= offer.expires_at_ms) { setNow(Date.now()); return; }
        setCopy("copying");
        try {
          await navigator.clipboard.writeText(value);
          setCopy("copied");
        } catch {
          setCopy("manual");
        }
      }}>{t(copy === "copied" ? "hosts.copied" : "hosts.copyInvite")}</button>
      {typeof ClipboardItem !== "undefined" && navigator.clipboard?.write && <button type="button" disabled={!canvas} aria-disabled={copy === "copying" || undefined} onClick={async event => {
        if (event.defaultPrevented || copy === "copying" || !isCurrent() || !canvas || Date.now() >= offer.expires_at_ms) return;
        setCopy("copying");
        try {
          const png = new Promise<Blob>((resolve, reject) => {
            canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error()), "image/png");
          });
          await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
          setCopy("qrCopied");
        } catch {
          setCopy("qrFailed");
        }
      }}>{t(copy === "qrCopied" ? "hosts.qrCopied" : "hosts.copyQr")}</button>}
      {copy === "qrFailed" && <p role="alert">{t("hosts.copyQrFailed")}</p>}
      {copy === "manual" && <label>{t("hosts.selectCopy")}<input ref={focusManualCopy} readOnly value={value} onFocus={(event) => event.target.select()} /></label>}
      <details>
        <summary>{t("hosts.manual")}</summary>
        <div className="host-manual"><strong>{offer.code}</strong><code>{offer.host_id}</code><code>{address}</code></div>
      </details>
    </div>
  );
}
