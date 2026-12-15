import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SnapshotPage } from "../../generated/SnapshotPage";
import { t } from "../../i18n";
import { useWorkbenchStore } from "../../store/workbenchStore";
import { ARCHIVE_UNDO_MS, dismissArchiveUndoToast, showArchiveUndoToast } from "./ArchiveUndoToast";
import { RpcClientError } from "../daemon/client";
import { startMissionSync } from "./store";
import { fakeMission, installMockClient, resetAllMissionState, seedStore } from "./testSupport";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => {
    dismissArchiveUndoToast();
    vi.runAllTimers();
  });
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function showToast(missionId = "archived", title = "보관한 작업") {
  act(() => showArchiveUndoToast({ missionId, title }));
  const toast = document.querySelector<HTMLElement>("[data-testid=archive-undo-toast]")!;
  return {
    toast,
    undo: toast.querySelector<HTMLButtonElement>("[data-testid=archive-undo]")!,
    close: toast.querySelector<HTMLButtonElement>(".mission-undo-toast-close")!,
  };
}

function advance(ms: number) {
  act(() => { vi.advanceTimersByTime(ms); });
}

it("목록에서 같은 작업의 보관 해제가 확인되면 이전 되돌리기를 닫는다", () => {
  resetAllMissionState();
  const mission = fakeMission({ id: "first", state: "completed", revision: "8" });
  const archived = { ...mission, archived_at: "2026-09-13T02:00:00Z", revision: "9" };
  const other = { ...archived, id: "second" };
  seedStore({ missions: [mission, other] });
  const { toast, undo } = showToast(mission.id, mission.title);
  try {
    // 보관 직후에는 아직 보관 전 요약이 남아 있을 수 있다.
    advance(0);
    expect(undo.isConnected).toBe(true);
    act(() => seedStore({ missions: [archived] }));
    act(() => seedStore({ missions: [{ ...other, archived_at: null, revision: "10" }] }));
    advance(0);
    expect(undo.isConnected).toBe(true);
    act(() => seedStore({ missions: [mission] }));
    advance(0);
    expect(undo.isConnected).toBe(true);

    act(() => seedStore({ missions: [{ ...mission, revision: "10" }] }));
    advance(0);
    expect(toast.isConnected).toBe(false);
  } finally {
    act(() => resetAllMissionState());
  }
});

it.each([true, false])("되돌리기 결과가 불확실할 때 동기화 실패 후 재확인한 보관 상태를 안내한다 (보관 중=%s)", async (archived) => {
  resetAllMissionState();
  const client = installMockClient();
  const mission = fakeMission({ id: "archived", state: "completed", archived_at: "2026-09-13T02:00:00Z" });
  seedStore({ missions: [mission] });
  const control = vi.spyOn(client, "missionControl")
    .mockRejectedValueOnce(new RpcClientError("OUTCOME_UNKNOWN", "unarchive timed out"))
    .mockResolvedValueOnce({ mission_id: mission.id, revision: "7", event_seq: "7", entity_ids: [] });
  let finish!: (page: SnapshotPage) => void;
  const snapshot = vi.spyOn(client, "missionSnapshot")
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const open = vi.spyOn(useWorkbenchStore.getState(), "openMissionTab").mockReturnValue("tab-id");
  const stop = startMissionSync(client);
  try {
    const { toast, undo, close } = showToast();
    const status = () => toast.querySelector('[role="status"]')!;
    const sync = () => toast.querySelector<HTMLButtonElement>('[data-action="resync"]')!;
    // WebKit에서는 잠시 비활성화된 되돌리기 단추에 초점이 남을 수 있다.
    act(() => undo.focus());
    await act(async () => undo.click());
    expect(status().textContent).toBe(t("missions.control.undoUnconfirmed"));
    expect(toast.querySelector('[role="alert"]')?.textContent).toContain(t("missions.error.code.outcomeUnknown"));
    expect(document.activeElement).toBe(sync());
    await act(async () => sync().click());
    expect(toast.querySelector('[role="alert"]')?.textContent).toContain(t("missions.sync.failed"));
    expect(document.activeElement).toBe(sync());

    await act(async () => sync().click());
    expect(status().textContent).toBe(t("missions.sync.loading"));
    expect(toast.querySelector('[role="alert"]')).toBeNull();
    expect(undo.disabled).toBe(true);
    advance(ARCHIVE_UNDO_MS + 1);
    expect(toast.isConnected).toBe(true);
    expect(snapshot).toHaveBeenCalledTimes(2);

    // 한 경우에는 사용자가 대기 중 다른 단추로 옮긴 초점을 그대로 두는지도 확인한다.
    if (archived) act(() => close.focus());
    const latest = { ...mission, revision: "6", archived_at: archived ? mission.archived_at : null };
    await act(async () => finish({
      snapshot_id: "latest", mission_id: mission.id, at_seq: "6", revision: "6",
      entities: [{ kind: "mission", value: latest }], next_cursor: null, expires_at: "2026-09-13T02:01:00Z",
    }));
    expect(toast.querySelector('[role="alert"]')).toBeNull();
    expect(status().textContent).toBe(archived ? "아직 보관 중입니다." : "보관이 해제되었습니다.");
    expect(status().getAttribute("aria-label")).toContain("보관한 작업");
    expect(control).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();

    const action = toast.querySelector<HTMLButtonElement>(archived ? "[data-testid=archive-undo]" : "[data-testid=archive-open]")!;
    expect(document.activeElement).toBe(archived ? close : action);
    expect(action.textContent).toBe(t(archived ? "missions.control.undoArchive" : "missions.banner.open"));
    await act(async () => action.click());
    expect(control).toHaveBeenCalledTimes(archived ? 2 : 1);
    if (archived) expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ action: "unarchive", expected_revision: "6" }));
    expect(open).toHaveBeenCalledWith(mission.id, "보관한 작업");
    advance(1);
    expect(toast.isConnected).toBe(false);
  } finally {
    stop();
    open.mockRestore();
    resetAllMissionState();
  }
});

