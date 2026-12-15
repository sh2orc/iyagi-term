import { useEffect, useRef, useState } from "react";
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

async function probe(client: DaemonClient, reconnect: boolean): Promise<Diagnostic> {
  if (!client.hostInfo || !client.transportStatus) throw new Error("daemon unavailable");
  if (reconnect && client.reconnectTransport) await client.reconnectTransport();
  const start = performance.now();
  const info = await client.hostInfo();
  const elapsed = Math.round(performance.now() - start);
  const status = await client.transportStatus();
  return {
    control: status.controlAlive,
    data: status.dataAlive,
    outdated: status.daemonOutdated,
    elapsed,
    platform: `${info.os} · ${info.arch}`,
    build: info.daemon_build,
  };
}

export async function diagnoseHost(client: DaemonClient, reconnect = false): Promise<Diagnostic> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      probe(client, reconnect),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => reject(new Error("host diagnostic timed out")), 15000);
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
  useEffect(() => () => { request.current++; }, []);
  const check = async (reconnect: boolean) => {
    if (running || disabled) return;
    const id = ++request.current;
    const client = manager.get(host.host_id);
    setRunning(true);
    setCopyState("idle");
    setResult(undefined);
    const next = await diagnoseHost(client, reconnect);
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
    if (copyState === "copying") return;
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
      <button type="button" disabled={running || disabled} onClick={() => void check(false)}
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
          <button type="button" aria-disabled={copyState === "copying"} onClick={copyReport}>{t("hosts.copyReport")}</button>
          <button type="button" onClick={() => setResult(undefined)}>{t("hosts.closeProbe")}</button>
          <span role="status" aria-atomic="true"
            className={copyState === "failed" ? "host-warning" : copyState === "copied" ? "host-notice" : undefined}>
            {copyState !== "idle" && t(`hosts.reportCopy.${copyState}`)}
          </span>
        </div>
        {copyState === "failed" && <textarea readOnly aria-label={t("hosts.report")} value={report} onFocus={(event) => event.currentTarget.select()} />}
      </div>}
    </>
  );
}
