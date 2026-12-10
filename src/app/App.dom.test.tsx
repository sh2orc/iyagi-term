import { homeDir } from "@tauri-apps/api/path";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { t } from "../i18n";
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
