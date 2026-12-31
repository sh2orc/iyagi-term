import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { t } from "../../i18n";
import { loadedProjectId } from "../../store/workspaceStorage";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import { setMissionClient } from "./clientAccess";
import { openMissionFleet } from "./entryPoints";
import { FLEET_PAGE_SIZE } from "./MissionFleet";
import { MissionList } from "./MissionList";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { click, dispatch, fakeMission, flushAsync, pressKey, renderUi, resetAllMissionState } from "./testSupport";

const viewKey = "iyagi.fleet.view.v1." + loadedProjectId();
const originalSync = useMissionStore.getState().syncMission;
let stopSync = () => {};

beforeEach(() => {
  resetAllMissionState();
  localStorage.setItem(viewKey, "cards");
});
afterEach(async () => {
  stopSync();
  // 보관 알림은 화면 밖의 별도 루트라 연결을 끊어 치운다.
  act(() => setMissionClient(null));
  await flushAsync(1);
  useMissionStore.setState({ syncMission: originalSync });
  localStorage.removeItem(viewKey);
});

/** 통합 관제의 작업별 보기를 열고 보이는 카드를 모두 선택한다. */
async function selectAll(all: Mission[], reply: (params: MissionControlParams) => void | Promise<void> = () => {}) {
  const missions = [...all];
  const archivedList: Mission[] = [];
  const control = vi.fn(async (params: MissionControlParams) => {
    await reply(params);
    const at = missions.findIndex(m => m.id === params.mission_id);
    if (params.action === "archive") archivedList.push({ ...missions.splice(at, 1)[0], revision: "8", archived_at: "2026-12-24T00:00:00Z" });
    if (params.action === "unarchive") {
      const [restored] = archivedList.splice(archivedList.findIndex(m => m.id === params.mission_id), 1);
      missions.push({ ...restored, revision: "9", archived_at: null });
    }
    return { mission_id: params.mission_id, revision: "8", event_seq: "8", entity_ids: [] };
  });
  const client = {
    events: { subscribe: () => ({ dispose() {} }) },
    missionList: async ({ archived }: { archived?: boolean }) => ({ items: archived ? [...archivedList] : [...missions], next_cursor: null }),
    missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    missionProgress: async () => ({ items: [] }),
    missionControl: control,
  } as unknown as DaemonClient;
  setMissionClient(client);
  stopSync = startMissionSync(client);
  openMissionFleet();
  const ui = renderUi(<MissionList onClose={vi.fn()} />);
  await flushAsync();
  const find = (selector: string) => ui.container.querySelector<HTMLButtonElement>(selector);
  const list = (selector: string) => [...ui.container.querySelectorAll<HTMLElement>(selector)];
  click(find(".fleet-selection button"));
  click(find("[data-select-shown]"));
  return {
    ui, find,
    open: (action: "cancel" | "archive") => find(`[data-selected-action="${action}"]`)!,
    confirm: () => find("[data-testid=fleet-end-confirm]"),
    named: () => list("[data-end-target]").map(row => row.dataset.endTarget).sort(),
    selected: () => list("[data-card-id][aria-pressed=true]").map(card => card.dataset.cardId).sort(),
    sent: () => control.mock.calls.map(([p]) => [p.mission_id, p.action, p.expected_revision]).sort(),
  };
}
const ids = (missions: Mission[]) => missions.map(m => m.id).sort();
const undoToast = () => document.querySelector<HTMLElement>("[data-testid=archive-undo-toast]");
const undoTitle = () => undoToast()?.querySelector(".mission-undo-toast-title")?.textContent;

it.each([
  ["cancel", ["draft", "running", "pausing", "paused"], ["stopping", "completed", "failed", "cancelled"]],
  ["archive", ["completed", "failed", "cancelled"], ["draft", "running", "pausing", "paused", "stopping"]],
] as const)("일괄 %s은 가능한 작업만 이름으로 확인받아 보내고 나머지는 선택을 유지한다", async (action, allowed, refused) => {
  const targets = allowed.map(state => fakeMission({ state, title: `작업 ${state}`, repository_path: `/repo/${state}` }));
  const rest = refused.map(state => fakeMission({ state }));
  const { ui, find, open, confirm, named, selected, sent } = await selectAll([...targets, ...rest]);
  try {
    expect(open(action).textContent).toBe(`${t(`missions.control.${action}`)} · ${targets.length}`);
    click(open(action));
    expect(sent()).toEqual([]);
    expect(named()).toEqual(ids(targets));
    for (const m of targets) expect(confirm()!.textContent).toContain(m.title + t(`missions.missionState.${m.state}`));
    for (const m of targets) expect(confirm()!.textContent).toContain(m.repository_path);
    // 실수로 이어 누른 Enter가 닿는 곳은 취소다.
    expect(document.activeElement?.textContent).toBe(t("missions.common.cancel"));
    expect(confirm()!.contains(document.activeElement)).toBe(true);
    click(find("[data-end-confirm]"));
    await flushAsync();
    expect(sent()).toEqual(targets.map(m => [m.id, action, "5"]).sort());
    expect(confirm()).toBeNull();
    expect(selected()).toEqual(ids(rest));
    // 상단 `!N`은 전역 요약에서 센다. 보관이 거기까지 반영돼야 숫자가 준다.
    const kept = Object.values(useMissionStore.getState().missions).filter(m => m.archived_at === null);
    expect(ids(kept)).toEqual(ids(action === "archive" ? rest : [...targets, ...rest]));
  } finally { ui.unmount(); }
});

