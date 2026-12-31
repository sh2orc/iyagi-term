import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act } from "react";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import type { DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { MissionList } from "./MissionList";
import { click, dispatch, fakeMission, flushAsync, renderUi, resetAllMissionState, setValue } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();

beforeEach(resetAllMissionState);
afterEach(() => {
  act(() => setMissionClient(null));
  localStorage.removeItem(viewKey);
});

/** WebKit의 두드림처럼 이어 두드려도 누름 횟수 1로 온다. `wait`는 앞선 두드림부터의 시간(ms)이다. */
let touchedAt = 0;
function tap(target: Element, wait: number, clientY = 0) {
  const down = new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientY });
  Object.defineProperty(down, "timeStamp", { value: touchedAt += wait });
  dispatch(target, down);
  dispatch(target, new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 }));
  return flushAsync();
}

/** ☰ 목록을 연다. 데몬처럼 요청마다 상태와 갱신 시각을 바로 바꾸므로, 다루는 작업은 목록 맨 위로 올라간다. */
async function open(...states: (Mission["state"] | "archived")[]) {
  let missions = states.map((state, i) => {
    const updated_at = `2026-12-01T00:0${9 - i}:00.000Z`;
    return fakeMission({ title: `작업 ${i + 1}`, revision: "5", updated_at,
      ...(state === "archived" ? { state: "completed", archived_at: updated_at } : { state }) });
  });
  const control = vi.fn(async ({ mission_id, action }: MissionControlParams) => {
    missions = missions.map(m => m.id !== mission_id ? m : {
      ...m, revision: String(Number(m.revision) + 1),
      ...(action === "unarchive" ? { archived_at: null } : { state: action === "pause" ? "paused" : "running" }),
      updated_at: "2026-12-01T01:00:00.000Z",
    });
    return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
  });
  setMissionClient({
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: missions.filter(m => !!m.archived_at === !!archived), next_cursor: null }),
    missionControl: control,
    events: { subscribe: () => ({ dispose() {} }) },
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
  } as unknown as DaemonClient);
  const onClose = vi.fn();
  const ui = renderUi(<MissionList onClose={onClose} />);
  await flushAsync();
  const title = (id: string) => missions.find(m => m.id === id)!.title;
  return {
    ui, onClose,
    sent: () => control.mock.calls.map(([p]) => [title(p.mission_id), p.action]),
    /** 같은 자리(위에서 `index`번째 행)의 단추를 `detail`번째로 이어 누른다. */
    async press(index: number, detail: number, selector = ".mission-list-toggle") {
      const button = ui.container.querySelectorAll<HTMLButtonElement>(selector)[index];
      expect(button.disabled).toBe(false);
      dispatch(button, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      await flushAsync();
    },
    label: (index: number) => ui.container.querySelectorAll(".mission-list-toggle")[index].textContent,
  };
}

it.each([["running", "pause", "resume"], ["paused", "resume", "pause"]] as const)(
  "목록에서 %s 작업의 단추를 더블클릭하면 %s만 보내고, 새로 누르면 %s를 보낸다", async (state, first, next) => {
    const list = await open(state);
    try {
      await list.press(0, 1);
      expect(list.label(0)).toBe(t(`missions.control.${next}`)); // 둘째 누름보다 먼저 반대 조작으로 바뀌었다.
      await list.press(0, 2);
      expect(list.sent()).toEqual([["작업 1", first]]);
      await list.press(0, 1);
      expect(list.sent()).toEqual([["작업 1", first], ["작업 1", next]]);
    } finally { list.ui.unmount(); }
  });

it("다룬 작업이 위로 올라가도 더블클릭의 둘째 누름이 그 자리에 온 다른 작업을 멈추지 않는다", async () => {
  const list = await open("running", "running");
  try {
    await list.press(1, 1);
    await list.press(1, 2);
    expect(list.sent()).toEqual([["작업 2", "pause"]]);
    await list.press(1, 1);
    expect(list.sent()).toEqual([["작업 2", "pause"], ["작업 1", "pause"]]);
  } finally { list.ui.unmount(); }
});

it.each([["running", "pause", "resume"], ["paused", "resume", "pause"]] as const)(
  "목록에서 %s 작업의 단추를 빠르게 두 번 두드려도 %s만 보내고, 0.5초 뒤에 두드리면 %s를 보낸다", async (state, first, next) => {
    const list = await open(state);
    const toggle = () => list.ui.container.querySelector(".mission-list-toggle")!;
    try {
      await tap(toggle(), 1000);
      expect(list.label(0)).toBe(t(`missions.control.${next}`));
      await tap(toggle(), 200);
      expect(list.sent()).toEqual([["작업 1", first]]);
      await tap(toggle(), 500);
      expect(list.sent()).toEqual([["작업 1", first], ["작업 1", next]]);
    } finally { list.ui.unmount(); }
  });

