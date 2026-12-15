import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SummaryRecord } from "../../generated/SummaryRecord";
import type { HostClientManager } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useSummaryStore } from "./summaryStore";

it("늦게 도착한 목록이 조회 중 켜거나 끈 요약과 종료된 세션의 카드를 되돌리지 않는다", async () => {
  const saved: SummaryRecord = {
    session_id: "saved", enabled: true, status: "done", summary: "저장된 결과",
    needs_attention: false, source_seq: "4", updated_at_ms: 10, stale: false,
  };
  const ended = { ...saved, session_id: "ended", summary: "종료한 세션의 결과" };
  const items: SummaryRecord[] = [
    { ...saved, session_id: "new", enabled: false, status: "idle", summary: "", source_seq: "0", updated_at_ms: 0 },
    saved, ended, { ...saved, session_id: "other", summary: "다른 세션의 결과" },
  ];
  let finish!: () => void;
  const client = {
    systemSnapshot: async () => ({ workloads: items.map(({ session_id }) => ({ session_id, title: session_id })) }),
    summaryConfigGet: async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 }),
    summaryList: vi.fn(() => new Promise(resolve => { finish = () => resolve({ items }); })),
    // summary.set은 요약을 다시 생성하지 않아 생성 시각과 출력 순번이 바뀌지 않는다.
    summarySet: async (id: string, enabled: boolean) => ({ ...items.find(item => item.session_id === id)!, enabled }),
  };
  const hosts: never[] = [];
  const manager = { get: () => client, hosts: () => hosts, subscribe: () => () => undefined } as unknown as HostClientManager;
  const store = useSummaryStore.getState();
  store.reset();
  store.open("local");
  store.upsert("local", saved);
  store.upsert("local", ended);
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const card = (id: string) => container.querySelector(`[data-session-id="${id}"]`)!;
  const toggle = (id: string) => card(id).querySelector<HTMLInputElement>('input[type="checkbox"]')!;
  try {
    await act(async () => root.render(
      <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>,
    ));
    expect(client.summaryList).toHaveBeenCalledOnce();
    await act(async () => toggle("new").click());
    await act(async () => toggle("saved").click());
    act(() => store.forget("local", "ended"));
    expect(toggle("new").checked).toBe(true);
    expect(toggle("saved").checked).toBe(false);
    expect(card("ended").textContent).not.toContain(ended.summary);

    await act(async () => finish());
    expect.soft(toggle("new").checked).toBe(true);
    expect.soft(toggle("saved").checked).toBe(false);
    expect.soft(card("ended").textContent).not.toContain(ended.summary);
    expect(card("other").textContent).toContain("다른 세션의 결과");
  } finally {
    act(() => root.unmount());
    container.remove();
    store.reset();
  }
});
