/**
 * AI 작업 만들기 사이드바를 닫으면(Esc·취소·×) 초점이 body에 남지 않고 보고 있는 터미널로 돌아간다.
 * 새 AI 작업 탭으로 넘어갔으면(만들기 성공) 그 탭을 그대로 둔다.
 */

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { MissionCreateSidebar } from "./MissionCreateSidebar";

vi.mock("./MissionCreate", () => ({
  MissionCreate: (props: { onClose: () => void }) => (
    <>
      <textarea data-testid="goal" />
      <button type="button" data-testid="cancel" onClick={props.onClose}>cancel</button>
    </>
  ),
}));

let root: Root;
let host: HTMLElement;
let focusPaneTerminal: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  // 다음 프레임을 기다리지 않고 바로 본다.
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
  focusPaneTerminal = vi.fn();
  useWorkbenchStore.setState({
    tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
    panes: { a: { leafId: "a", viewId: "view-a", sessionId: "sess-a", phase: "live" } as PaneMeta },
    activeTabId: "tab-1",
    focusedLeafId: "a",
    page: "terminal",
    modal: null,
    renamingTabId: null,
    missionCreate: { kind: "mission-create", repositoryPath: "/work/repo", goal: null },
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  act(() => root.render(
    <ControllerContext.Provider value={{ focusPaneTerminal } as unknown as SessionController}>
      <MissionCreateSidebar />
    </ControllerContext.Provider>,
  ));
  host.querySelector<HTMLTextAreaElement>("[data-testid=goal]")!.focus();
});

afterEach(() => {
  act(() => root.unmount());
  document.body.replaceChildren();
  useWorkbenchStore.setState({ missionCreate: null });
  vi.unstubAllGlobals();
});

it("닫으면 보고 있는 터미널로 초점을 돌려준다", () => {
  act(() => host.querySelector<HTMLButtonElement>("[data-testid=cancel]")!.click());
  expect(host.querySelector("[data-testid=mission-create-sidebar]")).toBeNull();
  // 예전에는 초점이 body에 남았다 — 터미널을 다시 눌러야 입력이 닿았다.
  expect(focusPaneTerminal).toHaveBeenCalledWith("a");
});

it("새 AI 작업 탭으로 넘어간 뒤 닫히면 터미널로 초점을 빼앗지 않는다", () => {
  act(() => {
    useWorkbenchStore.setState({
      tabs: [...useWorkbenchStore.getState().tabs, { kind: "mission", id: "tab-m", missionId: "m-1" } as never],
      activeTabId: "tab-m",
    });
    host.querySelector<HTMLButtonElement>("[data-testid=cancel]")!.click();
  });
  expect(focusPaneTerminal).not.toHaveBeenCalled();
});
