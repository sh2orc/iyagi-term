import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import recorded from "../../../tests/fixtures/mission-fleet.json";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient, MissionProgress } from "../daemon/client";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { openMissionFleet, openMissionList } from "./entryPoints";
import { resetMissionConnectionForTests } from "./missionConnection";
import { MissionList } from "./MissionList";
import { upsertMissionSummaries } from "./store";
import { fakeMission, renderUi, resetAllMissionState } from "./testSupport";

const codex = newBinding("codex");
const claude = newBinding("claude");
// 기본은 Codex지만 대체 CLI인 Claude Code가 실제로 돌 수 있다.
const role_bindings: Mission["role_bindings"] = [
  { role: "builder", primary_binding_id: codex.id, fallback_binding_ids: [claude.id] },
];
const primary = () => t("missions.list.primaryCli", { names: "Codex" });
const reply = (mission: Mission, runs: Partial<MissionProgress>) => ({ items: [{
  mission_id: mission.id, revision: mission.revision, total: 4, done: 1, running: 0, current_task: null,
  automatic_wait: 0, running_binding_ids: [], ...runs,
}] });
const building = { running: 1, current_task: "API 만들기", running_binding_ids: [claude.id] };
let ui: ReturnType<typeof renderUi> | undefined;

beforeEach(() => {
  resetAllMissionState();
  // fakeMission의 마지막 갱신 5분 뒤라 '15분 이상 갱신 없음'이 붙지 않는다.
  vi.useFakeTimers({ now: Date.parse("2026-09-13T01:05:00Z") });
});
afterEach(() => {
  ui?.unmount();
  act(() => setMissionClient(null));
  resetTransportFeedForTests();
  resetMissionConnectionForTests();
  vi.useRealTimers();
});

const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

