/**
 * 알림이 터미널을 부르는 이름 — 탭에 놓인 동안과 탭에서 빠진 뒤.
 */
import { afterEach, beforeEach, expect, it } from "vitest";
import { useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { closedTerminalName, linkedTerminal, noticeTerminal, noticeTitle, placedTerminal, resetTerminalNamesForTests, terminalNames } from "./terminalNames";

const pane = (leafId: string, overrides: Partial<PaneMeta> = {}) => ({
  leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, title: "claude", phase: "live", ...overrides,
}) as unknown as PaneMeta;

/** 탭 "work"에 제목이 모두 "claude"인 세 터미널 x·a·b(놓인 순서), 탭 "logs"에 "tail" 하나. */
function seed(overrides: Record<string, Partial<PaneMeta>> = {}): void {
  useWorkbenchStore.setState({
    tabs: [
      {
        kind: "terminal", id: "tab-1", title: "work",
        root: {
          kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("x", "view-x"),
          second: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
        },
      },
      { kind: "terminal", id: "tab-2", title: "logs", root: makeLeaf("l", "view-l") },
    ],
    panes: { x: pane("x", overrides.x), a: pane("a", overrides.a), b: pane("b", overrides.b), l: pane("l", { title: "tail", ...overrides.l }) },
  });
}
const names = () => terminalNames(useWorkbenchStore.getState().tabs, useWorkbenchStore.getState().panes);
const patch = (leafId: string, change: Partial<PaneMeta>) =>
  useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, [leafId]: { ...s.panes[leafId], ...change } } }));

beforeEach(() => useI18nStore.setState({ language: "ko" }));
afterEach(() => {
  useWorkbenchStore.setState({ tabs: [], panes: {} });
  resetTerminalNamesForTests();
});

it("놓인 터미널의 이름은 호스트를 가린 세션 키로 찾는다 — 다른 호스트의 같은 세션 id와 섞이지 않는다", () => {
  seed({ a: { hostId: "h-2", sessionId: "sess-x" } });
  expect(Object.fromEntries(names())).toEqual({
    "sess-x": "work · claude #1", "h-2:sess-x": "work · claude #2", "sess-b": "work · claude #3", "sess-l": "tail",
  });
  expect(placedTerminal("h-2", "sess-x")).toEqual({ name: "work · claude #2", terminal: { key: "h-2:sess-x", name: "work · claude #2" } });
  expect(placedTerminal(undefined, "sess-x")?.name).toBe("work · claude #1");
  expect(placedTerminal(undefined, "sess-none")).toBeNull();
});

it("탭에서 빠진 터미널은 빠지기 직전의 이름에 닫힘 표시를 붙여 부른다 — 놓인 적이 없으면 이름이 없다", () => {
  seed();
  expect(closedTerminalName("sess-x")).toBeNull();
  expect(noticeTerminal(undefined, "sess-x")).toEqual({ name: "work · claude #1", terminal: { key: "sess-x", name: "work · claude #1" } });

  useWorkbenchStore.getState().applyClose("x");
  expect(Object.fromEntries(names())).toEqual({ "sess-a": "work · claude #1", "sess-b": "work · claude #2", "sess-l": "tail" });
  // 더 바뀌지 않는 이름이라 알림에 실어 둘 것(terminal)은 없다.
  expect(noticeTerminal(undefined, "sess-x")).toEqual({ name: "work · claude #1 (닫힘)" });
  // 탭을 통째로 닫아도 그 탭의 터미널을 기억한다.
  useWorkbenchStore.getState().closeTab("tab-2");
  expect(closedTerminalName("sess-l")).toBe("tail (닫힘)");
  expect(noticeTerminal(undefined, "sess-never")).toBeNull();
  // 표시는 보여 줄 때의 언어를 따른다.
  useI18nStore.setState({ language: "en" });
  expect(closedTerminalName("sess-x")).toBe("work · claude #1 (closed)");
});

it("빠지는 길이 달라도 기억한다 — 그 자리에서 다른 세션으로 이어 열기, 배치에서 먼저 빠진 뒤 pane 기록이 지워지는 경우", () => {
  seed();
  // 같은 pane이 새 세션을 받는다(이어서 열기) — 앞 세션의 알림은 그 자리의 이름으로 남는다.
  patch("a", { sessionId: "sess-a2" });
  expect(closedTerminalName("sess-a")).toBe("work · claude #2 (닫힘)");
  expect(names().get("sess-a2")).toBe("work · claude #2");

  // 배치에서 먼저 빠지고 pane 기록은 나중에 지워진다.
  useWorkbenchStore.setState((s) => ({ tabs: s.tabs.filter((tab) => tab.id !== "tab-2") }));
  expect(closedTerminalName("sess-l")).toBe("tail (닫힘)");
  useWorkbenchStore.getState().removePaneMeta("l");
  expect(closedTerminalName("sess-l")).toBe("tail (닫힘)");

  // 제목·사용량만 바뀌는 갱신과 배치만 바뀌는 갱신(분할 비율)은 아무것도 잃지 않는다.
  patch("b", { title: "claude", usage: null });
  useWorkbenchStore.getState().setRatio("tab-1", "split-1", 0.3);
  expect(closedTerminalName("sess-b")).toBeNull();
  expect(closedTerminalName("sess-x")).toBeNull();
});

it("기억은 최근 200개까지다 — 가장 오래된 것부터 잊는다", () => {
  for (let i = 0; i <= 200; i += 1) {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("x", "view-x") }],
      panes: { x: pane("x", { sessionId: `sess-${i}`, title: `job ${i}` }) },
    });
  }
  useWorkbenchStore.setState({ tabs: [], panes: {} });
  expect(closedTerminalName("sess-0")).toBeNull();
  expect(closedTerminalName("sess-1")).toBe("job 1 (닫힘)");
  expect(closedTerminalName("sess-200")).toBe("job 200 (닫힘)");
});

