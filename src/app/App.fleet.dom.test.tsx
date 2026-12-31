import { act } from "react";
import { expect, it, vi } from "vitest";
import fixture from "../../tests/fixtures/mission-fleet.json";
import { click, renderUi, resetAllMissionState } from "../features/missions/testSupport";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { App } from "./App";

const { list, progress, snapshot } = fixture.live;
const { starting: _starting, stopping: _stopping, ...older } = progress.items[0];

// 앱 루트에서 데몬 연결, 상단 버튼, 관제 탭, 실제 데몬 응답의 실행 상태가 한 번에 이어지는지 본다.
it.each([
  ["현재 데몬", progress.items[0], "missions.phase.implementing"],
  ["시작·중단 개수를 보내지 않는 구형 데몬", older, "missions.taskStatus.awaitingInput"],
] as const)("앱 루트에서 통합 관제로 들어가 실행 상태를 보고 뒤로·앞으로 이동해도 유지한다 · %s", async (_, item, status) => {
  const previous = useWorkbenchStore.getState();
  const { href, state } = { href: location.href, state: history.state };
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  resetAllMissionState();
  const waiting = t("missions.flow.waitingTasks", { count: 1 });
  const activity = "starting" in item
    ? `${t("missions.taskStatus.starting")} 2 · ${t("missions.runState.stopping")} 1 · ${waiting}` : waiting;
  const { client } = window.__mockDaemon!;
  vi.spyOn(client, "missionList").mockImplementation(async ({ archived }) => (archived ? { items: [], next_cursor: null } : list) as never);
  vi.spyOn(client, "missionSnapshot").mockResolvedValue(snapshot as never);
  Object.assign(client, { missionProgress: async () => ({ items: [item] }) });
  useWorkbenchStore.getState().addTab("empty", "Empty");
  const ui = renderUi(<App />);
  const find = <T extends HTMLElement>(selector: string) => ui.container.querySelector<T>(selector);
  // 시간이 다 되어도 진행 중인 act를 남기지 않아야 한 경우의 실패가 다음 경우로 번지지 않는다.
  const until = async (check: () => void) => {
    for (const end = Date.now() + 5_000; ;) {
      await act(async () => { await vi.dynamicImportSettled(); await new Promise(done => setTimeout(done, 20)); });
      try { return check(); } catch (error) { if (Date.now() > end) throw error; }
    }
  };
  const id = list.items[0].id;
  const room = () => find<HTMLButtonElement>(`[role="tabpanel"] .mission-fleet-page [data-space-id="${id}"]`);
  const showsStatus = () => {
    expect(room()?.title ?? "").toContain(activity);
    expect(room()?.querySelector(".fleet-room-status")?.textContent).toContain(t(status));
  };
  try {
    // 버튼은 데몬이 알린 기능으로만 켜진다.
    await until(() => expect(find<HTMLButtonElement>('[data-testid="mission-fleet-button"]')?.disabled).toBe(false));
    click(find('[data-testid="mission-fleet-button"]'));
    await until(showsStatus);
    const { tabs, activeTabId } = useWorkbenchStore.getState();
    expect(tabs.find(tab => tab.id === activeTabId)?.kind).toBe("fleet");
    expect(history.state.iyagiWorkbench).toMatchObject({ page: "terminal", activeTabId });

    click(room());
    await until(() => expect(ui.container.querySelectorAll(".fleet-inspector [data-fleet-run]")).toHaveLength(4));
    const runs = [...ui.container.querySelectorAll(".fleet-inspector [data-fleet-run]")].map(row => row.textContent);
    for (const key of ["prepared", "starting", "awaitingInput", "stopping"] as const) {
      expect(runs.filter(text => text?.includes(t(`missions.runState.${key}`)))).toHaveLength(1);
    }

    await act(async () => history.back());
    await until(() => expect(find(".mission-fleet-page")).toBeNull());
    await act(async () => history.forward());
    await until(showsStatus);
    expect(find(".mission-fleet-page")!.textContent).not.toMatch(/undefined|NaN|\[object/);
    expect(find(".fleet-progress-notice, [data-progress-unavailable]")).toBeNull();
    expect([...ui.container.querySelectorAll('[role="alert"]')].map(alert => alert.textContent).join("")).toBe("");
    expect(errors.mock.calls.filter(([message]) => !String(message).includes("act("))).toEqual([]);
  } finally {
    ui.unmount();
    history.replaceState(state, "", href);
    vi.restoreAllMocks();
    delete (client as { missionProgress?: unknown }).missionProgress;
    useWorkbenchStore.setState(previous, true);
    resetAllMissionState();
  }
});
