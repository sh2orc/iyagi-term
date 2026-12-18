import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { showMobileForegroundNotification } from "./notifications";
import type { HostClientManager } from "../bridge/hostClients";
import type { DaemonClient } from "../daemon/client";
import { startSummarySync, useSummaryStore } from "../summary/summaryStore";

vi.mock("@tauri-apps/plugin-notification", () => ({
  isPermissionGranted: vi.fn(),
  requestPermission: vi.fn(),
  sendNotification: vi.fn(),
}));

describe("mobile foreground notification", () => {
  const visibility = { hidden: false };
  beforeEach(() => {
    visibility.hidden = false;
    vi.stubGlobal("document", visibility);
    vi.clearAllMocks();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["resolved", "host removed"])("skips an obsolete remote summary while notification permission is pending (%s)", async change => {
    vi.stubGlobal("navigator", { userAgent: "Android" });
    vi.mocked(isPermissionGranted).mockResolvedValue(false);
    let grant!: () => void;
    vi.mocked(requestPermission).mockImplementationOnce(() => new Promise(resolve => {
      grant = () => resolve("granted");
    }));
    type Listener = Parameters<HostClientManager["subscribeEvents"]>[0];
    let emit!: Listener;
    const registrations = new Map([["remote-a", Symbol()], ["remote-b", Symbol()]]);
    const hosts = { registrationToken: (id: string) => registrations.get(id), subscribeEvents: (listener: Listener) => {
      emit = listener;
      return () => undefined;
    } } as unknown as HostClientManager;
    const stop = startSummarySync({} as DaemonClient, hosts);
    const waiting = { session_id: "session", enabled: true, status: "waiting_input" as const, summary: "first?",
      needs_attention: true, source_seq: "4", updated_at_ms: 10, stale: false };
    try {
      emit({ kind: "summary.updated", payload: { record: waiting } }, "remote-a");
      emit({ kind: "summary.updated", payload: { record: { ...waiting, summary: "second?" } } }, "remote-b");
      await Promise.resolve();
      expect(requestPermission).toHaveBeenCalledOnce();
      if (change === "host removed") {
        registrations.delete("remote-a");
      } else {
        emit({ kind: "summary.updated", payload: { record: {
          ...waiting, status: "done", summary: "resolved", needs_attention: false, source_seq: "5", updated_at_ms: 20,
        } } }, "remote-a");
      }
      grant();
      await vi.waitFor(() => expect(sendNotification).toHaveBeenCalledWith(expect.objectContaining({ body: "second?" })));
      expect(sendNotification).toHaveBeenCalledOnce();
    } finally {
      stop();
      useSummaryStore.getState().reset();
    }
  });

  it("shares a pending permission prompt without losing either notification", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(false);
    let finish!: (permission: "granted") => void;
    vi.mocked(requestPermission).mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const first = showMobileForegroundNotification("terminal", "done");
    await Promise.resolve();
    const second = showMobileForegroundNotification("summary", "review");
    await Promise.resolve();
    expect(sendNotification).not.toHaveBeenCalled();
    finish("granted");
    expect(await Promise.all([first, second])).toEqual([true, true]);
    expect(requestPermission).toHaveBeenCalledOnce();
    expect(sendNotification).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenCalledWith({ title: "terminal", body: "done", silent: true });
    expect(sendNotification).toHaveBeenCalledWith({ title: "summary", body: "review", silent: true });
  });

  it("allows the next notification to retry after a shared permission request fails", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(false);
    vi.mocked(requestPermission).mockRejectedValueOnce(new Error("unavailable")).mockResolvedValue("granted");
    const results = await Promise.all([
      showMobileForegroundNotification("terminal", "done"),
      showMobileForegroundNotification("summary", "review"),
    ]);
    expect(results).toEqual([false, false]);
    expect(sendNotification).not.toHaveBeenCalled();
    await expect(showMobileForegroundNotification("next", "done")).resolves.toBe(true);
    expect(requestPermission).toHaveBeenCalledTimes(2);
    expect(sendNotification).toHaveBeenCalledOnce();
  });

  it("does not request permission if the app is hidden during the permission check", async () => {
    let finish!: (granted: boolean) => void;
    vi.mocked(isPermissionGranted).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const result = showMobileForegroundNotification("terminal", "done");
    visibility.hidden = true;
    finish(false);
    await expect(result).resolves.toBe(false);
    expect(requestPermission).not.toHaveBeenCalled();
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("does not notify if the app is hidden while the permission prompt is open", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(false);
    let finish!: (permission: "granted") => void;
    vi.mocked(requestPermission).mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const result = showMobileForegroundNotification("terminal", "done");
    await Promise.resolve();
    expect(requestPermission).toHaveBeenCalledOnce();
    visibility.hidden = true;
    finish("granted");
    await expect(result).resolves.toBe(false);
    expect(sendNotification).not.toHaveBeenCalled();
  });

  it("notifies when permission is granted and the app remains visible", async () => {
    vi.mocked(isPermissionGranted).mockResolvedValue(true);
    await expect(showMobileForegroundNotification("terminal", "done")).resolves.toBe(true);
    expect(sendNotification).toHaveBeenCalledWith({ title: "terminal", body: "done", silent: true });
  });
});
