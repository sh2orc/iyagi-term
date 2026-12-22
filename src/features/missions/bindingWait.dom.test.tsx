/** 같은 연결의 동시 실행 한도로 기다리는 할 일의 안내 — happy-dom. 원본은 미션 store의 tasks/runs뿐이다. */

import { afterEach, beforeEach, expect, it } from "vitest";
import type { ExecRecord } from "../../generated/ExecRecord";
import type { Mission } from "../../generated/Mission";
import type { Run } from "../../generated/Run";
import type { Task } from "../../generated/Task";
import { useI18nStore } from "../../i18n";
import { BindingWait, bindingBusyCount } from "./bindingWait";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import { renderUi, type RenderHandle } from "./testSupport";

const mission = (overrides: Partial<Mission> = {}): Mission => ({
  id: "m1", state: "running", phase: "implementing", open_decision_count: 0, candidate_id: null, ...overrides,
} as unknown as Mission);
const task = (id: string, overrides: Partial<Task> = {}): Task => ({
  id, mission_id: "m1", kind: "implement", state: "planned", binding_id: "b1", depends_on: [], active_run_id: null,
  blocked_code: null, dispatch_after_unix_ms: null, integration: null, ...overrides,
} as unknown as Task);
const run = (id: string, state: Run["state"], binding: string | null = "b1", overrides: Partial<Run> = {}): Run => ({
  id, mission_id: "m1", task_id: "t-" + id, state, reconciliation_ref: null,
  binding_snapshot: binding ? { id: binding } : null, ...overrides,
} as unknown as Run);
const byId = <T extends { id: string }>(...items: T[]): Record<string, T> => Object.fromEntries(items.map(item => [item.id, item]));

let ui: RenderHandle | null = null;
function show(m: Mission, t: Task): string | null {
  ui?.unmount();
  ui = renderUi(<BindingWait mission={m} task={t} />);
  return ui.container.querySelector("[data-testid=detail-binding-wait]")?.textContent ?? null;
}

beforeEach(() => {
  useI18nStore.setState({ language: "ko" });
  resetMissionStoreForTests();
});
afterEach(() => { ui?.unmount(); ui = null; });

it("같은 연결의 실행이 한도만큼 자리를 잡았을 때만 센다", () => {
  const waiting = task("t4");
  expect(bindingBusyCount(waiting, byId(run("a", "running")))).toBe(0);
  // 끝난 실행, 다른 연결, 종료를 확인받은 불확실 실행은 자리를 잡지 않는다.
  expect(bindingBusyCount(waiting, byId(run("a", "running"), run("b", "succeeded"), run("c", "running", "b2"),
    run("d", "unknown", "b1", { reconciliation_ref: { sha256: "x" } } as unknown as Partial<Run>)))).toBe(0);
  // 다른 작업의 실행도 같은 연결이면 센다. 멈춘 채 실행 중으로 남은 실행도 데몬은 센다.
  expect(bindingBusyCount(waiting, byId(run("a", "running"), run("b", "stopping", "b1", { mission_id: "m2" })))).toBe(2);
  expect(bindingBusyCount(waiting, byId(run("a", "running"), run("b", "running"), run("c", "unknown")))).toBe(3);
  expect(bindingBusyCount(task("t5", { binding_id: null }), byId(run("a", "running"), run("b", "running")))).toBe(0);
});

it("준비된 할 일에 실행 수와 한도를 알리고, 다른 이유로 기다리는 할 일에는 보이지 않는다", () => {
  useMissionStore.setState({
    tasks: byId(task("done", { state: "succeeded" }), task("open", { state: "running" })),
    runs: byId(run("a", "running"), run("b", "running")),
  });
  expect(show(mission(), task("t4", { depends_on: ["done"] })))
    .toBe("같은 모델 연결에서 2개가 실행 중이라 차례를 기다립니다(연결 하나에 동시 2개까지). 다른 모델을 배정하면 바로 시작할 수 있습니다.");
  expect(show(mission(), task("t4", { state: "ready" }))).not.toBeNull();
  for (const [m, t] of [
    [mission(), task("t4", { depends_on: ["open"] })],
    [mission(), task("t4", { blocked_code: "binding_unavailable" })],
    [mission(), task("t4", { state: "running", active_run_id: "a" })],
    [mission(), task("t4", { kind: "review" })],
    [mission({ state: "paused" }), task("t4")],
    [mission({ open_decision_count: 1 }), task("t4")],
  ] as const) expect(show(m, t)).toBeNull();
  // 자리가 나면 사라진다.
  useMissionStore.setState({ runs: byId(run("a", "running"), run("b", "succeeded")) });
  expect(show(mission(), task("t4"))).toBeNull();
});

it("자리를 잡은 실행의 프로세스가 끝난 채 멈춰 있으면 기다려도 자리가 나지 않을 수 있다고 덧붙인다", () => {
  const exited = (runId: string, ended_at: string): ExecRecord =>
    ({ id: "x-" + runId, mission_id: "m1", run_id: runId, state: "exited", ended_at } as unknown as ExecRecord);
  useMissionStore.setState({
    runs: byId(run("a", "running", "b1", { exec_id: "x-a" } as Partial<Run>), run("b", "running", "b1", { exec_id: "x-b" } as Partial<Run>)),
    // 하나는 몇 시간 전에 끝났고, 하나는 방금 끝났다(정상적인 결과 저장 구간).
    execs: byId(exited("a", "2026-12-21T15:28:56.915Z"), exited("b", new Date().toISOString())),
  });
  expect(show(mission(), task("t4"))).toBe("같은 모델 연결에서 2개가 실행 중이라 차례를 기다립니다(연결 하나에 동시 2개까지). 다른 모델을 배정하면 바로 시작할 수 있습니다."
    + " 그중 1개는 프로세스가 끝났는데 결과 저장이 지연되고 있어, 기다려도 자리가 나지 않을 수 있습니다. 그 할 일을 열어 확인하세요.");
});
