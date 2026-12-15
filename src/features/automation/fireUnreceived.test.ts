/**
 * "받지 않은 터미널만 보내기"(fireUnreceivedTargets) — 데몬의 `fire_unreceived`를 대상마다 한 번씩 차례로 보낸다.
 * 텍스트 규칙에는 설정 버전이 없어 요청 ID 없이 보낸다(텍스트 규칙의 지금 보내기와 같다). 이 액션을 모르는
 * 이전 데몬은 계약을 읽지 못하니 "unsupported"로 알리고, 그 밖의 거절은 그대로 던진다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import { RpcClientError } from "../daemon/client";
import { fireUnreceivedTargets, useAutomationStore } from "./automationStore";
import type { AutomationListClient, AutomationPauseClient } from "./automationStore";

/** 터미널 a는 이미 한 번 받았고 b·c는 아직 못 받은 한 글 텍스트 규칙 — 데몬은 텍스트 규칙에 설정 버전을 주지 않는다. */
function rule(id = "r-1"): AutomationRule {
  return {
    rule_id: id, status: "active", created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b", "sess-c"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "make test", submit: true, stop_phrase: null, max_fires: null,
    },
    targets: [
      { session_id: "sess-a", phase: "watching", fires: 1 },
      { session_id: "sess-b", phase: "watching", fires: 0 },
      { session_id: "sess-c", phase: "watching", fires: 0 },
    ],
  } as unknown as AutomationRule;
}

function harness() {
  let listed = rule();
  const automationList = vi.fn(async () => ({ rules: [listed], history: [] }));
  const update = vi.fn<(params: AutomationUpdateParams) => Promise<AutomationRule>>();
  const client = { automationList, automationUpdate: update } as unknown as AutomationPauseClient & AutomationListClient;
  return { client, update, list: (next: AutomationRule) => { listed = next; } };
}

/** 이전 데몬이 이 액션을 모를 때 돌려주는 오류(`dispatch.rs` automation_update). */
const legacyError = () => new RpcClientError("INVALID_ARGUMENT", "invalid automation update payload");
const sent = (h: ReturnType<typeof harness>) => h.update.mock.calls.map(([params]) => params.session_id);

afterEach(() => {
  useAutomationStore.setState({ rules: [], error: null });
  vi.restoreAllMocks();
});

describe("fireUnreceivedTargets", () => {
  it("받지 않은 대상마다 한 번씩 차례로 보낸다 — 요청 ID나 설정 버전은 실지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    expect(useAutomationStore.getState().rules[0]).not.toHaveProperty("rule_revision");
    h.update.mockResolvedValue(rule());
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"])).resolves.toBe("sent");
    expect(h.update.mock.calls.map(([params]) => params)).toEqual([
      { rule_id: "r-1", action: "fire_unreceived", session_id: "sess-b" },
      { rule_id: "r-1", action: "fire_unreceived", session_id: "sess-c" },
    ]);
  });

  it("받을 대상이 없으면 아무것도 보내지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    await expect(fireUnreceivedTargets(h.client, "r-1", [])).resolves.toBe("superseded");
    expect(h.update).not.toHaveBeenCalled();
  });

  it("다른 연결의 클라이언트로는 보내지 않는다", async () => {
    const current = harness();
    const other = harness();
    await useAutomationStore.getState().refresh(current.client);
    await expect(fireUnreceivedTargets(other.client, "r-1", ["sess-b"])).resolves.toBe("superseded");
    expect(other.update).not.toHaveBeenCalled();
    expect(current.update).not.toHaveBeenCalled();
  });

  it("이 액션을 모르는 이전 데몬이면 아무것도 보내지 않은 채 unsupported다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockRejectedValueOnce(legacyError());
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"])).resolves.toBe("unsupported");
    expect(sent(h)).toEqual(["sess-b"]);
  });

  it("몇 개를 보낸 뒤 이전 데몬 오류가 나면 보낸 것까지는 sent다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(rule()).mockRejectedValueOnce(legacyError());
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"])).resolves.toBe("sent");
    expect(sent(h)).toEqual(["sess-b", "sess-c"]);
  });

  it.each<[string, Error]>([
    ["사유 코드가 있는 거절", new RpcClientError("INVALID_ARGUMENT", "invalid automation update payload", false, { reason_code: "automation_target_missing" })],
    ["같은 코드의 다른 오류", new RpcClientError("INVALID_ARGUMENT", "feedback requires rejection")],
    ["다른 코드의 같은 문구", new RpcClientError("INVALID_STATE", "invalid automation update payload")],
    ["연결 오류", new Error("offline")],
  ])("%s은(는) 이전 데몬으로 보지 않고 그대로 던진다 — 다음 대상은 보내지 않는다", async (_kind, error) => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockRejectedValueOnce(error);
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"])).rejects.toBe(error);
    expect(sent(h)).toEqual(["sess-b"]);
  });

  it("데몬의 거절(그 사이 받았다)은 그대로 던진다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "terminal already received this rule's input", false, {
      reason_code: "automation_target_received",
    }));
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b"])).rejects.toMatchObject({ details: { reason_code: "automation_target_received" } });
  });

  it("요청 사이에 연결이 바뀌면 더 보내지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    let finish!: (value: AutomationRule) => void;
    h.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"]);
    await useAutomationStore.getState().refresh(harness().client);
    finish(rule());
    await expect(pending).resolves.toBe("superseded");
    expect(sent(h)).toEqual(["sess-b"]);
  });

  it("다른 규칙의 응답은 더 보내지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(rule("other"));
    await expect(fireUnreceivedTargets(h.client, "r-1", ["sess-b", "sess-c"])).resolves.toBe("superseded");
    expect(sent(h)).toEqual(["sess-b"]);
  });
});
