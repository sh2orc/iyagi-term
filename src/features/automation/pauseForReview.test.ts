/**
 * "자동 입력 끄기 · 초안만 받기"의 재시도 래퍼 — 공유 클라이언트에 설치해 두면, 규칙이 방금 보내거나
 * 실패해서 거절된 요청만 최신 실행 버전으로 한 번 다시 보낸다.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { RpcClientError } from "../daemon/client";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useAutomationStore } from "./automationStore";
import { retryPauseForReviewOnce } from "./pauseForReview";

type Rule = AutomationRule & { rule_revision?: string; execution_revision?: string };
type Params = Pick<AutomationUpdateParams, "rule_id" | "action" | "expected_rule_revision" | "expected_execution_revision">;
type List = () => Promise<{ rules: Rule[]; history: [] }>;

/** 도는 AI 규칙 하나. 갱신 시각·설정 버전은 다른 창의 멈춤·재개·편집이 있어야 바뀐다. */
function rule(change: Partial<Rule> = {}): Rule {
  return { rule_id: "r-1", status: "active", updated_at_ms: 7, rule_revision: "spec", execution_revision: "1",
    created_at_ms: 1, targets: [], ...change } as unknown as Rule;
}

/** 데몬이 "실행 상태가 바뀌었다"고 거절할 때의 오류 — 요청이 옛 실행 버전일 때. */
function refused() {
  return new RpcClientError("REVISION_CONFLICT", "automation execution changed", false,
    { reason_code: "automation_execution_changed" });
}

/** 규칙 화면이 보내는 "초안만 받기" — 사용자가 본 실행 버전("1")을 실은 요청. */
const request: Params = { rule_id: "r-1", action: "pause_for_review", expected_rule_revision: "spec", expected_execution_revision: "1" };

/** 래퍼를 설치한 클라이언트. `update`는 설치 전 메서드(데몬 쪽), `automationList`는 다시 읽기. */
function harness(list: List = async () => ({ rules: [], history: [] })) {
  const update = vi.fn<(params: Params) => Promise<Rule>>();
  const automationList = vi.fn(list);
  const client = { automationUpdate: update, automationList } as unknown as Parameters<typeof retryPauseForReviewOnce>[0];
  const identity = client;
  const original = client.automationUpdate;
  retryPauseForReviewOnce(client);
  return { client, update, automationList, identity, original };
}

afterEach(() => {
  useAutomationStore.setState({ rules: [], error: null });
  vi.restoreAllMocks();
});