it("서로 다른 행의 단추를 빠르게 이어 두드리면 둘 다 보낸다", async () => {
  const list = await open("running", "running");
  const toggle = (index: number) => list.ui.container.querySelectorAll(".mission-list-toggle")[index];
  try {
    await tap(toggle(0), 1000, 100);
    await tap(toggle(1), 200, 160);
    expect(list.sent()).toEqual([["작업 1", "pause"], ["작업 2", "pause"]]);
  } finally { list.ui.unmount(); }
});

it("보관 해제를 더블클릭한 둘째 누름이 그 자리로 올라온 다음 작업의 보관까지 풀지 않는다", async () => {
  const list = await open("archived", "archived", "archived");
  const unarchive = ".mission-list-unarchive";
  try {
    click(list.ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
    await flushAsync();
    await list.press(0, 1, unarchive);
    expect(list.ui.container.querySelectorAll(unarchive)).toHaveLength(2); // 둘째 누름보다 먼저 다음 작업이 올라왔다.
    await list.press(0, 2, unarchive);
    expect(list.sent()).toEqual([["작업 1", "unarchive"]]);
    await list.press(0, 1, unarchive);
    expect(list.sent()).toEqual([["작업 1", "unarchive"], ["작업 2", "unarchive"]]);
  } finally { list.ui.unmount(); }
});

it.each(["더블클릭", "두 번 두드림"])("마지막 행의 보관 해제를 %s 해도 짧아진 목록에서 그 자리로 올라온 닫기를 누르지 않는다", async how => {
  const list = await open("archived", "archived");
  const button = (selector: string) => [...list.ui.container.querySelectorAll<HTMLButtonElement>(selector)].at(-1)!;
  /** 같은 자리를 이어 누른다. `again`이 false면 0.5초 뒤에 새로 누른 것이다. */
  const press = async (target: Element, again: boolean) => {
    if (how === "두 번 두드림") return tap(target, again ? 200 : 1000, 300);
    dispatch(target, new MouseEvent("click", { bubbles: true, cancelable: true, detail: again ? 2 : 1 }));
    await flushAsync();
  };
  try {
    click(list.ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
    await flushAsync();
    await press(button(".mission-list-unarchive"), false);
    expect(list.sent()).toEqual([["작업 2", "unarchive"]]);
    const close = button(".modal-actions button");
    expect(close.textContent).toBe(t("missions.common.close"));
    await press(close, true);
    expect(list.onClose).not.toHaveBeenCalled();
    await press(close, false);
    expect(list.onClose).toHaveBeenCalledTimes(1);
  } finally { list.ui.unmount(); }
});

// 둘째 누름이 초기화 단추에 닿지 않게 하는 것은 배치다 — tests/mission-ui/mission-list-unarchive-repeat.spec.ts가 본다.
it.each([["보관 작업이 하나뿐일 때", ["archived"], ""], ["검색으로 하나만 남았을 때", ["archived", "archived"], "작업 1"]] as const)(
  "%s 보관을 푼 직후에도 초기화 단추는 누르는 즉시 동작한다", async (_, states, query) => {
    const list = await open(...states);
    const find = <T extends HTMLElement>(selector: string) => list.ui.container.querySelector<T>(selector)!;
    const search = find<HTMLInputElement>("[type=search]");
    const archived = find("[data-testid=mission-list-filter-archived]");
    try {
      click(archived);
      setValue(search, query);
      await flushAsync();
      await list.press(0, 1, ".mission-list-unarchive");
      expect([archived.getAttribute("aria-pressed"), search.value]).toEqual(["true", query]);
      await list.press(0, 1, ".mission-list-reset");
      expect([archived.getAttribute("aria-pressed"), search.value]).toEqual([query ? "true" : "false", ""]);
      expect(list.sent()).toEqual([["작업 1", "unarchive"]]);
    } finally { list.ui.unmount(); }
  });

it.each([["running", "pause", "resume"], ["paused", "resume", "pause"]] as const)(
  "통합 관제에서 %s 작업 전체를 더블클릭해도 %s만 보내고, 새로 누르면 %s를 보낸다", async (state, first, next) => {
    localStorage.setItem(viewKey, "cards");
    openMissionFleet();
    const { ui, sent } = await open(state, state);
    const press = async (action: string, detail: number) => {
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid=fleet-${action}]`)!;
      expect(button.disabled).toBe(false);
      dispatch(button, new MouseEvent("click", { bubbles: true, cancelable: true, detail }));
      await flushAsync();
    };
    const all = (action: string) => [["작업 1", action], ["작업 2", action]];
    try {
      await press(first, 1);
      // 둘째 누름보다 먼저 그 자리의 단추가 반대 조작으로 바뀌었다.
      expect(ui.container.querySelector(`[data-testid=fleet-${first}]`)).toBeNull();
      await press(next, 2);
      expect(sent().sort()).toEqual(all(first));
      await press(next, 1);
      expect(sent().slice(2).sort()).toEqual(all(next));
    } finally { ui.unmount(); }
  });
