import { useCallback, useId, useLayoutEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { hostErrorText, isConnectionErrorText } from "./hostErrors";

type Diagnostic = {
  control: boolean;
  data: boolean;
  outdated: boolean;
  elapsed: number;
  platform?: string;
  build?: string;
  error?: string;
};

async function probe(client: DaemonClient, reconnect: boolean, isCurrent: () => boolean): Promise<Diagnostic> {
  if (!client.hostInfo || !client.transportStatus) throw new Error("daemon unavailable");
  if (reconnect && client.reconnectTransport) await client.reconnectTransport();
  if (!isCurrent()) throw new Error("host diagnostic superseded");
  const start = performance.now();
  const info = await client.hostInfo();
  if (!isCurrent()) throw new Error("host diagnostic superseded");
  if (![info.os, info.arch, info.daemon_build].every(value => typeof value === "string" && value.trim().length > 0)) {
    throw new Error("Invalid host information");
  }
  const elapsed = Math.round(performance.now() - start);
  const status = await client.transportStatus();
  if (typeof status?.controlAlive !== "boolean" || typeof status.dataAlive !== "boolean" ||
      typeof status.daemonOutdated !== "boolean") {
    throw new Error("Invalid host transport status");
  }
  return {
    control: status.controlAlive,
    data: status.dataAlive,
    outdated: status.daemonOutdated,
    elapsed,
    platform: `${info.os} · ${info.arch}`,
    build: info.daemon_build,
  };
}

export async function diagnoseHost(client: DaemonClient, reconnect = false, isCurrent = () => true): Promise<Diagnostic> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  let expired = false;
  try {
    return await Promise.race([
      probe(client, reconnect, () => !expired && isCurrent()),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          expired = true;
          reject(new Error("host diagnostic timed out"));
        }, 15000);
      }),
    ]);
  } catch (cause) {
    // Reports must never expose raw RPC errors, home directories or credentials.
    const error = hostErrorText(cause);
    return { control: false, data: false, outdated: false, elapsed: 0, error: isConnectionErrorText(error) ? error : "" };
  } finally {
    clearTimeout(timeout);
  }
}

export function HostDiagnostics({ manager, host, disabled }: {
  manager: HostClientManager;
  host: HostDescriptor;
  disabled: boolean;
}): JSX.Element {
  const { t } = useI18n();
  const [result, setResult] = useState<Diagnostic>();
  const [running, setRunning] = useState(false);
  const [copyState, setCopyState] = useState<"idle" | "copying" | "copied" | "failed">("idle");
  const request = useRef(0);
  const registration = manager.registrationToken?.(host.host_id);
  const sameRegistration = () => manager.has(host.host_id) && manager.registrationToken?.(host.host_id) === registration;
  const probeButton = useRef<HTMLButtonElement>(null);
  const copyButton = useRef<HTMLButtonElement>(null);
  const copyStatusId = useId();
  const focusManualCopy = useCallback((field: HTMLTextAreaElement | null) => {
    // 클립보드 응답을 기다리는 동안 다른 곳으로 옮긴 초점은 그대로 둔다.
    if (field && document.activeElement === copyButton.current) field.focus();
  }, []);
  useLayoutEffect(() => {
    const reset = () => {
      setRunning(false);
      setResult(undefined);
      setCopyState("idle");
    };
    // 같은 화면에서 호스트가 바뀌면 이전 요청의 로딩 상태와 결과를 이어받지 않는다.
    reset();
    const unsubscribe = manager.subscribe(registeredId => {
      // 목록에서 사라졌다가 같은 주소로 복원되면 이전 진단 화면이 재사용될 수 있다.
      if (registeredId !== host.host_id && manager.has(host.host_id)) return;
      request.current++;
      reset();
    });
    return () => {
      request.current++;
      unsubscribe();
    };
  }, [manager, host.host_id]);
  const check = async (reconnect: boolean) => {
    if (running || disabled) return;
    // 재등록 알림을 받기 전의 버튼으로 새 연결을 조회하거나 재접속하지 않는다.
    if (!sameRegistration()) return;
    const id = ++request.current;
    const client = manager.get(host.host_id);
    setRunning(true);
    setCopyState("idle");
    setResult(undefined);
    const next = await diagnoseHost(client, reconnect, () => id === request.current);
    if (id !== request.current) return;
    setRunning(false);
    if (!manager.has(host.host_id) || manager.get(host.host_id) !== client) return;
    setResult(next);
    void manager.refresh().catch(() => undefined);
  };
  const channel = (live: boolean) => t(live ? "hosts.connected" : "hosts.notConnected");
  const reason = result?.error !== undefined ? result.error || t("hosts.probeFailed")
    : result?.outdated ? t("hosts.errorVersion")
    : result && (!result.control || !result.data) ? t("hosts.partial") : "";
  const report = result ? [
    `IYAGI · ${host.host_id.slice(0, 8)}… · ${host.direct_addr}`,
    reason || t("hosts.probeOk"),
    ...(result.platform ? [`${result.platform} · ${result.build} · ${result.elapsed} ms`,
      t("hosts.channels", { control: channel(result.control), data: channel(result.data) })] : []),
  ].join("\n") : "";
  const copyReport = async () => {
    if (copyState === "copying" || !sameRegistration()) return;
    const id = request.current;
    setCopyState("copying");
    try {
      await navigator.clipboard.writeText(report);
      if (id === request.current) setCopyState("copied");
    } catch {
      if (id === request.current) setCopyState("failed");
    }
  };

  return (
    <>
      <button ref={probeButton} type="button" disabled={running || disabled} onClick={() => void check(false)}
        aria-label={`${t("hosts.probe")}: ${host.name} — ${host.direct_addr}`}>
        {t(running ? "hosts.probing" : "hosts.probe")}
      </button>
      {result && <div className="host-probe">
        <p role="status" className={reason ? "host-warning" : "host-notice"}>{reason || t("hosts.probeOk")}</p>
        {result.platform && <>
          <small>{result.platform} · {result.build} · {result.elapsed} ms</small>
          <small>{t("hosts.channels", { control: channel(result.control), data: channel(result.data) })}</small>
        </>}
        <div className="host-actions">
          {reason && !result.outdated && <button type="button" disabled={disabled} onClick={() => void check(true)}>{t("hosts.redial")}</button>}
          <button ref={copyButton} type="button" aria-disabled={copyState === "copying"} onClick={copyReport}>{t("hosts.copyReport")}</button>
          <button type="button" onClick={() => {
            setResult(undefined);
            probeButton.current?.focus();
          }}>{t("hosts.closeProbe")}</button>
          <span id={copyStatusId} role="status" aria-atomic="true"
            className={copyState === "failed" ? "host-warning" : copyState === "copied" ? "host-notice" : undefined}>
            {copyState !== "idle" && t(`hosts.reportCopy.${copyState}`)}
          </span>
        </div>
        {copyState === "failed" && <textarea ref={focusManualCopy} readOnly aria-label={t("hosts.report")}
          aria-describedby={copyStatusId} value={report} onFocus={(event) => event.currentTarget.select()} />}
      </div>}
    </>
  );
}
