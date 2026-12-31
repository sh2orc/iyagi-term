/** 통합 관제의 결정·결과 확인 표시는 작업이 멈춰 있다는 사실을 가리지 않는다. 답한 뒤 재개까지 해야 하기 때문이다. */
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient } from "../daemon/client";
import { publishTransportStatus } from "../daemon/transportFeed";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { upsertMissionSummaries } from "./store";
import { fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
const { missionProtocol } = useWorkbenchStore.getState();
beforeEach(() => {
  resetAllMissionState();
  useWorkbenchStore.setState({ missionProtocol: 1 });
});
afterEach(() => {
  useWorkbenchStore.setState({ missionProtocol });
  localStorage.removeItem(viewKey);
});

it.each([
  ["cards", "[data-card-id]", "b"],
  ["spaces", "[data-space-id]", ".fleet-room-status b"],
  ["groups", "[data-group-mission]", "b"],
] as const)("%s: 결정이 남은 일시정지 작업을 실행 중인 작업과 구분하고, 재개하면 표시를 지운다", async (view, item, status) => {
  localStorage.setItem(viewKey, view);
  const decision = (state: "running" | "paused" | "pausing" | "stopping") => fakeMission({ title: state, state,
    repository_path: "/work/" + state, open_decision_count: 1, revision: "5" });
  const [running, paused, pausing, stopping] = (["running", "paused", "pausing", "stopping"] as const).map(decision);
  const review = fakeMission({ title: "review", state: "paused", phase: "awaiting_acceptance", revision: "5" });
  const missions = [running, paused, pausing, stopping, review];
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    missionProgress: async () => ({ items: [] }),
    bindingList: async () => ({ bindings: [] }),
  } as unknown as DaemonClient);
  act(() => publishTransportStatus({ connected: true, generation: 1 }));
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  try {
    await flushAsync();
    const shown = ({ id }: { id: string }) => [...ui.container.querySelectorAll<HTMLElement>(item)]
      .find(el => Object.values(el.dataset).includes(id))!.querySelector(status)!.textContent;
    const count = t("missions.team.decisionCount", { count: 1 }), state = (key: string) => t(`missions.missionState.${key}`);
    for (const key of ["running", "paused", "pausing", "stopping"]) expect(shown(running)).not.toContain(state(key));
    expect(shown(paused)).toContain(`${count} · ${state("paused")}`);
    expect(shown(pausing)).toContain(`${count} · ${state("pausing")}`);
    expect(shown(stopping)).toContain(`${count} · ${state("stopping")}`);
    expect(shown(review)).toContain(state("paused"));

    act(() => upsertMissionSummaries([{ ...paused, state: "running", revision: "6" }]));
    await flushAsync();
    expect(shown(paused)).toContain(count);
    expect(shown(paused)).not.toContain(state("paused"));
  } finally { ui.unmount(); }
});
