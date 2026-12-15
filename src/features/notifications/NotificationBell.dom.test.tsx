/**
 * 알림 패널(happy-dom): 자원 가드가 스스로 일시정지한 작업은 그 자리에서 "재개"·"보호"를
 * 고르고(고르면 읽음), 이미 풀린 작업에는 버튼을 보이지 않는다. 자동 입력 알림은 갈
 * 터미널이 있으면 그 터미널로, 없으면 자동 입력 화면으로 간다. 패널이 닫혀 초점이
 * 사라지면 보고 있는 터미널로 돌려주고, 벨은 마우스로 눌러도 초점을 가져가지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t, useI18nStore } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { MAX_MISSION_TABS, useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { NotificationBell, notificationKindKey } from "./NotificationBell";
import { selectUnreadCount, useNotificationStore, type NotificationItem } from "./notificationStore";
import { useAutomationStore } from "../automation/automationStore";
import { resetMissionStoreForTests } from "../missions/store";
import { useMissionUiStore } from "../missions/uiStore";
import type { AutomationRule } from "../../generated/AutomationRule";
import { clearTerminalActivity, recordSessionOutput } from "../terminal/activity";
import { RpcClientError } from "../daemon/client";

const initialLanguage = useI18nStore.getState().language;
let root: Root | null = null;
let container: HTMLElement | null = null;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  container?.remove();
  container = null;
  useNotificationStore.getState().clear();
  useNotificationStore.setState({ panelOpen: false });
  useWorkbenchStore.setState({
    workloads: [], workloadById: new Map(), workloadBySession: new Map(),
    tabs: [], panes: {}, page: "terminal", focusedLeafId: null,
  });
  useAutomationStore.setState({ rules: [], history: [], loaded: false, unsupported: false, error: null });
  clearTerminalActivity("sess-a");
  vi.useRealTimers();
  focusPaneTerminal.mockReset();
  vi.unstubAllGlobals();
  useI18nStore.setState({ language: initialLanguage });
});

it.each([
  ["ko", /오후\s3:45:46/],
  ["en", /3:45:46\sPM/],
] as const)("알림 시각은 시스템이 아닌 앱 언어로 쓴다 (%s)", (language, time) => {
  // 한국어 화면에 "3:45:46 PM"이 섞여 나왔다. 같은 날 알림이다(다른 날이면 날짜가 붙는다 — 아래).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 8, 18, 0, 0));
  useI18nStore.setState({ language });
  const at = new Date(2026, 11, 8, 15, 45, 46);
  useNotificationStore.getState().push({ ...notice, at: at.toISOString() });
  useNotificationStore.setState({ panelOpen: true });
  const el = render({});
  const shown = el.querySelector(".notif-at")?.textContent;
  expect(shown).toBe(at.toLocaleTimeString(language));
  expect(shown).toMatch(time);
});

it.each([
  ["같은 날 자정 직후", new Date(2026, 11, 8, 0, 0, 5), /^오전\s12:00:05$/],
  ["전날 자정 직전", new Date(2026, 11, 7, 23, 59, 55), /^12월\s7일\s오후\s11:59$/],
  ["지난해", new Date(2025, 11, 31, 23, 59, 55), /^2025년\s12월\s31일\s오후\s11:59$/],
] as const)("오늘이 아닌 알림은 날짜를 붙인다 — %s", (_when, at, shown) => {
  // 오래 켜 둔 앱에서 어제 알림이 한 시간 전 알림과 똑같은 "오전 12:59:00"으로 보였다.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 8, 0, 30, 0));
  useI18nStore.setState({ language: "ko" });
  useNotificationStore.getState().push({ ...notice, at: at.toISOString() });
  useNotificationStore.setState({ panelOpen: true });
  const el = render({});
  expect(el.querySelector(".notif-at")?.textContent).toMatch(shown);
});

describe("NotificationBell 패널 초점", () => {
  const leaf: PaneMeta = {
    leafId: "a", viewId: "view-a", sessionId: "sess-a", workloadId: "wl-a", title: "zsh", cwd: null,
    phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta;
  const bell = (el: HTMLElement) => el.querySelector<HTMLButtonElement>(".notif-bell")!;

  beforeEach(() => {
    // 돌려주는 호출은 다음 프레임에 한다 — 기다리지 않고 바로 본다.
    vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => { callback(0); return 0; });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: leaf },
      activeTabId: "tab-1",
      focusedLeafId: "a",
      page: "terminal",
      modal: null,
      renamingTabId: null,
    });
    useNotificationStore.getState().push({ ...notice, sessionId: "sess-a" });
  });

  it("터미널 제목이 바뀌어도 일반 알림 100개를 다시 그리지 않는다", () => {
    let reads = 0;
    const items = Array.from({ length: 100 }, (_, i) => ({
      ...notice, id: String(i), workloadId: undefined,
      get title() { reads++; return notice.title; },
    }));
    useNotificationStore.setState({ panelOpen: true, items });
    const el = render({});
    expect(el.querySelectorAll(".notif-item")).toHaveLength(100);
    reads = 0;
    for (let i = 0; i < 10; i++) {
      act(() => useWorkbenchStore.getState().paneTerminalTitle("a", "build " + i));
    }
    expect(useWorkbenchStore.getState().panes.a.terminalTitle).toBe("build 9");
    expect(reads).toBe(0);
  });

  it("벨도 상단 다른 아이콘처럼 툴팁을 띄우고, 이름에 안 읽은 수를 담는다 — aria-label이 배지 숫자를 가렸다", () => {
    useNotificationStore.getState().push({ ...notice, id: "unread-2", sessionId: "sess-a" });
    const el = render({});
    expect(bell(el).getAttribute("aria-label")).toBe(`${t("notifications.bell")} · 2`);
    expect(bell(el).title).toBe(`${t("notifications.bell")} · 2`);
    // 열면 다 읽은 것 — 숫자가 사라지면 이름도 그냥 "알림"이다.
    act(() => bell(el).click());
    expect(bell(el).getAttribute("aria-label")).toBe(t("notifications.bell"));
    expect(bell(el).title).toBe(t("notifications.bell"));
  });

  it.each([
    [99, "99"],
    [100, "99+"],
  ] as const)("배지는 99까지 그대로, 넘으면 99+ — 이름·툴팁은 정확한 수 (%i개)", (count, badge) => {
    // 저장소는 100개에서 자르므로 100은 "그 이상"이다 — "100"은 정확한 수처럼 보였고 벨을 61% 가렸다.
    useNotificationStore.setState({
      items: Array.from({ length: count }, (_, i) => ({ ...notice, id: `many:${i}`, acknowledged: false })),
    });
    const el = render({});
    const shown = el.querySelector(".notif-count")!;
    expect(shown.textContent).toBe(badge);
    // 숫자는 이름에 있다 — 배지 글자까지 읽으면 "99+"가 정확한 수 뒤에 한 번 더 붙는다.
    expect(shown.getAttribute("aria-hidden")).toBe("true");
    expect(bell(el).getAttribute("aria-label")).toBe(`${t("notifications.bell")} · ${count}`);
    expect(bell(el).title).toBe(`${t("notifications.bell")} · ${count}`);
  });

  it("열 때 안 읽었던 알림은 패널이 열려 있는 동안 새것으로 표시한다 — 여는 순간 다 읽음 처리되어 어느 것이 새것인지 몰랐다", () => {
    // beforeEach의 알림 하나는 이미 본 것으로 둔다.
    useNotificationStore.setState((s) => ({ items: s.items.map((item) => ({ ...item, acknowledged: true })) }));
    useNotificationStore.getState().push({ ...notice, id: "fresh-1", title: "fresh one", sessionId: "sess-a" });
    useNotificationStore.getState().push({ ...notice, id: "fresh-2", title: "fresh two", sessionId: "sess-a" });
    const el = render({});
    const marked = () => [...el.querySelectorAll(".notif-item.unread .notif-title")].map((node) => node.textContent);

    act(() => bell(el).click());
    expect(marked()).toEqual(["fresh two", "fresh one"]);
    // 읽음 처리(배지·Dock 수)는 지금처럼 여는 순간이다.
    expect(selectUnreadCount(useNotificationStore.getState().items)).toBe(0);
    expect(el.querySelector(".notif-count")).toBeNull();

    // 닫았다 다시 열면 이미 본 것이다. 메뉴처럼 스토어로 열어도 같다.
    act(() => bell(el).click());
    act(() => useNotificationStore.getState().setPanelOpen(true));
    expect(marked()).toEqual([]);
  });

  it("두 줄을 넘어 잘린 알림 제목도 마우스를 올리면 전부 읽힌다", () => {
    // 제목은 두 줄에서 잘리는데(workbench.css) 툴팁도, 펼친 상세 내용에도 제목 전체가 없었다.
    const title = "Import the CSV files from the shared drive, reconcile them with the ledger and report every mismatch";
    useNotificationStore.setState({ items: [{ ...notice, id: "long-title", title }], panelOpen: true });
    const el = render({});
    expect(el.querySelector(".notif-title")?.getAttribute("title")).toBe(title);
  });

  it("벨은 마우스로 눌러도 초점을 가져가지 않는다 — 입력하던 곳이 패널을 열고 닫은 뒤에도 초점을 지킨다", () => {
    const typing = document.createElement("textarea");
    document.body.appendChild(typing);
    typing.focus();
    const el = render({});
    const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    act(() => { bell(el).dispatchEvent(press); });
    expect(press.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(typing);
    // 열기 → 다시 눌러 닫기: 초점은 처음부터 끝까지 그 입력 칸에 있다.
    act(() => bell(el).click());
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    act(() => bell(el).click());
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(document.activeElement).toBe(typing);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    typing.remove();
  });

  it("패널을 열 때는 초점을 옮기지 않는다", () => {
    const el = render({});
    act(() => bell(el).click());
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });

  it("벨을 다시 눌러 닫았는데 초점이 어디에도 없으면 보고 있는 터미널로 돌려준다", () => {
    const el = render({});
    act(() => bell(el).click());
    act(() => bell(el).click());
    expect(focusPaneTerminal).toHaveBeenCalledTimes(1);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("항목을 골라 패널이 닫히면(눌렀던 단추가 사라지면) 그 터미널로 돌려준다", () => {
    useNotificationStore.setState({ panelOpen: true });
    const el = render({});
    act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(focusPaneTerminal).toHaveBeenCalledWith("a");
  });

  it("다른 입력 칸이 초점을 갖고 있으면 건드리지 않는다", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    useNotificationStore.setState({ panelOpen: true });
    const el = render({});
    input.focus();
    act(() => bell(el).click());
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(document.activeElement).toBe(input);
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    input.remove();
  });

  it("바깥을 누르거나 벨·패널에서 Esc를 누르면 닫는다 — 패널 안을 누르거나 다른 곳(터미널)의 Esc로는 닫지 않는다", () => {
    // 예전에는 벨을 다시 누르거나 항목을 골라야만 닫혀 터미널을 가린 채 남았다.
    const terminal = document.body.appendChild(document.createElement("textarea"));
    const el = render({});
    const open = () => useNotificationStore.getState().panelOpen;
    const press = (target: Element, type: "mousedown" | "keydown", init: KeyboardEventInit = {}) => act(() => {
      target.dispatchEvent(type === "mousedown"
        ? new MouseEvent(type, { bubbles: true, cancelable: true })
        : new KeyboardEvent(type, { bubbles: true, cancelable: true, ...init }));
    });
    act(() => bell(el).click());
    press(el.querySelector(".notif-panel")!, "mousedown");
    expect(open()).toBe(true);
    press(terminal, "keydown", { key: "Escape" });
    expect(open()).toBe(true);
    press(terminal, "mousedown");
    expect(open()).toBe(false);

    act(() => bell(el).click());
    press(bell(el), "keydown", { key: "Escape" });
    expect(open()).toBe(false);
    act(() => bell(el).click());
    press(el.querySelector(".notif-item > button")!, "keydown", { key: "Escape" });
    expect(open()).toBe(false);
    terminal.remove();
  });

  it("키보드로 연 패널: 항목을 고르면(눌렀던 단추가 사라지면) 벨로 돌아온다 — 터미널로 보내면 Tab으로 빠져나올 수 없다", () => {
    const el = render({});
    act(() => bell(el).focus());
    act(() => bell(el).click());
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    const item = el.querySelector<HTMLButtonElement>(".notif-item > button")!;
    act(() => item.focus());
    act(() => item.click());
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(document.activeElement).toBe(bell(el));
    expect(focusPaneTerminal).not.toHaveBeenCalled();
  });
});

describe("NotificationBell 자동 입력 알림", () => {
  const auto = (overrides: Partial<NotificationItem>): NotificationItem => ({
    id: "automation:r1:-:ended:1",
    kind: "automation",
    title: "CSV 가져오기 개선",
    detail: "AI가 목표를 이뤘다고 판단했습니다",
    at: "2026-12-06T23:00:00.000Z",
    sessionId: null,
    acknowledged: false,
    ...overrides,
  });
  const pane = (leafId: string, sessionId: string): PaneMeta => ({
    leafId, viewId: `view-${leafId}`, sessionId, workloadId: `wl-${leafId}`, title: "zsh", cwd: null,
    phase: "live", error: null, usage: null, flowBlocked: false, agent: null,
  } as PaneMeta);
  const openFirst = (el: HTMLElement): void => {
    act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
  };

  it.each([null, "closed"])("열린 패널에 도착한 알림으로 자동 입력 화면에 가면 선택한 항목만 읽음으로 남는다 (세션 %s)", (sessionId) => {
    useWorkbenchStore.setState({ tabs: [], panes: {} });
    const store = useNotificationStore.getState();
    store.push(auto({ id: "earlier", title: "이전 알림" }));
    const el = render({});
    const bell = el.querySelector<HTMLButtonElement>(".notif-bell")!;
    act(() => bell.click());
    act(() => {
      store.push(auto({ id: "other", title: "다른 알림" }));
      store.push(auto({ sessionId }));
    });
    expect(el.querySelector(".notif-count")?.textContent).toBe("2");
    openFirst(el);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    // 다른 화면으로 가며 닫혔다 — 터미널로 초점을 돌려주지 않는다.
    expect(focusPaneTerminal).not.toHaveBeenCalled();
    act(() => useWorkbenchStore.getState().setPage("terminal"));
    expect(el.querySelector(".notif-count")?.textContent).toBe("1");
    act(() => bell.click());
    expect([...el.querySelectorAll(".notif-item.unread .notif-title")].map(node => node.textContent)).toEqual(["다른 알림"]);
    expect(el.querySelector(".notif-count")).toBeNull();
  });

  it("닫힌 터미널의 알림(권한 요청·작업 종료)은 읽음으로 하고 닫혔다고 알린다 — 눌러도 아무 일이 없는 항목이 되지 않게", () => {
    useWorkbenchStore.setState({ tabs: [], panes: {} });
    const gone: NotificationItem = {
      ...notice, id: "perm:old", kind: "intervention", interventionKind: "permission", title: "빌드 권한 요청", workloadId: undefined,
    };
    useNotificationStore.getState().push(gone);
    useNotificationStore.setState({ panelOpen: true });
    const toast = vi.fn();
    const el = render({ toast });
    openFirst(el);
    expect(toast).toHaveBeenCalledWith(t("notifications.paneClosed"));
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
    // 패널은 그대로 열려 있다 — 다른 항목을 고르거나 상세 내용을 읽을 수 있게.
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    expect(focusPaneTerminal).not.toHaveBeenCalled();

    // 세션 없는 알림(저장 실패 등)은 애초에 갈 곳이 없다 — "닫혔다"고 하지 않는다.
    act(() => { useNotificationStore.setState({ items: [{ ...gone, id: "ledger", sessionId: null }] }); });
    openFirst(el);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(false);
  });

  it("대상 터미널이 살아 있는 보류 알림은 그 터미널로 간다", () => {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    useNotificationStore.getState().push(auto({ sessionId: "sess-a", detail: "승인·선택 메뉴가 떠 있습니다" }));
    useNotificationStore.setState({ panelOpen: true });
    const el = render({});
    openFirst(el);
    expect(useWorkbenchStore.getState().page).toBe("terminal");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("a");
    expect(useNotificationStore.getState().panelOpen).toBe(false);
  });

  it("종료된 pane은 알림 이동·초안 복사 후 이동에서 살아 있는 터미널로 취급하지 않는다", async () => {
    useWorkbenchStore.setState({
      page: "automation",
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: { ...pane("a", "sess-a"), phase: "exited" } },
    });
    useNotificationStore.setState({
      items: [auto({ sessionId: "sess-a", draftText: "continue", detail: "continue" })], panelOpen: true,
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const toast = vi.fn();
    const el = render({ toast });

    openFirst(el);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    expect(focusPaneTerminal).not.toHaveBeenCalled();

    act(() => useNotificationStore.setState({ panelOpen: true }));
    await act(async () => buttonByText(el, t("notifications.action.copyDraft"))!.click());
    expect(writeText).toHaveBeenCalledWith("continue");
    expect(toast).toHaveBeenLastCalledWith(t("notifications.draft.copiedClosed"));
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(useNotificationStore.getState().panelOpen).toBe(true);
  });

  it("자동 전환 실패 사유를 읽고 자동 입력 화면에서 원래 터미널로 돌아간다", () => {
    useWorkbenchStore.setState({
      page: "automation", activeTabId: "tab-b", focusedLeafId: "b",
      tabs: [
        { kind: "terminal", id: "tab-a", title: "parser", root: makeLeaf("a", "view-a") },
        { kind: "terminal", id: "tab-b", title: "build", root: makeLeaf("b", "view-b") },
      ],
      panes: { a: pane("a", "sess-a"), b: pane("b", "sess-b") },
    });
    const item = auto({ kind: "handoff", id: "handoff:sess-a:req:failed", sessionId: "sess-a", detail: "target unavailable" });
    useNotificationStore.setState({ items: [item], panelOpen: true });
    const el = render({});
    expect(el.querySelector(".notif-kind")?.textContent).toBe(t("notifications.kind.handoff"));
    act(() => el.querySelector<HTMLButtonElement>(".notif-detail button")!.click());
    expect(el.querySelector(".notif-detail p")?.textContent).toBe(item.detail);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    openFirst(el);
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", activeTabId: "tab-a", focusedLeafId: "a" });
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
    expect(useNotificationStore.getState().panelOpen).toBe(false);
  });

  it("초안은 보낼 글만 복사하고 그 터미널로 데려간다 — 복사하지 못하면 패널을 열어 두고 알린다", async () => {
    useWorkbenchStore.setState({
      page: "automation",
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const draft = auto({
      id: "automation:r1:sess-a:paused:1", sessionId: "sess-a", draftText: "run the tests",
      detail: `${t("automation.reason.cli-draft")}: ${t("automation.draft.enter", { text: "run the tests" })}`,
    });
    useNotificationStore.setState({ items: [draft, auto({ id: "automation:r1:-:ended:2" })], panelOpen: true });
    const writeText = vi.fn(async (_text: string): Promise<void> => { throw new Error("denied"); });
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const toast = vi.fn();
    const el = render({ toast });
    // 초안이 아닌 알림에는 복사 단추가 없다.
    expect(el.querySelectorAll(".notif-action")).toHaveLength(1);
    const copy = () => buttonByText(el, t("notifications.action.copyDraft"))!;

    await act(async () => { copy().focus(); copy().click(); });
    // 알림은 한 일(펼쳐 글을 골라 둠)과 패널 안에서 듣는 복사 키를 그대로 말한다 — 터미널 복사 바인딩(Ctrl+Shift+C)이 아니다.
    expect(toast).toHaveBeenLastCalledWith(t("notifications.draft.copyFailed", { key: "Ctrl+C" }));
    expect(toast.mock.lastCall?.[0]).toContain("Ctrl+C");
    expect(el.querySelector(".notif-detail button")?.getAttribute("aria-expanded")).toBe("true");
    expect(el.querySelector(".notif-detail p")?.textContent).toContain("run the tests");
    // 상세 내용은 "이유: 글 ⏎ (끝에 Enter)"다 — 끌어서 고르지 않아도 ⌘C로 가져가게 글만 골라 둔다.
    expect(document.getSelection()?.toString()).toBe("run the tests");
    expect(document.activeElement).toBe(copy());
    expect(useNotificationStore.getState().panelOpen).toBe(true);
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(false);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    vi.stubGlobal("navigator", { platform: "MacIntel", clipboard: { writeText } });
    await act(async () => copy().click());
    expect(toast.mock.lastCall?.[0]).toContain("⌘C");

    writeText.mockResolvedValue(undefined);
    await act(async () => copy().click());
    expect(writeText).toHaveBeenLastCalledWith("run the tests");
    expect(toast).toHaveBeenLastCalledWith(t("notifications.draft.copied"));
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "terminal", activeTabId: "tab-1", focusedLeafId: "a" });
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
    expect(useNotificationStore.getState().panelOpen).toBe(false);
  });

  it("복사를 기다리는 사이 초안이 새것으로 바뀌면 거절돼도 골라 뒀다고 하지 않는다 — 초안이 바뀌었다고 알린다", async () => {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const draft = (at: number, text: string) => auto({
      id: `automation:r1:sess-a:paused:${at}`, sessionId: "sess-a", draftText: text,
      detail: `${t("automation.reason.cli-draft")}: ${text}`,
    });
    useNotificationStore.setState({ items: [draft(1, "run the tests")], panelOpen: true });
    let refuse = (_error: Error): void => {};
    const writeText = vi.fn((_text: string) => new Promise<void>((_resolve, reject) => { refuse = reject; }));
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const toast = vi.fn();
    const el = render({ toast });
    document.getSelection()?.removeAllRanges();

    await act(async () => buttonByText(el, t("notifications.action.copyDraft"))!.click());
    act(() => useNotificationStore.setState({ items: [draft(2, "run the linter instead")] }));
    await act(async () => refuse(new Error("denied")));

    expect(document.getSelection()?.toString()).toBe("");
    expect(toast).toHaveBeenLastCalledWith(t("automation.error.rejected.automation_draft_changed"));
    expect(useNotificationStore.getState().items.map((item) => item.draftText)).toEqual(["run the linter instead"]);
  });

  it.each(["패널", "메뉴"])("%s에서 모두 지운 뒤 같은 알림이 다시 오면 이전의 펼침·초안 검토를 이어받지 않는다", async source => {
    const text = "rm -rf build";
    const item = auto({ id: "automation:r1:sess-a:paused:1", sessionId: "sess-a", draftText: text, detail: text });
    const store = useNotificationStore.getState();
    store.push(item);
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = render({});
    act(() => store.setPanelOpen(true));
    const review = () => buttonByText(el, t("notifications.action.reviewDraft"))!;
    await act(async () => review().click());
    expect(buttonByText(el, t("notifications.action.copyReviewedDraft"))).toBeTruthy();
    expect(el.querySelector(".notif-detail p")?.textContent).toBe(text);

    act(() => {
      if (source === "패널") el.querySelector<HTMLButtonElement>(".notif-clear")!.click();
      else store.clear();
      expect(useNotificationStore.getState().items).toHaveLength(0);
      store.push({ ...item });
    });
    expect(el.querySelector(".notif-count")?.textContent).toBe("1");
    expect(el.querySelector(".notif-detail p")).toBeNull();
    expect(review()).toBeTruthy();
    act(() => store.acknowledge(item.id));
    expect(el.querySelector(".notif-item.unread")).toBeNull();
    await act(async () => review().click());
    expect(writeText).not.toHaveBeenCalled();
    expect(el.querySelector(".notif-detail p")?.textContent).toBe(text);
  });

  it("위험한 자동 입력 초안은 전체 내용을 검토한 뒤 두 번째 클릭에서만 복사한다", async () => {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const text = "rm -rf build";
    useNotificationStore.setState({
      items: [auto({
        id: "automation:r1:sess-a:paused:1", sessionId: "sess-a", draftText: text,
        detail: `${t("automation.reason.cli-draft")}: ${t("automation.draft.enter", { text })}`,
      })],
      panelOpen: true,
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const toast = vi.fn();
    const el = render({ toast });

    await act(async () => buttonByText(el, t("notifications.action.reviewDraft"))!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(el.querySelector(".notif-detail p")?.textContent).toContain(text);
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(false);
    expect(useNotificationStore.getState().panelOpen).toBe(true);

    await act(async () => buttonByText(el, t("notifications.action.copyReviewedDraft"))!.click());
    expect(writeText).toHaveBeenCalledWith(text);
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
  });

  it("검토 단추를 더블클릭해도 두 번째 클릭은 복사하지 않는다 — 위험 안내를 본 뒤 다시 눌러야 한다", async () => {
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const text = "git push --force origin main";
    useNotificationStore.setState({
      items: [auto({ id: "automation:r1:sess-a:paused:1", sessionId: "sess-a", draftText: text, detail: text })],
      panelOpen: true,
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = render({ toast: vi.fn() });
    // 브라우저의 더블클릭: 같은 단추에 detail 1, 2인 click이 잇따른다 — 그 사이 단추 글이 "복사"로 바뀐다.
    const click = (button: HTMLElement, detail: number) =>
      button.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail }));

    await act(async () => click(buttonByText(el, t("notifications.action.reviewDraft"))!, 1));
    await act(async () => click(buttonByText(el, t("notifications.action.copyReviewedDraft"))!, 2));
    expect(writeText).not.toHaveBeenCalled();
    expect(el.querySelector('[role="note"]')?.textContent).toBe(t("notifications.draft.riskWarning"));
    expect(useNotificationStore.getState().panelOpen).toBe(true);

    await act(async () => click(buttonByText(el, t("notifications.action.copyReviewedDraft"))!, 1));
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("열린 패널에 초안이 추가되면 다음 틱에 새 출력을 반영한다", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);
    useNotificationStore.setState({ panelOpen: true, items: [] });
    const el = render({});
    act(() => {
      useNotificationStore.getState().push(auto({
        id: "draft", sessionId: "sess-a", at: new Date().toISOString(), draftText: "continue",
      }));
    });
    expect(el.textContent).not.toContain(t("automation.draft.stale"));
    vi.setSystemTime(2000);
    recordSessionOutput("sess-a");
    act(() => { vi.advanceTimersByTime(5000); });
    expect(el.textContent).toContain(t("automation.draft.stale"));
  });

  it("위험한 초안을 검토한 뒤 새 출력이 오면 오래된 초안을 다시 검토한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000);
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const text = "rm -rf build";
    useNotificationStore.setState({ items: [auto({
      id: "draft", sessionId: "sess-a", at: new Date(1_000).toISOString(), draftText: text, detail: text,
    })], panelOpen: true });
    const writeText = vi.fn(async () => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = render({ toast: vi.fn() });
    await act(async () => buttonByText(el, t("notifications.action.reviewDraft"))!.click());

    vi.setSystemTime(2_000);
    recordSessionOutput("sess-a");
    // 화면이 다시 그려지기 전 눌러도 클릭 시점에 최신 출력을 확인한다.
    await act(async () => buttonByText(el, t("notifications.action.copyReviewedDraft"))!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(buttonByText(el, t("automation.draft.copyStale"))).toBeTruthy();
    // 이미 오래된 초안을 검토한 뒤 같은 밀리초에 또 출력되어도 다시 검토한다.
    recordSessionOutput("sess-a");
    await act(async () => buttonByText(el, t("automation.draft.copyStale"))!.click());
    expect(writeText).not.toHaveBeenCalled();
    await act(async () => buttonByText(el, t("automation.draft.copyStale"))!.click());
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("새 출력 이후의 초안은 오래됨을 알리고 재생성 또는 검토 후 복사를 고르게 한다", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    recordSessionOutput("sess-a");
    const staleRule = {
      rule_id: "r-1", status: "active",
      spec: { writer: { goal: "최신 상태로 마무리" } },
      // 데몬도 초안 뒤의 변화를 봤다 — 재생성은 데몬이 받아 줄 때만 나온다.
      targets: [{ session_id: "sess-a", phase: "paused", reason_code: "cli-draft", fires: 1, draft_stale: true }],
    } as AutomationRule;
    useAutomationStore.setState({ rules: [staleRule] });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const text = "이전 맥락의 지시";
    useNotificationStore.setState({
      items: [auto({
        id: "automation:r1:sess-a:paused:1", automationRuleId: "r-1", sessionId: "sess-a",
        at: new Date(1_000).toISOString(), draftText: text, detail: text,
      })],
      panelOpen: true,
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    const regenerateAutomationDraft = vi.fn(async (_ruleId: string, _sessionId: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = render({ toast: vi.fn(), regenerateAutomationDraft });
    expect(el.textContent).toContain(t("automation.draft.stale"));

    await act(async () => buttonByText(el, t("automation.draft.regenerate"))!.click());
    expect(regenerateAutomationDraft).toHaveBeenCalledWith("r-1", "sess-a");

    await act(async () => buttonByText(el, t("automation.draft.reviewStale"))!.click());
    expect(writeText).not.toHaveBeenCalled();
    expect(el.querySelector(".notif-detail p")?.textContent).toContain(text);
    await act(async () => buttonByText(el, t("automation.draft.copyStale"))!.click());
    expect(writeText).toHaveBeenCalledWith(text);
  });

  it("데몬이 초안을 아직 최신으로 보면 이 창의 출력만으로는 재생성을 띄우지 않는다 — 누를 때마다 거절됐다", async () => {
    // 데몬은 보이는 출력만 변화로 센다(창 크기를 바꾼 직후의 다시 그리기는 뺀다). 이 창은 출력이 오기만 하면 센다.
    vi.useFakeTimers();
    vi.setSystemTime(2_000);
    recordSessionOutput("sess-a");
    const currentRule = {
      rule_id: "r-1", status: "active", spec: { writer: { goal: "최신 상태로 마무리" } },
      targets: [{ session_id: "sess-a", phase: "paused", reason_code: "cli-draft", fires: 1 }],
    } as AutomationRule;
    useAutomationStore.setState({ rules: [currentRule] });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    const text = "이전 맥락의 지시";
    useNotificationStore.setState({
      items: [auto({
        id: "automation:r1:sess-a:paused:1", automationRuleId: "r-1", sessionId: "sess-a",
        at: new Date(1_000).toISOString(), draftText: text, detail: text,
      })],
      panelOpen: true,
    });
    const writeText = vi.fn(async (_text: string): Promise<void> => undefined);
    vi.stubGlobal("navigator", { clipboard: { writeText } });
    const el = render({ toast: vi.fn(), regenerateAutomationDraft: vi.fn() });
    // 오래됐을 수 있다는 안내와 검토 후 복사는 그대로 — 재생성만 데몬이 받아 줄 때 띄운다.
    expect(el.textContent).toContain(t("automation.draft.stale"));
    expect(buttonByText(el, t("automation.draft.regenerate"))).toBeFalsy();
    expect(buttonByText(el, t("automation.draft.reviewStale"))).toBeTruthy();

    // 데몬도 변화를 보면(다음 조회) 재생성이 나온다.
    act(() => useAutomationStore.setState({
      rules: [{ ...currentRule, targets: [{ ...currentRule.targets[0], draft_stale: true }] }],
    }));
    expect(buttonByText(el, t("automation.draft.regenerate"))).toBeTruthy();
  });

  it("재생성 거절은 데몬 원문 대신 자동 입력 화면과 같은 문구로 알린다", async () => {
    const staleRule = {
      rule_id: "r-1", status: "active", spec: { writer: { goal: "최신 상태로 마무리" } },
      targets: [{ session_id: "sess-a", phase: "paused", reason_code: "cli-draft", fires: 1, draft_stale: true }],
    } as AutomationRule;
    useAutomationStore.setState({ rules: [staleRule] });
    useWorkbenchStore.setState({
      tabs: [{ kind: "terminal", id: "tab-1", title: "work", root: makeLeaf("a", "view-a") }],
      panes: { a: pane("a", "sess-a") },
    });
    useNotificationStore.setState({
      items: [auto({ id: "automation:r1:sess-a:paused:1", automationRuleId: "r-1", sessionId: "sess-a", draftText: "x", detail: "x" })],
      panelOpen: true,
    });
    // 목록을 다시 읽기 전(최대 5초)에 그 터미널에서 초안을 보냈거나 AI가 새로 쓰기 시작했다 — 데몬의 거절 그대로.
    const regenerateAutomationDraft = vi.fn(async (): Promise<void> => {
      throw new RpcClientError("INVALID_STATE", "the selected draft has already changed", false, { reason_code: "automation_draft_changed" });
    });
    const toast = vi.fn();
    const el = render({ toast, regenerateAutomationDraft });
    await act(async () => buttonByText(el, t("automation.draft.regenerate"))!.click());
    expect(toast).toHaveBeenLastCalledWith(t("automation.error.rejected.automation_draft_changed"));
    expect(t("automation.error.rejected.automation_draft_changed")).not.toBe("automation.error.rejected.automation_draft_changed");

    regenerateAutomationDraft.mockRejectedValueOnce(new RpcClientError("INVALID_STATE", "the selected draft is still current", false, { reason_code: "automation_draft_current" }));
    await act(async () => buttonByText(el, t("automation.draft.regenerate"))!.click());
    expect(toast).toHaveBeenLastCalledWith(t("automation.error.rejected.automation_draft_current"));

    // 풀어 쓸 이유가 없는 실패는 자동 입력 화면처럼 원문을 감싼다.
    regenerateAutomationDraft.mockRejectedValueOnce(new Error("daemon connection closed"));
    await act(async () => buttonByText(el, t("automation.draft.regenerate"))!.click());
    expect(toast).toHaveBeenLastCalledWith(t("automation.error.request", { message: "daemon connection closed" }));
  });
  it("여러 알림의 같은 초안 작업도 규칙과 터미널을 구분해 읽는다", () => {
    const makeRule = (ruleId: string, sessionId: string) => ({
      rule_id: ruleId, status: "active", spec: { writer: { goal: "최신 상태" } },
      targets: [{ session_id: sessionId, phase: "paused", reason_code: "cli-draft", fires: 1, draft_stale: true }],
    } as AutomationRule);
    useAutomationStore.setState({ rules: [makeRule("r-1", "sess-a"), makeRule("r-2", "sess-b")] });
    useWorkbenchStore.setState({
      tabs: [
        { kind: "terminal", id: "first", title: "first", root: makeLeaf("a", "view-a") },
        { kind: "terminal", id: "second", title: "second", root: makeLeaf("b", "view-b") },
      ],
      panes: { a: pane("a", "sess-a"), b: pane("b", "sess-b") },
    });
    const items = [
      auto({ id: "draft-1", automationRuleId: "r-1", sessionId: "sess-a", title: "API 재개", draftText: "continue" }),
      auto({ id: "draft-2", automationRuleId: "r-2", sessionId: "sess-b", title: "Web 재개", draftText: "continue" }),
    ];
    useNotificationStore.setState({ items, panelOpen: true });
    const el = render({ regenerateAutomationDraft: vi.fn() });
    const rows = [...el.querySelectorAll<HTMLElement>(".notif-item")];
    for (const [index, row] of rows.entries()) {
      const terminal = `${index === 0 ? "first" : "second"} · zsh`;
      for (const button of row.querySelectorAll<HTMLButtonElement>(".notif-action")) {
        expect(button.getAttribute("aria-label")).toBe(t("automation.draft.actionFor", {
          action: button.textContent, target: `${items[index].title} · ${terminal}`,
        }));
      }
    }
  });
});

function workload(guard: WorkloadSummary["guard"]): WorkloadSummary {
  return {
    workload_id: "w1", session_id: "s1", mode: "shell", state: "RUNNING", priority: 1, title: "zsh", cwd: "/w",
    program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false,
    cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, guard, guard_warning: null, protected: false,
  };
}

it("작업 탭 한도로 이동하지 못하면 새 알림을 유지하고 재시도 성공 시 읽음 처리한다", () => {
  const previous = useWorkbenchStore.getState();
  const tabs = Array.from({ length: MAX_MISSION_TABS }, (_, i) => ({
    kind: "mission" as const, id: `tab-${i}`, missionId: `m-${i}`, title: `작업 ${i}`,
  }));
  useWorkbenchStore.setState({ tabs, activeTabId: tabs[0].id });
  const el = render({});
  const store = useNotificationStore.getState();
  try {
    act(() => store.setPanelOpen(true));
    act(() => { store.push({
      id: "new-notice", kind: "mission", missionId: "new-mission", missionEvent: "decision",
      title: "새 작업", detail: null, sessionId: null, at: new Date().toISOString(), acknowledged: false,
    }); });
    const select = () => act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
    select();
    expect(useWorkbenchStore.getState().activeTabId).toBe(tabs[0].id);
    expect(useWorkbenchStore.getState().toast).toBe(t("missions.tabLimit", { count: MAX_MISSION_TABS }));
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(false);
    expect(useNotificationStore.getState().panelOpen).toBe(true);

    act(() => useWorkbenchStore.setState({ tabs: tabs.slice(0, -1) }));
    select();
    const state = useWorkbenchStore.getState();
    expect(state.tabs.find(tab => tab.id === state.activeTabId)).toMatchObject({ missionId: "new-mission" });
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
    expect(useNotificationStore.getState().panelOpen).toBe(false);
  } finally {
    act(() => { useWorkbenchStore.setState(previous); resetMissionStoreForTests(); });
  }
});

it.each([
  ["m-fail", "deliveryFailed", "msg-x", "lead", "msg-x"],
  // 카드 정보가 없는 전달 실패 알림은 대화로만 간다.
  ["m-fail-old", "deliveryFailed", undefined, "lead", null],
  ["m-decision", "decision", "msg-x", undefined, undefined],
] as const)("AI 작업 알림(%s, %s)을 누르면 그 작업 탭을 열고, 전달 실패만 대화의 그 카드로 간다", (missionId, missionEvent, messageId, pane, focus) => {
  useNotificationStore.getState().push({
    id: `mission:${missionId}:${missionEvent}:x`, kind: "mission", title: "로그인 기능", detail: null,
    at: "2026-10-14T00:00:00.000Z", sessionId: null, missionId, missionEvent, messageId, acknowledged: false,
  });
  useNotificationStore.setState({ panelOpen: true });
  const el = render({});
  expect(el.querySelector(".notif-kind")?.textContent)
    .toBe(t(missionEvent === "deliveryFailed" ? "missions.delivery.rejected" : "notifications.kind.missionDecision"));
  act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
  const workbench = useWorkbenchStore.getState();
  expect(workbench.tabs.find((tab) => tab.id === workbench.activeTabId)).toMatchObject({ kind: "mission", missionId });
  expect(useMissionUiStore.getState().perMission[missionId]?.rightPane).toBe(pane);
  expect(useMissionUiStore.getState().perMission[missionId]?.focusMessageId).toBe(focus);
  expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
  useMissionUiStore.setState({ perMission: {} });
  resetMissionStoreForTests();
});

it("열린 패널의 항목 사이를 화살표·Home/End로 옮기고, 수정 키가 붙은 화살표는 두고 간다", () => {
  const store = useNotificationStore.getState();
  store.push({ ...notice, id: "guard:w3:10", title: "셋째", detail: "상세" });
  // 초안 복사 단추도 항목 안에 있다 — 항목 단위로 움직여야 한다.
  store.push({
    id: "automation:r1:-:ended:2", kind: "automation", title: "둘째", detail: "상세", draftText: "continue",
    at: "2026-12-06T23:00:00.000Z", sessionId: null, acknowledged: false,
  });
  store.push({ ...notice, id: "guard:w1:10", title: "첫째", detail: "상세" });
  const el = render({});
  const bellButton = el.querySelector<HTMLButtonElement>(".notif-bell")!;
  act(() => bellButton.click());
  const rows = [...el.querySelectorAll<HTMLElement>(".notif-item")];
  const main = rows.map((row) => row.querySelector<HTMLButtonElement>(":scope > button")!);
  expect(rows).toHaveLength(3);
  const key = (target: Element, name: string, init: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init });
    act(() => { target.dispatchEvent(event); });
    return event;
  };
  expect(bellButton.getAttribute("aria-controls")).toBe(el.querySelector(".notif-panel")!.id);
  const last = rows[2].querySelector<HTMLButtonElement>(".notif-detail button")!;
  bellButton.focus();
  expect(key(bellButton, "Tab", { shiftKey: true }).defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(last);
  expect(key(last, "Tab").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(bellButton);
  expect(key(bellButton, "ArrowDown").defaultPrevented).toBe(true);
  expect(document.activeElement).toBe(main[0]);
  key(main[0], "ArrowDown");
  expect(document.activeElement).toBe(main[1]);
  // 같은 항목의 다른 단추(초안 복사·상세)에서도 다음 항목으로 간다.
  const copy = rows[1].querySelector<HTMLButtonElement>(".notif-action")!;
  key(copy, "ArrowDown");
  expect(document.activeElement).toBe(main[2]);
  key(main[2], "ArrowDown");
  expect(document.activeElement).toBe(main[2]);
  key(rows[2].querySelector(".notif-detail button")!, "ArrowUp");
  expect(document.activeElement).toBe(main[1]);
  key(main[1], "Home");
  expect(document.activeElement).toBe(main[0]);
  key(main[0], "End");
  expect(document.activeElement).toBe(main[2]);
  key(main[2], "ArrowUp");
  expect(document.activeElement).toBe(main[1]);
  bellButton.focus();
  key(bellButton, "ArrowUp");
  expect(document.activeElement).toBe(main[2]);
  // Cmd/Ctrl/Shift가 붙은 화살표(창 분할 초점 이동)는 가로채지 않는다.
  for (const init of [{ metaKey: true }, { ctrlKey: true, shiftKey: true }]) {
    expect(key(main[2], "ArrowUp", init).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(main[2]);
  }
  // 닫힌 패널에서는 벨의 화살표가 아무것도 하지 않는다.
  act(() => useNotificationStore.setState({ panelOpen: false }));
  bellButton.focus();
  expect(key(bellButton, "ArrowDown").defaultPrevented).toBe(false);
  expect(document.activeElement).toBe(bellButton);
});

const notice: NotificationItem = {
  id: "guard:w1:10",
  kind: "resource",
  title: "build 일시정지됨",
  detail: "시스템 메모리 부족",
  at: "2026-10-14T00:00:00.000Z",
  sessionId: "s1",
  workloadId: "w1",
  acknowledged: false,
};

/** 패널이 닫힐 때 초점을 돌려주는 호출(보고 있는 pane). */
const focusPaneTerminal = vi.fn();

