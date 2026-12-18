import { lazy, Suspense, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { useCompositionKeys } from "../../app/useCompositionKeys";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { hostErrorText, isPairingError } from "./hostErrors";
import { JoinHostCard } from "./JoinHostCard";
import { HostDiagnostics } from "./HostDiagnostics";
import { useHostStatuses } from "./useHostStatuses";
import "./hosts.css";

const InviteDeviceCard = lazy(() => import("./InviteDeviceCard").then(m => ({ default: m.InviteDeviceCard })));

export function HostsPanel({ manager, client, allowLocalRemote = true }: { manager: HostClientManager; client: DaemonClient; allowLocalRemote?: boolean }): JSX.Element {
  const { t } = useI18n();
  const hosts = useSyncExternalStore((listener) => manager.subscribe(listener), () => manager.hosts(), () => manager.hosts());
  const statuses = useHostStatuses(manager);
  const statusByHost = useMemo(() => {
    const index = new Map<string, (typeof statuses)[number]>();
    for (const status of statuses) {
      const id = status.hostId;
      // 같은 ID가 반복돼도 기존 목록과 같이 첫 번째 상태를 표시한다.
      if (!index.has(id)) index.set(id, status);
    }
    return index;
  }, [statuses]);
  const [localId, setLocalId] = useState<string>();
  const [connecting, setConnecting] = useState(false);
  const actionPending = useRef(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [manualError, setManualError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmRemove, showConfirmation] = useState<{ hostId: string; registration: symbol | undefined } | null>(null);
  // 목록 변경과 React의 화면 갱신 사이에도 이전 확인 버튼은 즉시 무효화한다.
  const removalTarget = useRef<typeof confirmRemove>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const refreshButton = useRef<HTMLButtonElement>(null);
  const setConfirmRemove = useCallback((target: typeof confirmRemove) => {
    removalTarget.current = target;
    setRemoveError(null);
    showConfirmation(target);
  }, []);
  useEffect(() => {
    return manager.subscribe(registeredId => {
      const target = removalTarget.current?.hostId;
      if (target && (registeredId === target || !manager.hosts().some(host => host.host_id === target))) {
        setConfirmRemove(null);
      }
    });
  }, [manager, setConfirmRemove]);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const cancelRemoveOnEscape = (event: KeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    event.preventDefault();
    if (busy || event.repeat) return;
    cancelButton.current?.focus();
    setConfirmRemove(null);
  };

  const [listState, setListState] = useState<"loading" | "ready" | { error: string }>("loading");
  const refreshId = useRef(0);
  const refreshHosts = useCallback(async () => {
    const id = ++refreshId.current;
    setListState("loading");
    try {
      await manager.refresh();
      if (id === refreshId.current) setListState("ready");
    } catch (cause) {
      if (id === refreshId.current) setListState({ error: hostErrorText(cause) });
    }
  }, [manager]);
  useEffect(() => {
    void refreshHosts();
    return () => { refreshId.current++; };
  }, [refreshHosts]);

  const [returnFocus, setReturnFocus] = useState<HTMLElement | null>(null);
  useEffect(() => {
    if (!returnFocus || busy) return;
    if (document.activeElement === document.body) returnFocus.focus();
    setReturnFocus(null);
  }, [busy, returnFocus]);

  const run = async (action: () => Promise<void>, retryOnFailure?: HTMLInputElement,
    reportError: (message: string) => void = setError) => {
    // 삭제 확인 등 연속 클릭이 버튼 비활성화보다 먼저 도착할 수 있다.
    if (busy || actionPending.current) return;
    actionPending.current = true;
    setBusy(true);
    setError(null);
    setManualError(null);
    setNotice(null);
    try {
      await action();
    } catch (cause) {
      reportError(hostErrorText(cause));
      if (retryOnFailure) setReturnFocus(retryOnFailure);
    } finally {
      actionPending.current = false;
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
          manualError={manualError}
          add={(input, reset, manual) => void run(async () => {
            setConnecting(true);
            try {
              manual?.onPairingStarted();
              await manager.add(input);
              reset();
              setNotice(t("hosts.added"));
            } catch (cause) {
              if (!manual) throw cause;
              if (isPairingError(cause)) manual.onPairingRejected();
              if (!manual.isMobileFormOpen()) throw cause;
              setManualError(hostErrorText(cause));
            } finally {
              setConnecting(false);
            }
          })}
        />
        {allowLocalRemote && client.remoteStatus && (
          <Suspense fallback={<p role="status">{t("hosts.loading")}</p>}>
            <InviteDeviceCard client={client} onLocalId={setLocalId} />
          </Suspense>
        )}
      </div>

      <section className="hosts-card" aria-labelledby="hosts-list-title">
        <div className="host-local">
          <h3 id="hosts-list-title">{t("hosts.registered")} {(hosts.length > 0 || listState === "ready") &&
            <span className="host-count">{hosts.length}</span>}</h3>
          <button ref={refreshButton} type="button" disabled={busy} onClick={() => void run(refreshHosts)}>{t("hosts.refresh")}</button>
        </div>
        {typeof listState === "object" ? <p role="alert">{listState.error}</p> :
          hosts.length === 0 && <p className="muted" role="status">{t(listState === "loading" ? "hosts.loading" : "hosts.empty")}</p>}
        {hosts.map((host) => {
          const status = statusByHost.get(host.host_id);
          const statusFailed = status?.error != null;
          const live = status ? !statusFailed && status.controlAlive && status.dataAlive : host.control_alive && host.data_alive;
          // 패널보다 먼저 알림을 받은 구독자가 이전 버튼을 작동시킬 수 있다.
          const registration = manager.registrationToken?.(host.host_id);
          // 재등록 직후에는 목록의 연결 정보로 새 등록의 상태를 대신하지 않는다.
          const checking = registration !== undefined && !status;
          const sameRegistration = () => manager.registrationToken?.(host.host_id) === registration;
          const confirming = confirmRemove?.hostId === host.host_id && confirmRemove.registration === registration;
          const actionLabel = t(confirming ? "settings.cancel" : "hosts.remove");
          return (
            <div className="host-row" key={host.host_id} data-host-id={host.host_id}>
              <span className="host-color" style={{ backgroundColor: host.color }} aria-hidden="true" />
              <div className="host-row-main">
                <HostNameInput
                  manager={manager}
                  host={host}
                  registration={registration}
                  disabled={busy}
                  onRename={(next, field, reportError) => void run(() => manager.rename(host.host_id, next), field, reportError)}
                />
                <small title={host.host_id}>{host.direct_addr}{host.daemon_version ? ` · ${host.daemon_version}` : ""}</small>
              </div>
              <span className="host-state" data-active={!checking && live && !status?.daemonOutdated} aria-busy={checking}>
                {checking ? t("hosts.loading") :
                  t(statusFailed ? "hosts.statusFailed" : status?.daemonOutdated ? "hosts.updateRequired" : live ? "hosts.connected" : "hosts.notConnected")}
              </span>
              {confirming ? <small>{t("hosts.removeLocalNotice")}
                {removeError && <> <span role="alert">{removeError}</span></>}
              </small>
                : <HostDiagnostics key={host.direct_addr} manager={manager} host={host} disabled={busy} />}
              <button type="button" disabled={busy} aria-label={`${actionLabel}: ${host.name} — ${host.direct_addr}`}
                ref={confirming ? cancelButton : null} aria-keyshortcuts={confirming ? "Escape" : undefined}
                onKeyDown={event => {
                  if (event.key === "Enter" && event.repeat) event.preventDefault();
                  else if (confirming) cancelRemoveOnEscape(event);
                }}
                onClick={event => {
                  // 제거와 취소가 같은 버튼을 쓰므로 후속 클릭으로 단계를 되돌리지 않는다.
                  if (event.defaultPrevented || event.detail > 1) return;
                  if (sameRegistration()) setConfirmRemove(confirming ? null : { hostId: host.host_id, registration });
                }}>{actionLabel}</button>
              {confirming && (
                <button type="button" disabled={busy} className="danger"
                  onKeyDown={event => {
                    if (event.key === "Enter" && event.repeat) event.preventDefault();
                    else cancelRemoveOnEscape(event);
                  }}
                  aria-label={`${t("hosts.confirmRemove")}: ${host.name} — ${host.direct_addr}`} onClick={event => {
                    if (event.defaultPrevented || event.detail > 1 || removalTarget.current !== confirmRemove || !sameRegistration()) return;
                    const trigger = event.currentTarget;
                    const focused = document.activeElement === trigger;
                    void run(async () => {
                      setRemoveError(null);
                      try {
                        await manager.remove(host.host_id);
                      } catch (cause) {
                        setRemoveError(hostErrorText(cause));
                        if (focused) setReturnFocus(trigger);
                        return;
                      }
                      setConfirmRemove(null);
                      if (focused) setReturnFocus(refreshButton.current);
                    });
                  }}>{t("hosts.confirmRemove")}</button>
              )}
            </div>
          );
        })}
      </section>
    </div>
  );
}


function HostNameInput({ manager, host, registration, disabled, onRename }: {
  manager: HostClientManager;
  host: HostDescriptor;
  registration: symbol | undefined;
  disabled: boolean;
  onRename(name: string, field: HTMLInputElement | undefined, reportError: (message: string) => void): void;
}): JSX.Element {
  const { t } = useI18n();
  const compositionKeys = useCompositionKeys();
  const [value, setValue] = useState(host.name);
  const errorId = useId();
  const [showRequired, setShowRequired] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const invalid = showRequired && !value.trim();
  const message = invalid ? t("hosts.nameRequired") : saveError;
  const leavingWithEscape = useRef(false);
  const enterSubmit = useRef<HTMLInputElement | undefined>(undefined);
  const editInvalidated = useRef(false);
  const editRegistration = useRef<symbol | undefined>(undefined);
  useEffect(() => {
    setValue(host.name);
    setSaveError(null);
  }, [host.name, registration]);
  const editing = value !== host.name;
  useEffect(() => {
    if (!editing) return;
    return manager.subscribe(registeredId => {
      const current = manager.hosts().find(item => item.host_id === host.host_id);
      if (current && registeredId !== host.host_id) return;
      // 새 등록에서도 이름이 같을 수 있다. 다시 렌더링되기 전의 blur도 무시한다.
      editInvalidated.current = true;
      setValue(current?.name ?? host.name);
    });
  }, [editing, manager, host.host_id, host.name]);
  const commit = () => {
    if (leavingWithEscape.current) return;
    // 먼저 등록된 구독자가 초점을 옮기면 위 구독이 실행되기 전에 blur가 발생한다.
    if (editInvalidated.current || editRegistration.current !== manager.registrationToken?.(host.host_id)) return;
    const next = value.trim();
    setSaveError(null);
    if (!next) {
      setShowRequired(false);
      setValue(host.name);
      return;
    }
    if (next !== host.name) onRename(next, enterSubmit.current, setSaveError);
  };
  return <>
    <input
      {...compositionKeys}
      aria-label={t("hosts.nameFor", { name: host.name })}
      aria-invalid={invalid || undefined}
      aria-describedby={message ? errorId : undefined}
      value={value}
      disabled={disabled}
      maxLength={64}
      onChange={(event) => {
        // 재등록 직후 이전 입력란의 늦은 이벤트로 편집을 다시 시작하지 않는다.
        if (registration !== manager.registrationToken?.(host.host_id)) return;
        editInvalidated.current = false;
        editRegistration.current = registration;
        setSaveError(null);
        if (event.target.value.trim()) setShowRequired(false);
        setValue(event.target.value);
      }}
      onBlur={commit}
      onKeyDown={(event) => {
        if (event.defaultPrevented || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        // SettingsPage가 Esc로 제목에 초점을 옮길 때는 저장하지 않고 초안을 유지한다.
        if (event.key === "Escape" && !event.repeat) {
          leavingWithEscape.current = true;
          queueMicrotask(() => { leavingWithEscape.current = false; });
        } else if (event.key === "Enter") {
          if (event.repeat) {
            event.preventDefault();
            return;
          }
          if (!value.trim()) {
            event.preventDefault();
            setShowRequired(true);
            return;
          }
          enterSubmit.current = event.currentTarget;
          event.currentTarget.blur();
          enterSubmit.current = undefined;
        }
      }}
    />
    {message && <span id={errorId} role="alert">{message}</span>}
  </>;
}
