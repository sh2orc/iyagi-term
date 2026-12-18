import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { HostClientManager } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { DeferredSummaryPanel } from "./DeferredSummaryPanel";
import { useSummaryStore } from "./summaryStore";

it("첫 열기 전에는 요약 설정을 조회하지 않고 다시 열면 저장하지 않은 입력을 유지한다", async () => {
  const client = {
    systemSnapshot: async () => ({ workloads: [] }),
    summaryConfigGet: vi.fn(async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 })),
  };
  const hosts: never[] = [];
  const manager = {
    get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined,
  } as unknown as HostClientManager;
  const store = useSummaryStore.getState();
  store.reset();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const interval = () => host.querySelector<HTMLInputElement>('.summary-config input[type="number"]');
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}>
        <DeferredSummaryPanel manager={manager} />
      </ControllerContext.Provider>,
    ));
    expect(client.summaryConfigGet).not.toHaveBeenCalled();
    await act(async () => store.open("local"));
    await act(async () => { await vi.dynamicImportSettled(); });
    const input = interval()!;
    expect(input.value).toBe("5");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "17");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => store.close());
    expect(interval()).toBeNull();
    await act(async () => store.open("local"));
    expect(interval()?.value).toBe("17");
  } finally {
    act(() => root.unmount());
    host.remove();
    store.reset();
  }
});