it.each(["취소", "Esc"])("확인창을 %s로 닫으면 보내지 않고 선택과 초점을 되돌린다", async how => {
  const missions = [fakeMission(), fakeMission()];
  const { ui, open, confirm, selected, sent } = await selectAll(missions);
  try {
    click(open("cancel"));
    const held = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat: true });
    dispatch(document.activeElement!, held);
    expect(held.defaultPrevented).toBe(true);
    if (how === "취소") click(document.activeElement);
    else pressKey(document.activeElement!, "Escape");
    await flushAsync();
    expect(confirm()).toBeNull();
    expect(document.activeElement).toBe(open("cancel"));
    expect(selected()).toEqual(ids(missions));
    expect(sent()).toEqual([]);
  } finally { ui.unmount(); }
});

it("확인하는 동안 끝난 작업은 중단 대상에서 빠지고, 새로 실패한 작업은 보관 대상에 끼어들지 않는다", async () => {
  const [ends, stays] = [fakeMission(), fakeMission()];
  const failed = fakeMission({ state: "failed" });
  const { ui, find, open, confirm, named, sent } = await selectAll([ends, stays, failed]);
  try {
    click(open("archive"));
    act(() => upsertMissionSummaries([{ ...ends, state: "failed", revision: "6" }]));
    expect(open("archive").textContent).toContain("2");
    expect(named()).toEqual([failed.id]);
    pressKey(document.activeElement!, "Escape");
    click(open("cancel"));
    expect(named()).toEqual([stays.id]);
    // 마지막 대상까지 끝나면 빈 확인창을 남기지 않는다.
    act(() => upsertMissionSummaries([{ ...stays, state: "completed", revision: "6" }]));
    expect(confirm()).toBeNull();
    expect(document.activeElement).not.toBe(document.body);
    // 닫힌 확인창은 같은 작업이 다시 가능해져도 저절로 열리지 않는다.
    act(() => upsertMissionSummaries([{ ...stays, state: "running", revision: "7" }]));
    expect(open("cancel").textContent).toContain("1");
    expect(confirm()).toBeNull();
    act(() => upsertMissionSummaries([{ ...stays, state: "completed", revision: "8" }]));
    click(open("archive"));
    click(find("[data-end-confirm]"));
    await flushAsync();
    expect(sent()).toEqual([[ends.id, "archive", "6"], [failed.id, "archive", "5"], [stays.id, "archive", "8"]].sort());
  } finally { ui.unmount(); }
});

it("중단 요청이 충돌한 사이 끝난 작업에는 다시 보내지 않고, 실행 중인 작업에는 새 버전으로 보낸다", async () => {
  const [ended, running] = [fakeMission(), fakeMission()];
  useMissionStore.setState({ syncMission: async id => upsertMissionSummaries([
    id === ended.id ? { ...ended, state: "completed", revision: "6" } : { ...running, revision: "7" },
  ]) });
  const { ui, find, open, sent } = await selectAll([ended, running], p => {
    if (p.expected_revision === "5") throw new RpcClientError("REVISION_CONFLICT", "changed");
  });
  try {
    click(open("cancel"));
    click(find("[data-end-confirm]"));
    await flushAsync();
    expect(sent()).toEqual([[ended.id, "cancel", "5"], [running.id, "cancel", "5"], [running.id, "cancel", "7"]].sort());
  } finally { ui.unmount(); }
});

it("차례를 기다리는 동안 재개했다 다시 멈춘 작업도 확인받은 대로 중단한다", async () => {
  const missions = Array.from({ length: FLEET_PAGE_SIZE + 1 }, () => fakeMission({ state: "paused" }));
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const { ui, find, open, sent } = await selectAll(missions, () => answered);
  try {
    click(open("cancel"));
    click(find("[data-end-confirm]"));
    const waiting = missions.find(m => !sent().some(([id]) => id === m.id))!;
    expect(sent()).toHaveLength(FLEET_PAGE_SIZE);
    act(() => upsertMissionSummaries([{ ...waiting, state: "pausing", revision: "7" }]));
    await act(async () => answer());
    await flushAsync();
    expect(sent()).toContainEqual([waiting.id, "cancel", "7"]);
  } finally { ui.unmount(); }
});

