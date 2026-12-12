import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SummaryConfig } from "../../generated/SummaryConfig";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

const configA: SummaryConfig = { enabled: true, interval_min: 11, max_calls_per_hour: 12 };
const configB: SummaryConfig = { enabled: false, interval_min: 25, max_calls_per_hour: 30 };

async function setup(getA: () => Promise<SummaryConfig>, getB: () => Promise<SummaryConfig>, saveA = vi.fn(async (value: SummaryConfig) => value)) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const common = { systemSnapshot: async () => ({ workloads: [] }), summaryList: async () => ({ items: [] }) };
  const clientA = { ...common, summaryConfigGet: getA, summaryConfigSet: saveA };
  const clientB = { ...common, summaryConfigGet: getB, summaryConfigSet: vi.fn(async (value: SummaryConfig) => value) };
  const hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: `${id}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = { get: (id: string) => id === "a" ? clientA : clientB,
    hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  useSummaryStore.setState({ records: {}, observedOutput: {}, openHostId: "a" });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => root.render(<ControllerContext.Provider value={{} as SessionController}>
    <SummaryPanel manager={manager} />
  </ControllerContext.Provider>));
  return {
    container, clientA, clientB,
    async switchTo(id: string) {
      await act(async () => {
        const select = container.querySelector<HTMLSelectElement>(".host-select")!;
        select.value = id;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      });
    },
    interval() { return container.querySelector<HTMLInputElement>('.summary-config input[type="number"]'); },
    async close() {
      await act(async () => root.unmount());
      useSummaryStore.setState({ records: {}, observedOutput: {}, openHostId: null });
      container.remove();
      vi.unstubAllGlobals();
    },
  };
}

it("hides loaded settings from the previous host until the newly selected host responds", async () => {
  const pendingB = deferred<SummaryConfig>();
  const ui = await setup(async () => configA, () => pendingB.promise);
  try {
    expect(ui.interval()?.value).toBe("11");
    await ui.switchTo("b");
    expect(ui.interval()).toBeNull();
    expect(ui.container.textContent).toContain(t("summary.loadingConfig"));
    expect([...ui.container.querySelectorAll("button")].some((item) => item.textContent === t("summary.saveConfig"))).toBe(false);
    await act(async () => pendingB.resolve(configB));
    expect(ui.interval()?.value).toBe("25");
  } finally { await ui.close(); }
});

it.each(["success", "failure"] as const)("does not apply an old host's late %s response", async (result) => {
  const pendingA = deferred<SummaryConfig>();
  const pendingB = deferred<SummaryConfig>();
  const ui = await setup(() => pendingA.promise, () => pendingB.promise);
  try {
    expect(ui.interval()).toBeNull();
    await ui.switchTo("b");
    expect(ui.interval()).toBeNull();
    expect(ui.container.textContent).toContain(t("summary.loadingConfig"));
    await act(async () => pendingB.resolve(configB));
    expect(ui.interval()?.value).toBe("25");
    await act(async () => {
      if (result === "success") pendingA.resolve(configA);
      else pendingA.reject(new Error("old host failed"));
    });
    expect(ui.interval()?.value).toBe("25");
    expect(ui.container.textContent).not.toContain("old host failed");
  } finally { await ui.close(); }
});

it("keeps host-specific edits and ignores an earlier save after switching away and back", async () => {
  const save = deferred<SummaryConfig>();
  const saveA = vi.fn(() => save.promise);
  const ui = await setup(async () => configA, async () => configB, saveA);
  try {
    const interval = ui.interval()!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(interval, "77");
      interval.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(ui.interval()?.value).toBe("77");
    const button = [...ui.container.querySelectorAll("button")].find((item) => item.textContent === t("summary.saveConfig"))!;
    await act(async () => button.click());
    expect(saveA).toHaveBeenCalledWith({ ...configA, interval_min: 77 });
    await ui.switchTo("b");
    expect(ui.interval()?.value).toBe("25");
    await ui.switchTo("a");
    expect(ui.interval()?.value).toBe("77");
    await act(async () => save.resolve({ ...configA, interval_min: 11 }));
    expect(ui.interval()?.value).toBe("77");
    expect(ui.container.textContent).not.toContain(t("summary.saved"));
  } finally { await ui.close(); }
});

it("reports a failed settings load and retries without exposing default values", async () => {
  const getA = vi.fn().mockRejectedValueOnce(new Error("config unavailable")).mockResolvedValueOnce(configA);
  const ui = await setup(getA, async () => configB);
  try {
    expect(ui.interval()).toBeNull();
    expect(ui.container.textContent).toContain("config unavailable");
    const retry = [...ui.container.querySelectorAll("button")].find((item) => item.textContent === t("summary.retryConfig"))!;
    await act(async () => retry.click());
    expect(getA).toHaveBeenCalledTimes(2);
    expect(ui.interval()?.value).toBe("11");
  } finally { await ui.close(); }
});
