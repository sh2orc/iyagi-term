import { beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { Mission } from "../../generated/Mission";
import { useWorkbenchStore } from "../../store/workbenchStore";
import type { DaemonClient } from "../daemon/client";
import type { SessionController } from "../terminal/sessionController";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
  useWorkbenchStore.setState({ tabs: [], panes: {} });
});

async function openFleet(missions: Mission[]) {
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: archived ? [] : missions, next_cursor: null }),
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    missionProgress: async () => ({ items: [] }),
    bindingList: async () => ({ bindings: [] }),
  } as unknown as DaemonClient);
  openMissionFleet();
  const controller = { defaultCwd: () => "/home/test" } as unknown as SessionController;
  const ui = renderUi(<ControllerContext.Provider value={controller}><MissionList onClose={vi.fn()} /></ControllerContext.Provider>);
  await flushAsync();
  return { ui, start: () => ui.container.querySelector<HTMLDetailsElement>(".fleet-cli-launch") };
}

it("작업이 없는 첫 화면에 CLI 시작 칸을 펼쳐 둔다", async () => {
  const { ui, start } = await openFleet([]);
  try {
    expect(start()?.open).toBe(true);
    expect(start()!.querySelector("select")!.value).toBe("/home/test");
  } finally { ui.unmount(); }
});

it("열린 터미널이 없어도 작업 목록에서 CLI를 시작하러 갈 수 있다", async () => {
  const { ui, start } = await openFleet([fakeMission()]);
  try {
    expect(start()).toBeNull();
    click(ui.container.querySelector("[data-testid=fleet-show-agents]"));
    await flushAsync();
    expect(start()?.open).toBe(true);
  } finally { ui.unmount(); }
});
