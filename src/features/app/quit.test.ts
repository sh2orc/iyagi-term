import { expect, it, vi } from "vitest";
import { tauriQuitPort } from "./quit";

const getCurrentWindow = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow }));

it("restores a minimized window before showing and focusing the quit dialog", async () => {
  const calls: string[] = [];
  getCurrentWindow.mockReturnValue({
    unminimize: async () => { await Promise.resolve(); calls.push("restore"); },
    show: async () => { calls.push("show"); },
    setFocus: async () => { calls.push("focus"); },
  });
  await tauriQuitPort().reveal();
  expect(calls).toEqual(["restore", "show", "focus"]);
});

it("still shows and focuses the quit dialog if restoring is unavailable", async () => {
  const show = vi.fn().mockResolvedValue(undefined);
  const setFocus = vi.fn().mockResolvedValue(undefined);
  getCurrentWindow.mockReturnValue({
    unminimize: vi.fn().mockRejectedValue(new Error("restore unavailable")),
    show, setFocus,
  });
  await tauriQuitPort().reveal();
  expect(show).toHaveBeenCalledTimes(1);
  expect(setFocus).toHaveBeenCalledTimes(1);
});
