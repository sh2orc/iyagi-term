/** 팀 관제의 동시 처리 판 — happy-dom. 원본은 미션 store와 연결 목록뿐이다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Binding } from "../../generated/Binding";
import type { BindingUsage } from "../../generated/BindingUsage";
import type { InstallationStatus } from "../../generated/InstallationStatus";
import type { Mission } from "../../generated/Mission";
import type { MissionPolicyUpdateParams } from "../../generated/MissionPolicyUpdateParams";
import type { Run } from "../../generated/Run";
import { useI18nStore } from "../../i18n";
import type { DaemonClient } from "../daemon/client";
import { resetMissionClientForTests, setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { ParallelWork, withBuilder } from "./ParallelWork";
import { resetMissionStoreForTests, useMissionStore } from "./store";
import { click, dispatch, fakeMission, fakeRun, fakeTask, flushAsync, installMockClient, renderUi, seedStore, type RenderHandle } from "./testSupport";

const ok = { supported: true, reason_code: null };
const binding = (id: string, overrides: Partial<Binding> = {}): Binding => {
  const base = newBinding("claude");
  return { ...base, id, label: id, model_id: id, runtime_version: "2.1.357", checked_at: "2026-12-24T00:00:00.000Z",
    capabilities: { ...base.capabilities, structured_result: ok, events: ok, cancel: ok, scoped_write: ok }, ...overrides };
};
const glm = binding("glm"), codex = binding("codex"), kimi = binding("kimi"), paid = binding("paid", { auth_route: "api_key" });
const off = binding("off", { enabled: false });
const team = (pool: string[] = [], overrides: Partial<Mission> = {}): Mission => {
  const base = fakeMission();
  return { ...base, policy: { ...base.policy, max_parallel_runs: 2, allowed_binding_ids: ["glm", ...pool] },
    role_bindings: [
      { role: "lead", primary_binding_id: "glm", fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: "glm", fallback_binding_ids: [], ...(pool.length && { pool_binding_ids: pool }) },
    ], ...overrides };
};

let ui: RenderHandle | null = null;
const updates: MissionPolicyUpdateParams[] = [];
async function show(mission: Mission, installation: InstallationStatus = "verified") {
  const all = [glm, codex, kimi, paid, off];
  setMissionClient({
    bindingList: async () => { reads += 1; return { bindings: all, usage }; },
    bindingProbe: async ({ binding_id }: { binding_id: string }) =>
      ({ binding: all.find(item => item.id === binding_id), models: [], installation }),
    missionPolicyUpdate: async (params: MissionPolicyUpdateParams) => { updates.push(params); return { revision: "6" }; },
  } as unknown as DaemonClient);
  useMissionStore.setState({ missions: { [mission.id]: mission } });
  ui = renderUi(<ParallelWork mission={mission} models={new Map(all.map(item => [item.id, item]))} usage={usage} disconnected={false} open={open} />);
  await flushAsync();
  // 고르기 전에는 보드가 읽은 이름만 쓰고 목록을 다시 요청하지 않는다.
  expect(reads).toBe(0);
  return ui.container;
}
async function choose(view: HTMLElement) {
  const details = view.querySelector("details")!;
  details.open = true;
  dispatch(details, new Event("toggle"));
  await flushAsync();
}
const open = vi.fn();
let reads = 0;
let usage: BindingUsage[] | undefined;
const use = (binding_id: string | null, held_runs: number, until?: number): BindingUsage =>
  ({ binding_id, held_runs, rate_limited_until_unix_ms: until ? String(until) : null });

beforeEach(() => {
  useI18nStore.setState({ language: "ko" });
  resetMissionStoreForTests();
  updates.length = 0;
  reads = 0;
  usage = undefined;
  open.mockClear();
});
afterEach(() => { ui?.unmount(); ui = null; resetMissionClientForTests(); vi.useRealTimers(); });

const NOW = new Date(2026, 11, 24, 9, 0).getTime();
const HOUR = 3_600_000;
const limit = (resets: number) => ({ observed_at_unix_ms: String(NOW - HOUR), resets_at_unix_ms: String(resets) });
const setRuns = (...runs: Run[]) => act(() => useMissionStore.setState({ runs: Object.fromEntries(runs.map(run => [run.id, run])) }));
const laneText = (view: HTMLElement, id: string) => view.querySelector(`[data-parallel-lane="${id}"]`)?.textContent;
const laneState = (view: HTMLElement, id: string) =>
  [...view.querySelectorAll(`[data-parallel-lane="${id}"] small`)].map(item => item.textContent);

it("CLI마다 지금 도는 할 일을 모두 나란히 보이고 기다리는 이유를 나눠 센다", async () => {
  const mission = team(["codex"]);
  mission.policy.max_parallel_runs = 8;
  const first = fakeTask(mission.id, "running", { title: "로그인" }), second = fakeTask(mission.id, "running", { title: "결제" });
  const ready = fakeTask(mission.id, "planned"), later = fakeTask(mission.id, "planned", { depends_on: [first.id] });
  const runs = [fakeRun(mission.id, first, "running", { binding_snapshot: glm }), fakeRun(mission.id, second, "running", { binding_snapshot: codex }),
    fakeRun("other", fakeTask("other", "running"), "running", { binding_snapshot: codex })];
  useMissionStore.setState({
    tasks: Object.fromEntries([first, second, ready, later].map(task => [task.id, task])),
    runs: Object.fromEntries(runs.map(run => [run.id, run])),
  });
  const view = await show(mission);
  expect(view.querySelector("header")?.textContent).toContain("지금 2개 실행 중 · 구현은 동시에 최대 3개");
  const lane = (id: string) => view.querySelector(`[data-parallel-lane="${id}"]`)?.textContent;
  expect(lane("glm")).toContain("로그인");
  expect(lane("glm")).toContain("빈 자리");
  expect(lane("codex")).toContain("결제");
  expect(lane("codex")).toContain("다른 작업에서 1개 실행 중");
  expect(lane("codex")).not.toContain("빈 자리");
  expect(view.textContent).toContain("구현 할 일 1개가 차례를 기다립니다. 구현 할 일 1개는 앞선 할 일이 끝나야 시작합니다.");
  click(view.querySelector('[data-parallel-lane="codex"] button'));
  expect(open).toHaveBeenCalledWith(second.id, false);
});

it("한도에 걸린 CLI는 해제 시각을 보이고 그 시각이 지나야 빈 자리로 돌아온다", async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
  const mission = team(["codex", "kimi", "paid"]);
  mission.policy.max_parallel_runs = 8;
  const old = fakeTask(mission.id, "failed"), task = fakeTask(mission.id, "running", { title: "로그인" });
  // 한도는 연결의 것이라 다른 작업에서 끝난 실행이 알려도 적용된다.
  const failed = fakeRun("other", old, "failed", { binding_snapshot: glm, rate_limit: limit(NOW + 2 * HOUR) });
  useMissionStore.setState({ tasks: { [old.id]: old, [task.id]: task } });
  setRuns(failed, fakeRun("other", old, "failed", { binding_snapshot: codex, rate_limit: limit(NOW - 1) }));
  const view = await show(mission);
  const header = () => view.querySelector("header")?.textContent;
  expect(laneState(view, "glm")).toEqual(["한도 대기 · 오전 11:00 해제 예정"]);
  expect(laneState(view, "codex")).toEqual(["빈 자리"]);
  expect(header()).toContain("구현은 동시에 최대 6개");

  // 이미 도는 할 일은 그대로 보이고 끝날 때까지 자리를 쓴다.
  setRuns(failed, fakeRun(mission.id, task, "running", { binding_snapshot: glm }));
  expect(laneText(view, "glm")).toContain("로그인");
  expect(laneState(view, "glm")).toEqual(["한도 대기 · 오전 11:00 해제 예정"]);
  expect(header()).toContain("지금 1개 실행 중 · 구현은 동시에 최대 7개");

  await act(async () => { await vi.advanceTimersByTimeAsync(2 * HOUR); });
  expect(laneText(view, "glm")).toContain("로그인");
  expect(laneState(view, "glm")).toEqual(["빈 자리"]);
  expect(header()).toContain("구현은 동시에 최대 8개");
});

it("열지 않은 작업에서 걸린 한도도 데몬이 멈춰 둔 할 일의 해제 시각으로 보인다", async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
  const mission = team(["codex"]);
  mission.policy.max_parallel_runs = 8;
  // 한도를 알린 실행은 이 창에 없고, 이 작업의 할 일에 해제 시각만 남아 있다.
  const held = fakeTask(mission.id, "blocked",
    { binding_id: "glm", blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(NOW + 2 * HOUR) });
  useMissionStore.setState({ tasks: { [held.id]: held } });
  const view = await show(mission);
  expect(laneState(view, "glm")).toEqual(["한도 대기 · 오전 11:00 해제 예정"]);
  expect(laneState(view, "codex")).toEqual(["빈 자리"]);
  expect(view.querySelector("header")?.textContent).toContain("최대 2개");

  await act(async () => { await vi.advanceTimersByTimeAsync(2 * HOUR); });
  expect(laneState(view, "glm")).toEqual(["빈 자리"]);
  expect(view.querySelector("header")?.textContent).toContain("최대 4개");
});

it("다른 작업의 실행이 앱 전체 상한에서 차지한 자리는 빼고 센다", async () => {
  const mission = team(["codex", "kimi", "paid"]);
  mission.policy.max_parallel_runs = 8;
  setRuns(...["a", "b", "c", "d", "e"].map(id => fakeRun("other", fakeTask("other", "running"), "running", { binding_snapshot: binding(id) })));
  expect((await show(mission)).querySelector("header")?.textContent).toContain("최대 3개");
});

it("열지 않은 작업의 자리와 한도를 보드가 읽은 사용 현황으로 센다", async () => {
  vi.useFakeTimers({ now: NOW, toFake: ["Date", "setInterval", "clearInterval"] });
  const mission = team(["codex", "kimi"]);
  mission.policy.max_parallel_runs = 8;
  const task = fakeTask(mission.id, "running", { title: "로그인" });
  setRuns(fakeRun(mission.id, task, "running", { binding_snapshot: glm }));
  usage = [use("glm", 1), use("codex", 2), use("kimi", 0, NOW + 2 * HOUR)];
  const view = await show(mission);
  const header = () => view.querySelector("header")?.textContent;
  // 이 작업의 실행은 다른 작업의 것으로 세지 않는다.
  expect(laneState(view, "glm")).toEqual(["빈 자리"]);
  expect(laneState(view, "codex")).toEqual(["다른 작업에서 2개 실행 중"]);
  expect(laneState(view, "kimi")).toEqual(["한도 대기 · 오전 11:00 해제 예정"]);
  expect(header()).toContain("지금 1개 실행 중 · 구현은 동시에 최대 2개");
  await act(async () => { await vi.advanceTimersByTimeAsync(2 * HOUR); });
  expect(laneState(view, "kimi")).toEqual(["빈 자리"]);
  expect(header()).toContain("최대 4개");
});

it("팀 밖 연결과 데몬이 직접 처리하는 실행도 앱 전체 상한에서 뺀다", async () => {
  const mission = team(["codex", "kimi", "paid"]);
  mission.policy.max_parallel_runs = 8;
  usage = [use("glm", 0), use("codex", 0), use("kimi", 0), use("paid", 0), use("off", 2), use(null, 3)];
  expect((await show(mission)).querySelector("header")?.textContent).toContain("최대 3개");
});

it("사용 현황은 작업의 상태가 바뀔 때만 다시 읽고, 읽지 못하면 지난 값을 둔다", async () => {
  const mission = team(["codex"]);
  mission.policy.max_parallel_runs = 8;
  usage = [use("glm", 0), use("codex", 2)];
  const view = await show(mission);
  const change = async (other: Partial<Mission>) => {
    act(() => useMissionStore.setState(s => ({ missions: { ...s.missions, other: fakeMission({ id: "other", ...other }) } })));
    await flushAsync();
  };
  await change({ revision: "5", semantic_revision: "5" });
  expect(reads).toBe(1);
  // 실행 중인 작업은 1초마다 시간만 저장한다.
  await change({ revision: "6", semantic_revision: "5" });
  expect(reads).toBe(1);
  usage = undefined;
  await change({ revision: "7", semantic_revision: "7" });
  expect(reads).toBe(2);
  expect(laneState(view, "codex")).toEqual(["다른 작업에서 2개 실행 중"]);
  usage = [use("glm", 0), use("codex", 0)];
  await change({ revision: "8", semantic_revision: "8", state: "completed" });
  expect(reads).toBe(3);
  expect(laneState(view, "codex")).toEqual(["빈 자리"]);
});

it("보드는 연결 목록을 한 번만 읽어 사용 현황까지 넘긴다", async () => {
  const mission = team(["codex"]);
  const client = installMockClient({ resourceIntervalMs: 0 });
  const list = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [glm, codex], usage: [use("glm", 0), use("codex", 2)] });
  seedStore({ missions: [mission], tasks: [fakeTask(mission.id, "planned")] });
  ui = renderUi(<OrchestrationBoard mission={mission} decisions={[]} disconnected={false}
    openDecision={vi.fn()} open={vi.fn()} openTab={vi.fn()} openLead={vi.fn()} />);
  await flushAsync();
  expect(laneState(ui.container, "codex")).toEqual(["다른 작업에서 2개 실행 중"]);
  expect(list).toHaveBeenCalledTimes(1);
  client.dispose();
});

it("모델이나 계정을 바꾼 연결에는 지난 한도를 적용하지 않는다", async () => {
  const mission = team(["codex"]);
  mission.policy.max_parallel_runs = 8;
  const task = fakeTask(mission.id, "failed"), rate_limit = limit(Date.now() + HOUR);
  setRuns(fakeRun(mission.id, task, "failed", { binding_snapshot: { ...glm, model_id: "before" }, rate_limit }),
    fakeRun(mission.id, task, "failed", { binding_snapshot: { ...codex, credential_ref: "before" }, rate_limit }));
  const view = await show(mission);
  expect(view.textContent).not.toContain("한도 대기");
  expect(view.querySelector("header")?.textContent).toContain("최대 4개");
});

it("꺼진 연결은 빈 자리로 세지 않고, 병렬 상한은 그대로 지킨다", async () => {
  const mission = team(["codex", "off"]);
  mission.policy.max_parallel_runs = 8;
  const view = await show(mission);
  expect(laneState(view, "off")).toEqual(["연결 꺼짐 · 새 할 일을 받지 않음"]);
  expect(laneState(view, "glm")).toEqual(["빈 자리"]);
  expect(view.querySelector("header")?.textContent).toContain("최대 4개");
  ui?.unmount();
  mission.policy.max_parallel_runs = 3;
  expect((await show(mission)).querySelector("header")?.textContent).toContain("최대 3개");
});

it("CLI를 더하면 설치를 확인한 뒤 구현 팀과 병렬 수를 한 번에 저장한다", async () => {
  const mission = team();
  const view = await show(mission);
  await choose(view);
  // 데몬이 할 일을 옮기지 않는 다른 인증 방식의 연결은 권하지 않는다.
  expect([...view.querySelectorAll<HTMLElement>("[data-parallel-add]")].map(item => item.dataset.parallelAdd)).toEqual(["codex", "kimi"]);
  click(view.querySelector('[data-parallel-add="codex"]'));
  await flushAsync();
  expect(updates).toHaveLength(1);
  expect(updates[0].role_bindings).toEqual([mission.role_bindings[0], { ...mission.role_bindings[1], pool_binding_ids: ["codex"] }]);
  expect(updates[0].policy).toEqual({ ...mission.policy, allowed_binding_ids: ["glm", "codex"], max_parallel_runs: 4 });
  expect(view.querySelector("[role=status]")?.textContent).toContain("추가됨");
});

it("설치 확인에 실패한 CLI는 팀에 넣지 않고 이유를 알린다", async () => {
  const view = await show(team(), "not_found");
  await choose(view);
  click(view.querySelector('[data-parallel-add="codex"]'));
  await flushAsync();
  expect(updates).toEqual([]);
  expect(view.textContent).toContain("실행 파일을 찾지 못했습니다.");
});

it("병렬 수는 상한까지만 올리고, 사용자가 더 높인 값은 내리지 않는다", () => {
  const parallel = (mission: Mission) => withBuilder(mission, "new")?.policy.max_parallel_runs;
  expect(parallel(team(["a", "b", "c", "d"]))).toBe(8);
  const raised = team();
  raised.policy.max_parallel_runs = 7;
  expect(parallel(raised)).toBe(7);
  expect(withBuilder(team(["new"]), "new")).toBeNull();
  expect(withBuilder(team([], { state: "completed" as Mission["state"] }), "new")).toBeNull();
});
