import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet, openMissionList } from "./entryPoints";
import { FLEET_PAGE_SIZE } from "./MissionFleet";
import { MissionList } from "./MissionList";
import { upsertMissionSummaries, useMissionStore } from "./store";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
const originalSync = useMissionStore.getState().syncMission;

beforeEach(() => {
  resetAllMissionState();
  localStorage.setItem(viewKey, "cards");
});
afterEach(() => {
  useMissionStore.setState({ syncMission: originalSync });
  localStorage.removeItem(viewKey);
});

/** 데몬은 실행이 끝나기를 기다리는 pausing에서도 재개를 받는다(term-core `apply_control`). */
async function show(missions: Mission[], open: () => void, conflict?: (id: string) => void, answered?: Promise<void>) {
  const control = vi.fn(async ({ mission_id, expected_revision }: MissionControlParams) => {
    await answered;
    if (conflict && expected_revision === "5") throw new RpcClientError("REVISION_CONFLICT", "changed");
    return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
  });
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    missionControl: control,
  } as unknown as DaemonClient);
  if (conflict) useMissionStore.setState({ syncMission: async id => conflict(id) });
  open();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  return {
    ui, find: (selector: string) => ui.container.querySelector<HTMLButtonElement>(selector),
    sent: () => control.mock.calls.map(([p]) => [p.mission_id, p.action, p.expected_revision]),
  };
}

it("목록에서 일시정지 중인 작업도 바로 재개하고, 중단 중인 작업에는 버튼을 두지 않는다", async () => {
  const pausing = fakeMission({ state: "pausing", revision: "5" });
  const stopping = fakeMission({ state: "stopping", revision: "5" });
  const { ui, find, sent } = await show([pausing, stopping], openMissionList);
  try {
    const toggle = find(`[data-mission-id="${pausing.id}"] .mission-list-toggle`);
    expect(toggle?.textContent).toBe(t("missions.control.resume"));
    expect(find(`[data-mission-id="${stopping.id}"] .mission-list-toggle`)).toBeNull();
    click(toggle);
    await flushAsync();
    expect(sent()).toEqual([[pausing.id, "resume", "5"]]);
  } finally { ui.unmount(); }
});

it.each(["페이지", "선택한 카드"])("%s 일괄 재개는 일시정지·일시정지 중인 작업을 함께 보내고 나머지는 뺀다", async scope => {
  const paused = fakeMission({ state: "paused", revision: "5" });
  const pausing = fakeMission({ state: "pausing", revision: "5" });
  const others = (["running", "stopping", "completed"] as const).map(state => fakeMission({ state, revision: "5" }));
  const { ui, find, sent } = await show([paused, pausing, ...others], openMissionFleet);
  try {
    if (scope === "선택한 카드") {
      click(find(".fleet-selection button"));
      click(find("[data-select-shown]"));
      expect(ui.container.querySelectorAll("[data-control-target=resume]")).toHaveLength(2);
      expect(ui.container.querySelectorAll("[data-control-target=pause]")).toHaveLength(1);
    }
    const button = find(scope === "페이지" ? "[data-testid=fleet-resume]" : '[data-selected-action="resume"]');
    expect(button?.textContent).toContain("2");
    click(button);
    await flushAsync();
    expect(sent().sort()).toEqual([[paused.id, "resume", "5"], [pausing.id, "resume", "5"]].sort());
  } finally { ui.unmount(); }
});

it("일괄 재개가 충돌하면 그사이 실행이 끝난 작업도, 새로 일시정지한 작업도 다시 보내지 않는다", async () => {
  const finished = fakeMission({ state: "pausing", revision: "5" });
  const pausedAgain = fakeMission({ state: "paused", revision: "5" });
  const { ui, find, sent } = await show([finished, pausedAgain], openMissionFleet, id => upsertMissionSummaries([
    id === finished.id ? { ...finished, state: "paused", revision: "6" } : { ...pausedAgain, state: "pausing", revision: "7" },
  ]));
  try {
    click(find("[data-testid=fleet-resume]"));
    await flushAsync();
    expect(sent().sort()).toEqual([[finished.id, "resume", "5"], [pausedAgain.id, "resume", "5"]].sort());
  } finally { ui.unmount(); }
});