function render(controller: Partial<SessionController>): HTMLElement {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  act(() => {
    root?.render(
      <ControllerContext.Provider value={{ focusPaneTerminal, ...controller } as SessionController}>
        <NotificationBell />
      </ControllerContext.Provider>,
    );
  });
  return container;
}

const buttonByText = (scope: HTMLElement, text: string): HTMLButtonElement | undefined =>
  [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === text);

it("일반 알림 100개는 같은 날 틱마다 다시 그리지 않고 자정에 시각을 갱신한다", () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
  const at = new Date().toISOString();
  let reads = 0;
  const items = Array.from({ length: 100 }, (_, i) => ({
    ...notice, id: String(i), at, workloadId: undefined,
    get title() { reads++; return notice.title; },
  }));
  useNotificationStore.setState({ panelOpen: true, items });
  const el = render({});
  expect(el.querySelectorAll(".notif-item")).toHaveLength(100);
  const time = el.querySelector(".notif-at")!;
  const before = time.textContent;
  reads = 0;
  for (let i = 0; i < 10; i++) act(() => { vi.advanceTimersByTime(5000); });
  expect(reads).toBe(0);
  act(() => { vi.advanceTimersByTime(10_000); });
  expect(time.textContent).not.toBe(before);
});

it("알림 100개의 상세를 여닫을 때 시각을 다시 읽지 않고 날짜나 언어가 바뀌면 갱신한다", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(2026, 11, 31, 23, 59));
  useI18nStore.setState({ language: "ko" });
  let reads = 0;
  const items = Array.from({ length: 100 }, (_, i) => {
    const at = new Date(2026, 11, 30, 15, i).toISOString();
    return { ...notice, id: String(i), get at() { reads++; return at; } };
  });
  useNotificationStore.setState({ panelOpen: true, items });
  const el = render({});
  const toggle = el.querySelector<HTMLButtonElement>(".notif-detail button")!;
  const time = el.querySelector(".notif-at")!;
  expect(time.textContent).toContain("12월 30일");
  reads = 0;
  const times = Array.from({ length: 9 }, () => {
    const start = performance.now();
    act(() => toggle.click());
    return performance.now() - start;
  });
  console.info(`[notification-detail] median=${times.sort((a, b) => a - b)[4].toFixed(2)}ms reads=${reads}`);
  expect(el.querySelector(".notif-detail p")?.textContent).toBe(notice.detail);
  expect(reads).toBe(0);
  vi.setSystemTime(new Date(2027, 0, 1, 0, 1));
  act(() => toggle.click());
  expect(time.textContent).toContain("2026년");
  act(() => useI18nStore.setState({ language: "en" }));
  expect(time.textContent).toContain("Dec 30, 2026");
  const latest = new Date(2027, 0, 1, 0, 0, 30);
  act(() => { useNotificationStore.getState().push({ ...notice, at: latest.toISOString() }); });
  expect(el.querySelector(".notif-at")?.textContent).toBe(latest.toLocaleTimeString("en"));
});

