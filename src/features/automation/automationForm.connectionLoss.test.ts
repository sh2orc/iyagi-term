/**
 * 연결이 끊겨 실패로 보이는 터미널은 끝난 터미널이 아니다. 자동 입력의 대상 목록(liveTerminals·targetTerminals)은
 * 새로 고를 수 있는 대상에서는 빼되, 이미 고른 것(`keepReconnecting`)은 남긴다 — 폼이 선택을 "종료됨"으로 빼지 않게.
 */

import { expect, it } from "vitest";
import { makeLeaf } from "../terminal/splitTree";
import type { PaneMeta, TabState } from "../../store/workbenchStore";
import { liveTerminals, namedTerminals, targetTerminals } from "./automationForm";

function pane(id: string, extra: Partial<PaneMeta> = {}): PaneMeta {
  return {
    leafId: id, viewId: `view-${id}`, sessionId: `session-${id}`, workloadId: null,
    title: id, cwd: null, phase: "live", error: null, usage: null, flowBlocked: false, ...extra,
  };
}

function layout(...list: PaneMeta[]) {
  const tabs: TabState[] = list.map(item => ({ id: `tab-${item.leafId}`, title: item.title, kind: "terminal", root: makeLeaf(item.leafId, item.viewId, item.sessionId) }));
  return { tabs, panes: Object.fromEntries(list.map(item => [item.leafId, item])) };
}

const ids = (list: readonly { sessionId: string }[]) => list.map(item => item.sessionId);

it("데몬과의 연결이 끊겨 실패로 보이는 터미널은 이미 고른 대상으로 남고, 새 대상으로는 나오지 않는다", () => {
  const lost = { phase: "failed", error: "세션에 연결하지 못했습니다: daemon connection closed", recoveringTransport: true } as const;
  const { tabs, panes } = layout(pane("a", lost), pane("b", lost), pane("c", lost));
  // 실행할 수 있는 대상은 없다 — 연결이 돌아올 때까지 새 규칙의 대상으로 고를 수 없다.
  expect(ids(liveTerminals(tabs, panes))).toEqual([]);
  expect(ids(targetTerminals(tabs, panes))).toEqual([]);
  // 이미 고른 것은 그 자리에 남는다(고르지 않은 c는 여전히 빠진다).
  expect(ids(liveTerminals(tabs, panes, ["session-a", "session-b"]))).toEqual(["session-a", "session-b"]);
  expect(ids(targetTerminals(tabs, panes, ["session-a", "session-b"]))).toEqual(["session-a", "session-b"]);
});

it("세션이 끝났거나 연결과 무관하게 실패한 터미널은 고른 대상이어도 남기지 않는다", () => {
  const { tabs, panes } = layout(
    pane("a", { phase: "failed", error: "unknown session" }),
    pane("b", { phase: "exited" }),
    // 끝난 뒤 연결까지 끊겼던 터미널: 끝난 것이 먼저다.
    pane("c", { phase: "exited", recoveringTransport: true }),
    pane("d"),
  );
  const chosen = ["session-a", "session-b", "session-c", "session-d"];
  expect(ids(liveTerminals(tabs, panes, chosen))).toEqual(["session-d"]);
  expect(ids(targetTerminals(tabs, panes, chosen))).toEqual(["session-d"]);
  // 이름과 순번을 세는 목록은 그대로 전부다.
  expect(ids(namedTerminals(tabs, panes))).toEqual(chosen);
});

it("원격 호스트를 다시 잇는 터미널을 남기는 기존 규칙은 그대로다", () => {
  const { tabs, panes } = layout(pane("a", { phase: "failed", reconnecting: true, hostId: "remote-1" }), pane("b"));
  expect(ids(liveTerminals(tabs, panes))).toEqual(["session-b"]);
  expect(ids(liveTerminals(tabs, panes, ["session-a"]))).toEqual(["session-a", "session-b"]);
  // 자동 입력 대상은 이 컴퓨터의 터미널만이다.
  expect(ids(targetTerminals(tabs, panes, ["session-a"]))).toEqual(["session-b"]);
});
