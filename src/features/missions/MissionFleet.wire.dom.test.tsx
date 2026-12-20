import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";
import fixture from "../../../tests/fixtures/mission-fleet.json";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RealDaemonClient } from "../bridge/realClient";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { click, flushAsync, renderUi, resetAllMissionState } from "./testSupport";

// Keep normal UI runs independent of Cargo. In integration mode, require fresh RPC results.
function fleetResponses(): typeof fixture {
  if (process.env.IYAGI_FLEET_WIRE !== "1") return fixture;
  const output = execFileSync("cargo", [
    "test", "--locked", "-j", "1", "-p", "iyagi-termd", "--test", "mission_dispatch",
    "fleet_list_wire_contract", "--", "--exact", "--nocapture",
  ], { encoding: "utf8", timeout: 120_000 });
  const payload = /^FLEET_WIRE=(.+)$/m.exec(output)?.[1];
  if (!payload) throw new Error("Missing MissionService responses");
  return JSON.parse(payload);
}

it("데몬 목록의 실행 중 미션과 스냅샷의 대기 작업을 관제 카드에서 구분한다", async () => {
  const { list, snapshot } = fleetResponses();
  const previous = useWorkbenchStore.getState();
  resetAllMissionState();
  const mission = list.items[0];
  const client = new RealDaemonClient({
    channel: () => ({}),
    async invoke<T>(command: string, args?: Record<string, unknown>): Promise<T> {
      if (command === "bridge_connection_status") return { control_alive: true, data_alive: true } as T;
      if (command !== "bridge_rpc") return undefined as T;
      const params = args?.params as Record<string, unknown>;
      if (args?.method === "mission.list" && params.archived === false) return list as T;
      if (args?.method === "mission.progress") return { items: [{
        mission_id: mission.id, revision: mission.revision, total: 1, done: 0, running: 0, current_task: null, automatic_wait: 0,
        running_binding_ids: [],
      }] } as T;
      if (args?.method === "mission.snapshot" && params.mission_id === mission.id) return snapshot as T;
      throw new Error("Unexpected RPC: " + args?.method);
    },
  });
  setMissionClient(client);
  useWorkbenchStore.setState({ missionProtocol: 1 });
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={() => {}} />);
  try {
    await flushAsync(30);
    expect(ui.container.querySelector(".mission-fleet-grid")).toBeNull();
    expect([...ui.container.querySelectorAll<HTMLElement>(".fleet-metrics [data-metric]:not([hidden])")]
      .map(item => item.dataset.metric)).toEqual(["all", "attention", "running"]);
    expect(ui.container.querySelector<HTMLElement>("[data-testid=fleet-manage]")?.hidden).toBe(true);
    expect(ui.container.querySelector<HTMLDetailsElement>(".fleet-other-views")?.open).toBe(false);
    click(ui.container.querySelector("[data-testid=fleet-more-filters]"));
    expect(ui.container.querySelector<HTMLElement>("[data-testid=fleet-manage]")?.hidden).toBe(false);
    click(ui.container.querySelector("[data-testid=fleet-manage]"));
    await flushAsync(30);
    const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    expect(card?.textContent).toContain("실행 중 · 구현 중");
    expect(card?.textContent).toContain("실행 0");
    const lanes = card?.querySelector(".mission-fleet-lanes");
    expect(lanes?.textContent).toContain("대기 중 1");
    expect(lanes?.textContent).toContain("실행 중 0");
    expect(ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
    expect(ui.container.querySelector("[data-testid=mission-list-filter-failed] .mission-list-count")?.textContent).toBe("0");
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
    resetAllMissionState();
  }
});
