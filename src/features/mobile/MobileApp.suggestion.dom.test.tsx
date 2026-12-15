import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { HostClientManager, HostDescriptor } from "../bridge/hostClients";
import { useDraftStore } from "../summary/draftStore";
import { useSummaryStore } from "../summary/summaryStore";
import { MobileApp } from "./MobileApp";

vi.mock("../terminal/shortcuts", async (original) => ({
  ...await original<typeof import("../terminal/shortcuts")>(),
  currentPlatform: () => "android",
}));
vi.mock("./MobileTerminal", () => ({
  MobileTerminal: ({ sessionId }: { sessionId: string }) => <section data-terminal={sessionId} />,
}));
vi.mock("../summary/draftPersistence", () => ({
  encryptedDraftPersistence: () => ({
    load: async () => ({ drafts: {}, origins: {}, lost: false, latestAt: 0 }),
    save: async () => undefined,
  }),
}));

const container = document.createElement("div");
let root: ReturnType<typeof createRoot>;
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  useSummaryStore.getState().reset();
  useDraftStore.setState({ drafts: {}, origins: {} });
});

async function startFirstInsert() {
  const items: SummaryRecord[] = ["a", "b"].map(session_id => ({
    session_id, enabled: true, status: "waiting_input", summary: session_id, needs_attention: false,
    suggested_input: `suggestion ${session_id}`, source_seq: "4", updated_at_ms: 10, stale: false,
  }));
  const summaryList = vi.fn(async ({ session_ids }: { session_ids: string[] }) => ({
    items: items.filter(item => session_ids.includes(item.session_id)),
  }));
  const remote = {
    systemSnapshot: async () => ({ workloads: items.map(({ session_id }) => ({
      session_id, workload_id: session_id, title: session_id, state: "RUNNING", agent: null,
    })) }),
    summaryList,
  };
  const hosts: HostDescriptor[] = [{ host_id: "remote", name: "Remote", direct_addr: "host:1234",
    color: "#123456", control_alive: true, data_alive: true }];
  const manager = {
    ready: Promise.resolve(), hosts: () => hosts, hostIds: () => ["remote"], get: () => remote,
    subscribe: () => () => undefined, subscribeEvents: () => () => undefined,
  } as unknown as HostClientManager;
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => root.render(<MobileApp manager={manager} />));
  const insert = (index: number) => act(async () => {
    container.querySelectorAll<HTMLButtonElement>(".mobile-summary button")[index].click();
  });
  let finish!: (error?: Error) => void;
  summaryList.mockImplementationOnce(() => new Promise((resolve, reject) => {
    finish = error => error ? reject(error) : resolve({ items: [items[0]] });
  }));
  await insert(0);
  expect(summaryList).toHaveBeenLastCalledWith({ session_ids: ["a"] });
  return { finish, insert, summaryList };
}

it("제안 확인 중 다른 세션을 열면 뒤늦은 응답이 초안을 넣거나 화면을 되돌리지 않는다", async () => {
  const { finish } = await startFirstInsert();
  act(() => container.querySelector<HTMLButtonElement>('[data-session-key="remote:b"]')!.click());
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  await act(async () => finish());
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  expect(useDraftStore.getState().drafts).toEqual({});
});

it.each(["성공", "실패"])("이전 제안의 늦은 %s 응답이 새 제안의 오류와 재시도를 방해하지 않는다", async (result) => {
  const { finish, insert, summaryList } = await startFirstInsert();
  summaryList.mockRejectedValueOnce(new Error("summary unavailable"));
  await insert(1);
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("summary unavailable");
  await act(async () => finish(result === "실패" ? new Error("old error") : undefined));
  expect(container.querySelector('[role="alert"]')?.textContent).toBe("summary unavailable");
  expect(useDraftStore.getState().drafts).toEqual({});
  expect(container.querySelector("[data-terminal]")).toBeNull();
  await insert(1);
  expect(container.querySelector("[data-terminal]")?.getAttribute("data-terminal")).toBe("b");
  expect(useDraftStore.getState().drafts).toEqual({ "remote:b": "suggestion b" });
  expect(useDraftStore.getState().origins).toEqual({ "remote:b": { sourceSeq: "4", updatedAtMs: 10 } });
});
