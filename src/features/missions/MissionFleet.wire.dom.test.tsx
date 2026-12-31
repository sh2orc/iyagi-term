import { execFileSync } from "node:child_process";
import { act } from "react";
import { expect, it } from "vitest";
import fixture from "../../../tests/fixtures/mission-fleet.json";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RealDaemonClient } from "../bridge/realClient";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { fleetActivity } from "./FleetProgress";
import { MissionList } from "./MissionList";
import { click, flushAsync, pressKey, renderUi, resetAllMissionState } from "./testSupport";

type Replies = Pick<typeof fixture, "list" | "progress"> & { snapshot: unknown };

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

async function withFleet({ list, progress, snapshot }: Replies, check: (ui: ReturnType<typeof renderUi>, id: string) => Promise<void>) {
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
      if (args?.method === "mission.progress") return progress as T;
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
    await check(ui, mission.id);
  } finally {
    ui.unmount();
    client.dispose();
    useWorkbenchStore.setState(previous);
    resetAllMissionState();
  }
}

it("데몬 목록의 실행 중 미션과 스냅샷의 대기 작업을 관제 카드에서 구분한다", async () => {
  await withFleet(fleetResponses(), async (ui, id) => {
    expect(ui.container.querySelector(".mission-fleet-grid")).toBeNull();
    // 데몬이 센 대기 수는 아래 스냅샷으로 센 상세의 수와 같다. 진행률은 목록보다 조금 늦게 따로 읽는다.
    await act(async () => { await new Promise(done => setTimeout(done, 200)); });
    expect(ui.container.querySelector(`[data-space-id="${id}"] .fleet-now`)?.textContent).toBe("대기 중 1");
    expect([...ui.container.querySelectorAll<HTMLElement>(".fleet-metrics [data-metric]:not([hidden])")]
      .map(item => item.dataset.metric)).toEqual(["all", "attention", "running"]);
    expect(ui.container.querySelector<HTMLElement>("[data-testid=fleet-manage]")?.hidden).toBe(true);
    expect(ui.container.querySelector<HTMLDetailsElement>(".fleet-other-views")?.open).toBe(false);
    click(ui.container.querySelector("[data-testid=fleet-more-filters]"));
    expect(ui.container.querySelector<HTMLElement>("[data-testid=fleet-manage]")?.hidden).toBe(false);
    click(ui.container.querySelector("[data-testid=fleet-manage]"));
    await flushAsync(30);
    const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`);
    expect(card?.textContent).toContain("실행 중 · 구현 중");
    expect(card?.textContent).toContain("실행 0");
    const lanes = card?.querySelector(".mission-fleet-lanes");
    expect(lanes?.textContent).toContain("대기 중 1");
    expect(lanes?.textContent).toContain("실행 중 0");
    expect(ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
    expect(ui.container.querySelector("[data-testid=mission-list-filter-failed] .mission-list-count")?.textContent).toBe("0");
  });
});

it("준비·시작 중·중단 중인 실행을 데몬 요약과 상세에서 같은 뜻으로 표시한다", async () => {
  const { live } = fleetResponses();
  const moving = `${t("missions.taskStatus.starting")} 2 · ${t("missions.runState.stopping")} 1 · ${t("missions.flow.waitingTasks", { count: 1 })}`;
  await withFleet(live, async (ui, id) => {
    const room = () => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${id}"], [data-space-id="${id}"]`);
    // 진행률은 목록보다 조금 늦게 따로 읽는다.
    await act(async () => { await new Promise(done => setTimeout(done, 200)); });
    expect(room()?.title).toContain(moving);
    // 다른 실행이 시작·중단 중이면 작업 전체가 응답만 기다리는 것이 아니다.
    expect(room()?.textContent).toContain(t("missions.phase.implementing"));
    click(room());
    await flushAsync(30);
    const rows = [...ui.container.querySelectorAll(".fleet-inspector [data-fleet-run]")].map(row => row.textContent);
    expect(rows).toHaveLength(4);
    for (const key of ["missions.runState.prepared", "missions.runState.starting", "missions.runState.awaitingInput",
      "missions.runState.stopping"] as const) {
      expect(rows.filter(text => text?.includes(t(key)))).toHaveLength(1);
    }
  });
  // 출력 중인 실행이 함께 있으면 개수를 나눠 적는다.
  expect(fleetActivity(t, { ...live.progress.items[0], running: 1, current_task: "API" })?.label)
    .toBe(`${t("missions.flow.runningTasks", { count: 1 })} · ${moving} · API`);
});

