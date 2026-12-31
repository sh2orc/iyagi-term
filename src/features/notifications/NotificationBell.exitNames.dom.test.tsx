/**
 * 알림 센터가 보여 주는 터미널 이름(happy-dom) — 터미널이 끝나거나 탭에서 빠지기 전과 뒤.
 *
 * 터미널 이름의 순번은 탭에 놓인 자리로 센다. 알림 제목은 온 때의 이름으로 굳어 있어, 같은 제목의 터미널 하나를
 * 닫으면 먼저 쌓인 알림의 "#n"이 다른 터미널을 가리켰다. 지금은 제목에 든 터미널을 기억해(`terminal`) 그 터미널의
 * 지금 이름으로 보여 주고, 탭에서 빠진 터미널은 빠지기 직전의 이름에 닫힘 표시를 붙인다.
 */
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, Profiler } from "react";
import { createRoot, type Root } from "react-dom/client";
import { ControllerContext } from "../../app/controllerContext";
import { t, useI18nStore } from "../../i18n";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { useAutomationStore } from "../automation/automationStore";
import type { SessionController } from "../terminal/sessionController";
import { makeLeaf } from "../terminal/splitTree";
import { NotificationBell } from "./NotificationBell";
import { useNotificationStore, type NotificationItem } from "./notificationStore";
import { resetTerminalNamesForTests } from "./terminalNames";

let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  useI18nStore.setState({ language: "ko" });
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useNotificationStore.getState().clear();
  useNotificationStore.setState({ panelOpen: false });
  useWorkbenchStore.setState({ tabs: [], panes: {}, page: "terminal", focusedLeafId: null });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null });
  resetTerminalNamesForTests();
  vi.unstubAllGlobals();
});

const pane = (leafId: string, overrides: Partial<PaneMeta> = {}) => ({
  leafId, viewId: `view-${leafId}`, sessionId: `sess-${leafId}`, workloadId: `wl-${leafId}`, title: "claude", cwd: null,
  phase: "live", error: null, usage: null, flowBlocked: false, agent: null, ...overrides,
} as PaneMeta);

/** 탭 "work"에 제목이 모두 "claude"인 세 터미널 x·a·b(놓인 순서). */
function threeClaudes(overrides: Record<string, Partial<PaneMeta>> = {}): void {
  useWorkbenchStore.setState({
    tabs: [{
      kind: "terminal", id: "tab-1", title: "work",
      root: {
        kind: "split", id: "split-1", axis: "row", ratio: 0.5, first: makeLeaf("x", "view-x"),
        second: { kind: "split", id: "split-2", axis: "column", ratio: 0.5, first: makeLeaf("a", "view-a"), second: makeLeaf("b", "view-b") },
      },
    }],
    panes: { x: pane("x", overrides.x), a: pane("a", overrides.a), b: pane("b", overrides.b) },
  });
}

const item = (id: string, overrides: Partial<NotificationItem>): NotificationItem => ({
  id, kind: "intervention", title: id, detail: null, at: new Date().toISOString(), sessionId: null, acknowledged: false, ...overrides,
});
/** 자동 입력 초안(b) · 벨(a) · 질문 대기(x) · 규칙 전체의 알림 — 제목은 모두 온 때의 이름이다. */
const notices = (): NotificationItem[] => [
  item("draft-b", {
    kind: "automation", title: "driver · work · claude #3", terminal: { key: "sess-b", name: "work · claude #3" },
    detail: "continue", sessionId: "sess-b", automationRuleId: "r1", draftText: "continue",
  }),
  item("bell-a", { interventionKind: "notification", title: "work · claude #2", terminal: { key: "sess-a", name: "work · claude #2" }, sessionId: "sess-a" }),
  item("waiting-x", { interventionKind: "question", title: "Claude · work · claude #1", terminal: { key: "sess-x", name: "work · claude #1" }, sessionId: "sess-x" }),
  item("rule-wide", { kind: "automation", title: "driver · work · claude #1" }),
];

/** 알림 패널이 다시 그려진 횟수. */
let commits = 0;
function open(items: NotificationItem[]): HTMLElement {
  useNotificationStore.setState({ items, panelOpen: true });
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root!.render(
      <ControllerContext.Provider value={{ focusPaneTerminal: vi.fn() } as unknown as SessionController}>
        <Profiler id="bell" onRender={() => { commits += 1; }}><NotificationBell /></Profiler>
      </ControllerContext.Provider>,
    );
  });
  return container;
}

