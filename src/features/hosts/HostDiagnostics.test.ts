import { expect, it, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import { diagnoseHost } from "./HostDiagnostics";
import { t } from "../../i18n";

it("requests host information and both channels, never including home or arbitrary payloads", async () => {
  const reconnectTransport = vi.fn();
  const client = {
    hostInfo: async () => ({ os: "linux", arch: "aarch64", daemon_build: "1", home_dir: "/private/work", secret: "secret" }),
    transportStatus: async () => ({ controlAlive: true, dataAlive: false, daemonOutdated: true }),
    reconnectTransport,
  } as unknown as DaemonClient;
  const result = await diagnoseHost(client);
  expect(result).toMatchObject({ control: true, data: false, outdated: true, platform: "linux · aarch64", build: "1" });
  expect(JSON.stringify(result)).not.toMatch(/private|secret/);
  expect(reconnectTransport).not.toHaveBeenCalled();
  await diagnoseHost(client, true);
  expect(reconnectTransport).toHaveBeenCalledTimes(1);
});

it("keeps untrusted error content out of diagnostics and bounds a stalled probe", async () => {
  vi.useFakeTimers();
  try {
    const client = {
      transportStatus: vi.fn(),
      hostInfo: vi.fn().mockRejectedValueOnce(new Error("private error")).mockReturnValueOnce(new Promise(() => {})),
    } as unknown as DaemonClient;
    expect((await diagnoseHost(client)).error).toBe("");
    const stalled = diagnoseHost(client);
    await vi.advanceTimersByTimeAsync(15000);
    expect((await stalled).error).toBe(t("hosts.errorUnreachable"));
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});

it("stops before querying a replacement host when redial finishes late", async () => {
  let current = true;
  const hostInfo = vi.fn();
  const transportStatus = vi.fn();
  const client = {
    reconnectTransport: async () => { current = false; },
    hostInfo,
    transportStatus,
  } as unknown as DaemonClient;
  await diagnoseHost(client, true, () => current);
  expect(hostInfo).not.toHaveBeenCalled();
  expect(transportStatus).not.toHaveBeenCalled();
});

it.each(["redial", "host info"])("starts no further queries when %s finishes after the diagnostic deadline", async phase => {
  vi.useFakeTimers();
  try {
    let release!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const info = { os: "linux", arch: "x86_64", daemon_build: "test" };
    const reconnectTransport = vi.fn().mockResolvedValue(undefined);
    const hostInfo = vi.fn().mockResolvedValue(info);
    const transportStatus = vi.fn().mockResolvedValue({ controlAlive: true, dataAlive: true, daemonOutdated: false });
    if (phase === "redial") reconnectTransport.mockReturnValueOnce(delayed);
    else hostInfo.mockReturnValueOnce(delayed.then(() => info));
    const client = { reconnectTransport, hostInfo, transportStatus } as unknown as DaemonClient;

    const first = diagnoseHost(client, phase === "redial");
    await vi.advanceTimersByTimeAsync(15000);
    expect((await first).error).toBe(t("hosts.errorUnreachable"));
    expect(await diagnoseHost(client, true)).toMatchObject({ control: true, data: true });
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(hostInfo).toHaveBeenCalledTimes(phase === "redial" ? 1 : 2);
    expect(transportStatus).toHaveBeenCalledTimes(1);
    expect(vi.getTimerCount()).toBe(0);
  } finally { vi.useRealTimers(); }
});
