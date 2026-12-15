import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, onTestFinished, vi } from "vitest";
import type { DaemonClient } from "../daemon/client";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationHistoryQuery } from "../../generated/AutomationHistoryQuery";
import type { AutomationHistorySlice } from "../../generated/AutomationHistorySlice";
import { useAuditPage } from "./auditPages";

const FILTERS = {};

function entry(id: string): AutomationChangedPayload {
  return { event_id: id, at_ms: 100, rule_id: "rule", change: "fired" };
}

function page(revision: string, ids: string[], nextBefore: string | null = null): AutomationHistorySlice {
  return {
    history: ids.map(entry), next_before: nextBefore, pending_save: false,
    total: ids.length, matched: ids.length, retention_days: 0,
    revision, catalog: [], catalog_next: null,
  };
}

it("2페이지에서 revision이 바뀌면 이전 before를 버리고 첫 페이지를 읽는다", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const calls: Partial<AutomationHistoryQuery>[] = [];
  let daemonRevision = "v1";
  const read = async (query: Partial<AutomationHistoryQuery>): Promise<AutomationHistorySlice> => {
    calls.push(query);
    const revision = query.revision ?? daemonRevision;
    if (revision === "v1") return query.before === "a" ? page("v1", ["b"]) : page("v1", ["a"], "a");
    if (query.before !== undefined) return page("v2", []);
    return page("v2", ["new"]);
  };
  const client: Pick<DaemonClient, "automationHistoryQuery"> = { automationHistoryQuery: read };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let current!: ReturnType<typeof useAuditPage>;
  function Harness({ revision }: { revision: string }) {
    current = useAuditPage(client, revision, FILTERS);
    return null;
  }
  const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); });
  onTestFinished(() => {
    act(() => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  });

  await act(async () => { root.render(<Harness revision="v1" />); });
  await flush();
  expect(current.page?.history[0]?.event_id).toBe("a");
  await act(async () => { current.next(); });
  await flush();
  expect(current.start).toBe(1);
  expect(current.previous).toBe(true);
  expect(current.page?.history[0]?.event_id).toBe("b");

  daemonRevision = "v2";
  await act(async () => { root.render(<Harness revision="v2" />); });
  await flush();
  expect(current.start).toBe(0);
  expect(current.previous).toBe(false);
  expect(current.page?.history[0]?.event_id).toBe("new");
  expect(calls.at(-1)).toMatchObject({ before: undefined, catalog_offset: 0 });
  expect(calls.at(-1)?.revision).toBeUndefined();
});
