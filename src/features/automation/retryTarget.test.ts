/**
 * "이 터미널만 다시 시도"(retryTarget)와 목록 갱신의 경합 — 재시도 요청이 데몬에 접수된 뒤 응답을 기다리는
 * 사이에, 그 대상이 바뀐 목록이 먼저 반영되는 경우. 데몬은 재시도를 접수하면 다음 틱에 바로 가져가므로
 * 느린 응답에서는 "이미 작성 중"인 목록이 응답보다 먼저 온다. 접수된 요청을 거절로 알리면 안 되고,
 * "다시 시도합니다"라는 알림은 목록이 보이는 행(실행 중)과 맞을 때만 낸다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AutomationRule } from "../../generated/AutomationRule";
import { RpcClientError } from "../daemon/client";
import { retryTarget, useAutomationStore } from "./automationStore";
import type { AutomationListClient, AutomationPauseClient } from "./automationStore";

type Target = AutomationRule["targets"][number];

/** `revision`은 실행 버전 — 재시도 접수 전 상태와 접수 응답은 BEFORE, 그 뒤 사건이 난 목록은 AFTER다. `null`은 버전 없는 데몬. */
const BEFORE = "18446744073709551617";
const AFTER = "18446744073709551618";

function rule(targets: Target[], status: AutomationRule["status"] = "active", revision: string | null = BEFORE): AutomationRule {
  return {
    rule_id: "r-1", status, created_at_ms: 1, updated_at_ms: 1, execution_revision: revision ?? undefined,
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ["sess-a", "sess-b"] }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", submit: true, stop_phrase: null, max_fires: null,
      pause_on_user_input: true, writer: { goal: "검토" },
    },
    targets,
  } as unknown as AutomationRule;
}

/** 다시 시도할 수 있는 실패한 대상과, 다른 터미널. */
const failed: Target = {
  session_id: "sess-a", phase: "watching", fires: 0, reason_code: "ai-error", detail: "AI timeout", next_fire_at_ms: 1_900_000_000_000,
};
const idle: Target = { session_id: "sess-b", phase: "watching", fires: 0 };
/** 데몬의 접수 응답 — 다음 틱에 실행되므로 직전 오류가 아직 남아 있다. */
const accepted = () => rule([{ ...failed }, idle]);
/** 데몬의 다음 틱이 접수된 재시도를 가져간 뒤의 대상. */
const writing: Target = { session_id: "sess-a", phase: "watching", fires: 0, in_flight: true, reason_code: "ai-writing" };
const failedAgain: Target = { ...failed, detail: "HTTP 503", next_fire_at_ms: 1_900_000_060_000 };

function harness(initial: AutomationRule = accepted()) {
  let listed = initial;
  const automationList = vi.fn(async () => ({ rules: [listed], history: [] }));
  const update = vi.fn<() => Promise<AutomationRule>>();
  const client = { automationList, automationUpdate: update } as unknown as AutomationPauseClient & AutomationListClient;
  return { client, update, list: (next: AutomationRule) => { listed = next; } };
}

/** 응답을 보류한 채 재시도를 요청하고, 그 사이 목록이 갱신된 뒤에야 접수 응답을 하게 한다. */
async function withListLandingFirst(latest: AutomationRule, shapes: { initial?: AutomationRule; reply?: AutomationRule } = {}) {
  const h = harness(shapes.initial);
  await useAutomationStore.getState().refresh(h.client);
  let finish!: (value: AutomationRule) => void;
  h.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const pending = retryTarget(h.client, "r-1", "sess-a");
  h.list(latest);
  await useAutomationStore.getState().refresh(h.client);
  return { h, pending, answer: () => finish(shapes.reply ?? accepted()) };
}

const store = () => useAutomationStore.getState().rules[0]?.targets;

afterEach(() => {
  useAutomationStore.setState({ rules: [], error: null });
  vi.restoreAllMocks();
});