it.each([
  ["작업별", "[data-fleet-retry]", 1],
  ["일괄", "[data-fleet-retry-batch]", 2],
] as const)("실패한 중단·보관의 %s 재시도도 대상 이름을 다시 확인받는다", async (_, selector, count) => {
  for (const [action, state] of [["cancel", "running"], ["archive", "failed"]] as const) {
    resetAllMissionState();
    const missions = [fakeMission({ state }), fakeMission({ state })];
    let fail = true;
    const { ui, find, open, confirm, named, sent } = await selectAll(missions, () => {
      if (fail) throw new RpcClientError("BUSY", "busy");
    });
    try {
      click(open(action));
      click(find("[data-end-confirm]"));
      await flushAsync();
      const before = sent().length;
      expect(before).toBe(2);
      fail = false;
      click(find(selector));
      await flushAsync();
      expect(sent()).toHaveLength(before);
      expect(named()).toHaveLength(count);
      const held = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat: true });
      dispatch(document.activeElement!, held);
      expect(held.defaultPrevented).toBe(true);
      const retried = named();
      click(find("[data-end-confirm]"));
      await flushAsync();
      expect(sent()).toHaveLength(before + count);
      for (const id of retried) expect(sent().filter(([sentId]) => sentId === id)).toHaveLength(2);
      expect(confirm()).toBeNull();
      // 다시 보내 보관한 작업도 되돌릴 수 있다.
      const { title } = missions[0];
      expect(undoTitle()).toBe(action === "cancel" ? undefined : count === 1 ? title : `${title} 외 1건`);
    } finally { ui.unmount(); }
  }
});

it("일괄 보관이 끝나면 보관된 작업만 되돌리는 알림을 띄우고, 되돌리면 관제에 다시 나타난다", async () => {
  const [a, b, refused] = ["가", "나", "다"].map(title => fakeMission({ state: "failed", title }));
  const running = fakeMission({ title: "실행 중" });
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const { ui, find, open, named, sent } = await selectAll([a, b, refused, running], p => {
    if (p.mission_id === refused.id) throw new RpcClientError("BUSY", "busy");
    if (p.mission_id === b.id) return answered;
  });
  const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-card-id]")].map(card => card.dataset.cardId).sort();
  try {
    click(open("archive"));
    expect(named()).toEqual(ids([a, b, refused]));
    click(find("[data-end-confirm]"));
    await flushAsync();
    // 묶음이 모두 끝난 뒤 한 번만 알린다.
    expect(undoToast()).toBeNull();
    await act(async () => answer());
    await flushAsync();
    expect(cards()).toEqual(ids([refused, running]));
    expect(undoTitle()).toMatch(/^[가나] 외 1건$/);

    const before = sent().length;
    click(undoToast()!.querySelector("[data-testid=archive-undo]"));
    await flushAsync();
    expect(sent()).toHaveLength(before + 2);
    expect(sent().filter(([, action]) => action === "unarchive")).toEqual([[a.id, "unarchive", "8"], [b.id, "unarchive", "8"]].sort());
    expect(cards()).toEqual(ids([a, b, refused, running]));
    expect(undoToast()!.querySelector('[role="status"]')!.textContent).toBe(t("missions.control.unarchived"));
    const kept = Object.values(useMissionStore.getState().missions).filter(m => m.archived_at === null);
    expect(ids(kept)).toEqual(ids([a, b, refused, running]));
  } finally { ui.unmount(); }
});

it.each([
  ["중단했을 때", "cancel"],
  ["하나도 보관하지 못했을 때", "archive"],
] as const)("%s는 되돌리기 알림을 띄우지 않는다", async (_, action) => {
  const state = action === "cancel" ? "running" : "failed";
  const { ui, find, open, sent } = await selectAll([fakeMission({ state }), fakeMission({ state })], () => {
    if (action === "archive") throw new RpcClientError("BUSY", "busy");
  });
  try {
    click(open(action));
    click(find("[data-end-confirm]"));
    await flushAsync();
    expect(sent()).toHaveLength(2);
    expect(undoToast()).toBeNull();
  } finally { ui.unmount(); }
});