const titles = (el: HTMLElement) => [...el.querySelectorAll(".notif-title")].map((node) => node.textContent);
const closed = (name: string) => t("terminal.closedName", { name });
const copyName = (el: HTMLElement) => [...el.querySelectorAll<HTMLButtonElement>("button")]
  .find((button) => button.textContent === t("notifications.action.copyDraft"))?.getAttribute("aria-label");
const draftName = (target: string) => t("automation.draft.actionFor", { action: t("notifications.action.copyDraft"), target });

it("같은 제목의 터미널이 끝나 자리에 남아 있으면 이름은 그대로고, 초안 단추는 터미널 이름을 두 번 읽지 않는다", () => {
  threeClaudes({ x: { phase: "exited" } });
  const el = open(notices());
  expect(titles(el)).toEqual(["driver · work · claude #3", "work · claude #2", "Claude · work · claude #1", "driver · work · claude #1"]);
  expect(copyName(el)).toBe(draftName("driver · work · claude #3"));
});

it("같은 제목의 터미널을 탭에서 빼면 먼저 쌓인 알림은 남은 터미널의 지금 이름으로, 뺀 터미널의 알림은 닫힘 표시로 보인다", () => {
  threeClaudes();
  const el = open(notices());
  expect(titles(el)).toEqual(["driver · work · claude #3", "work · claude #2", "Claude · work · claude #1", "driver · work · claude #1"]);

  // x를 닫는다 — a·b의 번호가 화면의 배치를 따라 당겨진다.
  act(() => useWorkbenchStore.getState().applyClose("x"));
  expect(titles(el)).toEqual([
    "driver · work · claude #2", "work · claude #1", `Claude · ${closed("work · claude #1")}`,
    // 터미널을 기억하지 않는 알림(규칙 전체의 일)은 글자 그대로다.
    "driver · work · claude #1",
  ]);
  expect(closed("work · claude #1")).toBe("work · claude #1 (닫힘)");
  // 단추 이름도 보이는 제목을 따른다.
  expect(copyName(el)).toBe(draftName("driver · work · claude #2"));
  const dismiss = [...el.querySelectorAll<HTMLButtonElement>(".notif-dismiss")].map((button) => button.getAttribute("aria-label"));
  expect(dismiss.slice(1, 3)).toEqual([
    t("notifications.dismiss", { title: "work · claude #1" }), t("notifications.dismiss", { title: `Claude · ${closed("work · claude #1")}` }),
  ]);

  // a도 닫는다 — 남은 b는 제목만으로 구별되고, a는 빠지기 직전의 이름으로 남는다.
  act(() => useWorkbenchStore.getState().applyClose("a"));
  expect(titles(el).slice(0, 3)).toEqual(["driver · claude", closed("work · claude #1"), `Claude · ${closed("work · claude #1")}`]);

  // b까지 닫으면 초안 단추도 닫힌 터미널의 이름을 읽는다 — 세션 id를 읽지 않는다.
  act(() => useWorkbenchStore.getState().applyClose("b"));
  expect(titles(el)[0]).toBe(`driver · ${closed("claude")}`);
  expect(copyName(el)).toBe(draftName(`driver · ${closed("claude")}`));
});

it("제목에 터미널이 없는 초안 알림은 전처럼 터미널 이름을 붙여 읽고, 탭에서 빠진 뒤에는 그 이름에 닫힘 표시를 붙인다", () => {
  threeClaudes();
  const el = open([item("draft-b", { kind: "automation", title: "driver", detail: "continue", sessionId: "sess-b", automationRuleId: "r1", draftText: "continue" })]);
  expect(copyName(el)).toBe(draftName("driver · work · claude #3"));
  act(() => useWorkbenchStore.getState().applyClose("b"));
  expect(titles(el)).toEqual(["driver"]);
  expect(copyName(el)).toBe(draftName(`driver · ${closed("work · claude #3")}`));
});

