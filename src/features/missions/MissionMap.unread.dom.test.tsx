import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { loadedProjectId } from "../../store/workspaceStorage";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { type FleetTab, openMissionFleet, rememberFleetTab } from "./entryPoints";
import { applyConnection, resetMissionConnectionForTests } from "./missionConnection";
import { MissionFleetPage } from "./MissionList";
import { click, fakeMission, flushAsync, renderUi, resetAllMissionState, setValue } from "./testSupport";

beforeEach(() => {
  resetAllMissionState();
  resetMissionConnectionForTests();
  useWorkbenchStore.setState({ tabs: [], activeTabId: null, modal: null, missionProtocol: 1 });
});
afterEach(resetAllMissionState);

/** 목록 조회의 응답 시점을 시험이 정한다. */
async function show(extra: Record<string, unknown> = {}, pinnedOnly = false) {
  const reads: { answer: (items: Mission[]) => void; fail: () => void }[] = [];
  const missionList = vi.fn(() => new Promise((resolve, reject) => reads.push({
    answer: items => resolve({ items, next_cursor: null }),
    fail: () => reject(new RpcClientError("STORAGE_UNAVAILABLE", "list failed")),
  })));
  setMissionClient({ missionList, ...extra } as unknown as DaemonClient);
  openMissionFleet();
  const tab = useWorkbenchStore.getState().tabs.find((tab): tab is FleetTab => tab.kind === "fleet")!;
  if (pinnedOnly) rememberFleetTab(tab, {
    query: "", filter: "all", fleetPage: 0,
    fleetView: { view: "cards", manage: false, moreFilters: false, pinnedOnly },
  });
  const ui = renderUi(<MissionFleetPage tab={tab} />);
  await flushAsync();
  return {
    ui, reads,
    settle: async (how: (read: typeof reads[number]) => void) => { how(reads[reads.length - 1]); await flushAsync(); },
    title: () => ui.container.querySelector(".mission-map > header > strong")?.textContent?.trim(),
    filter: (key: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${key}]`)!,
    status: () => ui.container.querySelector("#mission-fleet-status")?.textContent,
  };
}
const name = () => t("missions.map.title");

it.each(["조회 중", "조회 실패", "연결 끊김"])("목록을 읽지 못한 작업 지도는 0건이라고 하지 않고 빈 응답을 받은 뒤에만 0을 표시한다 · %s", async scenario => {
  const { ui, reads, settle, title } = await show();
  try {
    if (scenario === "조회 실패") await settle(read => read.fail());
    if (scenario === "연결 끊김") act(() => applyConnection("disconnected", null));
    expect(title()).toBe(name());
    expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();

    if (scenario === "조회 실패") click(ui.container.querySelector("[data-testid=mission-error-action]")!);
    if (scenario === "연결 끊김") act(() => applyConnection("connected", null));
    await flushAsync();
    expect(title()).toBe(name());
    expect(reads.length).toBe(scenario === "조회 중" ? 1 : 2);
    await settle(read => read.answer([]));
    expect(title()).toBe(`${name()} 0`);
    expect(ui.container.querySelector("[data-testid=mission-list-empty]")).not.toBeNull();
  } finally { ui.unmount(); }
});

it("이미 읽은 작업의 건수는 연결이 끊겨도 유지하고 필터 결과가 없으면 0을 표시한다", async () => {
  const { ui, settle, title } = await show();
  try {
    await settle(read => read.answer([fakeMission({ state: "running" })]));
    expect(title()).toBe(`${name()} 1`);
    click(ui.container.querySelector("[data-testid=mission-list-filter-paused]")!);
    expect(title()).toBe(`${name()} 0`);
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    act(() => applyConnection("disconnected", null));
    expect(title()).toBe(`${name()} 1`);
  } finally { ui.unmount(); }
});

it.each([["codex", 1], ["claude", 0]] as const)("CLI 이름을 기다리는 검색은 0건이라고 하지 않고 이름을 받은 뒤 결과를 센다 · %s", async (runtime, found) => {
  let answer!: (value: unknown) => void;
  const { ui, settle, title, filter, status } = await show({ bindingList: () => new Promise(resolve => { answer = resolve; }) });
  try {
    await settle(read => read.answer([fakeMission({ title: "Release", state: "running", role_bindings: [
      { role: "lead", primary_binding_id: "cli", fallback_binding_ids: [] },
    ] })]));
    expect(title()).toBe(`${name()} 1`);
    setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "codex");
    expect(status()).toContain(t("missions.fleet.cliChecking"));
    expect(filter("all").querySelector(".mission-list-count")).toBeNull();
    expect(title()).toBe(name());
    await act(async () => answer({ bindings: [{ id: "cli", runtime, display_name: runtime }] }));
    await flushAsync();
    expect(status()).not.toContain(t("missions.fleet.cliChecking"));
    expect(filter("all").textContent).toBe(`${t("missions.list.filter.all")}${found}`);
    expect(title()).toBe(`${name()} ${found}`);
  } finally { ui.unmount(); }
});

it("일괄 일시정지를 처리하는 동안에도 확인된 0건은 그대로 표시하고 목록을 다시 읽을 때만 숨긴다", async () => {
  let finish!: () => void;
  const answered = new Promise<void>(resolve => { finish = resolve; });
  const missionControl = vi.fn(async ({ mission_id }: { mission_id: string }) => {
    await answered;
    return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
  });
  const { ui, reads, settle, title, filter } = await show({ missionControl });
  const mission = fakeMission({ state: "running" });
  try {
    await settle(read => read.answer([mission]));
    click(ui.container.querySelector("[data-testid=fleet-pause]")!);
    await flushAsync();
    expect(missionControl).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pause]")!.disabled).toBe(true);
    expect(title()).toBe(`${name()} 1`);
    click(filter("failed"));
    expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("0");
    expect(title()).toBe(`${name()} 0`);

    const before = reads.length;
    await act(async () => finish());
    await flushAsync();
    expect(reads.length).toBe(before + 1);
    expect(filter("failed").querySelector(".mission-list-count")).toBeNull();
    expect(title()).toBe(name());
    await settle(read => read.answer([{ ...mission, state: "paused", revision: "8" }]));
    expect(title()).toBe(`${name()} 0`);
  } finally { ui.unmount(); }
});

it("고정 목록을 읽지 못하면 고정만 보기의 지도에도 0건이라고 하지 않는다", async () => {
  const key = "iyagi.fleet.pins.v1." + loadedProjectId();
  const getItem = localStorage.getItem.bind(localStorage);
  let blocked = true;
  const read = vi.spyOn(localStorage, "getItem").mockImplementation(name => {
    if (blocked && name === key) throw new Error("Storage unavailable");
    return getItem(name);
  });
  const { ui, settle, title, filter } = await show({}, true);
  try {
    await settle(reply => reply.answer([fakeMission({ state: "running" })]));
    expect(ui.container.textContent).toContain(t("missions.fleet.pinsReadFailed"));
    expect(filter("all").querySelector(".mission-list-count")).toBeNull();
    expect(title()).toBe(name());
    blocked = false;
    click(ui.container.querySelector("[data-testid=fleet-retry-pins]")!);
    await flushAsync();
    expect(filter("all").querySelector(".mission-list-count")?.textContent).toBe("0");
    expect(title()).toBe(`${name()} 0`);
  } finally { ui.unmount(); read.mockRestore(); }
});

it.each([["빈 목록", false], ["결과가 없는 필터", true]] as const)("0건을 확인한 뒤 목록을 읽지 못하게 되면 이전의 0건을 현재 결과로 남기지 않는다 · %s", async (_, filtered) => {
  const items = filtered ? [fakeMission({ state: "running" })] : [];
  const { ui, reads, settle, title, filter } = await show();
  const card = () => ui.container.querySelector("[data-testid=mission-list-empty]");
  const confirmed = () => {
    expect(title()).toBe(`${name()} 0`);
    if (filtered) expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("0");
    else expect(card()).not.toBeNull();
  };
  const stale = () => {
    expect(title()).toBe(name());
    expect(filter("failed").querySelector(".mission-list-count")).toBeNull();
    expect(card()).toBeNull();
    // 이미 읽은 작업의 건수까지 지우지 않는다.
    expect(filter("all").querySelector(".mission-list-count")?.textContent).toBe(filtered ? "1" : undefined);
  };
  try {
    await settle(read => read.answer(items));
    if (filtered) click(filter("failed"));
    confirmed();
    act(() => applyConnection("disconnected", null));
    stale();
    act(() => applyConnection("connected", null));
    await flushAsync();
    expect(reads.length).toBe(2);
    stale();
    await settle(read => read.fail());
    stale();
    act(() => applyConnection("disconnected", null));
    stale();
    act(() => applyConnection("connected", null));
    await flushAsync();
    await settle(read => read.answer(items));
    confirmed();
  } finally { ui.unmount(); }
});
