import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import { t } from "../../i18n";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

it.each(["success", "failure", "blank failure"] as const)("does not show another host's terminals during %s", async (result) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let resolveB!: (value: { workloads: Array<{ session_id: string; title: string }> }) => void;
  let rejectB!: (error: Error) => void;
  const clientA = {
    systemSnapshot: async () => ({ workloads: [{ session_id: "a-session", title: "Terminal A" }] }),
    summaryList: async () => ({ items: [] }),
  };
  const clientB = {
    systemSnapshot: () => new Promise<{ workloads: Array<{ session_id: string; title: string }> }>((resolve, reject) => {
      resolveB = resolve; rejectB = reject;
    }),
    summaryList: async () => ({ items: [] }),
  };
  const hosts: HostDescriptor[] = ["a", "b"].map((id) => ({
    host_id: id, name: id, direct_addr: `${id}:1234`, color: "#123456", control_alive: true, data_alive: true,
  }));
  const manager = {
    get: (id: string) => id === "a" ? clientA : clientB,
    hosts: () => hosts, has: () => true, subscribe: () => () => undefined,
  } as unknown as HostClientManager;
  useSummaryStore.getState().reset();
  useSummaryStore.setState({ openHostId: "a" });
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  try {
    await act(async () => root.render(<ControllerContext.Provider value={{} as SessionController}>
      <SummaryPanel manager={manager} />
    </ControllerContext.Provider>));
    expect(container.textContent).toContain("Terminal A");
    const select = container.querySelector<HTMLSelectElement>(".host-select")!;
    await act(async () => {
      select.value = "b";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(container.textContent).not.toContain("Terminal A");
    expect(container.querySelector(".summary-list article")).toBeNull();
    expect(container.textContent).toContain(t("summary.loadingSessions"));
    expect(container.textContent).not.toContain(t("summary.noSessions"));
    await act(async () => {
      if (result === "success") resolveB({ workloads: [{ session_id: "b-session", title: "Terminal B" }] });
      else rejectB(new Error(result === "failure" ? "host B unavailable" : "   "));
    });
    expect(container.textContent).not.toContain("Terminal A");
    expect(container.textContent).not.toContain(t("summary.loadingSessions"));
    if (result === "success") expect(container.textContent).toContain("Terminal B");
    else {
      const message = container.querySelector(".summary-panel > p[role='alert']")?.textContent;
      expect(message?.trim()).toBeTruthy();
      expect(message).toBe(result === "failure" ? "host B unavailable" : t("summary.loadSessionsFailed"));
      expect(container.textContent).not.toContain(t("summary.noSessions"));
      const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("terminal.overlay.retry"));
      expect(retry).toBeDefined();
      await act(async () => retry!.click());
      expect(container.querySelector(".summary-panel > p[role='alert']")).toBeNull();
      expect(container.textContent).toContain(t("summary.loadingSessions"));
      await act(async () => resolveB({ workloads: [{ session_id: "b-session", title: "Terminal B recovered" }] }));
      expect(container.querySelector(".summary-panel > p[role='alert']")).toBeNull();
      expect(container.textContent).toContain("Terminal B recovered");
      expect(container.textContent).not.toContain(t("summary.loadingSessions"));
      expect(container.textContent).not.toContain("Terminal A");
    }
  } finally {
    await act(async () => root.unmount());
    useSummaryStore.getState().reset();
    container.remove();
    vi.unstubAllGlobals();
  }
});
