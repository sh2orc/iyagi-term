import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ARCHIVE_UNDO_MS, dismissArchiveUndoToast, showArchiveUndoToast } from "./ArchiveUndoToast";
import { RpcClientError } from "../daemon/client";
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

function showToast() {
  act(() => showArchiveUndoToast({ missionId: "archived", title: "보관한 작업" }));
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

it("되돌리기가 실패하면 되돌리기 단추로 초점을 돌려준다 — 되돌리는 동안 비활성이 되며 브라우저가 초점을 빼, Enter로 다시 할 수 없었다", async () => {
  const client = installMockClient();
  seedStore({ missions: [fakeMission({ id: "archived", state: "cancelled" })] });
  let fail!: (value: Error) => void;
  vi.spyOn(client, "missionControl").mockImplementation(() => new Promise((_, reject) => { fail = reject; }));
  try {
    const { toast, undo } = showToast();
    undo.focus();
    act(() => undo.click());
    // 브라우저는 초점이 있던 단추가 비활성이 되면 초점을 뺀다. happy-dom은 빼지 않고 비활성 단추의 blur()도
    // 무시하므로, 잠깐 둔 칸에 초점을 줬다 지워 초점을 문서로 떨어뜨린다.
    expect(undo.disabled).toBe(true);
    const sink = document.body.appendChild(document.createElement("input"));
    sink.focus();
    sink.remove();
    expect(document.activeElement).toBe(document.body);
    fail(new RpcClientError("INTERNAL", "socket closed"));
    for (let i = 0; i < 5; i += 1) await act(async () => { await Promise.resolve(); });
    expect(toast.querySelector("[role=alert]")).not.toBeNull();
    expect(undo.disabled).toBe(false);
    expect(document.activeElement).toBe(undo);
  } finally {
    resetAllMissionState();
  }
});
