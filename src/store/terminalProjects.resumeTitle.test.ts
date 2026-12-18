import { expect, it } from "vitest";
import { encodeWorkspace, type SavedWorkspace } from "./workspaceStorage";

it.each([
  ["   ", null],
  ["  작업  ", "  작업  "],
])("새 프로젝트 생성 전 현재 배치를 저장할 때 복원 제목 %j 처리 후 세션을 유지한다", (title, expected) => {
  const state: SavedWorkspace = {
    tabs: [{ kind: "terminal", id: "t", title: "Work", root: {
      kind: "leaf", id: "leaf", session_id: "s", view_id: "v",
    } }],
    activeTabId: "t", focusedLeafId: "leaf",
    panes: { leaf: {
      leafId: "leaf", sessionId: "s", viewId: "v", workloadId: "w",
      title: "zsh", cwd: "/work", phase: "live", usage: null, flowBlocked: false, error: null,
      resume: { agent: "claude", agentSessionId: "session-1", cwd: "/work", program: null, recordId: null, title },
    } },
  };
  // 데몬의 프로젝트 검증은 선택 제목으로 null 또는 공백이 아닌 문자열만 허용한다.
  expect(JSON.parse(encodeWorkspace(state)).panes.leaf.resume).toMatchObject({
    agentSessionId: "session-1", title: expected,
  });
});
