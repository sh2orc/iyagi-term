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
