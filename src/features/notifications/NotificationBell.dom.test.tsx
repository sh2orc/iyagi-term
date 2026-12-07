/**
 * 알림 패널(happy-dom): 자원 가드가 스스로 일시정지한 작업은 그 자리에서 "재개"·"보호"를
 * 고르고(고르면 읽음), 이미 풀린 작업에는 버튼을 보이지 않는다. 자동 입력 알림은 갈
 * 터미널이 있으면 그 터미널로, 없으면 자동 입력 화면으로 간다. 패널이 닫혀 초점이
 * 사라지면 보고 있는 터미널로 돌려주고, 벨은 마우스로 눌러도 초점을 가져가지 않는다.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { t } from "../../i18n";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import type { WorkloadSummary } from "../../generated/WorkloadSummary";
import { useWorkbenchStore, type PaneMeta } from "../../store/workbenchStore";
import { makeLeaf } from "../terminal/splitTree";
import { NotificationBell, notificationKindKey } from "./NotificationBell";
import { useNotificationStore, type NotificationItem } from "./notificationStore";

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
  focusPaneTerminal.mockReset();
  vi.unstubAllGlobals();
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

  it("갈 터미널이 없는 알림(규칙 끝·닫힌 터미널)은 자동 입력 화면으로 간다", () => {
    useWorkbenchStore.setState({ tabs: [], panes: {} });
    useNotificationStore.getState().push(auto({}));
    useNotificationStore.setState({ panelOpen: true });
    const el = render({});
    openFirst(el);
    expect(useWorkbenchStore.getState().page).toBe("automation");
    expect(useNotificationStore.getState().panelOpen).toBe(false);
    // 다른 화면으로 가며 닫혔다 — 터미널로 초점을 돌려주지 않는다.
    expect(focusPaneTerminal).not.toHaveBeenCalled();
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
});

function workload(guard: WorkloadSummary["guard"]): WorkloadSummary {
  return {
    workload_id: "w1", session_id: "s1", mode: "shell", state: "RUNNING", priority: 1, title: "zsh", cwd: "/w",
    program: "/bin/zsh", reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", root_exited: false,
    cancel_requested: false, connection: "attached", relief: { kind: "NONE" }, guard, guard_warning: null, protected: false,
  };
}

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

it("알림의 상세 내용을 제자리에서 읽고 접으며 새 알림이 와도 읽던 항목을 유지한다", () => {
  const item: NotificationItem = {
    ...notice, id: "quota", kind: "intervention", title: "재개 확인", detail: "작업이 대기 중입니다.\n직접 확인해 주세요.",
    notificationType: "quota_auto_resume_stale",
  };
  useNotificationStore.getState().push(item);
  useNotificationStore.setState({ panelOpen: true });
  const resumeAgentInPane = vi.fn();
  const el = render({ resumeAgentInPane });
  const toggle = buttonByText(el, t("notifications.details"))!;
  expect(toggle.getAttribute("aria-label")).toBe(t("notifications.detailsFor", { title: item.title }));
  expect(toggle.getAttribute("aria-expanded")).toBe("false");
  expect(el.querySelector(".notif-detail p")).toBeNull();
  act(() => toggle.click());
  act(() => { useNotificationStore.getState().push({ ...notice, id: "next", detail: null }); });
  expect(el.querySelectorAll(".notif-detail button")).toHaveLength(1);
  expect(toggle.getAttribute("aria-expanded")).toBe("true");
  expect(el.querySelector(".notif-detail p")?.textContent).toBe(item.detail);
  act(() => toggle.click());
  expect(el.querySelector(".notif-detail p")).toBeNull();
  expect(resumeAgentInPane).not.toHaveBeenCalled();
  expect(useNotificationStore.getState().panelOpen).toBe(true);
});

describe("NotificationBell 자원 알림", () => {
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
