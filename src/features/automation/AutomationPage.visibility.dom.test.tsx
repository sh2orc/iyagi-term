import { afterEach, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { useScheduleStore } from "../schedule/scheduleStore";
import { useAutomationStore } from "./automationStore";
import { AutomationPage, type AutomationPageClient } from "./AutomationPage";

let root: Root | null = null;
let container: HTMLElement | null = null;

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null });
  useScheduleStore.setState({ items: [], loaded: false, loadError: false });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("창이 숨겨지면 목록 조회와 카운트다운을 멈추고 다시 보일 때 즉시 갱신한다", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  let hidden = false;
  vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
  const rule: AutomationRule = {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, ended_reason: null,
    spec: { name: "nudge", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true },
    targets: [{ session_id: "sess-a", phase: "watching", fires: 0, next_fire_at_ms: Date.now() + 30_000 }],
  };
  const automationList = vi.fn(async () => ({ rules: [rule], history: [] }));
  const scheduleList = vi.fn(async () => []);
  const client = { automationList, scheduleList } as unknown as AutomationPageClient;
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "automation", automationLeafId: null, modal: null });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => { root!.render(<AutomationPage client={client} />); });

  const countdown = () => container?.querySelector(".automation-target-when")?.textContent;
  const initial = countdown();
  expect(initial).toBeTruthy();
  const initialRuleCalls = automationList.mock.calls.length;
  const initialScheduleCalls = scheduleList.mock.calls.length;
  expect(initialRuleCalls).toBe(1);
  expect(initialScheduleCalls).toBe(1);

  hidden = true;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(automationList).toHaveBeenCalledTimes(initialRuleCalls);
  expect(scheduleList).toHaveBeenCalledTimes(initialScheduleCalls);
  expect(countdown()).toBe(initial);

  hidden = false;
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(automationList).toHaveBeenCalledTimes(initialRuleCalls + 1);
  expect(scheduleList).toHaveBeenCalledTimes(initialScheduleCalls + 1);
  expect(countdown()).not.toBe(initial);
  const resumed = countdown();
  await act(async () => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(automationList).toHaveBeenCalledTimes(initialRuleCalls + 1);
  await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
  expect(automationList).toHaveBeenCalledTimes(initialRuleCalls + 2);
  expect(scheduleList).toHaveBeenCalledTimes(initialScheduleCalls + 2);
  expect(countdown()).not.toBe(resumed);

  act(() => root?.unmount());
  root = null;
  await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
  expect(automationList).toHaveBeenCalledTimes(initialRuleCalls + 2);
});
