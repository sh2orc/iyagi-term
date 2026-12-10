import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ARCHIVE_UNDO_MS, dismissArchiveUndoToast, showArchiveUndoToast } from "./ArchiveUndoToast";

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