it.each(["관제를 떠나도 이미 보관한 작업은 되돌릴 수 있다", "연결이 바뀌면 되돌리기를 제안하지 않는다"])("보관하는 도중 %s", async name => {
  const missions = Array.from({ length: FLEET_PAGE_SIZE + 1 }, () => fakeMission({ state: "failed" }));
  let answer!: () => void;
  const answered = new Promise<void>(resolve => { answer = resolve; });
  const { ui, find, open, sent } = await selectAll(missions, () => answered);
  const leaves = name.startsWith("관제");
  try {
    click(open("archive"));
    click(find("[data-end-confirm]"));
    if (leaves) ui.unmount();
    else act(() => setMissionClient({ missionList: async () => ({ items: [], next_cursor: null }) } as unknown as DaemonClient));
    await act(async () => answer());
    await flushAsync();
    const archived = sent().map(([id]) => id);
    expect(archived).toHaveLength(FLEET_PAGE_SIZE);
    if (!leaves) return void expect(undoToast()).toBeNull();
    expect(undoTitle()).toContain(` 외 ${FLEET_PAGE_SIZE - 1}건`);
    // 관제가 없어 목록을 다시 읽지 않았으므로, 보관 전 버전으로 보내도 묶음 밖의 작업은 건드리지 않아야 한다.
    click(undoToast()!.querySelector("[data-testid=archive-undo]"));
    await flushAsync();
    expect(sent().filter(([, action]) => action === "unarchive").map(([id]) => id)).toEqual(archived);
  } finally { if (!leaves) ui.unmount(); }
});

it("연달아 일괄 보관하면 묶음마다 알림이 남고, 되돌린 묶음만 관제에 다시 나타난다", async () => {
  const [a, b, c, d] = ["가", "나", "다", "라"].map(title => fakeMission({ state: "failed", title }));
  const running = fakeMission({ title: "실행 중" });
  const { ui, find, open, sent } = await selectAll([a, b, c, d, running]);
  const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-card-id]")].map(card => card.dataset.cardId).sort();
  const archive = async () => {
    click(open("archive"));
    click(find("[data-end-confirm]"));
    await flushAsync();
  };
  const undo = async (toast: HTMLElement) => {
    click(toast.querySelector("[data-testid=archive-undo]"));
    await flushAsync();
  };
  try {
    for (const m of [c, d]) click(find(`[data-card-id="${m.id}"]`));
    await archive();
    click(find("[data-select-shown]"));
    await archive();
    expect(cards()).toEqual(ids([running]));
    const [second, first] = document.querySelectorAll<HTMLElement>("[data-testid=archive-undo-toast]");
    expect(first.getAttribute("aria-label")).toMatch(/^[가나] 외 1건$/);
    expect(second.getAttribute("aria-label")).toMatch(/^[다라] 외 1건$/);

    await undo(first);
    expect(cards()).toEqual(ids([a, b, running]));
    expect(sent().filter(([, action]) => action === "unarchive")).toHaveLength(2);
    await undo(second);
    expect(cards()).toEqual(ids([a, b, c, d, running]));
    expect(sent().filter(([, action]) => action === "unarchive")).toHaveLength(4);
  } finally { ui.unmount(); }
});

it.each([
  ["작업별", "[data-fleet-retry]", 1],
  ["일괄", "[data-fleet-retry-batch]", 2],
] as const)("일부 실패한 보관을 %s 재시도한 뒤 그 알림을 되돌려도 먼저 보관한 묶음의 작업·알림·집계는 그대로다", async (_, selector, count) => {
  const [earlier, refused] = [["가", "나"], ["다", "라"]].map(titles => titles.map(title => fakeMission({ state: "failed", title })));
  let busy = true;
  const { ui, find, open, named, sent } = await selectAll([...earlier, ...refused], p => {
    if (busy && refused.some(m => m.id === p.mission_id)) throw new RpcClientError("BUSY", "busy");
  });
  const archived = () => ids(Object.values(useMissionStore.getState().missions).filter(m => m.archived_at !== null));
  const unarchived = () => sent().filter(([, action]) => action === "unarchive").map(([id]) => id);
  const result = () => find("[data-testid=fleet-control-result]")!.textContent;
  const undo = async (toast: HTMLElement) => {
    click(toast.querySelector("[data-testid=archive-undo]"));
    await flushAsync();
  };
  try {
    click(open("archive"));
    click(find("[data-end-confirm]"));
    await flushAsync();
    const first = undoToast()!;
    const shown = first.outerHTML;
    expect(undoTitle()).toMatch(/^[가나] 외 1건$/);

    busy = false;
    click(find(selector));
    await flushAsync();
    const retried = named();
    expect(retried).toHaveLength(count);
    click(find("[data-end-confirm]"));
    await flushAsync();
    expect(archived()).toEqual([...ids(earlier), ...retried].sort());
    const again = undoToast()!;
    const counted = result();

    await undo(again);
    expect(unarchived()).toEqual(retried);
    expect(archived()).toEqual(ids(earlier));
    expect(first.isConnected).toBe(true);
    expect(first.outerHTML).toBe(shown);
    expect(result()).toBe(counted);

    // 그 뒤에도 먼저 보관한 묶음은 자기 작업만 되돌린다.
    await undo(first);
    expect(unarchived()).toEqual([...ids(earlier), ...retried].sort());
    expect(archived()).toEqual([]);
  } finally { ui.unmount(); }
});