const { live } = fixture;
// 데몬은 응답을 기다릴 때 결정도 연다. 결정 없이 응답 대기만 남은 작업은 이미 답해 전달 중이다.
const [answered] = live.list.items;
const asking = { ...answered, id: "00000001-0000-4000-8000-0000000000aa", title: "asking", open_decision_count: 1 };
const answeredAndAsking: Replies = {
  ...live, list: { ...live.list, items: [answered, asking] },
  progress: { items: [answered, asking].map(({ id }) => ({ ...live.progress.items[0], mission_id: id })) },
};

it("‘다음 조치 필요 작업’은 상단 조치 필요 필터와 같은 작업만 센다", async () => {
  const read = async (ui: ReturnType<typeof renderUi>) => {
    await act(async () => { await new Promise(done => setTimeout(done, 200)); });
    expect(ui.container.querySelectorAll("[data-space-id] .fleet-room-status")).not.toHaveLength(0);
    return {
      filter: ui.container.querySelector("[data-testid=mission-list-filter-attention] .mission-list-count")?.textContent,
      next: ui.container.querySelector<HTMLButtonElement>(".fleet-locate-attention"),
      list: ui.container.querySelector<HTMLButtonElement>(".fleet-attention-toggle"),
    };
  };
  await withFleet(live, async ui => {
    const { filter, next, list } = await read(ui);
    expect(filter).toBe("0");
    expect(next).toBeNull();
    // 전달이 늦어지는 방은 조치 목록에서 계속 찾을 수 있다.
    click(list);
    click(ui.container.querySelector('[data-reason="waiting"]'));
    expect(ui.container.querySelector("[data-attention-id]")?.getAttribute("data-attention-id")).toBe(answered.id);
    // 미확인 이동은 조치 목록의 미확인 수를 그대로 따른다.
    click(ui.container.querySelector(".fleet-unreviewed-only"));
    click(list);
    expect(ui.container.querySelector(".fleet-locate-attention")?.textContent).toBe(`${t("missions.space.nextUnreviewed")} · 1 →`);
  });
  await withFleet(answeredAndAsking, async ui => {
    const { filter, next } = await read(ui);
    expect(filter).toBe("1");
    expect(next?.textContent).toBe(`${t("missions.fleet.nextAttention")} · 1 →`);
    click(next);
    expect(document.activeElement?.getAttribute("data-space-id")).toBe(asking.id);
    pressKey(document.activeElement!, "]");
    expect(document.activeElement?.getAttribute("data-space-id")).toBe(asking.id);
  });
});

it("‘미확인만’을 켜면 [ ] 키가 응답 대기 방에도 이동하고, 확인한 방과 필터를 끈 뒤에는 건너뛴다", async () => {
  await withFleet(answeredAndAsking, async ui => {
    await act(async () => { await new Promise(done => setTimeout(done, 200)); });
    const find = (selector: string) => ui.container.querySelector<HTMLButtonElement>(selector)!;
    const toggleUnreviewed = () => {
      for (const selector of [".fleet-attention-toggle", ".fleet-unreviewed-only", ".fleet-attention-toggle"]) click(find(selector));
    };
    const step = (from: string, key: string) => {
      act(() => find(`[data-space-id="${from}"]`).focus());
      pressKey(document.activeElement!, key);
      return document.activeElement?.getAttribute("data-space-id");
    };
    toggleUnreviewed();
    expect(step(asking.id, "]")).toBe(answered.id);
    expect(step(asking.id, "[")).toBe(answered.id);
    const review = find(`[data-room-review-id="${answered.id}"]`);
    click(review);
    expect(step(asking.id, "]")).toBe(asking.id);
    click(review);
    expect(step(asking.id, "]")).toBe(answered.id);
    toggleUnreviewed();
    expect(step(asking.id, "]")).toBe(asking.id);
  });
});
