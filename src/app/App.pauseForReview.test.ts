/**
 * App이 만드는 공유 클라이언트에 "초안만 받기" 재시도가 걸리는지 — 규칙 화면과 pane은 그 클라이언트의
 * automationUpdate를 그대로 부른다.
 */
import { afterEach, expect, it, vi } from "vitest";
import { RpcClientError, type DaemonClient } from "../features/daemon/client";
import type { AutomationRule } from "../generated/AutomationRule";
import { useAutomationStore } from "../features/automation/automationStore";
import { App } from "./App";

type Rule = AutomationRule & { rule_revision?: string; execution_revision?: string };

/** App이 받는 클라이언트. `update`는 설치 전 메서드(데몬 쪽), `list`는 다시 읽기다. */
const fake = vi.hoisted(() => {
  const update = vi.fn();
  const list = vi.fn();
  return { update, list, client: { automationUpdate: update, automationList: list, dispose: vi.fn() } };
});

vi.mock("../features/bridge/realClient", async (original) => ({
  ...await original<typeof import("../features/bridge/realClient")>(),
  createDaemonClient: () => fake.client as unknown as DaemonClient,
}));
vi.mock("../features/bridge/hostClients", () => ({ HostClientManager: class { dispose(): void {} } }));
vi.mock("../features/missions/devHarness", () => ({ installMockDaemonTestHarness: vi.fn() }));
vi.mock("../features/hosts/devHarness", () => ({ installMockHostHarness: vi.fn() }));
vi.mock("../features/profiles/autoDiscovery", () => ({ autoConfigureDetectedProfiles: async () => {} }));
vi.mock("./Workbench", () => ({ Workbench: () => null }));

function rule(change: Partial<Rule> = {}): Rule {
  return { rule_id: "r-1", status: "active", updated_at_ms: 7, rule_revision: "spec", execution_revision: "1",
    created_at_ms: 1, targets: [], ...change } as unknown as Rule;
}

afterEach(() => {
  useAutomationStore.setState({ rules: [], error: null });
  vi.clearAllMocks();
});

it("App이 공유 클라이언트의 '초안만 받기'에 재시도를 건다", async () => {
  expect(App).toBeTypeOf("function");
  const installed = fake.client.automationUpdate;
  expect(installed).not.toBe(fake.update);
  useAutomationStore.setState({ rules: [rule()] });
  const accepted = rule({ status: "paused" });
  fake.list.mockResolvedValue({ rules: [rule({ execution_revision: "2" })], history: [] });
  fake.update
    .mockRejectedValueOnce(new RpcClientError("REVISION_CONFLICT", "automation execution changed", false,
      { reason_code: "automation_execution_changed" }))
    .mockResolvedValueOnce(accepted);
  await expect(installed({ rule_id: "r-1", action: "pause_for_review", expected_rule_revision: "spec", expected_execution_revision: "1" }))
    .resolves.toBe(accepted);
  expect(fake.update.mock.calls.map(([params]) => params.expected_execution_revision)).toEqual(["1", "2"]);
});

it("버전 없는 요청은 App을 거쳐도 원래 메서드로 그대로 간다", async () => {
  const plain = { rule_id: "r-1", action: "pause_for_review" as const, expected_rule_revision: "spec" };
  const accepted = rule({ status: "paused" });
  fake.update.mockResolvedValueOnce(accepted);
  await expect(fake.client.automationUpdate(plain)).resolves.toBe(accepted);
  expect(fake.update).toHaveBeenCalledTimes(1);
  expect(fake.update.mock.calls[0][0]).toBe(plain);
  expect(fake.list).not.toHaveBeenCalled();
});
