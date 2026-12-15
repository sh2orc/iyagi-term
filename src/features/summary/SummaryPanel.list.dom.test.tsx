import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SummaryListResult } from "../../generated/SummaryListResult";
import { t } from "../../i18n";
import type { HostClientManager } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useSummaryStore.getState().reset();
  useSummaryStore.getState().open("local");
  container = document.body.appendChild(document.createElement("div"));
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  useSummaryStore.getState().reset();
  vi.unstubAllGlobals();
});

async function render(sessions: string[], summaryList: () => Promise<SummaryListResult>) {
  const client = {
    systemSnapshot: vi.fn(async () => ({ workloads: sessions.map(id => ({ session_id: id, title: id })) })),
    summaryConfigGet: vi.fn(async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 })),
    summaryList,
  };
  const hosts: never[] = [];
  const manager = { get: () => client, hosts: () => hosts, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  await act(async () => root.render(
    <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
  ));
  return client;
}

it("세션이 없으면 빈 목록만 표시하고 요약을 요청하지 않는다", async () => {
  const list = vi.fn().mockRejectedValue(new Error("offline"));
  await render([], list);
  expect(container.querySelector(".summary-list")?.textContent).toBe(t("summary.noSessions"));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(list).not.toHaveBeenCalled();
});

it("요약을 불러오는 동안과 실패했을 때 빈 요약으로 단정하지 않고 기존 목록에서 요약만 다시 읽는다", async () => {
  const cached = {
    session_id: "cached", enabled: true, status: "done" as const, summary: "Saved progress",
    needs_attention: false, source_seq: "1", updated_at_ms: 1, stale: false,
  };
  useSummaryStore.getState().upsert("local", cached);
  let reject!: (cause: Error) => void;
  let finish!: (result: SummaryListResult) => void;
  const list = vi.fn()
    .mockImplementationOnce(() => new Promise((_, fail) => { reject = fail; }))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const client = await render(["cached", "new", "empty"], list);
  const items = container.querySelector(".summary-list")!;
  const saved = items.querySelector('[data-session-id="cached"]')!;
  expect(saved.textContent).toContain(cached.summary);
  expect(items.querySelector('[role="status"]')?.textContent).toBe(t("summary.loadingSummaries"));
  expect(items.textContent).not.toContain(t("summary.empty"));

  await act(async () => reject(new Error("offline")));
  expect(container.querySelector('[role="alert"]')?.textContent).toContain("offline");
  expect(items.textContent).not.toContain(t("summary.empty"));
  const retry = [...container.querySelectorAll("button")].find(button => button.textContent === t("summary.retrySummaries"))!;
  await act(async () => retry.click());
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(items.querySelector('[role="status"]')?.textContent).toBe(t("summary.loadingSummaries"));
  expect(items.querySelector('[data-session-id="cached"]')).toBe(saved);
  expect(list).toHaveBeenCalledTimes(2);
  expect(list).toHaveBeenLastCalledWith({ session_ids: ["cached", "new", "empty"] });
  expect(client.systemSnapshot).toHaveBeenCalledTimes(1);
  expect(client.summaryConfigGet).toHaveBeenCalledTimes(1);

  await act(async () => finish({ items: [cached, { ...cached, session_id: "new", summary: "Recovered progress" },
    { ...cached, session_id: "empty", summary: "" }] }));
  expect(items.querySelector('[role="status"]')).toBeNull();
  expect(container.textContent).not.toContain(t("summary.retrySummaries"));
  expect(items.querySelector('[data-session-id="new"]')?.textContent).toContain("Recovered progress");
  expect(items.querySelector('[data-session-id="empty"]')?.textContent).toContain(t("summary.empty"));
});