describe("retryPauseForReviewOnce", () => {
  it("같은 클라이언트 객체에 설치되고, 규칙이 방금 보내거나 실패해 거절되면 최신 버전으로 한 번 다시 보낸다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const accepted = rule({ status: "paused" });
    const { client, update, automationList, identity, original } = harness(async () => ({ rules: [rule({ execution_revision: "2" })], history: [] }));
    update.mockRejectedValueOnce(refused()).mockResolvedValueOnce(accepted);
    expect(client).toBe(identity);
    expect(client.automationUpdate).not.toBe(original);
    await expect(client.automationUpdate(request)).resolves.toBe(accepted);
    expect(update.mock.calls).toEqual([[request], [{ ...request, expected_execution_revision: "2" }]]);
    expect(automationList).toHaveBeenCalledTimes(1);
  });

  it.each<[string, Rule]>([
    ["재개·멈춤", rule({ execution_revision: "2", updated_at_ms: 8 })],
    ["편집", rule({ execution_revision: "2", rule_revision: "edited" })],
    ["종료", rule({ execution_revision: "2", status: "ended" })],
  ])("다른 창에서 %s되었으면 다시 보내지 않고 거절을 그대로 돌려준다", async (_kind, latest) => {
    useAutomationStore.setState({ rules: [rule()] });
    const error = refused();
    const { client, update } = harness(async () => ({ rules: [latest], history: [] }));
    update.mockRejectedValue(error);
    await expect(client.automationUpdate(request)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[request]]);
  });

  it("화면의 요청보다 먼저 다른 창의 재개가 저장소에 반영되면 새 실행을 멈추지 않는다", async () => {
    const resumed = rule({ execution_revision: "3", updated_at_ms: 9 });
    useAutomationStore.setState({ rules: [resumed] });
    const error = refused();
    const { client, update } = harness(async () => ({ rules: [resumed], history: [] }));
    update.mockRejectedValueOnce(error).mockResolvedValueOnce(rule({ status: "paused" }));

    await expect(client.automationUpdate(request)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[request]]);
  });

  it("한 번만 다시 보낸다 — 다시 거절되면 그 거절을 돌려준다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const first = refused();
    const second = refused();
    const { client, update, automationList } = harness(async () => ({ rules: [rule({ execution_revision: "2" })], history: [] }));
    update.mockRejectedValueOnce(first).mockRejectedValueOnce(second);
    await expect(client.automationUpdate(request)).rejects.toBe(second);
    expect(update.mock.calls.map(([params]) => params.expected_execution_revision)).toEqual(["1", "2"]);
    expect(automationList).toHaveBeenCalledTimes(1);
  });

  it.each<[string, List]>([
    ["읽지 못하면", async () => { throw new Error("offline"); }],
    ["규칙이 없으면", async () => ({ rules: [], history: [] })],
    ["최신 목록에 실행 버전이 없으면", async () => ({ rules: [rule({ execution_revision: undefined })], history: [] })],
  ])("거절 뒤 목록을 %s 옛 버전으로 다시 보내지 않는다", async (_kind, list) => {
    useAutomationStore.setState({ rules: [rule()] });
    const error = refused();
    const { client, update } = harness(list);
    update.mockRejectedValue(error);
    await expect(client.automationUpdate(request)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[request]]);
  });

  it("누른 시점의 규칙을 모르면(목록에 없는 규칙) 다시 보내지 않는다", async () => {
    const error = refused();
    const { client, update, automationList } = harness();
    update.mockRejectedValue(error);
    await expect(client.automationUpdate(request)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[request]]);
    expect(automationList).not.toHaveBeenCalled();
  });

  it("실행 버전 없는 요청은 성공도 거절도 그대로 통과한다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const plain = { rule_id: "r-1", action: "pause_for_review" as const, expected_rule_revision: "spec" };
    const accepted = rule({ status: "paused" });
    const error = refused();
    const { client, update, automationList } = harness(async () => ({ rules: [rule({ execution_revision: "2" })], history: [] }));
    update.mockResolvedValueOnce(accepted).mockRejectedValueOnce(error);
    await expect(client.automationUpdate(plain)).resolves.toBe(accepted);
    await expect(client.automationUpdate(plain)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[plain], [plain]]);
    expect(update.mock.calls[0][0]).toBe(plain);
    expect(automationList).not.toHaveBeenCalled();
  });

  it("다른 동작은 실행 버전을 실어도 거절을 그대로 통과한다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const stop = { ...request, action: "pause" as const };
    const error = refused();
    const { client, update, automationList } = harness();
    update.mockRejectedValue(error);
    await expect(client.automationUpdate(stop)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[stop]]);
    expect(automationList).not.toHaveBeenCalled();
  });

  it.each<[string, RpcClientError]>([
    ["설정 버전 거절", new RpcClientError("REVISION_CONFLICT", "automation rule changed", false, { reason_code: "automation_rule_changed" })],
    ["응답 유실", new RpcClientError("BUSY", "rpc timed out", true)],
  ])("%s은 실행 상태 변경이 아니므로 그대로 돌려준다", async (_kind, error) => {
    useAutomationStore.setState({ rules: [rule()] });
    const { client, update, automationList } = harness(async () => ({ rules: [rule({ execution_revision: "2" })], history: [] }));
    update.mockRejectedValue(error);
    await expect(client.automationUpdate(request)).rejects.toBe(error);
    expect(update.mock.calls).toEqual([[request]]);
    expect(automationList).not.toHaveBeenCalled();
  });
});