it("CLI 훅 알림과 작업 종료 알림도 어느 터미널의 일인지 보이고, 터미널을 탭에서 빼면 빠지기 직전의 이름으로 남는다", () => {
  threeClaudes();
  const text = "Codex needs your approval";
  // 훅 알림의 제목은 CLI의 글 그대로다 — 이어진 터미널만 싣는다(name: null). 디스크 부족처럼 터미널이 없는 알림도 있다.
  const hook = (leafId: string) => item(`hook-${leafId}`, {
    interventionKind: "permission", notificationType: null, title: text, sessionId: `sess-${leafId}`, hostId: "local",
    terminal: { key: `sess-${leafId}`, name: null },
  });
  const el = open([
    hook("a"), hook("x"),
    item("finished-b", { kind: "workload-finished", title: "work · claude #3 — 완료", sessionId: "sess-b", hostId: "local", terminal: { key: "sess-b", name: "work · claude #3" } }),
    item("disk", { title: "디스크 부족", notificationType: "disk_low" }),
  ]);
  const dismissNames = () => [...el.querySelectorAll<HTMLButtonElement>(".notif-dismiss")].map((button) => button.getAttribute("aria-label"));
  // 같은 글의 두 훅 알림이 터미널 이름으로 갈린다 — 닫기 단추의 이름도 같다.
  expect(titles(el)).toEqual([`work · claude #2 · ${text}`, `work · claude #1 · ${text}`, "work · claude #3 — 완료", "디스크 부족"]);
  expect(dismissNames()).toEqual(titles(el).map((title) => t("notifications.dismiss", { title: title! })));

  // a를 닫는다 — a의 훅 알림은 빠지기 직전의 이름으로, b의 작업 종료 알림은 당겨진 번호로.
  act(() => useWorkbenchStore.getState().applyClose("a"));
  expect(titles(el)).toEqual([`${closed("work · claude #2")} · ${text}`, `work · claude #1 · ${text}`, "work · claude #2 — 완료", "디스크 부족"]);
  expect(dismissNames()[0]).toBe(t("notifications.dismiss", { title: `work · claude #2 (닫힘) · ${text}` }));

  // 작업이 끝난 b를 닫으면 작업 종료 알림도 어느 터미널이었는지 남는다.
  act(() => useWorkbenchStore.getState().applyClose("x"));
  act(() => useWorkbenchStore.getState().applyClose("b"));
  expect(titles(el)).toEqual([
    `${closed("work · claude #2")} · ${text}`, `${closed("work · claude #1")} · ${text}`, `${closed("claude")} — 완료`, "디스크 부족",
  ]);
});

it("초안이 없는 알림(벨·질문 대기)만 있어도 지금 이름으로 보이고, 스피너 프레임과 사용량 표본에는 다시 그리지 않는다", () => {
  // CLI가 제목을 한 번이라도 보낸 pane(terminalTitle이 있다)에서 프레임만 바뀌는 경우다.
  const spinning = { title: "◐ claude", terminalTitle: "◐ claude" };
  threeClaudes({ a: spinning, b: spinning, x: spinning });
  const [, bell, waiting] = notices();
  const frame = (name: string) => name.replace("claude", "◐ claude");
  const el = open([
    { ...bell, title: frame(bell.title), terminal: { key: "sess-a", name: frame(bell.terminal!.name!) } },
    { ...waiting, title: frame(waiting.title), terminal: { key: "sess-x", name: frame(waiting.terminal!.name!) } },
  ]);
  expect(titles(el)).toEqual(["work · ◐ claude #2", "Claude · work · ◐ claude #1"]);

  // 작업 중인 CLI는 초마다 제목 맨 앞 스피너만 바꾸고, 사용량 표본은 초마다 모든 pane을 새로 만든다.
  const store = useWorkbenchStore.getState();
  const before = commits;
  for (const leafId of ["x", "a", "b"]) {
    act(() => store.paneTerminalTitle(leafId, "◓ claude"));
    act(() => useWorkbenchStore.setState((s) => ({ panes: { ...s.panes, [leafId]: { ...s.panes[leafId], usage: { ...s.panes[leafId].usage } as PaneMeta["usage"] } } })));
  }
  expect(commits - before).toBe(0);

  act(() => store.applyClose("x"));
  expect(commits - before).toBeGreaterThan(0);
  expect(titles(el)).toEqual(["work · ◓ claude #1", `Claude · ${closed("work · ◓ claude #1")}`]);
});
