import { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { HostClientManager } from "../bridge/hostClients";
import type { SessionController } from "../terminal/sessionController";
import { SummaryPanel } from "./SummaryPanel";
import { useDraftStore } from "./draftStore";
import { useSummaryStore } from "./summaryStore";

const renders = vi.hoisted(() => ({ sessions: [] as string[] }));
vi.mock("./SummaryItem", async importOriginal => {
  const { memo } = await import("react");
  const actual = await importOriginal<typeof import("./SummaryItem")>();
  return {
    SummaryItem: memo((props: Parameters<typeof actual.SummaryItem>[0]) => {
      renders.sessions.push(props.workload.session_id!);
      return <actual.SummaryItem {...props} />;
    }),
  };
});

it("profiles a single summary update among 500 sessions", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const sessions = Array.from({ length: 500 }, (_, index) => `session-${index}`);
  const client = {
    systemSnapshot: vi.fn(async () => ({ workloads: sessions.map(session_id => ({ session_id, title: session_id })) })),
    summaryConfigGet: vi.fn(async () => ({ enabled: true, interval_min: 5, max_calls_per_hour: 10 })),
    summaryList: async () => ({ items: [] }),
  };
  const hostList: never[] = [];
  const manager = { get: () => client, hosts: () => hostList, has: () => true, subscribe: () => () => undefined } as unknown as HostClientManager;
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  const durations: number[] = [];
  const initialDrafts = useDraftStore.getState().drafts;
  try {
    useSummaryStore.getState().reset();
    useSummaryStore.getState().open("local");
    await act(async () => root.render(
      <Profiler id="summary-panel" onRender={(_, __, duration) => { durations.push(duration); }}>
        <ControllerContext.Provider value={{} as SessionController}><SummaryPanel manager={manager} /></ControllerContext.Provider>
      </Profiler>,
    ));
    renders.sessions.length = 0;
    for (let index = 1; index <= 5; index++) {
      act(() => useSummaryStore.getState().upsert("local", {
        session_id: "session-0", enabled: true, status: "done", summary: `update-${index}`,
        needs_attention: false, source_seq: String(index), updated_at_ms: index, stale: false,
      }));
    }
    console.info(`[summary-500-update] ${durations.map(value => value.toFixed(2)).join(", ")} ms`);
    expect(renders.sessions).toEqual(Array.from({ length: 5 }, () => "session-0"));
    expect(durations.length).toBeGreaterThan(0);
    expect(container.textContent).toContain("update-5");

    durations.length = 0;
    act(() => useSummaryStore.getState().upsert("remote", {
      session_id: "session-0", enabled: true, status: "done", summary: "other host",
      needs_attention: false, source_seq: "6", updated_at_ms: 6, stale: false,
    }));
    expect(durations).toHaveLength(0);

    renders.sessions.length = 0;
    act(() => useDraftStore.setState({ drafts: { ...initialDrafts, "remote:session-0": "remote draft" } }));
    expect(durations).toHaveLength(0);
    act(() => useDraftStore.setState(state => ({ drafts: { ...state.drafts, "session-0": "local draft" } })));
    expect(renders.sessions).toEqual(["session-0"]);
  } finally {
    await act(async () => root.unmount());
    useDraftStore.setState({ drafts: initialDrafts });
    container.remove();
    useSummaryStore.getState().reset();
    vi.unstubAllGlobals();
  }
});