it("키보드 초점이 토스트 안에 있는 동안에는 되돌리기를 유지하고 벗어난 뒤 8초 후 닫는다", () => {
  const { toast, undo, close } = showToast();
  advance(ARCHIVE_UNDO_MS - 100);
  act(() => undo.focus());
  advance(ARCHIVE_UNDO_MS + 1);
  expect(document.activeElement).toBe(undo);
  act(() => close.focus());
  advance(ARCHIVE_UNDO_MS + 1);
  expect(document.activeElement).toBe(close);
  act(() => close.blur());
  advance(ARCHIVE_UNDO_MS - 1);
  expect(toast.isConnected).toBe(true);
  advance(2);
  expect(toast.isConnected).toBe(false);
});

it("키보드 초점이 빠져도 포인터가 토스트 위에 있으면 기다린다", () => {
  const { toast, undo } = showToast();
  act(() => {
    toast.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
    undo.focus();
    undo.blur();
  });
  advance(ARCHIVE_UNDO_MS + 1);
  expect(toast.isConnected).toBe(true);
  act(() => { toast.dispatchEvent(new PointerEvent("pointerout", { bubbles: true })); });
  advance(ARCHIVE_UNDO_MS + 1);
  expect(toast.isConnected).toBe(false);
});

it("창이 가려졌거나 다른 앱으로 넘어간 동안에는 시간을 세지 않고 돌아온 뒤 8초 후 닫는다", () => {
  const { toast } = showToast();
  advance(ARCHIVE_UNDO_MS - 100);
  act(() => { window.dispatchEvent(new Event("blur")); });
  advance(ARCHIVE_UNDO_MS * 3);
  expect(toast.isConnected).toBe(true);
  // An own property over the prototype getter; deleting it restores the original (spy restore would not).
  let hidden = true;
  Object.defineProperty(document, "hidden", { configurable: true, get: () => hidden });
  act(() => { window.dispatchEvent(new Event("focus")); });
  advance(ARCHIVE_UNDO_MS * 3);
  expect(toast.isConnected).toBe(true);
  hidden = false;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  advance(ARCHIVE_UNDO_MS - 1);
  expect(toast.isConnected).toBe(true);
  advance(2);
  expect(toast.isConnected).toBe(false);
  Reflect.deleteProperty(document, "hidden");
});

it("조작하지 않은 토스트는 8초 뒤 닫히고 되돌리기 실패 안내는 직접 닫을 수 있다", () => {
  const idle = showToast();
  advance(ARCHIVE_UNDO_MS + 1);
  expect(idle.toast.isConnected).toBe(false);
  const { toast, undo, close } = showToast();
  act(() => undo.click());
  expect(toast.querySelector("[role=alert]")).not.toBeNull();
  advance(ARCHIVE_UNDO_MS + 1);
  expect(toast.isConnected).toBe(true);
  act(() => close.click());
  advance(1);
  expect(toast.isConnected).toBe(false);
});

it("새 토스트로 바뀐 뒤 완료된 되돌리기는 이전 작업을 열지 않는다", async () => {
  resetAllMissionState();
  const client = installMockClient();
  seedStore({ missions: [fakeMission({ id: "first", state: "cancelled" })] });
  let finish!: (result: { mission_id: string; revision: string; event_seq: string; entity_ids: string[] }) => void;
  vi.spyOn(client, "missionControl").mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  const open = vi.spyOn(useWorkbenchStore.getState(), "openMissionTab").mockReturnValue("tab-id");
  try {
    const { undo } = showToast("first", "첫 작업");
    await act(async () => undo.click());
    const current = showToast("second", "둘째 작업");
    act(() => { vi.runOnlyPendingTimers(); });
    current.toast = document.querySelector<HTMLElement>("[data-testid=archive-undo-toast]")!;
    expect(current.toast.textContent).toContain("둘째 작업");
    await act(async () => finish({ mission_id: "first", revision: "7", event_seq: "7", entity_ids: [] }));
    expect(open).not.toHaveBeenCalled();
    expect(current.toast.isConnected).toBe(true);
    expect(current.toast.textContent).toContain("둘째 작업");
  } finally {
    open.mockRestore();
    resetAllMissionState();
  }
});

it("되돌리기가 실패하면 되돌리기 단추로 초점을 돌려준다 — 되돌리는 동안 비활성이 되며 브라우저가 초점을 빼, Enter로 다시 할 수 없었다", async () => {
  const client = installMockClient();
  seedStore({ missions: [fakeMission({ id: "archived", state: "cancelled" })] });
  let fail!: (value: Error) => void;
  vi.spyOn(client, "missionControl").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  try {
    const { toast, undo } = showToast();
    act(() => undo.focus());
    act(() => undo.click());
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    expect(undo.disabled).toBe(true);
    expect(toast.querySelector('[role="status"]')?.textContent).toBe(t("missions.control.undoing"));
    const sink = document.body.appendChild(document.createElement("input"));
    act(() => {
      sink.focus();
      sink.remove();
    });
    expect(document.activeElement).toBe(document.body);
    fail(new RpcClientError("INTERNAL", "socket closed"));
    for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
    expect(toast.querySelector("[role=alert]")).not.toBeNull();
    expect(undo.disabled).toBe(false);
    expect(document.activeElement).toBe(undo);
  } finally {
    act(() => resetAllMissionState());
  }
});
