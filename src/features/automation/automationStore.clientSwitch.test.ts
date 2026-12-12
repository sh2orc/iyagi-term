import { afterEach, expect, it, vi } from "vitest";
import type { AutomationListResult } from "../../generated/AutomationListResult";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useAutomationStore } from "./automationStore";

afterEach(() => useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null, draft: null }));

it("clears old targets while a replacement client loads without losing the form draft", async () => {
  const oldRule = { rule_id: "old", status: "active", targets: [
    { session_id: "a", phase: "paused", reason_code: "ai-auth", fires: 0 },
    { session_id: "b", phase: "paused", reason_code: "cli-draft", fires: 1 },
  ] } as unknown as AutomationRule;
  const newRule = { rule_id: "new", status: "active", targets: [] } as unknown as AutomationRule;
  const oldResult: AutomationListResult = { rules: [oldRule], history: [
    { rule_id: "old", session_id: "b", change: "paused", reason_code: "cli-draft", text: "old instruction", at_ms: 1 },
  ] };
  let finishOld!: (value: AutomationListResult) => void;
  let finishNew!: (value: AutomationListResult) => void;
  const oldClient = { automationList: vi.fn().mockResolvedValueOnce(oldResult)
    .mockImplementationOnce(() => new Promise<AutomationListResult>(resolve => { finishOld = resolve; })) };
  const newClient = { automationList: vi.fn(() => new Promise<AutomationListResult>(resolve => { finishNew = resolve; })) };
  const formDraft = { name: "keep editing" } as never;
  useAutomationStore.setState({ draft: formDraft });
  const refresh = useAutomationStore.getState().refresh;
  await refresh(oldClient);
  expect(useAutomationStore.getState().rules).toEqual([oldRule]);

  const oldRequest = refresh(oldClient);
  const newRequest = refresh(newClient);
  expect(useAutomationStore.getState()).toMatchObject({ rules: [], history: [], loaded: false, draft: formDraft });
  finishOld(oldResult);
  await oldRequest;
  expect(useAutomationStore.getState().rules).toEqual([]);
  finishNew({ rules: [newRule], history: [] });
  await newRequest;
  expect(useAutomationStore.getState()).toMatchObject({ rules: [newRule], loaded: true, draft: formDraft });
});
