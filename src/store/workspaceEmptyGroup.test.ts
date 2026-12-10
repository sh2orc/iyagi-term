/**
 * 배치 편집의 "+ 새 그룹"으로 만든 빈 그룹(터미널 없는 탭)은 실행 중에는 일부러 남겨 두지만,
 * 저장할 때 버려져 앱을 다시 켜면 사라졌다. 창을 모두 닫아 빈 트리만 남은 탭은 지금처럼 버린다.
 */

import { expect, it } from "vitest";
import { decodeWorkspace, encodeWorkspace, type SavedWorkspace } from "./workspaceStorage";

const pane = {
  leafId: "a", viewId: "view-a", sessionId: "session-a", workloadId: "workload-a", title: "zsh", cwd: "/project",
  phase: "live" as const, error: null, usage: null, flowBlocked: false,
};

it("이름을 붙인 빈 그룹은 다시 켜도 남고, 활성 탭도 그대로다", () => {
  const state: SavedWorkspace = {
    tabs: [
      { kind: "terminal", id: "t1", title: "api", root: { kind: "leaf", id: "a", view_id: "view-a", session_id: "session-a" } },
      { kind: "terminal", id: "g2", title: "Backend", root: null, titleEdited: true },
    ],
    panes: { a: pane },
    activeTabId: "g2",
    focusedLeafId: null,
  };
  const restored = decodeWorkspace(encodeWorkspace(state));
  expect(restored?.tabs.map((tab) => [tab.id, tab.title, tab.kind === "terminal" ? tab.root?.kind ?? null : null])).toEqual([
    ["t1", "api", "leaf"],
    ["g2", "Backend", null],
  ]);
  expect(restored?.activeTabId).toBe("g2");
  expect(restored?.focusedLeafId).toBeNull();
});

it("살릴 창이 하나도 없는 탭은 계속 버린다", () => {
  const state: SavedWorkspace = {
    tabs: [{ kind: "terminal", id: "t1", title: "gone", root: { kind: "leaf", id: "x", view_id: "view-x", session_id: null } }],
    panes: {},
    activeTabId: "t1",
    focusedLeafId: "x",
  };
  expect(decodeWorkspace(encodeWorkspace(state))?.tabs).toEqual([]);
});
