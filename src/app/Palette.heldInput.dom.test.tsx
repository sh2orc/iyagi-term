/**
 * 명령 팔레트의 "입력 다시 받기: {창}" — 동시 입력에서 입력이 거절돼 멈춘 창(broadcastDrop.ts)마다 하나.
 * 고른 창만 풀고 그 창으로 간다. Enter로 실행하면 키를 뗄 때 푼다(길게 누른 Enter가 방금 푼 셸로 가지 않게).
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inputHeld, useBroadcastHolds } from "../features/terminal/broadcastDrop";
import type { SessionController } from "../features/terminal/sessionController";
import { t } from "../i18n";
import { useWorkbenchStore, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { ModalHost } from "./Modals";

let host: HTMLDivElement;
let root: Root;
const focusSessionPane = vi.fn();

const pane = (id: string): PaneMeta => ({
  leafId: `leaf-${id}`, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: `work-${id}`, title: `worker-${id}`, cwd: null,
  phase: "live", error: null, usage: null, flowBlocked: false,
});
const label = (id: string) => t("palette.resumeHeldInput", { title: `worker-${id}` });
const heldNow = () => ["a", "b", "c"].filter((id) => inputHeld(`view-${id}`, `session-${id}`));

function key(target: EventTarget, type: "keydown" | "keyup", name: string, init: KeyboardEventInit = {}): void {
  act(() => { target.dispatchEvent(new KeyboardEvent(type, { key: name, bubbles: true, cancelable: true, ...init })); });
}

function search(query: string): { input: HTMLInputElement; rows: HTMLElement[] } {
  const input = host.querySelector<HTMLInputElement>('[role="combobox"]')!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, query);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  return { input, rows: [...host.querySelectorAll<HTMLElement>('[role="option"]')] };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useWorkbenchStore.setState({ panes: { "leaf-a": pane("a"), "leaf-b": pane("b"), "leaf-c": pane("c") }, tabs: [], page: "terminal" });
  useWorkbenchStore.getState().openModal({ kind: "palette" });
  host = document.createElement("div");
  document.body.appendChild(host);
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ focusSessionPane } as unknown as SessionController}>
      <ModalHost platform="darwin" />
    </ControllerContext.Provider>,
  ));
});

afterEach(() => {
  // 눌린 채 끝난 Enter가 다음 시험으로 넘어가지 않게.
  key(window, "keyup", "Enter");
  act(() => root.unmount());
  host.remove();
  useWorkbenchStore.getState().closeModal();
  useWorkbenchStore.setState({ panes: {} });
  useBroadcastHolds.setState({ held: new Map() });
  focusSessionPane.mockClear();
  vi.unstubAllGlobals();
});

it("멈춘 창이 없으면 명령이 없고, 멈춘 창마다 이름을 붙여 하나씩 낸다", () => {
  const prefix = t("palette.resumeHeldInput", { title: "" });
  expect(search(prefix).rows).toEqual([]);
  act(() => useBroadcastHolds.setState({ held: new Map([["view-b", "session-b"], ["view-c", "session-c"]]) }));
  expect(search(prefix).rows.map((row) => row.textContent)).toEqual([label("b"), label("c")]);
  // 같은 자리의 다른 세션(다시 시작한 창)은 멈춘 창이 아니다.
  act(() => useBroadcastHolds.setState({ held: new Map([["view-b", "session-old"]]) }));
  expect(search(prefix).rows).toEqual([]);
});

it("Enter로 실행하면 고른 창만 풀고 그 창으로 간다 — 누르고 있는 동안은 멈춘 채, 뗄 때 푼다", () => {
  act(() => useBroadcastHolds.setState({ held: new Map([["view-b", "session-b"], ["view-c", "session-c"]]) }));
  const { input, rows } = search("worker-c");
  expect(rows.map((row) => row.textContent)).toEqual([label("c")]);
  key(input, "keydown", "Enter");
  expect(useWorkbenchStore.getState().modal).toBeNull();
  // 길게 눌러 반복되는 Enter는 이제 터미널로 간다 — 아직 멈춘 창이라 받지 않는다.
  key(document.body, "keydown", "Enter", { repeat: true });
  expect(heldNow()).toEqual(["b", "c"]);
  expect(focusSessionPane).not.toHaveBeenCalled();
  key(document.body, "keyup", "Enter");
  expect(heldNow()).toEqual(["b"]);
  expect(focusSessionPane.mock.calls).toEqual([["session-c"]]);
});

it("결과를 눌러 실행하면 바로 그 창만 풀고, 다른 화면에서 실행해도 터미널 화면으로 돌아온다", () => {
  act(() => {
    useBroadcastHolds.setState({ held: new Map([["view-b", "session-b"], ["view-c", "session-c"]]) });
    useWorkbenchStore.getState().setPage("layout");
    useWorkbenchStore.getState().openModal({ kind: "palette" });
  });
  const { rows } = search(t("palette.resumeHeldInput", { title: "" }));
  const button = rows[0].querySelector("button") ?? rows[0];
  act(() => { (button as HTMLElement).click(); });
  expect(heldNow()).toEqual(["c"]);
  expect(focusSessionPane.mock.calls).toEqual([["session-b"]]);
  expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", modal: null });
});
