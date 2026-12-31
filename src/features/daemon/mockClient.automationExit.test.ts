/**
 * 브라우저 미리보기용 모의 데몬의 터미널 종료 처리 — 실제 데몬과 같은 계약: 끝난 터미널에는 자동 입력을 보내지 않고,
 * 작성 중이던 AI 입력은 보내지 않은 채 중단을 알린다(`mockAutomationExit.ts`).
 */
import { describe, expect, it } from "vitest";
import type { AutomationChangedPayload } from "../../generated/AutomationChangedPayload";
import type { AutomationRule } from "../../generated/AutomationRule";
import type { LaunchRequest } from "../../generated/LaunchRequest";
import { MockDaemonClient } from "./mockClient";

type Target = AutomationRule["targets"][number];

function shellLaunch(requestId: string): LaunchRequest {
  return {
    request_id: requestId, profile_id: "shell", cwd: "/tmp", program: "/bin/zsh", argv: [], env_overrides: {},
    mode: "shell", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
    policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
  };
}

/** 터미널 둘(a·b)과, 그 둘을 대상으로 하는 규칙 하나. `targets`는 a·b 순서의 대상 상태다. */
async function daemonWith(spec: Record<string, unknown>, targets: (Omit<Target, "session_id"> | null)[], status = "active") {
  const queue: Array<() => void> = [];
  const daemon = new MockDaemonClient({ resourceIntervalMs: 0, schedule: fn => queue.push(fn) });
  const a = (await daemon.workloadLaunch(shellLaunch("exit-a"))).session_id!;
  const b = (await daemon.workloadLaunch(shellLaunch("exit-b"))).session_id!;
  const ids = [a, b];
  daemon.seedAutomationRules([{
    rule_id: "r-1", status, created_at_ms: 1, updated_at_ms: 1, execution_revision: "1",
    spec: {
      name: "nudge", target: { kind: "sessions", session_ids: ids }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "make test", submit: true, stop_phrase: null, max_fires: null, ...spec,
    },
    targets: targets.flatMap((target, i) => target ? [{ session_id: ids[i], ...target }] : []),
  } as unknown as AutomationRule]);
  const changes: AutomationChangedPayload[] = [];
  daemon.events.subscribe(event => { if (event.kind === "automation.changed") changes.push(event.payload); });
  const drain = () => { while (queue.length > 0) queue.shift()!(); };
  const targetsNow = async () => (await daemon.automationList()).rules[0].targets;
  return { daemon, a, b, changes, drain, targetsNow };
}

const watching = { phase: "watching", fires: 0 } as const;