it.each([
  ["paused", "pausing"],
  ["paused", "paused"],
  ["pausing", "pausing"],
] as const)("일괄 재개의 7번째 이후 차례를 기다리는 동안 재개 후 새로 일시정지한 작업(%s → %s)은 보내지 않는다", async (state, again) => {
  const missions = Array.from({ length: FLEET_PAGE_SIZE + 2 }, () => fakeMission({ state, revision: "5", semantic_revision: "5" }));
  let answer!: () => void;
  const { ui, find, sent } = await show(missions, openMissionFleet, undefined, new Promise<void>(resolve => { answer = resolve; }));
  try {
    click(find(".fleet-selection button"));
    click(find("[data-select-shown]"));
    click(find('[data-selected-action="resume"]'));
    const first = sent().map(([id]) => id);
    expect(first).toHaveLength(FLEET_PAGE_SIZE);
    const [pausedAgain, waiting] = missions.filter(m => !first.includes(m.id));
    // 그사이의 running은 화면에 도착하지 않았다. 다른 작업은 시간 기록으로 revision만 올랐다.
    act(() => upsertMissionSummaries([
      { ...pausedAgain, state: again, revision: "7", semantic_revision: "7" }, { ...waiting, revision: "9" },
    ]));
    await act(async () => answer());
    await flushAsync();
    expect(sent().slice(FLEET_PAGE_SIZE)).toEqual([[waiting.id, "resume", "9"]]);
    expect(find("[data-testid=fleet-control-result]")?.textContent).toContain(t("missions.fleet.controlUnsent", { count: 1 }));
    // 상태 이름이 그대로라 화면만으로 알 수 없으면 이유를 알린다.
    expect(find("[data-fleet-inspect-error]")?.dataset.fleetInspectError).toBe(state === again ? pausedAgain.id : undefined);
  } finally { ui.unmount(); }
});

it.each((["목록", "페이지", "선택한 카드"] as const).flatMap(scope => ([
  ["paused", "paused"], ["pausing", "pausing"], ["pausing", "paused"],
] as const).map(([state, again]) => [scope, state, again] as const)))(
  "%s에서 보낸 재개가 충돌한 사이 재개했다 다시 멈춘 작업(%s → %s)은 그대로 두고, 다시 누르면 보낸다", async (scope, state, again) => {
  const mission = fakeMission({ state, revision: "5" });
  // 재개와 새 일시정지가 한 번에 도착하면 화면에는 그사이의 running이 보이지 않는다.
  const { ui, find, sent } = await show([mission, fakeMission({ state: "running" })], scope === "목록" ? openMissionList : openMissionFleet,
    () => upsertMissionSummaries([{ ...mission, state: again, revision: "7" }]));
  const resume = () => {
    if (scope === "선택한 카드") {
      click(find(".fleet-selection button"));
      click(find(`[data-card-id="${mission.id}"]`));
    }
    click(find({
      목록: `[data-mission-id="${mission.id}"] .mission-list-toggle`, 페이지: "[data-testid=fleet-resume]",
      "선택한 카드": '[data-selected-action="resume"]',
    }[scope]));
  };
  try {
    resume();
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "resume", "5"]]);
    expect(ui.container.textContent).toContain(t("missions.error.stale"));
    resume();
    await flushAsync();
    expect(sent()).toEqual([[mission.id, "resume", "5"], [mission.id, "resume", "7"]]);
    expect(ui.container.textContent).not.toContain(t("missions.error.stale"));
  } finally { ui.unmount(); }
});

it.each([
  ["spaces", ".fleet-zone-sign > span", () => t("missions.space.counts", { total: 3, running: 2, attention: 0 })],
  ["status", ".mission-map-group[data-lane=working] .mission-map-label b", () => "2"],
  ["groups", ".mission-group-head small", () => t("missions.groups.counts", { active: 2, attention: 0 })],
])("관제(%s)는 CLI가 끝날 때까지 일시정지 중·중단 중인 작업을 실행 중으로 센다", async (view, at, shown) => {
  localStorage.setItem(viewKey, view);
  // 그룹별 보기는 새 작업을 만들 수 있을 때만 열린다.
  const { missionProtocol } = useWorkbenchStore.getState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
  const pausing = fakeMission({ title: "멈추는 중", state: "pausing", revision: "5" });
  const stopping = fakeMission({ title: "중단하는 중", state: "stopping", revision: "5" });
  const { ui, find } = await show([pausing, stopping, fakeMission({ state: "paused" })], openMissionFleet);
  const count = (name: string) => find(`[data-metric=${name}] .mission-list-count`)?.textContent;
  try {
    expect([count("running"), count("paused")]).toEqual(["2", "1"]);
    expect(ui.container.querySelector(at)?.textContent).toBe(shown());
    click(find("[data-metric=running]"));
    await flushAsync();
    expect(ui.container.textContent).toContain(pausing.title);
    expect(ui.container.textContent).toContain(stopping.title);
    expect(ui.container.textContent).toContain(t("missions.missionState.pausing"));
    // 실행이 끝났다는 요약이 오면 일시정지로 옮긴다.
    act(() => upsertMissionSummaries([{ ...pausing, state: "paused", revision: "6" }]));
    await flushAsync();
    expect([count("running"), count("paused")]).toEqual(["1", "2"]);
  } finally {
    ui.unmount();
    useWorkbenchStore.setState({ missionProtocol });
  }
});
