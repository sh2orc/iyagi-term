/**
 * RealDaemonClient를 가짜 전송 계층(IpcAdapter) 위에 놓고, App가 공유 클라이언트에 설치하는
 * "초안만 받기" 재시도(retryPauseForReviewOnce)가 실제로 어떤 RPC를 내보내는지 본다.
 * realClient.test.ts와 같은 연결 대본을 쓰고 bridge_rpc의 응답은 여기서 정한다 — 데몬은 실행하지 않는다.
 */

import { afterEach, describe, expect, it } from "vitest";
import { RpcClientError } from "../daemon/client";
import type { AutomationUpdateParams } from "../../generated/AutomationUpdateParams";
import type { AutomationRule } from "../../generated/AutomationRule";
import { useAutomationStore } from "../automation/automationStore";
import { retryPauseForReviewOnce } from "../automation/pauseForReview";
import type { IpcAdapter } from "./ipc";
import { RealDaemonClient } from "./realClient";

/** realClient.test.ts의 FakeIpc와 같은 가짜 전송 계층. 연결 명령은 고정 응답, bridge_rpc는 대본대로. */
class FakeIpc implements IpcAdapter {
  readonly calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  private readonly handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();

  invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
    this.calls.push({ command, args });
    const handler = this.handlers.get(command);
    if (!handler) return Promise.reject(new Error(`no handler for ${command}`));
    return handler(args ?? {}) as Promise<T>;
  }

  channel<T>(onMessage: (message: T) => void): unknown {
    return { onmessage: (message: unknown) => onMessage(message as T) };
  }

  handle(command: string, handler: (args: Record<string, unknown>) => Promise<unknown>): void {
    this.handlers.set(command, handler);
  }

  /** 데몬이 받은 RPC: [메서드, 매개변수]. 연결 수명 주기 명령은 세지 않는다. */
  rpcs(): Array<[string, Record<string, unknown>]> {
    return this.calls
      .filter(call => call.command === "bridge_rpc")
      .map(call => {
        const { method, params } = call.args as { method: string; params: Record<string, unknown> };
        return [method, params];
      });
  }

  methods(): string[] {
    return this.rpcs().map(([method]) => method);
  }
}

/** realClient.test.ts와 같은 연결 대본. */
function stubLifecycle(ipc: FakeIpc): void {
  ipc.handle("bridge_connect", async () => ({
    daemon_id: "d-1", protocol: 1,
    connection_id: "00000000-0000-4000-8000-000000000001",
    data_token: "secret-data-token", capabilities: { platform: "test" },
  }));
  ipc.handle("bridge_open_data", async () => null);
  ipc.handle("bridge_disconnect", async () => null);
  ipc.handle("bridge_subscribe_events", async () => null);
  ipc.handle("bridge_subscribe_session", async () => null);
  ipc.handle("bridge_unsubscribe_session", async () => null);
  ipc.handle("bridge_ack", async () => null);
  ipc.handle("bridge_connection_status", async () => ({ control_alive: true, data_alive: true }));
}

/** 데몬의 거절 — 전송 계층이 RpcClientError로 바꾸는 모양 그대로. */
type Refusal = { code: string; message: string; retryable: boolean; details?: Record<string, unknown> };
type Reply = Refusal | { result: unknown };

/** 규칙이 방금 보내거나 실패해 실행 버전이 바뀐 때의 거절. */
function executionChanged(): Refusal {
  return { code: "REVISION_CONFLICT", message: "automation execution changed", retryable: false,
    details: { reason_code: "automation_execution_changed" } };
}

/** 대본 순서대로 bridge_rpc에 답하는 가짜 데몬. 대본이 끝난 뒤의 요청은 실패로 만들어 겹침을 드러낸다. */
function daemon(ipc: FakeIpc, replies: Reply[]): void {
  ipc.handle("bridge_rpc", async args => {
    const reply = replies.shift();
    if (!reply) throw { code: "INVALID_ARGUMENT", message: `no scripted reply for ${String(args.method)}`, retryable: false };
    if ("code" in reply) throw reply;
    return reply.result;
  });
}

type Rule = AutomationRule & { rule_revision?: string; execution_revision?: string };

/** 도는 AI 규칙 하나. 갱신 시각·설정 버전은 다른 창의 멈춤·재개·편집이 있어야 바뀐다. */
function rule(change: Partial<Rule> = {}): Rule {
  return { rule_id: "r-1", status: "active", updated_at_ms: 7, rule_revision: "spec", execution_revision: "1",
    created_at_ms: 1, targets: [], ...change } as unknown as Rule;
}

/** 규칙 화면이 보내는 "초안만 받기" — 사용자가 본 실행 버전("1")을 실은 요청. */
const request: AutomationUpdateParams = {
  rule_id: "r-1", action: "pause_for_review", expected_rule_revision: "spec", expected_execution_revision: "1",
};
const moved = rule({ execution_revision: "2" });
const listed: Reply = { result: { rules: [moved], history: [] } };
const update = (params: Record<string, unknown>): [string, Record<string, unknown>] => ["automation.update", params];

const clients: RealDaemonClient[] = [];

