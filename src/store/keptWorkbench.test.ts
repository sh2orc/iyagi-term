/**
 * 좁은 창에서 붙잡힌 화면의 탭 이동(keptWorkbench.ts) — 저장소의 setActiveTab이 옮겨 간 탭을 붙잡는지 본다.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { makeLeaf } from "../features/terminal/splitTree";
import { useWorkbenchStore, type TabState } from "./workbenchStore";

const terminal = (id: string): TabState => ({ kind: "terminal", id, title: id, root: makeLeaf(`leaf-${id}`, `view-${id}`) });
const mission: TabState = { kind: "mission", id: "m", title: "작업", missionId: "m-1" };
const initial = useWorkbenchStore.getState();

beforeEach(() => {
  useWorkbenchStore.setState({
    tabs: [terminal("a"), terminal("b"), mission], activeTabId: "a", focusedLeafId: "leaf-a", page: "terminal",
    missionCreate: null, overviewTargetTabId: null,
  });
});
afterEach(() => useWorkbenchStore.setState(initial, true));

const move = (tabId: string) => {
  useWorkbenchStore.getState().setActiveTab(tabId);
  const { activeTabId, missionCreate, overviewTargetTabId } = useWorkbenchStore.getState();
  return { activeTabId, composer: missionCreate !== null, kept: overviewTargetTabId ?? null };
};

it("작성 화면에서 탭을 옮기면 작성 화면을 닫고 옮겨 간 탭을 붙잡는다", () => {
  useWorkbenchStore.setState({ missionCreate: { kind: "mission-create" } });
  expect(move("b")).toEqual({ activeTabId: "b", composer: false, kept: "b" });
});

it("붙잡힌 탭에서 옮기면 표시가 옮겨 간 탭을 따라간다", () => {
  useWorkbenchStore.setState({ overviewTargetTabId: "a" });
  expect(move("b")).toEqual({ activeTabId: "b", composer: false, kept: "b" });
  expect(move("a").kept).toBe("a");
});

it("AI 작업 탭에서 터미널 탭으로 옮기면 그 탭을 붙잡는다", () => {
  useWorkbenchStore.setState({ activeTabId: "m" });
  expect(move("a")).toEqual({ activeTabId: "a", composer: false, kept: "a" });
});

it("붙잡히지 않은 터미널 탭 사이의 이동은 표시를 만들지 않는다", () => {
  expect(move("b").kept).toBeNull();
  // 보고 있지 않은 탭에 남은 표시는 따라오지 않는다 — App이 지운다.
  useWorkbenchStore.setState({ overviewTargetTabId: "a" });
  expect(move("m").kept).toBe("a");
  // 보고 있는 탭도 표시도 없는 것은 '붙잡힌 탭을 보는 중'이 아니다.
  useWorkbenchStore.setState({ activeTabId: null, overviewTargetTabId: null });
  expect(move("b").kept).toBeNull();
});

it("고른 탭으로 옮긴 뒤 터미널 화면을 다시 요청해도 붙잡은 탭을 놓지 않는다", () => {
  useWorkbenchStore.setState({ activeTabId: "m" });
  move("a");
  useWorkbenchStore.getState().setPage("terminal");
  expect(useWorkbenchStore.getState().overviewTargetTabId).toBe("a");
  // 다른 화면에서 돌아올 때는 붙잡을 이유가 없다.
  useWorkbenchStore.getState().setPage("settings");
  useWorkbenchStore.getState().setPage("terminal");
  expect(useWorkbenchStore.getState().overviewTargetTabId).toBeNull();
});

it("터미널 화면이 아닐 때는 붙잡지 않는다", () => {
  useWorkbenchStore.setState({ activeTabId: "m", page: "settings" });
  expect(move("a").kept).toBeNull();
});