it("알림의 상세 내용을 제자리에서 읽고 접으며 새 알림이 와도 읽던 항목을 유지한다", () => {
  const item: NotificationItem = {
    ...notice, id: "quota", kind: "intervention", title: "재개 확인", detail: "작업이 대기 중입니다.\n직접 확인해 주세요.",
    notificationType: "quota_auto_resume_stale",
  };
  useNotificationStore.getState().push(item);
  useNotificationStore.setState({ panelOpen: true });
  const focusAgentToResume = vi.fn();
  const el = render({ focusAgentToResume });
  const toggle = buttonByText(el, t("notifications.details"))!;
  expect(toggle.getAttribute("aria-label")).toBe(t("notifications.detailsFor", { title: item.title }));
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(el.querySelector(".notif-detail p")).toBeNull();
  act(() => toggle.click());
  act(() => { useNotificationStore.getState().push({ ...notice, id: "next", detail: null }); });
  expect(el.querySelectorAll(".notif-detail button")).toHaveLength(1);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(el.querySelector(".notif-detail p")?.textContent).toBe(item.detail);
  expect(document.getElementById(toggle.getAttribute("aria-controls")!)).toBe(el.querySelector(".notif-detail p"));
  act(() => toggle.click());
  expect(toggle.hasAttribute("aria-controls")).toBe(false);
  expect(el.querySelector(".notif-detail p")).toBeNull();
  expect(focusAgentToResume).not.toHaveBeenCalled();
  expect(useNotificationStore.getState().panelOpen).toBe(true);
});

