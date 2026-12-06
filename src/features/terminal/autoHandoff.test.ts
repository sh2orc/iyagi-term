// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { syncHandoffs, useHandoffRules, watchHandoffs } from "./autoHandoff";
import type { HandoffRule, HandoffRuleAction } from "../daemon/client";
import type { SessionController } from "./sessionController";

afterEach(() => { useHandoffRules.setState({ rules: {} }); vi.restoreAllMocks(); });
const reservation: HandoffRule = { source_id: "original", request_id: "one", status: "armed", provider: "kimi" };

it("restores an offline reservation and attaches its completed session on a later app start", async () => {
  let rows = [reservation];
  const handoffRules = vi.fn(async (action: HandoffRuleAction) => {
    if (action.action === "ack") rows = [];
    return rows;
  });
  const controller = { handoffRules, attachSessionAt: vi.fn(() => true), toast: vi.fn() };
  let stop = watchHandoffs(controller as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useHandoffRules.getState().rules.original).toEqual(reservation));
    stop();
    rows = [{ ...reservation, status: "completed", session_id: "new", workload_id: "work" }];
    stop = watchHandoffs(controller as unknown as SessionController);
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledWith({ action: "ack", source_id: "original", request_id: "one" }));
    expect(controller.attachSessionAt).toHaveBeenCalledTimes(1);
    expect(controller.attachSessionAt).toHaveBeenCalledWith("new", "work", expect.objectContaining({ kind: "new-tab" }));
    expect(useHandoffRules.getState().rules).toEqual({});
  } finally { stop(); }
});

it("retains the later cancellation when a list request is still in flight", async () => {
  let resolve!: (rows: HandoffRule[]) => void;
  const list = syncHandoffs(() => new Promise(r => { resolve = r; }));
  const cancel = syncHandoffs(async () => []);
  await Promise.resolve();
  resolve([reservation]);
  await Promise.all([list, cancel]);
  expect(useHandoffRules.getState().rules).toEqual({});
});

it.each(["review", "interrupted"] as const)("keeps %s visible until the user decides", async status => {
  const review = { ...reservation, status, cwd: "/workspace" };
  const handoffRules = vi.fn(async () => [review]);
  const attachSessionAt = vi.fn();
  useWorkbenchStore.getState().toggleQueueDrawer(false);
  const stop = watchHandoffs({ handoffRules, attachSessionAt } as unknown as SessionController);
  try {
    await vi.waitFor(() => expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true));
    useWorkbenchStore.getState().toggleQueueDrawer(false);
    window.dispatchEvent(new Event("focus"));
    await vi.waitFor(() => expect(handoffRules).toHaveBeenCalledTimes(2));
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(false);
    expect(useHandoffRules.getState().rules.original).toEqual(review);
    expect(attachSessionAt).not.toHaveBeenCalled();
  } finally { stop(); }
});