describe("MockDaemonClient: 터미널이 끝난 뒤의 자동 입력", () => {
  it("끝난 터미널의 대상은 닫히고, 지금 보내기는 남은 터미널에만 보낸다", async () => {
    const { daemon, a, b, changes, drain, targetsNow } = await daemonWith({}, [{ ...watching, fires: 2, last_fired_at_ms: 7 }, watching]);
    daemon.killSession(a, 1);
    drain();
    expect(changes.map(change => [change.change, change.session_id, change.reason_code]))
      .toEqual([["target_done", a, "session-exited"]]);
    const sent = await daemon.automationUpdate({ rule_id: "r-1", action: "fire_now" });
    // 보낸 횟수는 종료 전 그대로다 — 끝난 터미널에는 다시 가지 않았다.
    expect(sent.targets).toEqual([
      { session_id: a, phase: "done", fires: 2, last_fired_at_ms: 7, reason_code: "session-exited" },
      expect.objectContaining({ session_id: b, phase: "watching", fires: 1 }),
    ]);
    expect(await targetsNow()).toEqual(sent.targets);
    daemon.dispose();
  });

  it("고른 터미널이 모두 끝나면 지금 보내기를 거절하고 아무것도 보내지 않는다", async () => {
    const { daemon, a, b, targetsNow } = await daemonWith({}, [watching, watching]);
    daemon.killSession(a, 1);
    daemon.killSession(b, 1);
    await expect(daemon.automationUpdate({ rule_id: "r-1", action: "fire_now" })).rejects.toMatchObject({ code: "INVALID_STATE" });
    expect((await targetsNow()).map(target => [target.phase, target.fires, target.reason_code]))
      .toEqual([["done", 0, "session-exited"], ["done", 0, "session-exited"]]);
    daemon.dispose();
  });

  it("AI가 작성 중이던 입력은 보내지 않고 중단을 알린다", async () => {
    const { daemon, a, b, changes, drain, targetsNow } = await daemonWith({ text: "", writer: { goal: "검토" } },
      [{ ...watching, reason_code: "ai-error" }, watching]);
    const retried = await daemon.automationUpdate({ rule_id: "r-1", action: "retry_target", session_id: a });
    expect(retried.targets[0]).toMatchObject({ in_flight: true, reason_code: "ai-writing" });
    daemon.killSession(a, 1);
    drain();
    expect(changes.map(change => [change.change, change.session_id, change.reason_code, change.text]))
      .toEqual([["target_done", a, "ai-session-ended", null]]);
    expect(await targetsNow()).toEqual([
      { session_id: a, phase: "done", fires: 0, reason_code: "ai-session-ended" },
      { session_id: b, ...watching },
    ]);
    daemon.dispose();
  });

  it("이미 보낸 수동 실행의 영수증은 닫힌 대상에 남는다", async () => {
    const receipt = { request_id: "fire-1", target_count: 2, status: "completed" } as const;
    const { daemon, a, targetsNow } = await daemonWith({}, [{ ...watching, fires: 1, manual_fire: receipt }, { ...watching, fires: 1, manual_fire: receipt }]);
    daemon.killSession(a, 1);
    expect((await targetsNow())[0]).toEqual({ session_id: a, phase: "done", fires: 1, reason_code: "session-exited", manual_fire: receipt });
    daemon.dispose();
  });

  it.each<[string, Record<string, unknown>, Omit<Target, "session_id">, string]>([
    ["이미 끝난 대상은 끝난 이유를", {}, { phase: "done", fires: 3, reason_code: "stop-phrase" }, "active"],
    ["끝난 규칙의 대상은 마지막 상태를", {}, watching, "ended"],
  ])("%s 그대로 둔다", async (_name, spec, target, status) => {
    const { daemon, a, changes, drain, targetsNow } = await daemonWith(spec, [target, watching], status);
    daemon.killSession(a, 1);
    drain();
    expect(changes).toEqual([]);
    expect((await targetsNow())[0]).toEqual({ session_id: a, ...target });
    daemon.dispose();
  });

  it("기록 조회는 실행하지 못한 예약을 터미널 끝과 따로 거른다 — 데몬(history.rs `status`)과 같은 이름이다", async () => {
    const { daemon, a } = await daemonWith({}, [{ phase: "watching", fires: 0 }, { phase: "watching", fires: 0 }]);
    const record = (reason_code: string, at_ms: number) =>
      ({ rule_id: "r-1", name: "nudge", change: "target_done", session_id: a, reason_code, at_ms }) as AutomationChangedPayload;
    daemon.seedAutomationRules((await daemon.automationList()).rules,
      [record("fire-target-excluded", 3), record("fire-session-exited", 2), record("session-exited", 1)]);
    const reasons = async (status: string) => (await daemon.automationHistoryQuery({ status })).history.map(entry => entry.reason_code);

    expect(await reasons("not_run")).toEqual(["fire-target-excluded", "fire-session-exited"]);
    expect(await reasons("target_done")).toEqual(["session-exited"]);
  });

  it("모든 터미널 규칙은 끝난 터미널을 알림 없이 뺀다", async () => {
    const { daemon, a, b, changes, drain, targetsNow } = await daemonWith({ target: { kind: "all" } }, [watching, watching]);
    daemon.killSession(a, 1);
    drain();
    expect(changes).toEqual([]);
    expect(await targetsNow()).toEqual([{ session_id: b, ...watching }]);
    daemon.dispose();
  });

  it("검토를 기다리던 초안은 전처럼 닫힌다 — 초안과 검토 ID는 남지 않는다", async () => {
    const { daemon, a, changes, drain, targetsNow } = await daemonWith({ text: "", writer: { goal: "검토" }, protected: true }, [
      { phase: "paused", fires: 0, reason_code: "ai-approval", pending_text: "다음 지시", review_status: "pending", review_id: "review-1" },
      watching,
    ]);
    daemon.killSession(a, 1);
    drain();
    expect(changes.map(change => [change.change, change.text])).toEqual([["updated", null]]);
    expect((await targetsNow())[0]).toEqual({ session_id: a, phase: "done", fires: 0, reason_code: "session-exited" });
    daemon.dispose();
  });
});