/** 연결된 실제 클라이언트. App.tsx가 하듯이 공유 클라이언트에 재시도를 설치한다. */
function connected(replies: Reply[]): { client: RealDaemonClient; ipc: FakeIpc } {
  const ipc = new FakeIpc();
  stubLifecycle(ipc);
  daemon(ipc, replies);
  const client = new RealDaemonClient(ipc);
  retryPauseForReviewOnce(client);
  clients.push(client);
  return { client, ipc };
}

afterEach(() => {
  for (const client of clients.splice(0)) client.dispose();
  useAutomationStore.setState({ rules: [], error: null });
});

const refusal = { name: "RpcClientError", code: "REVISION_CONFLICT", retryable: false,
  details: { reason_code: "automation_execution_changed" } };

describe("RealDaemonClient 위의 '초안만 받기' 재시도", () => {
  it("실행 버전 충돌: 목록을 다시 읽고 최신 버전으로 한 번 다시 보내며, 응답의 rule을 그대로 돌려준다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const accepted = rule({ status: "paused", execution_revision: "2" });
    const { client, ipc } = connected([executionChanged(), listed, { result: { rule: accepted } }]);
    await expect(client.automationUpdate(request)).resolves.toBe(accepted);
    expect(ipc.rpcs()).toEqual([
      update(request),
      ["automation.list", {}],
      update({ ...request, expected_execution_revision: "2" }),
    ]);
  });

  it.each<[string, Rule]>([
    ["재개·멈춤", rule({ execution_revision: "2", updated_at_ms: 8 })],
    ["편집", rule({ execution_revision: "2", rule_revision: "edited" })],
    ["종료", rule({ execution_revision: "2", status: "ended" })],
  ])("다른 창에서 %s되었으면 다시 보내지 않고 데몬의 거절을 그대로 돌려준다", async (_kind, latest) => {
    useAutomationStore.setState({ rules: [rule()] });
    const { client, ipc } = connected([executionChanged(), { result: { rules: [latest], history: [] } }]);
    const error = await client.automationUpdate(request).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(RpcClientError);
    expect(error).toMatchObject(refusal);
    expect(ipc.rpcs()).toEqual([update(request), ["automation.list", {}]]);
  });

  it("다시 보낸 요청도 거절되면 거기서 멈춘다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const { client, ipc } = connected([executionChanged(), listed, executionChanged()]);
    await expect(client.automationUpdate(request)).rejects.toMatchObject(refusal);
    expect(ipc.rpcs()).toEqual([
      update(request),
      ["automation.list", {}],
      update({ ...request, expected_execution_revision: "2" }),
    ]);
  });

  it("다시 읽기가 실패하면 원래 거절을 돌려준다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const { client, ipc } = connected([executionChanged(), { code: "BUSY", message: "list failed", retryable: false }]);
    await expect(client.automationUpdate(request)).rejects.toMatchObject(refusal);
    expect(ipc.methods()).toEqual(["automation.update", "automation.list"]);
  });

  it("실행 버전 없는 요청은 성공도 거절도 그대로 전송 계층으로 간다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const plain = { rule_id: "r-1", action: "pause_for_review" as const, expected_rule_revision: "spec" };
    const accepted = rule({ status: "paused" });
    const ok = connected([{ result: { rule: accepted } }]);
    await expect(ok.client.automationUpdate(plain)).resolves.toBe(accepted);
    expect(ok.ipc.rpcs()).toEqual([update(plain)]);

    // 거절이어도 목록을 읽거나 다시 보내지 않는다 — 뒤의 대본은 그대로 남는다.
    const refused = connected([executionChanged(), listed, { result: { rule: accepted } }]);
    await expect(refused.client.automationUpdate(plain)).rejects.toMatchObject(refusal);
    expect(refused.ipc.rpcs()).toEqual([update(plain)]);
  });

  it.each<[string, AutomationUpdateParams, Refusal]>([
    ["다른 동작의 실행 버전 충돌", { ...request, action: "pause" }, executionChanged()],
    ["설정 버전 거절", request, { code: "REVISION_CONFLICT", message: "automation rule changed", retryable: false,
      details: { reason_code: "automation_rule_changed" } }],
    ["응답 유실", request, { code: "BUSY", message: "rpc timed out", retryable: true }],
    ["연결 끊김", request, { code: "DAEMON_UNAVAILABLE", message: "daemon connection closed", retryable: true }],
  ])("%s에는 목록을 읽지도 다시 보내지도 않는다", async (_kind, params, reply) => {
    useAutomationStore.setState({ rules: [rule()] });
    const { client, ipc } = connected([reply]);
    await expect(client.automationUpdate(params)).rejects.toMatchObject({ code: reply.code });
    expect(ipc.rpcs()).toEqual([update(params)]);
  });

  it("전송 계층이 자기 규칙으로 되풀이하는 pause는 래퍼가 있어도 그대로다", async () => {
    useAutomationStore.setState({ rules: [rule()] });
    const paused = rule({ status: "paused" });
    const stop = { ...request, action: "pause" as const };
    const { client, ipc } = connected([
      { code: "DAEMON_UNAVAILABLE", message: "gone", retryable: true },
      { result: { rule: paused } },
    ]);
    await expect(client.automationUpdate(stop)).resolves.toBe(paused);
    expect(ipc.rpcs()).toEqual([update(stop), update(stop)]);
  });
});
