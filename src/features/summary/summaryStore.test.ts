import { beforeEach, describe, expect, it } from "vitest";
import { loadHostSummaries, startSummarySync, summaryFor, useSummaryStore } from "./summaryStore";
import type { DaemonClient, DaemonEventListener } from "../daemon/client";
import type { SummaryRecord } from "../../generated/SummaryRecord";

function record(sessionId = "session"): SummaryRecord {
  return {
    session_id: sessionId, enabled: true, status: "working", summary: "working", needs_attention: false,
    suggested_input: "echo safe", source_seq: "4", updated_at_ms: 10, stale: false,
  };
}

describe("summary store", () => {
  beforeEach(() => useSummaryStore.setState({ records: {}, openHostId: null }));

  it("keeps identical session ids separate by host and loads typed RPC results", async () => {
    const client = { summaryList: async () => ({ items: [record()] }) } as DaemonClient;
    await loadHostSummaries(client, "host-a", ["session"]);
    await loadHostSummaries(client, "host-b", ["session"]);
    expect(summaryFor("host-a", "session")?.source_seq).toBe("4");
    expect(summaryFor("host-b", "session")?.source_seq).toBe("4");
    expect(Object.keys(useSummaryStore.getState().records).sort()).toEqual(["host-a:session", "host-b:session"]);
  });

  it("marks a cached draft stale when its session emits new output", async () => {
    let listener: DaemonEventListener | undefined;
    const client = {
      summaryList: async () => ({ items: [record()] }),
      events: { subscribe: (next: DaemonEventListener) => { listener = next; return { dispose: () => { listener = undefined; } }; } },
    } as DaemonClient;
    await loadHostSummaries(client, "local", ["session"]);
    const stop = startSummarySync(client);
    listener?.({ kind: "session.output", payload: { session_id: "session" } as never });
    expect(summaryFor("local", "session")?.stale).toBe(true);
    stop();
  });

  it("marks an updated draft stale without losing the draft", () => {
    const current = record();
    useSummaryStore.getState().upsert("host-a", current);
    useSummaryStore.getState().upsert("host-a", { ...current, stale: true });
    expect(summaryFor("host-a", "session")).toMatchObject({ stale: true, suggested_input: "echo safe" });
  });
});
