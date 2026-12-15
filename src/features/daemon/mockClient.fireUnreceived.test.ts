/**
 * 브라우저 미리보기용 모의 데몬의 `fire_unreceived` — 실제 데몬과 같은 계약: 텍스트 규칙에서 아직 한 번도 받지 못한
 * 터미널 하나만 보내고, 받았거나 규칙에 없거나 지금 받을 수 없는 대상은 거절한다.
 */
import { describe, expect, it } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { MockDaemonClient } from "./mockClient";

type Target = AutomationRule["targets"][number];

/** 터미널 a는 이미 한 번 받았고 b는 아직 못 받은 한 글 텍스트 규칙. */
function textRule(targets: Target[] = [
  { session_id: "sess-a", phase: "watching", fires: 1 },
  { session_id: "sess-b", phase: "watching", fires: 0 },
]): AutomationRule {
  return {
    rule_id: "r-1", status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "make test", submit: true, stop_phrase: null, max_fires: null,
    },
    targets,
  } as unknown as AutomationRule;
}

async function withDaemon<T>(rule: AutomationRule, run: (daemon: MockDaemonClient) => Promise<T>): Promise<T> {
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0 });
  try {
    daemon.seedAutomationRules([rule]);
    return await run(daemon);
  } finally {
    daemon.dispose?.();
  }
}

const request = { rule_id: "r-1", action: "fire_unreceived" as const, session_id: "sess-b" };

describe("MockDaemonClient fire_unreceived", () => {
  it("받지 않은 터미널 하나만 보낸다 — 받은 터미널은 그대로다", async () => {
    await withDaemon(textRule(), async daemon => {
      const updated = await daemon.automationUpdate(request);
      expect(updated.targets.map(target => [target.session_id, target.fires, target.manual_fire]))
        .toEqual([["sess-a", 1, undefined], ["sess-b", 1, undefined]]);
    });
  });

  it.each<[string, Target[], string]>([
    ["받은 터미널은", [{ session_id: "sess-a", phase: "watching", fires: 2 }, { session_id: "sess-b", phase: "watching", fires: 1 }], "automation_target_received"],
    ["입력 중인 터미널은", [{ session_id: "sess-a", phase: "watching", fires: 1 }, { session_id: "sess-b", phase: "watching", fires: 0, in_flight: true }], "automation_target_not_ready"],
    ["이미 예약된 터미널은", [{ session_id: "sess-a", phase: "watching", fires: 1 },
      { session_id: "sess-b", phase: "watching", fires: 0, manual_fire: { request_id: "earlier", status: "pending", target_count: 1 } }], "automation_target_not_ready"],
    ["멈춘 터미널은", [{ session_id: "sess-a", phase: "watching", fires: 1 }, { session_id: "sess-b", phase: "paused", fires: 0 }], "automation_target_not_ready"],
  ])("%s 거절한다 — 대상은 그대로다", async (_kind, targets, reason) => {
    await withDaemon(textRule(targets), async daemon => {
      await expect(daemon.automationUpdate({ ...request, session_id: "sess-b" }))
        .rejects.toMatchObject({ code: "INVALID_STATE", details: { reason_code: reason } });
      const listed = await daemon.automationList();
      expect(listed.rules[0].targets).toEqual(targets);
    });
  });

  it("규칙에 없는 대상은 거절한다", async () => {
    await withDaemon(textRule(), async daemon => {
      await expect(daemon.automationUpdate({ ...request, session_id: "sess-z" }))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT", details: { reason_code: "automation_target_missing" } });
    });
  });

  it("AI 규칙과 멈춘 규칙, 대상이 없는 요청은 받지 않는다", async () => {
    const ai = textRule();
    (ai.spec as unknown as { writer: { goal: string } }).writer = { goal: "검토" };
    await withDaemon(ai, async daemon => {
      await expect(daemon.automationUpdate(request)).rejects.toMatchObject({ details: { reason_code: "automation_rule_not_text" } });
    });
    await withDaemon({ ...textRule(), status: "paused" }, async daemon => {
      await expect(daemon.automationUpdate(request)).rejects.toMatchObject({ code: "INVALID_STATE" });
    });
    await withDaemon(textRule(), async daemon => {
      await expect(daemon.automationUpdate({ ...request, session_id: undefined })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    });
  });
});
