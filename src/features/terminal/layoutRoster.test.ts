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

it("배치 안 된 작업 250건의 제목을 구할 때 열린 창 목록은 한 번만 읽는다", () => {
  const tabs = Array.from({ length: 50 }, (_, i) => group(String(i), "group"));
  const placed = Object.fromEntries(tabs.map(tab => [`${tab.id}-leaf`, {
    ...pane(), sessionId: `active-${tab.id}`, workloadId: `job-${tab.id}`,
  }]));
  let scans = 0;
  const panes = new Proxy(placed, {
    ownKeys(target) { scans++; return Reflect.ownKeys(target); },
  });
  const workloads = Array.from({ length: 250 }, (_, i) => ({
    workload_id: `w-${i}`, session_id: `s-${i}`, state: "RUNNING", title: "zsh", cwd: "/work",
  })) as WorkbenchState["workloads"];
  const roster = layoutRoster({
    tabs, panes, workloads, workloadMemory: { "w-0": { title: "build", agent: null } },
  });
  expect(roster.placed).toHaveLength(50);
  expect(roster.unplaced).toHaveLength(250);
  expect(roster.unplaced[0].title).toBe("build");
  expect(roster.unplaced[1].title).toBe("zsh");
  expect(scans).toBe(1);
});

describe("layoutRoster — 배치됨 목록의 그룹 칩", () => {
  it("자동 번호가 사용자가 직접 지정한 그룹 이름과 겹치지 않는다", () => {
    const tabs = [group("a", "api"), group("b", "api #1"), group("c", "api"), group("d", "api #3")];
    const panes = Object.fromEntries(tabs.map(tab => [`${tab.id}-leaf`, pane()]));
    const { placed } = layoutRoster({ tabs, panes, workloads: [], workloadMemory: {} });
    expect(placed.map(item => item.tabTitle)).toEqual(["api #2", "api #1", "api #4", "api #3"]);
  });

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