describe("NotificationBell 자원 알림", () => {
  it.each(["resource", "workload-finished"] as const)("opens the %s notification's host when another host has the same session ID", (kind) => {
    const pane = (hostId: string): PaneMeta => ({ leafId: hostId, viewId: `view-${hostId}`, hostId, sessionId: "shared", workloadId: `work-${hostId}`, title: hostId, cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false });
    useWorkbenchStore.setState({
      tabs: ["local", "remote"].map((id) => ({ kind: "terminal" as const, id, title: id, root: makeLeaf(id, `view-${id}`, "shared", id) })),
      panes: { local: pane("local"), remote: pane("remote") }, activeTabId: "local", focusedLeafId: "local", page: "terminal",
    });
    useNotificationStore.getState().push({ ...notice, id: "remote-notice", kind, sessionId: "shared", hostId: "remote" });
    useNotificationStore.setState({ panelOpen: true });
    const el = render({ toast: vi.fn() });
    act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
    expect(useWorkbenchStore.getState().activeTabId).toBe("remote");
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("remote");
  });

  it.each(["resource", "workload-finished"] as const)("does not open a different host when the %s notification's pane is missing", (kind) => {
    const local = { leafId: "local", viewId: "view-local", hostId: "local", sessionId: "shared", workloadId: "local-work", title: "local", cwd: "/work", phase: "live", error: null, usage: null, flowBlocked: false } as PaneMeta;
    useWorkbenchStore.setState({ tabs: [{ kind: "terminal", id: "local", title: "local", root: makeLeaf("local", "view-local", "shared", "local") }], panes: { local }, activeTabId: "local", focusedLeafId: "local", page: "terminal" });
    useNotificationStore.getState().push({ ...notice, id: "remote-notice", kind, sessionId: "shared", hostId: "remote" });
    useNotificationStore.setState({ panelOpen: true });
    const toast = vi.fn();
    const el = render({ toast });
    act(() => el.querySelector<HTMLButtonElement>(".notif-item > button")!.click());
    expect(toast).toHaveBeenCalledWith(t("notifications.paneClosed"));
    expect(useWorkbenchStore.getState().focusedLeafId).toBe("local");
    expect(useNotificationStore.getState().panelOpen).toBe(true);
  });

  it("does not offer actions for another host or an ambiguous workload ID", () => {
    const suspended = { kind: "SUSPENDED" as const, since_ms: "10", reason: "host_memory_pressure" as const, manual: false, partial: false };
    const local = workload(suspended);
    const remote = { ...workload(suspended), hostId: "remote" } as unknown as WorkloadSummary;
    useWorkbenchStore.getState().upsertWorkload(local);
    useNotificationStore.getState().push({ ...notice, id: "remote-notice", hostId: "remote" });
    useNotificationStore.setState({ panelOpen: true });
    const controller = { resumeWorkload: vi.fn(async () => undefined), protectWorkload: vi.fn(async () => undefined) };
    const el = render(controller);
    expect(buttonByText(el, t("notifications.resource.resume"))).toBeUndefined();
    act(() => useWorkbenchStore.getState().upsertWorkload(remote));
    expect(buttonByText(el, t("notifications.resource.resume"))).toBeUndefined();
    act(() => {
      useWorkbenchStore.setState({ workloads: [], workloadById: new Map(), workloadBySession: new Map() });
      useWorkbenchStore.getState().upsertWorkload(remote);
    });
    const resume = buttonByText(el, t("notifications.resource.resume"));
    expect(resume).toBeDefined();
    act(() => resume!.click());
    expect(controller.resumeWorkload).toHaveBeenCalledWith("w1");
  });

  it("정지된 작업이면 재개·보호를 그 자리에서 고르고, 고르면 읽음으로 한다", () => {
    useWorkbenchStore.getState().upsertWorkload(
      workload({ kind: "SUSPENDED", since_ms: "10", reason: "host_memory_pressure", manual: false, partial: false }),
    );
    useNotificationStore.getState().push(notice);
    useNotificationStore.setState({ panelOpen: true });
    const controller = { resumeWorkload: vi.fn(async () => undefined), protectWorkload: vi.fn(async () => undefined) };
    const el = render(controller);

    expect(el.textContent).toContain(t("notifications.kind.autoSuspended"));
    const resume = buttonByText(el, t("notifications.resource.resume"));
    const protect = buttonByText(el, t("notifications.resource.protect"));
    expect(resume).toBeDefined();
    expect(protect?.title).toBe(t("notifications.resource.protectTitle"));

    act(() => protect!.click());
    expect(controller.protectWorkload).toHaveBeenCalledWith("w1");
    act(() => resume!.click());
    expect(controller.resumeWorkload).toHaveBeenCalledWith("w1");
    expect(useNotificationStore.getState().items[0].acknowledged).toBe(true);
  });

  it("이미 풀린 작업이면 버튼을 보이지 않는다", () => {
    useWorkbenchStore.getState().upsertWorkload(workload({ kind: "NONE" }));
    useNotificationStore.getState().push(notice);
    useNotificationStore.setState({ panelOpen: true });
    const el = render({ resumeWorkload: vi.fn(), protectWorkload: vi.fn() });
    expect(el.textContent).toContain(notice.title);
    expect(buttonByText(el, t("notifications.resource.resume"))).toBeUndefined();
  });

  it("종류별 라벨 키", () => {
    expect(notificationKindKey(notice)).toBe("notifications.kind.autoSuspended");
    expect(notificationKindKey({ ...notice, kind: "workload-finished" })).toBe("notifications.kind.finished");
    expect(notificationKindKey({ ...notice, kind: "intervention", interventionKind: "permission" })).toBe(
      "notifications.kind.permission",
    );
  });
});
