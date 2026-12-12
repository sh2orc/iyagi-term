import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isPermissionGranted, requestPermission, sendNotification } from "@tauri-apps/plugin-notification";
import { showMobileForegroundNotification } from "./notifications";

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
