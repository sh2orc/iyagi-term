import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { RpcClientError } from "../daemon/client";
import { ARCHIVE_UNDO_MS, dismissArchiveUndoToast, showArchiveUndoToast, showBatchArchiveUndoToast } from "./ArchiveUndoToast";
import { startMissionSync, upsertMissionSummaries, useMissionStore } from "./store";
import { fakeMission, installMockClient, resetAllMissionState } from "./testSupport";

let stop = () => {};
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  resetAllMissionState();
});
afterEach(() => {
  act(() => {
    stop();
    dismissArchiveUndoToast();
    resetAllMissionState();
    vi.runAllTimers();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(0); });
const advance = (ms: number) => act(() => { vi.advanceTimersByTime(ms); });
const archivedMission = (title: string) =>
  fakeMission({ title, state: "failed", revision: "6", archived_at: "2026-12-24T00:00:00Z" });

/** 버전 충돌과 "보관되지 않은 작업" 거절까지 실제 데몬과 같은 보관 목록. */
function daemon(missions: Mission[], fail: (p: MissionControlParams) => void | Promise<void> = () => {}) {
  const rows = new Map(missions.map(m => [m.id, m]));
  const sent: string[] = [];
  let live = 0;
  let peak = 0;
  const client = installMockClient();
  vi.spyOn(client, "missionControl").mockImplementation(async p => {
    const m = rows.get(p.mission_id)!;
    sent.push(`${p.action} ${m.title} ${p.expected_revision}`);
    peak = Math.max(peak, ++live);
    try {
      await fail(p);
      if (p.expected_revision !== m.revision) throw new RpcClientError("REVISION_CONFLICT", "changed");
      if (m.archived_at === null) throw new RpcClientError("INVALID_STATE", "mission is not archived");
      rows.set(m.id, { ...m, archived_at: null, revision: String(BigInt(m.revision) + 1n) });
      return { mission_id: m.id, revision: rows.get(m.id)!.revision, event_seq: "9", entity_ids: [] };
    } finally { live--; }
  });
  vi.spyOn(client, "missionList").mockImplementation(async ({ archived }) => ({
    items: [...rows.values()].filter(m => (m.archived_at !== null) === archived), next_cursor: null,
  }));
  vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => {
    const value = rows.get(mission_id)!;
    return { snapshot_id: "s", mission_id, at_seq: value.revision, revision: value.revision,
      entities: [{ kind: "mission", value }], next_cursor: null, expires_at: "2026-12-25T00:00:00Z" };
  });
  stop = startMissionSync(client);
  const titles = (archived: boolean) => [...rows.values()].filter(m => (m.archived_at !== null) === archived).map(m => m.title);
  return { rows, sent, peak: () => peak, titles };
}

function show(missions: Mission[]) {
  act(() => showBatchArchiveUndoToast(missions));
  // 여럿이면 방금 띄운 알림이 먼저 나온다.
  const toast = document.querySelector<HTMLElement>("[data-testid=archive-undo-toast]")!;
  const find = (selector: string) => toast.querySelector<HTMLButtonElement>(selector);
  return {
    toast,
    title: () => toast.querySelector(".mission-undo-toast-title")!.textContent,
    status: () => toast.querySelector('[role="status"]')!,
    alert: () => toast.querySelector('[role="alert"]')?.textContent,
    undo: () => find("[data-testid=archive-undo]"),
    sync: () => find('[data-action="resync"]'),
    close: () => find(".mission-undo-toast-close")!,
  };
}
const press = async (button: HTMLButtonElement | null) => {
  await act(async () => { button!.focus(); button!.click(); });
  await settle();
};

it("일괄 보관 알림은 그 묶음만 여섯 개씩 되돌리고, 탭을 열지 않은 채 결과를 알린 뒤 닫힌다", async () => {
  const batch = Array.from({ length: 8 }, (_, i) => archivedMission(`작업 ${i + 1}`));
  const [earlier, running] = [archivedMission("먼저 보관"), fakeMission({ title: "실행 중" })];
  const { sent, peak, titles } = daemon([...batch, earlier, running]);
  // 보관 직후에는 목록을 아직 다시 읽지 않아 보관 전 요약이 남아 있을 수 있다.
  act(() => upsertMissionSummaries([{ ...batch[0], revision: "5", archived_at: null }, ...batch.slice(1), earlier, running]));
  const tabs = useWorkbenchStore.getState().tabs;
  const origin = document.body.appendChild(document.createElement("button"));
  try {
    origin.focus();
    const { toast, title, status, undo } = show(batch);
    expect(title()).toBe("작업 1 외 7건");
    expect(status().getAttribute("aria-label")).toBe("‘작업 1 외 7건’ 보관했습니다");
    await press(undo());
    expect(sent).toEqual(["unarchive 작업 1 5", ...[2, 3, 4, 5, 6].map(n => `unarchive 작업 ${n} 6`),
      "unarchive 작업 1 6", "unarchive 작업 7 6", "unarchive 작업 8 6"]);
    expect(peak()).toBe(6);
    expect(titles(true)).toEqual(["먼저 보관"]);
    // 열려 있는 목록과 상단의 조치 필요 수는 전역 요약에서 센다.
    const { missions } = useMissionStore.getState();
    for (const m of batch) expect(missions[m.id].archived_at).toBeNull();
    expect(missions[earlier.id].archived_at).not.toBeNull();
    expect(useWorkbenchStore.getState().tabs).toBe(tabs);

    expect(status().textContent).toBe(t("missions.control.unarchived"));
    expect(title()).toBe("작업 1 외 7건");
    expect(toast.querySelectorAll("button")).toHaveLength(1);
    expect(document.activeElement).toBe(origin);
    advance(ARCHIVE_UNDO_MS - 1);
    expect(toast.isConnected).toBe(true);
    advance(2);
    expect(toast.isConnected).toBe(false);
  } finally { origin.remove(); }
});

it("일부만 실패하면 실패한 작업만 남겨 그 작업만 다시 되돌린다", async () => {
  const batch = ["가", "나", "다"].map(archivedMission);
  let busy = true;
  const { sent, titles } = daemon(batch, p => {
    if (busy && p.mission_id === batch[1].id) throw new RpcClientError("BUSY", "busy");
  });
  act(() => upsertMissionSummaries(batch));
  const { toast, title, status, alert, undo } = show(batch);
  await press(undo());
  expect(titles(true)).toEqual(["나"]);
  expect(title()).toBe("나");
  expect(status().textContent).toBe(t("missions.control.undoUnconfirmed"));
  expect(alert()).toContain(t("missions.error.code.busy"));
  advance(ARCHIVE_UNDO_MS + 1);
  expect(toast.isConnected).toBe(true);

  busy = false;
  sent.length = 0;
  await press(undo());
  expect(sent).toEqual(["unarchive 나 6"]);
  expect(titles(true)).toEqual([]);
  expect(alert()).toBeUndefined();
  expect(status().textContent).toBe(t("missions.control.unarchived"));
});

it("결과가 불확실하면 남은 작업의 상태를 모두 확인한 뒤 아직 보관 중인 작업만 다시 보낸다", async () => {
  const batch = ["가", "나", "다"].map(archivedMission);
  let failing = true;
  const { rows, sent } = daemon(batch, p => {
    const m = rows.get(p.mission_id)!;
    if (!failing || m.title === "다") return;
    // 바쁨과 응답 유실이 섞이면 응답을 잃은 쪽을 먼저 확인하게 한다.
    if (m.title === "가") throw new RpcClientError("BUSY", "busy");
    rows.set(m.id, { ...m, archived_at: null, revision: "7" });
    throw new RpcClientError("OUTCOME_UNKNOWN", "timed out");
  });
  // 보관 직후라 "나"의 보관은 아직 목록에서 확인하지 못했고, 요약 갱신도 먼저 확인해 주지 않는다.
  act(() => upsertMissionSummaries([batch[0], { ...batch[1], revision: "5", archived_at: null }, batch[2]]));
  const refresh = vi.spyOn(useMissionStore.getState(), "refreshSummaries").mockResolvedValue(false);
  try {
    const { title, status, undo, sync } = show(batch);
    await press(undo());
    expect(title()).toBe("가 외 1건");
    expect(undo()!.disabled).toBe(true);
    failing = false;
    sent.length = 0;
    await press(sync());
    expect(sent).toEqual([]);
    expect(title()).toBe("가");
    expect(status().textContent).toBe(t("missions.control.stillArchived"));
    await press(undo());
    expect(sent).toEqual(["unarchive 가 6"]);
    expect(status().textContent).toBe(t("missions.control.unarchived"));
  } finally { refresh.mockRestore(); }
});

it("다른 곳에서 이미 복원한 작업은 묶음에서 빠지고, 모두 복원되면 알림을 닫는다", async () => {
  const batch = ["가", "나", "다"].map(archivedMission);
  const { rows, sent } = daemon(batch);
  act(() => upsertMissionSummaries(batch));
  const restore = (m: Mission) => {
    const restored = { ...m, archived_at: null, revision: "7" };
    rows.set(m.id, restored);
    act(() => upsertMissionSummaries([restored]));
    advance(0);
  };
  const first = show(batch);
  restore(batch[0]);
  expect(first.title()).toBe("나 외 1건");
  await press(first.undo());
  expect(sent).toEqual(["unarchive 나 6", "unarchive 다 6"]);

  const again = ["라", "마"].map(archivedMission);
  for (const m of again) rows.set(m.id, m);
  act(() => upsertMissionSummaries(again));
  const second = show(again);
  for (const m of again) restore(m);
  expect(second.toast.isConnected).toBe(false);
  expect(sent).toHaveLength(2);
});

it.each([
  ["알림을 닫아도 누른 되돌리기는 끝까지 보낸다", 7],
  ["연결이 바뀌면 남은 요청을 보내지 않는다", 6],
] as const)("%s", async (name, count) => {
  const batch = Array.from({ length: 7 }, (_, i) => archivedMission(`작업 ${i + 1}`));
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const { sent, titles } = daemon(batch, () => held);
  act(() => upsertMissionSummaries(batch));
  const { toast, undo, close } = show(batch);
  await press(undo());
  expect(sent).toHaveLength(6);
  if (count === 7) act(() => close().click());
  else act(() => { installMockClient(); });
  await act(async () => release());
  await settle();
  expect(sent, name).toHaveLength(count);
  expect(toast.isConnected).toBe(false);
  if (count === 7) {
    expect(titles(true)).toEqual([]);
    for (const m of batch) expect(useMissionStore.getState().missions[m.id].archived_at).toBeNull();
  }
});

it("연달아 보관하면 묶음마다 알림이 남아 자기 시간에 닫히고, 되돌리기는 그 묶음에만 보낸다", async () => {
  const batches = [["가", "나"], ["다", "라"], ["마", "바"]].map(names => names.map(archivedMission));
  const { sent, titles } = daemon(batches.flat());
  act(() => upsertMissionSummaries(batches.flat()));
  const first = show(batches[0]);
  advance(2000);
  const second = show(batches[1]);
  advance(2000);
  const third = show(batches[2]);
  expect([first, second, third].map(({ toast }) => toast.getAttribute("aria-label"))).toEqual(["가 외 1건", "다 외 1건", "마 외 1건"]);

  await press(second.undo());
  expect(sent).toEqual(["unarchive 다 6", "unarchive 라 6"]);
  expect(titles(true)).toEqual(["가", "나", "마", "바"]);
  expect(second.status().textContent).toBe(t("missions.control.unarchived"));
  for (const { status } of [first, third]) expect(status().textContent).toBe(t("missions.control.archived"));

  // 첫 알림은 2초, 셋째 알림은 그보다 4초 뒤에 만료된다. 그사이 둘째를 되돌려도 시간은 다시 세지 않는다.
  advance(ARCHIVE_UNDO_MS - 4000 - 1);
  expect(first.toast.isConnected).toBe(true);
  advance(2);
  expect(first.toast.isConnected).toBe(false);
  advance(4000 - 2);
  expect(third.toast.isConnected).toBe(true);
  advance(2);
  expect(third.toast.isConnected).toBe(false);
  expect(sent).toHaveLength(2);
});

it("한 묶음의 되돌리기가 일부 실패해도 그 알림에만 남고, 다른 알림은 제시간에 닫힌다", async () => {
  const batches = [["가", "나"], ["다", "라"]].map(names => names.map(archivedMission));
  let busy = true;
  const { sent, titles } = daemon(batches.flat(), p => {
    if (busy && p.mission_id === batches[0][1].id) throw new RpcClientError("BUSY", "busy");
  });
  act(() => upsertMissionSummaries(batches.flat()));
  const [first, second] = batches.map(show);
  await press(first.undo());
  expect(first.title()).toBe("나");
  expect(first.alert()).toContain(t("missions.error.code.busy"));
  expect(second.title()).toBe("다 외 1건");
  expect(second.alert()).toBeUndefined();
  advance(ARCHIVE_UNDO_MS + 1);
  expect(second.toast.isConnected).toBe(false);
  expect(first.toast.isConnected).toBe(true);

  busy = false;
  sent.length = 0;
  await press(first.undo());
  expect(sent).toEqual(["unarchive 나 6"]);
  expect(titles(true)).toEqual(["다", "라"]);
});

it.each(["되돌리면", "닫으면"])("앞선 알림을 거쳐 온 초점은 뒤 알림을 %s 앞선 알림이 아니라 들어오기 전 자리로 간다", async how => {
  const batches = [["가", "나"], ["다", "라"]].map(names => names.map(archivedMission));
  daemon(batches.flat());
  act(() => upsertMissionSummaries(batches.flat()));
  const origin = document.body.appendChild(document.createElement("button"));
  try {
    const [first, second] = batches.map(show);
    act(() => { origin.focus(); first.close().focus(); });
    await press(how === "되돌리면" ? second.undo() : second.close());
    expect(document.activeElement).toBe(origin);
    expect(first.toast.isConnected).toBe(true);
  } finally { origin.remove(); }
});

it("작업 화면에서 보관한 한 건은 앞선 한 건만 대신하고, 연결이 바뀌면 모두 치운다", () => {
  const batch = ["가", "나"].map(archivedMission);
  daemon(batch);
  act(() => upsertMissionSummaries(batch));
  const shown = () => [...document.querySelectorAll(".mission-undo-toast-title")].map(title => title.textContent);
  act(() => showArchiveUndoToast({ missionId: "one", title: "한 건" }));
  show(batch);
  expect(shown()).toEqual(["가 외 1건", "한 건"]);
  act(() => showArchiveUndoToast({ missionId: "next", title: "다음 한 건" }));
  advance(0);
  expect(shown()).toEqual(["다음 한 건", "가 외 1건"]);
  act(() => { installMockClient(); });
  advance(0);
  expect(shown()).toEqual([]);
  expect(document.querySelector(".mission-undo-toasts")).toBeNull();
});