/** 관제가 아닌 ☰ 목록을 열고 진행률을 읽을 때까지 기다린다. */
async function openList(missions: Mission[], missionProgress?: (params: { mission_ids: string[] }) => Promise<unknown>) {
  const missionSnapshot = vi.fn();
  setMissionClient({
    events: { subscribe: () => ({ dispose() {} }) },
    missionList: async ({ archived }: { archived: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    bindingList: async () => ({ bindings: [codex, claude] }),
    missionProgress, missionSnapshot,
  } as unknown as DaemonClient);
  ui = renderUi(<MissionList onClose={() => {}} />);
  const { container } = ui;
  await tick(0);
  await tick(150);
  const row = (m: Mission) => container.querySelector<HTMLElement>(`[data-testid=mission-list-row][data-mission-id="${m.id}"]`)!;
  return { row, text: (m: Mission) => row(m).textContent, missionSnapshot };
}

it("☰ 목록은 실행 중인 작업의 실행 상태와 실제 CLI를 한 번에 읽어 보인다", async () => {
  const busy = fakeMission({ title: "결제", role_bindings });
  const idle = [fakeMission({ state: "paused", role_bindings }), fakeMission({ state: "completed", phase: "done", role_bindings })];
  // 데몬 계약 시험이 남긴 응답이다. 시작 중 2, 중단 중 1, 응답 대기 1.
  const moving = recorded.live.list.items[0] as unknown as Mission;
  const missionProgress = vi.fn(async (_: { mission_ids: string[] }) => ({ items: [
    ...reply(busy, { ...building, running: 2, awaiting_input: 1 }).items, ...recorded.live.progress.items,
  ] }));
  const { row, text, missionSnapshot } = await openList([busy, moving, ...idle], missionProgress);

  for (const part of [t("missions.flow.runningTasks", { count: 2 }), t("missions.flow.waitingTasks", { count: 1 }), "API 만들기",
    t("missions.fleet.activeCli", { names: "Claude Code" })]) expect(text(busy)).toContain(part);
  expect(text(busy)).not.toContain("Codex");
  expect(text(moving)).toContain(`${t("missions.taskStatus.starting")} 2 · ${t("missions.runState.stopping")} 1`);
  expect(text(moving)).toContain(t("missions.flow.waitingTasks", { count: 1 }));
  for (const m of idle) {
    expect(text(m)).toContain(primary());
    expect(row(m).querySelector(".fleet-now")).toBeNull();
  }
  expect(missionProgress.mock.calls.map(([params]) => [...params.mission_ids].sort())).toEqual([[busy.id, moving.id].sort()]);
  expect(missionSnapshot).not.toHaveBeenCalled();
});

it.each(["조회 실패", "진행률이 없는 데몬", "연결 끊김"] as const)("%s: 실행 수와 실제 CLI를 지어내지 않고 기본 CLI만 보인다", async mode => {
  const mission = fakeMission({ role_bindings });
  publishTransportStatus({ connected: true, generation: 1 });
  const { row, text } = await openList([mission], mode === "진행률이 없는 데몬" ? undefined : async () => {
    if (mode === "조회 실패") throw new Error("offline");
    return reply(mission, building);
  });
  if (mode === "연결 끊김") {
    expect(text(mission)).toContain(t("missions.fleet.activeCli", { names: "Claude Code" }));
    act(() => publishTransportStatus({ connected: false, generation: 1 }));
  }
  expect(text(mission)).toContain(primary());
  expect(text(mission)).not.toContain("Claude Code");
  expect(row(mission).querySelector(".fleet-now")).toBeNull();
  expect(text(mission)?.includes(t("missions.fleet.progressMissing"))).toBe(mode === "조회 실패");
});

it("실행이 응답 대기로 바뀌면 열어 둔 목록의 같은 줄을 갱신하고 초점을 유지한다", async () => {
  const mission = fakeMission({ semantic_revision: "5", role_bindings });
  const asking = { ...mission, revision: "6", semantic_revision: "6" };
  const missionProgress = vi.fn().mockResolvedValueOnce(reply(mission, building)).mockResolvedValue(reply(asking, { awaiting_input: 1 }));
  const { row, text } = await openList([mission], missionProgress);
  expect(text(mission)).toContain("API 만들기");
  const button = row(mission).querySelector<HTMLButtonElement>(".mission-list-open")!;
  button.focus();

  act(() => upsertMissionSummaries([asking]));
  await tick(150);
  expect(text(mission)).toContain(t("missions.flow.waitingTasks", { count: 1 }));
  expect(text(mission)).not.toContain("API 만들기");
  expect(document.activeElement).toBe(button);
  expect(missionProgress).toHaveBeenCalledTimes(2);
});

it("읽는 동안 요약의 시각만 갱신돼도 받은 실행 상태를 버리지 않는다", async () => {
  const mission = fakeMission({ semantic_revision: "5", role_bindings });
  const newer = { ...mission, revision: "6", updated_at: "2026-09-13T01:04:00.000Z" };
  let answer!: (value: unknown) => void;
  const missionProgress = vi.fn(() => new Promise<unknown>(resolve => { answer = resolve; }));
  const { text } = await openList([mission], missionProgress);

  act(() => upsertMissionSummaries([newer]));
  await act(async () => { answer(reply(newer, building)); });
  expect(text(mission)).toContain("API 만들기");
  await tick(5000);
  expect(text(mission)).toContain("API 만들기");
  expect(text(mission)).not.toContain(t("missions.fleet.progressMissing"));
  expect(missionProgress).toHaveBeenCalledTimes(1);
});

it("일시정지 중·중단 중인 줄은 끝나지 않은 실행과 CLI를 계속 보이고, 멈춘 줄은 기본 CLI만 보인다", async () => {
  const [pausing, stopping, paused] = (["pausing", "stopping", "paused"] as const).map(state => fakeMission({ state, role_bindings }));
  const missionProgress = vi.fn(async (_: { mission_ids: string[] }) => ({ items: [
    ...reply(pausing, building).items, ...reply(stopping, { stopping: 1 }).items,
  ] }));
  const { text } = await openList([pausing, stopping, paused], missionProgress);
  expect(missionProgress.mock.calls.flatMap(([p]) => p.mission_ids).sort()).toEqual([pausing.id, stopping.id].sort());
  expect(text(pausing)).toContain(t("missions.missionState.pausing"));
  expect(text(pausing)).toContain("API 만들기");
  expect(text(pausing)).toContain(t("missions.fleet.activeCli", { names: "Claude Code" }));
  expect(text(pausing)).not.toContain(primary());
  expect(text(stopping)).toContain(t("missions.runState.stopping") + " 1");
  expect(text(paused)).toContain(primary());
});

it.each([["CLI만 끝나고 결과 저장이 늦어지면", { finalizing: 1, finalizing_since: "2026-09-13T00:00:00Z" }, "missions.process.resultStalled"],
  ["CLI가 오래 조용하면", building, "missions.fleet.quiet"]] as const)("일시정지 중에 %s 그 사실을 알린다", async (_, runs, notice) => {
  const pausing = fakeMission({ state: "pausing", role_bindings, updated_at: "2026-09-13T00:00:00Z" });
  const { text } = await openList([pausing], async () => reply(pausing, runs as Partial<MissionProgress>));
  expect(text(pausing)).toContain(t(notice));
});

it("관제의 방도 일시정지 중에는 실행 중인 CLI의 자리와 할 일을 계속 보인다", async () => {
  const pausing = fakeMission({ state: "pausing", role_bindings });
  openMissionFleet();
  await openList([pausing], async () => reply(pausing, { ...building, running_binding_ids: [codex.id] }));
  const room = ui!.container.querySelector(`[data-space-id="${pausing.id}"]`)!;
  expect(room.querySelector("[data-typing]")).not.toBeNull();
  expect(room.querySelector(".fleet-room-status")?.textContent)
    .toBe(`${t("missions.missionState.pausing")} ${t("missions.fleet.activeCli", { names: "Codex" })}`);
  expect(room.querySelector(".fleet-now")?.textContent).toBe("API 만들기");
});

it.each(["cards", "spaces", "list"])("%s: 대기·실행·완료·실패를 각각 알리고, 도는 할 일이 없으면 데몬이 센 대기 수를 보인다", async view => {
  const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
  const mission = (title: string, change: Partial<Mission> = {}) => fakeMission({ title, role_bindings, ...change });
  // 끝나지 않은 할 일은 모두 3개지만, 차례만 기다리는 것은 2개다. 나머지는 실패했거나 막혀 있다.
  const old = { starting: 0, stopping: 0, awaiting_input: 0, finalizing: 0 }, still = { ...old, waiting: 2 };
  const waiting = mission("waiting"), running = mission("running"), retrying = mission("retrying"), stuck = mission("stuck"),
    uncounted = mission("no count"), oldRetrying = mission("no count, retrying"), oldReplanning = mission("no count, replanning"),
    older = mission("older daemon"), deciding = mission("deciding", { open_decision_count: 1 });
  const completed = mission("completed", { state: "completed", phase: "done" }), failed = mission("failed", { state: "failed" });
  const progress: [Mission, Partial<MissionProgress>][] = [[waiting, still], [running, { ...still, ...building }],
    [retrying, { ...still, automatic_wait: 1 }], [stuck, { ...old, waiting: 0 }], [deciding, still], [older, {}],
    [uncounted, old], [oldRetrying, { ...old, automatic_wait: 1 }], [oldReplanning, { ...old, repair_cycle: 1 }]];
  localStorage.setItem(viewKey, view);
  if (view === "list") openMissionList();
  else openMissionFleet();
  try {
    await openList([completed, failed, ...progress.map(([m]) => m)], async () =>
      ({ items: progress.flatMap(([m, runs]) => reply(m, runs).items) }));
    const text = ({ id }: Mission) => ui!.container.querySelector(
      { cards: `[data-card-id="${id}"]`, spaces: `[data-space-id="${id}"]`, list: `[data-mission-id="${id}"]` }[view]!)!.textContent;
    const queued = t("missions.board.waiting");
    for (const m of [waiting, retrying]) expect(text(m), m.title).toContain(queued + " 2");
    expect(text(retrying)).toContain(t("missions.fleet.recovering", { count: 1 }));
    // 대기 수를 보내지 않는 데몬이면 수를 지어내지 않는다.
    expect(text(uncounted)).toContain(queued);
    expect(text(uncounted)).not.toMatch(new RegExp(queued + " \\d"));
    expect(text(running)).toContain("API 만들기");
    expect(text(completed)).toContain(t("missions.missionState.completed"));
    expect(text(failed)).toContain(t("missions.missionState.failed"));
    // 차례를 기다리는 할 일이 없거나 다른 이유로 멈췄으면 대기라고 하지 않는다.
    for (const m of [running, stuck, deciding, older, oldRetrying, oldReplanning, completed, failed]) expect(text(m), m.title).not.toContain(queued);
  } finally { localStorage.removeItem(viewKey); }
});
