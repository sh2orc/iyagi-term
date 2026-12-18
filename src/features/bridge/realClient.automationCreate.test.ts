import { expect, it, vi } from "vitest";
import type { AutomationSpec } from "../../generated/AutomationSpec";
import { t } from "../../i18n";
import { RealDaemonClient } from "./realClient";

const spec: AutomationSpec = {
  name: "검토", writer: { goal: "빌드 확인" }, text: "", submit: false, pause_on_user_input: true,
  trigger: { kind: "every", interval_ms: 60000 }, target: { kind: "sessions", session_ids: ["s"] },
};
const target = { session_id: "s", phase: "watching", fires: 0 };
const rule = { rule_id: "r", spec, status: "active", created_at_ms: 1, updated_at_ms: 1, targets: [target] };
const progress = { completed: "", remaining: "", blocker: "", basis: "", strategy_change: false, steps: [] };

function setup(response: unknown) {
  const rpc = vi.fn().mockResolvedValueOnce({ rule: response }).mockResolvedValue({ rule });
  const client = new RealDaemonClient({
    channel: () => ({}),
    invoke: async <T>(command: string) => command === "bridge_rpc" ? rpc() : undefined as T,
  }, () => "test-id");
  return { client, rpc };
}

it.each([
  ["policy", { ...rule, spec: { ...spec, writer: { ...spec.writer, policy: {} } } }],
  ["progress", { ...rule, targets: [{ ...target, progress: {} }] }],
  ["steps", { ...rule, targets: [{ ...target, progress: { ...progress, steps: [{}] } }] }],
  ["risk_confirmation_required", { ...rule, targets: [{ ...target, risk_confirmation_required: "false" }] }],
] as const)("AI 생성 응답의 %s 오류를 거절하고 명시적인 재시도만 허용한다", async (_, response) => {
  const { client, rpc } = setup(response);
  await expect(client.automationCreate({ spec })).rejects.toThrow(t("automation.provider.invalid_response"));
  expect(rpc).toHaveBeenCalledTimes(1);
  await expect(client.automationCreate({ spec })).resolves.toEqual(rule);
});

it("정상적인 정책, 진행 정보와 위험 확인 값은 보존한다", async () => {
  const writer = { ...spec.writer!, policy: { base_url: "http://localhost/v1", model: "local", threshold: "always" as const } };
  const saved = { ...rule, spec: { ...spec, writer }, targets: [{ ...target, progress, risk_confirmation_required: false }] };
  await expect(setup(saved).client.automationCreate({ spec: saved.spec })).resolves.toEqual(saved);
});