it("알림 제목은 그 터미널의 지금 이름으로 고친다 — 터미널을 기억하지 않거나 이름을 알 수 없으면 온 때의 제목 그대로다", () => {
  seed();
  const b = { title: "driver · work · claude #3", terminal: { key: "sess-b", name: "work · claude #3" } };
  // 규칙 이름에 같은 글자가 있어도 뒤의 터미널 이름만 바꾼다.
  const same = { title: "work · claude #3 · work · claude #3", terminal: b.terminal };
  const paused = { title: "work · claude #3 일시정지됨", terminal: b.terminal };
  expect([b, same, paused].map((item) => noticeTitle(item, names()))).toEqual([b.title, same.title, paused.title]);

  useWorkbenchStore.getState().applyClose("x");
  expect([b, same, paused].map((item) => noticeTitle(item, names()))).toEqual([
    "driver · work · claude #2", "work · claude #3 · work · claude #2", "work · claude #2 일시정지됨",
  ]);
  useWorkbenchStore.getState().applyClose("b");
  expect(noticeTitle(b, names())).toBe("driver · work · claude #2 (닫힘)");

  expect(noticeTitle({ title: "driver · work · claude #3" }, names())).toBe("driver · work · claude #3");
  expect(noticeTitle({ title: "driver · job", terminal: { key: "sess-forgotten", name: "job" } }, names())).toBe("driver · job");
  // 제목에서 그 이름을 찾지 못하면(여러 터미널의 일로 고쳐 쓴 제목 등) 손대지 않는다.
  expect(noticeTitle({ title: "driver · 터미널 2개", terminal: { key: "sess-a", name: "work · claude #9" } }, names())).toBe("driver · 터미널 2개");
});

it("제목에 터미널 이름이 없는 알림(CLI·데몬의 글)은 이어진 터미널의 이름을 앞에 붙인다 — 놓이기 전에 온 알림도, 탭에서 뺀 뒤에도", () => {
  // 터미널에 이어지지 않는 알림은 실어 둘 것이 없다.
  expect(linkedTerminal("local", null)).toBeUndefined();
  expect(linkedTerminal("h-2", "sess-b")).toEqual({ key: "h-2:sess-b", name: null });
  // 다시 켠 뒤 되살린 알림은 터미널이 탭에 놓이기 전에 온다 — 이름은 보여 줄 때 정한다.
  const hook = { title: "Claude needs your permission to use Bash", terminal: linkedTerminal(undefined, "sess-b") };
  expect(hook.terminal).toEqual({ key: "sess-b", name: null });
  expect(noticeTitle(hook, names())).toBe(hook.title);

  seed();
  expect(noticeTitle(hook, names())).toBe("work · claude #3 · Claude needs your permission to use Bash");
  // 제목 안에 터미널의 제목과 같은 글자가 있어도 그 글자를 바꾸지 않고 앞에 붙인다.
  const sameWord = { title: "claude is waiting", terminal: linkedTerminal("local", "sess-l") };
  patch("l", { title: "claude is waiting" });
  expect(noticeTitle(sameWord, names())).toBe("claude is waiting · claude is waiting");

  useWorkbenchStore.getState().applyClose("x");
  expect(noticeTitle(hook, names())).toBe("work · claude #2 · Claude needs your permission to use Bash");
  useWorkbenchStore.getState().applyClose("b");
  expect(noticeTitle(hook, names())).toBe("work · claude #2 (닫힘) · Claude needs your permission to use Bash");
  // 다른 호스트의 같은 세션 id는 이 터미널이 아니다.
  expect(noticeTitle({ ...hook, terminal: linkedTerminal("h-2", "sess-b") }, names())).toBe(hook.title);
});

it("빠진 터미널이 없는 갱신에서는 터미널 목록을 읽지 않는다 — 제목이 바뀐 pane 하나만 들여다본다", () => {
  let reads = 0;
  const ids = Array.from({ length: 64 }, (_, i) => `p${i}`);
  const counted = (id: string): PaneMeta => ({
    leafId: id, viewId: `view-${id}`, title: "claude", phase: "live",
    get sessionId() { reads += 1; return `sess-${id}`; },
  }) as unknown as PaneMeta;
  useWorkbenchStore.setState({
    tabs: ids.map((id) => ({ kind: "terminal" as const, id: `tab-${id}`, title: id, root: makeLeaf(id, `view-${id}`) })),
    panes: Object.fromEntries(ids.map((id) => [id, counted(id)])),
  });
  // 처음 놓일 때는 빠진 것이 없다.
  expect(reads).toBe(0);
  // 한 터미널의 제목이 바뀐다(스피너 프레임마다 온다): 그 pane의 앞뒤 세션만 견준다.
  useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, p7: Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(s.panes.p7), title: { value: "◓ claude", enumerable: true } }) as PaneMeta } }));
  expect(reads).toBeLessThanOrEqual(2);
  // 배치만 바뀌는 갱신(탭 이름)은 pane을 읽지 않는다.
  reads = 0;
  useWorkbenchStore.setState((s) => ({ tabs: s.tabs.map((tab) => (tab.id === "tab-p3" ? { ...tab, title: "renamed" } : tab)) }));
  expect(reads).toBe(0);
  // 빠진 터미널이 있을 때만 이름을 센다.
  useWorkbenchStore.getState().applyClose("p9");
  expect(reads).toBeGreaterThan(0);
  // 제목이 같은 터미널이 여러 탭에 있어 탭 이름이 붙는다.
  expect(closedTerminalName("sess-p9")).toBe("p9 · claude (닫힘)");
});