describe("retryTarget과 목록 갱신의 경합", () => {
  it.each(["접수", "응답 유실", "멈춤 중 응답 유실"])("규칙 전환 뒤 같은 실패가 남아도 전환 전 재시도 결과로 덮지 않는다 (%s)", async outcome => {
    const h = harness();
    const refresh = () => useAutomationStore.getState().refresh(h.client);
    await refresh();
    let finish!: () => void;
    const wait = new Promise<void>(resolve => { finish = resolve; });
    h.update.mockImplementationOnce(async () => {
      await wait;
      if (outcome !== "접수") throw new Error("offline");
      return accepted();
    });
    const pending = retryTarget(h.client, "r-1", "sess-a");
    h.list({ ...rule([{ ...failed }, idle], "paused"), updated_at_ms: 2 });
    await refresh();
    if (outcome !== "멈춤 중 응답 유실") {
      h.list({ ...rule([{ ...failed }, idle], "active", AFTER), updated_at_ms: 3 });
      await refresh();
    }
    const latest = store()?.[0];
    expect(latest).toEqual(failed);
    finish();
    const result = await pending;
    expect(store()?.[0]).toBe(latest);
    expect(result).toBe("superseded");
  });

  it("응답을 기다리는 사이 재시도가 이미 시작된 목록이 오면 접수로 알리고 그 상태를 지킨다", async () => {
    const run = await withListLandingFirst(rule([writing, idle], "active", AFTER));
    run.answer();
    await expect(run.pending).resolves.toBe("accepted");
    expect(store()?.[0]).toMatchObject({ in_flight: true, reason_code: "ai-writing" });
    expect(store()?.[0]).not.toHaveProperty("retryQueued");
  });

  it("응답을 기다리는 사이 재시도가 끝나 다시 실패한 목록이 오면 그 실패를 지키고 '다시 시도합니다'라고 알리지 않는다", async () => {
    const run = await withListLandingFirst(rule([failedAgain, idle], "active", AFTER));
    run.answer();
    await expect(run.pending).resolves.toBe("superseded");
    expect(store()?.[0]).toMatchObject({ reason_code: "ai-error", detail: "HTTP 503" });
    expect(store()?.[0]).not.toHaveProperty("retryQueued");
  });

  it.each<[string, Target, string]>([
    ["보낸 것으로", { session_id: "sess-a", phase: "watching", fires: 1 }, AFTER],
    ["아직 실행 전인데 다른 값만 바뀐 실패로", { ...failed, next_fire_at_ms: 1_900_000_030_000 }, BEFORE],
  ])("응답을 기다리는 사이 대상이 %s 보이는 목록이 오면 덮어쓰지도 알리지도 않는다", async (_kind, latest, revision) => {
    const run = await withListLandingFirst(rule([latest, idle], "active", revision));
    run.answer();
    await expect(run.pending).resolves.toBe("superseded");
    expect(store()?.[0]).toEqual(latest);
  });

  it("알리지 않기로 했으면 그 뒤의 다시 읽기가 접수 응답의 옛 버전을 돌려주지 못한다", async () => {
    const run = await withListLandingFirst(rule([failedAgain, idle], "active", AFTER));
    run.answer();
    await run.pending;
    run.h.list(accepted());
    await useAutomationStore.getState().refresh(run.h.client);
    expect(store()?.[0]).toMatchObject({ detail: "HTTP 503" });
  });

  it("실행 버전 없는 응답에서는 다시 읽기가 뒤로 갈 수 있어, 재시도가 끝난 목록이어도 조용히 넘어가지 않는다", async () => {
    const none = (targets: Target[]) => rule(targets, "active", null);
    const run = await withListLandingFirst(none([failedAgain, idle]), { initial: none([failed, idle]), reply: none([{ ...failed }, idle]) });
    run.answer();
    await expect(run.pending).resolves.toBe("accepted");
    expect(store()?.[0]).toMatchObject({ detail: "HTTP 503" });
    expect(store()?.[0]).not.toHaveProperty("retryQueued");
  });

  it("목록이 바뀌지 않았으면 응답대로 접수 표시(재시도 접수 · 처리 확인 중)를 남긴다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(accepted());
    await expect(retryTarget(h.client, "r-1", "sess-a")).resolves.toBe("accepted");
    expect(store()?.[0]).toMatchObject({ retryQueued: true, reason_code: null, detail: null, next_fire_at_ms: null });
  });

  it("다른 터미널만 바뀐 목록은 재시도한 대상의 접수 표시를 막지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    let finish!: (value: AutomationRule) => void;
    h.update.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const pending = retryTarget(h.client, "r-1", "sess-a");
    h.list(rule([failed, { ...idle, fires: 1 }]));
    await useAutomationStore.getState().refresh(h.client);
    finish(accepted());
    await expect(pending).resolves.toBe("accepted");
    expect(store()?.map(target => [target.session_id, target.fires, "retryQueued" in target]))
      .toEqual([["sess-a", 0, true], ["sess-b", 1, false]]);
  });

  it("재시도한 대상이 목록에서 두 번째여도 그 대상에만 접수 표시를 남긴다", async () => {
    const h = harness();
    h.list(rule([idle, failed]));
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(rule([idle, { ...failed }]));
    await expect(retryTarget(h.client, "r-1", "sess-a")).resolves.toBe("accepted");
    expect(store()?.map(target => [target.session_id, "retryQueued" in target])).toEqual([["sess-b", false], ["sess-a", true]]);
  });

  it.each<[string, AutomationRule]>([
    ["대상이 규칙에서 빠지면", rule([idle], "active", AFTER)],
    ["규칙이 멈추면", rule([failed, idle], "paused", AFTER)],
    ["규칙이 끝나면", rule([failed, idle], "ended", AFTER)],
  ])("접수는 됐어도 응답 전에 %s 다시 시도할 수 없는 상태로 알린다", async (_kind, latest) => {
    const run = await withListLandingFirst(latest);
    run.answer();
    await expect(run.pending).resolves.toBe("changed");
  });

  it("응답의 규칙이 실행 중이 아니면 다시 시도할 수 없는 상태로 알린다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(rule([{ ...failed }, idle], "paused"));
    await expect(retryTarget(h.client, "r-1", "sess-a")).resolves.toBe("changed");
  });

  it("응답에 대상이 없으면 확인할 수 없음으로 알린다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    h.update.mockResolvedValueOnce(rule([idle]));
    await expect(retryTarget(h.client, "r-1", "sess-a")).resolves.toBe("unconfirmed");
  });

  it("확정 거절은 미확인 잠금으로 남기지 않는다", async () => {
    const h = harness();
    await useAutomationStore.getState().refresh(h.client);
    const rejection = new RpcClientError("REVISION_CONFLICT", "changed", false);
    h.update.mockRejectedValueOnce(rejection);
    await expect(retryTarget(h.client, "r-1", "sess-a")).rejects.toBe(rejection);
    expect(store()?.[0]).not.toHaveProperty("retryUnconfirmed");
  });
});
