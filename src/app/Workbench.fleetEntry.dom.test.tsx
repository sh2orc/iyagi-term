import { act } from "react";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { activePhaseLabelKey, missionStateLabelKey } from "../features/missions/labels";
import { click, fakeMission, pressKey, renderUi, resetAllMissionState, setValue } from "../features/missions/testSupport";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { loadedProjectId } from "../store/workspaceStorage";
import { Workbench } from "./Workbench";

// 실제 클라이언트에는 missionProgress가 있어 관리 카드가 접힌 채 열린다. 그 첫 화면에 상태가 보여야 한다.
it.each([
  ["처음 여는 3D 공간", null, "data-space-id"],
  ["작업별", "cards", "data-card-id"],
  ["그룹별", "groups", "data-group-mission"],
  ["상태별", "status", "data-map-id"],
  ["저장소별", "repository", "data-map-id"],
] as const)("팔레트로 통합 관제에 들어가면 바로 작업별 상태를 표시한다 · %s", async (_, view, id) => {
  resetAllMissionState();
  const previous = useWorkbenchStore.getState();
  const key = "iyagi.fleet.view.v1." + loadedProjectId();
  if (view) localStorage.setItem(key, view);
  else localStorage.removeItem(key);
  const missions = (["running", "pausing", "paused", "completed", "failed"] as const)
    .map(state => fakeMission({ title: "작업 " + state, state }));
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  vi.spyOn(client, "missionList").mockImplementation(async ({ archived }) => ({ items: archived ? [] : missions, next_cursor: null }));
  Object.assign(client, { missionProgress: async () => ({ items: [] }) });
  previous.addTab("empty", "Empty");
  const ui = renderUi(<Workbench client={client} platform="darwin" home="/home/test" />);
  try {
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    click(ui.container.querySelector('[data-testid="command-palette-button"]'));
    await act(async () => { await import("./Modals"); });
    const input = ui.container.querySelector<HTMLInputElement>('[role="dialog"] [role="combobox"]')!;
    setValue(input, "실행 현황");
    pressKey(input, "Enter");
    await act(async () => { await import("../features/missions/MissionList"); });
    await act(async () => { await vi.dynamicImportSettled(); });

    expect(ui.container.querySelector('[role="dialog"]')).toBeNull();
    const page = ui.container.querySelector('[role="tabpanel"] .mission-fleet-page')!;
    expect(page.querySelector(".mission-fleet-grid")).toBeNull();
    for (const mission of missions) {
      const row = page.querySelector(`[${id}="${mission.id}"]`);
      const said = `${row?.textContent} ${row?.getAttribute("aria-label")}`;
      expect(said).toContain(mission.title);
      // 실행 중인 작업은 보기에 따라 '실행 중' 대신 지금 단계를 말한다.
      expect(said).toContain(t(mission.state === "running" ? activePhaseLabelKey(mission)! : missionStateLabelKey(mission.state)));
    }
  } finally {
    ui.unmount();
    client.dispose();
    localStorage.removeItem(key);
    useWorkbenchStore.setState(previous);
    resetAllMissionState();
  }
});
