/** 방금 시작한 작업은 통합 관제를 열었을 때 '터미널 에이전트' 화면이나 남은 검색 조건에 가려지지 않는다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it } from "vitest";
import type { Mission } from "../../generated/Mission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient } from "../daemon/client";
import { makeLeaf } from "../terminal/splitTree";
import { setMissionClient } from "./clientAccess";
import { type FleetTab, missionFleetOrigin, openMissionFleet, rememberMissionList } from "./entryPoints";
import { MissionFleetPage } from "./MissionList";
import { upsertMissionSummaries } from "./store";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState, setValue } from "./testSupport";

const original = useWorkbenchStore.getState();
const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
let missions: Mission[];

beforeEach(() => {
  resetAllMissionState();
  localStorage.setItem(viewKey, "cards");
  missions = [];
  setMissionClient({
    missionList: async ({ archived }: { archived: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    missionProgress: async () => ({ items: [] }),
    bindingList: async () => ({ bindings: [] }),
  } as unknown as DaemonClient);
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "local", title: "Project", root: makeLeaf("a", "view-a") }],
    activeTabId: "local", focusedLeafId: "a", page: "terminal", modal: null, missionCreate: null, missionProtocol: 1,
    panes: { a: {
      leafId: "a", viewId: "view-a", title: "API", phase: "live", sessionId: "session", workloadId: null,
      cwd: "/project/api", error: null, usage: null, flowBlocked: false,
      agent: { agent: "codex", model: "gpt-test", pid: 10, detected_at_ms: 1 },
    } },
  });
});
afterEach(() => {
  localStorage.removeItem(viewKey);
  useWorkbenchStore.setState(original, true);
  resetAllMissionState();
});

/** 데몬이 새 작업을 만들고 목록 요약을 보낸 뒤의 상태. */
function start(patch: Partial<Mission> = {}) {
  const mission = fakeMission({ title: "방금 시작한 작업", state: "running", created_at: new Date().toISOString(), ...patch });
  missions = [mission, ...missions];
  act(() => upsertMissionSummaries(missions));
  return mission;
}

async function openFleet() {
  openMissionFleet();
  const tab = useWorkbenchStore.getState().tabs.find((item): item is FleetTab => item.kind === "fleet")!;
  const ui = renderUi(<MissionFleetPage tab={tab} />);
  await flushAsync();
  const find = <T extends HTMLElement>(selector: string) => ui.container.querySelector<T>(selector);
  return { ...ui, find, card: (mission: Mission) => find(`[data-card-id="${mission.id}"]`) };
}

// 시작 요청이 끝나기 전이나 시작하지 못한 작업은 초안(draft)이다.
it.each(["draft", "running", "failed"] as const)("에이전트 터미널이 열려 있어도 처음 여는 통합 관제는 방금 시작한 작업을 보인다 (%s)", async state => {
  const mission = start({ state });
  const fleet = await openFleet();
  try {
    expect(fleet.find(".fleet-agents")).toBeNull();
    expect(fleet.card(mission)?.textContent).toContain(mission.title);
  } finally { fleet.unmount(); }
});

it("새로 시작한 작업이 없으면 지금처럼 터미널 에이전트부터 연다", async () => {
  start({ created_at: "2026-09-13T01:00:00.000Z" });
  start({ archived_at: new Date().toISOString() });
  const fleet = await openFleet();
  try {
    expect(fleet.find("[data-agent=a]")).not.toBeNull();
  } finally { fleet.unmount(); }
});

it("에이전트 화면에서 시작한 작업은 예전 검색 조건에도 가려지지 않고, 다시 고른 에이전트 화면은 그대로 돌아온다", async () => {
  let fleet = await openFleet();
  click(fleet.find("[data-testid=fleet-show-missions]"));
  setValue(fleet.find<HTMLInputElement>(".mission-list-search")!, "예전 검색");
  await new Promise(resolve => setTimeout(resolve, 5));
  click(fleet.find("[data-testid=fleet-show-agents]"));
  await new Promise(resolve => setTimeout(resolve, 5));

  // 작성 패널은 시작한 작업의 탭에 관제의 위치를 남긴다(MissionCreateSidebar).
  click(fleet.find("[data-testid=mission-list-new]"));
  const origin = missionFleetOrigin(useWorkbenchStore.getState().missionCreate!)!;
  const mission = start();
  act(() => {
    const tabId = useWorkbenchStore.getState().openMissionTab(mission.id, mission.title, { fromCreate: true })!;
    rememberMissionList(tabId, origin);
    useWorkbenchStore.getState().closeMissionCreate();
  });
  fleet.unmount();

  fleet = await openFleet();
  expect(fleet.find(".fleet-agents")).toBeNull();
  expect(fleet.find<HTMLInputElement>(".mission-list-search")!.value).toBe("");
  expect(fleet.card(mission)?.textContent).toContain(mission.title);

  // 새 작업을 본 뒤 직접 고른 화면은 더 시작한 작업이 없으면 바꾸지 않는다.
  await new Promise(resolve => setTimeout(resolve, 5));
  click(fleet.find("[data-testid=fleet-show-agents]"));
  setValue(fleet.find<HTMLInputElement>(".fleet-agent-search input")!, "api");
  fleet.unmount();
  fleet = await openFleet();
  try {
    expect(fleet.find<HTMLInputElement>(".fleet-agent-search input")?.value).toBe("api");
    expect(fleet.card(mission)).toBeNull();
  } finally { fleet.unmount(); }
});
