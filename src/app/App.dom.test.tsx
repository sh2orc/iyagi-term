import { homeDir } from "@tauri-apps/api/path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { App } from "./App";
import { Workbench } from "./Workbench";

vi.mock("@tauri-apps/api/path", () => ({ homeDir: vi.fn() }));
vi.mock("../features/bridge/ipc", async (original) => ({
  ...await original<typeof import("../features/bridge/ipc")>(),
  isTauri: () => true,
}));
vi.mock("../features/profiles/autoDiscovery", () => ({ autoConfigureDetectedProfiles: async () => {} }));
vi.mock("./Workbench", () => ({
  Workbench: vi.fn(({ home }: { home?: string }) => <main>{home}</main>),
}));
vi.mock("../features/mobile/MobileApp", () => ({ MobileApp: () => <main data-testid="mobile-layout" /> }));

it("retries a failed native home lookup and opens the workbench with the recovered path", async () => {
  let finishLookup!: (home: string) => void;
  const recovery = new Promise<string>((resolve) => { finishLookup = resolve; });
  vi.mocked(homeDir).mockRejectedValueOnce(new Error("lookup interrupted")).mockReturnValueOnce(recovery);

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<App />));
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("lookup interrupted");
    expect(Workbench).not.toHaveBeenCalled();
    const retry = container.querySelector("button");
    expect(retry, "the startup error must offer an in-place retry").not.toBeNull();
    expect(retry!.textContent).toBe(t("app.startup.retry"));

    await act(async () => retry!.click());
    expect(homeDir).toHaveBeenCalledTimes(2);
    expect(container.querySelector('[role="status"]')?.textContent).toBe(t("app.startup.loadingHome"));
    expect(container.querySelector("button")).toBeNull();
    expect(Workbench).not.toHaveBeenCalled();

    await act(async () => finishLookup("/home/recovered"));
    expect(container.querySelector("main")?.textContent).toBe("/home/recovered");
    expect(homeDir).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    container.remove();
  }
});

it("keeps the open automation workbench through portrait rotation until the user leaves", async () => {
  const oldWidth = window.innerWidth;
  const state = useWorkbenchStore.getState();
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  vi.mocked(homeDir).mockResolvedValue("/home/test");
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 844 });
    await act(async () => root.render(<App />));
    act(() => state.openAutomation());
    const workbench = container.querySelector("main");
    expect(workbench?.textContent).toBe("/home/test");
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 390 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector("main")).toBe(workbench);
    await act(async () => state.setPage("terminal"));
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
  } finally {
    act(() => root.unmount());
    useWorkbenchStore.setState(state, true);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
  }
});

it("switches between mobile and desktop layouts at 600px", async () => {
  const oldWidth = window.innerWidth;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  vi.mocked(homeDir).mockResolvedValue("/home/test");
  try {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 600 });
    await act(async () => root.render(<App />));
    expect(container.querySelector('[data-testid="mobile-layout"]')).not.toBeNull();
    await act(async () => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: 601 });
      window.dispatchEvent(new Event("resize"));
    });
    expect(container.querySelector('[data-testid="mobile-layout"]')).toBeNull();
    expect(container.querySelector("main")?.textContent).toBe("/home/test");
  } finally {
    act(() => root.unmount());
    Object.defineProperty(window, "innerWidth", { configurable: true, value: oldWidth });
    container.remove();
  }
});
