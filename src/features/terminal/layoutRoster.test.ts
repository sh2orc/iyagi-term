import { describe, expect, it } from "vitest";
import { layoutRoster } from "./layoutRoster";
import { makeLeaf } from "./splitTree";
import type { PaneMeta, TabState, WorkbenchState } from "../../store/workbenchStore";

function group(id: string, title: string): TabState {
  return { kind: "terminal", id, title, root: makeLeaf(`${id}-leaf`, `view-${id}`) };
}

function pane(): PaneMeta {
  return { title: "zsh", cwd: "/home", phase: "live", sessionId: null, workloadId: null } as unknown as PaneMeta;
}

describe("layoutRoster — 배치됨 목록의 그룹 칩", () => {
  it("이름이 같은 그룹이 여럿이면 그룹 순서대로 #번호를 붙인다", () => {
    // 두 그룹을 모두 "api"로 바꾸면 두 터미널 칩이 똑같이 "api"라 어느 그룹에 있는지 알 수 없었다.
    const tabs = [group("a", "탭 1"), group("b", "api"), group("c", "api")];
    const panes = Object.fromEntries(tabs.map((tab) => [`${tab.id}-leaf`, pane()]));
    const state = { tabs, panes, workloads: [], workloadMemory: {} } as unknown as Pick<
      WorkbenchState,
      "tabs" | "panes" | "workloads" | "workloadMemory"
    >;
    expect(layoutRoster(state).placed.map((item) => item.tabTitle)).toEqual(["탭 1", "api #1", "api #2"]);
  });
});
