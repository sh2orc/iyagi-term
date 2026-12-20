/**
 * AI 작업 목록(modal kind "mission-list"): 그룹·검색·탭 열기(이미 열린 탭은 이동)·
 * 탭 상한 안내(대화상자 안)·빈 상태·보관 해제·작업 공간 사용량과 정리(계약 D).
 */

import { act, Profiler, StrictMode } from "react";
import * as jsxRuntime from "react/jsx-dev-runtime";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RpcClientError, type DaemonClient } from "../daemon/client";
import type { WorkspaceCleanupParams } from "../../generated/WorkspaceCleanupParams";
import type { WorkspaceCleanupResult } from "../../generated/WorkspaceCleanupResult";
import type { WorkspaceUsageParams } from "../../generated/WorkspaceUsageParams";
import type { WorkspaceUsageResult } from "../../generated/WorkspaceUsageResult";
import type { Mission } from "../../generated/Mission";
import type { MissionControlParams } from "../../generated/MissionControlParams";
import type { MissionListParams } from "../../generated/MissionListParams";
import type { MutationResult } from "../../generated/MutationResult";
import { t, useI18nStore } from "../../i18n";
import { keepTabInModal } from "../../app/dialogFocus";
import { ControllerContext } from "../../app/controllerContext";
import type { SessionController } from "../terminal/sessionController";
import { loadedProjectId } from "../../store/workspaceStorage";
import { makeLeaf, split } from "../terminal/splitTree";
import { activitySessionKey, useTerminalActivity } from "../terminal/activity";
import { MAX_MISSION_TABS, useWorkbenchStore, type TabState, type WorkbenchState } from "../../store/workbenchStore";
import { missionListReturn, openFailedMissionFleet, openFleetOffice, openMissionFleet, openMissionList, rememberMissionList, restoreMissionList } from "./entryPoints";
import { OrchestrationBoard } from "./OrchestrationBoard";
import { dismissArchiveUndoToast } from "./ArchiveUndoToast";
import { useMissionUiStore } from "./uiStore";
import { getMissionClient, setMissionClient } from "./clientAccess";
import { newBinding } from "./configuration";
import { publishTransportStatus, resetTransportFeedForTests } from "../daemon/transportFeed";
import { resetMissionConnectionForTests } from "./missionConnection";
import { useFleetPins } from "./useFleetPins";
import { useFleetWindow } from "./useFleetProgress";
import { formatMissionUpdatedAt, MissionList, missionMatchesQuery } from "./MissionList";
import { click, dispatch, fakeDecision, fakeRun, fakeTask, fakeMission, flushAsync, installMockClient, pressKey, renderUi, resetAllMissionState, setValue, uploadMockText } from "./testSupport";
import { listAllMissions, startMissionSync, SUMMARY_REFRESH_DELAY_MS, upsertMissionSummaries, useMissionStore } from "./store";
import * as missionStatus from "./missionStatus";
import * as viewUtils from "./viewUtils";

vi.mock("react/jsx-dev-runtime", async importOriginal => ({ ...await importOriginal<typeof jsxRuntime>() }));

interface FakeListClient {
  lists: { active: Mission[]; archived: Mission[] };
  listCalls: MissionListParams[];
  controlCalls: MissionControlParams[];
}

function installListClient(active: Mission[], archived: Mission[] = [], extra: Record<string, unknown> = {}): FakeListClient {
  const fake: FakeListClient = { lists: { active, archived }, listCalls: [], controlCalls: [] };
  const client = {
    missionList: async (params: MissionListParams) => {
      fake.listCalls.push(params);
      return { items: params.archived ? fake.lists.archived : fake.lists.active, next_cursor: null };
    },
    missionControl: async (params: MissionControlParams): Promise<MutationResult> => {
      fake.controlCalls.push(params);
      const target = fake.lists.archived.find((mission) => mission.id === params.mission_id);
      const revision = String(Number(target?.revision ?? "0") + 1);
      if (target) {
        fake.lists.archived = fake.lists.archived.filter((mission) => mission.id !== target.id);
        fake.lists.active = [...fake.lists.active, { ...target, archived_at: null, revision }];
      }
      return { mission_id: params.mission_id, revision, event_seq: "9", entity_ids: [params.mission_id] };
    },
    ...extra,
  };
  setMissionClient(client as unknown as DaemonClient);
  return fake;
}

function resetWorkbench(patch: Partial<WorkbenchState> = {}): void {
  useWorkbenchStore.setState({
    tabs: [],
    activeTabId: null,
    focusedLeafId: null,
    panes: {},
    modal: { kind: "mission-list" },
    toast: null,
    hiddenMissions: new Set<string>(),
    missionProtocol: 1,
    ...patch,
  } satisfies Partial<WorkbenchState>);
}

function rows(container: HTMLElement): HTMLElement[] {
  return [...container.querySelectorAll<HTMLElement>("[data-testid=mission-list-row]")];
}

function holdFleetButton(button: HTMLButtonElement, input: "Space" | "포인터") {
  if (input === "Space") {
    pressKey(button, " ");
    return () => {
      dispatch(button, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
      click(button);
    };
  }
  dispatch(button, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  return () => {
    dispatch(button, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
    dispatch(button, new MouseEvent("click", { bubbles: true, detail: 1 }));
  };
}

beforeEach(() => {
  resetAllMissionState();
  resetWorkbench();
  // happy-dom의 관찰자는 알리지 않는다. 브라우저처럼 관찰 직후 '보임'을 비동기로 전달해야 카드 출력을 읽는다.
  vi.stubGlobal("IntersectionObserver", class {
    private live = true;
    constructor(private notify: (entries: { isIntersecting: boolean }[]) => void) {}
    observe() { queueMicrotask(() => { if (this.live) this.notify([{ isIntersecting: true }]); }); }
    disconnect() { this.live = false; }
  });
});

afterEach(() => {
  resetWorkbench({ modal: null });
});

describe("통합 관제의 터미널 에이전트", () => {
  const original = useWorkbenchStore.getState();
  const activity = useTerminalActivity.getState();
  beforeEach(() => {
    const pane = (leafId: string) => ({
      leafId, viewId: "view-" + leafId, title: "API", phase: "live" as const, sessionId: "session",
      workloadId: null, cwd: "/project/api", error: null, usage: null, flowBlocked: false,
    });
    const agent = { agent: "codex", model: "gpt-test", pid: 10, detected_at_ms: 1 };
    resetWorkbench({
      activeTabId: "local", focusedLeafId: "a", page: "terminal",
      tabs: [
        { kind: "terminal", id: "local", title: "Project", root: makeLeaf("a", "view-a") },
        { kind: "terminal", id: "work", title: "Project", root: split(makeLeaf("b", "view-b"), "b",
          { id: "c", view_id: "view-c" }, { axis: "row", splitId: "pair" })! },
      ],
      panes: {
        a: { ...pane("a"), agent: { ...agent, session_status: "waiting" } },
        b: { ...pane("b"), sessionId: "shell", title: "Shell" },
        c: { ...pane("c"), hostId: "remote", agent },
      },
    });
    const remote = activitySessionKey("remote", "session");
    useTerminalActivity.setState({ sessions: new Set([remote]), unread: new Set([remote]) });
    installListClient([fakeMission({ title: "Review UI", open_decision_count: 1,
      role_bindings: [{ role: "reviewer", primary_binding_id: "role-review", fallback_binding_ids: [] }] })],
      [], { missionProgress: async () => ({ items: [] }), bindingList: async () => ({ bindings: [] }) });
  });
  afterEach(() => {
    useTerminalActivity.setState(activity);
    useWorkbenchStore.setState({ overviewTargetTabId: original.overviewTargetTabId, page: original.page });
  });

  it("같은 세션 번호의 로컬과 원격을 구분하고 선택한 탭의 분할 창으로 이동한다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const find = (selector: string) => ui.container.querySelector<HTMLElement>(selector)!;
      expect(ui.container.querySelectorAll("[data-agent]")).toHaveLength(2);
      expect(find(".fleet-agent-others").textContent).toContain("Shell");
      expect(find("[data-agent=a]").dataset.activity).toBe("waiting");
      expect(find("[data-agent=c]").dataset.activity).toBe("working");
      expect(find("[data-agent=c]").textContent).toContain("gpt-test");
      pressKey(find("[data-agent=a]"), "ArrowRight");
      expect(document.activeElement).toBe(find("[data-agent=c]"));
      click(find("[data-filter=waiting]"));
      expect(find("[data-agent=c]")).toBeNull();
      click(find("[data-filter=unread]"));
      expect(find("[data-agent=a]")).toBeNull();
      click(find("[data-agent=c]"));
      expect(useWorkbenchStore.getState()).toMatchObject({
        modal: null, page: "terminal", activeTabId: "work", focusedLeafId: "c", overviewTargetTabId: "work",
      });
    } finally { ui.unmount(); }
  });

  it("같은 세션 번호의 창 중 활동이나 새 출력이 바뀐 카드만 다시 그리고 검색 중에도 나머지는 재사용한다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    const renderedCards = () => jsx.mock.calls.flatMap(([type, props]) => {
      const id = (props as Record<string, unknown>)?.["data-agent"];
      return type === "button" && id ? [id] : [];
    });
    try {
      await flushAsync();
      const local = activitySessionKey("local", "session");
      const remote = activitySessionKey("remote", "session");
      const a = ui.container.querySelector<HTMLButtonElement>("[data-agent=a]")!;
      const c = ui.container.querySelector<HTMLButtonElement>("[data-agent=c]")!;
      a.focus();
      jsx.mockClear();
      // The local agent reports its own status. Activity from a plain shell is irrelevant too.
      act(() => useTerminalActivity.setState({
        sessions: new Set([remote, local, "shell"]), unread: new Set([remote, "shell"]),
      }));
      expect(jsx.mock.calls.some(([, props]) => (props as Record<string, unknown>)?.className === "fleet-agent-grid")).toBe(false);
      expect(a.dataset.activity).toBe("waiting");
      jsx.mockClear();
      act(() => useTerminalActivity.setState({ sessions: new Set([local]) }));
      expect(renderedCards()).toEqual(["c"]);
      expect(c.dataset.activity).toBe("idle");
      expect(ui.container.querySelector("[data-filter=working] b")?.textContent).toBe("0");
      expect(document.activeElement).toBe(a);
      jsx.mockClear();
      act(() => useTerminalActivity.setState({ unread: new Set([remote, local]) }));
      expect(renderedCards()).toEqual(["a"]);
      expect(a.querySelector("small")?.textContent).toBe(t("missions.agents.unread"));
      expect(ui.container.querySelector("[data-filter=unread] b")?.textContent).toBe("2");
      jsx.mockClear();
      setValue(ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!, "remote");
      expect(ui.container.querySelector("[data-agent=a]")).toBeNull();
      expect(ui.container.querySelector("[data-agent=c]")).toBe(c);
      expect(renderedCards()).toEqual([]);
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, terminalTitle: "New title" },
      } })));
      expect(renderedCards()).toEqual(["c"]);
      expect(c.textContent).toContain("New title");
    } finally { jsx.mockRestore(); ui.unmount(); }
  });

  it("개인 대화 중 다른 터미널의 출력은 대화를 다시 그리지 않고 목록으로 돌아올 때 최신 상태를 표시한다", async () => {
    openMissionFleet();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-talk-agent=a]"));
      const input = ui.container.querySelector("textarea")!;
      setValue(input, "Local draft");
      const option = (id: string) => ui.container.querySelector(`.fleet-agent-filters option[value="${id}"]`);
      expect(option("a")?.textContent).not.toContain(t("missions.agents.unread"));
      expect(option("c")?.textContent).toContain(t("missions.agents.unread"));
      jsx.mockClear();
      act(() => useTerminalActivity.setState({ sessions: new Set(), unread: new Set() }));
      expect(option("c")?.textContent).not.toContain(t("missions.agents.unread"));
      expect(jsx.mock.calls.some(([, props]) => (props as Record<string, unknown>)?.className === "fleet-talk")).toBe(false);
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("Local draft");
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const remote = ui.container.querySelector<HTMLButtonElement>("[data-agent=c]")!;
      expect(remote.dataset.activity).toBe("idle");
      expect(remote.querySelector("small")).toBeNull();
      expect(ui.container.querySelector("[data-filter=unread] b")?.textContent).toBe("0");
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { jsx.mockRestore(); ui.unmount(); }
  });

  it("그룹 대화의 응답 대기는 출력 중단과 읽음 여부를 구분하고 검색어와 작성 중인 초안을 유지한다", async () => {
    openMissionFleet();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const [a, c] = ui.container.querySelectorAll<HTMLInputElement>(".fleet-talk-grid input");
      click(c);
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Keep this draft");
      const waiting = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-waiting")!;
      const unread = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-unread")!;
      const label = t("missions.talk.waiting");
      expect(waiting.textContent).toBe(label + " (1)");
      expect(a.closest("article")!.querySelector("[data-activity=waiting]")?.textContent).toBe(label);
      click(waiting);
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
      const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
      expect(document.activeElement).toBe(search);
      expect(result.textContent).toContain("1 / 1 · #01");
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(a.closest("article")!.querySelector("pre"));
      search.focus();
      setValue(search, "#3");
      act(() => useTerminalActivity.setState({ sessions: new Set() }));
      expect(result.textContent).toBe(t("missions.talk.noWaiting"));
      expect(waiting.textContent).toBe(label + " (0)");
      click(unread);
      expect(search.value).toBe("#3");
      expect(waiting.getAttribute("aria-pressed")).toBe("false");
      expect(result.textContent).toContain("1 / 1 · #03");
      click(waiting);
      expect(unread.getAttribute("aria-pressed")).toBe("false");
      editor.focus();
      act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "waiting"));
      expect(document.activeElement).toBe(editor);
      expect(result.textContent).toContain("1 / 1 · #03");
      expect(ui.container.querySelector('.fleet-agent-filters option[value="c"]')?.textContent).toContain(label);
      search.focus();
      setValue(search, "");
      pressKey(search, "ArrowDown");
      pressKey(search, "Enter");
      const remote = c.closest("article")!;
      expect(document.activeElement).toBe(remote.querySelector("pre"));
      click(remote.querySelector(".fleet-talk-read button"));
      expect(unread.textContent).toBe(t("missions.agents.unread") + " (0)");
      expect(waiting.textContent).toBe(label + " (2)");
      expect(result.textContent).toContain("2 / 2 · #03");
      expect(document.activeElement).toBe(remote.querySelector("pre"));
      act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "working"));
      expect(result.textContent).toContain("1 / 1 · #01");
      expect(document.activeElement).toBe(remote.querySelector("pre"));
      search.focus();
      pressKey(search, "Escape");
      expect(document.activeElement).toBe(waiting);
      expect(a.checked).toBe(false);
      expect(c.checked).toBe(true);
      expect(editor.value).toBe("Keep this draft");
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["편집", "전송 실패"])("그룹과 개인 대화의 인용 취소를 분리하고 %s 후에는 이전 인용을 되살리지 않는다", async action => {
    openMissionFleet();
    const sendDraft = vi.fn(async () => { throw new Error(t("summary.sendUnknown")); });
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      const editor = () => ui.container.querySelector<HTMLTextAreaElement>(".fleet-talk-send textarea")!;
      const quote = () => click(ui.container.querySelector(".fleet-talk-grid footer button:last-child"));
      const undo = () => ui.container.querySelector(".fleet-talk-draft-tools button");
      const original = "한".repeat(1365);
      click(ui.container.querySelector(".fleet-talk-grid input"));
      setValue(editor(), original);
      editor().focus();
      editor().setSelectionRange(3, 9, "backward");
      quote();
      const quoted = editor().value;
      expect(editor().getAttribute("aria-invalid")).toBe("true");

      setValue(selector, "c");
      expect(undo()).toBeNull();
      setValue(editor(), "Private draft");
      quote();
      const privateQuote = editor().value;
      expect(privateQuote).toContain("view-c");

      setValue(selector, "*");
      expect(editor().value).toBe(quoted);
      expect(undo()?.textContent).toBe(t("missions.talk.undoQuote"));
      click(undo());
      expect(editor().value).toBe(original);
      expect(editor().hasAttribute("aria-invalid")).toBe(false);
      expect(document.activeElement).toBe(editor());
      expect([editor().selectionStart, editor().selectionEnd, editor().selectionDirection]).toEqual([3, 9, "backward"]);
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();

      setValue(selector, "c");
      expect(editor().value).toBe(privateQuote);
      expect(undo()).not.toBeNull();
      expect(sendDraft).not.toHaveBeenCalled();
      if (action === "편집") {
        setValue(editor(), "Edited privately");
        setValue(editor(), privateQuote);
      } else {
        pressKey(editor(), "Enter", { ctrlKey: true });
        await flushAsync();
        expect(selector.querySelector('option[value="c"]')?.textContent).toContain(t("missions.talk.check"));
      }
      setValue(selector, "*");
      expect(undo()).toBeNull();
      setValue(selector, "c");
      expect(editor().value).toBe(privateQuote);
      expect(undo()).toBeNull();
      expect(sendDraft).toHaveBeenCalledTimes(action === "편집" ? 0 : 1);
    } finally { ui.unmount(); }
  });

  it("개인 대화에서 돌아오면 그룹 검색 위치와 필터만 복원하고 현재 대기 상태를 반영한다", async () => {
    act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "waiting"));
    openMissionFleet();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      const search = () => ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input");
      const result = () => ui.container.querySelector(".fleet-talk-find [role=status]")?.textContent;
      click(ui.container.querySelector(".fleet-talk-grid input"));
      setValue(ui.container.querySelector("textarea")!, "Group draft");
      click(ui.container.querySelector(".fleet-talk-waiting"));
      setValue(search()!, "/project/api");
      pressKey(search()!, "ArrowDown");
      expect(result()).toContain("2 / 2 · #03");

      setValue(selector, "a");
      expect(search()).toBeNull();
      selector.focus();
      setValue(selector, "*");
      expect(document.activeElement).toBe(selector);
      expect(search()?.value).toBe("/project/api");
      expect(ui.container.querySelector(".fleet-talk-waiting")?.getAttribute("aria-pressed")).toBe("true");
      expect(result()).toContain("2 / 2 · #03");
      expect(ui.container.querySelector("textarea")?.value).toBe("Group draft");
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();

      setValue(selector, "a");
      act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "working"));
      setValue(selector, "*");
      expect(result()).toContain("1 / 1 · #01");
      search()!.focus();
      pressKey(search()!, "Escape");
      expect(document.activeElement).toBe(ui.container.querySelector(".fleet-talk-find button"));
      setValue(selector, "a");
      setValue(selector, "*");
      expect(search()).toBeNull();
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("대기 중인 AI가 작업을 재개하면 읽는 위치는 유지하고 Esc로 돌아온 검색에서 다음 AI를 안내한다", async () => {
    act(() => useWorkbenchStore.setState(({ panes }) => ({
      panes: { ...panes, b: { ...panes.b, agent: panes.c.agent } },
    })));
    const { paneMcodeActivity } = useWorkbenchStore.getState();
    act(() => {
      paneMcodeActivity("b", "waiting");
      paneMcodeActivity("c", "waiting");
    });
    openMissionFleet();
    const onClose = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={onClose} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const waiting = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-waiting")!;
      click(waiting);
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
      const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
      const [, middle, last] = ui.container.querySelectorAll<HTMLPreElement>(".fleet-talk-grid pre");
      const escape = (element: Element) => {
        const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
        dispatch(element, event);
        return event.defaultPrevented;
      };
      setValue(search, "/project/api");
      pressKey(search, "ArrowDown");
      pressKey(search, "Enter");
      expect(result.textContent).toContain("2 / 3 · #02");
      expect(document.activeElement).toBe(middle);
      act(() => paneMcodeActivity("b", "working"));
      expect(document.activeElement).toBe(middle);
      expect(result.textContent).toContain("2 / 2 · #03");
      pressKey(middle, "Escape", { isComposing: true });
      expect(document.activeElement).toBe(middle);
      expect(escape(middle)).toBe(true);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("/project/api");
      expect(waiting.getAttribute("aria-pressed")).toBe("true");
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(last);
      act(() => paneMcodeActivity("c", "working"));
      expect(result.textContent).toContain("1 / 1 · #01");
      expect(escape(last)).toBe(true);
      expect(escape(search)).toBe(true);
      expect(document.activeElement).toBe(waiting);
      expect(onClose).not.toHaveBeenCalled();
      expect(controller.sendDraft).not.toHaveBeenCalled();
      last.focus();
      expect(escape(last)).toBe(false);
    } finally { ui.unmount(); }
  });

  it("그룹 대화의 새 출력 검색은 호스트별로 갱신되고 고정 화면, 읽음 상태, 수신자와 초안을 유지한다", async () => {
    openMissionFleet();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const [a, c] = ui.container.querySelectorAll<HTMLInputElement>(".fleet-talk-grid input");
      click(a);
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Keep this draft");
      const remote = c.closest("article")!;
      click(remote.querySelector(".fleet-talk-freeze"));
      const filter = ui.container.querySelector<HTMLButtonElement>(".fleet-talk-unread")!;
      expect(filter.textContent).toBe(t("missions.agents.unread") + " (1)");
      click(filter);
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
      const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
      expect(document.activeElement).toBe(search);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(result.textContent).toContain("1 / 1 · #03");
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(remote.querySelector("pre"));
      expect(remote.querySelector("pre")?.dataset.paused).toBe("manual");
      const read = remote.querySelector<HTMLButtonElement>(".fleet-talk-read button")!;
      expect(read.disabled).toBe(true);
      expect(remote.querySelector(".fleet-talk-read small")?.textContent).toBe(t("missions.talk.readLatest"));
      pressKey(remote.querySelector("pre")!, "End");
      expect(read.disabled).toBe(false);
      expect(useTerminalActivity.getState().unread.has(activitySessionKey("remote", "session"))).toBe(true);
      search.focus();
      setValue(search, "#1");
      expect(result.textContent).toBe(t("missions.talk.noUnread"));
      expect(filter.textContent).toBe(t("missions.agents.unread") + " (0)");
      click(filter);
      expect(search.value).toBe("#1");
      expect(result.textContent).toContain("1 / 1 · #01");
      click(filter);
      editor.focus();
      act(() => useTerminalActivity.setState({ unread: new Set(["shell", activitySessionKey("local", "session")]) }));
      expect(document.activeElement).toBe(editor);
      expect(result.textContent).toContain("1 / 1 · #01");
      search.focus();
      setValue(search, "");
      expect(filter.textContent).toBe(t("missions.agents.unread") + " (1)");
      pressKey(search, "Escape");
      expect(document.activeElement).toBe(filter);
      expect(filter.getAttribute("aria-pressed")).toBe("false");
      expect(a.checked).toBe(true);
      expect(c.checked).toBe(false);
      expect(editor.value).toBe("Keep this draft");
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["Space", "포인터"] as const)("읽음 표시 도중 바뀐 출력은 남기고 다시 확인한 호스트의 세션만 지운다 (%s)", async method => {
    openMissionFleet();
    const local = activitySessionKey("local", "session");
    const remote = activitySessionKey("remote", "session");
    act(() => useTerminalActivity.setState({ unread: new Set([local, remote]) }));
    let seq = "1";
    const controller = {
      agentScreen: (viewId: string) => ({ seq, text: viewId + " " + seq }),
      draftOutputSeq: () => seq, draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const [a, c] = ui.container.querySelectorAll<HTMLInputElement>(".fleet-talk-grid input");
      click(a);
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Keep this draft");
      const card = c.closest("article")!;
      const output = card.querySelector("pre")!;
      const read = card.querySelector<HTMLButtonElement>(".fleet-talk-read button")!;
      const filter = ui.container.querySelector(".fleet-talk-unread")!;
      expect(filter.textContent).toBe(t("missions.agents.unread") + " (2)");
      expect(read.getAttribute("aria-controls")).toBe(output.id);
      read.focus();
      const release = holdFleetButton(read, method);
      seq = "2";
      act(() => { vi.advanceTimersByTime(1000); });
      expect(output.textContent).toBe("view-c 2");
      release();
      expect(useTerminalActivity.getState().unread).toEqual(new Set([local, remote]));
      expect(card.querySelector(".fleet-talk-read small")?.textContent).toBe(t("missions.talk.readChanged"));
      // A newer record can also arrive before the next display tick.
      seq = "3";
      click(read);
      expect(output.textContent).toBe("view-c 3");
      expect(useTerminalActivity.getState().unread.has(remote)).toBe(true);
      read.focus();
      click(read);
      expect(useTerminalActivity.getState().unread).toEqual(new Set([local]));
      expect(filter.textContent).toBe(t("missions.agents.unread") + " (1)");
      expect(document.activeElement).toBe(output);
      expect(read.isConnected).toBe(false);
      expect(a.checked).toBe(true);
      expect(c.checked).toBe(false);
      expect(editor.value).toBe("Keep this draft");
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("AI 검색은 카드 번호와 호스트, 한글 경로를 함께 찾고 상태 필터와 따로 초기화한다", async () => {
    act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
      ...panes, c: { ...panes.c, cwd: "/work/관제/api".normalize("NFD") },
    } })));
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
      const status = ui.container.querySelector(".fleet-agent-search [role=status]")!;
      expect(search.getAttribute("aria-describedby")?.split(" ")).toContain(status.id);
      expect(document.getElementById(search.getAttribute("aria-controls")!)).toBe(ui.container.querySelector(".fleet-agent-grid"));
      search.focus();
      setValue(search, "#3");
      expect(ui.container.querySelector("[data-agent=a]")).toBeNull();
      expect(ui.container.querySelector("[data-agent=c]")).not.toBeNull();
      setValue(search, "  REMOTE   관제  #03  GPT-test ");
      expect(ui.container.querySelector("[data-agent=a]")).toBeNull();
      const result = ui.container.querySelector("[data-agent=c]")!;
      expect(result).not.toBeNull();
      expect(ui.container.querySelector("[data-filter=unread] b")?.textContent).toBe("1");
      expect(ui.container.querySelector("[data-filter=waiting] b")?.textContent).toBe("0");
      expect(status.textContent).toBe(t("missions.agents.searchResults", {
        filter: t("missions.agents.all"), count: 1, total: 2,
      }));
      pressKey(search, "Enter", { isComposing: true });
      pressKey(search, "ArrowDown", { keyCode: 229 });
      expect(document.activeElement).toBe(search);
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(result);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      click(ui.container.querySelector("[data-filter=waiting]"));
      expect(status.textContent).toBe(t("missions.agents.filteredMatches", {
        filter: t("missions.agents.waiting"), count: 1,
      }));
      search.focus();
      pressKey(search, "Escape");
      expect(search.value).toBe("");
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("[data-agent=a]")).not.toBeNull();
      setValue(search, "remote");
      click(ui.container.querySelector(".fleet-agent-search button:not(.link)"));
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(ui.container.querySelectorAll("[data-agent]")).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it("상태 필터가 가린 결과는 검색어를 유지해 다시 보고 실제 무결과에서는 검색어만 지울 수 있다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
      const status = ui.container.querySelector(".fleet-agent-search [role=status]")!;
      const reveal = () => ui.container.querySelector<HTMLButtonElement>("[data-show-matches]");
      click(ui.container.querySelector("[data-filter=waiting]"));
      search.focus();
      setValue(search, "Remote   #03");
      expect(ui.container.querySelector("[data-agent]")).toBeNull();
      expect(reveal()?.textContent).toBe(t("missions.agents.showMatches"));
      expect(reveal()?.getAttribute("aria-controls")).toBe(search.getAttribute("aria-controls"));
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(reveal());
      pressKey(reveal()!, "ArrowUp");
      expect(document.activeElement).toBe(search);
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(reveal());
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      click(reveal());
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("Remote   #03");
      expect(reveal()).toBeNull();
      expect(ui.container.querySelector("[data-filter=all]")?.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("[data-agent=c]")).not.toBeNull();
      expect(ui.container.querySelector("[data-agent=a]")).toBeNull();
      setValue(search, "nonexistent-host");
      click(ui.container.querySelector("[data-filter=waiting]"));
      expect(status.textContent).toBe(t("missions.agents.noMatch"));
      expect(reveal()).toBeNull();
      search.focus();
      pressKey(search, "ArrowDown");
      const clear = ui.container.querySelector<HTMLButtonElement>(".fleet-agent-search button.link")!;
      expect(document.activeElement).toBe(clear);
      pressKey(clear, "Escape");
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("");
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
    } finally { ui.unmount(); }
  });

  it("새 출력으로 검색 결과가 다시 나타나면 사라진 필터 해제 버튼에서만 검색창으로 초점을 복구한다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
      const unread = ui.container.querySelector<HTMLButtonElement>("[data-filter=unread]")!;
      const local = activitySessionKey("local", "session");
      const showOutput = (show: boolean) => act(() => {
        useTerminalActivity.setState({ unread: new Set(show ? [local] : []) });
      });
      click(unread);
      setValue(search, "local");
      search.focus();
      pressKey(search, "Enter", { isComposing: true });
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector("[data-show-matches]"));
      showOutput(true);
      expect(ui.container.querySelector("[data-show-matches]")).toBeNull();
      expect(ui.container.querySelector("[data-agent=a]")).not.toBeNull();
      expect(document.activeElement).toBe(search);
      showOutput(false);
      pressKey(search, "ArrowDown");
      unread.focus();
      showOutput(true);
      expect(document.activeElement).toBe(unread);
      expect(unread.getAttribute("aria-pressed")).toBe("true");
      expect(search.value).toBe("local");
    } finally { ui.unmount(); }
  });

  it("그룹 대화는 셸을 포함한 카드 번호와 전체 경로로 찾고 제목의 번호나 수신자 순서를 쓰지 않는다", async () => {
    act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
      ...panes, c: { ...panes.c, terminalTitle: "Issue #1", cwd: "/work/관제/api".normalize("NFD") },
    } })));
    openMissionFleet();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft: vi.fn(),
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const boxes = ui.container.querySelectorAll<HTMLInputElement>(".fleet-talk-grid input");
      expect(boxes).toHaveLength(2);
      click(boxes[0]);
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Keep this draft");
      click(ui.container.querySelector(".fleet-talk-find button"));
      const search = ui.container.querySelector<HTMLInputElement>(".fleet-talk-find input")!;
      const result = ui.container.querySelector(".fleet-talk-find [role=status]")!;
      setValue(search, "#1");
      expect(result.textContent).toContain("1 / 1 · #01");
      setValue(search, "#2");
      expect(result.textContent).toBe(t("missions.agents.noMatch"));
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(search);
      for (const query of ["#3", "#03", "  REMOTE   /work/관제  #3 "]) {
        setValue(search, query);
        expect(result.textContent).toContain("1 / 1 · #03");
      }
      pressKey(search, "Enter");
      expect(document.activeElement).toBe(boxes[1]);
      expect(boxes[0].checked).toBe(true);
      expect(boxes[1].checked).toBe(false);
      expect(editor.value).toBe("Keep this draft");
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("검색에서 가려진 개인 초안으로 이동해도 검색어가 남고 그룹 대화에는 모든 AI가 표시된다", async () => {
    openMissionFleet();
    const sendDraft = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const toggle = () => ui.container.querySelector(".fleet-agent-filters button");
      const search = () => ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
      click(ui.container.querySelector("[data-talk-agent=c]"));
      setValue(ui.container.querySelector("textarea")!, "Remote draft");
      click(toggle());
      setValue(search(), "local");
      expect(ui.container.querySelector("[data-agent=c]")).toBeNull();
      click(ui.container.querySelector("[data-draft-chat=c]"));
      expect(ui.container.querySelector("textarea")?.value).toBe("Remote draft");
      click(toggle());
      expect(search().value).toBe("local");
      click(toggle());
      expect(ui.container.querySelectorAll(".fleet-talk-grid article")).toHaveLength(2);
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      click(toggle());
      expect(search().value).toBe("local");
      pressKey(search(), "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector("[data-agent=a]"));
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, a: { ...panes.a, phase: "exited" },
      } })));
      expect(document.activeElement).toBe(search());
      expect(ui.container.querySelector("[data-agent]")).toBeNull();
      click(ui.container.querySelector(".fleet-agent-search button.link"));
      expect(ui.container.querySelector("[data-agent=c]")).not.toBeNull();
      expect(ui.container.querySelector("[data-draft-chat=c]")).toBeNull();
      expect(sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("읽기 전용 카드가 섞이거나 열 개수가 바뀌어도 위아래 키로 다음 줄의 가장 가까운 대화 버튼을 찾는다", async () => {
    const ids = ["a", "b", "c", "d", "e"];
    const base = useWorkbenchStore.getState().panes.a;
    resetWorkbench({
      activeTabId: "a", focusedLeafId: "a",
      tabs: ids.map<TabState>(id => ({ kind: "terminal", id, title: id, root: makeLeaf(id, "view-" + id) })),
      panes: Object.fromEntries(ids.map(id => [id, {
        ...base, leafId: id, viewId: "view-" + id, sessionId: id, readOnly: id === "b",
      }])),
    });
    openMissionFleet();
    const controller = { sendDraft: vi.fn() } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      let columns = 2;
      const cards = ui.container.querySelectorAll<HTMLElement>(".fleet-agent-card");
      expect(cards).toHaveLength(5);
      cards.forEach((card, index) => Object.defineProperties(card, {
        offsetTop: { get: () => Math.floor(index / columns) * 300 },
        offsetLeft: { get: () => (index % columns) * 250 },
      }));
      const chat = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-talk-agent="${id}"]`)!;
      const move = (key: string, id: string) => {
        pressKey(document.activeElement!, key);
        expect(document.activeElement).toBe(chat(id));
      };
      expect(chat("b")).toBeNull();
      chat("a").focus();
      move("ArrowDown", "c");
      move("ArrowDown", "e");
      move("ArrowUp", "c");
      move("ArrowRight", "d");
      move("ArrowUp", "a");
      columns = 1;
      move("ArrowDown", "c");
      move("ArrowUp", "a");
      move("End", "e");
      move("ArrowDown", "e");
      columns = 3;
      move("Home", "a");
      move("ArrowRight", "c");
      move("ArrowUp", "c");
      move("ArrowDown", "e");
      move("ArrowLeft", "d");
      move("ArrowDown", "d");
      pressKey(chat("d"), "ArrowUp", { isComposing: true });
      expect(document.activeElement).toBe(chat("d"));
      pressKey(chat("d"), "Home", { keyCode: 229 });
      expect(document.activeElement).toBe(chat("d"));
      pressKey(chat("d"), "ArrowLeft", { ctrlKey: true });
      expect(document.activeElement).toBe(chat("d"));
      const first = ui.container.querySelector<HTMLButtonElement>("[data-agent=a]")!;
      first.focus();
      pressKey(first, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector("[data-agent=d]"));
      expect(controller.sendDraft).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".fleet-talk")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("대화 버튼에 초점을 둔 채 입력 권한을 잃으면 같은 AI의 관찰 버튼으로 이동하고 교체된 AI로는 이동하지 않는다", async () => {
    openMissionFleet();
    const controller = { sendDraft: vi.fn() } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      ui.container.querySelector<HTMLButtonElement>("[data-talk-agent=c]")!.focus();
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, readOnly: true },
      } })));
      expect(ui.container.querySelector("[data-talk-agent=c]")).toBeNull();
      const observe = ui.container.querySelector("[data-agent=c]")!;
      expect(observe.textContent).toContain(t("missions.agents.observe"));
      expect(document.activeElement).toBe(observe);
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, readOnly: false, agent: { ...panes.c.agent!, pid: 77 } },
      } })));
      expect(ui.container.querySelector("[data-agent=c]")).not.toBe(observe);
      expect(document.activeElement).toBe(ui.container.querySelector("[data-filter=all]"));
      expect(controller.sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("카드에서 대화를 열면 해당 분할 창만 선택하고 에이전트가 바뀌면 자동으로 다시 선택하지 않는다", async () => {
    openMissionFleet();
    const sendDraft = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const chat = () => ui.container.querySelector<HTMLButtonElement>("[data-talk-agent=c]");
      const back = () => ui.container.querySelector(".fleet-agent-filters button");
      click(chat());
      expect(ui.container.querySelectorAll(".fleet-talk-grid input:checked")).toHaveLength(1);
      expect(ui.container.querySelector(".fleet-talk-grid article:first-child[data-picked] pre")?.textContent).toBe("view-c");
      const editor = ui.container.querySelector("textarea")!;
      expect(document.activeElement).toBe(editor);
      setValue(editor, "Review the remote change");
      expect(sendDraft).not.toHaveBeenCalled();
      click(back());
      expect(document.activeElement).toBe(chat());
      expect(chat()?.querySelector("[data-chat-status=draft]")).not.toBeNull();
      click(chat());
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      setValue(selector, "a");
      expect(ui.container.querySelector("textarea")?.value).toBe("");
      setValue(ui.container.querySelector("textarea")!, "Local draft");
      setValue(selector, "*");
      expect(selector.querySelector('option[value="a"]')?.textContent).toContain(t("missions.talk.draft"));
      expect(selector.querySelector('option[value="c"]')?.textContent).toContain(t("missions.talk.draft"));
      expect(ui.container.querySelector("textarea")?.value).toBe("");
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      expect(ui.container.querySelectorAll(".fleet-talk-grid article")).toHaveLength(2);
      setValue(ui.container.querySelector("textarea")!, "Group draft");
      expect(selector.querySelector('option[value="*"]')?.textContent).toContain(t("missions.talk.draft"));
      setValue(selector, "c");
      expect(ui.container.querySelector("textarea")?.value).toBe("Review the remote change");
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, agent: { ...panes.c.agent!, pid: 77 } },
      } })));
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      expect(ui.container.querySelector<HTMLButtonElement>(".fleet-talk-send button")?.disabled).toBe(true);
      expect(sendDraft).not.toHaveBeenCalled();
      click(back());
      const prior = ui.container.querySelector<HTMLDetailsElement>(".fleet-chat-previous")!;
      expect(prior.querySelector("summary")?.textContent).toContain(t("missions.talk.previous"));
      prior.open = true;
      expect(prior.querySelector("textarea")?.value).toBe("Review the remote change");
      expect(prior.querySelector("textarea")?.readOnly).toBe(true);
      expect(chat()?.querySelector("[data-chat-status]")).toBeNull();
      click(chat());
      expect(ui.container.querySelector("textarea")?.value).toBe("");
      click(back());
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, ownerViewId: "another-view" },
      } })));
      expect(chat()).toBeNull();
      expect(ui.container.querySelector("[data-agent=c]")?.textContent).toContain(t("missions.agents.observe"));
    } finally { ui.unmount(); }
  });

  it("필터에 가려진 초안을 본문 노출 없이 이어 쓰고 같은 필터와 바로가기로 돌아온다", async () => {
    openMissionFleet();
    const sendDraft = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const back = () => ui.container.querySelector(".fleet-agent-filters button");
      const shortcut = () => ui.container.querySelector<HTMLButtonElement>("[data-draft-chat=c]");
      click(ui.container.querySelector("[data-talk-agent=c]"));
      setValue(ui.container.querySelector("textarea")!, "Private remote draft");
      click(back());
      expect(shortcut()).toBeNull();
      click(ui.container.querySelector("[data-filter=waiting]"));
      expect(ui.container.querySelector("[data-agent=c]")).toBeNull();
      expect(shortcut()?.textContent).toContain(t("missions.talk.resumeDraft"));
      expect(ui.container.textContent).not.toContain("Private remote draft");
      shortcut()!.focus();
      click(shortcut());
      const editor = ui.container.querySelector("textarea")!;
      expect(editor.value).toBe("Private remote draft");
      expect(document.activeElement).toBe(editor);
      expect(editor.selectionStart).toBe(editor.value.length);
      expect(editor.selectionEnd).toBe(editor.value.length);
      expect(shortcut()).toBeNull();
      expect(ui.container.querySelector(".fleet-talk-grid pre")?.textContent).toBe("view-c");
      click(back());
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(shortcut());
      act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "waiting"));
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-talk-agent=c]"));
      act(() => useWorkbenchStore.getState().paneMcodeActivity("c", "working"));
      expect(document.activeElement).toBe(shortcut());
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: { ...panes.c, agent: { ...panes.c.agent!, pid: 77 } },
      } })));
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-filter=waiting]"));
      expect(ui.container.querySelector<HTMLTextAreaElement>(".fleet-chat-previous textarea")?.value).toBe("Private remote draft");
      expect(sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("같은 본문을 쓴 그룹과 개인 대화의 선택 범위를 따로 복원하고 그 위치에 인용한다", async () => {
    openMissionFleet();
    const sendDraft = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      const editor = () => ui.container.querySelector<HTMLTextAreaElement>(".fleet-talk-send textarea")!;
      const selection = () => [editor().selectionStart, editor().selectionEnd, editor().selectionDirection];
      const draft = "Group message";
      click(ui.container.querySelector(".fleet-talk-grid input"));
      setValue(editor(), draft);
      editor().focus();
      editor().setSelectionRange(1, 5, "backward");
      setValue(selector, "c");
      setValue(editor(), draft);
      editor().focus();
      editor().setSelectionRange(0, 0);

      click(ui.container.querySelector('[data-draft-chat="*"]'));
      expect(document.activeElement).toBe(editor());
      expect(selection()).toEqual([1, 5, "backward"]);
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      click(ui.container.querySelector("[data-draft-chat=c]"));
      expect(document.activeElement).toBe(editor());
      expect([editor().selectionStart, editor().selectionEnd]).toEqual([0, 0]);

      selector.focus();
      setValue(selector, "*");
      expect(document.activeElement).toBe(selector);
      expect(selection()).toEqual([1, 5, "backward"]);
      click(ui.container.querySelector(".fleet-talk-grid footer button:last-child"));
      expect(editor().value).toMatch(/^Group .*view-a.* message$/);
      click(ui.container.querySelector(".fleet-talk-draft-tools button"));
      expect(editor().value).toBe(draft);
      expect(selection()).toEqual([1, 5, "backward"]);
      expect(sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("개인과 그룹의 초안을 바로 전환해도 그룹 수신자를 다시 선택하거나 자동 전송하지 않는다", async () => {
    openMissionFleet();
    const sendDraft = vi.fn();
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const editor = () => ui.container.querySelector("textarea")!;
      const toggle = () => ui.container.querySelector(".fleet-agent-filters button");
      const group = () => ui.container.querySelector('[data-draft-chat="*"]');
      const direct = () => ui.container.querySelector("[data-draft-chat=c]");
      click(toggle());
      click(ui.container.querySelector(".fleet-talk-grid input"));
      setValue(editor(), "Group message");
      setValue(ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!, "c");
      expect(group()?.textContent).toContain(t("missions.talk.groupChat"));
      setValue(editor(), "Agent message");
      click(group());
      expect(document.activeElement).toBe(editor());
      expect(editor().value).toBe("Group message");
      expect(editor().selectionStart).toBe(editor().value.length);
      expect(group()).toBeNull();
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      click(direct());
      expect(editor().value).toBe("Agent message");
      setValue(editor(), "   ");
      click(group());
      expect(direct()).toBeNull();
      click(toggle());
      expect(document.activeElement).toBe(toggle());
      expect(group()).toBeNull();
      expect(sendDraft).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["입력 권한 변경", "연결 종료"])("%s 시 전송 확인이 필요한 초안을 읽기 전용으로 보존한다", async mode => {
    openMissionFleet();
    const sendDraft = vi.fn(async () => { throw new Error(t("summary.sendUnknown")); });
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const original = useWorkbenchStore.getState().panes.c;
      click(ui.container.querySelector("[data-talk-agent=c]"));
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Remote only");
      pressKey(editor, "Enter", { ctrlKey: true });
      await flushAsync();
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      setValue(selector, "a");
      expect(selector.querySelector('option[value="c"]')?.textContent).toContain(t("missions.talk.check"));
      expect(ui.container.querySelector("[data-review-chat=c]")).not.toBeNull();
      click(ui.container.querySelector(".fleet-agent-filters button"));
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: {
        ...panes, c: mode === "입력 권한 변경" ? { ...original, ownerViewId: "elsewhere" } : { ...original, phase: "exited" },
      } })));
      const prior = ui.container.querySelector<HTMLDetailsElement>(".fleet-chat-previous")!;
      expect(ui.container.querySelector("[data-review-chat=c]")).toBeNull();
      prior.open = true;
      expect(prior.textContent).toContain(t("summary.sendUnknown"));
      const saved = prior.querySelector("textarea")!;
      expect(saved.readOnly).toBe(true);
      expect(saved.value).toBe("Remote only");
      pressKey(saved, "Enter", { ctrlKey: true });
      const dismiss = prior.querySelector<HTMLButtonElement>(".fleet-delivery-toggle")!;
      dismiss.focus();
      click(dismiss);
      expect(prior.querySelector("summary")?.textContent).toContain(t("missions.talk.draft"));
      expect(prior.textContent).toContain(t("summary.sendUnknown"));
      if (mode === "연결 종료") saved.focus();
      act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, c: original } })));
      expect(ui.container.querySelector(".fleet-chat-previous")).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-talk-agent=c]"));
      expect(ui.container.querySelector("[data-review-chat=c]")).toBeNull();
      click(ui.container.querySelector("[data-talk-agent=c]"));
      expect(ui.container.querySelector("textarea")?.value).toBe("Remote only");
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      click(ui.container.querySelector("[data-receipt=dismissed] .fleet-delivery-toggle"));
      click(ui.container.querySelector(".fleet-agent-filters button"));
      expect(ui.container.querySelector("[data-review-chat=c]")).not.toBeNull();
      expect(sendDraft).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it.each(["결과 확인", "전송 완료", "검색 중"])("연결이 끊긴 대화의 기록이 사라질 때 현재 초점을 보존한다 (%s)", async mode => {
    openMissionFleet();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const sendDraft = vi.fn(async () => {
      await pending;
      if (mode !== "전송 완료") throw new Error(t("summary.sendUnknown"));
    });
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const original = useWorkbenchStore.getState().panes.c;
      click(ui.container.querySelector("[data-talk-agent=c]"));
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Remote only");
      pressKey(editor, "Enter", { ctrlKey: true });
      click(ui.container.querySelector(".fleet-agent-filters button"));
      click(ui.container.querySelector("[data-filter=waiting]"));
      act(() => useWorkbenchStore.setState(({ panes }) => ({
        panes: { ...panes, c: { ...original, phase: "exited" } },
      })));
      const prior = ui.container.querySelector<HTMLDetailsElement>(".fleet-chat-previous")!;
      prior.open = true;
      const saved = prior.querySelector("textarea")!;
      saved.focus();
      expect(document.activeElement).toBe(saved);
      await act(async () => { finish(); await pending; });
      if (mode === "전송 완료") {
        expect(document.activeElement).toBe(ui.container.querySelector("[data-filter=waiting]"));
      } else {
        expect(document.activeElement).toBe(saved);
        const search = ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
        if (mode === "검색 중") search.focus();
        act(() => useWorkbenchStore.setState(({ panes }) => ({ panes: { ...panes, c: original } })));
        const shortcut = ui.container.querySelector("[data-review-chat=c]");
        expect(shortcut).not.toBeNull();
        expect(document.activeElement).toBe(mode === "검색 중" ? search : shortcut);
      }
      expect(ui.container.querySelector(".fleet-chat-previous")).toBeNull();
      expect(ui.container.querySelector(".fleet-talk-send")).toBeNull();
      expect(sendDraft).toHaveBeenCalledTimes(1);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["c", "*"])("필터에 가려진 전송을 열고 돌아오면 완료 시 바로가기에서 필터로 초점이 돌아온다 (%s)", async id => {
    openMissionFleet();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const sendDraft = vi.fn(() => pending);
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const toggle = () => ui.container.querySelector(".fleet-agent-filters button");
      const shortcut = () => ui.container.querySelector<HTMLButtonElement>(`[data-pending-chat="${id}"]`);
      click(ui.container.querySelector("[data-filter=waiting]"));
      click(toggle());
      if (id === "*") click(ui.container.querySelectorAll(".fleet-talk-grid input")[1]);
      else setValue(ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!, id);
      const editor = ui.container.querySelector("textarea")!;
      setValue(editor, "Private request");
      pressKey(editor, "Enter", { ctrlKey: true });
      click(toggle());
      expect(ui.container.querySelector("[data-agent=c]")).toBeNull();
      expect(shortcut()?.textContent).toContain(t("missions.talk.pendingCount", { count: 1 }));
      expect(shortcut()?.textContent).not.toContain("Private request");
      shortcut()!.focus();
      click(shortcut());
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-receipt=pending]"));
      expect(ui.container.querySelector("textarea")?.readOnly).toBe(true);
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      click(toggle());
      expect(document.activeElement).toBe(shortcut());
      await act(async () => { finish(); await pending; });
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-filter=waiting]"));
      expect(ui.container.querySelector("[data-review-chat], [data-draft-chat]")).toBeNull();
      expect(sendDraft).toHaveBeenCalledTimes(1);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["c", "*"])("다른 대화에서 늦게 도착한 전송 오류를 필터 변경 없이 열 수 있다 (%s)", async id => {
    openMissionFleet();
    let finishRemote!: () => void, finishLocal!: () => void;
    const remote = new Promise<void>(resolve => { finishRemote = resolve; });
    const local = new Promise<void>(resolve => { finishLocal = resolve; });
    const sendDraft = vi.fn(async (leafId: string) => {
      if (leafId === "a") return local;
      await remote;
      throw new Error(t("summary.sendUnknown"));
    });
    const controller = {
      agentScreen: (viewId: string) => ({ seq: "1", text: viewId }),
      draftOutputSeq: () => "1", draftInputGuard: () => () => true, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      const toggle = () => ui.container.querySelector(".fleet-agent-filters button");
      const shortcut = () => ui.container.querySelector<HTMLButtonElement>(`[data-review-chat="${id}"]`);
      const editor = () => ui.container.querySelector("textarea")!;
      click(ui.container.querySelector("[data-filter=waiting]"));
      click(toggle());
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      if (id === "*") {
        for (const box of ui.container.querySelectorAll(".fleet-talk-grid input")) click(box);
      } else setValue(selector, id);
      setValue(editor(), "Review");
      pressKey(editor(), "Enter", { ctrlKey: true });
      setValue(selector, "a");
      setValue(editor(), "Local draft");
      expect(shortcut()).toBeNull();
      const sending = ui.container.querySelector<HTMLButtonElement>(`[data-pending-chat="${id}"]`)!;
      expect(sending.textContent).toContain(t("missions.talk.pendingCount", { count: id === "*" ? 2 : 1 }));
      expect(ui.container.querySelector(`[data-draft-chat="${id}"]`)).toBeNull();
      await act(async () => { finishRemote(); await remote; });
      expect(document.activeElement).toBe(editor());
      expect(editor().value).toBe("Local draft");
      expect(shortcut()).toBe(sending);
      expect(shortcut()?.textContent).toContain(t("missions.talk.reviewDelivery", { count: 1 }));
      expect(selector.querySelector(`option[value="${id}"]`)?.textContent).toContain(t("missions.talk.check"));
      if (id === "*") expect(sending.textContent).toContain(t("missions.talk.pendingCount", { count: 1 }));
      else expect(sending.hasAttribute("data-pending-chat")).toBe(false);
      expect(ui.container.querySelector(`[data-draft-chat="${id}"]`)).toBeNull();
      click(toggle());
      expect(ui.container.querySelector("[data-agent=c]")).toBeNull();
      shortcut()!.focus();
      click(shortcut());
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-receipt=check]"));
      expect(editor().value).toBe("Review");
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).toBeNull();
      if (id === "*") expect(ui.container.querySelector("[data-receipt=pending]")).not.toBeNull();
      await act(async () => { finishLocal(); await local; });
      click(toggle());
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(shortcut());
      click(shortcut());
      click(ui.container.querySelector("[data-receipt=check] .fleet-delivery-toggle"));
      click(toggle());
      expect(shortcut()).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector("[data-filter=waiting]"));
      click(ui.container.querySelector("[data-talk-agent=a]"));
      expect(editor().value).toBe("Local draft");
      expect(sendDraft).toHaveBeenCalledTimes(id === "*" ? 2 : 1);
    } finally { finishLocal(); finishRemote(); ui.unmount(); }
  });

  it("한 창이 전송 중이어도 다른 AI와 대화를 이어가고, 한글 조합 중에는 전송하지 않는다", async () => {
    openMissionFleet();
    let finish!: () => void;
    const remote = new Promise<void>(resolve => { finish = resolve; });
    const revisions = new Map<string, number>();
    const sendDraft = vi.fn(async (id: string) => {
      const view = "view-" + id;
      revisions.set(view, (revisions.get(view) ?? 0) + 1);
      if (id === "c") await remote;
    });
    const controller = {
      agentScreen: (id: string) => ({ seq: "2", text: id }), draftOutputSeq: () => "2",
      draftInputGuard: (id: string, add = 0) => {
        const expected = (revisions.get(id) ?? 0) + add;
        return () => (revisions.get(id) ?? 0) === expected;
      }, sendDraft,
    } as unknown as SessionController;
    const ui = renderUi(<ControllerContext.Provider value={controller}>
      <MissionList onClose={vi.fn()} />
    </ControllerContext.Provider>);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-talk-agent=c]"));
      const selector = ui.container.querySelector<HTMLSelectElement>(".fleet-agent-filters select")!;
      const editor = () => ui.container.querySelector("textarea")!;
      setValue(editor(), "원격 검토");
      pressKey(editor(), "Enter", { ctrlKey: true, isComposing: true });
      pressKey(editor(), "Enter", { ctrlKey: true, keyCode: 229 });
      expect(sendDraft).not.toHaveBeenCalled();
      pressKey(editor(), "Enter", { ctrlKey: true });
      expect(editor().readOnly).toBe(true);
      setValue(selector, "a");
      expect(selector.querySelector('option[value="c"]')?.textContent).toContain(t("missions.talk.pending"));
      expect(editor().readOnly).toBe(false);
      setValue(editor(), "로컬 검토");
      pressKey(editor(), "Enter", { ctrlKey: true });
      await flushAsync();
      expect(sendDraft.mock.calls.map(([id]) => id)).toEqual(["c", "a"]);
      expect(ui.container.querySelector(".fleet-talk-grid input:checked")).not.toBeNull();
      setValue(editor(), "다음 요청");
      expect(ui.container.querySelector("[data-pending-chat=c]")).not.toBeNull();
      await act(async () => { finish(); await remote; });
      expect(ui.container.querySelector("[data-pending-chat=c]")).toBeNull();
      expect(document.activeElement).toBe(editor());
      expect(editor().value).toBe("다음 요청");
      expect(selector.querySelector('option[value="c"]')?.textContent).not.toContain(t("missions.talk.pending"));
      expect(selector.querySelector('option[value="a"]')?.textContent).toContain(t("missions.talk.draft"));
      setValue(selector, "c");
      expect(editor().value).toBe("");
      expect(ui.container.querySelector("[data-receipt=sent]")).not.toBeNull();
    } finally { finish(); ui.unmount(); }
  });

  it("모델 변경과 종료를 반영하고 마지막 AI가 사라져도 임의로 화면을 바꾸지 않는다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const { panes } = useWorkbenchStore.getState();
      act(() => useWorkbenchStore.setState({ panes: {
        ...panes, a: { ...panes.a, phase: "exited" },
        c: { ...panes.c, readOnly: true, agent: { ...panes.c.agent!, model: "gpt-next" } },
      } }));
      expect(ui.container.querySelector("[data-agent=a]")).toBeNull();
      const card = ui.container.querySelector("[data-agent=c]")!;
      expect(card.textContent).toContain("gpt-next");
      expect(card.textContent).not.toContain("gpt-test");
      expect(card.textContent).toContain(t("missions.agents.observe"));
      act(() => useWorkbenchStore.setState(s => ({ panes: { ...s.panes, c: { ...s.panes.c, reconnecting: true } } })));
      expect(ui.container.querySelector("[data-agent]")).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.agents.empty"));
      expect(ui.container.textContent).toContain(t("terminal.overlay.reconnecting"));
    } finally { ui.unmount(); }
  });

  it("팀의 조치 건수와 역할을 표시하고 화면을 바꿔도 검색 조건을 유지한다", async () => {
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const teams = () => ui.container.querySelector("[data-testid=fleet-show-missions]");
      const search = () => ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      expect(teams()?.textContent).toContain(t("missions.fleet.attention") + " 1");
      const agentSearch = () => ui.container.querySelector<HTMLInputElement>(".fleet-agent-search input")!;
      setValue(agentSearch(), "local");
      click(ui.container.querySelector("[data-filter=waiting]"));
      click(teams());
      await flushAsync();
      expect(search().value).toBe("");
      expect(ui.container.querySelector('.fleet-card-crew use[href$="glasses"]')).not.toBeNull();
      setValue(search(), "Review");
      click(ui.container.querySelector("[data-testid=fleet-show-agents]"));
      expect(agentSearch().value).toBe("local");
      expect(ui.container.querySelector("[data-filter=waiting]")?.getAttribute("aria-pressed")).toBe("true");
      click(teams());
      expect(search().value).toBe("Review");
    } finally { ui.unmount(); }
  });

  it("실패 작업 바로가기는 에이전트 화면을 거치지 않는다", async () => {
    openFailedMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.querySelector(".fleet-agents")).toBeNull();
      expect(ui.container.querySelector(".mission-list-search")).not.toBeNull();
    } finally { ui.unmount(); }
  });
});

describe("MissionList 그룹과 행", () => {
  it("재접속하면 열린 보관함과 일반 목록을 다시 읽고 같은 연결에서는 반복하지 않는다", async () => {
    const archived = fakeMission({ title: "새 보관", state: "failed", archived_at: "2026-09-13T03:00:00Z" });
    const fake = installListClient([fakeMission({ title: "이전 작업" })]);
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(rows(ui.container)[0].textContent).toContain("이전 작업");
      expect(fake.listCalls.map(call => call.archived)).toEqual([false]);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      fake.lists.active = [fakeMission({ title: "새 작업" })];
      fake.lists.archived = [archived];
      expect(ui.container.textContent).toContain(t("missions.fleet.disconnected"));
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(rows(ui.container)[0].querySelector<HTMLButtonElement>(".mission-list-unarchive")?.disabled).toBe(false);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([fake.lists.active[0].id]);
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, true, false, true]);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("진행 중과 보관됨을 오갈 때 제목 탐색과 목록 이름이 같은 그룹과 검색 건수를 전달한다", async () => {
    const tasks = ["배포", "검토"].map(title => fakeMission({ title }));
    installListClient(tasks, tasks.map(task => fakeMission({
      title: task.title, state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const check = (group: "active" | "archived", count: number) => {
      const section = ui.container.querySelector(`[data-testid=mission-list-group-${group}]`)!;
      const heading = section.querySelector("h3");
      expect(heading).not.toBeNull();
      expect(heading!.closest("[hidden], [aria-hidden=true]")).toBeNull();
      expect(heading!.textContent).toBe(t(`missions.list.group.${group}`) + " " + count);
      const list = section.querySelector('[role="list"]')!;
      expect(document.getElementById(list.getAttribute("aria-labelledby")!)).toBe(heading);
    };
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      check("active", 2);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      check("archived", 2);
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "배포");
      check("archived", 1);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      check("active", 1);
    } finally { ui.unmount(); }
  });

  it.each(["active", "archived"] as const)("%s 그룹에서 동명 작업을 키보드로 탐색할 때 버튼 설명으로 저장소를 구별한다", async group => {
    const archived = group === "archived";
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`,
      state: archived ? "completed" : "running", archived_at: archived ? "2026-09-13T02:00:00Z" : null,
    }));
    installListClient(archived ? [] : missions, archived ? missions : []);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-testid=mission-list-filter-${group}]`));
      await flushAsync();
      const list = ui.container.querySelector(`[data-testid=mission-list-group-${group}] [role="list"]`)!;
      expect(document.getElementById(list.getAttribute("aria-labelledby")!)?.textContent).toBe(t(`missions.list.group.${group}`) + " 2");
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      search.focus();
      const items = list.querySelectorAll<HTMLElement>(".mission-list-row");
      expect(items).toHaveLength(2);
      for (const row of items) {
        pressKey(document.activeElement!, "ArrowDown");
        const open = row.querySelector(".mission-list-open")!;
        expect(document.activeElement).toBe(open);
        const path = `/work/${row.dataset.missionId}/demo`;
        expect(open.getAttribute("aria-description")).toBe(path);
        const action = row.querySelector(archived ? ".mission-list-unarchive" : ".mission-list-toggle")!;
        expect(action.getAttribute("aria-description")).toBe(path);
      }
    } finally { ui.unmount(); }
  });

  it("동명 작업의 저장소 이름까지 같으면 진행 공지에서 전체 경로로 구별한다", async () => {
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`, state: "running",
    }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const live = ui.container.querySelector('[aria-live="polite"]')!;
      for (const row of rows(ui.container)) {
        const button = row.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
        const path = `/work/${row.dataset.missionId}/demo`;
        expect(button.getAttribute("aria-description")).toBe(path);
        click(button);
        expect(live.textContent).toContain(`배포 · ${path} · ${t("missions.control.pausePending")}`);
      }
      expect(live.children).toHaveLength(2);
      await flushAsync();
      expect(live.textContent).toBe("");
    } finally { ui.unmount(); }
  });

  it("요청이 겹쳐도 다른 제목을 다시 읽지 않고 진행 중 경로·제목 변경은 공지에 반영한다", async () => {
    let reads = 0;
    const other = {
      ...fakeMission({ id: "other" }),
      get title() { reads++; return "보고서"; },
    };
    const first = fakeMission({ id: "alpha", title: "배포", repository_path: "/work/alpha/demo" });
    const second = fakeMission({ id: "beta", title: "배포", repository_path: "/work/beta/demo" });
    installListClient([first, second, other]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "배포");
      const live = ui.container.querySelector('.mission-list-result-count[aria-live="polite"]')!;
      const items = rows(ui.container);
      expect(items).toHaveLength(2);
      click(items[0].querySelector(".mission-list-toggle"));
      reads = 0;
      click(items[1].querySelector(".mission-list-toggle"));
      expect(reads).toBe(0);
      expect(live.textContent).toContain(first.repository_path);
      expect(live.textContent).toContain(second.repository_path);

      const moved = { ...second, revision: "6", repository_path: first.repository_path };
      act(() => upsertMissionSummaries([moved]));
      expect(live.textContent).toContain("배포 · /work/alpha/demo · alpha · ");
      expect(live.textContent).toContain("배포 · /work/alpha/demo · beta · ");
      act(() => upsertMissionSummaries([{ ...moved, revision: "7", title: "검토" }]));
      expect(live.textContent).toContain("배포 · demo · ");
      expect(live.textContent).toContain("검토 · demo · ");
      await flushAsync();
      expect(live.textContent).toBe("");
    } finally { ui.unmount(); }
  });

  it("동명 작업의 상태 변경이 모두 실패해도 재시도 버튼 이름으로 저장소 경로를 구별한다", async () => {
    const missions = ["alpha", "beta"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}/demo`, state: "running",
    }));
    installListClient(missions, [], {
      missionControl: vi.fn().mockRejectedValue(new RpcClientError("STORAGE_UNAVAILABLE", "retry")),
    });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const items = rows(ui.container);
      expect(items).toHaveLength(2);
      for (const item of items) {
        click(item.querySelector(".mission-list-toggle"));
        await flushAsync();
      }
      for (const item of items) {
        const retry = item.querySelector<HTMLButtonElement>('button[data-action="retry"]')!;
        expect(retry.getAttribute("aria-label")).toBe(`${retry.textContent} · 배포 · /work/${item.dataset.missionId}/demo`);
      }
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("제목 없는 %s 작업의 상태 전환 버튼도 행에 표시된 기본 제목으로 읽힌다", async state => {
    installListClient([fakeMission({ state, title: "", repository_path: "/work/demo" })]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const toggle = ui.container.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe(t("missions.tabTitle"));
      expect(toggle.getAttribute("aria-label")).toBe(`${toggle.textContent} · ${t("missions.tabTitle")} · demo`);
    } finally { ui.unmount(); }
  });

  it.each([
    ["running", true], ["paused", true], ["running", false], ["paused", false],
  ] as const)("%s 작업의 재시도 버튼이 사라지면 같은 행에서 탐색을 이어간다 (버튼 포커스: %s)", async (state, focused) => {
    const mission = fakeMission({ state });
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockResolvedValue({ mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] });
    installListClient([fakeMission(), mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = ui.container.querySelector(`[data-mission-id="${mission.id}"]`)!;
      click(row.querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      if (focused) retry.focus();
      else row.querySelector<HTMLButtonElement>(".mission-list-open")!.blur();
      click(retry);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(retry.isConnected).toBe(false);
      expect(document.activeElement === row.querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("%s 작업의 재시도 성공으로 정렬 묶음이 바뀌어도 같은 작업에 초점을 복구한다", async state => {
    const mission = fakeMission({ state, updated_at: "2026-09-12T00:00:00.000Z" });
    const others = Array.from({ length: 100 }, () => fakeMission({ state: "running" }));
    const next = state === "running" ? "paused" : "running";
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockImplementationOnce(async () => {
        fake.lists.active = [...others, { ...mission, state: next, revision: "6", updated_at: "2026-09-14T00:00:00.000Z" }];
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
    const fake = installListClient([...others, mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = () => ui.container.querySelector<HTMLElement>(`[data-mission-id="${mission.id}"]`)!;
      expect(rows(ui.container).at(-1) === row()).toBe(true);
      click(row().querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row().querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      click(retry);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(2);
      expect(rows(ui.container)[0] === row()).toBe(true);
      expect(row().querySelector(".mission-list-toggle")?.textContent).toBe(t(next === "paused" ? "missions.control.resume" : "missions.control.pause"));
      expect(document.activeElement === row().querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["running", "paused"] as const)("%s 작업의 상태 변경 재시도 중 검색창으로 옮긴 초점은 행이 재정렬돼도 유지된다", async state => {
    const mission = fakeMission({ state, updated_at: "2026-09-12T00:00:00.000Z" });
    const others = Array.from({ length: 100 }, () => fakeMission({ state: "running" }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn().mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "retry"))
      .mockImplementationOnce(async () => {
        await pending;
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
    const fake = installListClient([...others, mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const row = rows(ui.container).at(-1)!;
      expect(row.dataset.missionId).toBe(mission.id);
      click(row.querySelector(".mission-list-toggle"));
      await flushAsync();
      const retry = row.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      retry.focus();
      click(retry);
      expect(control).toHaveBeenCalledTimes(2);
      expect(document.activeElement === row.querySelector(".mission-list-open")).toBe(true);
      const search = ui.container.querySelector<HTMLInputElement>('[data-testid="mission-list-search"]')!;
      search.focus();
      expect(document.activeElement === search).toBe(true);
      fake.lists.active = [...others, {
        ...mission, state: state === "running" ? "paused" : "running", revision: "6", updated_at: "2026-09-14T00:00:00.000Z",
      }];
      await act(async () => finish());
      await flushAsync();
      expect(row.isConnected).toBe(false);
      expect(rows(ui.container)[0].dataset.missionId).toBe(mission.id);
      expect(document.activeElement === search).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each(["성공", "실패", "충돌"] as const)("재접속 전 요청의 늦은 %s 응답이 새 연결에서 동기화하거나 새 요청에 영향을 주지 않는다", async result => {
    const first = fakeMission({ title: "배포" });
    const second = fakeMission({ title: "테스트" });
    let releaseOld!: () => void;
    let releaseNew!: () => void;
    const old = new Promise<void>(resolve => { releaseOld = resolve; });
    const current = new Promise<void>(resolve => { releaseNew = resolve; });
    const control = vi.fn()
      .mockImplementationOnce(async () => {
        await old;
        if (result === "실패") throw new RpcClientError("INTERNAL", "old");
        if (result === "충돌") throw new RpcClientError("REVISION_CONFLICT", "old");
        return { mission_id: first.id, revision: "6", event_seq: "6", entity_ids: [] };
      })
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "old"))
      .mockImplementationOnce(async () => {
        await current;
        throw new RpcClientError("STORAGE_UNAVAILABLE", "new");
      });
    const fake = installListClient([first, second], [], { missionControl: control });
    const originalSync = useMissionStore.getState().syncMission;
    const sync = vi.fn(async () => {});
    useMissionStore.setState({ syncMission: sync });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const toggle = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-mission-id="${id}"] .mission-list-toggle`)!;
    try {
      await flushAsync();
      click(toggle(first.id));
      click(toggle(second.id));
      await flushAsync();
      expect(toggle(first.id).disabled).toBe(true);
      ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]')!.focus();
      fake.lists.active = [{ ...first, revision: "7" }, second];
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(toggle(second.id).disabled).toBe(true);
      expect(ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]')?.disabled).toBe(true);
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      expect(toggle(first.id).disabled).toBe(true);
      await flushAsync();
      expect(ui.container.querySelector('[data-action="retry"]')).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      expect(toggle(first.id).disabled).toBe(false);
      click(toggle(first.id));
      expect(control).toHaveBeenLastCalledWith(expect.objectContaining({ mission_id: first.id, expected_revision: "7" }));
      await act(async () => releaseOld());
      await flushAsync();
      expect(sync).not.toHaveBeenCalled();
      expect(toggle(first.id).disabled).toBe(true);
      expect(ui.container.querySelector('[data-action="retry"]')).toBeNull();
      expect(fake.listCalls).toHaveLength(2);
      await act(async () => releaseNew());
      await flushAsync();
      expect(toggle(first.id).disabled).toBe(false);
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(control).toHaveBeenCalledTimes(3);
    } finally {
      releaseOld();
      releaseNew();
      ui.unmount();
      useMissionStore.setState({ syncMission: originalSync });
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each(["충돌 응답 전", "동기화 중", "오류 표시 후"] as const)(
    "%s 연결이 끊기면 추가 동기화와 재전송을 막고 재접속 때 목록만 갱신한다", async timing => {
      const mission = fakeMission();
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const control = vi.fn(async () => {
        if (timing === "충돌 응답 전") await pending;
        throw new RpcClientError("REVISION_CONFLICT", "changed");
      });
      const fake = installListClient([mission], [], { missionControl: control });
      const originalSync = useMissionStore.getState().syncMission;
      const sync = vi.fn(async () => {
        if (timing !== "동기화 중") return;
        await pending;
        upsertMissionSummaries([{ ...mission, revision: "6" }]);
      });
      useMissionStore.setState({ syncMission: sync });
      publishTransportStatus({ connected: true, generation: 1 });
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const resync = () => ui.container.querySelector<HTMLButtonElement>(".mission-list-row [data-action=resync]");
      try {
        await flushAsync();
        click(ui.container.querySelector(".mission-list-toggle"));
        await flushAsync();
        if (timing === "오류 표시 후") {
          act(() => resync()!.focus());
          expect(document.activeElement).toBe(resync());
        }
        act(() => publishTransportStatus({ connected: false, generation: 1 }));
        if (timing === "오류 표시 후") expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
        await act(async () => release());
        await flushAsync();
        expect(sync).toHaveBeenCalledTimes(timing === "충돌 응답 전" ? 0 : 1);
        expect(resync()).toBeNull();
        expect(ui.container.textContent).toContain(t("missions.error.code.revisionConflict"));
        expect(fake.listCalls).toHaveLength(1);
        fake.lists.active = [{ ...mission, state: "paused", revision: "7" }];
        act(() => publishTransportStatus({ connected: true, generation: 2 }));
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(1);
        expect(fake.listCalls.map(call => call.archived)).toEqual([false, false]);
        expect(ui.container.textContent).not.toContain(t("missions.error.code.revisionConflict"));
        expect(ui.container.querySelector(".mission-list-toggle")?.textContent).toBe(t("missions.control.resume"));
      } finally {
        release();
        ui.unmount();
        useMissionStore.setState({ syncMission: originalSync });
        resetTransportFeedForTests();
        resetMissionConnectionForTests();
      }
    },
  );

  it.each(["running", "paused"] as const)("%s 작업의 상태가 갱신되면 이전 전환 오류와 재시도를 지운다", async state => {
    const mission = fakeMission({ state, revision: "5" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("STORAGE_UNAVAILABLE", "offline"));
    installListClient([mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const toggle = () => ui.container.querySelector<HTMLButtonElement>(".mission-list-toggle")!;
    const retry = () => ui.container.querySelector('[data-action="retry"]');
    try {
      await flushAsync();
      click(toggle());
      expect(toggle().disabled).toBe(true);
      await flushAsync();
      expect(toggle().disabled).toBe(false);
      expect(retry()).not.toBeNull();
      const next = state === "running" ? "paused" : "running";
      act(() => upsertMissionSummaries([{ ...mission, state: next, revision: "6" }]));
      expect(toggle().textContent).toBe(t(next === "paused" ? "missions.control.resume" : "missions.control.pause"));
      expect(retry()).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.error.code.storageUnavailable"));
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      expect(retry()).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it.each([
    ["running", "pause", "missions.control.pausePending"],
    ["paused", "resume", "missions.control.resumePending"],
    ["completed", "unarchive", "missions.control.unarchivePending"],
  ] as const)("%s 작업의 %s 요청 중 버튼 이름을 유지하고 대상과 진행 상태를 공지한다", async (state, action, pendingKey) => {
    const archived = action === "unarchive";
    const mission = fakeMission({ state, title: "검색 개선", repository_path: "/work/demo",
      archived_at: archived ? "2026-09-13T02:00:00Z" : null });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn(async () => {
      await pending;
      return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient(archived ? [] : [mission], archived ? [mission] : [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      if (archived) {
        click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
        await flushAsync();
      }
      const button = ui.container.querySelector<HTMLButtonElement>(archived ? ".mission-list-unarchive" : ".mission-list-toggle")!;
      const name = archived ? t("missions.list.unarchiveFor", { title: mission.title, repository: "demo" })
        : `${t(action === "pause" ? "missions.control.pause" : "missions.control.resume")} · 검색 개선 · demo`;
      expect(button.getAttribute("aria-label")).toBe(name);
      const live = ui.container.querySelector('[aria-live="polite"]');
      click(button);
      expect(button.disabled).toBe(true);
      expect(button.getAttribute("aria-label")).toBe(name);
      expect(live?.textContent).toContain(`검색 개선 · demo · ${t(pendingKey)}`);
      await act(async () => finish());
      await flushAsync();
      expect(live?.textContent).toBe("");
      expect(button.disabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it.each([
    ["running", "pause", "missions.control.pause"],
    ["paused", "resume", "missions.control.resume"],
    ["completed", "unarchive", "missions.list.unarchive"],
  ] as const)("%s 작업의 %s 응답 대기 중 연결이 끊기면 미확인 대상을 표시하고 재접속 때만 갱신한다",
    async (state, action, label) => {
      const archived = action === "unarchive";
      const mission = fakeMission({
        title: "배포", repository_path: "/work/demo", state,
        archived_at: archived ? "2026-09-13T02:00:00Z" : null,
      });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const control = vi.fn(async () => {
        await pending;
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      const fake = installListClient(archived ? [] : [mission], archived ? [mission] : [], { missionControl: control });
      publishTransportStatus({ connected: true, generation: 1 });
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const button = () => ui.container.querySelector<HTMLButtonElement>(archived ? ".mission-list-unarchive" : ".mission-list-toggle");
      const reads = () => fake.listCalls.map(call => call.archived);
      const initial = archived ? [false, true] : [false];
      try {
        await flushAsync();
        if (archived) {
          click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
          await flushAsync();
        }
        const live = ui.container.querySelector('.mission-list-result-count[aria-live="polite"]')!;
        click(button());
        expect(live.textContent).toContain(t(`missions.control.${action}Pending`));
        act(() => publishTransportStatus({ connected: false, generation: 1 }));
        expect(live.classList.contains("mission-list-result-count")).toBe(false);
        expect(live.textContent).toBe(`배포 · demo · ${t("missions.control.resultUnconfirmed", { action: t(label) })}`);
        expect(button()?.disabled).toBe(true);
        await act(async () => finish());
        await flushAsync();
        expect(live.textContent).toBe("");
        expect(button()?.disabled).toBe(true);
        expect(reads()).toEqual(initial);
        fake.lists.archived = [];
        fake.lists.active = [{ ...mission, archived_at: null, revision: "6",
          state: archived ? "completed" : action === "pause" ? "paused" : "running" }];
        act(() => publishTransportStatus({ connected: true, generation: 2 }));
        await flushAsync();
        expect(reads()).toEqual([...initial, ...initial]);
        expect(control).toHaveBeenCalledTimes(1);
        if (archived) expect(button()).toBeNull();
        else expect(button()?.textContent).toBe(t(action === "pause" ? "missions.control.resume" : "missions.control.pause"));
      } finally {
        finish();
        ui.unmount();
        resetTransportFeedForTests();
        resetMissionConnectionForTests();
      }
    },
  );

  it("제어 성공 후 목록 갱신 중에는 중복 요청만 막고 연결이 끊겨도 이미 받은 결과를 미확인으로 알리지 않는다", async () => {
    const mission = fakeMission();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [mission], next_cursor: null })
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [{ ...mission, state: "paused", revision: "6" }], next_cursor: null };
      });
    installListClient([mission], [], { missionList });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const live = ui.container.querySelector('.mission-list-result-count[aria-live="polite"]')!;
      click(ui.container.querySelector(".mission-list-toggle"));
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector<HTMLButtonElement>(".mission-list-toggle")?.disabled).toBe(true);
      expect(live.textContent).toBe("");
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(live.textContent).toBe("");
      expect(rows(ui.container)[0].closest('[role="list"]')?.getAttribute("aria-busy")).toBe("false");
      expect(ui.container.textContent).toContain(t("missions.fleet.disconnected"));
    } finally {
      await act(async () => finish());
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("탭을 열지 않고 선택한 작업만 일시정지하거나 재개한다", async () => {
    const running = fakeMission({ state: "running" });
    const paused = fakeMission({ state: "paused" });
    const done = fakeMission({ state: "completed", phase: "done" });
    const fake = installListClient([running, paused, done]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    await flushAsync();
    const toggle = (mission: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-mission-id="${mission.id}"] [data-testid="mission-list-toggle"]`,
    );
    expect(toggle(done)).toBeNull();
    click(toggle(running));
    await flushAsync();
    click(toggle(paused));
    await flushAsync();
    expect(fake.controlCalls).toMatchObject([
      { mission_id: running.id, expected_revision: running.revision, action: "pause" },
      { mission_id: paused.id, expected_revision: paused.revision, action: "resume" },
    ]);
    expect(close).not.toHaveBeenCalled();
    expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
    ui.unmount();
  });

  it("결정 필요 → 확정 대기 → 진행 중 → 끝남 순으로 묶고 행에 제목·저장소·상태·결정 수를 보인다", async () => {
    const decision = fakeMission({ title: "결제 연동", repository_path: "/work/shop", open_decision_count: 2, updated_at: "2026-09-13T03:00:00.000Z" });
    const acceptance = fakeMission({ title: "로그인", phase: "awaiting_acceptance", repository_path: "/work/auth" });
    const running = fakeMission({ title: "검색 개선", repository_path: "/work/search/" });
    const failed = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done", open_decision_count: 1 });
    installListClient([running, failed, acceptance, decision]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    const groups = [...ui.container.querySelectorAll<HTMLElement>(".mission-list-section")].map((section) => section.dataset.testid);
    expect(groups).toEqual([
      "mission-list-group-decision",
      "mission-list-group-acceptance",
      "mission-list-group-active",
      "mission-list-group-finished",
    ]);
    const decisionRow = ui.container.querySelector<HTMLElement>(`[data-mission-id="${decision.id}"]`)!;
    const text = decisionRow.textContent ?? "";
    expect(text).toContain("결제 연동");
    expect(text).toContain("shop");
    expect(text).toContain(t("missions.missionState.running"));
    expect(text).toContain(t("missions.phase.implementing"));
    expect(text).toContain(t("missions.list.decisions", { count: 2 }));
    // 끝난 작업은 남은 결정 수를 "결정 필요"로 부르지 않는다.
    const failedRow = ui.container.querySelector<HTMLElement>(`[data-mission-id="${failed.id}"]`)!;
    expect(failedRow.textContent).not.toContain(t("missions.list.decisions", { count: 1 }));
    // 저장소 끝의 구분자를 떼고 이름만.
    expect(ui.container.querySelector(`[data-mission-id="${running.id}"] .mission-list-repo`)?.textContent).toBe("search");
    // 한 줄에서 잘리는 제목도 마우스를 올리면 전체가 보인다.
    expect(decisionRow.querySelector(".mission-list-title")?.getAttribute("title")).toBe("결제 연동");
    // 목록 요약은 store에도 들어가 열린 탭 제목·배지를 채운다.
    expect(useMissionStore.getState().missions[decision.id]?.title).toBe("결제 연동");
    ui.unmount();
  });

  it("검색 결과 수와 무결과를 같은 상태 영역에서 알리고 필터별로 갱신한다", async () => {
    installListClient([
      fakeMission({ title: "결제 연동", open_decision_count: 1 }),
      fakeMission({ title: "결제 검토" }),
      fakeMission({ title: "로그인" }),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const status = () => ui.container.querySelector('[role="status"]');
      const region = status();
      setValue(search, "연동");
      expect(status()?.textContent).toBe("연동 · 검색 결과 1개");
      setValue(search, "검토");
      expect(status()).toBe(region);
      expect(status()?.textContent).toBe("검토 · 검색 결과 1개");
      setValue(search, "결제");
      expect(status()?.textContent).toBe("결제 · 검색 결과 2개");
      click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
      expect(status()?.textContent).toBe("결정 필요 · 결제 · 검색 결과 1개");
      setValue(search, "없는 작업");
      expect(status()?.textContent).toBe(`결정 필요 · 없는 작업 · ${t("missions.list.noMatch")}`);
      expect(status()).toBe(region);
      setValue(search, "");
      expect(status()?.textContent).toBe("결정 필요 · 검색 결과 1개");
      expect(status()).toBe(region);
    } finally {
      ui.unmount();
    }
  });

  it("첫 결과에서 검색창으로 돌아오면 선택한 필터와 결과 수, 키보드 안내를 함께 설명한다", async () => {
    installListClient([fakeMission({ open_decision_count: 1 }), fakeMission()]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-decision]")!;
      click(filter);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-open"));
      pressKey(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(search);
      const descriptions = search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent);
      expect(descriptions).toEqual(["결정 필요 · 검색 결과 1개", t("missions.list.keyboardHint")]);
    } finally { ui.unmount(); }
  });

  it("결과 수가 같거나 연속으로 비어도 같은 상태 영역에서 필터 변경을 알린다", async () => {
    installListClient([fakeMission({ open_decision_count: 1 }), fakeMission()]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.getAttribute("aria-atomic")).toBe("true");
      for (const [filter, message] of [
        ["decision", "결정 필요 · 검색 결과 1개"],
        ["active", "진행 중 · 검색 결과 1개"],
        ["acceptance", `확정 대기 · ${t("missions.list.noMatch")}`],
        ["finished", `끝남 · ${t("missions.list.noMatch")}`],
      ]) {
        click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`));
        expect(ui.container.querySelector("#mission-list-status")).toBe(status);
        expect(status.textContent).toBe(message);
      }
    } finally { ui.unmount(); }
  });

  it("필터는 그 묶음만 보이고, 검색은 제목·저장소로 거른다", async () => {
    const decision = fakeMission({ title: "결제 연동", repository_path: "/work/shop", open_decision_count: 1 });
    const running = fakeMission({ title: "검색 개선", repository_path: "/work/search" });
    installListClient([decision, running]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([decision.id]);

    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "SEARCH");
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([running.id]);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "shop");
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([decision.id]);
    setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "없는 작업");
    expect(rows(ui.container)).toHaveLength(0);
    expect(ui.container.textContent).toContain(t("missions.list.noMatch"));
    ui.unmount();
  });

  it.each([
    [new Error("Bad gateway"), "missions.error.generic"],
    [new RpcClientError("NOT_FOUND", "list failed"), "missions.error.code.notFound"],
    [new RpcClientError("MODEL_UNAVAILABLE", "list failed"), "missions.error.code.modelUnavailable"],
    [new RpcClientError("STORAGE_UNAVAILABLE", "list failed"), "missions.error.code.storageUnavailable"],
  ] as const)("목록 실패를 알리고 연속 재시도를 한 번만 처리한다 (%s)", async (failure, message) => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [fakeMission({ title: "배포 확인" })], next_cursor: null };
    }).mockRejectedValueOnce(failure);
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const alert = () => ui.container.querySelector('[role="alert"]');
      expect(alert()?.textContent).toContain(t(message));
      const retry = ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]');
      expect(retry?.textContent).toBe(t("missions.error.action.retry"));
      const search = ui.container.querySelector<HTMLInputElement>('[data-testid="mission-list-search"]')!;
      setValue(search, "배포");
      retry!.focus();
      expect(document.activeElement).toBe(retry);
      act(() => { retry!.click(); retry!.click(); });
      expect(document.activeElement).toBe(search);
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(alert()).toBeNull();
      expect(ui.container.querySelectorAll('[data-action="retry"]')).toHaveLength(0);
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent).toBe(t("missions.list.loading"));
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();
      await act(async () => finish());
      expect(rows(ui.container)[0]?.textContent).toContain("배포 확인");
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("배포");
      expect(ui.container.querySelector("#mission-list-status")?.textContent).not.toContain(t("missions.list.loading"));
    } finally { ui.unmount(); }
  });

  it("재접속 조회 실패 시 기존 검색 결과가 오래됐음을 알리고 재시도 중에도 필터와 행을 유지한다", async () => {
    const original = fakeMission({ title: "결제 API", state: "running" });
    const others = [fakeMission({ title: "결제 기록", state: "failed" }), fakeMission({ title: "정산", state: "running" })];
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [original, ...others], next_cursor: null })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [{ ...original, title: "결제 API 복구", revision: "99" }, ...others], next_cursor: null };
      });
    installListClient([], [], { missionList });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    const filter = ui.container.querySelector("[data-testid=mission-list-filter-active]")!;
    const checkResults = (title: string) => {
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].textContent).toContain(title);
    };
    try {
      await flushAsync();
      setValue(search, "결제");
      click(filter);
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      checkResults(original.title);
      expect(rows(ui.container)[0].querySelector<HTMLButtonElement>(".mission-list-toggle")?.disabled).toBe(true);
      const alert = ui.container.querySelector("[data-testid=mission-error]")!;
      expect(alert.textContent).toContain(t("missions.error.generic"));
      expect(alert.textContent).toContain(t("missions.fleet.staleList"));
      const descriptions = () => search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent);
      expect(descriptions()).toEqual([
        t("missions.fleet.staleList"),
        ui.container.querySelector("#mission-list-status")?.textContent,
        t("missions.list.keyboardHint"),
      ]);
      click(alert.querySelector('[data-action="retry"]'));
      checkResults(original.title);
      expect(descriptions()).toEqual([ui.container.querySelector("#mission-list-status")?.textContent]);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.loading"));
      await act(async () => finish());
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      checkResults("결제 API 복구");
      expect(rows(ui.container)[0].querySelector<HTMLButtonElement>(".mission-list-toggle")?.disabled).toBe(false);
      expect(descriptions()).toEqual([
        ui.container.querySelector("#mission-list-status")?.textContent,
        t("missions.list.keyboardHint"),
      ]);
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("관제 갱신 중 연결이 끊기면 다음 페이지를 읽지 않고 기존 검색 결과를 재접속까지 유지한다", async () => {
    const mission = fakeMission({ title: "배포 준비" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [mission], next_cursor: null })
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [{ ...mission, title: "배포 중단", revision: "99" }], next_cursor: "stale" };
      })
      .mockResolvedValue({ items: [{ ...mission, title: "배포 확인", revision: "6" }], next_cursor: null });
    installListClient([], [], { missionList, missionProgress: async () => ({ items: [] }) });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const refresh = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-list-header button")]
        .find(button => button.textContent === t("missions.result.refresh"))!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const card = () => ui.container.querySelector("[data-card-id]")?.textContent;
      setValue(search, "배포");
      act(() => refresh.focus());
      click(refresh);
      expect(missionList).toHaveBeenCalledTimes(2);
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(ui.container.querySelector("#mission-list-status")?.textContent).not.toContain(t("missions.list.loading"));
      await act(async () => { finish(); await pending; });
      expect(refresh.getAttribute("aria-disabled")).toBe("true");
      expect(refresh.getAttribute("aria-describedby")).toBe(ui.container.querySelector('[role="alert"]')?.id);
      click(refresh);
      await flushAsync();
      expect(document.activeElement).toBe(refresh);
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(card()).toContain(mission.title);
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();

      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(3);
      expect(missionList).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: null, archived: false }));
      expect(refresh.getAttribute("aria-disabled")).toBe("false");
      expect(refresh.hasAttribute("aria-describedby")).toBe(false);
      expect(search.value).toBe("배포");
      expect(card()).toContain("배포 확인");
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("연결이 끊긴 동안 처음 선택한 보관함은 재접속 시 한 번만 읽는다", async () => {
    const archived = fakeMission({ title: "보관 작업", state: "completed", archived_at: "2026-09-13T03:00:00Z" });
    const client = installListClient([fakeMission()], [archived]);
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      expect(client.listCalls.map(p => p.archived)).toEqual([false]);
      expect(ui.container.textContent).not.toContain(t("missions.list.emptyArchive"));
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(client.listCalls.map(p => p.archived)).toEqual([false, false, true]);
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("이전 재시도가 대기 중이어도 재접속 조회가 실패하면 다시 시도할 수 있다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [], next_cursor: null };
      })
      .mockRejectedValueOnce(new Error("reconnect failed"))
      .mockResolvedValueOnce({ items: [fakeMission({ title: "결제 복구" })], next_cursor: null });
    installListClient([], [], { missionList });
    publishTransportStatus({ connected: true, generation: 1 });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const retry = () => ui.container.querySelector<HTMLButtonElement>('[data-action="retry"]')!;
      click(retry());
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toBe(t("missions.list.loading"));
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(3);
      click(retry());
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(4);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(rows(ui.container)[0]?.textContent).toContain("결제 복구");
      await act(async () => finish());
      expect(rows(ui.container)[0]?.textContent).toContain("결제 복구");
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each(["직접 재시도", "자동 연결", "다른 컨트롤"])("연결 준비 전에는 재시도 버튼에 초점을 유지하고 연결 후 같은 검색과 필터로 복구한다 (%s)", async mode => {
    setMissionClient(null);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      setValue(search, "결제");
      click(filter);
      const retry = ui.container.querySelector<HTMLButtonElement>('[role="alert"] [data-action="retry"]')!;
      retry.focus();
      click(retry);
      await flushAsync();
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.sync.noClient"));
      expect(document.activeElement).toBe(retry);
      if (mode === "다른 컨트롤") filter.focus();
      let connected!: FakeListClient;
      act(() => {
        connected = installListClient([fakeMission({ title: "결제 API" }), fakeMission({ title: "로그인" })]);
        if (mode === "직접 재시도") retry.click();
      });
      await flushAsync();
      expect(connected.listCalls).toHaveLength(1);
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(document.activeElement).toBe(mode === "다른 컨트롤" ? filter : search);
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent)
        .toContain(t("missions.list.resultCount", { count: 1 }));
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].textContent).toContain("결제 API");
    } finally { ui.unmount(); }
  });

  it("목록 조회 실패 후 언어를 바꾸면 재조회 없이 오류와 재시도 안내를 함께 번역한다", async () => {
    const missionList = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"))
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const message = () => ui.container.querySelector(".mission-error-message")?.textContent;
    try {
      await flushAsync();
      expect(message()).toBe(t("missions.error.code.storageUnavailable"));
      act(() => useI18nStore.setState({ language: "en" }));
      const retry = ui.container.querySelector("[data-action=retry]")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      expect(message()).toBe(t("missions.error.code.storageUnavailable"));
      expect(missionList).toHaveBeenCalledTimes(1);
      click(retry);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(message()).toBeUndefined();
      expect(ui.container.querySelector(".mission-list-empty")).not.toBeNull();
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("작업 제어 인증 오류에서 로그인 안내와 언어 전환은 요청을 보내지 않고 재시도만 같은 작업을 제어한다", async () => {
    const mission = fakeMission({ title: "Deploy" });
    const control = vi.fn(async (_params: MissionControlParams) => ({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [],
    })).mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
    const client = installListClient([mission], [], { missionControl: control });
    const original = useI18nStore.getState().language;
    useI18nStore.setState({ language: "ko" });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".mission-list-toggle"));
      await flushAsync();
      const row = rows(ui.container)[0];
      const login = row.querySelector<HTMLButtonElement>("[data-action=login]")!;
      act(() => login.focus());
      click(login);
      await flushAsync();
      expect(login.getAttribute("aria-expanded")).toBe("true");
      expect(row.querySelector(".mission-error-login")?.textContent).toBe(t("missions.error.loginHelp"));
      act(() => useI18nStore.setState({ language: "en" }));
      expect(document.activeElement).toBe(login);
      expect(row.querySelector(".mission-error-message")?.textContent).toBe(t("missions.error.code.authRequired"));
      expect(row.querySelector(".mission-error-login")?.textContent).toBe(t("missions.error.loginHelp"));
      expect(client.listCalls).toHaveLength(1);
      expect(control).toHaveBeenCalledTimes(1);
      const retry = row.querySelector("[data-action=retry]")!;
      expect(retry.getAttribute("aria-label")).toContain(mission.title);
      click(retry);
      await flushAsync();
      expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([[mission.id, "pause"], [mission.id, "pause"]]);
      expect(row.querySelector(".mission-error-notice")).toBeNull();
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: original });
    }
  });

  it("로그인 안내에 초점이 있을 때 다른 곳에서 작업이 재개되면 검색창으로 돌아간다", async () => {
    const mission = fakeMission({ state: "paused" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("AUTH_REQUIRED", "login required"));
    installListClient([mission], [], { missionControl: control });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".mission-list-toggle"));
      await flushAsync();
      const login = ui.container.querySelector<HTMLButtonElement>(".mission-list-row [data-action=login]")!;
      act(() => login.focus());
      click(login);
      expect(document.activeElement).toBe(login);
      act(() => upsertMissionSummaries([{ ...mission, state: "running", revision: "6" }]));
      expect(login.isConnected).toBe(false);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("목록 인증 오류에서 로그인 안내를 열어도 재조회하지 않고 직접 다시 시도하면 복구한다", async () => {
    const missionList = vi.fn(async () => ({ items: [fakeMission({ title: "배포 확인" })], next_cursor: null }))
      .mockRejectedValueOnce(new RpcClientError("AUTH_REQUIRED", "login required"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-action=login]")!);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-testid=mission-error-login]")?.textContent).toBe(t("missions.error.loginHelp"));
      const retry = ui.container.querySelector("[data-action=retry]")!;
      expect(retry.textContent).toBe(t("missions.error.action.retry"));
      click(retry);
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      expect(rows(ui.container)[0]?.textContent).toContain("배포 확인");
    } finally {
      ui.unmount();
    }
  });

  it("일반 목록과 보관됨 조회가 모두 실패해도 필터별로 다시 시도하고 검색 결과를 최신순으로 복구한다", async () => {
    const older = fakeMission({ title: "결제 화면", updated_at: "2026-09-13T01:00:00.000Z" });
    const newer = fakeMission({ title: "결제 API", updated_at: "2026-09-13T02:00:00.000Z" });
    const unrelated = fakeMission({ title: "로그인" });
    const decision = fakeMission({ title: "결제 정책", open_decision_count: 1 });
    const archived = fakeMission({ title: "결제 기록", archived_at: "2026-09-12T01:00:00.000Z" });
    const missionList = vi.fn(async (params: MissionListParams) => ({
      items: params.archived ? [archived] : [older, unrelated, decision, newer],
      next_cursor: null,
    }))
      .mockRejectedValueOnce(new RpcClientError("STORAGE_UNAVAILABLE", "active list failed"))
      .mockRejectedValueOnce(new RpcClientError("INTERNAL", "archive list failed"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const error = () => ui.container.querySelector("[data-testid=mission-error-message]")?.textContent;
    const retry = () => click(ui.container.querySelector("[data-testid=mission-error-action]")!);
    try {
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.storageUnavailable"));
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "결제");
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.internal"));

      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      expect(error()).toBe(t("missions.error.code.storageUnavailable"));
      retry();
      await flushAsync();
      expect(error()).toBeUndefined();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([newer.id, older.id]);

      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(error()).toBe(t("missions.error.code.internal"));
      retry();
      await flushAsync();
      expect(error()).toBeUndefined();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(missionList.mock.calls.map(([params]) => params.archived)).toEqual([false, true, false, true]);
    } finally { ui.unmount(); }
  });
});

describe("MissionList 키보드 탐색", () => {
  it("선택한 상태 필터에 초점이 있을 때 작업 수가 바뀌어도 버튼 이름은 유지하고 건수 설명만 갱신한다", async () => {
    const mission = fakeMission({ state: "running", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      filter.focus();
      click(filter);
      const name = () => filter.getAttribute("aria-label") ?? filter.textContent;
      const before = name();
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      const description = filter.getAttribute("aria-description");
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      expect(document.activeElement).toBe(filter);
      expect(name()).toBe(before);
      expect(name()).toBe(t("missions.list.group.active"));
      expect(description).toBe(t("missions.list.resultCount", { count: 1 }));
      expect(filter.getAttribute("aria-description")).toBe(t("missions.list.resultCount", { count: 0 }));
      expect([...ui.container.querySelectorAll('.mission-list-filter[aria-pressed="true"]')]).toEqual([filter]);
    } finally { ui.unmount(); }
  });

  it("필터 버튼의 방향키는 선택과 초점을 유지하고 나머지 결과를 동기 렌더링하지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, () => fakeMission()));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      const shown = rows(ui.container).length;
      expect(shown).toBeGreaterThan(0);
      expect(shown).toBeLessThan(500);
      filter.focus();
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"]) {
        pressKey(filter, key);
        expect(document.activeElement).toBe(filter);
        expect(filter.getAttribute("aria-pressed")).toBe("false");
        expect(rows(ui.container).length).toBe(shown);
      }
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("일시정지 버튼에 초점을 둔 작업이 실시간으로 완료되면 같은 작업에서 키보드 탐색을 이어간다", async () => {
    const mission = fakeMission({ state: "running", revision: "1" });
    installListClient([mission, fakeMission({ state: "running" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const row = () => rows(ui.container).find(item => item.dataset.missionId === mission.id)!;
      row().querySelector<HTMLButtonElement>(".mission-list-toggle")!.focus();
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      expect(document.activeElement === row().querySelector(".mission-list-open")).toBe(true);
      pressKey(document.activeElement!, "Home");
      expect(document.activeElement === rows(ui.container)[0].querySelector(".mission-list-open")).toBe(true);
    } finally { ui.unmount(); }
  });

  it("일시정지 후 Enter를 계속 눌러도 작업을 열지 않고 새로 누르면 연다", async () => {
    const mission = fakeMission({ state: "running" });
    const client = installListClient([mission]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    const enter = (repeat: boolean) => {
      const button = document.activeElement as HTMLButtonElement;
      const event = new KeyboardEvent("keydown", { key: "Enter", repeat, bubbles: true, cancelable: true });
      // 합성 키 이벤트에는 브라우저의 기본 버튼 활성화가 없다.
      act(() => { if (button.dispatchEvent(event)) button.click(); });
    };
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      pressKey(dialog.querySelector("input[type=search]")!, "ArrowDown");
      const open = dialog.querySelector(".mission-list-open");
      expect(document.activeElement).toBe(open);
      keepTabInModal(new KeyboardEvent("keydown", { key: "Tab" }), dialog, null, true);
      expect(document.activeElement).toBe(dialog.querySelector(".mission-list-toggle"));
      enter(false);
      await flushAsync();
      expect(client.controlCalls).toMatchObject([{ mission_id: mission.id, action: "pause" }]);
      expect(document.activeElement).toBe(open);
      enter(true);
      expect(close).not.toHaveBeenCalled();
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      enter(false);
      expect(close).toHaveBeenCalledTimes(1);
      expect(useWorkbenchStore.getState().tabs).toMatchObject([{ missionId: mission.id }]);
    } finally { ui.unmount(); }
  });

  it("300개 작업 사이를 연속 이동할 때 전체 목록을 다시 조회하지 않고 검색 후에는 이동 대상을 갱신한다", async () => {
    installListClient(Array.from({ length: 300 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      const search = dialog.querySelector<HTMLInputElement>("input[type=search]")!;
      const buttons = dialog.querySelectorAll<HTMLButtonElement>(".mission-list-open");
      const scans = vi.spyOn(dialog, "querySelectorAll");
      buttons[0].focus();
      for (let i = 0; i < 30; i++) pressKey(document.activeElement!, "ArrowDown");
      expect(document.activeElement).toBe(buttons[30]);
      expect(scans.mock.calls.length).toBeLessThanOrEqual(1);
      search.focus();
      setValue(search, "작업 299");
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.textContent).toContain("작업 299");
      pressKey(document.activeElement!, "ArrowUp");
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it("검색에 맞는 작업만 화면 순서대로 오가고 첫 행 위에서 검색창으로 돌아온다", async () => {
    const active = fakeMission({ title: "인증 서버" });
    const decision = fakeMission({ title: "인증 정책", open_decision_count: 1 });
    installListClient([active, fakeMission({ title: "배포", phase: "awaiting_acceptance" }), decision]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
    const first = ui.container.querySelector(`[data-mission-id="${decision.id}"] .mission-list-open`)!;
    const last = ui.container.querySelector(`[data-mission-id="${active.id}"] .mission-list-open`)!;
    setValue(search, "인증");
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(first);
    pressKey(first, "ArrowDown");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowDown");
    expect(document.activeElement).toBe(last);
    pressKey(last, "ArrowUp");
    expect(document.activeElement).toBe(first);
    pressKey(first, "ArrowUp");
    expect(document.activeElement).toBe(search);
    const descriptions = search.getAttribute("aria-describedby")?.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    expect(descriptions).toEqual(["인증 · 검색 결과 2개", t("missions.list.keyboardHint")]);
    setValue(search, "일치하지 않는 검색");
    pressKey(search, "ArrowDown");
    expect(document.activeElement).toBe(search);
    ui.unmount();
  });

  it("조합 중인 키와 보조키는 검색에 두고 보관 해제 버튼의 키를 가로채지 않는다", async () => {
    const close = vi.fn();
    installListClient([fakeMission()], [fakeMission({ archived_at: "2026-09-13T03:00:00Z" })]);
    const ui = renderUi(<MissionList onClose={close} />);
    await flushAsync();
    const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
    for (const options of [{ isComposing: true }, { keyCode: 229 }, { ctrlKey: true }, { shiftKey: true }]) {
      pressKey(search, "ArrowDown", options);
      expect(document.activeElement).toBe(search);
    }
    pressKey(search, "Escape", { isComposing: true });
    expect(close).not.toHaveBeenCalled();

    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    const unarchive = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
    unarchive.focus();
    pressKey(unarchive, "ArrowUp");
    expect(document.activeElement).toBe(unarchive);
    pressKey(unarchive, "Escape");
    expect(close).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("MissionList 탭 열기", () => {
  it.each([".mission-list-row", ".mission-list-row-main", ".mission-list-open", ".mission-list-title"])(
    "행을 누르면 작업 탭을 열고 대화상자를 한 번만 닫는다 (%s)", async selector => {
    const mission = fakeMission({ title: "검색 개선" });
    installListClient([mission]);
    let closed = 0;
    const ui = renderUi(<MissionList onClose={() => { closed += 1; }} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(selector));
      const state = useWorkbenchStore.getState();
      expect(state.tabs).toHaveLength(1);
      expect(state.tabs[0]).toMatchObject({ kind: "mission", missionId: mission.id });
      expect(state.activeTabId).toBe(state.tabs[0].id);
      expect(closed).toBe(1);
    } finally { ui.unmount(); }
  });

  it("StrictMode에서 상세 탭의 보관됨 필터와 검색어를 복원할 때 각 목록을 한 번만 조회한다", async () => {
    const archived = { state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" } as const;
    const match = fakeMission({ ...archived, title: "결제 수정" });
    const client = installListClient([], [match, fakeMission({ ...archived, title: "로그인" })]);
    const list = <StrictMode><MissionList onClose={useWorkbenchStore.getState().closeModal} /></StrictMode>;
    const ui = renderUi(list);
    const search = () => ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
    const filter = () => ui.container.querySelector("[data-testid=mission-list-filter-archived]")!;
    try {
      await flushAsync();
      setValue(search(), "결제");
      click(filter());
      await flushAsync();
      click(ui.container.querySelector(".mission-list-open"));
      ui.rerender(<section />);
      client.listCalls.length = 0;
      openMissionList();
      ui.rerender(list);
      await flushAsync();
      expect(search().value).toBe("결제");
      expect(filter().getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([match.id]);
      expect(client.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally { ui.unmount(); }
  });

  it.each(["목록 버튼", "뒤로 가기", "통합 관제 뒤로 가기", "뒤로 가기 직후 정렬로 이동", "정렬에서 검색창 복귀"])("상세에서 돌아오면 검색·필터·정렬·스크롤과 초점을 복원한다 (%s)", async method => {
    const fleet = method === "통합 관제 뒤로 가기";
    const moved = method === "뒤로 가기 직후 정렬로 이동";
    const backToSearch = method === "정렬에서 검색창 복귀";
    if (fleet) openMissionFleet();
    const missions = Array.from({ length: 40 }, (_, i) => fakeMission({ id: String(i), title: "배포 " + i }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    const historyState = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 3 });
    const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
    const ui = renderUi(list);
    const dialog = () => ui.container.querySelector<HTMLElement>('[role="dialog"]')!;
    const search = () => dialog().querySelector<HTMLInputElement>("[type=search]")!;
    const filter = () => dialog().querySelector('[data-testid="mission-list-filter-active"]')!;
    const sort = () => dialog().querySelector<HTMLSelectElement>(".mission-list-sort select")!;
    try {
      await flushAsync();
      setValue(search(), "배포");
      click(filter());
      setValue(sort(), "title");
      if (fleet) click(dialog().querySelector(".mission-fleet-pages button:last-child"));
      const card = fleet ? dialog().querySelector<HTMLElement>(".mission-fleet-grid button:last-child") : null;
      const missionId = fleet ? card!.dataset.missionId : "17";
      dialog().scrollTop = 850;
      const opener = () => fleet ? dialog().querySelector<HTMLElement>(".mission-fleet-grid button:last-child")!
        : dialog().querySelector<HTMLElement>('[data-mission-id="17"] .mission-list-open')!;
      opener().focus();
      click(opener());
      const detail = useWorkbenchStore.getState();
      expect(detail.tabs.find(tab => tab.id === detail.activeTabId)).toMatchObject({ kind: "mission", missionId });
      expect(detail.modal).toBeNull();
      ui.rerender(<section />);
      if (method !== "목록 버튼") {
        useWorkbenchStore.setState({ activeTabId: null });
        restoreMissionList(detail, 3);
      } else openMissionList();
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      ui.rerender(list);
      if (moved || backToSearch) sort().focus();
      if (backToSearch) search().focus();
      await flushAsync();
      expect(search().value).toBe("배포");
      expect(filter().getAttribute("aria-pressed")).toBe("true");
      expect.soft(sort().value).toBe("title");
      if (fleet) expect(dialog().querySelector<HTMLElement>(".mission-fleet-grid button:last-child")?.dataset.missionId).toBe(missionId);
      expect(dialog().scrollTop).toBe(backToSearch ? 0 : 850);
      const expectedFocus = moved ? sort() : backToSearch || method === "목록 버튼" ? search() : opener();
      expect(document.activeElement === expectedFocus).toBe(true);
      dialog().scrollTop = 250;
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "99", state: "paused" }]));
      expect(dialog().scrollTop).toBe(250);
    } finally {
      historyState.mockRestore();
      ui.unmount();
    }
  });

  it.each(["첫 페이지로 이동", "다음 페이지로 이동", "정렬에 초점", "작업 제외"] as const)(
    "관제 상세에서 뒤로 갈 때 최신 검색 결과에서 열었던 카드를 찾는다 (%s)", async scenario => {
      const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ id: `task-${i}`, title: "배포" }));
      const fromFirst = scenario === "다음 페이지로 이동";
      const target = missions[fromFirst ? 0 : 7];
      const client = installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
      const historyState = vi.spyOn(window.history, "state", "get").mockReturnValue({ iyagiPosition: 5 });
      openMissionFleet();
      const list = <div role="dialog"><MissionList onClose={useWorkbenchStore.getState().closeModal} /></div>;
      const ui = renderUi(list);
      const search = () => ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const sort = () => ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const card = () => ui.container.querySelector<HTMLButtonElement>(`.mission-fleet-grid [data-mission-id="${target.id}"]`);
      const dialog = () => ui.container.querySelector<HTMLElement>('[role="dialog"]')!;
      const originalScroll = Element.prototype.scrollIntoView;
      let revealed: Element | undefined;
      try {
        await flushAsync();
        setValue(search(), "배포");
        if (!fromFirst) click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
        dialog().scrollTop = 320;
        click(card());
        const detail = useWorkbenchStore.getState();
        ui.rerender(<section />);
        // 대상 또는 나머지 작업이 갱신되면 동명 작업들의 최근 변경순이 뒤바뀐다.
        client.lists.active = missions.map(m => {
          const changed = fromFirst ? m !== target : m === target;
          if (!changed) return m;
          return {
            ...m, revision: "6", updated_at: "2026-09-14T01:00:00.000Z",
            title: scenario === "작업 제외" ? "문서 정리" : m.title,
          };
        });
        Element.prototype.scrollIntoView = function (this: Element) {
          if (this.matches(".mission-list-open")) revealed = this;
        };
        useWorkbenchStore.setState({ activeTabId: null });
        restoreMissionList(detail, 5);
        ui.rerender(list);
        if (scenario === "정렬에 초점") sort().focus();
        await flushAsync();
        expect(search().value).toBe("배포");
        const follow = scenario !== "정렬에 초점" && scenario !== "작업 제외";
        expect(ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent)
          .toBe(scenario === "첫 페이지로 이동" ? "1 / 2" : "2 / 2");
        expect(!!card()).toBe(follow);
        expect(document.activeElement).toBe(follow ? card() : scenario === "정렬에 초점" ? sort() : search());
        expect(revealed).toBe(follow ? card() : undefined);
        if (scenario === "작업 제외") expect(dialog().scrollTop).toBe(0);
      } finally {
        Element.prototype.scrollIntoView = originalScroll;
        historyState.mockRestore();
        ui.unmount();
      }
    },
  );

  it("이미 열린 탭이면 새 탭 없이 그 탭으로 이동하고 '열린 탭' 표시가 있다", async () => {
    const mission = fakeMission({ title: "검색 개선" });
    const existing: TabState = { kind: "mission", id: "tab-existing", title: "", missionId: mission.id };
    resetWorkbench({ tabs: [{ kind: "terminal", id: "tab-term", title: "zsh", root: null }, existing], activeTabId: "tab-term" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(ui.container.querySelector(`[data-mission-id="${mission.id}"]`)?.textContent).toContain(t("missions.list.tabOpen"));
    click(ui.container.querySelector(`[data-mission-id="${mission.id}"] .mission-list-open`)!);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(2);
    expect(useWorkbenchStore.getState().activeTabId).toBe("tab-existing");
    ui.unmount();
  });

  it("탭 상한이면 대화상자 안에 안내하고 닫지 않는다(토스트로 덮지 않는다)", async () => {
    const tabs: TabState[] = Array.from({ length: MAX_MISSION_TABS }, (_, index) => ({
      kind: "mission",
      id: `tab-${index}`,
      title: "",
      missionId: `other-${index}`,
    }));
    resetWorkbench({ tabs, activeTabId: "tab-0" });
    const mission = fakeMission({ title: "새로 열 작업" });
    installListClient([mission]);
    let closed = 0;
    const ui = renderUi(<MissionList onClose={() => { closed += 1; }} />);
    await flushAsync();
    click(ui.container.querySelector(`[data-mission-id="${mission.id}"] .mission-list-open`)!);
    expect(closed).toBe(0);
    expect(useWorkbenchStore.getState().tabs).toHaveLength(MAX_MISSION_TABS);
    expect(ui.container.querySelector("[data-testid=mission-list-tab-limit]")?.textContent).toBe(
      t("missions.list.tabLimit", { count: MAX_MISSION_TABS }),
    );
    expect(useWorkbenchStore.getState().toast).toBeNull();
    ui.unmount();
  });
});

describe("MissionList 빈 상태·보관", () => {
  it("제목과 저장소 이름에서 화면에 한 칸으로 보이는 공백을 검색하고 원문은 유지한다", async () => {
    const match = fakeMission({ title: "배포   준비", repository_path: "/work/Team  App" });
    installListClient([match, fakeMission({ title: "배포준비", repository_path: "/work/TeamApp" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      for (const term of ["배포 준비", "team app", "Team    App"]) {
        setValue(search, term);
        expect(rows(ui.container).map(row => row.dataset.missionId), term).toEqual([match.id]);
      }
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe(match.title);
      expect(ui.container.querySelector(".mission-list-repo")?.getAttribute("title")).toBe(match.repository_path);
    } finally { ui.unmount(); }
  });

  it("그리스어 제목을 입력할 때 중간 시그마에서 결과가 사라지지 않고 초기화 후 전체가 복원된다", async () => {
    const match = fakeMission({ title: "ΚΟΣΜΟΣ" });
    installListClient([match, fakeMission({ title: "배포" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      for (const term of ["ΚΟ", "ΚΟΣ", "κοσμ", "κοσμος"]) {
        setValue(search, term);
        expect(rows(ui.container).map(row => row.dataset.missionId), term).toEqual([match.id]);
      }
      setValue(search, "없는 작업");
      click(ui.container.querySelector(".mission-list-reset")!);
      expect(search.value).toBe("");
      expect(rows(ui.container)).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("첫 조회 중 검색해도 전체 목록이 빈 경우와 검색 결과만 없는 경우를 구분한다 (빈 목록: %s)", async empty => {
    const client = installListClient(empty ? [] : [fakeMission({ title: "로그인" })]);
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      search.focus();
      setValue(search, "없는 작업");
      expect(status.textContent).toBe(t("missions.list.loading"));
      await flushAsync();
      expect(status.textContent).toBe(`없는 작업 · ${t(empty ? "missions.list.empty" : "missions.list.noMatch")}`);
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(ui.container.querySelector(".mission-list-reset")?.textContent).toBe(t("missions.list.resetFilters"));
      pressKey(search, "Escape");
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(close).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".mission-list-reset")).toBeNull();
      expect(!!ui.container.querySelector("[data-testid=mission-list-empty]")).toBe(empty);
      expect(rows(ui.container)).toHaveLength(empty ? 0 : 1);
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("마지막 진행 중 작업이 완료되면 사라진 행에 초점이 있을 때만 검색창에서 무결과를 안내한다 (%s)", async focused => {
    const mission = fakeMission({ title: "결제", state: "running", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      click(filter);
      setValue(search, "결제");
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(rows(ui.container)[0].querySelector(".mission-list-open"));
      if (!focused) filter.focus();
      act(() => upsertMissionSummaries([{ ...mission, state: "completed", phase: "done", revision: "2" }]));
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.textContent).toBe(`진행 중 · 결제 · ${t("missions.list.noMatch")}`);
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(document.activeElement === (focused ? search : filter)).toBe(true);
    } finally { ui.unmount(); }
  });

  it.each([true, false])("실시간 검색 결과 복구 시 사라진 초기화 버튼에 초점이 있을 때만 검색창으로 돌아간다 (%s)", async focused => {
    const mission = fakeMission({ title: "로그인", revision: "1" });
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!;
      click(filter);
      setValue(search, "결제");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      if (!focused) filter.focus();
      act(() => upsertMissionSummaries([{ ...mission, title: "결제", revision: "2" }]));
      expect(reset.isConnected).toBe(false);
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([mission.id]);
      expect(document.activeElement).toBe(focused ? search : filter);
    } finally { ui.unmount(); }
  });

  it("새 작업의 완료 요약이 먼저 도착해도 검색과 종료 필터를 유지하고 빈 결과를 갱신한다", async () => {
    const client = installListClient([fakeMission({ title: "기존 작업" })]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-finished]")!;
      click(filter);
      setValue(search, "결제");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      const done = fakeMission({ title: "결제 검증", state: "completed", phase: "done", revision: "3" });
      client.lists.active = [...client.lists.active, done];
      act(() => upsertMissionSummaries([done]));
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([done.id]);
      expect(search.value).toBe("결제");
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("결제 · 검색 결과 1개");
      expect(reset.isConnected).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(client.listCalls).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it("결과가 없으면 검색과 상태 필터를 함께 초기화하고 검색창에서 다시 작업으로 이동한다", async () => {
    const mission = fakeMission({ title: "로그인" });
    const client = installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const all = ui.container.querySelector("[data-testid=mission-list-filter-all]")!;
      const reset = () => Array.from(ui.container.querySelectorAll("button"))
        .find(button => button.textContent === t("missions.list.resetFilters"));
      setValue(search, "없는 작업");
      click(ui.container.querySelector("[data-testid=mission-list-filter-decision]")!);
      expect(rows(ui.container)).toHaveLength(0);
      const button = reset();
      expect(button).toBeDefined();
      expect(ui.container.textContent).not.toContain(t("missions.list.keyboardHint"));
      expect(document.getElementById(search.getAttribute("aria-describedby")!)?.textContent).toBe(`결정 필요 · 없는 작업 · ${t("missions.list.noMatch")}`);
      button!.focus();
      const onFocus = vi.fn(() => ({
        query: search.value,
        all: all.getAttribute("aria-pressed"),
        status: ui.container.querySelector("#mission-list-status")?.textContent,
        description: document.getElementById(search.getAttribute("aria-describedby")!)?.textContent,
      }));
      search.addEventListener("focus", onFocus, { once: true });
      click(button!);
      expect(onFocus).toHaveReturnedWith({
        query: "", all: "true", status: "검색 결과 1개", description: t("missions.list.keyboardHint"),
      });
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(all.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([mission.id]);
      expect(reset()).toBeUndefined();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-open"));
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("재시도 중 새 AI 작업 버튼으로 옮긴 초점은 빈 목록이 도착해도 유지된다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [], next_cursor: null };
    }).mockRejectedValueOnce(new Error("offline"));
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      const create = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")!;
      create().focus();
      expect(document.activeElement).toBe(create());
      await act(async () => finish());
      expect(create().closest(".mission-list-empty")).not.toBeNull();
      expect(document.activeElement === create()).toBe(true);
    } finally { ui.unmount(); }
  });

  it("첫 조회가 5초 이상 걸리면 같은 상태 영역에서 닫기 방법을 안내하고 응답 후 안내를 지운다", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn(async () => {
      await pending;
      return { items: [], next_cursor: null };
    });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      const search = ui.container.querySelector("[type=search]")!;
      act(() => { vi.advanceTimersByTime(4999); });
      expect(status.textContent).toBe(t("missions.list.loading"));
      act(() => { vi.advanceTimersByTime(1); });
      expect(status.textContent).toBe(t("missions.list.loadingSlow"));
      expect(status.textContent).toContain(t("missions.common.close"));
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      expect(ui.container.querySelector(".mission-list-empty")).toBeNull();
      expect(missionList).toHaveBeenCalledTimes(1);
      await act(async () => finish());
      expect(status.textContent).toBe(`${t("missions.list.empty")} · ${t("missions.list.emptyKeyboardHint")}`);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("첫 조회 중이거나 실패했을 때는 필터에 0건을 표시하지 않고 빈 응답을 받은 뒤에만 표시한다", async () => {
    let fail!: (reason: Error) => void;
    const pending = new Promise<never>((_, reject) => { fail = reject; });
    const missionList = vi.fn().mockReturnValueOnce(pending).mockResolvedValue({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const counts = () => [...ui.container.querySelectorAll(".mission-list-filter .mission-list-count")].map(el => el.textContent);
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    const description = () => document.getElementById(search.getAttribute("aria-describedby") ?? "")?.textContent;
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.list.loading"));
      expect(description()).toBe(t("missions.list.loading"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      fail(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expect(search.hasAttribute("aria-describedby")).toBe(false);
      expect(ui.container.textContent).not.toContain(t("missions.list.keyboardHint"));
      expect(empty()).toBeNull();
      expect.soft(counts()).toEqual([]);
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      await flushAsync();
      expect(empty()).not.toBeNull();
      expect(description()).toBe(t("missions.list.emptyKeyboardHint"));
      expect(document.activeElement).toBe(search);
      expect(counts()).toEqual(["0", "0", "0", "0", "0"]);
    } finally { ui.unmount(); }
  });

  it.each([
    ["ko", "", "보관됨 · 보관된 AI 작업이 없습니다.", "전체 목록으로 돌아가기"],
    ["ko", "검색어", "보관됨 · 검색어 · 보관된 AI 작업이 없습니다.", "전체 목록으로 돌아가기"],
    ["en", "query", "Archived · query · No archived AI missions.", "Back to all missions"],
  ] as const)("빈 보관함을 열면 보관된 작업이 없음을 알리고 전체 목록으로 돌아간다 (%s, %s)", async (language, term, message, action) => {
    const originalLanguage = useI18nStore.getState().language;
    useI18nStore.setState({ language });
    const active = fakeMission({ title: "배포 검토" });
    const client = installListClient([active], []);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      if (term) setValue(search, term);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
      expect(status.textContent).toBe(message);
      const back = ui.container.querySelector<HTMLButtonElement>(".mission-list-body > button")!;
      expect(back.textContent).toBe(action);
      back.focus();
      click(back);
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all]")?.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([active.id]);
      expect(client.listCalls).toHaveLength(2);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: originalLanguage });
    }
  });

  it("보관됨 검색 결과가 없으면 검색어만 지워 보관된 작업을 다시 표시한다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const client = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector("[data-testid=mission-list-filter-archived]")!;
      click(filter);
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "없는 작업");
      const restore = ui.container.querySelector<HTMLButtonElement>(".mission-list-body > button")!;
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toBe(`보관됨 · 없는 작업 · ${t("missions.list.noArchivedMatch")}`);
      expect(restore.textContent).toBe(t("missions.list.showArchived"));
      restore.focus();
      click(restore);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      expect(search.value).toBe("");
      expect(document.activeElement).toBe(search);
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(client.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("보관된 작업만 있을 때 전체의 빈 안내는 필터 방문 순서와 무관하고 상태 필터는 결과 없음을 보인다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const select = (filter: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`));
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    try {
      await flushAsync();
      expect(empty()?.textContent).toContain(t("missions.list.empty"));
      expect(fake.listCalls.map(call => call.archived)).toEqual([false]);
      select("archived");
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      select("all");
      expect(ui.container.querySelector('#mission-list-status[role="status"]')?.textContent).toBe(
        `${t("missions.list.empty")} · ${t("missions.list.emptyKeyboardHint")}`,
      );
      expect(empty()?.textContent).toContain(t("missions.list.empty"));
      expect(empty()?.querySelector("[data-testid=mission-list-new]")).not.toBeNull();
      select("finished");
      expect(empty()).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.list.noMatch"));
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("빈 통합 관제에서 첫 작업 생성 조건과 카드 관리 방법을 안내하고 생성 화면을 연다", async () => {
    installListClient([]);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-empty] [data-testid=mission-list-new]")!;
      const hint = document.getElementById(button.getAttribute("aria-describedby")!)!;
      expect(hint.textContent).toContain(t("missions.start.create"));
      expect(hint.textContent).toContain(t("missions.start.manage"));
      click(button);
      expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create" });
    } finally { ui.unmount(); }
  });

  it("첫 조회가 비어 있으면 상태 영역에서 새 AI 작업으로 이동하는 키를 안내한다", async () => {
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const status = ui.container.querySelector('#mission-list-status[role="status"]')!;
    const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
    try {
      await flushAsync();
      const empty = ui.container.querySelector("[data-testid=mission-list-empty]");
      expect(empty?.textContent).toContain(t("missions.list.empty"));
      const button = empty?.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
      expect(button?.disabled).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(status.textContent).toContain(t("missions.list.emptyKeyboardHint"));
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(button);
      click(button!);
      expect(useWorkbenchStore.getState().missionCreate).toMatchObject({ kind: "mission-create" });
    } finally { ui.unmount(); }
  });

  it("빈 목록에서 앱 업데이트가 필요하면 작성 방법 대신 사유를 표시하고 지원이 복구되면 작성 방법을 보인다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const empty = ui.container.querySelector("[data-testid=mission-list-empty]")!;
      const button = empty.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")!;
      expect(button.disabled).toBe(true);
      const status = ui.container.querySelector("#mission-list-status")!;
      expect(status.textContent).toContain(t("missions.newMission.updateApp"));
      expect(status.textContent).not.toContain(t("missions.list.emptyKeyboardHint"));
      expect(empty.textContent).toContain(t("missions.newMission.updateApp"));
      expect(empty.textContent).not.toContain(t("missions.newMission.hint"));
      expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.newMission.updateApp"));
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(button.disabled).toBe(false);
      expect(empty.textContent).toContain(t("missions.newMission.hint"));
      expect(empty.textContent).not.toContain(t("missions.newMission.updateApp"));
    } finally { ui.unmount(); }
  });

  it("빈 목록에서 검색을 초기화하면 검색창에 작업을 만들 수 없는 이유를 연결한다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검색어");
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      reset.focus();
      click(reset);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("");
      const status = document.getElementById(search.getAttribute("aria-describedby") ?? "");
      expect(status?.getAttribute("role")).toBe("status");
      expect(status?.textContent).toBe(`${t("missions.list.empty")} · ${t("missions.newMission.updateApp")}`);
    } finally { ui.unmount(); }
  });

  it.each([null, 999])("목록 기능 미지원 시 모델 변경 대신 프로토콜(%s)에 맞는 복구 방법을 안내한다", async protocol => {
    resetWorkbench({ missionProtocol: protocol });
    const missionList = vi.fn()
      .mockRejectedValueOnce(new RpcClientError("CAPABILITY_UNSUPPORTED", "mission orchestration is disabled on this daemon"))
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([], [], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const message = ui.container.querySelector(".mission-error-message")?.textContent;
      expect(message).not.toContain(t("missions.error.code.capabilityUnsupported"));
      if (protocol === null) {
        expect(message).toContain("IYAGI_MISSION_PROTOCOL=0");
        expect(message).toContain("설정");
      } else {
        expect(message).toBe(t("missions.newMission.updateApp"));
      }
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(ui.container.querySelector(".mission-error-message")?.textContent).toBe(t("missions.sync.failed"));
      click(ui.container.querySelector('[data-action="retry"]')!);
      await flushAsync();
      expect(ui.container.querySelector(".mission-error-message")).toBeNull();
      expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]")?.disabled).toBe(false);
    } finally { ui.unmount(); }
  });

  it("데몬이 프로토콜을 선언하지 않으면(개발 빌드) 새 AI 작업 버튼은 사유와 함께 비활성", async () => {
    resetWorkbench({ missionProtocol: null });
    installListClient([]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const button = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-new]");
    expect(button?.disabled).toBe(true);
    expect(button?.title).toBe(t("missions.list.daemonUnavailable"));
    expect(ui.container.querySelector(".mission-list-empty")?.textContent).toContain(t("missions.list.daemonUnavailable"));
    const description = ui.container.querySelector("[type=search]")?.getAttribute("aria-describedby");
    expect(document.getElementById(description ?? "")?.textContent).toBe(
      `${t("missions.list.empty")} · ${t("missions.list.daemonUnavailable")}`,
    );
    ui.unmount();
  });

  it("보관됨은 고를 때 archived:true로 읽고, 보관 해제는 최신 revision으로 unarchive를 보낸 뒤 다시 읽는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", revision: "4", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(fake.listCalls.map((call) => call.archived)).toEqual([false]);

    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
    expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([archived.id]);

    click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
    await flushAsync();
    expect(fake.controlCalls).toHaveLength(1);
    expect(fake.controlCalls[0]).toMatchObject({ mission_id: archived.id, expected_revision: "4", action: "unarchive" });
    // 다시 읽은 목록에서 보관됨에는 없고, 전체에는 끝남으로 보인다.
    expect(rows(ui.container)).toHaveLength(0);
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    expect(ui.container.querySelector(`[data-testid=mission-list-group-finished] [data-mission-id="${archived.id}"]`)).not.toBeNull();
    ui.unmount();
  });

  it.each([[3, 1, 2], [3, 2, 1], [1, 0, null]] as const)(
    "보관 해제 포커스는 %i건 중 %i번 행이 사라지면 인접 작업이나 검색창으로 이동한다",
    async (count, index, next) => {
      const archived = Array.from({ length: count }, (_, i) =>
        fakeMission({ id: String(i), archived_at: "2026-09-13T02:00:00Z" }));
      installListClient([], archived);
      const ui = renderUi(<MissionList onClose={() => undefined} />);
      try {
        click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
        await flushAsync();
        const button = rows(ui.container)[index].querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
        button.focus();
        click(button);
        await flushAsync();
        expect(button.isConnected).toBe(false);
        const target = next === null ? ".mission-list-search" : `[data-mission-id="${next}"] .mission-list-open`;
        expect(document.activeElement).toBe(ui.container.querySelector(target));
      } finally { ui.unmount(); }
    },
  );

  it("보관 해제 포커스는 응답 전에 사용자가 선택한 검색창을 벗어나지 않는다", async () => {
    const archived = ["a", "b"].map(id => fakeMission({ id, archived_at: "2026-09-13T02:00:00Z" }));
    installListClient([], archived);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      button.focus();
      click(button);
      search.focus();
      await flushAsync();
      expect(button.isConnected).toBe(false);
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it("보관 해제 포커스는 실패 후 같은 버튼에 유지된다", async () => {
    const mission = fakeMission({ archived_at: "2026-09-13T02:00:00Z" });
    installListClient([], [mission], { missionControl: async () => { throw new RpcClientError("INTERNAL", "failed"); } });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      button.focus();
      click(button);
      await flushAsync();
      expect(ui.container.querySelector("[data-action=retry]")).not.toBeNull();
      expect(button.disabled).toBe(false);
      expect(document.activeElement).toBe(button);
    } finally { ui.unmount(); }
  });

  it("보관 해제 실패 후 다른 화면에서 복구되면 전체 목록에 이전 오류와 재시도를 남기지 않는다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", revision: "4", archived_at: "2026-09-13T02:00:00Z" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("INTERNAL", "unarchive failed"));
    installListClient([], [archived], { missionControl: control });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const button = ui.container.querySelector<HTMLButtonElement>(".mission-list-unarchive")!;
      click(button);
      await flushAsync();
      expect(button.disabled).toBe(false);
      expect(rows(ui.container)[0].querySelector('[role="alert"]')?.textContent).toBeTruthy();
      expect(rows(ui.container)[0].querySelector("[data-action=retry]")).not.toBeNull();

      act(() => upsertMissionSummaries([{ ...archived, archived_at: null, revision: "5" }]));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const [restored] = rows(ui.container);
      expect(restored.dataset.missionId).toBe(archived.id);
      expect(restored.querySelector('[role="alert"]')).toBeNull();
      expect(restored.querySelector("[data-action=retry]")).toBeNull();
      expect(control).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); }
  });

  it("보관 해제 후 전체 목록을 다시 읽는 동안 기존 행을 유지하고 갱신 중임을 알린다", async () => {
    const active = fakeMission({ id: "active", title: "배포 검토" });
    const archived = fakeMission({ id: "archived", archived_at: "2026-09-13T02:00:00Z" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [active], next_cursor: null })
      .mockResolvedValueOnce({ items: [archived], next_cursor: null })
      .mockImplementationOnce(async () => {
        await pending;
        return { items: [active, { ...archived, archived_at: null, revision: "10" }], next_cursor: null };
      })
      .mockResolvedValueOnce({ items: [], next_cursor: null });
    installListClient([active], [archived], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const region = ui.container.querySelector('#mission-list-status[role="status"]');
    try {
      expect(region?.textContent).toBe(t("missions.list.loading"));
      await flushAsync();
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-unarchive]"));
      await flushAsync();
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([active.id]);
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 전체 · 검색 결과 1개`);
      const activeList = () => ui.container.querySelector('[data-testid=mission-list-group-active] [role="list"]');
      expect(activeList()?.getAttribute("aria-busy")).toBe("true");
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "배포");
      expect(region?.textContent).toContain(t("missions.list.loading"));
      expect(region?.textContent).toContain("배포 · 검색 결과 1개");
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      expect(region?.textContent).toContain("진행 중 · 배포 · 검색 결과 1개");
      setValue(search, "검토");
      expect(region?.textContent).toContain("진행 중 · 검토 · 검색 결과 1개");
      setValue(search, "");
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 진행 중 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 전체 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]"));
      expect(region?.textContent).toBe(`${t("missions.list.loading")} · 진행 중 · 검색 결과 1개`);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      await act(async () => { finish(); });
      expect(region?.textContent).not.toContain(t("missions.list.loading"));
      expect(activeList()?.getAttribute("aria-busy")).toBe("false");
      expect(region?.textContent).toBe("검색 결과 2개");
      expect(rows(ui.container).map(row => row.dataset.missionId).sort()).toEqual([active.id, archived.id]);
    } finally {
      finish();
      ui.unmount();
    }
  });

  it("보관 해제 후 전체 목록 갱신 중이거나 실패하면 이전 빈 결과를 확정해 표시하지 않는다", async () => {
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" });
    let fail!: (error: Error) => void;
    const pending = new Promise<never>((_, reject) => { fail = reject; });
    const empty = { items: [], next_cursor: null };
    const missionList = vi.fn()
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ items: [archived], next_cursor: null })
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ items: [{ ...archived, archived_at: null, revision: "10" }], next_cursor: null });
    installListClient([], [archived], { missionList });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const all = ui.container.querySelector("[data-testid=mission-list-filter-all]")!;
    const expectNoEmptyResult = () => {
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.list.noMatch"));
      expect(all.querySelector(".mission-list-count")).toBeNull();
    };
    try {
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).not.toBeNull();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
      await flushAsync();
      click(all);
      expect(ui.container.textContent).toContain(t("missions.list.loading"));
      expectNoEmptyResult();
      fail(new RpcClientError("STORAGE_UNAVAILABLE", "list failed"));
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.error.code.storageUnavailable"));
      expectNoEmptyResult();
      click(ui.container.querySelector("[data-testid=mission-error-action]")!);
      await flushAsync();
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual([archived.id]);
      expect(all.querySelector(".mission-list-count")?.textContent).toBe("1");
    } finally { ui.unmount(); }
  });

  it("두 작업을 함께 보관 해제할 때 진행 상태와 실패 후 재시도를 행별로 유지한다", async () => {
    const archived = () => fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const first = archived();
    const second = archived();
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    const control = vi.fn(async (params: MissionControlParams): Promise<MutationResult> => {
      if (params.mission_id === first.id) await pending;
      throw new RpcClientError("INTERNAL", "unarchive failed");
    });
    const fake = installListClient([], [first, second], { missionControl: control });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const row = (id: string) => rows(ui.container).find(item => item.dataset.missionId === id)!;
    const button = (id: string) => row(id).querySelector<HTMLButtonElement>("[data-testid=mission-list-unarchive]")!;
    const retry = (id: string) => row(id).querySelector("[data-action=retry]");
    try {
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      click(button(first.id));
      click(button(second.id));
      await flushAsync();
      expect(button(first.id).disabled).toBe(true);
      expect(retry(second.id)).not.toBeNull();
      release();
      await flushAsync();
      expect(retry(first.id)).not.toBeNull();
      expect(retry(second.id)).not.toBeNull();
      control.mockImplementationOnce(async () => {
        fake.lists.archived = [second];
        fake.lists.active = [{ ...first, archived_at: null, revision: "6" }];
        return { mission_id: first.id, revision: "6", event_seq: "6", entity_ids: [first.id] };
      });
      click(retry(first.id));
      await flushAsync();
      expect(control.mock.calls.map(([params]) => params.mission_id)).toEqual([first.id, second.id, first.id]);
      expect(rows(ui.container).map(item => item.dataset.missionId)).toEqual([second.id]);
      expect(retry(second.id)).not.toBeNull();
    } finally {
      release();
      ui.unmount();
    }
  });

  it("보관 해제 후 첫 조회가 늦게 끝나도 최신 목록을 덮지 않는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const unarchived = { ...archived, archived_at: null, revision: "5" };
    const deferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((accept) => { resolve = accept; });
      return { promise, resolve };
    };
    const initial = deferred<Mission[]>();
    const refreshed = deferred<Mission[]>();
    let activeCalls = 0;
    let archivedCalls = 0;
    setMissionClient({
      missionList: (params: MissionListParams) => {
        if (!params.archived) {
          activeCalls += 1;
          const request = activeCalls === 1 ? initial.promise : refreshed.promise;
          return request.then(items => ({ items, next_cursor: null }));
        }
        archivedCalls += 1;
        return Promise.resolve({ items: archivedCalls === 1 ? [archived] : [], next_cursor: null });
      },
      missionControl: async (params: MissionControlParams): Promise<MutationResult> => ({
        mission_id: params.mission_id, revision: "5", event_seq: "9", entity_ids: [params.mission_id],
      }),
    } as unknown as DaemonClient);

    const ui = renderUi(<MissionList onClose={() => undefined} />);
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-unarchive]")!);
    await flushAsync();
    expect(activeCalls).toBe(2);

    await act(async () => { refreshed.resolve([unarchived]); await refreshed.promise; });
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
    expect(ui.container.querySelector(`[data-mission-id="${archived.id}"]`)).not.toBeNull();

    await act(async () => { initial.resolve([]); await initial.promise; });
    await flushAsync();
    expect(ui.container.querySelector(`[data-mission-id="${archived.id}"]`)).not.toBeNull();
    ui.unmount();
  });
});

describe("MissionList 다시 그리기", () => {
  it("3,000건 제목순 목록에서 목록 밖 요약은 재정렬하지 않고 목록 안 제목 변경은 반영한다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 3000 }, (_, i) => ({
      ...fakeMission({ id: `m-${i}` }),
      get title() {
        reads++;
        return `작업 ${i * 719 % 3000}`;
      },
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
      expect(rows(ui.container)[0].dataset.missionId).toBe("m-0");
      const outside = fakeMission({ id: "outside" });
      reads = 0;
      for (const revision of ["10", "11", "12"]) {
        act(() => upsertMissionSummaries([{ ...outside, revision }]));
      }
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...missions[1], title: "작업 0", revision: "99" }]));
      expect(rows(ui.container)[1].dataset.missionId).toBe("m-1");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("500건을 새 객체로 다시 받으면 실제로 달라진 요약만 다시 그린다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i), title: `배포 ${i}` }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const rendered = vi.spyOn(missionStatus, "isFinishedMissionState");
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      rendered.mockClear();
      const response = JSON.stringify(missions);
      // IPC 응답의 필드 순서만 달라져도 같은 요약은 기존 행을 재사용한다.
      const reordered = JSON.stringify(missions.map(({ title, ...rest }) => ({ ...rest, title })));
      for (let i = 0; i < 5; i++) {
        const incoming = JSON.parse(i % 2 ? response : reordered) as Mission[];
        incoming[0].revision = String(10 + i);
        incoming[0].state = i % 2 ? "running" : "paused";
        act(() => upsertMissionSummaries(incoming));
        expect(rendered).toHaveBeenCalledTimes(i + 1);
      }
      expect(ui.container.querySelector('[data-mission-id="0"] .mission-list-toggle')?.textContent)
        .toBe(t("missions.control.resume"));
      act(() => upsertMissionSummaries([{ ...missions[1], title: "같은 버전의 새 제목" }]));
      expect(ui.container.querySelector('[data-mission-id="1"] .mission-list-title')?.textContent)
        .toBe("같은 버전의 새 제목");
    } finally {
      rendered.mockRestore();
      ui.unmount();
    }
  });

  it("500건에서 탭 하나를 열고 닫을 때 열린 탭 표시가 바뀐 행만 다시 만든다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i) }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      const tab: TabState = { kind: "mission", id: "tab-42", missionId: "42", title: "" };
      for (const open of [true, false]) {
        jsx.mockClear();
        act(() => useWorkbenchStore.setState({ tabs: open ? [tab] : [] }));
        const badge = ui.container.querySelector('[data-mission-id="42"] .mission-list-tab-open');
        expect(!!badge).toBe(open);
        expect(jsx.mock.calls.filter(([type]) => type === "li").length).toBe(1);
      }
    } finally {
      jsx.mockRestore();
      ui.unmount();
    }
  });

  it("500건에서 상태 한 건을 변경하면 해당 목록 행 요소만 다시 만든다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i), state: "running" }));
    installListClient(missions);
    const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      jsx.mockClear();
      act(() => upsertMissionSummaries([{ ...missions[0], state: "paused", revision: "99" }]));
      expect(ui.container.querySelector('[data-mission-id="0"] .mission-list-toggle')?.textContent)
        .toBe(t("missions.control.resume"));
      expect(jsx.mock.calls.filter(([type]) => type === "li")).toHaveLength(1);
    } finally {
      jsx.mockRestore();
      ui.unmount();
    }
  });

  it.each([[900, 4], [1800, 15]])("높이 %ipx의 첫 묶음은 그룹 순서와 그룹별 전체 건수를 유지한다", async (height, activeCount) => {
    const viewport = vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"),
      open_decision_count: i >= 490 ? 1 : 0,
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const expected = [...missions.slice(490), ...missions.slice(0, activeCount)];
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(expected.map(item => item.id));
      expect(ui.container.querySelector(".group-active h3 .mission-list-count")?.textContent).toBe("490");
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "로그인");
      expect(rows(ui.container)).toHaveLength(500);
    } finally {
      ui.unmount();
      frame.mockRestore();
      viewport.mockRestore();
    }
  });

  it("목록이 오기 전 요약 갱신은 로딩 화면을 다시 그리지 않고 첫 행에 반영한다", async () => {
    const mission = fakeMission();
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    installListClient([], [], { missionList: async () => {
      await pending;
      return { items: [mission], next_cursor: null };
    } });
    const commit = vi.fn();
    const ui = renderUi(<Profiler id="list" onRender={commit}><MissionList onClose={() => undefined} /></Profiler>);
    try {
      await flushAsync();
      commit.mockClear();
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", title: "최신 제목" }]));
      expect(commit).not.toHaveBeenCalled();
      resolve();
      await flushAsync();
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe("최신 제목");
      act(() => upsertMissionSummaries([{ ...mission, revision: "7", title: "후속 갱신" }]));
      expect(ui.container.querySelector(".mission-list-title")?.textContent).toBe("후속 갱신");
    } finally { ui.unmount(); }
  });

  it.each([
    ["다음 프레임", 900, 14], ["즉시 End 키", 900, 14],
    ["다음 프레임", 1800, 25], ["즉시 End 키", 1800, 25],
  ] as const)("500건의 첫 화면 이후 %s에서 전체 목록을 순서대로 표시한다 (%ipx)", async (trigger, height, count) => {
    const viewport = vi.spyOn(window, "innerHeight", "get").mockReturnValue(height);
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: String(i).padStart(3, "0") }));
    const lastPath = vi.fn(() => "/work/last");
    missions[499] = { ...missions[499], get repository_path() { return lastPath(); } };
    installListClient(missions);
    const frames: FrameRequestCallback[] = [];
    const frame = vi.spyOn(window, "requestAnimationFrame").mockImplementation(callback => frames.push(callback));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(count);
      // 검색어가 없으면 첫 화면 밖의 작업은 검색용 경로도 읽지 않는다.
      expect(lastPath).not.toHaveBeenCalled();
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent).toBe("500");
      const first = ui.container.querySelector<HTMLButtonElement>(".mission-list-open")!;
      first.focus();
      if (trigger === "다음 프레임") {
        await act(async () => { frames.splice(0).forEach(callback => callback(16)); });
        expect(rows(ui.container)).toHaveLength(500);
        expect(document.activeElement).toBe(first);
      }
      pressKey(first, "End");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(missions.map(item => item.id));
      expect(document.activeElement?.closest("li")?.dataset.missionId).toBe("499");
    } finally {
      ui.unmount();
      frame.mockRestore();
      viewport.mockRestore();
    }
  });

  it("3,000건 첫 묶음 끝에서 아래 방향키는 다음 묶음만 붙이고 다음 행에 초점을 둔다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({ id: String(i).padStart(4, "0") })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const first = rows(ui.container);
      const last = first[first.length - 1].querySelector<HTMLButtonElement>(".mission-list-open")!;
      last.focus();
      pressKey(last, "ArrowDown");
      const expanded = rows(ui.container);
      expect(expanded).toHaveLength(250);
      expect(document.activeElement).toBe(expanded[first.length].querySelector(".mission-list-open"));
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("500건의 첫 화면에서 한 건을 검색하면 나머지 행을 숨기기 위해 DOM에 붙이지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i), title: i === 499 ? "결제 확인" : "배송 확인",
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const initial = rows(ui.container).length;
      expect(initial).toBeLessThanOrEqual(25);
      setValue(search, "결제");
      expect(rows(ui.container)).toHaveLength(1);
      expect(rows(ui.container)[0].dataset.missionId).toBe("499");
      setValue(search, "일치하지 않음");
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(initial);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 검색 중 한 건의 경로가 바뀌면 그 행만 다시 검사한다", async () => {
    const missions = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    }));
    installListClient(missions);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "project-2999");
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(ids()).toEqual(["2999"]);
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        act(() => upsertMissionSummaries([{ ...missions[0], revision: "200", repository_path: "/work/project-2999" }]));
        expect(includes.mock.calls.filter(([text]) => text === "project-2999")).toHaveLength(2);
      } finally {
        includes.mockRestore();
      }
      expect(ids().sort()).toEqual(["0", "2999"]);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "201" }]));
      expect(ids()).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 일치하는 결과가 없으면 제목과 전체 경로만 한 번씩 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "project-missing");
        expect(includes.mock.calls.filter(([text]) => text === "project-missing")).toHaveLength(6000);
      } finally {
        includes.mockRestore();
      }
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "PROJECT-2999");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 경로 검색에서 오타를 지우고 직전 검색어로 돌아가면 전체 목록을 다시 검사하지 않는다", async () => {
    const items = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `작업 ${i}`, repository_path: `/work/services/project-${i}`, revision: "1",
    }));
    installListClient(items);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent;
      setValue(search, "/work/services");
      expect(count()).toBe("3000");
      setValue(search, "/work/servicesx");
      expect(count()).toBe("0");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/services");
        expect(includes.mock.calls.filter(([text]) => text === "/work/services").length).toBeLessThanOrEqual(1);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("3000");
      setValue(search, "/work/servicesx");
      act(() => upsertMissionSummaries([{ ...items[0], repository_path: "/other", revision: "2" }]));
      setValue(search, "/work/services");
      expect(count()).toBe("2999");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 모두에 일치한 경로 검색어를 줄이면 제목과 경로를 다시 검사하지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `배포 검토 ${i}`, repository_path: `/work/services/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "/work/services");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/service");
        expect(includes.mock.calls.filter(([text]) => text === "/work/service").length).toBeLessThanOrEqual(1);
      } finally {
        includes.mockRestore();
      }
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("/work/service · ");
      expect(ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent).toBe("3000");
      setValue(search, "project-2999");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2999"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건 중 2,990건에 일치한 경로 검색어를 줄이면 이전에 제외된 10건만 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: `작업 ${i}`,
      repository_path: i % 300 ? "/work/services" : i % 600 ? "/work/service" : "/other",
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-all] .mission-list-count")?.textContent;
      setValue(search, "/work/services");
      expect(count()).toBe("2990");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "/work/service");
        expect(includes.mock.calls.filter(([text]) => text === "/work/service").length).toBeLessThanOrEqual(21);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("2995");
      setValue(search, "/work/services");
      expect(count()).toBe("2990");
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 검색어 앞에 문구를 추가하면 직전 결과 10건만 검사한다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: i < 5 ? "배포 검토" : i < 10 ? "설계 검토" : "구현",
      repository_path: `/work/project-${i}`,
    })));
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(1);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검토");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "배포 검토");
        expect(includes.mock.calls.filter(([text]) => text === "배포 검토").length).toBeLessThanOrEqual(20);
      } finally {
        includes.mockRestore();
      }
      expect(rows(ui.container).map(row => row.dataset.missionId).sort()).toEqual(["0", "1", "2", "3", "4"]);
    } finally {
      ui.unmount();
      frame.mockRestore();
    }
  });

  it("3,000건에서 검색 결과를 10건에서 1건으로 좁힐 때 숨긴 행을 다시 순회하지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i), title: (i < 10 ? "결제" : "배송") + i,
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      for (let i = 0; i < 3; i++) await act(async () => { vi.advanceTimersByTime(16); });
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const block = ui.container.querySelector<HTMLElement>(".mission-list-rows")!;
      expect(block.children.length).toBe(3000);
      setValue(search, "결제");
      const visible = () => block.querySelectorAll<HTMLElement>(".mission-list-row:not([hidden])");
      expect(visible()).toHaveLength(10);
      const reads = vi.spyOn(Element.prototype, "children", "get");
      try {
        setValue(search, "결제1");
        expect(reads.mock.contexts.filter(element => element === block)).toHaveLength(0);
      } finally { reads.mockRestore(); }
      expect([...visible()].map(row => row.dataset.missionId)).toEqual(["1"]);
      // 처음 찾은 10건 안에서 대상을 바꾸거나 검색어를 줄여도 전체 DOM을 읽지 않는다.
      const revisit = vi.spyOn(Element.prototype, "children", "get");
      try {
        const includes = vi.spyOn(String.prototype, "includes");
        try {
          setValue(search, "결제2");
          const comparisons = includes.mock.calls.filter(([text]) => text === "결제2").length;
          // 기존 10건의 제목과 저장소 경로만 비교한다.
          expect(comparisons).toBeLessThanOrEqual(20);
        } finally { includes.mockRestore(); }
        expect([...visible()].map(row => row.dataset.missionId)).toEqual(["2"]);
        setValue(search, "결제");
        expect(revisit.mock.contexts.filter(element => element === block).length).toBe(0);
      } finally { revisit.mockRestore(); }
      expect(visible()).toHaveLength(10);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("3,000건을 표시한 뒤 검색한 10건을 정렬할 때 숨긴 행을 다시 만들지 않는다", async () => {
    installListClient(Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i).padStart(4, "0"), title: `${i % 300 ? "배송" : "결제"} 작업 ${i * 719 % 3000}`,
      updated_at: new Date(1700000000000 + i * 1000).toISOString(),
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const frame = () => act(async () => { vi.advanceTimersByTime(16); });
    try {
      await flushAsync();
      await frame();
      expect(rows(ui.container)).toHaveLength(250);
      await frame();
      // 나머지 2,750행을 한 번에 DOM에 붙이지 않는다.
      expect(rows(ui.container).length).toBeGreaterThan(250);
      expect(rows(ui.container).length).toBeLessThan(3000);
      await frame();
      expect(rows(ui.container).length).toBe(3000);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      // 한 묶음의 부분 검색은 표시 여부를 정할 때 각 미션을 한 번만 검사한다.
      const originalHas = Set.prototype.has;
      let checks = 0;
      Set.prototype.has = function (value) {
        if (this.size === 10 && typeof value?.title === "string") checks++;
        return originalHas.call(this, value);
      };
      try {
        setValue(search, "결제");
      } finally {
        Set.prototype.has = originalHas;
      }
      expect(checks).toBeLessThanOrEqual(3000);
      const original = new Set(rows(ui.container));
      expect([...original].filter(row => !row.closest("[hidden]"))).toHaveLength(10);
      const hiddenReads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      const rendered = vi.spyOn(missionStatus, "isFinishedMissionState");
      try {
        setValue(sort, "title");
        await frame();
        expect(rendered.mock.calls.length).toBe(0);
        expect(rows(ui.container).filter(row => !original.has(row)).length).toBeLessThanOrEqual(10);
        expect(hiddenReads.mock.contexts.filter(el => original.has(el as HTMLElement)).length).toBe(0);
      } finally {
        rendered.mockRestore();
        hiddenReads.mockRestore();
      }
      const titles = rows(ui.container).filter(row => !row.closest("[hidden]"))
        .map(row => row.querySelector(".mission-list-title")?.textContent);
      expect(titles).toEqual(Array.from({ length: 10 }, (_, i) => `결제 작업 ${i * 300}`));
      const sorted = rows(ui.container);
      setValue(search, "");
      await frame();
      await frame();
      expect(rows(ui.container).every((row, index) => row === sorted[index])).toBe(true);
      expect(rows(ui.container).length).toBe(3000);
      expect(rows(ui.container).every(row => !row.closest("[hidden]"))).toBe(true);
      const ordered = rows(ui.container).map(row => row.querySelector(".mission-list-title")!.textContent);
      expect(ordered).toEqual([...ordered].sort(new Intl.Collator("ko", { numeric: true }).compare));
      // 정렬 후에도 같은 행에 실시간 변경이 반영되고 다시 정렬하면 초점이 그 행을 따라간다.
      const first = sorted[0];
      const open = first.querySelector<HTMLButtonElement>(".mission-list-open")!;
      open.focus();
      const id = first.dataset.missionId!;
      act(() => upsertMissionSummaries([fakeMission({
        id, revision: "99", title: "첫 작업", updated_at: new Date(1700000000000).toISOString(),
      })]));
      expect(first.querySelector(".mission-list-title")?.textContent).toBe("첫 작업");
      setValue(sort, "updated");
      expect(rows(ui.container).at(-1)).toBe(first);
      expect(document.activeElement).toBe(open);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("3,000건을 준비하는 동안 검색과 필터 변경은 최신 결과의 첫 묶음만 만든다", async () => {
    const missions = Array.from({ length: 3000 }, (_, i) => fakeMission({
      id: String(i).padStart(4, "0"), title: (i % 2 ? "검토 " : "배포 ") + i, open_decision_count: i % 4 === 3 ? 1 : 0,
    }));
    installListClient(missions);
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "배포");
      expect(rows(ui.container).length).toBeLessThanOrEqual(25);
      expect(status.textContent).toContain("1500개 중");
      setValue(search, "검토");
      click(ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-active]")!);
      const shown = rows(ui.container);
      expect(shown.length).toBeLessThanOrEqual(25);
      expect(shown.map(row => row.dataset.missionId)).toEqual(missions.filter((_, i) => i % 4 === 1).slice(0, shown.length).map(m => m.id));
      expect(status.textContent).toContain("750개 중");
      setValue(search, "없는 작업");
      expect(rows(ui.container)).toHaveLength(0);
      expect(status.textContent).toContain(t("missions.list.noMatch"));
      setValue(search, "검토 2997");
      pressKey(search, "ArrowDown");
      const first = ui.container.querySelector<HTMLButtonElement>(".mission-list-open")!;
      expect(document.activeElement).toBe(first);
      await act(async () => { vi.advanceTimersByTime(32); });
      expect(status.textContent).toContain("검색 결과 1개");
      expect(document.activeElement).toBe(first);
      expect(rows(ui.container).length).toBe(1);
      setValue(search, "");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(250);
      expect(status.textContent).toContain("2250개 중");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(1500);
      setValue(search, "검토 2997");
      expect(rows(ui.container).map(row => row.dataset.missionId)).toEqual(["2997"]);
      pressKey(search, "Escape");
      // 중간 묶음을 이미 지웠다면 검색 초기화 한 번에 1,500행을 다시 붙이지 않는다.
      expect(rows(ui.container).length).toBeLessThanOrEqual(250);
      expect(status.textContent).toContain("2250개 중");
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(1500);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("500건 검색 중에는 상태를 재분류하지 않고 갱신된 작업만 다시 분류한다", async () => {
    const missions = Array.from({ length: 500 }, (_, i) => fakeMission({ id: `m-${i}`, title: `deploy ${i}` }));
    installListClient(missions);
    const classify = vi.spyOn(missionStatus, "missionListGroup");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(500);
      expect(classify).toHaveBeenCalled();
      classify.mockClear();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      for (const query of ["d", "de", "dep", "depl", "deplo", "deploy"]) setValue(search, query);
      expect(classify).toHaveBeenCalledTimes(0);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "99", open_decision_count: 1 }]));
      expect(classify).toHaveBeenCalledTimes(1);
      const decision = ui.container.querySelector<HTMLElement>(".group-decision")!;
      expect(rows(decision).map(row => row.dataset.missionId)).toEqual(["m-0"]);
      expect(rows(ui.container.querySelector<HTMLElement>(".group-active")!)).toHaveLength(499);
    } finally {
      classify.mockRestore();
      ui.unmount();
    }
  });

  it("작업 한 건이 갱신돼도 나머지 299건의 저장소 경로를 다시 정규화하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 300 }, (_, i) => ({
      ...fakeMission({ id: `m-${i}` }),
      get repository_path() {
        if (i !== 0) reads++;
        return `/work/배포-${i}`;
      },
    }));
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(300);
      expect(reads).toBeGreaterThan(0);
      reads = 0;
      for (let i = 0; i < 10; i++) {
        act(() => upsertMissionSummaries([{ ...missions[0], revision: String(i + 10), repository_path: `/new/${i}` }]));
      }
      expect(reads).toBe(0);
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "/new/9");
      expect(rows(ui.container).filter(row => !row.closest("[hidden]")).map(row => row.dataset.missionId)).toEqual(["m-0"]);
    } finally {
      ui.unmount();
    }
  });

  it("500건을 필터로 숨기면 키보드 탐색에서 제외하고 전체로 돌아오면 기존 행을 재사용한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      click(ui.container.querySelector("[data-testid=mission-list-filter-finished]")!);
      expect(rows(ui.container).filter(row => !row.closest("[hidden]"))).toHaveLength(0);
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(search);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("보관함을 처음 열고 전체로 돌아와도 500개 행을 다시 만들지 않는다", async () => {
    const archived = fakeMission({ archived_at: "2026-09-13T02:00:00Z" });
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({ title: `작업 ${i}` })), [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const visible = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible.map(row => row.dataset.missionId)).toEqual([archived.id]);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(visible[0].querySelector(".mission-list-open"));
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("전체에서는 보관된 작업을 탐색하지 않고 보관함 재진입 시 800개 행을 재사용한다", async () => {
    const active = Array.from({ length: 200 }, () => fakeMission());
    const archived = Array.from({ length: 800 }, () => fakeMission({
      state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z",
    }));
    const client = installListClient(active, archived);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector("[data-testid=mission-list-filter-archived]");
      click(filter);
      await flushAsync();
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const before = visible();
      expect(before).toHaveLength(800);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const current = visible();
      expect(current).toHaveLength(200);
      const first = current[0].querySelector<HTMLButtonElement>(".mission-list-open")!;
      first.focus();
      pressKey(first, "End");
      expect(document.activeElement).toBe(current[199].querySelector(".mission-list-open"));
      click(filter);
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
      expect(client.listCalls.map(call => call.archived)).toEqual([false, true]);
    } finally {
      ui.unmount();
    }
  });

  it("검색을 좁힐 때 이전 일치 행만 검사하고 보관함 개수와 갱신된 작업을 반영한다", async () => {
    const missions = Array.from({ length: 1000 }, (_, i) => fakeMission({
      title: i % 10 ? "배포" : i % 20 ? "검토-기타" : "검토-대상",
      archived_at: i < 200 ? null : "2026-09-13T02:00:00Z",
    }));
    installListClient(missions.slice(0, 200), missions.slice(200));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const archive = ui.container.querySelector("[data-testid=mission-list-filter-archived]")!;
      click(archive);
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => archive.querySelector(".mission-list-count")!.textContent;
      setValue(search, "검토");
      expect(count()).toBe("80");
      const includes = vi.spyOn(String.prototype, "includes");
      try {
        setValue(search, "검토-대상");
        // 직전 결과 100개에 대해 제목과 경로만 확인한다.
        expect(includes.mock.calls.filter(([text]) => text === "검토-대상").length).toBeLessThanOrEqual(200);
      } finally {
        includes.mockRestore();
      }
      expect(count()).toBe("40");
      act(() => upsertMissionSummaries([{ ...missions[201], revision: "99", title: "검토-대상" }]));
      expect(count()).toBe("41");
      setValue(search, "검토");
      expect(count()).toBe("81");
      click(archive);
      const results = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(results).toHaveLength(81);
      search.focus();
      pressKey(search, "ArrowDown");
      const first = results[0].querySelector<HTMLButtonElement>(".mission-list-open")!;
      expect(document.activeElement).toBe(first);
      pressKey(first, "End");
      expect(document.activeElement).toBe(results[80].querySelector(".mission-list-open"));
      setValue(search, "");
      expect(count()).toBe("800");
      expect(rows(ui.container).filter(row => !row.closest("[hidden]"))).toHaveLength(800);
    } finally {
      ui.unmount();
    }
  });

  it("전체와 진행 중 필터를 오갈 때 계속 표시되는 작업 행을 재사용한다", async () => {
    installListClient([
      fakeMission({ title: "결정 대기", open_decision_count: 1 }),
      ...Array.from({ length: 150 }, (_, i) => fakeMission({ title: `작업 ${i}` })),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const active = rows(ui.container.querySelector<HTMLElement>(".group-active")!);
      expect(active).toHaveLength(150);
      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      expect(rows(ui.container)).toHaveLength(150);
      expect(ui.container.querySelector(".group-active h3.mission-list-result-count")).not.toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
      expect(rows(ui.container)).toHaveLength(151);
      expect(ui.container.querySelector(".group-active h3:not(.mission-list-result-count)")).not.toBeNull();
      expect(active.every(row => row.isConnected)).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("검색 중 상태 필터만 바꾸면 행별 숨김을 유지하고 다시 표시할 때 최신 검색어를 반영한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 5 ? "인증" : "배포",
      state: i % 2 ? "completed" : "running",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const observer = new MutationObserver(() => {});
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const filter = (name: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${name}]`)!);
      setValue(search, "배포");
      expect(visible()).toHaveLength(100);
      observer.observe(ui.container, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
      filter("finished");
      expect(visible()).toHaveLength(50);
      filter("active");
      expect(visible()).toHaveLength(50);
      const writes = observer.takeRecords().filter(record => record.target instanceof HTMLLIElement);
      expect(writes.length).toBe(0);
      setValue(search, "인증");
      filter("all");
      expect(visible()).toHaveLength(400);
      expect(visible().every(row => row.querySelector(".mission-list-title")?.textContent === "인증")).toBe(true);
    } finally {
      observer.disconnect();
      ui.unmount();
    }
  });

  it("2,000건 중 완료 그룹만 검색 결과가 달라지면 진행 중인 행을 다시 순회하지 않는다", async () => {
    installListClient(Array.from({ length: 2000 }, (_, i) => fakeMission({
      id: String(i), state: i < 1600 ? "running" : "completed",
      title: (i % 2 ? "인증" : i >= 1600 && i % 4 ? "배포 문서" : "배포 검토") + " " + i,
      repository_path: "/work/services/project-" + i,
    })));
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      for (let i = 0; i < 2; i++) await act(async () => { vi.advanceTimersByTime(16); });
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = (group: string) => ui.container.querySelectorAll(
        `.mission-list-section.group-${group} .mission-list-row:not([hidden])`,
      ).length;
      setValue(search, "배포");
      expect(visible("active")).toBe(800);
      expect(visible("finished")).toBe(200);
      const active = ui.container.querySelector<HTMLElement>(".group-active .mission-list-rows")!;
      const reads = vi.spyOn(Element.prototype, "children", "get");
      try {
        setValue(search, "배포 검");
        expect(reads.mock.contexts.filter(element => element === active).length).toBe(0);
      } finally { reads.mockRestore(); }
      expect(visible("active")).toBe(800);
      expect(visible("finished")).toBe(100);
      setValue(search, "인증");
      expect(active.querySelector(".mission-list-row:not([hidden])")?.textContent).toContain("인증");
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("검색어를 줄여도 일치 항목이 같으면 500개 행의 숨김 상태를 다시 읽지 않는다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 5 ? "인증 개선" : "배포 검토",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "배포 검토");
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible()).toHaveLength(100);
      const reads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      try {
        setValue(search, "배포 검");
        expect(reads.mock.contexts.filter(el => el instanceof HTMLLIElement)).toHaveLength(0);
      } finally {
        reads.mockRestore();
      }
      expect(visible()).toHaveLength(100);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain("배포 검 · 검색 결과 100개");
      setValue(search, "인증");
      expect(visible()).toHaveLength(400);
    } finally { ui.unmount(); }
  });

  it("500건 검색을 좁힐 때 새로 제외된 25개 행만 숨긴다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 10 ? "배포" : i % 20 ? "검토 보류" : "검토 완료",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const observer = new MutationObserver(() => {});
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      setValue(search, "검토");
      expect(visible()).toHaveLength(50);
      observer.observe(ui.container, { subtree: true, attributes: true, attributeFilter: ["hidden"] });
      const reads = vi.spyOn(HTMLElement.prototype, "hidden", "get");
      try {
        setValue(search, "검토 완료");
        expect(reads.mock.contexts.filter(el => el instanceof HTMLLIElement).length).toBeLessThanOrEqual(25);
      } finally {
        reads.mockRestore();
      }
      expect(visible()).toHaveLength(25);
      const writes = observer.takeRecords().filter(record => (record.target as Element).matches(".mission-list-row"));
      expect(writes.length).toBe(25);
      setValue(search, "검토");
      expect(visible()).toHaveLength(50);
      setValue(search, "");
      expect(visible()).toHaveLength(500);
    } finally {
      observer.disconnect();
      ui.unmount();
    }
  });

  it("500건 중 여러 묶음에 흩어진 검색 결과만 탐색하고 초기화할 때 모든 행을 재사용한다", async () => {
    installListClient(Array.from({ length: 500 }, (_, i) => fakeMission({
      id: String(i).padStart(3, "0"), title: i % 10 === 5 ? "검토" : "배포",
    })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const before = rows(ui.container);
      expect(before).toHaveLength(500);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "검토");
      const visible = rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible).toHaveLength(50);
      search.focus();
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(visible[0].querySelector(".mission-list-open"));
      setValue(search, "");
      expect(before.every(row => row.isConnected && !row.closest("[hidden]"))).toBe(true);
    } finally {
      ui.unmount();
    }
  });

  it("긴 목록에서 단일 결과와 무결과를 오갈 때 다시 만드는 행을 제한하고 숨긴 행도 새 언어로 복원한다", async () => {
    installListClient(Array.from({ length: 200 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      const before = new Set(rows(ui.container));
      const status = visible()[0].querySelector(".mission-list-status")!.textContent;
      setValue(search, "작업 199");
      expect(visible()).toHaveLength(1);
      setValue(search, "없는 작업");
      expect(visible()).toHaveLength(0);
      expect(rows(ui.container).filter(row => !before.has(row)).length).toBeLessThan(25);
      act(() => useI18nStore.setState({ language: "en" }));
      setValue(search, "작업 199");
      expect(visible()[0].querySelector(".mission-list-title")!.textContent).toBe("작업 199");
      setValue(search, "");
      expect(visible()).toHaveLength(200);
      expect(visible().every(row => row.querySelector(".mission-list-status")!.textContent !== status)).toBe(true);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("검색 초기화로 복원한 행은 언어를 따로 구독하지 않고 목록의 언어 변경을 반영한다", async () => {
    installListClient(Array.from({ length: 40 }, (_, i) => fakeMission({ title: `작업 ${i}` })));
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const subscribe = vi.spyOn(useI18nStore, "subscribe");
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "작업 39");
      expect(rows(ui.container)).toHaveLength(1);
      subscribe.mockClear();
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(40);
      expect(subscribe).not.toHaveBeenCalled();
      const statuses = () => rows(ui.container).map(row => row.querySelector(".mission-list-status")!.textContent);
      const korean = statuses();
      act(() => useI18nStore.setState({ language: "en" }));
      expect(statuses().every((status, i) => status !== korean[i])).toBe(true);
    } finally {
      subscribe.mockRestore();
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it("연속 검색은 저장소 경로를 다시 읽지 않고 작업이 갱신되면 새 경로를 검색한다", async () => {
    let reads = 0;
    const mission = {
      ...fakeMission({ title: "보고서" }),
      get repository_path() {
        reads++;
        return "/work/배포".normalize("NFD");
      },
    };
    installListClient([mission]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "WORK");
      reads = 0;
      setValue(search, "work/배");
      setValue(search, "work/배포");
      expect(rows(ui.container)).toHaveLength(1);
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", repository_path: "/work/new" }]));
      expect(rows(ui.container)).toHaveLength(0);
      setValue(search, "NEW");
      expect(rows(ui.container)).toHaveLength(1);
    } finally {
      ui.unmount();
    }
  });

  it.each(["검색", "정렬"])("제목 없는 작업은 화면에 표시된 기본 제목으로 %s한다", async mode => {
    installListClient([
      fakeMission({ id: "untitled", title: "", repository_path: "/work/demo" }),
      fakeMission({ id: "named", title: "A", repository_path: "/work/other" }),
    ]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      if (mode === "정렬") {
        setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
        expect(ids()).toEqual(["named", "untitled"]);
      } else {
        const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
        setValue(search, t("missions.tabTitle"));
        expect(ids()).toEqual(["untitled"]);
        act(() => useI18nStore.setState({ language: "en" }));
        expect(ids()).toEqual([]);
        setValue(search, "AI mission");
        expect(ids()).toEqual(["untitled"]);
        setValue(search, "");
        expect(ids()).toHaveLength(2);
      }
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });

  it.each([["ko", "제목 오름차순"], ["en", "Title (ascending)"]] as const)(
    "검색창에서 Shift+Tab으로 이동한 정렬 선택란의 제목 방향이 실제 행 순서와 일치한다 (%s)", async (language, label) => {
      const previous = useI18nStore.getState().language;
      useI18nStore.setState({ language });
      installListClient([fakeMission({ id: "a", title: "Task 10" }), fakeMission({ id: "b", title: "Task 2" })]);
      const ui = renderUi(<MissionList onClose={() => undefined} />);
      try {
        await flushAsync();
        const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
        const select = dialog.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        dialog.querySelector<HTMLInputElement>("[type=search]")!.focus();
        keepTabInModal(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true }), dialog, null, true);
        expect(document.activeElement).toBe(select);
        expect(select.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }))).toBe(true);
        // happy-dom은 네이티브 선택란의 End 기본 동작을 수행하지 않는다.
        setValue(select, "title");
        expect(rows(dialog).map(row => row.dataset.missionId)).toEqual(["b", "a"]);
        expect(select.selectedOptions[0].textContent).toBe(label);
      } finally {
        ui.unmount();
        useI18nStore.setState({ language: previous });
      }
    },
  );

  it("시간순 정렬에서 시각이 없는 작업은 뒤에 두고 동점은 갱신 후에도 ID순으로 표시한다", async () => {
    const early = "2026-09-01T00:00:00.000Z";
    const late = "2026-09-02T00:00:00.000Z";
    const item = (id: string, time: string) => fakeMission({ id, created_at: time, updated_at: time });
    const missing = item("a", "");
    installListClient([item("d", early), missing, item("c", early), item("b", late)]);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(ids()).toEqual(["b", "c", "d", "a"]);
      setValue(select, "newest");
      expect(ids()).toEqual(["b", "c", "d", "a"]);
      setValue(select, "oldest");
      expect(ids()).toEqual(["c", "d", "b", "a"]);
      act(() => upsertMissionSummaries([{ ...missing, revision: "6", created_at: early }]));
      expect(ids()).toEqual(["a", "c", "d", "b"]);
    } finally { ui.unmount(); }
  });

  it("상태 그룹 안에서 정렬하고 검색·필터 전환과 요약 갱신에도 선택을 유지한다", async () => {
    const day = (n: number) => `2026-09-0${n}T00:00:00.000Z`;
    const a = fakeMission({ id: "a", title: "작업 10", created_at: day(1), updated_at: day(4) });
    const b = fakeMission({ id: "b", title: "작업 2", created_at: day(3), updated_at: day(4) });
    const c = fakeMission({ id: "c", title: "작업 1", created_at: day(2), updated_at: day(3) });
    const decision = fakeMission({ id: "d", title: "결정", open_decision_count: 1, updated_at: day(1) });
    const client = installListClient([c, b, decision, a]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const ids = () => rows(ui.container).map(row => row.dataset.missionId);
      expect(select.value).toBe("updated");
      expect(ids()).toEqual(["d", "a", "b", "c"]);
      for (const [sort, order] of [
        ["newest", ["b", "c", "a"]], ["oldest", ["a", "c", "b"]],
        ["title", ["c", "b", "a"]], ["updated", ["a", "b", "c"]],
      ] as const) {
        setValue(select, sort);
        expect(ids()).toEqual(["d", ...order]);
        setValue(search, "작업");
        expect(ids()).toEqual(order);
        click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
        setValue(search, "작업 1");
        expect(ids()).toEqual(order.filter(id => id !== "b"));
        setValue(search, "");
        expect(ids()).toEqual(order);
        click(ui.container.querySelector("[data-testid=mission-list-filter-all]")!);
        expect(select.value).toBe(sort);
        expect(ids()).toEqual(["d", ...order]);
      }
      setValue(select, "title");
      act(() => upsertMissionSummaries([{ ...a, revision: "6", title: "작업 0" }]));
      expect(ids()).toEqual(["d", "a", "c", "b"]);
      expect(client.listCalls).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("3,000건을 제목순으로 검색할 때 상태만 바뀌면 나머지 제목을 다시 비교하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 3000 }, (_, i) => {
      const title = `${i < 2 ? "결제" : "배송"} 작업 ${i * 719 % 3000}`;
      return {
        ...fakeMission({ id: `m-${i}`, state: "running" }),
        get title() {
          if (i >= 2) reads++;
          return title;
        },
      };
    });
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "결제");
      setValue(ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!, "title");
      const visible = () => rows(ui.container).filter(row => !row.closest("[hidden]"));
      expect(visible().map(row => row.dataset.missionId)).toEqual(["m-0", "m-1"]);
      reads = 0;
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "6", state: "paused" }]));
      expect(visible()[0].textContent).toContain(t("missions.missionState.paused"));
      expect(reads).toBe(0);
      act(() => upsertMissionSummaries([{ ...missions[1], revision: "7", title: "결제 1" }]));
      expect(visible().map(row => row.dataset.missionId)).toEqual(["m-1", "m-0"]);
      // 한 건의 제목 변경은 숨겨진 2,998건까지 다시 정렬하지 않는다.
      expect(reads).toBeLessThan(30);
    } finally { ui.unmount(); }
  });

  it("검색어만 바뀌면 다시 정렬하지 않고 목록 갱신은 검색 결과 순서에 반영한다", async () => {
    let timestampReads = 0;
    const missions = Array.from({ length: 64 }, (_, i) => {
      const updated = new Date(Date.UTC(2026, 8, 13, 0, 0, i % 32)).toISOString();
      return {
        ...fakeMission({ id: `m-${i}`, repository_path: i === 0 || i === 31 || i === 63 ? "/work/App" : "/work/api" }),
        get updated_at() {
          timestampReads += 1;
          return updated;
        },
      };
    });
    installListClient(missions);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      // 빈 그룹을 선택해 행의 시각 표시와 정렬을 위한 조회를 구분한다.
      click(ui.container.querySelector("[data-testid=mission-list-filter-finished]")!);
      expect(rows(ui.container)).toHaveLength(0);
      timestampReads = 0;
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      for (const query of ["work", "work/a", "work/ap", "work/app"]) setValue(search, query);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-active] .mission-list-count")?.textContent).toBe("3");
      expect(timestampReads).toBe(0);

      click(ui.container.querySelector("[data-testid=mission-list-filter-active]")!);
      const ids = () => rows(ui.container).map((row) => row.dataset.missionId);
      expect(ids()).toEqual(["m-31", "m-63", "m-0"]);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "6", updated_at: "2026-09-14T00:00:00.000Z" }]));
      expect(ids()).toEqual(["m-0", "m-31", "m-63"]);
    } finally {
      ui.unmount();
    }
  });

  it("검색 결과에 남은 행의 시각은 다시 계산하지 않고 갱신된 작업만 반영한다", async () => {
    const missions = Array.from({ length: 40 }, (_, i) =>
      fakeMission({ title: `작업 ${i}`, repository_path: i % 2 ? "/work/front" : "/work/back" }),
    );
    installListClient(missions);
    const clock = vi.spyOn(viewUtils, "formatClock");
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(40);
      clock.mockClear();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "work");
      setValue(search, "work/front");
      expect(rows(ui.container)).toHaveLength(20);
      expect(clock.mock.calls.length).toBe(0);

      const changed = { ...missions[1], revision: "6", title: "수정된 작업", updated_at: "2026-10-01T02:00:00.000Z" };
      act(() => upsertMissionSummaries([changed]));
      expect(clock).toHaveBeenCalledTimes(1);
      expect(clock).toHaveBeenCalledWith(changed.updated_at);
      expect(rows(ui.container)[0].querySelector(".mission-list-title")?.textContent).toBe(changed.title);
      setValue(search, "");
      expect(rows(ui.container)).toHaveLength(40);
    } finally {
      clock.mockRestore();
      ui.unmount();
    }
  });

  it("날짜가 바뀐 뒤 검색하면 남아 있는 행도 갱신 시각에 날짜를 보인다", async () => {
    const updated = new Date(2026, 8, 13, 23, 50);
    installListClient([fakeMission({ title: "배포 작업", updated_at: updated.toISOString() })]);
    vi.useFakeTimers({ toFake: ["Date"], now: updated });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const label = () => ui.container.querySelector(".mission-list-updated")?.textContent;
      expect(label()).toBe(t("missions.list.updated", { time: "23:50" }));
      vi.setSystemTime(new Date(2026, 8, 14, 0, 1));
      setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, "배포");
      expect(label()).toBe(t("missions.list.updated", { time: "09-13 23:50" }));
    } finally {
      vi.useRealTimers();
      ui.unmount();
    }
  });

  it("검색 입력·언어 전환으로 다시 그려도 목록을 다시 읽지 않는다(불러오기 함수가 렌더마다 바뀌지 않는다)", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const fake = installListClient([fakeMission({ title: "진행 작업" })], [archived]);
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
      await flushAsync();
      expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
      for (const text of ["지", "지난", ""]) {
        setValue(ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!, text);
        await flushAsync(1);
      }
      act(() => useI18nStore.setState({ language: "en" }));
      await flushAsync(2);
      expect(fake.listCalls.map((call) => call.archived)).toEqual([false, true]);
      expect(rows(ui.container).map((row) => row.dataset.missionId)).toEqual([archived.id]);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: "ko" });
    }
  });
});

describe("MissionList 작업 공간 정리(계약 D)", () => {
  const MB = 1024 * 1024;

  function row(container: HTMLElement, missionId: string): HTMLElement {
    return container.querySelector<HTMLElement>(`[data-mission-id="${missionId}"]`)!;
  }

  it("2,000건 표시 후 사용량이 도착하면 정리 정보가 바뀐 행만 다시 만든다", async () => {
    const finished = fakeMission({ id: "finished", state: "completed", phase: "done" });
    const missions = Array.from({ length: 1999 }, (_, i) => fakeMission({ id: String(i) }));
    let resolve!: (usage: WorkspaceUsageResult) => void;
    const pending = new Promise<WorkspaceUsageResult>(done => { resolve = done; });
    installListClient([...missions, finished], [], { workspaceUsage: () => pending });
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      await act(async () => { vi.advanceTimersByTime(16); });
      await act(async () => { vi.advanceTimersByTime(16); });
      expect(rows(ui.container)).toHaveLength(2000);
      const jsx = vi.spyOn(jsxRuntime, "jsxDEV");
      try {
        await act(async () => {
          resolve({
            missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
            total_bytes: String(MB),
          });
        });
        const created = jsx.mock.calls.filter(([, props]) =>
          (props as Record<string, unknown>)?.["data-testid"] === "mission-list-row");
        expect(created.length).toBe(1);
      } finally {
        jsx.mockRestore();
      }
      expect(row(ui.container, finished.id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
        .toBe(t("missions.workspaceCleanup.action", { size: "1 MB" }));
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("사용량 목록은 한 번만 순회하고 검색 중에는 다시 훑지 않는다", async () => {
    const missions = Array.from({ length: 32 }, (_, i) =>
      fakeMission({ state: "completed", phase: "done", title: `작업 ${i}` }),
    );
    let reads = 0;
    const usage: WorkspaceUsageResult = {
      missions: missions.map((mission) => ({
        get mission_id() {
          reads += 1;
          return mission.id;
        },
        workspaces: 1, bytes: String(MB), cleanable: mission === missions[31], blocked_reason: null,
      })),
      total_bytes: String(missions.length * MB),
    };
    installListClient(missions, [], { workspaceUsage: async () => usage });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      expect(rows(ui.container)).toHaveLength(missions.length);
      expect(reads).toBe(missions.length);
      reads = 0;
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "작업");
      setValue(search, "작업 31");
      expect(reads).toBe(0);
      expect(rows(ui.container)).toHaveLength(1);
      expect(row(ui.container, missions[31].id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
        .toBe(t("missions.workspaceCleanup.action", { size: "1 MB" }));
    } finally {
      ui.unmount();
    }
  });

  it("열 때 전체 사용량을 보이고, 끝남 행은 정리 가능하면 버튼·막히면 짧은 이유를 보인다(진행 중 행에는 없음)", async () => {
    const running = fakeMission({ title: "검색 개선" });
    const cleanable = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done" });
    const blocked = fakeMission({ title: "로그 정리", state: "cancelled", phase: "done" });
    const usage: WorkspaceUsageResult = {
      missions: [
        { mission_id: running.id, workspaces: 1, bytes: String(MB), cleanable: false, blocked_reason: "mission_active" },
        { mission_id: cleanable.id, workspaces: 2, bytes: String(3 * MB), cleanable: true, blocked_reason: null },
        { mission_id: blocked.id, workspaces: 1, bytes: String(MB), cleanable: false, blocked_reason: "run_unreconciled" },
      ],
      total_bytes: String(5 * MB),
    };
    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams) => usage);
    installListClient([running, cleanable, blocked], [], { workspaceUsage });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();

    expect(workspaceUsage).toHaveBeenCalledTimes(1);
    expect(workspaceUsage.mock.calls[0][0]).toEqual({ mission_id: null });
    expect(ui.container.querySelector("[data-testid=mission-list-workspace-total]")?.textContent)
      .toBe(t("missions.workspaceCleanup.total", { size: "5 MB" }));

    expect(row(ui.container, cleanable.id).querySelector("[data-testid=workspace-cleanup-button]")?.textContent)
      .toBe(t("missions.workspaceCleanup.action", { size: "3 MB" }));
    const blockedRow = row(ui.container, blocked.id);
    expect(blockedRow.querySelector("[data-testid=workspace-cleanup-button]")).toBeNull();
    expect(blockedRow.querySelector("[data-testid=workspace-cleanup-blocked]")?.textContent)
      .toContain(t("missions.workspaceCleanup.blocked.runUnreconciled"));
    expect(blockedRow.textContent).not.toContain("run_unreconciled");
    expect(row(ui.container, running.id).querySelector("[data-testid=workspace-cleanup]")).toBeNull();
    ui.unmount();
  });

  it("정리 확인창은 열리면 취소에 초점을 두고, 취소하면 정리 단추로 돌려준다 — 작업 취소 확인창(RunDetail)과 같다", async () => {
    // 예전에는 확인창(alertdialog)이 열려도 초점이 밖에 남았고, 취소를 누르면 초점이 문서 맨 앞으로 빠졌다.
    const archived = fakeMission({ title: "지난 작업", repository_path: "/repo/project", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: archived.id, workspaces: 1, bytes: String(4 * MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(4 * MB),
    };
    installListClient([], [archived], { workspaceUsage: vi.fn(async () => usage), workspaceCleanup: vi.fn() });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();

    const target = row(ui.container, archived.id);
    const trigger = target.querySelector<HTMLButtonElement>("[data-testid=workspace-cleanup-button]")!;
    const context = " · 지난 작업 · project";
    expect(trigger.getAttribute("aria-label")).toBe(t("missions.workspaceCleanup.action", { size: "4 MB" }) + context);
    trigger.focus();
    click(trigger);
    const dialog = target.querySelector('[role="alertdialog"]')!;
    expect(document.getElementById(dialog.getAttribute("aria-labelledby")!)?.textContent)
      .toBe(t("missions.workspaceCleanup.confirmTitle") + context);
    expect(dialog.querySelector("[data-testid=workspace-cleanup-ok]")?.getAttribute("aria-label"))
      .toBe(t("missions.workspaceCleanup.confirmOk") + context);
    expect(document.activeElement).toBe(target.querySelector("[data-testid=workspace-cleanup-cancel]"));
    click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
    expect(target.querySelector("[data-testid=workspace-cleanup-confirm]")).toBeNull();
    expect(document.activeElement).toBe(trigger);
    ui.unmount();
  });

  it("정리 확인창에서 Escape를 길게 눌러도 목록은 유지되고 정리 단추로 초점이 돌아온다", async () => {
    const mission = fakeMission({ state: "completed", phase: "done" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: mission.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    };
    const workspaceCleanup = vi.fn();
    const close = vi.fn();
    installListClient([mission], [], { workspaceUsage: async () => usage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const target = row(ui.container, mission.id);
      const trigger = target.querySelector<HTMLButtonElement>("[data-testid=workspace-cleanup-button]")!;
      trigger.focus();
      for (const action of ["cancel", "ok"]) {
        click(trigger);
        const dialog = target.querySelector<HTMLElement>('[role="alertdialog"]')!;
        expect(dialog.querySelector("[data-testid=workspace-cleanup-cancel]")?.getAttribute("aria-keyshortcuts")).toBe("Escape");
        const button = dialog.querySelector<HTMLButtonElement>(`[data-testid=workspace-cleanup-${action}]`)!;
        button.focus();
        pressKey(button, "Escape", { isComposing: true });
        pressKey(button, "Escape", { keyCode: 229 });
        expect(document.activeElement).toBe(button);

        pressKey(button, "Escape");
        expect(close).not.toHaveBeenCalled();
        expect(dialog.isConnected).toBe(false);
        expect(document.activeElement).toBe(trigger);
        act(() => {
          trigger.dispatchEvent(new KeyboardEvent("keydown", {
            key: "Escape", bubbles: true, cancelable: true, repeat: true,
          }));
        });
        expect(close).not.toHaveBeenCalled();
      }
      expect(workspaceCleanup).not.toHaveBeenCalled();
      pressKey(trigger, "Escape");
      expect(close).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
    }
  });

  it("정리는 확인창을 거쳐 보내고, 제거 수·확보 용량·남긴 항목과 이유를 보인 뒤 사용량을 다시 읽는다", async () => {
    const archived = fakeMission({ title: "지난 작업", state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00.000Z" });
    const usage: WorkspaceUsageResult = {
      missions: [{ mission_id: archived.id, workspaces: 2, bytes: String(4 * MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(4 * MB),
    };
    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams) => usage);
    const workspaceCleanup = vi.fn(async (_params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> => ({
      removed: 1,
      freed_bytes: String(2 * MB),
      kept: [{ path: "/tmp/iyagi/worktrees/w-2", reason: "dirty" }],
    }));
    installListClient([], [archived], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=mission-list-filter-archived]")!);
    await flushAsync();

    const target = row(ui.container, archived.id);
    click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
    const confirm = target.querySelector("[data-testid=workspace-cleanup-confirm]")!;
    expect(confirm.getAttribute("role")).toBe("alertdialog");
    expect(confirm.textContent).toContain(t("missions.workspaceCleanup.confirmBody"));
    expect(workspaceCleanup).not.toHaveBeenCalled();
    click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
    expect(target.querySelector("[data-testid=workspace-cleanup-confirm]")).toBeNull();
    expect(workspaceCleanup).not.toHaveBeenCalled();

    click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
    click(target.querySelector("[data-testid=workspace-cleanup-ok]")!);
    await flushAsync();
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    expect(workspaceCleanup.mock.calls[0][0]).toEqual({ request_id: expect.any(String), mission_id: archived.id });

    const result = row(ui.container, archived.id).querySelector("[data-testid=workspace-cleanup-result]")!;
    expect(result.textContent).toContain(t("missions.workspaceCleanup.done", { removed: 1, size: "2 MB" }));
    expect(result.textContent).toContain(t("missions.workspaceCleanup.keptTitle", { count: 1 }));
    const kept = result.querySelector("[data-testid=workspace-kept-item]")!;
    expect(kept.textContent).toContain("/tmp/iyagi/worktrees/w-2");
    expect(kept.textContent).toContain(t("missions.workspaceCleanup.kept.dirty"));
    expect(kept.textContent).not.toContain("· dirty");
    expect(workspaceUsage).toHaveBeenCalledTimes(2);
    ui.unmount();
  });

  it("다른 작업의 정리로 사용량이 갱신되어 정리 차단이 풀려도 이전 확인창을 다시 열지 않는다", async () => {
    const tasks = ["first", "second", "third"].map(id => fakeMission({ id, title: id, state: "completed", phase: "done" }));
    let blocked = false;
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: tasks.map(({ id }) => ({
        mission_id: id, workspaces: 1, bytes: String(MB), cleanable: id !== "first" || !blocked,
        blocked_reason: id === "first" && blocked ? "run_unreconciled" : null,
      })),
      total_bytes: String(3 * MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>().mockResolvedValue({
      removed: 1, freed_bytes: String(MB), kept: [],
    });
    installListClient(tasks, [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    const control = (id: string, name: string) =>
      row(ui.container, id).querySelector<HTMLElement>(`[data-testid="workspace-cleanup-${name}"]`)!;
    try {
      await flushAsync();
      click(control("first", "button"));
      expect(control("first", "confirm")).not.toBeNull();
      for (const id of ["second", "third"]) {
        blocked = id === "second";
        click(control(id, "button"));
        click(control(id, "ok"));
        await flushAsync();
        expect(control("first", blocked ? "blocked" : "button")).not.toBeNull();
        expect(control("first", "confirm")).toBeNull();
      }
      click(control("first", "button"));
      expect(control("first", "confirm")).not.toBeNull();
      expect(workspaceCleanup.mock.calls.map(([request]) => request.mission_id)).toEqual(["second", "third"]);
    } finally {
      ui.unmount();
    }
  });

  it("부분 정리 후 남긴 경로를 보면서 다시 확인할 수 있고, 모두 정리되면 재시도를 끝낸다", async () => {
    const finished = fakeMission({ state: "completed", phase: "done" });
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>()
      .mockResolvedValueOnce({ removed: 1, freed_bytes: "512", kept: [{ path: "/work/remaining", reason: "dirty" }] })
      .mockRejectedValueOnce(new RpcClientError("WORKSPACE_BUSY", "worktree locked"))
      .mockResolvedValueOnce({ removed: 1, freed_bytes: String(MB), kept: [] });
    installListClient([finished], [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    const target = row(ui.container, finished.id);
    const button = (id: string) => target.querySelector<HTMLButtonElement>(`[data-testid="workspace-cleanup-${id}"]`)!;
    click(button("button"));
    click(button("ok"));
    await flushAsync();

    expect(button("button").textContent).toBe(t("missions.workspaceCleanup.retryRemaining"));
    click(button("button"));
    click(button("cancel"));
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    expect(target.textContent).toContain("/work/remaining");
    click(button("button"));
    click(button("ok"));
    await flushAsync();
    expect(target.querySelector('[role="alert"]')).not.toBeNull();
    expect(target.textContent).toContain("/work/remaining");
    click(target.querySelector("[data-testid=mission-error-action]")!);
    expect(workspaceCleanup).toHaveBeenCalledTimes(2);
    click(button("ok"));
    await flushAsync();
    expect(workspaceCleanup).toHaveBeenCalledTimes(3);
    expect(workspaceCleanup.mock.calls.map(([params]) => params.mission_id)).toEqual(Array(3).fill(finished.id));
    expect(target.textContent).toContain(t("missions.workspaceCleanup.done", { removed: 1, size: "1 MB" }));
    expect(target.textContent).not.toContain("/work/remaining");
    expect(button("button")).toBeNull();
    ui.unmount();
  });

  it("두 미션의 정리 실패 후 목록을 유지하고 재시도 이름과 확인 대상을 구분한다", async () => {
    const missions = ["first", "second"].map(id => fakeMission({
      id, title: "배포", repository_path: `/work/${id}`, state: "completed", phase: "done",
    }));
    const workspaceUsage = async (): Promise<WorkspaceUsageResult> => ({
      missions: missions.map(({ id }) => ({
        mission_id: id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null,
      })),
      total_bytes: String(2 * MB),
    });
    const workspaceCleanup = vi.fn<DaemonClient["workspaceCleanup"]>()
      .mockRejectedValue(new RpcClientError("WORKSPACE_BUSY", "worktree locked"));
    installListClient(missions, [], { workspaceUsage, workspaceCleanup });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      setValue(search, "배포");
      const finished = ui.container.querySelector("[data-testid=mission-list-filter-finished]")!;
      click(finished);
      for (const { id } of missions) {
        const target = row(ui.container, id);
        click(target.querySelector("[data-testid=workspace-cleanup-button]")!);
        click(target.querySelector("[data-testid=workspace-cleanup-ok]")!);
        await flushAsync();
      }
      expect(search.value).toBe("배포");
      expect(finished.getAttribute("aria-pressed")).toBe("true");
      expect(rows(ui.container)).toHaveLength(2);
      for (const { id } of missions) {
        const target = row(ui.container, id);
        const retry = target.querySelector('[role=alert] [data-action=retry]')!;
        expect(retry.getAttribute("aria-label")).toBe(`${t("missions.error.action.retry")} · 배포 · ${id}`);
        click(retry);
        expect(target.querySelector("[role=alertdialog]")?.textContent).toContain(`배포 · ${id}`);
        click(target.querySelector("[data-testid=workspace-cleanup-cancel]")!);
        expect(target.querySelector("[role=alertdialog]")).toBeNull();
      }
      expect(workspaceCleanup.mock.calls.map(([request]) => request.mission_id)).toEqual(["first", "second"]);
    } finally {
      ui.unmount();
    }
  });

  it("사용량 조회 실패는 조용히 숨기고, 정리 실패는 원인 문장 알림으로 보인다", async () => {
    const finished = fakeMission({ title: "배포 스크립트", state: "failed", phase: "done" });
    const failingUsage = vi.fn(async (_params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> => {
      throw new RpcClientError("INTERNAL", "usage failed");
    });
    installListClient([finished], [], { workspaceUsage: failingUsage });
    let ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    expect(failingUsage).toHaveBeenCalledTimes(1);
    expect(ui.container.querySelector("[data-testid=mission-list-workspace-total]")).toBeNull();
    expect(ui.container.querySelector("[data-testid=workspace-cleanup]")).toBeNull();
    expect(ui.container.querySelector("[role=alert]")).toBeNull();
    ui.unmount();

    const workspaceUsage = vi.fn(async (_params: WorkspaceUsageParams): Promise<WorkspaceUsageResult> => ({
      missions: [{ mission_id: finished.id, workspaces: 1, bytes: String(MB), cleanable: true, blocked_reason: null }],
      total_bytes: String(MB),
    }));
    const workspaceCleanup = vi.fn(async (_params: WorkspaceCleanupParams): Promise<WorkspaceCleanupResult> => {
      throw new RpcClientError("WORKSPACE_BUSY", "worktree locked");
    });
    installListClient([finished], [], { workspaceUsage, workspaceCleanup });
    ui = renderUi(<MissionList onClose={() => undefined} />);
    await flushAsync();
    click(ui.container.querySelector("[data-testid=workspace-cleanup-button]")!);
    click(ui.container.querySelector("[data-testid=workspace-cleanup-ok]")!);
    await flushAsync();
    const alerts = ui.container.querySelectorAll("[role=alert]");
    expect(alerts).toHaveLength(1);
    expect(alerts[0].querySelector("[data-testid=mission-error-message]")?.textContent).toBe(t("missions.error.code.workspaceBusy"));
    expect(ui.container.querySelector("[data-testid=workspace-cleanup-result]")).toBeNull();
    // 다시 시도는 확인창부터 다시 받는다.
    click(alerts[0].querySelector("[data-testid=mission-error-action]")!);
    expect(ui.container.querySelector("[data-testid=workspace-cleanup-confirm]")).not.toBeNull();
    expect(workspaceCleanup).toHaveBeenCalledTimes(1);
    ui.unmount();
  });
});

describe("MissionList 순수 도우미", () => {
  it("검색어는 제목·저장소 경로·저장소 이름에 대소문자 없이 맞춘다", () => {
    const mission = { title: "Login Flow", repository_path: "/Users/me/Shop" };
    expect(missionMatchesQuery(mission, "  login ")).toBe(true);
    expect(missionMatchesQuery(mission, "shop")).toBe(true);
    expect(missionMatchesQuery(mission, "cart")).toBe(false);
    expect(missionMatchesQuery(mission, "")).toBe(true);
  });

  it("마지막 갱신은 오늘이면 시각만, 올해면 월-일까지, 그 밖은 연도까지", () => {
    const now = new Date(2026, 8, 17, 12, 0);
    expect(formatMissionUpdatedAt(new Date(2026, 8, 17, 9, 5).toISOString(), now)).toBe("09:05");
    expect(formatMissionUpdatedAt(new Date(2026, 0, 2, 9, 5).toISOString(), now)).toBe("01-02 09:05");
    expect(formatMissionUpdatedAt(new Date(2025, 11, 31, 23, 59).toISOString(), now)).toBe("2025-12-31 23:59");
    expect(formatMissionUpdatedAt("not a date", now)).toBe("");
  });
});

describe("미션 통합 관제", () => {
  it("같은 연결에서 CLI 갱신이 늦거나 실패해도 검색과 선택을 유지하고 연결 교체 시 이전 이름을 버린다", async () => {
    const primary = newBinding("codex");
    const backup = newBinding("claude");
    const missions = ["API", "UI"].map(title => fakeMission({ title, role_bindings: [
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [backup.id] },
    ] }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const bindings = { bindings: [primary, backup] };
    const bindingList = vi.fn().mockResolvedValueOnce(bindings)
      .mockImplementationOnce(async () => { await pending; throw new Error("offline"); })
      .mockResolvedValue(bindings);
    const missionProgress = async () => ({ items: [] });
    installListClient(missions, [], { bindingList, missionProgress });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const refresh = () => click([...ui.container.querySelectorAll(".mission-list-header button")]
      .find(button => button.textContent === t("missions.result.refresh"))!);
    const selected = () => ui.container.querySelectorAll('[data-card-id][aria-pressed="true"]');
    const warning = () => ui.container.querySelector("#mission-list-cli-warning");
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "claude");
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      expect(selected()).toHaveLength(2);
      refresh();
      await flushAsync();
      expect(bindingList).toHaveBeenCalledTimes(2);
      expect(selected()).toHaveLength(2);
      finish();
      await flushAsync();
      expect(selected()).toHaveLength(2);
      expect(warning()?.textContent).toBe(t("missions.fleet.cliStale"));
      expect(search.getAttribute("aria-describedby")?.split(" ")).toContain(warning()!.id);
      refresh();
      await flushAsync();
      expect(warning()).toBeNull();
      expect(selected()).toHaveLength(2);
      act(() => { installListClient(missions, [], {
        bindingList: async () => { throw new Error("offline"); }, missionProgress,
      }); });
      await flushAsync();
      expect(search.value).toBe("claude");
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(warning()?.textContent).toBe(t("missions.fleet.cliUnavailable"));
    } finally { finish(); ui.unmount(); }
  });

  it.each(["수동", "자동"])("CLI %s 재조회와 전체 갱신이 겹치면 요청과 재시도 횟수를 공유한다", async mode => {
    const primary = newBinding("codex");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const busy = new RpcClientError("BUSY", "busy", true);
    const bindingList = vi.fn().mockRejectedValueOnce(mode === "자동" ? busy : new Error("offline"))
      .mockImplementationOnce(async () => {
        await pending;
        if (mode === "자동") throw busy;
        return { bindings: [primary] };
      }).mockResolvedValue({ bindings: [primary] });
    const client = installListClient([mission], [], { bindingList, missionProgress: async () => ({ items: [] }) });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const refresh = () => click([...ui.container.querySelectorAll(".mission-list-header button")]
      .find(button => button.textContent === t("missions.result.refresh"))!);
    try {
      await tick(0);
      if (mode === "자동") await tick(1000);
      else click(ui.container.querySelector(".fleet-retry-cli"));
      expect(bindingList).toHaveBeenCalledTimes(2);
      refresh();
      await tick(0);
      expect(client.listCalls).toHaveLength(2);
      expect(bindingList).toHaveBeenCalledTimes(2);
      await act(async () => { finish(); await pending; });
      await tick(3000);
      expect(bindingList).toHaveBeenCalledTimes(2);
      const retry = ui.container.querySelector(".fleet-retry-cli");
      if (mode === "자동") expect(retry?.getAttribute("aria-disabled")).toBe("false");
      else {
        expect(retry).toBeNull();
        expect(ui.container.querySelector("[data-card-id]")?.textContent).toContain("Codex");
      }
      refresh();
      await tick(0);
      expect(bindingList).toHaveBeenCalledTimes(3);
      expect(ui.container.querySelector(".fleet-retry-cli")).toBeNull();
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["대체 연결", "클라이언트"])("%s 교체 시 진행 중인 CLI 조회를 분리하고 늦은 응답을 무시한다", async change => {
    const primary = newBinding("codex");
    const backup = newBinding("claude");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [backup.id] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const bindingList = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { bindings: [primary, backup] };
    });
    const replacement = newBinding("gemini");
    if (change === "클라이언트") replacement.id = backup.id;
    bindingList.mockResolvedValue({ bindings: [primary, replacement] });
    const methods = { bindingList, missionProgress: async () => ({ items: [] }) };
    installListClient([mission], [], methods);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Gemini");
      act(() => upsertMissionSummaries([{ ...mission, title: "Build", revision: "6" }]));
      expect(bindingList).toHaveBeenCalledTimes(1);
      if (change === "대체 연결") {
        act(() => upsertMissionSummaries([{ ...mission, revision: "7",
          role_bindings: [{ ...mission.role_bindings[0], fallback_binding_ids: [replacement.id] }],
        }]));
      } else {
        act(() => { installListClient([mission], [], methods); });
      }
      await flushAsync();
      expect(bindingList).toHaveBeenCalledTimes(2);
      const card = () => ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id");
      expect(card()).toBe(mission.id);
      finish();
      await flushAsync();
      expect(card()).toBe(mission.id);
      expect(bindingList).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); }
  });

  it.each([false, true])("CLI 이름만 재조회할 때 진행률과 열린 상세를 유지하고 초점을 복원한다 (다른 곳으로 이동 %s)", async move => {
    const primary = newBinding("codex");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const bindingList = vi.fn().mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => { await pending; return { bindings: [primary] }; });
    const missionProgress = vi.fn().mockResolvedValue({ items: [{
      mission_id: mission.id, revision: mission.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: "Build", running_binding_ids: [primary.id],
    }] });
    const missionSnapshot = vi.fn().mockResolvedValue({ entities: [], next_cursor: null });
    const client = installListClient([mission], [], { bindingList, missionProgress, missionSnapshot });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      await tick(150);
      const card = ui.container.querySelector<HTMLButtonElement>("[data-card-id]")!;
      click(card);
      await tick(0);
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-retry-cli")!;
      const notice = document.getElementById(retry.getAttribute("aria-describedby")!)!;
      expect(notice.textContent).toBe(t("missions.fleet.cliUnavailable"));
      act(() => retry.focus());
      click(retry);
      click(retry);
      expect(retry.getAttribute("aria-disabled")).toBe("true");
      expect(notice.textContent).toBe(t("missions.fleet.cliChecking"));
      expect(bindingList).toHaveBeenCalledTimes(2);
      if (move) act(() => panel.focus());
      await act(async () => { finish(); await pending; });
      await tick(150);
      expect(retry.isConnected).toBe(false);
      expect(document.activeElement).toBe(move ? panel : search);
      expect(panel.isConnected).toBe(true);
      expect(card.textContent).toContain(t("missions.fleet.activeCli", { names: "Codex" }));
      expect(card.querySelector(".fleet-fraction")?.textContent).toBe("1 / 3");
      expect(client.listCalls).toHaveLength(1);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(missionSnapshot).toHaveBeenCalledTimes(1);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["자동 재시도", "수동 재시도", "응답 대기"])("연결 중단 시 CLI 검색을 보류하고 재접속하면 검색어를 유지해 복구한다 · %s", async mode => {
    const primary = newBinding("codex");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const bindingList = vi.fn().mockImplementationOnce(async () => {
      if (mode === "자동 재시도") throw new RpcClientError("BUSY", "busy", true);
      if (mode === "수동 재시도") throw new Error("lookup failed");
      await pending;
      return { bindings: [primary] };
    }).mockResolvedValue({ bindings: [primary] });
    const client = installListClient([mission], [], { bindingList, missionProgress: async () => ({ items: [] }) });
    vi.useFakeTimers();
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "Codex");
      expect(bindingList).toHaveBeenCalledTimes(1);
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      const alert = ui.container.querySelector('[role="alert"]')!;
      expect(search.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
      if (mode === "수동 재시도") {
        const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-retry-cli")!;
        expect(retry.getAttribute("aria-disabled")).toBe("true");
        expect(retry.getAttribute("aria-describedby")?.split(" ")).toContain(alert.id);
        act(() => retry.focus());
        click(retry);
        expect(document.activeElement).toBe(retry);
      }
      await act(async () => { finish(); await pending; });
      await tick(3000);
      expect(bindingList).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(status.textContent).not.toContain(t("missions.fleet.cliChecking"));
      expect(status.textContent).not.toContain(t("missions.fleet.retryCliHint"));
      expect(status.textContent).not.toContain(t("missions.list.noMatch"));
      act(() => search.focus());
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-reset"));

      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await tick(0);
      expect(bindingList).toHaveBeenCalledTimes(2);
      expect(client.listCalls).toHaveLength(2);
      expect(search.value).toBe("Codex");
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(ui.container.querySelector(".fleet-retry-cli")).toBeNull();
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
      vi.useRealTimers();
    }
  });

  it("일시적인 CLI 조회 실패는 창이 다시 보이면 한 번만 자동 재시도한다", async () => {
    const primary = newBinding("codex");
    const mission = fakeMission({ role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    const busy = new RpcClientError("BUSY", "busy", true);
    const bindingList = vi.fn().mockRejectedValueOnce(busy).mockRejectedValueOnce(busy)
      .mockResolvedValue({ bindings: [primary] });
    installListClient([mission], [], { bindingList, missionProgress: async () => ({ items: [] }) });
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const setHidden = (value: boolean) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      act(() => setHidden(true));
      await tick(1500);
      expect(bindingList).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector(".fleet-retry-cli")).toBeNull();
      await act(async () => setHidden(false));
      expect(ui.container.querySelector(".fleet-retry-cli")?.textContent).toBe(t("missions.fleet.retryCli"));
      await tick(5000);
      expect(bindingList).toHaveBeenCalledTimes(2);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Codex");
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-retry-cli")!;
      const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      expect(status.textContent).toContain(t("missions.fleet.retryCliHint"));
      expect(status.textContent).not.toContain(t("missions.list.noMatch"));
      expect(status.textContent).not.toContain(t("missions.fleet.resetHint"));
      expect(search.getAttribute("aria-describedby")?.split(" ")).toEqual(["mission-list-cli-warning", status.id]);
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(retry);
      pressKey(retry, "ArrowDown");
      expect(document.activeElement).toBe(reset);
      pressKey(reset, "ArrowUp");
      expect(document.activeElement).toBe(retry);
      pressKey(retry, "ArrowUp");
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      click(retry);
      expect(ui.container.querySelector("#mission-list-cli-warning")?.textContent).toBe(t("missions.fleet.cliChecking"));
      expect(status.textContent).not.toContain(t("missions.list.noMatch"));
      expect(status.textContent).not.toContain(t("missions.fleet.retryCliHint"));
      await tick(0);
      expect(search.value).toBe("Codex");
      expect(document.activeElement).toBe(search);
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(bindingList).toHaveBeenCalledTimes(3);
    } finally {
      ui.unmount();
      vi.useRealTimers();
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Reflect.deleteProperty(document, "hidden");
    }
  });

  it("이전 CLI 이름만 남았을 때 현재 필터에 해당하는 작업만 재조회 대상으로 안내한다", async () => {
    const primary = newBinding("claude");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [primary] })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ bindings: [{ ...primary, runtime: "codex" }] });
    installListClient([mission, fakeMission({ state: "paused" })], [], {
      bindingList, missionProgress: async () => ({ items: [] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click([...ui.container.querySelectorAll(".mission-list-header button")]
        .find(button => button.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(ui.container.querySelector("#mission-list-cli-warning")?.textContent).toBe(t("missions.fleet.cliStale"));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "Codex");
      click(ui.container.querySelector("[data-metric=paused]"));
      expect(status.textContent).toContain(t("missions.list.noMatch"));
      expect(status.textContent).toContain(t("missions.fleet.resetHint"));
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-reset"));
      click(ui.container.querySelector("[data-metric=running]"));
      expect(status.textContent).toContain(t("missions.fleet.retryCliHint"));
      click(ui.container.querySelector(".fleet-retry-cli"));
      expect(status.textContent).not.toContain(t("missions.list.noMatch"));
      expect(status.textContent).not.toContain(t("missions.fleet.retryCliHint"));
      await flushAsync();
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(search.value).toBe("Codex");
      expect(ui.container.querySelector("[data-metric=running]")?.getAttribute("aria-pressed")).toBe("true");
      expect(bindingList).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); }
  });

  it("제목이 먼저 일치해도 CLI 검색 진행 상태와 카드 탐색 안내를 함께 유지한다", async () => {
    const primary = newBinding("codex");
    const byTitle = fakeMission({ title: "Codex setup" });
    const byCli = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    installListClient([byTitle, byCli], [], {
      bindingList: async () => { await pending; return { bindings: [primary] }; },
      missionProgress: async () => ({ items: [] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "Codex");
      expect(status.textContent).toContain(t("missions.fleet.cliChecking"));
      expect(status.textContent).toContain(t("missions.list.resultCount", { count: 1 }));
      expect(status.classList.contains("mission-list-result-count")).toBe(false);
      expect(search.getAttribute("aria-describedby")?.split(" ")).toEqual([status.id, "mission-list-keyboard-hint"]);
      pressKey(search, "ArrowDown");
      const card = ui.container.querySelector("[data-card-id]")!;
      expect(card.getAttribute("data-card-id")).toBe(byTitle.id);
      expect(document.activeElement).toBe(card);
      finish();
      await flushAsync();
      expect(status.textContent).not.toContain(t("missions.fleet.cliChecking"));
      expect(status.textContent).toContain(t("missions.list.resultCount", { count: 2 }));
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(2);
      expect(document.activeElement).toBe(card);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["대기", "방향키", "다음 페이지로 밀림", "검색창 복귀", "일괄 제어", "작업 열기"])("CLI 검색으로 복귀할 때 먼저 표시된 페이지와 제어 대상을 맞춘다 · %s", async action => {
    const primary = newBinding("codex");
    const moves = action === "다음 페이지로 밀림" || action === "검색창 복귀";
    const first = fakeMission({ title: moves ? "Setup Codex" : "Codex setup" });
    const others = Array.from({ length: 6 }, (_, i) => fakeMission({ title: `Release ${i}`, role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const client = installListClient([first, ...others], [], {
      bindingList: async () => { await pending; return { bindings: [primary] }; },
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const last = others[5];
    const tab = useWorkbenchStore.getState().openMissionTab(last.id, last.title)!;
    rememberMissionList(tab, {
      query: "Codex", sort: "title", filter: "all", source: null, fleetPage: 1,
      fleetView: { view: "cards", manage: true, moreFilters: false, pinnedOnly: false },
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open")];
    const pause = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pause]")!;
    try {
      await flushAsync();
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.fleet.cliChecking"));
      expect(cards().map(card => card.dataset.missionId)).toEqual([first.id]);
      expect(pause().getAttribute("aria-description")).toBe([first.title, first.repository_path, first.id].join(" · "));
      if (action === "작업 열기") {
        click(cards()[0]);
        expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(0);
        return;
      }
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const card = cards()[0];
      if (action === "방향키" || moves) {
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(card);
      }
      if (action === "검색창 복귀") pressKey(card, "ArrowUp");
      if (action === "일괄 제어") click(pause());
      await act(async () => finish());
      await flushAsync();
      const visible = action === "대기" ? [last] : action === "다음 페이지로 밀림" ? [first]
        : action === "검색창 복귀" ? others : [first, ...others.slice(0, 5)];
      expect(cards().map(card => card.dataset.missionId)).toEqual(visible.map(m => m.id));
      expect(pause().getAttribute("aria-description")).toBe(
        visible.map(m => [m.title, m.repository_path, m.id].join(" · ")).join(", "),
      );
      if (action === "방향키" || action === "다음 페이지로 밀림") expect(document.activeElement).toBe(card);
      if (action === "검색창 복귀") expect(document.activeElement).toBe(search);
      expect(client.controlCalls.map(p => p.mission_id)).toEqual(action === "일괄 제어" ? [first.id] : []);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["대기", "카드에서 검색창 복귀", "정렬에서 검색창 복귀", "커서 이동", "전체 선택", "터치", "한글 조합"])(
    "관제 복귀 중 CLI 응답이 늦어도 새로 시작한 탐색을 덮어쓰지 않는다 (%s)", async action => {
      const primary = newBinding("codex");
      const visible = Array.from({ length: 6 }, (_, i) => fakeMission({ title: `Codex ${i}` }));
      const target = fakeMission({ title: "Release", role_bindings: [
        { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
      ] });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      installListClient([...visible, target], [], {
        bindingList: async () => { await pending; return { bindings: [primary] }; },
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      const tab = useWorkbenchStore.getState().openMissionTab(target.id, target.title)!;
      rememberMissionList(tab, {
        query: "Codex", sort: "title", filter: "all", source: null, fleetPage: action === "터치" ? 1 : 0,
        focusMissionId: target.id, scrollTop: 280,
      });
      openMissionFleet();
      const ui = renderUi(<div role="dialog"><MissionList onClose={vi.fn()} /></div>);
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open")];
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        const dialog = search.closest('[role="dialog"]')!;
        expect(cards().map(card => card.dataset.missionId)).toEqual(visible.map(m => m.id));
        if (action === "카드에서 검색창 복귀") {
          pressKey(search, "ArrowDown");
          expect(document.activeElement).toBe(cards()[0]);
          pressKey(cards()[0], "ArrowUp");
        }
        if (action === "정렬에서 검색창 복귀") {
          act(() => ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!.focus());
          act(() => search.focus());
        }
        if (action === "커서 이동") pressKey(search, "ArrowLeft");
        if (action === "전체 선택") pressKey(search, "a", { ctrlKey: true });
        if (action === "터치") dispatch(search, new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
        if (action === "한글 조합") dispatch(search, new CompositionEvent("compositionstart", { bubbles: true }));
        expect(document.activeElement).toBe(search);
        finish();
        await flushAsync();
        expect(search.value).toBe("Codex");
        expect(ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent)
          .toBe(action === "대기" ? "2 / 2" : "1 / 2");
        expect(cards().map(card => card.dataset.missionId)).toEqual(action === "대기" ? [target.id] : visible.map(m => m.id));
        expect(document.activeElement).toBe(action === "대기" ? cards()[0] : search);
        expect(dialog.scrollTop).toBe(action === "대기" ? 280 : 0);
        if (action === "한글 조합") dispatch(search, new CompositionEvent("compositionend", { bubbles: true }));
      } finally { finish(); ui.unmount(); }
    },
  );

  it("실시간으로 배정된 CLI가 바뀌면 새 이름을 확인하기 전에는 검색 결과 없음을 알리지 않는다", async () => {
    const primary = newBinding("claude");
    const replacement = newBinding("codex");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [primary] })
      .mockImplementationOnce(async () => { await pending; return { bindings: [replacement] }; });
    installListClient([mission], [], { bindingList, missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      setValue(search, "Codex");
      expect(status.textContent).toContain(t("missions.list.noMatch"));
      act(() => upsertMissionSummaries([{ ...mission, revision: "6",
        role_bindings: [{ ...mission.role_bindings[0], primary_binding_id: replacement.id }],
      }]));
      await flushAsync();
      expect(status.textContent).toBe(t("missions.fleet.cliChecking"));
      expect(search.getAttribute("aria-describedby")).toBe(status.id);
      setValue(search, mission.id);
      expect(status.textContent).not.toContain(t("missions.fleet.cliChecking"));
      setValue(search, "Codex");
      finish();
      await flushAsync();
      expect(status.textContent).not.toContain(t("missions.fleet.cliChecking"));
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(bindingList).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["상세 유지", "검색 수정", "정렬로 이동", "상태 필터 이탈"])(
    "CLI 이름 갱신 중 상세가 사라지면 즉시 초점을 복구하고 유효한 작업만 다시 연다 (%s)", async mode => {
      const primary = newBinding("codex");
      const replacement = newBinding("codex");
      const mission = fakeMission({ title: "Release", role_bindings: [
        { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
      ] });
      const other = fakeMission({ title: "Codex tools" });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const bindingList = vi.fn().mockResolvedValueOnce({ bindings: [primary] })
        .mockImplementationOnce(async () => { await pending; return { bindings: [primary, replacement] }; });
      installListClient([mission, other], [], {
        bindingList, missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const panel = () => ui.container.querySelector<HTMLElement>(".fleet-inspector");
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
        setValue(search, "Codex");
        click(ui.container.querySelector(`[data-card-id="${mission.id}"]`));
        expect(document.activeElement).toBe(panel());
        if (mode === "정렬로 이동") act(() => sort.focus());

        const role_bindings = [{ ...mission.role_bindings[0], primary_binding_id: replacement.id }];
        if (mode === "상태 필터 이탈") {
          // 다른 작업의 CLI 조회가 끝나기 전에 실행 상태가 다시 바뀌어도 상세는 닫혀 있어야 한다.
          act(() => upsertMissionSummaries([
            { ...mission, revision: "6", state: "paused" }, { ...other, revision: "6", role_bindings },
          ]));
        } else act(() => upsertMissionSummaries([{ ...mission, revision: "6", role_bindings }]));
        expect(bindingList).toHaveBeenCalledTimes(2);
        expect(panel()).toBeNull();
        expect(document.activeElement).toBe(mode === "정렬로 이동" ? sort : search);
        if (mode === "상태 필터 이탈") {
          act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
          expect(panel()).toBeNull();
        }
        if (mode === "검색 수정") setValue(search, "Release");
        finish();
        await flushAsync();
        expect(ui.container.querySelector(`[data-card-id="${mission.id}"]`)).not.toBeNull();
        if (mode === "상세 유지") {
          expect(panel()?.querySelector("h3")?.textContent).toBe(mission.title);
          expect(document.activeElement).toBe(panel());
        } else {
          expect(panel()).toBeNull();
          expect(document.activeElement).toBe(mode === "정렬로 이동" ? sort : search);
        }
      } finally { finish(); ui.unmount(); }
    },
  );

  it.each(["유지", "입력", "커서 이동", "Escape"])("오피스에서 CLI 검색으로 돌아올 때 이름 조회 중 검색 조작을 우선한다 (%s)", async action => {
    const primary = newBinding("codex");
    const mission = fakeMission({ title: "Release", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
    ] });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    installListClient([mission], [], {
      bindingList: async () => { await pending; return { bindings: [primary] }; },
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openFleetOffice(mission.id, { query: "Codex", filter: "all", fleetPage: 0 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector("#mission-list-status")!;
      expect(status.textContent).toBe(t("missions.fleet.cliChecking"));
      expect(search.getAttribute("aria-describedby")).toContain(status.id);
      if (action === "입력") setValue(search, "Release");
      if (action === "커서 이동") pressKey(search, "Home");
      if (action === "Escape") {
        pressKey(search, "Escape");
        expect(search.value).toBe("");
        expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
        expect(document.activeElement).toBe(search);
      }
      finish();
      await flushAsync();
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
      const panel = ui.container.querySelector(".fleet-inspector");
      if (action !== "유지") {
        expect(panel).toBeNull();
        expect(document.activeElement).toBe(search);
      } else {
        expect(panel?.querySelector("h3")?.textContent).toBe(mission.title);
        expect(document.activeElement).toBe(panel);
        act(() => search.focus());
        pressKey(search, "Escape");
        expect(search.value).toBe("");
        expect(ui.container.querySelector(".fleet-inspector")).toBe(panel);
        expect(document.activeElement).toBe(search);
      }
    } finally { finish(); ui.unmount(); }
  });

  it("카드와 3D 공간에서 실행 CLI가 전부 또는 일부 미확인이어도 기본 배정과 구분한다", async () => {
    const primary = newBinding("codex");
    const backup = newBinding("claude");
    const other = newBinding("claude");
    const mission = (title: string, state: Mission["state"] = "running") => fakeMission({
      title, state, role_bindings: [{
        role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [backup.id, other.id, "missing"],
      }],
    });
    const unknown = mission("API");
    const partial = mission("UI");
    const paused = mission("Review", "paused");
    const idle = mission("Waiting");
    const row = (m: Mission, ids: string[]) => ({
      mission_id: m.id, revision: m.revision, done: 0, total: 4, running: ids.length,
      automatic_wait: 0, current_task: null, running_binding_ids: ids,
    });
    const bindingList = vi.fn().mockResolvedValue({ bindings: [primary, backup, other] });
    const missionProgress = vi.fn().mockResolvedValue({ items: [
      row(unknown, ["missing"]), row(partial, ["missing", backup.id, other.id]),
      row(paused, [backup.id]), row(idle, []),
    ] });
    installListClient([unknown, partial, paused, idle], [], { bindingList, missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const missing = t("missions.fleet.cliUnknown");
    const assigned = t("missions.list.primaryCli", { names: "Codex" });
    const check = (view: "card" | "space") => {
      const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-${view}-id="${m.id}"]`)!;
      for (const [m, names] of [[unknown, missing], [partial, "Claude Code, " + missing]] as const) {
        const button = item(m);
        const active = t("missions.fleet.activeCli", { names });
        expect(button.textContent).toContain(active);
        expect(button.title).toContain(active);
        expect(button.textContent).not.toContain(assigned);
        if (view === "card") {
          expect(button.getAttribute("aria-label")).toContain(active);
          expect(button.textContent).not.toContain("Codex");
        } else {
          expect(button.querySelector("small")?.textContent).toContain("Codex");
        }
      }
      for (const m of [paused, idle]) {
        expect(item(m).textContent).toContain(assigned);
        expect(item(m).title).not.toContain("Claude Code");
      }
    };
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      check("card");
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      check("space");
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(bindingList).toHaveBeenCalledTimes(1);
      expect(missionProgress).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("카드와 3D 공간에서 병렬 실행 수를 긴 제목과 분리하고 제목이 없어도 실행 수를 표시한다", async () => {
    const parallel = fakeMission({ title: "Frontend" });
    const unnamed = fakeMission({ title: "Backend" });
    const single = fakeMission({ title: "Review" });
    const paused = fakeMission({ title: "Paused", state: "paused" });
    const task = "화면 크기와 언어별로 사용자 설정 화면의 접근성 확인하기".repeat(3);
    const row = (m: Mission, running: number, current_task: string | null) => ({
      mission_id: m.id, revision: m.revision, done: 1, total: 5, running,
      automatic_wait: 0, current_task, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockResolvedValue({ items: [
      row(parallel, 3, task), row(unnamed, 2, null), row(single, 1, "Review changes"), row(paused, 1, "Old activity"),
    ] });
    installListClient([parallel, unnamed, single, paused], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const count = t("missions.fleet.runningTasks", { count: 3 });
    const check = (view: "card" | "space") => {
      const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-${view}-id="${m.id}"]`)!;
      const button = item(parallel);
      expect(button.querySelector(".fleet-now b")?.textContent).toBe(count);
      expect(button.querySelector(".fleet-now bdi")?.textContent).toBe(task);
      expect(button.title).toContain(count);
      expect(button.title).toContain(task);
      if (view === "card") expect(button.getAttribute("aria-label")).toBe(button.title);
      expect(item(unnamed).querySelector(".fleet-now")?.textContent).toBe(t("missions.fleet.runningTasks", { count: 2 }));
      expect(item(single).querySelector(".fleet-now")?.textContent).toBe("Review changes");
      expect(item(paused).querySelector(".fleet-now")).toBeNull();
      expect(item(paused).title).not.toContain("Old activity");
    };
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      check("card");
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      check("space");
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(missionProgress).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["cards", "spaces"] as const)("%s에서 15분 경과 시 갱신 지연과 결정·재시도 안내를 구분하고 보기 전환 후에도 유지한다", async view => {
    const updated_at = "2026-09-14T02:00:30.000Z";
    const quiet = fakeMission({ updated_at });
    const decision = fakeMission({ updated_at, open_decision_count: 3 });
    const waiting = fakeMission({ updated_at });
    const paused = fakeMission({ updated_at, state: "paused" });
    const missing = fakeMission({ updated_at });
    const missions = [quiet, decision, waiting, paused, missing];
    const missionProgress = vi.fn(async () => ({
      items: missions.filter(m => m !== missing).map(m => ({
        mission_id: m.id, revision: m.revision, done: 1, total: 3, running: 0,
        current_task: null, automatic_wait: m === waiting ? 2 : 0, running_binding_ids: [],
      })),
    }));
    installListClient(missions, [], { missionProgress });
    vi.useFakeTimers({ now: new Date("2026-09-14T02:14:30.000Z") });
    openMissionFleet();
    const commit = vi.fn();
    const ui = renderUi(<Profiler id="fleet" onRender={commit}><MissionList onClose={vi.fn()} /></Profiler>);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const switchView = async (name: "cards" | "spaces") => {
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${name}`))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(ui.container.querySelectorAll(name === "spaces" ? "[data-space-id]" : "[data-card-id]")).toHaveLength(missions.length);
    };
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
    )!;
    const check = () => {
      expect(item(quiet).querySelector(".fleet-note")?.textContent).toBe(t("missions.fleet.quiet"));
      expect(item(quiet).title).toContain(t("missions.fleet.quiet"));
      expect(item(decision).textContent).toContain(t("missions.team.decisionCount", { count: 3 }));
      expect(item(decision).querySelector(".fleet-note")).toBeNull();
      expect(item(paused).querySelector(".fleet-note")).toBeNull();
      expect(item(waiting).querySelector(".fleet-note")?.textContent).toBe(t("missions.fleet.recovering", { count: 2 }));
      expect(item(missing).querySelector(".fleet-note")?.textContent).toBe(t("missions.fleet.progressMissing"));
    };
    try {
      await tick(0);
      await tick(100);
      if (view === "spaces") await switchView(view);
      expect(item(quiet).querySelector(".fleet-note")).toBeNull();
      await tick(60000);
      check();
      commit.mockClear();
      await tick(60000);
      expect(commit).not.toHaveBeenCalled();
      await switchView(view === "spaces" ? "cards" : "spaces");
      check();
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      act(() => upsertMissionSummaries([{ ...quiet, revision: "6", updated_at: new Date().toISOString() }]));
      expect(item(quiet).querySelector(".fleet-note")).toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("검색 해제와 카드·3D 전환에서 진행률을 유지하고 새로고침·연결 교체 시 다시 읽는다", async () => {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    let done = 1;
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(mission_id => ({
        mission_id, revision: "5", done, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      })),
    }));
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const fractions = (selector: string) =>
      [...ui.container.querySelectorAll(selector + " .fleet-fraction")].map(node => node.textContent);
    const view = (name: "cards" | "spaces") =>
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${name}`))!);
    try {
      await tick(0);
      await tick(150);
      expect(fractions("[data-card-id]")).toEqual(["1 / 3", "1 / 3"]);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, a.title);
      expect(fractions("[data-card-id]")).toEqual(["1 / 3"]);
      setValue(search, "");
      expect(fractions("[data-card-id]")).toEqual(["1 / 3", "1 / 3"]);
      await tick(150);
      view("spaces");
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(fractions("[data-space-id]")).toEqual(["1 / 3", "1 / 3"]);
      await tick(150);
      view("cards");
      expect(fractions("[data-card-id]")).toEqual(["1 / 3", "1 / 3"]);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);

      done = 2;
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await tick(0);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(fractions("[data-card-id]")).toEqual(["2 / 3", "2 / 3"]);

      done = 0;
      act(() => { installListClient([a, b], [], { missionProgress }); });
      await tick(0);
      expect(fractions("[data-card-id]")).toEqual([]);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(fractions("[data-card-id]")).toEqual(["0 / 3", "0 / 3"]);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["성공", "일시 오류"] as const)("진행률 조회 중 3D로 전환하고 검색해도 요청을 공유한다 (%s)", async result => {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    let first = true;
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => {
      if (first) {
        first = false;
        await pending;
        if (result === "일시 오류") throw new RpcClientError("BUSY", "busy", true);
      }
      return { items: mission_ids.map(mission_id => ({
        mission_id, revision: "5", done: 2, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      })) };
    });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const value = (m: Mission) => ui.container.querySelector(`[data-space-id="${m.id}"] .fleet-fraction`)?.textContent;
    try {
      await tick(0);
      await tick(150);
      expect(missionProgress.mock.calls[0][0].mission_ids).toHaveLength(2);
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, a.title);
      await tick(150);
      expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(1);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      await act(async () => { resolve(); await pending; });
      if (result === "일시 오류") {
        await tick(1000);
        expect(missionProgress).toHaveBeenCalledTimes(2);
        expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      }
      expect(value(a)).toBe("2 / 3");
      setValue(search, "");
      if (result === "성공") expect(value(b)).toBe("2 / 3");
      else expect(value(b)).toBeUndefined();
      await tick(150);
      expect(value(b)).toBe("2 / 3");
      expect(missionProgress).toHaveBeenCalledTimes(result === "성공" ? 1 : 3);
      if (result === "일시 오류") expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [b.id] });
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["검색 변경", "버전 변경"] as const)(
    "%s 뒤 이전 진행률만 도착하면 현재 카드를 다시 그리지 않고 다음 조회를 이어간다", async change => {
      const a = fakeMission({ title: "Frontend" });
      const b = fakeMission({ title: "Backend" });
      const current = change === "검색 변경" ? b : { ...a, revision: "6" };
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const result = (mission: Mission, done: number) => ({ items: [{
        mission_id: mission.id, revision: mission.revision, done, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      }] });
      const missionProgress = vi.fn().mockImplementationOnce(async () => {
        await pending;
        return result(a, 1);
      }).mockResolvedValue(result(current, 2));
      installListClient([a, b], [], { missionProgress });
      vi.useFakeTimers();
      openMissionFleet();
      const commit = vi.fn();
      const ui = renderUi(<Profiler id="fleet" onRender={commit}><MissionList onClose={vi.fn()} /></Profiler>);
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      const fraction = () => ui.container.querySelector(".fleet-card .fleet-fraction")?.textContent;
      try {
        await tick(0);
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, a.title);
        await tick(150);
        expect(missionProgress).toHaveBeenCalledWith({ mission_ids: [a.id] });
        if (change === "검색 변경") setValue(search, b.title);
        else act(() => upsertMissionSummaries([current]));
        await tick(150);
        expect(missionProgress).toHaveBeenCalledTimes(1);
        commit.mockClear();
        await act(async () => { finish(); await pending; });
        expect(commit).not.toHaveBeenCalled();
        expect(fraction()).toBeUndefined();
        await tick(5);
        expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [current.id] });
        expect(fraction()).toBe("2 / 3");
        if (change === "검색 변경") {
          setValue(search, a.title);
          expect(fraction()).toBe("1 / 3");
          await tick(150);
        }
        expect(missionProgress).toHaveBeenCalledTimes(2);
      } finally { finish(); ui.unmount(); vi.useRealTimers(); }
    },
  );

  it("숨긴 카드의 진행률만 응답에 있어도 화면에 남은 카드의 누락을 알리고 해당 카드만 재시도한다", async () => {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const row = (mission: Mission) => ({
      mission_id: mission.id, revision: mission.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [row(a)] };
    }).mockResolvedValue({ items: [row(b)] });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      await tick(150);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, b.title);
      await act(async () => { finish(); await pending; });
      expect(ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent)
        .toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
      click(ui.container.querySelector(".fleet-progress-notice button"));
      await tick(5);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [b.id] });
      setValue(search, "");
      expect(ui.container.querySelectorAll(".fleet-card .fleet-fraction")).toHaveLength(2);
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it("새로고침 전 요청이 늦게 끝나도 같은 버전의 새 진행률을 덮어쓰지 않는다", async () => {
    const mission = fakeMission();
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    let calls = 0;
    const missionProgress = vi.fn(async () => {
      const done = ++calls;
      if (done === 1) await pending;
      return { items: [{
        mission_id: mission.id, revision: mission.revision, done, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      }] };
    });
    installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const value = () => ui.container.querySelector(".fleet-card .fleet-fraction")?.textContent;
    try {
      await tick(0);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await tick(0);
      await tick(150);
      expect(value()).toBe("2 / 3");
      await act(async () => { resolve(); await pending; });
      // 기존 DOM에 남은 수치뿐 아니라 다시 연 카드가 읽는 값도 확인한다.
      for (const view of ["status", "cards"] as const) {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${view}`))!);
      }
      expect(value()).toBe("2 / 3");
      await tick(150);
      expect(value()).toBe("2 / 3");
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("조회 중 한 작업의 버전이 바뀌면 나머지 응답을 유지하고 바뀐 작업만 다시 읽는다", async () => {
    const a = fakeMission();
    const b = fakeMission();
    let resolve!: () => void;
    const pending = new Promise<void>(done => { resolve = done; });
    let calls = 0;
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => {
      const first = ++calls === 1;
      if (first) await pending;
      return { items: mission_ids.map(mission_id => ({
        mission_id, revision: first ? "5" : "6", done: first ? 1 : 2, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      })) };
    });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const value = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"] .fleet-fraction`)?.textContent;
    try {
      await tick(0);
      await tick(110);
      act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      await act(async () => { resolve(); await pending; });
      expect(value(b)).toBe("1 / 3");
      await tick(5);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      expect(value(a)).toBe("2 / 3");
      expect(value(b)).toBe("1 / 3");
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["카드", "검색", "3D"] as const)("조회 중 갱신된 목록과 일치하는 진행률은 즉시 쓰고 불일치한 작업만 다시 읽는다 (%s)", async mode => {
    const mission = fakeMission({ title: "Frontend", revision: "9007199254740992" });
    const latest = { ...mission, revision: "9007199254740993" };
    const other = fakeMission({ title: "Backend" });
    const updated = { ...other, revision: mode === "검색" ? "6" : "7" };
    const row = (m: Mission, done: number) => ({
      mission_id: m.id, revision: m.revision, done, total: 4, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [row(latest, 2), row({ ...other, revision: "6" }, 1)] };
    }).mockResolvedValue({ items: [row(updated, 3)] });
    installListClient([mission, other], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const fraction = (m: Mission) => ui.container.querySelector(
      `[data-card-id="${m.id}"] .fleet-fraction, [data-space-id="${m.id}"] .fleet-fraction`,
    )?.textContent;
    try {
      await tick(0);
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      if (mode === "검색") setValue(search, other.title);
      if (mode === "3D") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(ui.container.querySelectorAll("[data-space-id]")).toHaveLength(2);
      }
      act(() => upsertMissionSummaries([latest, updated]));
      await act(async () => { finish(); await pending; });
      if (mode === "검색") {
        expect(fraction(mission)).toBeUndefined();
        setValue(search, "");
      }
      expect(fraction(mission)).toBe("2 / 4");
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
      if (mode === "검색") {
        expect(fraction(other)).toBe("1 / 4");
        await tick(3100);
        expect(missionProgress).toHaveBeenCalledTimes(1);
        return;
      }
      expect(fraction(other)).toBeUndefined();
      await tick(150);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [other.id] });
      expect(fraction(other)).toBe("3 / 4");
      expect(fraction(mission)).toBe("2 / 4");
      await tick(3000);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it("조회 도중 상태와 시간이 차례로 바뀌면 마지막 상태 변경부터 집계한 진행률을 바로 표시한다", async () => {
    const boundary = fakeMission({ title: "Build" });
    const later = fakeMission({ title: "Test" });
    const stale = fakeMission({ title: "Deploy" });
    const legacy = fakeMission({ title: "Legacy" });
    const missions = [boundary, later, stale, legacy];
    const semantic = "9007199254740993";
    const latest = "9007199254740995";
    const row = (mission: Mission, revision: string, current_task: string) => ({
      mission_id: mission.id, revision, done: 2, total: 4, running: 1,
      current_task, automatic_wait: 0, running_binding_ids: [],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [
        row(boundary, semantic, "Compile"), row(later, "9007199254740994", "Verify"),
        row(stale, "9007199254740992", "Obsolete"), row(legacy, semantic, "Unknown"),
      ] };
    }).mockResolvedValue({ items: [row(stale, latest, "Publish"), row(legacy, latest, "Check")] });
    installListClient(missions, [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const task = (mission: Mission) => ui.container.querySelector(`[data-card-id="${mission.id}"] .fleet-now`)?.textContent;
    try {
      await tick(0);
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      act(() => upsertMissionSummaries(missions.map(m => ({
        ...m, revision: latest, semantic_revision: m === legacy ? null : semantic,
      }))));
      await act(async () => { finish(); await pending; });
      expect(task(boundary)).toBe("Compile");
      expect(task(later)).toBe("Verify");
      expect(task(stale)).toBeUndefined();
      expect(task(legacy)).toBeUndefined();
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: expect.arrayContaining([stale.id, legacy.id]) });
      expect(missionProgress.mock.calls[1][0].mission_ids).toHaveLength(2);
      expect(task(stale)).toBe("Publish");
      expect(task(legacy)).toBe("Check");

      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      const roomTask = (m: Mission) => ui.container.querySelector(`[data-space-id="${m.id}"] .fleet-now`)?.textContent;
      expect(missions.map(roomTask)).toEqual(["Compile", "Verify", "Publish", "Check"]);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["상태 변경", "같은 버전의 요약 교체"])("시간 갱신에는 진행률을 유지하고 %s 시 해당 작업만 다시 읽는다", async mode => {
    const a = fakeMission({ title: "Frontend", semantic_revision: "5" });
    const b = fakeMission({ title: "Backend", semantic_revision: "5" });
    const changed = mode === "상태 변경" ? { ...a, revision: "9", semantic_revision: "9" }
      : { ...a, revision: "8", active_time_ms: "3000", title: "Frontend v2" };
    const row = (m: Mission, revision: string, done: number) => ({
      mission_id: m.id, revision, done, total: 3, running: 1,
      automatic_wait: 0, current_task: done === 1 ? "Build" : "Verify", running_binding_ids: [],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [row(a, "5", 1), row(b, "6", 1)] };
    }).mockResolvedValue({ items: [row(a, changed.revision, 2)] });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`)!;
    try {
      await tick(0);
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, revision: "7", active_time_ms: "2000" }))));
      await act(async () => { finish(); await pending; });
      for (const m of [a, b]) expect(card(m).textContent).toContain("Build");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, a.title);
      act(() => upsertMissionSummaries([a, b].map(m => ({ ...m, revision: "8", active_time_ms: "3000" }))));
      expect(card(a).querySelector(".fleet-fraction")?.textContent).toBe("1 / 3");
      setValue(search, "");
      expect(card(b).querySelector(".fleet-fraction")?.textContent).toBe("1 / 3");
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);

      act(() => upsertMissionSummaries([changed]));
      expect(card(a).querySelector(".fleet-fraction, .fleet-now")).toBeNull();
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      expect(card(a).textContent).toContain("Verify");
      expect(card(b).textContent).toContain("Build");
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it("목록보다 앞선 진행률만 재확인하고 같은 응답의 정상·누락·이전 버전을 구분한다", async () => {
    const current = fakeMission({ title: "Current" });
    const pending = fakeMission({ title: "Pending", revision: "9007199254740992" });
    const updated = { ...pending, revision: "9007199254740993" };
    const missing = fakeMission({ title: "Missing" });
    const stale = fakeMission({ title: "Stale" });
    const row = (m: Mission, done: number) => ({
      mission_id: m.id, revision: m.revision, done, total: 4, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockResolvedValueOnce({
      items: [row(current, 1), row(updated, 2), row({ ...stale, revision: "4" }, 1)],
    }).mockResolvedValue({ items: [row(updated, 3)] });
    installListClient([current, pending, missing, stale], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`)!;
    const notice = () => ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent;
    try {
      await tick(0);
      await tick(150);
      expect(card(current).querySelector(".fleet-fraction")?.textContent).toBe("1 / 4");
      expect(card(pending).querySelector(".fleet-fraction")).toBeNull();
      expect(card(pending).textContent).toContain(t("missions.fleet.progressRetrying"));
      for (const m of [missing, stale]) expect(card(m).hasAttribute("data-progress-unavailable")).toBe(true);
      expect(notice()).toContain(t("missions.fleet.progressUnavailable", { count: 2 }));
      expect(notice()).toContain(t("missions.fleet.progressRetryCount", { count: 1 }));

      act(() => upsertMissionSummaries([updated]));
      await tick(150);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [pending.id] });
      expect(card(updated).querySelector(".fleet-fraction")?.textContent).toBe("3 / 4");
      expect(notice()).toBe(t("missions.fleet.progressUnavailable", { count: 2 }));
      await tick(3000);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["응답 전", "응답 후"] as const)("%s 중간 버전은 건너뛰고 목록이 진행률 버전에 도달한 작업만 다시 읽는다", async timing => {
    const mission = fakeMission({ revision: "9007199254740991" });
    const intermediate = { ...mission, revision: "9007199254740992" };
    const latest = { ...mission, revision: "9007199254740993" };
    const other = fakeMission();
    const row = (m: Mission, done: number) => ({
      mission_id: m.id, revision: m.revision, done, total: 4, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [row(latest, 1), row(other, 1)] };
    }).mockResolvedValueOnce({ items: [row({ ...other, revision: "6" }, 2)] })
      .mockResolvedValueOnce({ items: [row(latest, 3)] });
    installListClient([mission, other], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`)!;
    try {
      await tick(0);
      await tick(100);
      if (timing === "응답 전") act(() => upsertMissionSummaries([intermediate]));
      await act(async () => { finish(); await pending; });
      if (timing === "응답 후") act(() => upsertMissionSummaries([intermediate]));
      act(() => upsertMissionSummaries([{ ...other, revision: "6" }]));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [other.id] });
      expect(card(other).querySelector(".fleet-fraction")?.textContent).toBe("2 / 4");
      expect(card(mission).querySelector(".fleet-fraction")).toBeNull();
      expect(card(mission).textContent).toContain(t("missions.fleet.progressRetrying"));
      act(() => upsertMissionSummaries([latest]));
      await tick(150);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [mission.id] });
      expect(card(mission).querySelector(".fleet-fraction")?.textContent).toBe("3 / 4");
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
      await tick(3000);
      expect(missionProgress).toHaveBeenCalledTimes(3);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["검색", "보기 전환", "만료 후 복귀"] as const)("중간 버전 갱신에도 최초 응답부터 3초 후 수동 재확인을 제공한다 (%s)", async mode => {
    const mission = fakeMission();
    const row = {
      mission_id: mission.id, revision: "9", done: 2, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    };
    const missionProgress = vi.fn().mockResolvedValue({ items: [row] });
    installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const view = (key: "cards" | "status") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${key}`))!);
    try {
      await tick(0);
      await tick(100);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      if (mode === "검색") setValue(search, "no-matching-mission");
      else view("status");
      await tick(1000);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await tick(mode === "만료 후 복귀" ? 2200 : 1000);
      expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
      if (mode === "검색") setValue(search, "");
      else view("cards");
      if (mode !== "만료 후 복귀") {
        expect(ui.container.querySelector(".fleet-card .fleet-note")?.textContent).toBe(t("missions.fleet.progressRetrying"));
        act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
        await tick(999);
        expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
        expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      }
      await tick(1);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-progress-unavailable]")?.getAttribute("data-card-id")).toBe(mission.id);
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
      act(() => retry.focus());
      act(() => upsertMissionSummaries([{ ...mission, revision: "8" }]));
      await tick(150);
      expect(document.activeElement).toBe(retry);
      expect(ui.container.querySelector("[data-progress-unavailable]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      click(retry);
      await tick(5);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector(".fleet-fraction")).toBeNull();
      act(() => upsertMissionSummaries([{ ...mission, revision: "9" }]));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(ui.container.querySelector(".fleet-fraction")?.textContent).toBe("2 / 3");
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["검색", "상태 필터"] as const)("시한이 지난 작업을 %s로 숨겨도 중간 버전에서 자동 조회를 재개하지 않는다", async mode => {
    const mission = fakeMission({ title: "Frontend" });
    const other = fakeMission({ title: "Backend", state: "paused" });
    const row = (mission_id: string, revision: string, done: number) => ({
      mission_id, revision, done, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn()
      .mockResolvedValueOnce({ items: [row(mission.id, "9", 1), row(other.id, other.revision, 1)] })
      .mockResolvedValue({ items: [row(mission.id, "9", 2)] });
    installListClient([mission, other], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const filter = (hide: boolean) => {
      if (mode === "검색") setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, hide ? other.title : "");
      else click(ui.container.querySelector(hide ? "[data-testid=mission-list-filter-paused]" : "[data-testid=mission-list-filter-all]"));
    };
    try {
      await tick(0);
      await tick(100);
      await tick(3000);
      expect(ui.container.querySelector(".fleet-progress-notice button")).not.toBeNull();
      filter(true);
      expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(other.id);
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await tick(150);
      filter(false);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector("[data-progress-unavailable]")?.getAttribute("data-card-id")).toBe(mission.id);
      expect(ui.container.querySelector(".fleet-progress-notice button")).not.toBeNull();
      filter(true);
      act(() => upsertMissionSummaries([{ ...mission, revision: "9" }]));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      filter(false);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [mission.id] });
      expect(ui.container.querySelector(`[data-card-id="${mission.id}"] .fleet-fraction`)?.textContent).toBe("2 / 3");
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["응답 전", "응답 후"] as const)("%s 실제 목록에서 빠진 작업이 다시 나타나면 이전 진행률 대기를 이어받지 않는다", async timing => {
    const mission = fakeMission({ title: "Frontend" });
    const other = fakeMission({ title: "Backend" });
    const next = fakeMission({ title: "Docs" });
    const row = {
      mission_id: mission.id, revision: mission.revision, done: 2, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [{ ...row, revision: "9" }] };
    }).mockResolvedValue({ items: [row] });
    const client = installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, mission.title);
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      if (timing === "응답 후") {
        await act(async () => { finish(); await pending; });
        expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
      }
      // 새 작업 알림으로 목록만 갱신해 수동 새로고침에 의한 캐시 초기화를 피한다.
      client.lists.active = [other];
      act(() => upsertMissionSummaries([other]));
      await tick(0);
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      if (timing === "응답 전") await act(async () => { finish(); await pending; });
      client.lists.active = [mission, other, next];
      act(() => upsertMissionSummaries([next]));
      await tick(0);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [mission.id] });
      expect(ui.container.querySelector(".fleet-fraction")?.textContent).toBe("2 / 3");
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it("목록 버전이 뒤처지면 중복 조회 없이 기다리고 갱신이 지연되면 수동 재확인을 제공한다", async () => {
    const mission = fakeMission();
    const missionProgress = vi.fn().mockResolvedValue({ items: [{
      mission_id: mission.id, revision: "6", done: 2, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    }] });
    installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      await tick(100);
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
      await tick(2999);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
      await tick(1);
      expect(ui.container.querySelector(".fleet-progress-notice button")).not.toBeNull();
      expect(ui.container.querySelector(".fleet-progress-retrying, .fleet-fraction")).toBeNull();
      await tick(5000);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      click(ui.container.querySelector(".fleet-progress-notice button"));
      await tick(5);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each([false, true])("다른 조회가 느려도 목록 갱신 대기는 제때 끝나고 재확인 요청은 순서대로 보낸다 (검색 전환 %s)", async hide => {
    const waiting = fakeMission({ title: "Frontend" });
    const updated = { ...waiting, revision: "6" };
    const slow = fakeMission({ title: "Backend" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const result = (m: Mission) => ({ items: [{
      mission_id: m.id, revision: m.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    }] });
    const missionProgress = vi.fn()
      .mockResolvedValueOnce(result(updated))
      .mockImplementationOnce(async () => { await pending; return result(slow); })
      .mockResolvedValueOnce(result(updated));
    installListClient([waiting, slow], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const retry = () => ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button");
    try {
      await tick(0);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, waiting.title);
      await tick(100);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [waiting.id] });
      setValue(search, "");
      await tick(100);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [slow.id] });
      if (hide) {
        setValue(search, slow.title);
        expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
      }
      await tick(2899);
      if (hide) setValue(search, "");
      expect(retry()).toBeNull();
      expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
      await tick(1);
      expect(ui.container.querySelector("[data-progress-unavailable]")?.getAttribute("data-card-id")).toBe(waiting.id);
      expect(retry()).not.toBeNull();
      click(retry());
      await tick(150);
      expect(retry()).toBeNull();
      expect(missionProgress).toHaveBeenCalledTimes(2);
      act(() => upsertMissionSummaries([updated]));
      await act(async () => { finish(); await pending; });
      await tick(5);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [waiting.id] });
      expect(ui.container.querySelectorAll(".fleet-fraction")).toHaveLength(2);
      expect(ui.container.querySelector(".fleet-progress-retrying, .fleet-progress-notice")).toBeNull();
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["카드 표시 중", "검색 중"])("%s 목록에서 빠졌다 돌아온 작업만 이전 진행률과 실행 내용을 지우고 다시 읽는다", async mode => {
    const returning = fakeMission({ title: "Deploy API" });
    const kept = fakeMission({ title: "Deploy UI" });
    const replacement = fakeMission({ title: "Backup" });
    const next = fakeMission({ title: "Docs" });
    let done = 1;
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(mission_id => ({
        mission_id, revision: returning.revision, done, total: 3, running: 1,
        automatic_wait: 0, current_task: done === 1 ? "Compile" : "Verify", running_binding_ids: [],
      })),
    }));
    const client = installListClient([returning, kept], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const card = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${m.id}"]`);
    try {
      await tick(0);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      await tick(100);
      expect(card(returning)?.title).toContain("Compile");
      expect(card(kept)?.title).toContain("Compile");
      if (mode === "검색 중") setValue(search, kept.title);

      // 전체 수가 같아도 목록 구성은 바뀐다. 검색으로 숨긴 작업도 목록 이탈을 반영한다.
      client.lists.active = [replacement, kept];
      act(() => upsertMissionSummaries([replacement]));
      await tick(0);
      expect(card(returning)).toBeNull();
      done = 2;
      client.lists.active = [{ ...returning }, kept, next];
      act(() => upsertMissionSummaries([next]));
      await tick(0);
      expect(useMissionStore.getState().missions[returning.id]).toBe(returning);
      if (mode === "검색 중") {
        await tick(150);
        setValue(search, "Deploy");
      }
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(card(returning)!.querySelector(".fleet-fraction, .fleet-now")).toBeNull();
      expect(card(returning)!.getAttribute("aria-label")).not.toContain("Compile");
      expect(card(kept)?.querySelector(".fleet-fraction")?.textContent).toBe("1 / 3");
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [returning.id] });
      expect(card(returning)?.querySelector(".fleet-fraction")?.textContent).toBe("2 / 3");
      expect(card(returning)?.title).toContain("Verify");
      expect(card(kept)?.title).toContain("Compile");
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["카드", "3D", "검색", "늦은 응답", "응답 누락", "요약 대기"])(
    "한 번의 렌더 전에 목록에서 빠졌다 돌아온 작업만 진행률을 다시 읽는다 · %s", async mode => {
      const returning = fakeMission({ title: "Frontend" });
      const kept = fakeMission({ title: "Backend" });
      const row = (mission: Mission, done: number) => ({
        mission_id: mission.id, revision: mission.revision, done, total: 3, running: 1,
        automatic_wait: 0, current_task: done === 1 ? "Compile" : "Verify", running_binding_ids: [],
      });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const missionProgress = vi.fn().mockImplementationOnce(async () => {
        if (mode === "늦은 응답") await pending;
        const items = [row(kept, 1)];
        if (mode !== "응답 누락") items.push({ ...row(returning, 1), revision: mode === "요약 대기" ? "9" : returning.revision });
        return { items };
      }).mockResolvedValue({ items: [row(returning, 2)] });
      const client = installListClient([returning, kept], [], { missionProgress });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
        `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
      )!;
      try {
        await tick(0);
        await tick(100);
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        if (mode === "검색") setValue(search, kept.title);
        if (mode === "3D") {
          click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
          await act(async () => { await vi.dynamicImportSettled(); });
          expect(item(returning).dataset.spaceId).toBe(returning.id);
        }
        if (mode === "응답 누락") expect(ui.container.querySelector(".fleet-progress-notice")).not.toBeNull();
        if (mode === "요약 대기") expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
        if (mode === "카드" || mode === "3D") expect(item(returning).title).toContain("Compile");
        client.lists.active = [kept];
        const missing = await listAllMissions(getMissionClient()!, false);
        client.lists.active = [{ ...returning }, kept];
        const restored = await listAllMissions(getMissionClient()!, false);
        act(() => { upsertMissionSummaries(missing); upsertMissionSummaries(restored); });
        if (mode === "늦은 응답") await act(async () => { finish(); await pending; });
        if (mode === "검색") {
          await tick(150);
          expect(item(returning)).toBeNull();
          setValue(search, "");
        }
        expect(missionProgress).toHaveBeenCalledTimes(1);
        expect(item(returning).querySelector(".fleet-fraction, .fleet-now")).toBeNull();
        expect(item(returning).title).not.toContain("Compile");
        expect(item(kept).title).toContain("Compile");
        expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
        await tick(100);
        expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [returning.id] });
        expect(item(returning).title).toContain("Verify");
        expect(item(kept).querySelector(".fleet-fraction")?.textContent).toBe("1 / 3");
        await tick(3000);
        expect(missionProgress).toHaveBeenCalledTimes(2);
      } finally { finish(); ui.unmount(); vi.useRealTimers(); }
    },
  );

  it.each(["응답 누락", "자동 재시도 대기"])("진행률 %s 중 실제 목록에서 빠진 작업이 같은 버전으로 돌아오면 새로 조회한다", async mode => {
    const mission = fakeMission({ title: "Frontend" });
    const other = fakeMission({ title: "Backend" });
    const next = fakeMission({ title: "Docs" });
    const missionProgress = vi.fn();
    if (mode === "응답 누락") missionProgress.mockResolvedValueOnce({ items: [] });
    else missionProgress.mockRejectedValueOnce(new RpcClientError("BUSY", "busy", true));
    missionProgress.mockResolvedValue({ items: [{
      mission_id: mission.id, revision: mission.revision, done: 2, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    }] });
    const client = installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, mission.title);
      await tick(100);
      expect(ui.container.querySelector(mode === "응답 누락" ? ".fleet-progress-notice" : ".fleet-progress-retrying")).not.toBeNull();

      // 검색으로 가려진 동안 목록에서 제외됐다가 같은 내용의 새 요약으로 돌아온다.
      setValue(search, "no-matching-mission");
      const reads = client.listCalls.length;
      client.lists.active = [other];
      act(() => upsertMissionSummaries([other]));
      await tick(0);
      expect(client.listCalls).toHaveLength(reads + 1);
      client.lists.active = [{ ...mission }, other, next];
      act(() => upsertMissionSummaries([next]));
      await tick(0);
      expect(client.listCalls).toHaveLength(reads + 2);
      expect(useMissionStore.getState().missions[mission.id]).toBe(mission);
      expect(missionProgress).toHaveBeenCalledTimes(1);

      setValue(search, mission.title);
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [mission.id] });
      expect(ui.container.querySelector(".fleet-fraction")?.textContent).toBe("2 / 3");
      await tick(3000);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("검색 중 실행 시간이 바뀌어도 진행률 재시도 대기 시간과 횟수를 유지한다", async () => {
    const mission = fakeMission({ title: "Frontend", semantic_revision: "5" });
    const missionProgress = vi.fn().mockRejectedValue(new RpcClientError("BUSY", "busy", true));
    installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      await tick(100);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      for (const [delay, calls] of [[1000, 1], [2000, 2]] as const) {
        expect(ui.container.querySelector(".fleet-card .fleet-note")?.textContent).toBe(t("missions.fleet.progressRetrying"));
        expect(ui.container.querySelector(".fleet-progress-retrying [role=status]")?.textContent)
          .toBe(t("missions.fleet.progressRetryCount", { count: 1 }));
        setValue(search, "no-matching-mission");
        expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
        act(() => upsertMissionSummaries([{ ...mission, revision: String(5 + calls), active_time_ms: String(calls * 1000) }]));
        await tick(200);
        setValue(search, "");
        await tick(delay - 201);
        expect(missionProgress).toHaveBeenCalledTimes(calls);
        expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
        await tick(1);
        expect(missionProgress).toHaveBeenCalledTimes(calls + 1);
      }
      expect(ui.container.querySelector(".fleet-card .fleet-note")?.textContent).toBe(t("missions.fleet.progressMissing"));
      expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
      setValue(search, "no-matching-mission");
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      setValue(search, "");
      act(() => upsertMissionSummaries([{ ...mission, revision: "8", active_time_ms: "3000" }]));
      await tick(3000);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent)
        .toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("진행률 재확인 중 검색과 3D 전환을 해도 요청을 중복하지 않고 응답이 올 때까지 해당 작업에만 안내한다", async () => {
    const a = fakeMission({ title: "Frontend", updated_at: "2020-01-01T00:00:00Z" });
    const b = fakeMission({ title: "Backend" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const row = (mission: Mission) => ({
      mission_id: mission.id, revision: mission.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [row(b)] }).mockImplementationOnce(async () => {
      await pending;
      return { items: [row(a)] };
    });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
    )!;
    const notice = () => ui.container.querySelector(".fleet-progress-retrying [role=status]");
    try {
      await tick(0);
      await tick(150);
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
      expect(retry.textContent).toBe(t("missions.fleet.retryProgress"));
      expect(document.getElementById(retry.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
      click(retry);
      expect(retry.isConnected).toBe(false);
      expect(item(a).getAttribute("aria-label")).toContain(t("missions.fleet.progressRetrying"));
      expect(item(a).textContent).not.toContain(t("missions.fleet.quiet"));
      expect(item(b).textContent).not.toContain(t("missions.fleet.progressRetrying"));
      await tick(5);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, b.title);
      expect(notice()).toBeNull();
      setValue(search, "");
      click([...ui.container.querySelectorAll(".mission-map header button")].find(button =>
        button.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      await tick(150);
      expect(item(a).dataset.spaceId).toBe(a.id);
      expect(item(a).textContent).toContain(t("missions.fleet.progressRetrying"));
      expect(notice()?.textContent).toBe(t("missions.fleet.progressRetryCount", { count: 1 }));
      expect(ui.container.querySelector("[data-progress-unavailable], .fleet-progress-notice")).toBeNull();
      await act(async () => { finish(); await pending; });
      expect(notice()).toBeNull();
      expect(item(a).textContent).not.toContain(t("missions.fleet.progressRetrying"));
      expect(ui.container.querySelectorAll(".fleet-fraction")).toHaveLength(2);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); vi.useRealTimers(); }
  });

  it("검색으로 숨겨 둔 작업이 갱신되면 이전 진행률 오류를 버리고 새 버전을 조회한다", async () => {
    const mission = fakeMission();
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [] }).mockResolvedValue({
      items: [{
        mission_id: mission.id, revision: "6", done: 2, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      }],
    });
    installListClient([mission], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      await tick(150);
      expect(ui.container.querySelector("[data-progress-unavailable]")).not.toBeNull();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "no-matching-mission");
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      setValue(search, "");
      expect(ui.container.querySelector("[data-progress-unavailable], .fleet-progress-notice")).toBeNull();
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector(".fleet-fraction")?.textContent).toBe("2 / 3");
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["카드", "3D", "자동 재시도", "응답 대기"])("연결이 끊기면 진행률 조회를 멈추고 재접속 시 한 번 갱신한다 · %s", async mode => {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    const row = (m: Mission, done: number) => ({
      mission_id: m.id, revision: m.revision, done, total: 3, running: 1,
      automatic_wait: done === 1 ? 1 : 0, current_task: done === 1 ? "Compile" : "Verify", running_binding_ids: [],
    });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockImplementationOnce(async () => {
      if (mode === "자동 재시도") throw new RpcClientError("BUSY", "busy", true);
      if (mode === "응답 대기") await pending;
      return { items: [row(a, 1)] };
    }).mockResolvedValue({ items: [row(a, 2), row(b, 2)] });
    const client = installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const fractions = () => [...ui.container.querySelectorAll(".fleet-fraction")].map(node => node.textContent);
    const manual = mode === "카드" || mode === "3D";
    const frontend = () => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${a.id}"], [data-space-id="${a.id}"]`,
    )!;
    const lastKnown = t("missions.fleet.lastKnownState", { state: t("missions.missionState.running") });
    const activeCli = t("missions.fleet.activeCli", { names: t("missions.fleet.cliUnknown") });
    const waiting = t("missions.fleet.recovering", { count: 1 });
    try {
      await tick(0);
      await tick(150);
      if (mode === "3D") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(ui.container.querySelector("[data-space-id]")).not.toBeNull();
      }
      if (mode === "자동 재시도") expect(ui.container.querySelector(".fleet-progress-retrying")).not.toBeNull();
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button");
      if (manual) {
        expect(frontend().title).toContain("Compile");
        expect(frontend().title).toContain(activeCli);
        expect(frontend().title).toContain(waiting);
        act(() => retry!.focus());
      }
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(frontend().textContent).toContain(lastKnown);
      expect(frontend().title).toContain(lastKnown);
      expect(frontend().querySelector(".fleet-now, [data-auto]")).toBeNull();
      expect(frontend().title).not.toContain("Compile");
      expect(frontend().title).not.toContain(activeCli);
      expect(frontend().title).not.toContain(waiting);
      expect(frontend().title).not.toContain(t("missions.fleet.quiet"));
      if (manual) {
        expect(retry!.getAttribute("aria-disabled")).toBe("true");
        click(retry);
        expect(document.activeElement).toBe(retry);
        const jump = ui.container.querySelector<HTMLButtonElement>("[data-progress-jump]")!;
        expect(jump.textContent).toBe(t("missions.fleet.showMissingProgress"));
        click(jump);
        expect(document.activeElement).toBe(ui.container.querySelector("[data-progress-unavailable]"));
      }
      await act(async () => { finish(); await pending; });
      await tick(5000);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(fractions()).toEqual(manual ? ["1 / 3"] : []);
      expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.progressRetrying"));
      if (!manual) expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();

      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await tick(0);
      expect(frontend().title).not.toContain("Compile");
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(fractions()).toEqual(["2 / 3", "2 / 3"]);
      expect(frontend().textContent).not.toContain(lastKnown);
      expect(frontend().title).toContain("Verify");
      expect(frontend().title).toContain(activeCli);
      expect(frontend().title).not.toContain(waiting);
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      expect(client.controlCalls).toHaveLength(0);
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
      vi.useRealTimers();
    }
  });

  it.each(["cards", "spaces"] as const)("%s에서 재조회나 선택 변경 없이 진행률 미확인 작업만 화면 순서로 순환한다", async view => {
    const missions = ["api", "web", "db", "api"].map((repo, index) =>
      fakeMission({ id: "build-" + index, title: "Build", repository_path: "/" + repo }));
    const healthy = missions[1];
    const missionProgress = vi.fn().mockResolvedValue({ items: [{
      mission_id: healthy.id, revision: healthy.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    }] });
    const client = installListClient(missions, [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const navigate = (key: string, options: KeyboardEventInit = {}) => {
      const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, key, altKey: true, ...options });
      dispatch(document.activeElement!, event);
      return event.defaultPrevented;
    };
    try {
      await tick(0);
      await tick(150);
      if (view === "spaces") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
      } else {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector(`[data-card-id="${healthy.id}"]`));
      }
      const attr = view === "cards" ? "data-card-id" : "data-space-id";
      const missing = [...ui.container.querySelectorAll<HTMLButtonElement>(`[${attr}]`)]
        .filter(item => item.getAttribute(attr) !== healthy.id);
      expect(missing.map(item => item.getAttribute(attr))).toEqual(view === "spaces"
        ? ["build-0", "build-3", "build-2"] : ["build-0", "build-2", "build-3"]);
      const [first, second, last] = missing;
      const jump = ui.container.querySelector<HTMLButtonElement>("[data-progress-jump]")!;
      const previous = ui.container.querySelector<HTMLButtonElement>("[data-progress-previous]")!;
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
      expect(jump.textContent).toBe(t("missions.fleet.nextMissingProgress"));
      expect(previous.textContent).toBe(t("missions.fleet.previousMissingProgress"));
      expect(previous.getAttribute("aria-describedby")).toBe(jump.getAttribute("aria-describedby"));
      expect(jump.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent))
        .toEqual([t("missions.fleet.progressUnavailable", { count: 3 }), t("missions.fleet.progressKeys")]);
      act(() => jump.focus());
      click(jump);
      expect(document.activeElement).toBe(first);
      click(previous);
      expect(document.activeElement).toBe(last);
      click(previous);
      expect(document.activeElement).toBe(second);
      act(() => retry.focus());
      expect(navigate("ArrowUp")).toBe(true);
      expect(document.activeElement).toBe(first);
      expect(first.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
      expect(navigate("ArrowDown", { isComposing: true })).toBe(false);
      expect(navigate("ArrowDown", { ctrlKey: true })).toBe(false);
      expect(document.activeElement).toBe(first);
      click(jump);
      expect(document.activeElement).toBe(second);
      expect(navigate("ArrowDown")).toBe(true);
      expect(document.activeElement).toBe(last);
      expect(navigate("ArrowDown")).toBe(true);
      expect(document.activeElement).toBe(first);
      expect(navigate("ArrowUp")).toBe(true);
      expect(document.activeElement).toBe(last);
      act(() => jump.focus());
      expect(navigate("ArrowDown")).toBe(true);
      expect(document.activeElement).toBe(first);
      expect(navigate("ArrowUp")).toBe(true);
      expect(document.activeElement).toBe(last);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(client.controlCalls).toHaveLength(0);
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      if (view === "cards") {
        expect([...ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")].map(b => b.getAttribute(attr)))
          .toEqual([healthy.id]);
      }
      act(() => jump.focus());
      act(() => upsertMissionSummaries(missions.map(m => ({ ...m, revision: "6" }))));
      expect(jump.isConnected).toBe(false);
      expect(document.activeElement).toBe(first);
      expect(first.hasAttribute("aria-keyshortcuts")).toBe(false);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["cards", "spaces"] as const)("%s에서 미확인 작업이 한 건 남으면 이전 버튼의 초점을 남은 이동 버튼에 돌린다", async view => {
    const missions = ["a", "b", "c"].map(id => fakeMission({ id, title: "Build " + id }));
    const missionProgress = vi.fn().mockResolvedValue({ items: [] });
    const client = installListClient(missions, [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const previous = () => ui.container.querySelector<HTMLButtonElement>("[data-progress-previous]");
    try {
      await tick(0);
      await tick(150);
      if (view === "spaces") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
      }
      const items = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id], [data-space-id]")];
      const [first, , last] = items;
      expect(items).toHaveLength(3);
      act(() => previous()!.focus());
      act(() => upsertMissionSummaries(missions.slice(1).map(m => ({ ...m, revision: "6" }))));
      const jump = ui.container.querySelector<HTMLButtonElement>("[data-progress-jump]")!;
      expect(previous()).toBeNull();
      expect(jump.textContent).toBe(t("missions.fleet.showMissingProgress"));
      expect(document.activeElement).toBe(jump);
      click(jump);
      expect(document.activeElement).toBe(first);
      expect(missionProgress).toHaveBeenCalledTimes(1);

      // 모든 오류가 동시에 사라지면 이전 버튼이 가리키던 작업으로 돌아간다.
      await tick(150);
      act(() => previous()!.focus());
      act(() => upsertMissionSummaries(missions.map(m => ({ ...m, revision: "7" }))));
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      expect(document.activeElement).toBe(last);
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["cards", "spaces"] as const)("%s에서 진행률이 누락된 작업만 표시하고 재시도 시 해당 작업에 초점을 둔다", async view => {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    const row = (m: Mission) => ({
      mission_id: m.id, revision: m.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [row(a)] }).mockResolvedValue({ items: [row(b)] });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
    )!;
    try {
      await tick(0);
      await tick(150);
      expect(item(b).getAttribute("aria-label")).toContain(t("missions.fleet.progressMissing"));
      if (view === "spaces") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(item(b).dataset.spaceId).toBe(b.id);
      }
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(item(a).textContent).not.toContain(t("missions.fleet.progressMissing"));
      expect(item(b).textContent).toContain(t("missions.fleet.progressMissing"));
      expect(item(b).textContent).not.toContain(t("missions.fleet.quiet"));
      act(() => item(a).focus());
      const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
      act(() => retry.focus());
      click(retry);
      expect(document.activeElement).toBe(item(b));
      await tick(5);
      expect(missionProgress).toHaveBeenCalledTimes(2);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [b.id] });
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      expect(item(b).textContent).not.toContain(t("missions.fleet.progressMissing"));
      expect(ui.container.querySelectorAll(".fleet-fraction")).toHaveLength(2);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["cards", "spaces"] as const)("%s에서 진행률을 일부만 복구하면 남은 작업으로 이동해 그 작업만 재확인한다", async view => {
    const a = fakeMission({ title: "Deploy", repository_path: "/api" });
    const b = fakeMission({ title: "Deploy", repository_path: "/web" });
    const healthy = fakeMission({ title: "Build" });
    const row = (m: Mission) => ({
      mission_id: m.id, revision: m.revision, done: 2, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    });
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [row(healthy)] })
      .mockResolvedValueOnce({ items: [row(a)] }).mockResolvedValueOnce({ items: [row(b)] });
    const client = installListClient([a, b, healthy], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
    )!;
    const retry = () => ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
    try {
      await tick(0);
      await tick(150);
      if (view === "spaces") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
      }
      act(() => item(a).focus());
      const status = document.getElementById(retry().getAttribute("aria-describedby")!)!;
      expect(status.textContent).toBe(t("missions.fleet.progressUnavailable", { count: 2 }));
      click(retry());
      expect(status.textContent).toBe(t("missions.fleet.progressRetryCount", { count: 2 }));
      await tick(5);
      expect(new Set(missionProgress.mock.calls[1][0].mission_ids)).toEqual(new Set([a.id, b.id]));
      expect(status.textContent).toBe([
        t("missions.fleet.progressRecovered", { count: 1 }), t("missions.fleet.progressUnavailable", { count: 1 }),
      ].join(" · "));
      expect(document.activeElement).toBe(item(a));
      const jump = ui.container.querySelector<HTMLButtonElement>("[data-progress-jump]")!;
      expect(jump.getAttribute("aria-describedby")).toBe(status.id);
      click(jump);
      expect(document.activeElement).toBe(item(b));
      click(retry());
      expect(status.textContent).toBe(t("missions.fleet.progressRetryCount", { count: 1 }));
      await tick(5);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [b.id] });
      expect(status.isConnected).toBe(true);
      expect(status.textContent).toBe(t("missions.fleet.progressRecovered", { count: 1 }));
      expect(ui.container.querySelector(".fleet-progress-notice, .fleet-progress-retrying")).toBeNull();
      expect(document.activeElement).toBe(item(b));
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  function renderPendingProgressRetry(responseRevision?: string) {
    const a = fakeMission({ title: "Frontend" });
    const b = fakeMission({ title: "Backend" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [] }).mockImplementationOnce(async () => {
      await pending;
      return { items: [{
        mission_id: a.id, revision: responseRevision ?? a.revision, done: 1, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      }] };
    });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const retry = async () => {
      await tick(0);
      await tick(150);
      click(ui.container.querySelector(".fleet-progress-notice button"));
      await tick(5);
    };
    const respond = async () => { await act(async () => { finish(); await pending; }); };
    const cleanup = () => { finish(); ui.unmount(); vi.useRealTimers(); };
    const view = (name: "cards" | "spaces" | "status") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${name}`))!);
    return { a, b, ui, missionProgress, tick, retry, respond, view, cleanup };
  }

  it.each(["전환 전", "상태 보기에서", "전환 후"])("%s 부분 응답이 도착해도 카드와 3D에서 같은 재확인 결과를 표시한다", async timing => {
    const { b, ui, missionProgress, tick, retry, respond, view, cleanup } = renderPendingProgressRetry();
    const showSpaces = async () => {
      view("spaces");
      await act(async () => { await vi.dynamicImportSettled(); });
    };
    const notice = () => ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent;
    const partial = [
      t("missions.fleet.progressRecovered", { count: 1 }), t("missions.fleet.progressUnavailable", { count: 1 }),
    ].join(" · ");
    try {
      await retry();
      expect(missionProgress).toHaveBeenCalledTimes(2);
      if (timing === "상태 보기에서") view("status");
      if (timing === "전환 후") {
        await showSpaces();
        expect(ui.container.querySelector(".fleet-progress-retrying [role=status]")?.textContent)
          .toBe(t("missions.fleet.progressRetryCount", { count: 2 }));
      }
      await respond();
      if (timing === "전환 전") expect(notice()).toBe(partial);
      if (timing !== "전환 후") await showSpaces();
      expect(ui.container.querySelector("[data-space-id][data-progress-unavailable]")?.getAttribute("data-space-id")).toBe(b.id);
      expect(notice()).toBe(partial);
      view("cards");
      expect(notice()).toBe(partial);
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, b.title);
      expect(notice()).toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { cleanup(); }
  });

  it("상태 보기에서 받은 새 버전의 진행률은 카드에 표시하되 이전 재확인의 복구 건수에서는 제외한다", async () => {
    const { a, ui, missionProgress, tick, retry, respond, view, cleanup } = renderPendingProgressRetry("6");
    try {
      await retry();
      view("status");
      act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
      await respond();
      view("cards");
      expect(ui.container.querySelector(`[data-card-id="${a.id}"] .fleet-fraction`)?.textContent).toBe("1 / 3");
      expect(ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent)
        .toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { cleanup(); }
  });

  it.each(["검색으로 숨김", "새 버전으로 교체"])("진행률 재확인 도중 대상이 바뀌면 이전 응답을 복구 건수에 넣지 않는다 · %s", async change => {
    const { a, b, ui, missionProgress, retry, respond, cleanup } = renderPendingProgressRetry();
    try {
      await retry();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      if (change === "검색으로 숨김") setValue(search, b.title);
      else act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
      await respond();
      expect(ui.container.querySelector(".fleet-progress-notice [role=status]")?.textContent)
        .toBe(t("missions.fleet.progressUnavailable", { count: 1 }));
      expect(document.activeElement).toBe(search);
      expect(missionProgress).toHaveBeenCalledTimes(2);
    } finally { cleanup(); }
  });

  it.each(["cards", "spaces"] as const)("%s에서 실시간 갱신으로 진행률 재시도 버튼이 사라지면 초점을 이어간다", async view => {
    const a = fakeMission({ title: "Build A" });
    const b = fakeMission({ title: "Build B" });
    const missionProgress = vi.fn().mockResolvedValueOnce({ items: [{
      mission_id: a.id, revision: a.revision, done: 1, total: 3, running: 1,
      automatic_wait: 0, current_task: null, running_binding_ids: [],
    }] }).mockResolvedValue({ items: [] });
    installListClient([a, b], [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const retry = () => ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button");
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
      `[data-card-id="${m.id}"], [data-space-id="${m.id}"]`,
    )!;
    try {
      await tick(0);
      await tick(150);
      if (view === "spaces") {
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
        await act(async () => { await vi.dynamicImportSettled(); });
        expect(item(b).dataset.spaceId).toBe(b.id);
      }
      const original = item(b);
      const moved = { ...b, repository_path: "/work/new" };
      act(() => item(a).focus());
      act(() => retry()!.focus());
      act(() => upsertMissionSummaries([{ ...moved, revision: "6" }]));
      expect(retry()).toBeNull();
      if (view === "spaces") expect(original.isConnected).toBe(false);
      expect(document.activeElement).toBe(item(b));

      await tick(150);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => retry()!.focus());
      act(() => search.focus());
      setValue(search, "Build");
      act(() => upsertMissionSummaries([{ ...moved, revision: "7" }]));
      expect(retry()).toBeNull();
      expect(document.activeElement).toBe(search);

      await tick(150);
      act(() => retry()!.focus());
      act(() => upsertMissionSummaries([{ ...moved, revision: "8", title: "Deploy" }]));
      expect(retry()).toBeNull();
      expect(item(b)).toBeNull();
      expect(document.activeElement).toBe(item(a));
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("진행률 재시도에 초점이 있을 때 마지막 검색 결과가 사라지면 검색창으로 돌아간다", async () => {
    const mission = fakeMission({ title: "Build" });
    installListClient([mission], [], { missionProgress: async () => ({ items: [] }) });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Build");
      act(() => ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!.focus());
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", title: "Deploy" }]));
      expect(ui.container.querySelector("[data-card-id], .fleet-progress-notice")).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("Build");
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("첫 묶음의 일시 오류에도 이후 작업을 표시하고 실패한 묶음만 자동 재시도한다", async () => {
    const missions = Array.from({ length: 62 }, (_, i) => fakeMission({ title: "Job " + i }));
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(mission_id => ({
        mission_id, revision: "5", done: 1, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      })),
    })).mockRejectedValueOnce(new RpcClientError("BUSY", "busy", true));
    installListClient(missions, [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      click(ui.container.querySelector(".fleet-more"));
      await tick(150);
      expect(missionProgress.mock.calls.map(([p]) => p.mission_ids.length)).toEqual([50, 12]);
      expect(ui.container.querySelectorAll(".fleet-fraction")).toHaveLength(12);
      expect(ui.container.querySelector(".fleet-progress-retrying [role=status]")?.textContent)
        .toBe(t("missions.fleet.progressRetryCount", { count: 50 }));
      expect(ui.container.querySelector(".fleet-progress-notice button")).toBeNull();
      await tick(1000);
      expect(missionProgress.mock.calls[2][0]).toEqual(missionProgress.mock.calls[0][0]);
      expect(ui.container.querySelector(".fleet-progress-retrying")).toBeNull();
      expect(ui.container.querySelectorAll(".fleet-fraction")).toHaveLength(62);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it.each(["repository", "status", "groups", "spaces"] as const)("%s 보기의 표시 순서로 상세 위치와 이전·다음·조치 필요 작업을 계산한다", async view => {
    const first = fakeMission({ title: "A", repository_path: "/one", open_decision_count: 1 });
    const review = fakeMission({ title: "B", repository_path: "/two", phase: "awaiting_acceptance" });
    const failure = fakeMission({ title: "C", repository_path: view === "groups" ? "/three" : "/one", state: "failed", phase: "done" });
    const groupKey = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(groupKey);
    if (view === "groups") {
      localStorage.setItem(groupKey, JSON.stringify([{ id: "release", name: "Release", members: [first.id, failure.id] }]));
    }
    installListClient([first, review, failure], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const button = (label: string) => ui.container.querySelector<HTMLButtonElement>(`.fleet-navigate button[aria-label="${label}"]`)!;
    const title = () => ui.container.querySelector(".fleet-inspector h3")?.textContent;
    try {
      await flushAsync();
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${view}`))!);
      if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
      const nodes = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-map-id], [data-group-mission], [data-space-id]")];
      expect(nodes.map(b => b.dataset.mapId ?? b.dataset.groupMission ?? b.dataset.spaceId))
        .toEqual([first.id, failure.id, review.id]);
      click(nodes[0]);
      const next = button(t("missions.fleet.nextMission"));
      expect(next.title).toBe(failure.title);
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      expect(document.activeElement).toBe(panel);
      pressKey(panel, "ArrowRight");
      expect(title()).toBe(failure.title);
      expect(document.activeElement).toBe(panel);
      pressKey(panel, "ArrowLeft");
      expect(title()).toBe(first.title);
      act(() => next.focus());
      click(next);
      expect(title()).toBe(failure.title);
      expect(document.activeElement).toBe(next);
      expect(ui.container.querySelector(".fleet-navigate span")?.textContent).toBe("2 / 3");
      click(button(t("missions.fleet.previousMission")));
      expect(title()).toBe(first.title);
      const jump = ui.container.querySelector("[data-next-attention]")!;
      click(jump);
      expect(title()).toBe(failure.title);
      click(jump);
      expect(title()).toBe(review.title);
      expect(next.getAttribute("aria-disabled")).toBe("true");
      click(jump);
      expect(title()).toBe(first.title);
    } finally {
      ui.unmount();
      if (previous === null) localStorage.removeItem(groupKey);
      else localStorage.setItem(groupKey, previous);
    }
  });

  it.each(["저장소", "사용자 그룹"])("3D 첫 24개 밖에서도 %s의 방 순서와 상세 이전·다음 순서가 일치한다", async mode => {
    const prefix = Array.from({ length: 24 }, (_, i) => fakeMission({ id: `job-${100 + i}`, repository_path: "/main" }));
    const hidden = fakeMission({ id: "job-124", title: "API 1", repository_path: "/api" });
    const origin = fakeMission({ id: "job-125", title: "UI", repository_path: "/ui" });
    const target = fakeMission({ id: "job-126", title: "API 2", repository_path: mode === "저장소" ? "/api" : "/docs" });
    const groupKey = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(groupKey);
    if (mode === "사용자 그룹") {
      localStorage.setItem(groupKey, JSON.stringify([{ id: "api", name: "API", members: [hidden.id, target.id] }]));
    }
    const missionProgress = vi.fn().mockResolvedValue({ items: [] });
    installListClient([...prefix, hidden, origin, target], [], {
      missionProgress, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const rooms = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]")];
    const tail = () => rooms().slice(24).map(room => room.dataset.spaceId);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      click(ui.container.querySelector(`[data-card-id="${origin.id}"]`));
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
      await act(async () => { await vi.dynamicImportSettled(); });
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      expect(panel.querySelector(".fleet-navigate span")?.textContent).toBe("27 / 27");
      expect(tail()).toEqual([origin.id]);
      pressKey(panel, "ArrowLeft");
      expect(panel.querySelector("h3")?.textContent).toBe(target.title);
      expect(panel.querySelector(".fleet-navigate span")?.textContent).toBe("26 / 27");
      expect(tail()).toEqual([target.id, origin.id]);
      expect(rooms()[24].getAttribute("aria-expanded")).toBe("true");
      expect(rooms()[25].tabIndex).toBe(0);
      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(missionProgress).toHaveBeenCalledOnce();
      expect(missionProgress.mock.calls[0][0].mission_ids).toHaveLength(26);
      expect(missionProgress.mock.calls[0][0].mission_ids).not.toContain(hidden.id);
      click(ui.container.querySelector(".fleet-spaces > button:last-child"));
      expect(tail()).toEqual([hidden.id, target.id, origin.id]);
      expect(document.activeElement).toBe(rooms()[24]);
      pressKey(rooms()[24], "ArrowRight");
      expect(document.activeElement).toBe(rooms()[25]);
      act(() => panel.focus());
      pressKey(panel, "ArrowRight");
      expect(panel.querySelector("h3")?.textContent).toBe(origin.title);
    } finally {
      ui.unmount();
      vi.useRealTimers();
      if (previous === null) localStorage.removeItem(groupKey);
      else localStorage.setItem(groupKey, previous);
    }
  });

  it("상세 탐색 중 보기를 바꿔도 검색창의 ↓는 현재 상세로 돌아가고 닫은 뒤에는 첫 결과로 이동한다", async () => {
    const first = fakeMission({ id: "build-a", title: "Build API" });
    const target = fakeMission({ id: "build-b", title: "Build UI" });
    const client = installListClient([first, target], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const descriptions = () => search.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent);
      setValue(search, "Build");
      click(ui.container.querySelector(`[data-card-id="${first.id}"]`));
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      pressKey(panel, "ArrowRight");
      expect(panel.querySelector("h3")?.textContent).toBe(target.title);

      for (const view of ["status", "repository", "groups", "spaces", "cards"] as const) {
        const toggle = [...ui.container.querySelectorAll(".mission-map header button")]
          .find(button => button.textContent === t(`missions.map.${view}`))!;
        click(toggle);
        if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
        expect(toggle.getAttribute("aria-pressed")).toBe("true");
        act(() => search.focus());
        expect(descriptions()).toContain([t("missions.fleet.enterDetailHint"), t("missions.fleet.switchHint")].join(" "));
        pressKey(search, "ArrowDown", { isComposing: true });
        pressKey(search, "ArrowDown", { shiftKey: true });
        expect(document.activeElement).toBe(search);
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(panel);
        expect(panel.querySelector("h3")?.textContent).toBe(target.title);
      }

      act(() => search.focus());
      setValue(search, target.title);
      expect(descriptions()).toContain([t("missions.fleet.enterDetailHint"), t("missions.fleet.closeHint")].join(" "));
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(panel);
      pressKey(panel, "Escape");
      expect(document.activeElement?.getAttribute("data-card-id")).toBe(target.id);
      expect(search.value).toBe(target.title);
      act(() => search.focus());
      setValue(search, "Build");
      expect(descriptions()).toContain(t("missions.fleet.cardKeyboardHint"));
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-card-id")).toBe(first.id);
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); }
  });

  it("상세 방향키는 한 번에 한 작업만 이동하고 Esc는 마지막으로 본 카드에 초점을 돌린다", async () => {
    const missions = ["Build", "Deploy", "Review"].map(title => fakeMission({ title, open_decision_count: 1 }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]")];
      click(cards[0]);
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const [previous, next, jump] = panel.querySelectorAll<HTMLButtonElement>(".fleet-navigate button");
      const position = () => panel.querySelector(".fleet-navigate span")?.textContent;
      expect(ui.container.querySelector(".mission-map header")?.textContent).toContain(t("missions.fleet.switchHint"));
      expect(previous.getAttribute("aria-keyshortcuts")).toBe("ArrowLeft");
      expect(next.getAttribute("aria-keyshortcuts")).toBe("ArrowRight");
      pressKey(panel, "ArrowLeft");
      pressKey(panel, "ArrowRight", { isComposing: true });
      pressKey(panel, "ArrowRight", { keyCode: 229 });
      pressKey(panel, "ArrowRight", { ctrlKey: true });
      pressKey(panel, "ArrowRight", { shiftKey: true });
      expect(position()).toBe("1 / 3");
      const toggle = panel.querySelector<HTMLInputElement>("[data-testid=fleet-output-toggle]")!;
      act(() => toggle.focus());
      pressKey(toggle, "ArrowRight");
      expect(position()).toBe("1 / 3");
      expect(document.activeElement).toBe(toggle);
      act(() => jump.focus());
      pressKey(jump, "ArrowRight");
      expect(position()).toBe("2 / 3");
      for (const key of ["ArrowRight", "Enter"]) {
        const repeat = new KeyboardEvent("keydown", { key, repeat: true, bubbles: true, cancelable: true });
        act(() => { jump.dispatchEvent(repeat); });
        expect(repeat.defaultPrevented).toBe(true);
        expect(position()).toBe("2 / 3");
      }
      pressKey(jump, "ArrowRight");
      pressKey(jump, "ArrowRight");
      expect(position()).toBe("3 / 3");
      expect(document.activeElement).toBe(jump);
      pressKey(jump, "ArrowLeft");
      expect(cards[1].getAttribute("aria-expanded")).toBe("true");
      pressKey(jump, "Escape");
      expect(document.activeElement).toBe(cards[1]);
    } finally { ui.unmount(); }
  });

  it.each([
    ["이전", "Space"], ["다음", "포인터"], ["조치 필요", "Space"],
  ] as const)("상세 %s 버튼을 누른 동안 목적지가 바뀌면 현재 작업에 머물고 같은 ID의 갱신은 허용한다", async (mode, input) => {
    const [a, b, c] = ["a", "b", "c"].map(id => fakeMission({ id, title: "Build " + id, open_decision_count: 1 }));
    const start = mode === "이전" ? c : a;
    const replacement = mode === "이전" ? a : c;
    installListClient([a, b, c], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-card-id="${start.id}"]`));
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const [previous, next, attention] = panel.querySelectorAll<HTMLButtonElement>(".fleet-navigate button");
      const button = mode === "이전" ? previous : mode === "다음" ? next : attention;
      act(() => button.focus());
      expect(button.title).toBe(b.title);
      const release = holdFleetButton(button, input);
      // B의 결정이 해소되면 표시 순서가 A, C, B로 바뀐다.
      act(() => upsertMissionSummaries([{ ...b, revision: "6", open_decision_count: 0 }]));
      expect(button.title).toBe(replacement.title);
      release();
      expect(panel.querySelector("h3")?.textContent).toBe(start.title);
      expect(document.activeElement).toBe(button);
      expect(panel.querySelector('[role="status"]')?.textContent).toBe(t("missions.fleet.destinationChanged"));

      const confirm = holdFleetButton(button, input);
      act(() => upsertMissionSummaries([{ ...replacement, revision: "6", title: "Updated" }]));
      confirm();
      expect(panel.querySelector("h3")?.textContent).toBe("Updated");
      expect(panel.textContent).not.toContain(t("missions.fleet.destinationChanged"));
      expect(document.activeElement).toBe(button);
    } finally { ui.unmount(); }
  });

  it.each(["팀 관제", "AI 오피스"])("%s 버튼을 누른 동안 다른 상세로 이동하면 새 작업을 바로 열지 않는다", async mode => {
    const missions = ["a", "b"].map(id => fakeMission({ id, title: "Build " + id }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector('[data-card-id="a"]'));
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const [board, office] = panel.querySelectorAll<HTMLButtonElement>(".fleet-inspector-actions button");
      const button = mode === "팀 관제" ? board : office;
      const release = holdFleetButton(button, "포인터");
      pressKey(panel, "ArrowRight");
      expect(panel.querySelector("h3")?.textContent).toBe(missions[1].title);
      release();
      expect(panel.textContent).toContain(t("missions.fleet.destinationChanged"));
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      expect(close).not.toHaveBeenCalled();
      click(button);
      if (mode === "팀 관제") {
        expect(close).toHaveBeenCalledTimes(1);
        expect(useWorkbenchStore.getState().tabs).toMatchObject([{ kind: "mission", missionId: "b" }]);
      } else expect(useWorkbenchStore.getState().modal).toEqual({ kind: "ai-office", missionId: "b" });
    } finally { ui.unmount(); }
  });

  it.each(["이전", "다음", "조치 필요", "검색창"] as const)(
    "%s에 초점을 둔 채 실시간 갱신으로 상세 탐색 버튼이 사라지면 키보드 조작을 이어갈 수 있다", async focus => {
      const first = fakeMission({ id: "job-a", title: "Build A", open_decision_count: 1 });
      const current = fakeMission({ id: "job-b", title: "Build B" });
      const last = fakeMission({ id: "job-c", title: "Build C" });
      installListClient([first, current, last], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, "Build");
        const card = ui.container.querySelector<HTMLButtonElement>('[data-card-id="job-b"]')!;
        click(card);
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
        const buttons = panel.querySelectorAll<HTMLButtonElement>(".fleet-navigate button");
        const button = buttons[focus === "이전" ? 0 : focus === "조치 필요" ? 2 : 1];
        act(() => button.focus());
        if (focus === "검색창") act(() => search.focus());
        act(() => upsertMissionSummaries([first, last].map(m => ({ ...m, revision: "6", title: "Deploy" }))));
        expect(panel.querySelector(".fleet-navigate")).toBeNull();
        expect(ui.container.querySelector(".mission-map header")?.textContent).toContain(t("missions.fleet.closeHint"));
        expect(panel.querySelector("h3")?.textContent).toBe(current.title);
        expect(document.activeElement).toBe(focus === "검색창" ? search : panel);
        if (focus !== "검색창") {
          pressKey(panel, "Escape");
          expect(document.activeElement).toBe(card);
        }
        expect(search.value).toBe("Build");
      } finally { ui.unmount(); }
    },
  );

  it.each(["cards", "spaces", "groups"] as const)("%s에서 그룹 안의 동명 저장소를 구분하고 검색 후에는 짧은 이름을 복원한다", async view => {
    const binding = newBinding("codex");
    const missions = ["/team-a/service", "/team-b/service", "/team-a/service"].map((repository_path, i) =>
      fakeMission({
        id: `build-10000${i}`, title: "Deploy", repository_path,
        role_bindings: [{ role: "lead", primary_binding_id: binding.id, fallback_binding_ids: [] }],
      }));
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const previous = localStorage.getItem(key);
    localStorage.setItem(key, JSON.stringify([{ id: "release", name: "Release", members: missions.map(m => m.id) }]));
    installListClient(missions, [], {
      bindingList: async () => ({ bindings: [binding] }),
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const attribute = view === "groups" ? "data-group-mission" : view === "spaces" ? "data-space-id" : "data-card-id";
    const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attribute}="${m.id}"]`)!;
    try {
      await flushAsync();
      if (view !== "cards") click([...ui.container.querySelectorAll(".mission-map header button")]
        .find(button => button.textContent === t(`missions.map.${view}`))!);
      if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
      for (const m of missions) {
        const button = item(m);
        expect(button.textContent).toContain(m.repository_path);
        expect(button.textContent).toContain(m.id.slice(-6));
        expect(button.textContent).toContain("Codex");
        expect(button.getAttribute(view === "spaces" ? "aria-description" : "aria-label")).toContain(m.repository_path);
      }
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "team-a");
      expect(item(missions[1])).toBeNull();
      for (const m of [missions[0], missions[2]]) {
        expect(item(m).textContent).toContain("service");
        expect(item(m).textContent).not.toContain(m.repository_path);
        expect(item(m).title).toContain(m.repository_path);
      }
      setValue(search, "");
      expect(item(missions[1]).textContent).toContain("/team-b/service");
      click(item(missions[1]));
      expect(ui.container.querySelector(".fleet-inspector")?.textContent).toContain("/team-b/service");
    } finally {
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    }
  });

  it("동명 카드의 짧은 ID는 긴 저장소 이름 앞에 표시하고 제목이 달라지면 제거한다", async () => {
    const name = "deployment-".repeat(12);
    const missions = ["first-123456", "second-789012"].map(id =>
      fakeMission({ id, title: "Deploy", repository_path: "/" + name }));
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const meta = (id: string) => ui.container.querySelector(`[data-card-id="${id}"] .fleet-card-meta span`)?.textContent;
      for (const { id } of missions) expect(meta(id)).toBe(`${id.slice(-6)} · ${name}`);
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "6", title: "Review" }]));
      for (const { id } of missions) expect(meta(id)).toBe(name);
    } finally { ui.unmount(); }
  });

  it.each(["동일 제목", "기본 제목"] as const)("%s 작업 사이를 이동할 때 상세 공지와 탐색 버튼에서 같은 저장소의 작업을 구별한다", async mode => {
    const title = mode === "기본 제목" ? t("missions.tabTitle") : "Deploy";
    const a = fakeMission({ id: "first-123456", title: mode === "기본 제목" ? "" : title, open_decision_count: 1 });
    const b = fakeMission({ id: "second-123456", title, open_decision_count: 1 });
    installListClient([a, b], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${m.id}"]`)!;
      expect(card(a).textContent).toContain(a.id);
      expect(card(b).textContent).toContain(b.id);
      click(card(a));
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const description = () => document.getElementById(panel.getAttribute("aria-describedby")!)!;
      const [previous, next, jump] = panel.querySelectorAll<HTMLButtonElement>(".fleet-navigate button");
      const live = panel.querySelector('div[aria-live="polite"][aria-atomic="true"]')!;
      expect(live.contains(description())).toBe(true);
      expect(description().textContent).toBe([a.repository_path, a.id].join(" · "));
      expect(previous.hasAttribute("aria-description")).toBe(false);
      for (const button of [next, jump]) {
        expect(button.title).toBe([title, b.repository_path, b.id].join(" · "));
        expect(button.getAttribute("aria-description")).toBe(button.title);
      }
      act(() => next.focus());
      click(next);
      expect(document.activeElement).toBe(next);
      expect(live.textContent).toContain(b.id);
      expect(live.textContent).not.toContain(a.id);
      expect(next.hasAttribute("aria-description")).toBe(false);
      expect(previous.getAttribute("aria-description")).toContain(a.id);
      expect(jump.getAttribute("aria-description")).toContain(a.id);
      act(() => upsertMissionSummaries([{ ...a, revision: "6", title: "Review" }]));
      expect(description().textContent).toBe(b.repository_path);
      expect(previous.title).toBe("Review");
      expect(card(b).textContent).not.toContain(b.id);
    } finally { ui.unmount(); }
  });

  it.each(["status", "repository"] as const)("%s 보기에서 작업이 검색 범위를 벗어나면 같은 위치에서 이어가고 마지막에는 검색창으로 돌아간다", async view => {
    const missions = Array.from({ length: 4 }, (_, i) => fakeMission({ title: "Build " + i }));
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const nodes = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-map-id]")];
    const remove = (node: HTMLButtonElement) => {
      const m = missions.find(item => item.id === node.dataset.mapId)!;
      act(() => upsertMissionSummaries([{ ...m, revision: "6", title: "Deploy" }]));
    };
    try {
      await flushAsync();
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${view}`))!);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "Build");
      pressKey(search, "ArrowDown");
      const [first, second, third, last] = nodes();
      expect(document.activeElement).toBe(first);
      pressKey(first, "ArrowUp", { keyCode: 229 });
      expect(document.activeElement).toBe(first);
      pressKey(first, "ArrowUp");
      expect(document.activeElement).toBe(search);
      act(() => second.focus());
      remove(second);
      expect(document.activeElement).toBe(third);
      expect(nodes().filter(node => node.tabIndex === 0)).toEqual([third]);
      remove(third);
      expect(document.activeElement).toBe(last);
      remove(last);
      expect(document.activeElement).toBe(first);
      remove(first);
      expect(nodes()).toHaveLength(0);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("Build");
    } finally { ui.unmount(); }
  });

  it("그룹 상세를 닫은 뒤 검색 결과가 사라지면 같은 위치의 작업과 검색창으로 이어간다", async () => {
    const missions = ["A", "B", "C"].map(name => fakeMission({ title: "Build " + name }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const remove = (node: HTMLButtonElement) => {
      const m = missions.find(item => item.id === node.dataset.groupMission)!;
      act(() => upsertMissionSummaries([{ ...m, revision: "6", title: "Deploy" }]));
    };
    try {
      await flushAsync();
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.groups"))!);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "Build");
      const [first, second, third] = ui.container.querySelectorAll<HTMLButtonElement>("[data-group-mission]");
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(first);
      pressKey(first, "ArrowUp");
      expect(document.activeElement).toBe(search);
      click(second);
      pressKey(ui.container.querySelector(".fleet-inspector")!, "Escape");
      expect(document.activeElement).toBe(second);
      remove(second);
      expect(document.activeElement).toBe(third);
      remove(third);
      expect(document.activeElement).toBe(first);
      remove(first);
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("Build");
    } finally { ui.unmount(); }
  });

  it("검색 범위 내 조치 필요 작업을 순환하고 36번째 뒤의 작업도 Esc로 초점을 되돌린다", async () => {
    const first = fakeMission({ title: "Fleet decision", open_decision_count: 1 });
    const last = fakeMission({ title: "Fleet failed", state: "failed", phase: "done" });
    const others = Array.from({ length: 70 }, (_, i) => fakeMission({ title: "Fleet job " + i }));
    const excluded = fakeMission({ title: "Other", phase: "awaiting_acceptance" });
    installListClient([first, ...others, last, excluded], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, "Fleet");
      expect(card(last)).toBeNull();
      click(card(first));
      const jump = ui.container.querySelector<HTMLButtonElement>("[data-next-attention]")!;
      act(() => jump.focus());
      click(jump);
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(last.title);
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(37);
      expect(document.activeElement).toBe(jump);
      click(jump);
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(first.title);
      click(jump);
      pressKey(jump, "Escape");
      expect(card(last)).not.toBeNull();
      expect(document.activeElement).toBe(card(last));
    } finally { ui.unmount(); }
  });

  it("여러 카드의 진행률을 묶어 조회하고 갱신된 카드에 이전 버전의 수치를 남기지 않는다", async () => {
    const a = fakeMission({ title: "API" });
    const b = fakeMission({ title: "UI" });
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(id => ({
        mission_id: id, revision: "5", total: 4, done: 2, running: 1,
        current_task: "Build " + id, automatic_wait: id === b.id ? 1 : 0, running_binding_ids: [],
      })),
    }));
    const missionSnapshot = vi.fn();
    installListClient([a, b], [], { missionProgress, missionSnapshot });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`)!;
    try {
      await advance(0);
      await advance(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect([...missionProgress.mock.calls[0][0].mission_ids].sort()).toEqual([a.id, b.id].sort());
      expect(card(a).textContent).toContain("Build " + a.id);
      expect(card(b).textContent).toContain(t("missions.fleet.recovering", { count: 1 }));
      expect(card(a).querySelector(".fleet-fraction")?.textContent).toBe("2 / 4");
      act(() => upsertMissionSummaries([{ ...a, revision: "6" }]));
      await advance(150);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      expect(card(a).querySelector(".fleet-fraction")).toBeNull();
      expect(card(b).querySelector(".fleet-fraction")).not.toBeNull();
      missionProgress.mockResolvedValueOnce({ items: [{
        mission_id: a.id, revision: "6", total: 4, done: 3, running: 1,
        current_task: "Check", automatic_wait: 0, running_binding_ids: [],
      }] });
      click(ui.container.querySelector(".fleet-progress-notice button"));
      await advance(5);
      expect(missionProgress).toHaveBeenCalledTimes(3);
      expect(missionProgress).toHaveBeenLastCalledWith({ mission_ids: [a.id] });
      expect(card(a).querySelector(".fleet-fraction")?.textContent).toBe("3 / 4");
      expect(ui.container.querySelector(".fleet-progress-notice")).toBeNull();
      expect(missionSnapshot).not.toHaveBeenCalled();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("일괄 선택 중 방향키 이동은 제목을 다시 읽지 않고 진행률과 제어 대상 변경은 반영한다", async () => {
    const reads = vi.fn();
    const missions = ["api", "web", "docs"].map(id => ({
      ...fakeMission({ id }),
      get title() { reads(id); return "Build " + id; },
    }));
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(mission_id => ({
        mission_id, revision: "5", total: 4, done: 2, running: 1,
        current_task: "Check " + mission_id, automatic_wait: 0, running_binding_ids: [],
      })),
    }));
    installListClient(missions, [], { missionProgress });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const action = (key: "pause" | "resume") =>
      ui.container.querySelector<HTMLButtonElement>(`[data-selected-action="${key}"]`)!;
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      const [first, second] = ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]");
      expect(action("pause").title).toContain("Build api");
      expect(action("resume").disabled).toBe(true);
      expect(ui.container.querySelectorAll("[data-control-target=pause]")).toHaveLength(3);
      reads.mockClear();
      act(() => first.focus());
      pressKey(first, "ArrowRight");
      expect(document.activeElement).toBe(second);
      expect(second.tabIndex).toBe(0);
      expect(reads).not.toHaveBeenCalled();
      click(second);
      expect(second.getAttribute("aria-pressed")).toBe("false");
      expect(second.hasAttribute("data-control-target")).toBe(false);
      expect(second.hasAttribute("data-pin-target")).toBe(false);
      expect(reads).not.toHaveBeenCalledWith(second.dataset.cardId);
      expect(action("pause").title).not.toContain("Build " + second.dataset.cardId);

      await act(async () => { await vi.advanceTimersByTimeAsync(150); });
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(first.querySelector(".fleet-fraction")?.textContent).toBe("2 / 4");
      expect(first.title).toContain("Check api");
      act(() => upsertMissionSummaries([{ ...missions[0], state: "paused", revision: "6", title: "Review API" }]));
      expect(first.title).toContain("Review API");
      expect(first.querySelector(".fleet-fraction")).toBeNull();
      expect(action("pause").title).not.toContain("Build api");
      expect(action("resume").title).toContain("Review API");
      expect(action("resume").disabled).toBe(false);
      expect(first.dataset.controlTarget).toBe("resume");
      expect(ui.container.querySelectorAll("[data-control-target=pause]")).toHaveLength(1);
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  it("같은 페이지의 초점과 선택만 바뀌면 표시 목록을 재사용하고 범위 밖의 선택만 추가한다", () => {
    const missions = Array.from({ length: 6 }, () => fakeMission());
    let page!: ReturnType<typeof useFleetWindow>;
    function Probe({ cursor, checked }: { cursor: number; checked?: number }) {
      page = useFleetWindow(missions, 3, missions[cursor].id,
        checked === undefined ? null : new Set([missions[checked].id]));
      return null;
    }
    const ui = renderUi(<Probe cursor={0} />);
    try {
      const first = page.visible;
      ui.rerender(<Probe cursor={2} checked={1} />);
      expect(page.visible).toBe(first);
      expect(page.next).toBe(missions[3]);
      ui.rerender(<Probe cursor={5} checked={3} />);
      expect(page.visible).toEqual([...first, missions[3], missions[5]]);
      expect(page.next).toBe(missions[4]);
      ui.rerender(<Probe cursor={1} />);
      expect(page.visible).toBe(first);
      expect(first).toHaveLength(3);
    } finally { ui.unmount(); }
  });

  it("카드와 페이지 관리가 함께 보이면 선택 모드에서만 검색창의 ↓가 선택 카드로 이동한다", async () => {
    const target = fakeMission({ title: "Deploy API" });
    const client = installListClient([target, fakeMission({ title: "Deploy UI" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const hint = () => ui.container.querySelector("#mission-list-keyboard-hint")?.textContent;
      const management = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open");
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(management());
      click(ui.container.querySelector(".fleet-selection button"));
      act(() => search.focus());
      setValue(search, target.title);
      expect(hint()).toBe(t("missions.fleet.cardKeyboardHint"));
      expect(search.getAttribute("aria-describedby")?.split(" ")).toContain("mission-list-keyboard-hint");
      pressKey(search, "ArrowDown", { isComposing: true });
      pressKey(search, "ArrowDown", { shiftKey: true });
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      const card = ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${target.id}"]`)!;
      expect(document.activeElement).toBe(card);
      // DOM 테스트에서는 Enter의 기본 버튼 활성화를 직접 전달한다.
      const enter = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
      act(() => { if (card.dispatchEvent(enter)) card.click(); });
      expect(card.getAttribute("aria-pressed")).toBe("true");
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      pressKey(card, "Escape");
      expect(hint()).toBe(t("missions.list.keyboardHint"));
      pressKey(card, "ArrowUp");
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(management());
      expect(close).not.toHaveBeenCalled();
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); }
  });

  it.each(["Escape", "선택 취소", "일시정지"] as const)("검색 결과가 한 건이면 %s 후 남은 카드에 초점을 돌린다", async action => {
    const target = fakeMission({ title: "Frontend" });
    const client = installListClient([target, fakeMission({ title: "Backend" })], [], {
      missionProgress: async () => ({ items: [] }),
    });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      const card = ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${target.id}"]`)!;
      click(card);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, target.title);
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(1);
      expect(document.activeElement).toBe(search);
      const button = ui.container.querySelector<HTMLButtonElement>(
        action === "일시정지" ? "[data-selected-action=pause]" : ".fleet-selection button",
      )!;
      act(() => button.focus());
      if (action === "Escape") pressKey(button, "Escape");
      else click(button);
      expect(ui.container.querySelector(".fleet-selection")).toBeNull();
      expect(document.activeElement).toBe(card);
      await flushAsync();
      expect(document.activeElement).toBe(card);
      expect(client.controlCalls.map(c => c.mission_id)).toEqual(action === "일시정지" ? [target.id] : []);
      expect(close).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("백그라운드 전체 목록만으로 카드를 교체하고 사라졌다 돌아온 작업을 다시 선택하지 않는다", async () => {
    const removed = fakeMission({ title: "배포 API" });
    const kept = fakeMission({ title: "배포 UI" });
    const added = fakeMission({ title: "배포 DB" });
    const client = installListClient([removed, kept], [], {
      missionProgress: async () => ({ items: [] }), events: { subscribe: () => ({ dispose() {} }) },
    });
    const stop = startMissionSync(getMissionClient()!);
    openMissionFleet();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    const card = (mission: Mission) => ui.container.querySelector(`[data-card-id="${mission.id}"]`);
    const refresh = async () => {
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
      await flushAsync();
    };
    try {
      await flushAsync();
      client.listCalls.length = 0;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "배포");
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      act(() => search.focus());
      client.lists.active = [kept, added];
      await refresh();
      expect(card(removed)).toBeNull();
      expect(card(added)).not.toBeNull();
      expect(search.value).toBe("배포");
      expect(document.activeElement).toBe(search);
      expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent)
        .toBe(t("missions.fleet.selectionReduced", { removed: 1, count: 1 }));
      expect(client.listCalls).toHaveLength(1);
      client.lists.active = [removed, kept, added];
      await refresh();
      expect(card(removed)).not.toBeNull();
      expect(client.listCalls).toHaveLength(2);
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
      expect(pause.title).toBe([kept.title, kept.repository_path, kept.id].join(" · "));
      click(pause);
      await flushAsync();
      expect(client.controlCalls.map(p => p.mission_id)).toEqual([kept.id]);
    } finally { ui.unmount(); stop(); }
  });

  it("검색으로 빠진 선택 수를 누적해 알리고 검색을 지워도 남은 작업만 일괄 제어한다", async () => {
    const first = fakeMission({ title: "배포 API" });
    const second = fakeMission({ title: "배포 UI" });
    const third = fakeMission({ title: "문서" });
    const client = installListClient([first, second, third], [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const status = ui.container.querySelector<HTMLElement>(".fleet-selection [role=status]")!;
      act(() => search.focus());
      setValue(search, "배포");
      expect(status.textContent).toBe(t("missions.fleet.selectionReduced", { removed: 1, count: 2 }));
      setValue(search, first.id);
      setValue(search, "");
      expect(document.activeElement).toBe(search);
      expect(status.textContent).toBe(t("missions.fleet.selectionReduced", { removed: 2, count: 1 }));
      expect(status.id).toBeTruthy();
      for (const selector of ["[data-group-selection]", "[data-pin-selection]"]) {
        expect(ui.container.querySelector(selector)?.getAttribute("aria-describedby")).toBe(status.id);
      }
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
      const description = [first.title, first.repository_path, first.id].join(" · ");
      expect(pause.title).toBe(description);
      expect(pause.getAttribute("aria-description")).toBe([status.textContent, description].join(" · "));
      click(pause);
      await flushAsync();
      expect(client.controlCalls.map(c => [c.mission_id, c.action])).toEqual([[first.id, "pause"]]);
    } finally { ui.unmount(); }
  });

  it.each([1, 999])("검색 결과가 잠시 비어도 선택 모드를 유지하고 다시 고른 카드만 요청한다 (프로토콜 %i)", async protocol => {
    resetWorkbench({ missionProtocol: protocol });
    const first = fakeMission({ title: "Frontend" });
    const second = fakeMission({ title: "Backend" });
    const client = installListClient([first, second], [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${id}"]`)!;
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLButtonElement>(".fleet-selection button")!;
      click(select);
      click(card(first.id));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "no-matching-mission");
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(ui.container.querySelector("[data-selected-action]")).toBeNull();
      expect(select.isConnected).toBe(true);
      expect(select.getAttribute("aria-pressed")).toBe("true");
      const notice = ui.container.querySelector(".fleet-selection [role=status]")!;
      expect(notice.textContent).toBe(t("missions.fleet.selectionReduced", { removed: 1, count: 0 }));
      pressKey(search, "Escape");
      expect(document.activeElement).toBe(search);
      expect(card(first.id).getAttribute("aria-pressed")).toBe("false");
      if (protocol !== 1) {
        expect(ui.container.querySelector("[data-group-selection]")).toBeNull();
        act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      }
      click(card(second.id));
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      expect(notice.textContent).toBe(t("missions.fleet.chosen", { count: 1 }));
      click(ui.container.querySelector("[data-selected-action=pause]"));
      expect(document.activeElement).toBe(select);
      const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      select.dispatchEvent(repeat);
      expect(repeat.defaultPrevented).toBe(true);
      await flushAsync();
      expect(client.controlCalls.map(c => c.mission_id)).toEqual([second.id]);
    } finally { ui.unmount(); }
  });

  it("새 작업 생성이 비활성일 때 마지막 실행 카드가 빠지면 검색창으로 돌아가고 복귀한 카드는 다시 선택해야 한다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    const missions = [fakeMission({ title: "API" }), fakeMission({ title: "UI" })];
    const client = installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      const pause = () => ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]");
      act(() => pause()!.focus());
      act(() => upsertMissionSummaries(missions.map(m => ({ ...m, state: "paused", revision: "6" }))));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      expect(document.activeElement).toBe(search);
      expect(pause()).toBeNull();
      expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent)
        .toBe(t("missions.fleet.selectionReduced", { removed: 2, count: 0 }));
      const view = (key: "status" | "cards") => click([...ui.container.querySelectorAll(".mission-map header button")]
        .find(button => button.textContent === t(`missions.map.${key}`))!);
      view("status");
      view("cards");
      act(() => search.focus());
      act(() => upsertMissionSummaries([{ ...missions[0], revision: "7" }]));
      expect(document.activeElement).toBe(search);
      expect(pause()?.disabled).toBe(true);
      pressKey(search, "ArrowDown");
      expect(document.activeElement).toBe(ui.container.querySelector("[data-card-id]"));
      expect(document.activeElement?.getAttribute("aria-pressed")).toBe("false");
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); }
  });

  it.each(["pause", "resume", "search"] as const)(
    "갱신으로 일괄 버튼이 비활성화되면 선택한 카드에서 이어가고 다른 초점은 유지한다 · %s", async focus => {
      const target = fakeMission({ state: focus === "resume" ? "paused" : "running" });
      const other = fakeMission();
      const client = installListClient([other, target], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        const card = ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${target.id}"]`)!;
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        click(card);
        const action = focus === "resume" ? "resume" : "pause";
        const button = ui.container.querySelector<HTMLButtonElement>(`[data-selected-action="${action}"]`)!;
        expect(button.disabled).toBe(false);
        act(() => button.focus());
        if (focus === "search") act(() => search.focus());
        act(() => upsertMissionSummaries([{ ...target, revision: "6", state: action === "pause" ? "paused" : "running" }]));
        expect(button.disabled).toBe(true);
        expect(document.activeElement).toBe(focus === "search" ? search : card);
        expect(card.getAttribute("aria-pressed")).toBe("true");
        expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent).toBe(t("missions.fleet.chosen", { count: 1 }));
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    },
  );

  it("카드의 마지막 줄이 짧으면 아래 방향키로 가장 가까운 열까지 이동한다", async () => {
    const missions = Array.from({ length: 5 }, () => fakeMission());
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
      grid.style.gridTemplateColumns = "250px 250px 250px";
      const cards = grid.querySelectorAll<HTMLButtonElement>("[data-card-id]");
      act(() => cards[2].focus());
      pressKey(cards[2], "ArrowDown", { keyCode: 229 });
      expect(document.activeElement).toBe(cards[2]);
      pressKey(cards[2], "ArrowDown");
      expect(document.activeElement).toBe(cards[4]);
      expect([...cards].filter(card => card.tabIndex === 0)).toEqual([cards[4]]);
      pressKey(cards[4], "ArrowUp");
      expect(document.activeElement).toBe(cards[1]);
      pressKey(cards[1], "ArrowLeft");
      pressKey(cards[0], "ArrowDown");
      expect(document.activeElement).toBe(cards[3]);
      pressKey(cards[3], "ArrowDown");
      expect(document.activeElement).toBe(cards[3]);
      pressKey(cards[3], "Home");
      pressKey(cards[0], "ArrowUp");
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    } finally { ui.unmount(); }
  });

  it("카드 마지막 줄과 더 보기를 오가고 확장하면 기존 선택을 유지하며 새 카드에서 이어간다", async () => {
    const missions = Array.from({ length: 40 }, () => fakeMission());
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
      grid.style.gridTemplateColumns = "250px 250px 250px";
      const cards = () => [...grid.querySelectorAll<HTMLButtonElement>("[data-card-id]")];
      const origin = cards()[33];
      const more = ui.container.querySelector<HTMLButtonElement>(".fleet-more")!;
      click(ui.container.querySelector(".fleet-selection button"));
      act(() => origin.focus());
      click(origin);
      pressKey(origin, "ArrowDown");
      expect(document.activeElement).toBe(more);
      pressKey(more, "ArrowUp", { keyCode: 229 });
      pressKey(more, "ArrowUp", { ctrlKey: true });
      expect(document.activeElement).toBe(more);
      pressKey(more, "ArrowUp");
      expect(document.activeElement).toBe(origin);
      pressKey(origin, "ArrowDown");
      const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      act(() => { more.dispatchEvent(repeat); });
      expect(repeat.defaultPrevented).toBe(true);
      expect(cards()).toHaveLength(36);
      click(more);
      expect(more.isConnected).toBe(false);
      expect(cards()).toHaveLength(40);
      expect(document.activeElement).toBe(cards()[36]);
      expect(cards().filter(card => card.tabIndex === 0)).toEqual([cards()[36]]);
      expect(cards().filter(card => card.getAttribute("aria-pressed") === "true")).toEqual([origin]);
    } finally { ui.unmount(); }
  });

  it("더 보기에서 Esc로 그룹 입력과 선택 모드를 차례로 종료해도 관제 창을 닫지 않는다", async () => {
    installListClient(Array.from({ length: 37 }, () => fakeMission()), [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const select = ui.container.querySelector<HTMLButtonElement>(".fleet-selection button")!;
      const card = ui.container.querySelector<HTMLButtonElement>("[data-card-id]")!;
      const more = ui.container.querySelector<HTMLButtonElement>(".fleet-more")!;
      click(select);
      click(card);
      const group = ui.container.querySelector<HTMLButtonElement>("[data-group-selection]")!;
      click(group);
      act(() => more.focus());
      pressKey(more, "Escape");
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      expect(document.activeElement).toBe(group);
      expect(card.getAttribute("aria-pressed")).toBe("true");
      act(() => more.focus());
      pressKey(more, "Escape");
      expect(select.getAttribute("aria-pressed")).toBe("false");
      expect(document.activeElement).toBe(more);
      expect(close).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it("마지막 줄에서 아래 방향키로 이동한 뒤 실시간 갱신으로 더 보기가 사라지면 출발한 카드로 돌아간다", async () => {
    const missions = Array.from({ length: 37 }, () => fakeMission());
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
      grid.style.gridTemplateColumns = "250px 250px 250px";
      const cards = [...grid.querySelectorAll<HTMLButtonElement>("[data-card-id]")];
      const origin = cards[33];
      const more = ui.container.querySelector<HTMLButtonElement>(".fleet-more")!;
      act(() => origin.focus());
      pressKey(origin, "ArrowDown");
      expect(document.activeElement).toBe(more);
      const hidden = missions.find(m => !cards.some(card => card.dataset.cardId === m.id))!;
      act(() => upsertMissionSummaries([{ ...hidden, state: "completed", phase: "done", revision: "6" }]));
      expect(more.isConnected).toBe(false);
      expect(document.activeElement).toBe(origin);
      expect(cards.filter(card => card.tabIndex === 0)).toEqual([origin]);
    } finally { ui.unmount(); }
  });

  it("실시간 갱신으로 더 보기와 카드가 사라지면 표시 위치를 지키고 남은 선택을 바꾸지 않는다", async () => {
    const missions = Array.from({ length: 37 }, () => fakeMission());
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]")];
      const more = ui.container.querySelector<HTMLButtonElement>(".fleet-more")!;
      const finish = (...rows: Mission[]) => act(() => upsertMissionSummaries(rows.map(m => ({
        ...m, state: "completed", phase: "done", revision: "6",
      }))));
      const mission = (card: HTMLButtonElement) => missions.find(m => m.id === card.dataset.cardId)!;
      click(ui.container.querySelector(".fleet-selection button"));
      click(cards[0]);
      act(() => more.focus());
      finish(missions.find(m => !cards.some(card => card.dataset.cardId === m.id))!);
      expect(more.isConnected).toBe(false);
      expect(document.activeElement).toBe(cards[35]);
      finish(mission(cards[35]));
      expect(document.activeElement).toBe(cards[34]);
      act(() => cards[12].focus());
      finish(mission(cards[12]));
      expect(document.activeElement).toBe(cards[13]);
      expect(cards[13].tabIndex).toBe(0);
      expect(cards[13].getAttribute("aria-pressed")).toBe("false");
      expect(cards[0].getAttribute("aria-pressed")).toBe("true");
      finish(...cards.filter(card => card.isConnected).map(mission));
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
    } finally { ui.unmount(); }
  });

  it.each(["cards", "spaces", "status", "repository"] as const)(
    "%s에서 실시간 정렬로 가려진 키보드 탐색 작업만 드러내고 수동 스크롤은 유지한다", async view => {
      const first = fakeMission({ title: "Build", updated_at: "2026-09-13T03:00:00.000Z" });
      const inspected = fakeMission({ title: "Deploy", updated_at: "2026-09-13T02:00:00.000Z" });
      const target = fakeMission({ title: "Review", updated_at: "2026-09-13T01:00:00.000Z" });
      installListClient([first, inspected, target], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        if (view !== "cards") click([...ui.container.querySelectorAll(".mission-map header button")]
          .find(button => button.textContent === t(`missions.map.${view}`))!);
        if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
        const grid = ui.container.querySelector<HTMLElement>(".fleet-cards, .fleet-spaces, .mission-map-clusters")!;
        const items = () => grid.querySelectorAll<HTMLButtonElement>("[data-card-id], [data-space-id], [data-map-id]");
        const [, detail, active] = items();
        click(detail);
        act(() => active.focus());
        Object.defineProperties(grid, { clientHeight: { value: 200 }, scrollHeight: { value: 600 } });
        grid.scrollTop = 300;
        grid.getBoundingClientRect = () => ({ top: 100, bottom: 300 } as DOMRect);
        const measure = vi.fn(() => ({ top: 100 - grid.scrollTop, bottom: 230 - grid.scrollTop } as DOMRect));
        active.getBoundingClientRect = measure;
        const update = (revision: string, updated_at: string) =>
          act(() => upsertMissionSummaries([{ ...target, revision, updated_at }]));
        update("6", "2026-09-13T04:00:00.000Z");
        expect(items()[0]).toBe(active);
        expect(document.activeElement).toBe(active);
        expect(grid.scrollTop).toBe(0);
        expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(inspected.title);

        grid.scrollTop = 160;
        update("7", "2026-09-13T05:00:00.000Z");
        expect(grid.scrollTop).toBe(160);
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        act(() => search.focus());
        update("8", "2026-09-13T02:30:00.000Z");
        expect(items()[1]).toBe(active);
        expect(document.activeElement).toBe(search);
        expect(grid.scrollTop).toBe(160);
        expect(measure).toHaveBeenCalledTimes(1);
      } finally { ui.unmount(); }
    },
  );

  it("상세 작업과 키보드로 탐색 중인 카드가 함께 36개 밖으로 밀려도 두 작업을 구별한다", async () => {
    const missions = Array.from({ length: 45 }, (_, i) => fakeMission({ title: "Build " + i }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]")];
      const inspected = cards()[0];
      const cursor = cards()[35];
      click(inspected);
      act(() => cursor.focus());
      const changed = [inspected, cursor].map(card => missions.find(m => m.id === card.dataset.cardId)!);
      act(() => upsertMissionSummaries(changed.map(m => ({ ...m, state: "failed", phase: "done", revision: "6" }))));

      expect(cards()).toHaveLength(38);
      expect(cards().filter(card => card.tabIndex === 0)).toEqual([cursor]);
      expect(document.activeElement).toBe(cursor);
      expect(inspected.getAttribute("aria-expanded")).toBe("true");
      expect(cursor.getAttribute("aria-expanded")).toBe("false");
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(changed[0].title);
      expect(ui.container.querySelector(".fleet-more")?.textContent).toBe(t("missions.fleet.showMore", { count: 7 }));

      pressKey(cursor, "Home");
      expect(document.activeElement).toBe(cards()[0]);
      expect(cursor.isConnected).toBe(false);
      expect(cards()).toHaveLength(37);
      expect(inspected.isConnected).toBe(true);
    } finally { ui.unmount(); }
  });

  it("실시간으로 36개 밖으로 밀린 선택은 유지하고 검색에서 제외된 선택은 해제한다", async () => {
    const missions = Array.from({ length: 45 }, (_, i) => fakeMission({ title: "Item " + i }));
    installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      const target = ui.container.querySelector<HTMLButtonElement>("[data-card-id]")!;
      const mission = missions.find(m => m.id === target.dataset.cardId)!;
      click(target);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed", phase: "done" }]));
      expect(target.isConnected).toBe(true);
      expect(target.getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent).toBe(t("missions.fleet.chosen", { count: 1 }));
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(37);
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, missions.find(m => m !== mission)!.id);
      setValue(search, "");
      expect(ui.container.querySelector("[data-card-id][aria-pressed=true]")).toBeNull();
      const selectButton = ui.container.querySelector<HTMLButtonElement>(".fleet-selection button")!;
      pressKey(selectButton, "Escape");
      expect(selectButton.getAttribute("aria-pressed")).toBe("false");
      expect(document.activeElement).toBe(selectButton);
    } finally { ui.unmount(); }
  });

  it.each(["상태 보기", "페이지 관리", "작업 목록", "검색 변경", "상세 열기"])("3D 공간에서 %s 후 돌아오면 탐색 위치와 회전 방향을 복원한다", async mode => {
    const missions = Array.from({ length: 30 }, (_, i) => fakeMission({
      title: `Build-${100 + i}`, role_bindings: [{ role: "lead", primary_binding_id: `cli-${i}`, fallback_binding_ids: [] }],
    }));
    const missionProgress = vi.fn(async ({ mission_ids }: { mission_ids: string[] }) => ({
      items: mission_ids.map(mission_id => ({
        mission_id, revision: "5", done: 1, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      })),
    }));
    installListClient(missions, [], {
      missionProgress, bindingList: async () => ({ bindings: [] }), missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const view = (name: "spaces" | "status") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${name}`))!);
    const switchView = (next: "status" | "spaces") => {
      if (mode === "페이지 관리") click(ui.container.querySelector("[data-testid=fleet-manage]"));
      else if (mode === "작업 목록") click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      else view(next);
    };
    const grid = () => ui.container.querySelector<HTMLElement>(".fleet-spaces")!;
    const rooms = () => [...grid().querySelectorAll<HTMLButtonElement>("[data-space-id]")];
    const floor = () => grid().querySelector(".fleet-room polygon")!.getAttribute("points");
    try {
      await tick(0);
      view("spaces");
      await act(async () => { await vi.dynamicImportSettled(); });
      expect(rooms()).toHaveLength(24);
      const original = floor();
      click(grid().querySelector(":scope > button"));
      const rotated = floor();
      expect(rotated).not.toBe(original);
      click(grid().querySelector(":scope > button:last-child"));
      const target = rooms()[28];
      const other = rooms()[1].dataset.spaceId!;
      act(() => target.focus());
      grid().scrollTop = 650;
      switchView("status");
      expect(target.isConnected).toBe(false);
      await tick(300);
      expect(missionProgress).not.toHaveBeenCalled();
      if (mode === "검색 변경") setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!,
        missions.find(m => m.id === other)!.title);
      if (mode === "상세 열기") click(ui.container.querySelector(`[data-map-id="${other}"]`));
      switchView("spaces");
      await tick(0);
      const changed = mode === "검색 변경" || mode === "상세 열기";
      expect(floor()).toBe(rotated);
      expect(grid().scrollTop).toBe(changed ? 0 : 650);
      expect(rooms().filter(room => room.tabIndex === 0).map(room => room.dataset.spaceId))
        .toEqual([changed ? other : target.dataset.spaceId]);
      if (mode === "검색 변경") setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "");
      expect(rooms()).toHaveLength(30);
      if (changed) expect(grid().scrollTop).toBe(0);
      grid().scrollTop = 420;
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      expect(grid().querySelectorAll(".fleet-fraction")).toHaveLength(30);
      expect(grid().scrollTop).toBe(420);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it.each(["status", "manage", "list"] as const)("일반 탐색 중 %s에서 돌아오면 펼친 범위와 스크롤, Tab 진입 카드를 복원한다", async destination => {
    installListClient(Array.from({ length: 75 }, () => fakeMission()), [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const grid = () => ui.container.querySelector<HTMLElement>(".fleet-cards")!;
    const cards = () => [...grid().querySelectorAll<HTMLButtonElement>("[data-card-id]")];
    const switchView = (name: "status" | "cards") => {
      const button = destination === "list" ? ui.container.querySelector<HTMLButtonElement>("[data-testid=toggle-fleet]")!
        : destination === "manage" ? ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-manage]")!
        : [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-map header button")]
          .find(item => item.textContent === t(`missions.map.${name}`))!;
      act(() => button.focus());
      click(button);
      return button;
    };
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-more"));
      const target = cards()[60];
      act(() => target.focus());
      grid().scrollTop = 850;
      switchView("status");
      expect(target.isConnected).toBe(false);
      const back = switchView("cards");
      expect(document.activeElement).toBe(destination === "list" ? ui.container.querySelector(".mission-list-search") : back);
      expect(grid().scrollTop).toBe(850);
      expect(cards()).toHaveLength(72);
      expect(cards().filter(card => card.tabIndex === 0).map(card => card.dataset.cardId)).toEqual([target.dataset.cardId]);
      expect(grid().querySelector("[aria-pressed]")).toBeNull();
      click(ui.container.querySelector(".fleet-more"));
      expect(cards()).toHaveLength(75);
      expect(document.activeElement).toBe(cards()[72]);
    } finally { ui.unmount(); }
  });

  it.each(["순서 변경", "상세 열기"] as const)("다른 보기에서 %s 후에는 이전 스크롤을 적용하지 않고 현재 작업으로 Tab 진입한다", async change => {
    const missions = Array.from({ length: 20 }, () => fakeMission());
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const grid = () => ui.container.querySelector<HTMLElement>(".fleet-cards")!;
    const view = (name: "status" | "cards") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${name}`))!);
    try {
      await flushAsync();
      const target = grid().querySelector<HTMLButtonElement>("[data-card-id]")!;
      const mission = missions.find(m => m.id === target.dataset.cardId)!;
      const other = missions.find(m => m !== mission)!;
      act(() => target.focus());
      grid().scrollTop = 300;
      view("status");
      if (change === "상세 열기") click(ui.container.querySelector(`[data-map-id="${other.id}"]`));
      else act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed", phase: "done" }]));
      view("cards");
      if (change === "상세 열기") expect(grid().querySelector("[aria-expanded=true]")?.getAttribute("data-card-id")).toBe(other.id);
      else expect(grid().querySelector("[data-card-id]")?.getAttribute("data-card-id")).not.toBe(mission.id);
      expect(grid().querySelector('[tabindex="0"]')?.getAttribute("data-card-id")).toBe(change === "상세 열기" ? other.id : mission.id);
      expect(grid().scrollTop).toBe(0);
    } finally { ui.unmount(); }
  });

  it.each(["status", "manage"] as const)("%s 전환 시 카드 진행률 조회를 멈추고 복귀 시 펼친 카드와 일괄 제어 대상을 복원한다", async destination => {
    const missions = Array.from({ length: 40 }, () => fakeMission());
    const missionProgress = vi.fn(async () => ({ items: [] }));
    const client = installListClient(missions, [], {
      missionProgress,
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const view = (name: "cards" | "status") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${name}`))!);
    const toggleManage = () => click(ui.container.querySelector("[data-testid=fleet-manage]"));
    try {
      await tick(0);
      click(ui.container.querySelector(".fleet-more"));
      click(ui.container.querySelector(".fleet-selection button"));
      const last = ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]")[39];
      click(last);
      if (destination === "manage") toggleManage();
      else view("status");
      await tick(500);
      expect(ui.container.querySelector("[data-card-id], .fleet-selection")).toBeNull();
      expect(missionProgress).not.toHaveBeenCalled();
      if (destination === "manage") toggleManage();
      else view("cards");
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(40);
      expect(ui.container.querySelector("[data-card-id][aria-pressed=true]")?.getAttribute("data-card-id")).toBe(last.dataset.cardId);
      await tick(150);
      expect(missionProgress).toHaveBeenCalledTimes(1);
      click(ui.container.querySelector("[data-selected-action=pause]"));
      await tick(0);
      expect(client.controlCalls.map(p => p.mission_id)).toEqual([last.dataset.cardId]);
      view("status");
      view("cards");
      expect(ui.container.querySelector("[data-selected-action]")).toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); }
  });

  describe("통합 관제 카드에서 그룹에 추가", () => {
    let key: string;
    let previous: string | null;
    let ui: ReturnType<typeof renderUi>;
    let client: FakeListClient;
    const card = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${id}"]`)!;
    const group = () => ui.container.querySelector<HTMLButtonElement>("[data-group-selection]")!;
    const name = () => ui.container.querySelector<HTMLInputElement>(".mission-group-assignment input")!;
    const target = () => ui.container.querySelector<HTMLSelectElement>(".mission-group-assignment select")!;
    const save = () => ui.container.querySelector<HTMLButtonElement>(".mission-group-assignment .primary")!;
    const descriptions = (control: HTMLElement) => control.getAttribute("aria-describedby")?.split(" ")
      .map(id => document.getElementById(id)?.textContent);
    const select = (...ids: string[]) => {
      click(ui.container.querySelector(".fleet-selection button"));
      for (const id of ids) click(card(id));
      click(group());
    };
    beforeEach(async () => {
      key = "iyagi.missionGroups.v1." + loadedProjectId();
      previous = localStorage.getItem(key);
      localStorage.setItem(key, JSON.stringify([
        { id: "source", name: "Source", members: ["a", "b"] },
        { id: "destination", name: "Destination", members: ["c", "outside"] },
      ]));
      client = installListClient(["a", "b", "c", "d"].map(id => fakeMission({ id, title: "Task " + id })), [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      ui = renderUi(<MissionList onClose={vi.fn()} />);
      await flushAsync();
    });
    afterEach(() => {
      ui.unmount();
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    });

    const view = (name: "cards" | "status" | "repository" | "groups") => {
      const button = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-map header button")]
        .find(item => item.textContent === t(`missions.map.${name}`))!;
      act(() => button.focus());
      click(button);
      return button;
    };

    it.each(["검색창", "필터"] as const)("그룹 삭제 확인 중 관제 %s에 초점을 옮기면 삭제 확인만 해제한다", destination => {
      const original = localStorage.getItem(key);
      view("groups");
      click(ui.container.querySelector("[data-edit-group=source]"));
      const editor = ui.container.querySelector<HTMLElement>(".mission-group-editor")!;
      const title = editor.querySelector<HTMLInputElement>("input[type=text]")!;
      const members = editor.querySelector<HTMLInputElement>("input[type=search]")!;
      const remove = editor.querySelector<HTMLButtonElement>(".mission-group-buttons .link")!;
      setValue(title, "Release");
      setValue(members, "Task d");
      click(editor.querySelector(".mission-group-choices input"));
      click(remove);
      expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
      const control = ui.container.querySelector<HTMLElement>(destination === "검색창"
        ? ".mission-list-search" : "[data-testid=mission-list-filter-running]")!;
      act(() => control.focus());
      if (control instanceof HTMLInputElement) setValue(control, "Task d");
      else click(control);
      expect(document.activeElement).toBe(control);
      expect(remove.textContent).toBe(t("missions.groups.remove"));
      expect(remove.hasAttribute("aria-describedby")).toBe(false);
      expect(remove.hasAttribute("aria-keyshortcuts")).toBe(false);
      expect(title.value).toBe("Release");
      expect(members.value).toBe("Task d");
      expect(editor.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
      click(remove);
      expect(remove.textContent).toBe(t("missions.groups.confirmRemove"));
      expect(localStorage.getItem(key)).toBe(original);
      pressKey(remove, "Escape");
      click(editor.querySelector(".mission-group-buttons .primary"));
      expect(JSON.parse(localStorage.getItem(key)!)[0]).toMatchObject({ name: "Release", members: ["a", "b", "d"] });
      expect(client.controlCalls).toHaveLength(0);
    });

    it("검색창에서 Esc로 검색어, 그룹 입력, 카드 선택 순으로 종료하고 마지막에만 관제를 닫는다", () => {
      const close = vi.fn();
      ui.rerender(<MissionList onClose={close} />);
      const original = localStorage.getItem(key);
      select("a", "d");
      setValue(name(), "Release");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const exit = ui.container.querySelector<HTMLButtonElement>(".fleet-selection button")!;
      act(() => search.focus());
      setValue(search, "Source");
      expect(search.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent))
        .toContain(t("missions.fleet.cardKeyboardHint"));
      pressKey(search, "Escape");
      expect(search.value).toBe("");
      pressKey(search, "Escape", { isComposing: true });
      pressKey(search, "Escape", { keyCode: 229 });
      const repeat = new KeyboardEvent("keydown", { key: "Escape", repeat: true, bubbles: true, cancelable: true });
      act(() => { search.dispatchEvent(repeat); });
      expect(repeat.defaultPrevented).toBe(true);
      expect(name().value).toBe("Release");
      expect(group().getAttribute("aria-keyshortcuts")).toBe("Escape");
      expect(exit.hasAttribute("aria-keyshortcuts")).toBe(false);
      pressKey(search, "Escape");
      expect(name()).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(exit.getAttribute("aria-keyshortcuts")).toBe("Escape");
      expect(group().hasAttribute("aria-keyshortcuts")).toBe(false);
      pressKey(search, "Escape");
      expect(document.activeElement).toBe(search);
      expect(exit.getAttribute("aria-pressed")).toBe("false");
      expect(exit.hasAttribute("aria-keyshortcuts")).toBe(false);
      expect(localStorage.getItem(key)).toBe(original);
      expect(client.controlCalls).toHaveLength(0);
      expect(close).not.toHaveBeenCalled();
      pressKey(search, "Escape");
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("필터에서 Esc로 카드 선택을 종료할 때 필터 초점을 유지하고 다른 보기에서는 보관한 선택을 건드리지 않는다", () => {
      const close = vi.fn();
      ui.rerender(<MissionList onClose={close} />);
      click(ui.container.querySelector(".fleet-selection button"));
      click(card("a"));
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      view("status");
      act(() => filter.focus());
      pressKey(filter, "Escape");
      expect(close).toHaveBeenCalledTimes(1);
      view("cards");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      act(() => filter.focus());
      pressKey(filter, "Escape");
      expect(document.activeElement).toBe(filter);
      expect(card("a").hasAttribute("aria-pressed")).toBe(false);
      expect(close).toHaveBeenCalledTimes(1);
    });

    const toggleList = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));

    // 중간 응답을 화면에 그리기 전에 같은 버전으로 복귀해도 b와 d는 다시 골라야 한다.
    const cardUpdates = async () => {
      const initial = client.lists.active;
      const updates: Mission[][] = [];
      for (const missing of ["b", "d", null]) {
        client.lists.active = initial.filter(m => m.id !== missing);
        updates.push(await listAllMissions(getMissionClient()!, false));
      }
      return updates;
    };

    it.each(["일괄 제어", "그룹 배정", "표시된 카드 선택", "카드 해제"])("전체 목록이 연속 갱신되면 %s 직전의 선택을 다시 확인한다", async action => {
      const original = localStorage.getItem(key);
      click(ui.container.querySelector(".fleet-selection button"));
      for (const id of ["a", "b", "d"]) click(card(id));
      if (action === "그룹 배정") {
        click(group());
        setValue(name(), "Release");
      }
      const pause = () => ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
      const button = action === "그룹 배정" ? save()
        : action === "일괄 제어" ? pause()
        : action === "카드 해제" ? card("d")
        : ui.container.querySelector<HTMLButtonElement>("[data-select-shown]")!;
      const updates = await cardUpdates();
      const reads = client.listCalls.length;
      act(() => {
        for (const items of updates) upsertMissionSummaries(items);
        button.click();
      });
      expect(client.listCalls).toHaveLength(reads);
      expect(client.controlCalls).toHaveLength(0);
      expect(localStorage.getItem(key)).toBe(original);
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      for (const id of ["b", "c", "d"]) expect(card(id).getAttribute("aria-pressed")).toBe("false");
      const notice = ui.container.querySelector(".fleet-selection-change")?.textContent;
      expect(notice).toContain(t("missions.fleet.selectionReduced", { removed: 2, count: 1 }));
      if (action === "그룹 배정") {
        expect(notice).toContain(t("missions.fleet.selectionNotSaved"));
        expect(name().value).toBe("Release");
        click(save());
        expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a"] });
      } else {
        if (action === "일괄 제어") expect(ui.container.textContent).toContain(t("missions.error.stale"));
        if (action === "표시된 카드 선택") expect(notice).toContain(t("missions.fleet.visibleChanged"));
        if (action === "카드 해제") click(card("d"));
        click(pause());
        await flushAsync();
        expect(client.controlCalls.map(call => call.mission_id).sort()).toEqual(action === "카드 해제" ? ["a", "d"] : ["a"]);
      }
    });

    it("선택하지 않은 작업만 사라졌다 돌아오면 기존 카드 제어를 다시 요청할 필요가 없다", async () => {
      click(ui.container.querySelector(".fleet-selection button"));
      click(card("a"));
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
      const updates = await cardUpdates();
      act(() => {
        for (const items of updates) upsertMissionSummaries(items);
        pause.click();
      });
      await flushAsync();
      expect(client.controlCalls.map(call => call.mission_id)).toEqual(["a"]);
      expect(ui.container.textContent).not.toContain(t("missions.error.stale"));
    });

    it.each(["cards", "status", "manage"])("%s에서 전체 목록 갱신 직후 작업 목록을 열어도 줄어든 선택과 그룹 입력을 유지한다", async mode => {
      select("a", "b", "d");
      setValue(name(), "Release");
      const manage = () => click(ui.container.querySelector("[data-testid=fleet-manage]"));
      if (mode === "status") view("status");
      if (mode === "manage") manage();
      const updates = await cardUpdates();
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-testid=toggle-fleet]")!;
      act(() => {
        for (const items of updates) upsertMissionSummaries(items);
        toggle.click();
      });
      expect(ui.container.querySelector(".mission-map")).toBeNull();
      toggleList();
      if (mode === "status") view("cards");
      if (mode === "manage") manage();
      expect(name().value).toBe("Release");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      for (const id of ["b", "d"]) expect(card(id).getAttribute("aria-pressed")).toBe("false");
      expect(ui.container.querySelector(".fleet-selection-change")?.textContent)
        .toBe(t("missions.fleet.selectionReduced", { removed: 2, count: 1 }));
      expect(client.controlCalls).toHaveLength(0);
    });

    it.each(["일괄 제어", "그룹 배정"])("작업 목록에서 사라졌다 돌아온 작업은 %s 대상에 다시 포함하지 않는다", async action => {
      const initial = client.lists.active;
      if (action === "그룹 배정") {
        select("a", "b", "d");
        setValue(name(), "Release");
      } else {
        click(ui.container.querySelector(".fleet-selection button"));
        for (const id of ["a", "b", "d"]) click(card(id));
      }
      toggleList();
      // 보관함 조회와 부분 요약은 활성 목록에서 빠졌다는 뜻이 아니다.
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
      act(() => upsertMissionSummaries([initial[1]]));
      for (const missing of ["b", "d", null]) {
        client.lists.active = initial.filter(m => m.id !== missing);
        const items = await listAllMissions(getMissionClient()!, false);
        act(() => upsertMissionSummaries(items));
      }
      toggleList();
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      for (const id of ["b", "d"]) expect(card(id).getAttribute("aria-pressed")).toBe("false");
      expect(ui.container.querySelector(".fleet-selection-change")?.textContent)
        .toBe(t("missions.fleet.selectionReduced", { removed: 2, count: 1 }));
      expect(client.controlCalls).toHaveLength(0);
      if (action === "그룹 배정") {
        expect(name().value).toBe("Release");
        click(save());
        expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a"] });
      } else {
        click(ui.container.querySelector("[data-selected-action=pause]"));
        await flushAsync();
        expect(client.controlCalls.map(call => call.mission_id)).toEqual(["a"]);
      }
    });

    it.each(["cards", "groups", "manage"] as const)("%s에서 작업 목록을 다녀오면 두 초안을 복원하고 삭제 확인은 해제한다", async mode => {
      const original = localStorage.getItem(key);
      const editor = () => ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
      const members = () => ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=search]")!;
      const manage = () => click(ui.container.querySelector("[data-testid=fleet-manage]"));
      select("a", "d");
      setValue(name(), "Release");
      view("groups");
      click(ui.container.querySelector("[data-edit-group=destination]"));
      setValue(editor(), "Destination draft");
      setValue(members(), "Task d");
      click(ui.container.querySelector(".mission-group-choices input"));
      click(ui.container.querySelector(".mission-group-buttons .link"));
      if (mode === "cards") view("cards");
      if (mode === "manage") manage();
      toggleList();
      await flushAsync();
      expect(ui.container.querySelector(".mission-map, .mission-group-editor, [data-card-id]")).toBeNull();
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      toggleList();
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      if (mode === "manage") manage();
      if (mode === "cards") view("groups");
      expect(editor().value).toBe("Destination draft");
      expect(members().value).toBe("Task d");
      expect(ui.container.querySelector<HTMLInputElement>(".mission-group-choices input")?.checked).toBe(true);
      expect(ui.container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
      click(ui.container.querySelector(".mission-group-buttons button:not(.link):not(.primary)"));
      view("cards");
      expect(name().value).toBe("Release");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      expect(localStorage.getItem(key)).toBe(original);
      click(save());
      toggleList();
      toggleList();
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      view("groups");
      expect(ui.container.querySelector(".mission-group-editor")).toBeNull();
      expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a", "d"] });
      expect(client.controlCalls).toHaveLength(0);
    });

    it("작업 목록에서 창을 닫고 관제를 다시 열면 저장하지 않은 선택과 초안이 남지 않는다", async () => {
      const original = localStorage.getItem(key);
      select("a", "d");
      setValue(name(), "Release");
      toggleList();
      ui.rerender(<section />);
      useWorkbenchStore.setState({ modal: null });
      openMissionFleet();
      ui.rerender(<MissionList onClose={vi.fn()} />);
      await flushAsync();
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      expect(card("a").hasAttribute("aria-pressed")).toBe(false);
      expect(localStorage.getItem(key)).toBe(original);
    });

    it.each(["cards", "groups"] as const)("%s에서 페이지별 관리를 다녀와도 두 편집기의 초안과 남은 선택을 유지한다", async mode => {
      const original = localStorage.getItem(key);
      select("a", "d");
      setValue(name(), "Release");
      view("groups");
      click(ui.container.querySelector("[data-edit-group=destination]"));
      const editor = () => ui.container.querySelector<HTMLInputElement>(".mission-group-editor input[type=text]")!;
      setValue(editor(), "Destination draft");
      click(ui.container.querySelector(".mission-group-buttons .link"));
      expect(ui.container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.confirmRemove"));
      if (mode === "cards") view("cards");
      const manage = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-manage]")!;
      act(() => manage.focus());
      click(manage);
      await flushAsync();
      expect(ui.container.querySelector(".mission-map, .mission-group-editor, [data-card-id]")).toBeNull();
      expect(ui.container.querySelector(".mission-fleet-grid")).not.toBeNull();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Source");
      setValue(search, "");
      click(manage);
      expect(document.activeElement).toBe(manage);
      expect(ui.container.querySelector(".mission-map header button[aria-pressed=true]")?.textContent).toBe(t(`missions.map.${mode}`));
      if (mode === "cards") view("groups");
      expect(editor().value).toBe("Destination draft");
      expect(ui.container.querySelector(".mission-group-buttons .link")?.textContent).toBe(t("missions.groups.remove"));
      view("cards");
      expect(name().value).toBe("Release");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(localStorage.getItem(key)).toBe(original);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a"] });
      expect(client.controlCalls).toHaveLength(0);
    });

    it("생성 기능이 중단되면 그룹 이름을 유지하고 복구한 뒤에도 검색에서 빠진 카드는 추가하지 않는다", () => {
      const original = localStorage.getItem(key);
      select("a", "d");
      setValue(name(), "Release");
      act(() => save().focus());
      act(() => useWorkbenchStore.setState({ missionProtocol: 999 }));
      expect(group()).toBeNull();
      expect(name().value).toBe("Release");
      expect(document.activeElement).toBe(name());
      expect(save().disabled).toBe(true);
      expect(descriptions(name())).toContain(t("missions.groups.assignmentUnavailable"));
      expect(descriptions(save())).toContain(t("missions.groups.assignmentUnavailable"));
      pressKey(name(), "Enter");
      expect(localStorage.getItem(key)).toBe(original);

      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "Source");
      setValue(search, "");
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(document.activeElement).toBe(search);
      expect(name().value).toBe("Release");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")).toBeNull();
      expect(save().disabled).toBe(false);
      expect(localStorage.getItem(key)).toBe(original);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a"] });
      expect(client.controlCalls).toHaveLength(0);
    });

    it("생성 기능이 꺼진 동안 다른 보기에서 돌아와도 대상 그룹의 변경을 확인하기 전에는 저장하지 않는다", () => {
      select("a");
      setValue(target(), "destination");
      view("status");
      act(() => useWorkbenchStore.setState({ missionProtocol: null }));
      const groups = JSON.parse(localStorage.getItem(key)!);
      groups[1].members.push("remote");
      const updated = JSON.stringify(groups);
      localStorage.setItem(key, updated);
      act(() => { window.dispatchEvent(new Event("storage")); });
      const cards = view("cards");
      expect(document.activeElement).toBe(cards);
      expect(target().value).toBe("destination");
      expect(save().disabled).toBe(true);
      expect(ui.container.querySelector("[data-refresh-groups]")).toBeNull();
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(descriptions(save())).toEqual([t("missions.groups.assignmentChanged")]);
      expect(save().disabled).toBe(true);
      click(ui.container.querySelector("[data-refresh-groups]"));
      expect(save().disabled).toBe(false);
      expect(localStorage.getItem(key)).toBe(updated);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "remote", "a"]);
    });

    it("그룹 배정 중 생성 기능이 꺼져도 Esc로 초안만 취소하고 카드 선택을 이어간다", () => {
      const original = localStorage.getItem(key);
      select("d");
      setValue(name(), "Release");
      act(() => name().focus());
      act(() => useWorkbenchStore.setState({ missionProtocol: null }));
      expect(ui.container.querySelector('.mission-group-assignment button[aria-keyshortcuts="Escape"]')?.textContent)
        .toBe(t("missions.groups.cancel"));
      pressKey(name(), "Escape");
      expect(document.activeElement).toBe(ui.container.querySelector(".fleet-selection button"));
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
      expect(name()).toBeNull();
      click(group());
      expect(name().value).toBe("");
      expect(localStorage.getItem(key)).toBe(original);
    });

    it("다른 보기에서 검색한 뒤 카드로 돌아오면 그룹 이름과 남은 선택만 복원한다", () => {
      select("a", "d");
      setValue(name(), "Release");
      view("repository");
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Source");
      setValue(search, "");
      view("status");
      const cards = view("cards");
      expect(document.activeElement).toBe(cards);
      expect(name().value).toBe("Release");
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(ui.container.querySelector(".fleet-selection-change")?.textContent)
        .toBe(t("missions.fleet.selectionReduced", { removed: 1, count: 1 }));
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: ["a"] });
      view("status");
      view("cards");
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      expect(client.controlCalls).toHaveLength(0);
    });

    it.each(["그룹 보기", "작업 목록"])("%s에서 대상이 바뀌면 복귀한 카드 초안으로 덮어쓰지 않고 취소한 초안은 버린다", mode => {
      select("a");
      setValue(target(), "destination");
      if (mode === "작업 목록") toggleList();
      else view("groups");
      const groups = JSON.parse(localStorage.getItem(key)!);
      groups[1].members.push("other");
      const updated = JSON.stringify(groups);
      localStorage.setItem(key, updated);
      act(() => { window.dispatchEvent(new Event("storage")); });
      if (mode === "작업 목록") toggleList();
      else {
        const cards = view("cards");
        expect(document.activeElement).toBe(cards);
      }
      expect(target().value).toBe("destination");
      expect(save().disabled).toBe(true);
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent)
        .toBe(t("missions.groups.assignmentChanged"));
      pressKey(target(), "Escape");
      view("repository");
      view("cards");
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      expect(card("a").getAttribute("aria-pressed")).toBe("true");
      expect(localStorage.getItem(key)).toBe(updated);
    });

    it("새 이름을 확인하고 Enter로 선택한 카드만 새 그룹으로 이동한다", () => {
      select("a", "d");
      expect(document.activeElement).toBe(target());
      expect(ui.container.querySelector("[data-selected-action]")).toBeNull();
      setValue(name(), " source ");
      expect(save().disabled).toBe(true);
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent).toContain(t("missions.groups.duplicate"));
      setValue(name(), " Release ");
      expect(descriptions(name())).toEqual([t("missions.groups.moving", { count: 1 })]);
      pressKey(name(), "Enter", { isComposing: true });
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(2);
      pressKey(name(), "Enter");
      const saved = JSON.parse(localStorage.getItem(key)!);
      expect(saved[0].members).toEqual(["b"]);
      expect(saved[2]).toMatchObject({ name: "Release", members: ["a", "d"] });
      expect(card("a").textContent).toContain("Release");
      expect(ui.container.querySelector(".fleet-group-result")?.textContent).toContain("Release");
      expect(document.activeElement).toBe(ui.container.querySelector(".fleet-selection button"));
      expect(client.controlCalls).toHaveLength(0);
    });

    it("기존 그룹의 숨겨진 멤버를 보존하고 이미 속한 작업을 중복 추가하지 않는다", () => {
      select("c");
      setValue(target(), "destination");
      expect(save().disabled).toBe(true);
      expect(descriptions(target())).toEqual([t("missions.groups.alreadyMembers")]);
      expect(descriptions(save())).toEqual([t("missions.groups.alreadyMembers")]);
      click(card("a"));
      expect(save().textContent).toBe(t("missions.groups.addCount", { count: 1 }));
      expect(descriptions(target())).toEqual([t("missions.groups.moving", { count: 1 })]);
      expect(descriptions(save())).toEqual([t("missions.groups.moving", { count: 1 })]);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
        { id: "source", name: "Source", members: ["b"] },
        { id: "destination", name: "Destination", members: ["c", "outside", "a"] },
      ]);
      expect(client.controlCalls).toHaveLength(0);
    });

    it("작업을 옮기기 전에 검색에서 제외된 선택은 저장하지 않고 이동 후 검색창에 초점을 돌린다", () => {
      select("a", "d");
      setValue(target(), "destination");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Source");
      expect(card("d")).toBeNull();
      const notice = ui.container.querySelector(".fleet-selection > [role=status]")!;
      expect(notice.textContent).toBe(t("missions.fleet.selectionReduced", { removed: 1, count: 1 }));
      const expected = [notice.textContent, t("missions.groups.moving", { count: 1 })];
      expect(descriptions(save())).toEqual(expected);
      expect(descriptions(target())).toEqual(expected);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "a"]);
      expect(search.value).toBe("Source");
      expect(document.activeElement).toBe(search);
      expect(card("a")).toBeNull();
      expect(card("b")).not.toBeNull();
    });

    it.each(["새 그룹", "기존 그룹"])("%s 저장 버튼을 누른 사이 선택이 줄면 입력을 유지하고 다시 누를 때만 배정한다", mode => {
      const original = localStorage.getItem(key);
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      select("a", "d");
      const creating = mode === "새 그룹";
      const editor = creating ? name() : target();
      const value = creating ? "Release" : "destination";
      setValue(editor, value);
      const submit = save();
      act(() => submit.focus());
      const release = holdFleetButton(submit, creating ? "Space" : "포인터");
      const first = client.lists.active.find(m => m.id === "a")!;
      act(() => upsertMissionSummaries([{ ...first, state: "completed", revision: "6" }]));
      expect(card("a")).toBeNull();
      expect(submit.disabled).toBe(false);
      release();
      expect(localStorage.getItem(key)).toBe(original);
      expect(document.activeElement).toBe(submit);
      expect(editor.value).toBe(value);
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      for (const control of [editor, submit]) {
        expect(descriptions(control)).toContainEqual(expect.stringContaining(t("missions.fleet.selectionNotSaved")));
        expect(descriptions(control)).toContainEqual(expect.stringContaining(t("missions.fleet.selectionReduced", { removed: 1, count: 1 })));
      }
      click(submit);
      const groups = JSON.parse(localStorage.getItem(key)!);
      expect(groups[0].members).toEqual(["a", "b"]);
      if (creating) expect(groups[2]).toMatchObject({ name: value, members: ["d"] });
      else expect(groups[1].members).toEqual(["c", "outside", "d"]);
    });

    it("배정할 작업이 같아도 버튼을 누른 사이 대상 그룹이 바뀌면 새 대상으로 바로 저장하지 않는다", () => {
      const original = localStorage.getItem(key);
      select("d");
      setValue(target(), "source");
      const release = holdFleetButton(save(), "포인터");
      setValue(target(), "destination");
      release();
      expect(localStorage.getItem(key)).toBe(original);
      expect(target().value).toBe("destination");
      expect(descriptions(save())).toContainEqual(expect.stringContaining(t("missions.fleet.selectionNotSaved")));
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "d"]);
    });

    it.each(["새 그룹", "기존 그룹"])("%s 저장 직전에 목록에서 빠진 작업을 옮기지 않고 남은 선택과 입력을 유지한다", async mode => {
      const original = localStorage.getItem(key);
      select("a", "d");
      const creating = mode === "새 그룹";
      if (creating) setValue(name(), "Delivery");
      else setValue(target(), "destination");
      const editor = creating ? name() : target();
      const submit = save();
      const focused = creating ? editor : submit;
      focused.focus();
      client.lists.active = client.lists.active.filter(m => m.id !== "a");
      const items = await listAllMissions(getMissionClient()!, false);
      const reads = client.listCalls.length;
      act(() => {
        upsertMissionSummaries(items);
        if (creating) editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
        else submit.click();
      });
      expect(useMissionStore.getState().missions.a).toBeDefined();
      expect(localStorage.getItem(key)).toBe(original);
      expect(document.activeElement).toBe(focused);
      expect(editor.value).toBe(creating ? "Delivery" : "destination");
      expect(card("a")).toBeNull();
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      for (const control of [editor, save()]) {
        expect(descriptions(control)).toContainEqual(expect.stringContaining(t("missions.fleet.selectionNotSaved")));
        expect(descriptions(control)).toContainEqual(expect.stringContaining(t("missions.fleet.selectionReduced", { removed: 1, count: 1 })));
      }
      click(save());
      const groups = JSON.parse(localStorage.getItem(key)!);
      expect(groups[0].members).toEqual(["a", "b"]);
      if (creating) expect(groups[2]).toMatchObject({ name: "Delivery", members: ["d"] });
      else expect(groups[1].members).toEqual(["c", "outside", "d"]);
      expect(client.listCalls).toHaveLength(reads);
      expect(client.controlCalls).toHaveLength(0);
    });

    it.each(["일부 제외", "모두 제외"])("저장 중단 후 다른 보기에서 검색으로 선택을 줄여도 미저장 안내를 유지한다 · %s", mode => {
      const original = localStorage.getItem(key);
      select("a", "d");
      setValue(name(), "Release");
      const changed = client.lists.active.find(m => m.id === "d")!;
      const submit = save();
      act(() => {
        upsertMissionSummaries([{ ...changed, revision: "6", title: "Updated" }]);
        submit.click();
      });
      const warning = t("missions.fleet.selectionNotSaved");
      expect(descriptions(save())).toContainEqual(expect.stringContaining(warning));
      view("repository");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const empty = mode === "모두 제외";
      setValue(search, empty ? "no-matching-mission" : "Source");
      view("cards");
      const reduced = t("missions.fleet.selectionReduced", { removed: empty ? 2 : 1, count: empty ? 0 : 1 });
      const notice = [warning, reduced].join(" · ");
      const hint = empty ? t("missions.groups.noVisibleCards") : t("missions.groups.moving", { count: 1 });
      expect(name().value).toBe("Release");
      expect(save().disabled).toBe(empty);
      for (const control of [name(), target(), save()]) expect(descriptions(control)).toEqual([notice, hint]);
      setValue(search, "");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(localStorage.getItem(key)).toBe(original);
      if (empty) {
        expect(descriptions(name())).toEqual([notice, t("missions.groups.selectCards")]);
        click(card("d"));
        expect(descriptions(save())).toBeUndefined();
      }
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[2]).toMatchObject({ name: "Release", members: [empty ? "d" : "a"] });
      expect(client.controlCalls).toHaveLength(0);
    });

    it("이미 대상 그룹에 속한 카드를 갱신해도 실제 추가할 작업이 그대로면 바로 저장한다", () => {
      select("c", "d");
      setValue(target(), "destination");
      const member = client.lists.active.find(m => m.id === "c")!;
      const submit = save();
      act(() => {
        upsertMissionSummaries([{ ...member, title: "Updated" }]);
        submit.click();
      });
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "d"]);
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
    });

    it("검색 결과가 없어져도 그룹 이름은 유지하고 검색 초기화 후 다시 고른 카드만 저장한다", () => {
      select("a", "b");
      const input = name();
      setValue(input, "Release");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "no-matching-mission");
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(ui.container.querySelector(".fleet-selection [data-select-shown]")).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(name()).toBe(input);
      expect(save().disabled).toBe(true);
      const hint = () => document.getElementById(input.getAttribute("aria-describedby")!)?.textContent;
      expect(hint()).toBe(t("missions.groups.noVisibleCards"));
      click(ui.container.querySelector(".mission-list-reset"));
      expect(name().value).toBe("Release");
      expect(hint()).toBe(t("missions.groups.selectCards"));
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(0);
      pressKey(name(), "Enter");
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(2);
      click(card("d"));
      expect(name().hasAttribute("aria-describedby")).toBe(false);
      click(save());
      const saved = JSON.parse(localStorage.getItem(key)!);
      expect(saved[0].members).toEqual(["a", "b"]);
      expect(saved[2]).toMatchObject({ name: "Release", members: ["d"] });
    });

    it.each(["그룹 목록", "표시된 카드 선택"] as const)("%s에 초점을 둔 채 진행 중인 작업이 모두 사라져도 대상 그룹을 유지한다", focus => {
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      select("a");
      setValue(target(), "destination");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      if (focus === "표시된 카드 선택") {
        act(() => ui.container.querySelector<HTMLButtonElement>(".fleet-selection [data-select-shown]")!.focus());
      }
      act(() => upsertMissionSummaries(client.lists.active.map(m => ({ ...m, state: "failed", revision: "6" }))));
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(target().value).toBe("destination");
      expect(document.activeElement).toBe(focus === "그룹 목록" ? target() : search);
      expect(save().disabled).toBe(true);
      expect(document.getElementById(target().getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.groups.noVisibleCards"));
      act(() => target().focus());
      pressKey(target(), "Escape");
      expect(ui.container.querySelector(".fleet-selection")).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside"]);
    });

    it("갱신으로 마지막 선택이 빠지면 저장 버튼에서 입력하던 그룹명으로 돌아간다", () => {
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      select("a");
      setValue(name(), "Release");
      act(() => save().focus());
      const first = client.lists.active.find(m => m.id === "a")!;
      act(() => upsertMissionSummaries([{ ...first, state: "completed", revision: "6" }]));
      expect(save().disabled).toBe(true);
      expect(document.activeElement).toBe(name());
      expect(name().value).toBe("Release");
      expect(document.getElementById(name().getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.groups.selectCards"));
      click(card("d"));
      expect(save().disabled).toBe(false);
      expect(save().hasAttribute("aria-describedby")).toBe(false);
      expect(ui.container.querySelector(".fleet-selection > [role=status]")?.textContent).toBe(t("missions.fleet.chosen", { count: 1 }));
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(2);
    });

    it("표시된 카드 선택을 누른 사이 미선택 작업이 사라져도 기존 선택을 해제하지 않는다", () => {
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      select("a", "b", "c");
      setValue(name(), "Release");
      const toggle = ui.container.querySelector<HTMLButtonElement>(".fleet-selection [data-select-shown]")!;
      act(() => toggle.focus());
      expect(toggle.textContent).toBe(t("missions.fleet.selectVisible", { count: 4 }));
      const release = holdFleetButton(toggle, "Space");
      const last = client.lists.active.find(m => m.id === "d")!;
      act(() => upsertMissionSummaries([{ ...last, state: "completed", revision: "6" }]));
      expect(toggle.textContent).toBe(t("missions.groups.unselectShown", { count: 3 }));
      release();
      expect(document.activeElement).toBe(toggle);
      expect(descriptions(toggle)).toContainEqual(expect.stringContaining(t("missions.fleet.visibleChanged")));
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(3);
      expect(name().value).toBe("Release");
      click(toggle);
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(0);
      expect(toggle.hasAttribute("aria-describedby")).toBe(false);
      expect(save().disabled).toBe(true);
    });

    it("그룹 편집을 끝내지 않고 표시된 카드의 선택을 한 번에 해제하거나 다시 선택한다", () => {
      select("a", "d");
      setValue(target(), "destination");
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Source");
      const toggle = ui.container.querySelector<HTMLButtonElement>(".fleet-selection [data-select-shown]")!;
      act(() => toggle.focus());
      expect(toggle.textContent).toBe(t("missions.fleet.selectVisible", { count: 2 }));
      click(toggle);
      expect(toggle.textContent).toBe(t("missions.groups.unselectShown", { count: 2 }));
      click(toggle);
      expect(document.activeElement).toBe(toggle);
      expect(save().disabled).toBe(true);
      expect(target().value).toBe("destination");
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(0);
      click(toggle);
      setValue(search, "");
      expect(card("d").getAttribute("aria-pressed")).toBe("false");
      expect(save().textContent).toBe(t("missions.groups.addCount", { count: 2 }));
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "a", "b"]);
    });

    it("선택을 모두 해제한 뒤 취소하면 활성 상태인 선택 도구로 돌아간다", () => {
      select("a");
      expect(group().getAttribute("aria-controls")).toBe(ui.container.querySelector(".mission-group-assignment")?.id);
      setValue(name(), "Release");
      click(card("a"));
      expect(save().disabled).toBe(true);
      pressKey(name(), "Escape");
      expect(group().getAttribute("aria-expanded")).toBe("false");
      expect(group().disabled).toBe(true);
      expect(document.activeElement).toBe(ui.container.querySelector(".fleet-selection button"));
      expect(JSON.parse(localStorage.getItem(key)!)).toHaveLength(2);
    });

    it.each(["같은 이름", "다른 이름"] as const)("저장 직전 다른 창에서 %s의 그룹을 만들면 원인을 알리고 입력과 선택을 유지한다", mode => {
      select("d");
      setValue(name(), "Release");
      const groups = JSON.parse(localStorage.getItem(key)!);
      const duplicate = mode === "같은 이름";
      groups.push({ id: "remote", name: duplicate ? "Release" : "Other", members: ["hidden"] });
      const updated = JSON.stringify(groups);
      // storage 알림이 전달되기 전에 사용자가 저장한다.
      localStorage.setItem(key, updated);
      click(save());
      expect(localStorage.getItem(key)).toBe(updated);
      expect(name().value).toBe("Release");
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      const issue = ui.container.querySelector(".mission-group-assignment [role=alert]")!;
      expect(issue.textContent).toBe(t(duplicate ? "missions.groups.duplicate" : "missions.groups.saveChanged"));
      expect(name().getAttribute("aria-describedby")).toBe(issue.id);
      expect(save().disabled).toBe(duplicate);
      if (duplicate) setValue(name(), "Local");
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
        ...groups, { id: expect.any(String), name: duplicate ? "Local" : "Release", members: ["d"] },
      ]);
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
    });

    it("그룹 저장 공간 오류 후에도 입력과 선택을 유지하고 다시 저장할 수 있다", () => {
      select("d");
      setValue(name(), "Delivery");
      const original = localStorage.getItem(key)!;
      const write = vi.spyOn(localStorage, "setItem");
      try {
        write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
        click(save());
        expect(localStorage.getItem(key)).toBe(original);
        expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent)
          .toBe(t("missions.groups.failed"));
        expect(save().disabled).toBe(false);
        expect(name().value).toBe("Delivery");
        expect(card("d").getAttribute("aria-pressed")).toBe("true");
        click(save());
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
          ...JSON.parse(original), { id: expect.any(String), name: "Delivery", members: ["d"] },
        ]);
      } finally { write.mockRestore(); }
    });

    it("저장 실패 후 검색으로 선택이 줄면 재시도 전에 실제 이동할 작업 수를 다시 안내한다", () => {
      select("a", "b", "d");
      setValue(target(), "destination");
      const original = localStorage.getItem(key);
      const write = vi.spyOn(localStorage, "setItem");
      try {
        write.mockImplementationOnce(() => { throw new DOMException("full", "QuotaExceededError"); });
        click(save());
        expect(localStorage.getItem(key)).toBe(original);
        expect(save().disabled).toBe(false);
        expect(descriptions(save())).toEqual([t("missions.groups.failed"), t("missions.groups.moving", { count: 2 })]);
        setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Task a");
        const expected = [
          t("missions.groups.failed"),
          t("missions.fleet.selectionReduced", { removed: 2, count: 1 }),
          t("missions.groups.moving", { count: 1 }),
        ];
        expect(descriptions(target())).toEqual(expected);
        expect(descriptions(save())).toEqual(expected);
        click(save());
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
          { id: "source", name: "Source", members: ["b"] },
          { id: "destination", name: "Destination", members: ["c", "outside", "a"] },
        ]);
      } finally { write.mockRestore(); }
    });

    it("다른 창에서 만든 첫 그룹이 입력 초점을 빼앗지 않고 중복 이름만 다시 확인한다", () => {
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new Event("storage")); });
      select("d");
      const input = name();
      setValue(input, "Delivery");
      expect(document.activeElement).toBe(input);
      const remote = { id: "remote", name: "Delivery", members: ["outside"] };
      localStorage.setItem(key, JSON.stringify([remote]));
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("Delivery");
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent)
        .toBe(t("missions.groups.duplicate"));
      expect(save().disabled).toBe(true);
      setValue(input, "Local");
      expect(save().disabled).toBe(false);
      setValue(target(), remote.id);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ ...remote, members: ["outside", "d"] }]);
    });

    it.each(["기존 그룹", "새 그룹", "검색창"] as const)(
      "다른 창에서 소속 변경을 되돌리면 새로고침 버튼에 있던 초점만 복원한다 (%s)", mode => {
        const original = localStorage.getItem(key)!;
        select("a", "d");
        setValue(name(), "Release");
        if (mode === "기존 그룹") setValue(target(), "destination");
        const changed = JSON.parse(original);
        changed[0].members.push("d");
        localStorage.setItem(key, JSON.stringify(changed));
        act(() => { window.dispatchEvent(new Event("storage")); });
        const refresh = ui.container.querySelector<HTMLButtonElement>("[data-refresh-groups]")!;
        expect(save().disabled).toBe(true);
        act(() => refresh.focus());
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        if (mode === "검색창") act(() => search.focus());
        localStorage.setItem(key, original);
        act(() => { window.dispatchEvent(new Event("storage")); });
        expect(refresh.isConnected).toBe(false);
        expect(document.activeElement).toBe(mode === "검색창" ? search : mode === "기존 그룹" ? target() : name());
        if (mode === "기존 그룹") expect(target().value).toBe("destination");
        else expect(name().value).toBe("Release");
        expect(save().disabled).toBe(false);
        expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        expect(localStorage.getItem(key)).toBe(original);
      },
    );

    it("입력 중 다른 창에서 만든 첫 그룹이 사라지면 대상 목록에서 새 그룹 이름으로 돌아간다", () => {
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new Event("storage")); });
      select("d");
      const input = name();
      setValue(input, "Release");
      expect(target()).toBeNull();
      localStorage.setItem(key, JSON.stringify([{ id: "remote", name: "Remote", members: [] }]));
      act(() => { window.dispatchEvent(new Event("storage")); });
      act(() => target().focus());
      expect(document.activeElement).toBe(target());
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(target()).toBeNull();
      expect(document.activeElement).toBe(input);
      expect(input.value).toBe("Release");
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      expect(save().disabled).toBe(false);
      expect(localStorage.getItem(key)).toBe("[]");
    });

    it("카드 추가 중 관련 없는 변경은 보존하고 대상 그룹의 숨은 구성원이 바뀌면 저장을 막는다", () => {
      select("a");
      setValue(target(), "destination");
      const source = { id: "source", name: "Source", members: ["a", "b"] };
      const destination = { id: "destination", name: "Destination", members: ["c", "outside"] };
      const remote = { id: "remote", name: "Remote", members: ["d"] };
      localStorage.setItem(key, JSON.stringify([source, destination, remote]));
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(target().value).toBe("destination");
      expect(save().disabled).toBe(false);
      const changed = JSON.stringify([source, { ...destination, members: ["c"] }, remote]);
      localStorage.setItem(key, changed);
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(save().disabled).toBe(true);
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent)
        .toBe(t("missions.groups.assignmentChanged"));
      expect(localStorage.getItem(key)).toBe(changed);
    });

    it("최신 대상의 이름과 숨은 구성원을 확인한 뒤 아직 속하지 않은 카드만 추가한다", () => {
      select("a", "d");
      setValue(target(), "destination");
      const updated = [
        { id: "source", name: "Source", members: ["a", "b"] },
        { id: "destination", name: "Renamed", members: ["c", "outside", "remote", "d"] },
      ];
      localStorage.setItem(key, JSON.stringify(updated));
      act(() => { window.dispatchEvent(new Event("storage")); });
      const refresh = ui.container.querySelector<HTMLButtonElement>("[data-refresh-groups]")!;
      expect(save().disabled).toBe(true);
      expect(descriptions(save())).toEqual([t("missions.groups.assignmentChanged")]);
      expect(document.getElementById(refresh.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.groups.assignmentChanged"));
      act(() => refresh.focus());
      click(refresh);
      expect(document.activeElement).toBe(target());
      expect(target().value).toBe("destination");
      expect(target().selectedOptions[0].textContent).toBe("Renamed");
      expect(save().textContent).toBe(t("missions.groups.addCount", { count: 1 }));
      expect(descriptions(save())).toEqual([t("missions.groups.moving", { count: 1 })]);
      expect(save().disabled).toBe(false);
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(updated);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
        { ...updated[0], members: ["b"] },
        { ...updated[1], members: [...updated[1].members, "a"] },
      ]);
      expect(client.controlCalls).toHaveLength(0);
    });

    it("마지막 대상이 삭제되면 보기를 오가도 새 그룹을 직접 선택하기 전까지 입력한 이름으로 저장하지 않는다", () => {
      select("d");
      setValue(name(), "Release");
      setValue(target(), "destination");
      view("groups");
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new Event("storage")); });
      view("cards");
      click(ui.container.querySelector("[data-refresh-groups]"));
      expect(document.activeElement).toBe(target());
      expect(target().selectedOptions[0].disabled).toBe(true);
      expect(document.getElementById(target().getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.groups.chooseAgain"));
      expect(save().disabled).toBe(true);
      expect(name()).toBeNull();
      view("status");
      view("cards");
      expect(ui.container.querySelector("[data-refresh-groups]")).toBeNull();
      expect(save().disabled).toBe(true);
      expect(localStorage.getItem(key)).toBe("[]");
      setValue(target(), "");
      expect(name().value).toBe("Release");
      expect(card("d").getAttribute("aria-pressed")).toBe("true");
      expect(save().disabled).toBe(false);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([
        { id: expect.any(String), name: "Release", members: ["d"] },
      ]);
    });

    it("삭제를 확인한 그룹이 다시 생겨도 대상을 직접 고르기 전에는 저장하지 않는다", () => {
      const original = localStorage.getItem(key)!;
      select("d");
      setValue(target(), "destination");
      localStorage.setItem(key, "[]");
      act(() => { window.dispatchEvent(new Event("storage")); });
      click(ui.container.querySelector("[data-refresh-groups]"));
      localStorage.setItem(key, original);
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(target().selectedOptions[0].disabled).toBe(true);
      expect(save().disabled).toBe(true);
      expect(localStorage.getItem(key)).toBe(original);
      setValue(target(), "destination");
      expect(save().disabled).toBe(false);
      click(save());
      expect(JSON.parse(localStorage.getItem(key)!)[1].members).toEqual(["c", "outside", "d"]);
    });

    it("소속 변경을 다시 확인해도 새 이름을 유지하고 이후 변경에는 다시 저장을 막는다", () => {
      select("a", "d");
      setValue(name(), "Release");
      const update = (members: string[]) => {
        const groups = [{ id: "source", name: "Source", members }];
        localStorage.setItem(key, JSON.stringify(groups));
        act(() => { window.dispatchEvent(new Event("storage")); });
      };
      update(["b"]);
      click(ui.container.querySelector("[data-refresh-groups]"));
      expect(document.activeElement).toBe(name());
      expect(name().value).toBe("Release");
      expect(save().disabled).toBe(false);
      update(["b", "d"]);
      expect(save().disabled).toBe(true);
      pressKey(name(), "Enter");
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual([{ id: "source", name: "Source", members: ["b", "d"] }]);
      click(ui.container.querySelector("[data-refresh-groups]"));
      expect(ui.container.querySelector(".mission-group-assignment")?.textContent)
        .toContain(t("missions.groups.moving", { count: 1 }));
      expect(name().value).toBe("Release");
    });

    it("다른 창의 변경을 덮어쓰지 않고 Esc로 그룹 입력만 닫아 카드 선택을 보존한다", () => {
      select("a", "b");
      setValue(name(), "Release");
      const updated = JSON.stringify([{ id: "source", name: "Remote", members: ["b"] }]);
      localStorage.setItem(key, updated);
      act(() => { window.dispatchEvent(new Event("storage")); });
      expect(save().disabled).toBe(true);
      expect(ui.container.querySelector(".mission-group-assignment [role=alert]")?.textContent).toBe(t("missions.groups.assignmentChanged"));
      pressKey(name(), "Enter");
      expect(localStorage.getItem(key)).toBe(updated);
      pressKey(name(), "Escape");
      expect(document.activeElement).toBe(group());
      expect(ui.container.querySelector(".mission-group-assignment")).toBeNull();
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
    });
  });

  describe("통합 관제 고정 작업", () => {
    let key: string;
    let previous: string | null;
    beforeEach(() => {
      key = "iyagi.fleet.pins.v1." + loadedProjectId();
      previous = localStorage.getItem(key);
      localStorage.removeItem(key);
    });
    afterEach(() => {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    });

    function holdPinWrites() {
      const original = Object.getOwnPropertyDescriptor(navigator, "locks");
      const requests: { name: string; grant: () => void; deny: () => void }[] = [];
      Object.defineProperty(navigator, "locks", { configurable: true, value: {
        request: (name: string, commit: () => void) => new Promise<void>((resolve, reject) => {
          requests.push({
            name,
            grant: () => { commit(); resolve(); },
            deny: () => reject(new Error("Lock unavailable")),
          });
        }),
      } });
      return { requests, restore() {
        if (original) Object.defineProperty(navigator, "locks", original);
        else Reflect.deleteProperty(navigator, "locks");
      } };
    }

    function toggleCardPin(container: HTMLElement, mission: Mission) {
      click(container.querySelector(".fleet-selection button"));
      click(container.querySelector(`[data-card-id="${mission.id}"]`));
      click(container.querySelector("[data-pin-selection]"));
    }

    it.each(["spaces", "groups", "status", "repository"] as const)(
      "%s 보기에서 일괄 고정과 상세 해제, 다른 창의 변경을 작업별로 표시하고 상세 초점을 유지한다", async view => {
        const missions = Array.from({ length: 20 }, (_, i) => fakeMission({ title: "Build " + i }));
        const [first, second, other] = missions;
        installListClient(missions, [], {
          missionProgress: async () => ({ items: [] }),
          missionSnapshot: async () => ({ entities: [], next_cursor: null }),
        });
        openMissionFleet();
        const ui = renderUi(<MissionList onClose={vi.fn()} />);
        const attr = view === "spaces" ? "data-space-id" : view === "groups" ? "data-group-mission" : "data-map-id";
        const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attr}="${m.id}"]`)!;
        const pinned = t("missions.fleet.pinned");
        const check = (m: Mission, expected: boolean) => {
          const button = item(m);
          expect(button.textContent?.includes("★")).toBe(expected);
          expect(button.title.includes(pinned)).toBe(expected);
          if (view === "spaces") {
            expect(button.querySelector('strong [aria-hidden="true"]')?.textContent?.trim() === "★").toBe(expected);
            expect(button.textContent?.includes(pinned)).toBe(expected);
          } else expect(button.getAttribute("aria-label")?.includes(pinned)).toBe(expected);
        };
        try {
          await flushAsync();
          click(ui.container.querySelector(".fleet-selection button"));
          for (const m of [first, second]) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
          click(ui.container.querySelector("[data-pin-selection]"));
          expect(document.activeElement).toBe(ui.container.querySelector(".fleet-selection button"));
          click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t(`missions.map.${view}`))!);
          if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
          check(first, true);
          check(second, true);
          check(other, false);
          if (attr === "data-map-id") {
            expect(item(first).closest("[data-dense]")).not.toBeNull();
            expect(item(first).querySelector("i")?.textContent).toBe("▶");
            expect(item(first).querySelector(".mission-map-pin")?.getAttribute("aria-hidden")).toBe("true");
          }
          click(item(second));
          const pin = ui.container.querySelector<HTMLButtonElement>(".fleet-inspector [data-pin]")!;
          act(() => pin.focus());
          click(pin);
          check(first, true);
          check(second, false);
          expect(document.activeElement).toBe(pin);
          localStorage.setItem(key, JSON.stringify([second.id]));
          act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
          check(first, false);
          check(second, true);
          expect(pin.getAttribute("aria-pressed")).toBe("true");
          expect(document.activeElement).toBe(pin);
        } finally { ui.unmount(); }
      },
    );

    it("상세에서 작업을 고정하면 맨 앞으로 이동한 카드를 보여주고 고정 버튼의 초점은 유지한다", async () => {
      installListClient([fakeMission(), fakeMission(), fakeMission()], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
        const target = grid.querySelectorAll<HTMLButtonElement>("[data-card-id]")[2];
        click(target);
        const pin = ui.container.querySelector<HTMLButtonElement>(".fleet-inspector [data-pin]")!;
        act(() => pin.focus());
        Object.defineProperties(grid, { clientHeight: { value: 200 }, scrollHeight: { value: 600 } });
        grid.scrollTop = 300;
        grid.getBoundingClientRect = () => ({ top: 100, bottom: 300 } as DOMRect);
        target.getBoundingClientRect = () => ({ top: 100 - grid.scrollTop, bottom: 230 - grid.scrollTop } as DOMRect);
        click(pin);
        expect(grid.querySelector("[data-card-id]")).toBe(target);
        expect(target.getAttribute("aria-expanded")).toBe("true");
        expect(grid.scrollTop).toBe(0);
        expect(document.activeElement).toBe(pin);
      } finally { ui.unmount(); }
    });

    it.each([
      { input: "Space", initiallyPinned: false },
      { input: "포인터", initiallyPinned: true },
    ])("상세에서 $input 입력 중 다른 창이 같은 작업의 고정 상태를 바꿔도 되돌리지 않는다", async ({ input, initiallyPinned }) => {
      const target = fakeMission(), other = fakeMission();
      const keyboard = input === "Space";
      if (initiallyPinned) localStorage.setItem(key, JSON.stringify([target.id]));
      installListClient([target, other], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-card-id="${target.id}"]`));
        const pin = ui.container.querySelector<HTMLButtonElement>(".fleet-inspector [data-pin]")!;
        act(() => pin.focus());
        const pressDuringChange = (ids: string[]) => {
          if (keyboard) pressKey(pin, " ");
          else dispatch(pin, new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
          localStorage.setItem(key, JSON.stringify(ids));
          act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
          expect(document.activeElement).toBe(pin);
          expect(pin.getAttribute("aria-pressed")).toBe(String(ids.includes(target.id)));
          if (keyboard) {
            dispatch(pin, new KeyboardEvent("keydown", { bubbles: true, key: " ", repeat: true }));
            dispatch(pin, new KeyboardEvent("keyup", { bubbles: true, key: " " }));
            click(pin);
          } else {
            dispatch(pin, new PointerEvent("pointerup", { bubbles: true, button: 0 }));
            dispatch(pin, new MouseEvent("click", { bubbles: true, detail: 1 }));
          }
        };
        expect(pin.getAttribute("aria-pressed")).toBe(String(initiallyPinned));
        const remote = initiallyPinned ? [] : [target.id];
        pressDuringChange(remote);
        expect(locks.requests).toHaveLength(0);
        expect(pin.getAttribute("aria-pressed")).toBe(String(!initiallyPinned));
        expect(document.activeElement).toBe(pin);
        // 다른 작업만 바뀌면 새 조작은 정상 저장하고 그 작업의 고정도 보존한다.
        pressDuringChange([...remote, other.id]);
        expect(locks.requests).toHaveLength(1);
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual(initiallyPinned ? [other.id, target.id] : [other.id]);
      } finally { locks.restore(); ui.unmount(); }
    });

    it("상세에서 고정 직전에 같은 버전의 제목이 변경되면 초점을 유지하고 다시 눌렀을 때만 저장한다", async () => {
      const mission = fakeMission({ title: "Deploy" });
      installListClient([mission, fakeMission()], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-card-id="${mission.id}"]`));
        const pin = ui.container.querySelector<HTMLButtonElement>(".fleet-inspector [data-pin]")!;
        pin.focus();
        act(() => {
          upsertMissionSummaries([{ ...mission, title: "Deploy API" }]);
          pin.click();
        });
        expect(locks.requests).toHaveLength(0);
        expect(document.activeElement).toBe(pin);
        expect(pin.getAttribute("aria-pressed")).toBe("false");
        expect(document.getElementById(pin.getAttribute("aria-describedby")!)?.textContent)
          .toBe(t("missions.fleet.selectionNotSaved"));
        click(pin);
        expect(locks.requests).toHaveLength(1);
        expect(pin.hasAttribute("aria-describedby")).toBe(false);
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([mission.id]);
      } finally { locks.restore(); ui.unmount(); }
    });

    it.each(["고정", "해제", "복귀 후 고정"])("일괄 %s 직전에 목록에서 빠진 작업은 그대로 두고 다시 누르면 남은 선택만 저장한다", async mode => {
      const removed = fakeMission(), kept = fakeMission(), other = fakeMission();
      const unpin = mode === "해제";
      if (unpin) localStorage.setItem(key, JSON.stringify([removed.id, kept.id]));
      const before = localStorage.getItem(key);
      const client = installListClient([removed, kept, other], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        for (const m of [removed, kept]) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
        const pin = ui.container.querySelector<HTMLButtonElement>("[data-pin-selection]")!;
        pin.focus();
        client.lists.active = [kept, other];
        const items = await listAllMissions(getMissionClient()!, false);
        if (mode === "복귀 후 고정") client.lists.active = [removed, kept, other];
        const restored = mode === "복귀 후 고정" ? await listAllMissions(getMissionClient()!, false) : null;
        const reads = client.listCalls.length;
        act(() => {
          upsertMissionSummaries(items);
          if (restored) upsertMissionSummaries(restored);
          pin.click();
        });
        expect(locks.requests).toHaveLength(0);
        expect(localStorage.getItem(key)).toBe(before);
        expect(document.activeElement).toBe(pin);
        expect(document.getElementById(pin.getAttribute("aria-describedby")!)?.textContent)
          .toContain(t("missions.fleet.selectionNotSaved"));
        expect(ui.container.querySelector('[data-card-id][aria-pressed=true]')?.getAttribute("data-card-id")).toBe(kept.id);
        click(pin);
        expect(locks.requests).toHaveLength(1);
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([unpin ? removed.id : kept.id]);
        expect(client.listCalls).toHaveLength(reads);
        expect(client.controlCalls).toHaveLength(0);
      } finally { locks.restore(); ui.unmount(); }
    });

    it("대상 미리보기는 실행 없이 같은 제목의 작업을 구분하고 상태와 고정 변경을 반영한다", async () => {
      const running = fakeMission({ title: "Deploy", repository_path: "/api" });
      const paused = fakeMission({ title: "Deploy", repository_path: "/web", state: "paused" });
      const done = fakeMission({ title: "Docs", state: "completed" });
      localStorage.setItem(key, JSON.stringify([running.id, done.id]));
      const client = installListClient([running, paused, done], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const row = (m: Mission) => ui.container.querySelector<HTMLElement>(`[data-preview-id="${m.id}"]`)!;
      const actions = (m: Mission) => [...row(m).querySelectorAll("[data-preview-action]")].map(label => label.textContent);
      try {
        await flushAsync();
        const reads = client.listCalls.length;
        click(ui.container.querySelector(".fleet-selection button"));
        const preview = ui.container.querySelector<HTMLButtonElement>("[data-preview-targets]")!;
        expect(preview.disabled).toBe(true);
        click(ui.container.querySelector("[data-select-shown]"));
        expect(preview.disabled).toBe(false);
        expect(preview.getAttribute("aria-expanded")).toBe("false");
        click(preview);
        const panel = document.getElementById(preview.getAttribute("aria-controls")!)!;
        expect(panel.getAttribute("aria-labelledby")).toBe(preview.id);
        expect(panel.querySelectorAll("li")).toHaveLength(3);
        expect(panel.querySelector("button")).toBeNull();
        for (const m of [running, paused]) {
          expect(row(m).textContent).toContain(m.repository_path);
          expect(row(m).textContent).toContain(m.id);
        }
        expect(actions(running)).toEqual([t("missions.control.pause")]);
        expect(actions(paused)).toEqual([t("missions.control.resume"), t("missions.fleet.pin")]);
        expect(row(done).textContent).toContain(t("missions.fleet.noBatchAction"));
        const find = ui.container.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const live = ui.container.querySelector(".fleet-preview-find [aria-live]")!;
        setValue(find, "/api");
        expect(live.textContent).toContain(`Deploy · ${t("missions.control.pause")} · /api`);
        act(() => upsertMissionSummaries([{ ...running, revision: "6", state: "paused" }]));
        expect(actions(running)).toEqual([t("missions.control.resume")]);
        expect(live.textContent).toContain(`Deploy · ${t("missions.control.resume")} · /api`);
        setValue(find, "Docs");
        expect(live.textContent).toContain(t("missions.fleet.noBatchAction"));
        const all = JSON.stringify([running.id, paused.id, done.id]);
        localStorage.setItem(key, all);
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(actions(paused)).toEqual([t("missions.control.resume"), t("missions.fleet.unpin")]);
        expect(actions(done)).toEqual([t("missions.fleet.unpin")]);
        expect(live.textContent).toContain(`Docs · ${t("missions.fleet.unpin")}`);
        setValue(find, "/web");
        expect(live.textContent).toContain(actions(paused).join(" · "));
        click(preview);
        expect(panel.isConnected).toBe(false);
        expect(preview.hasAttribute("aria-controls")).toBe(false);
        expect(client.controlCalls).toHaveLength(0);
        expect(client.listCalls).toHaveLength(reads);
        expect(localStorage.getItem(key)).toBe(all);
      } finally { ui.unmount(); }
    });

    it("미리보기 찾기는 일치 작업만 순환하고 검색 조건과 일괄 실행 대상을 유지한다", async () => {
      const api = fakeMission({ title: "Deploy API", repository_path: "/작업/API".normalize("NFD") });
      const web = fakeMission({ title: "Deploy Web", repository_path: "/web" });
      const docs = fakeMission({ title: "Review", state: "paused" });
      const client = installListClient([api, web, docs], [], { missionProgress: async () => ({ items: [] }) });
      const close = vi.fn();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={close} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        const preview = ui.container.querySelector<HTMLButtonElement>("[data-preview-targets]")!;
        click(preview);
        const find = ui.container.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const panel = document.getElementById(find.getAttribute("aria-controls")!)!;
        const current = () => panel.querySelector<HTMLElement>("[aria-current=true]")?.dataset.previewId;
        const live = ui.container.querySelector(".fleet-preview-find [aria-live]")!;
        const [previous, next] = ui.container.querySelectorAll<HTMLButtonElement>(".fleet-preview-find button");
        const [first, second] = [...panel.querySelectorAll<HTMLElement>("[data-preview-id]")]
          .filter(row => row.dataset.previewId !== docs.id);
        const calls = client.listCalls.length;
        act(() => find.focus());
        setValue(find, " DEPLOY ");
        expect(current()).toBe(first.dataset.previewId);
        expect([...panel.querySelectorAll("[data-preview-match]")]).toEqual([first, second]);
        expect(live.textContent).toContain("1 / 2");
        pressKey(find, "Enter", { isComposing: true });
        expect(current()).toBe(first.dataset.previewId);
        pressKey(find, "Enter");
        expect(current()).toBe(second.dataset.previewId);
        pressKey(find, "Enter");
        expect(current()).toBe(first.dataset.previewId);
        pressKey(find, "Enter", { shiftKey: true });
        expect(current()).toBe(second.dataset.previewId);
        click(next);
        expect(current()).toBe(first.dataset.previewId);
        click(previous);
        expect(current()).toBe(second.dataset.previewId);
        setValue(find, "작업/api");
        expect(current()).toBe(api.id);
        expect(next.getAttribute("aria-disabled")).toBe("true");
        setValue(find, docs.id.toUpperCase());
        expect(current()).toBe(docs.id);
        setValue(find, "not-in-preview");
        expect(current()).toBeUndefined();
        expect(panel.querySelector("[data-preview-match]")).toBeNull();
        expect(live.textContent).toBe(t("missions.fleet.noTargetMatch"));
        expect(panel.querySelectorAll("li")).toHaveLength(3);
        expect(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!.value).toBe("");
        expect(ui.container.querySelectorAll("[data-control-target=pause]")).toHaveLength(2);
        expect(ui.container.querySelectorAll("[data-control-target=resume]")).toHaveLength(1);
        expect(client.listCalls).toHaveLength(calls);
        expect(client.controlCalls).toHaveLength(0);
        act(() => find.focus());
        pressKey(find, "Escape");
        expect(find.value).toBe("");
        expect(document.activeElement).toBe(find);
        pressKey(find, "Escape");
        expect(document.activeElement).toBe(preview);
        expect(panel.isConnected).toBe(false);
        expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(3);
        expect(close).not.toHaveBeenCalled();
      } finally { ui.unmount(); }
    });

    it("미리보기에서 동작과 검색어를 함께 찾아도 선택과 일괄 제어 대상은 유지한다", async () => {
      const api = fakeMission({ title: "Deploy API" });
      const web = fakeMission({ title: "Deploy Web" });
      const docs = fakeMission({ title: "Deploy Docs", state: "paused" });
      const client = installListClient([api, web, docs], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-preview-targets]"));
        const scope = ui.container.querySelector<HTMLSelectElement>(".fleet-preview-scope select")!;
        const find = ui.container.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const panel = document.getElementById(scope.getAttribute("aria-controls")!)!;
        const current = () => panel.querySelector<HTMLElement>("[aria-current=true]")?.dataset.previewId;
        const live = ui.container.querySelector(".fleet-preview-find [aria-live]")!;
        const reads = client.listCalls.length;
        expect(scope.value).toBe("all");
        expect(scope.querySelector('[value="pause"]')?.textContent).toBe(t("missions.control.pause") + " · 2");
        expect(scope.querySelector('[value="pin"]')?.textContent).toBe(t("missions.fleet.pin") + " · 3");
        setValue(scope, "pause");
        const first = current();
        expect([api.id, web.id]).toContain(first);
        act(() => find.focus());
        pressKey(find, "Enter");
        expect(current()).toBe(first === api.id ? web.id : api.id);
        setValue(find, "Deploy Docs");
        expect(live.textContent).toBe(t("missions.fleet.noTargetMatch"));
        setValue(scope, "resume");
        expect(current()).toBe(docs.id);
        expect(live.textContent).toContain("1 / 1");
        pressKey(find, "Escape");
        expect(find.value).toBe("");
        expect(scope.value).toBe("resume");
        dispatch(find, new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, repeat: true }));
        expect(scope.value).toBe("resume");
        pressKey(find, "Escape");
        expect(scope.value).toBe("all");
        expect(current()).toBeUndefined();
        expect(document.activeElement).toBe(find);
        expect(panel.querySelectorAll("li")).toHaveLength(3);
        expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(3);
        expect(ui.container.querySelectorAll("[data-control-target=pause]")).toHaveLength(2);
        expect(ui.container.querySelectorAll("[data-control-target=resume]")).toHaveLength(1);
        expect(client.listCalls).toHaveLength(reads);
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    });

    it("미리보기에서 선택한 동작이 사라지면 반대 동작으로 바꾸지 않고 0건으로 유지한다", async () => {
      const done = fakeMission({ title: "Docs", state: "completed" });
      const api = fakeMission({ title: "API" });
      localStorage.setItem(key, JSON.stringify([done.id]));
      const client = installListClient([done, api], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-preview-targets]"));
        const scope = ui.container.querySelector<HTMLSelectElement>(".fleet-preview-scope select")!;
        const current = () => ui.container.querySelector<HTMLElement>("[data-preview-id][aria-current=true]")?.dataset.previewId;
        setValue(scope, "none");
        expect(current()).toBe(done.id);
        setValue(scope, "pin");
        expect(current()).toBe(api.id);
        localStorage.setItem(key, JSON.stringify([done.id, api.id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(scope.value).toBe("pin");
        expect(scope.selectedOptions[0].textContent).toBe(t("missions.fleet.pin") + " · 0");
        expect(current()).toBeUndefined();
        expect(ui.container.querySelector(".fleet-preview-find [aria-live]")?.textContent).toBe(t("missions.fleet.noTargetMatch"));
        setValue(scope, "unpin");
        expect(scope.selectedOptions[0].textContent).toBe(t("missions.fleet.unpin") + " · 2");
        setValue(scope, "pause");
        expect(current()).toBe(api.id);
        act(() => upsertMissionSummaries([{ ...api, state: "paused", revision: "6" }]));
        expect(scope.value).toBe("pause");
        expect(current()).toBeUndefined();
        setValue(scope, "resume");
        expect(current()).toBe(api.id);
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    });

    it("미리보기 찾기는 고정 순서가 바뀌어도 같은 작업을 따라가고 결과에서 빠지면 남은 작업으로 이동한다", async () => {
      const a = fakeMission({ title: "Build A" }), b = fakeMission({ title: "Build B" });
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-preview-targets]"));
        const find = ui.container.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const panel = ui.container.querySelector<HTMLElement>(".fleet-target-preview")!;
        const [first, second] = panel.querySelectorAll<HTMLElement>("[data-preview-id]");
        const target = first.dataset.previewId === a.id ? a : b;
        const grid = ui.container.querySelector<HTMLElement>(".fleet-cards")!;
        grid.scrollTop = 42;
        panel.getBoundingClientRect = () => ({ top: 100, bottom: 200 } as DOMRect);
        first.getBoundingClientRect = () => ({ top: 190, bottom: 240 } as DOMRect);
        act(() => find.focus());
        setValue(find, "build");
        expect(panel.scrollTop).toBe(40);
        expect(grid.scrollTop).toBe(42);
        localStorage.setItem(key, JSON.stringify([second.dataset.previewId]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(panel.firstElementChild).toBe(second);
        expect(panel.querySelector("[aria-current=true]")).toBe(first);
        expect(ui.container.querySelector(".fleet-preview-find [aria-live]")?.textContent).toContain("2 / 2");
        act(() => upsertMissionSummaries([{ ...target, revision: "6", title: "Review" }]));
        expect(panel.querySelector("[aria-current=true]")).toBe(second);
        expect(panel.querySelectorAll("li")).toHaveLength(2);
        expect(document.activeElement).toBe(find);
      } finally { ui.unmount(); }
    });

    it("고정 순서가 바뀐 뒤 현재 작업이 동작 조건에서 빠지면 같은 결과 순번이나 마지막 결과에서 이어간다", async () => {
      const missions = ["a", "b", "c", "d", "e"].map(id =>
        fakeMission({ id, title: id === "b" ? "Review" : "Build " + id }));
      const client = installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-preview-targets]"));
        const find = ui.container.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const panel = ui.container.querySelector<HTMLElement>(".fleet-target-preview")!;
        const live = ui.container.querySelector(".fleet-preview-find [aria-live]")!;
        const check = (ids: string[], index: number) => {
          const matches = [...panel.querySelectorAll<HTMLElement>("[data-preview-match]")];
          expect(matches.map(row => row.dataset.previewId)).toEqual(ids);
          expect(panel.querySelector("[aria-current=true]")).toBe(matches[index]);
          expect(live.textContent).toContain(`${index + 1} / ${ids.length}`);
          expect(document.activeElement).toBe(find);
        };
        setValue(ui.container.querySelector<HTMLSelectElement>(".fleet-preview-scope select")!, "pause");
        act(() => find.focus());
        setValue(find, "build");
        pressKey(find, "Enter");
        check(["a", "c", "d", "e"], 1);
        localStorage.setItem(key, JSON.stringify(["e"]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        check(["e", "a", "c", "d"], 2);
        act(() => upsertMissionSummaries([{ ...missions[2], state: "paused", revision: "6" }]));
        check(["e", "a", "d"], 2);
        act(() => upsertMissionSummaries([{ ...missions[3], state: "paused", revision: "6" }]));
        check(["e", "a"], 1);
        act(() => upsertMissionSummaries([{ ...missions[2], revision: "7" }]));
        check(["e", "a", "c"], 1);
        pressKey(find, "Enter");
        check(["e", "a", "c"], 2);
        expect(panel.querySelectorAll("li")).toHaveLength(5);
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    });

    it.each([0, 1])("미리보기 결과가 %i건으로 줄면 이동 버튼에서 찾기로 돌아가고 Tab으로 목록을 읽는다", async remaining => {
      const missions = ["Build A", "Build B"].map(title => fakeMission({ title }));
      installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
        click(dialog.querySelector(".fleet-selection button"));
        click(dialog.querySelector("[data-select-shown]"));
        click(dialog.querySelector("[data-preview-targets]"));
        const find = dialog.querySelector<HTMLInputElement>(".fleet-preview-find input")!;
        const panel = dialog.querySelector<HTMLElement>(".fleet-target-preview")!;
        const arrow = dialog.querySelectorAll<HTMLButtonElement>(".fleet-preview-find button")[remaining];
        setValue(find, "Build");
        act(() => arrow.focus());
        expect(document.activeElement).toBe(arrow);
        const changed = missions.slice(remaining).map(m => ({ ...m, title: "Review", revision: "6" }));
        act(() => upsertMissionSummaries(changed));
        expect(arrow.tabIndex).toBe(-1);
        expect(document.activeElement).toBe(find);
        expect(find.value).toBe("Build");
        const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
        dispatch(arrow, down);
        expect(down.defaultPrevented).toBe(true);
        keepTabInModal(new KeyboardEvent("keydown", { key: "Tab" }), dialog, null, true);
        expect(document.activeElement).toBe(panel);

        // 사용자가 이미 목록을 읽고 있다면 같은 갱신에도 초점을 옮기지 않는다.
        act(() => upsertMissionSummaries(missions.map(m => ({ ...m, revision: "7" }))));
        expect(arrow.tabIndex).toBe(0);
        act(() => upsertMissionSummaries(changed.map(m => ({ ...m, revision: "8" }))));
        expect(document.activeElement).toBe(panel);
      } finally { ui.unmount(); }
    });

    it("미리보기에서 Esc를 누르면 선택을 보존하고 검색으로 제외된 대상은 다시 표시하지 않는다", async () => {
      const a = fakeMission({ title: "Frontend" }), b = fakeMission({ title: "Backend" });
      const client = installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      const close = vi.fn();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={close} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        const preview = ui.container.querySelector<HTMLButtonElement>("[data-preview-targets]")!;
        click(preview);
        const panel = ui.container.querySelector<HTMLElement>(".fleet-target-preview")!;
        act(() => panel.focus());
        pressKey(panel, "Escape");
        expect(document.activeElement).toBe(preview);
        expect(preview.getAttribute("aria-expanded")).toBe("false");
        expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        click(preview);
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        act(() => search.focus());
        setValue(search, a.title);
        pressKey(search, "Escape");
        expect(search.value).toBe("");
        expect([...ui.container.querySelectorAll("[data-preview-id]")].map(row => row.getAttribute("data-preview-id")))
          .toEqual([a.id]);
        pressKey(search, "Escape");
        expect(document.activeElement).toBe(search);
        expect(ui.container.querySelector(".fleet-target-preview")).toBeNull();
        expect(ui.container.querySelector("[data-card-id][aria-pressed=true]")?.getAttribute("data-card-id")).toBe(a.id);
        pressKey(search, "Escape");
        expect(ui.container.querySelector("[data-preview-targets]")).toBeNull();
        expect(close).not.toHaveBeenCalled();
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    });

    it("일괄 고정을 누른 사이 다른 창에서 남은 한 건이 바뀌면 선택을 유지하고 다시 누를 때만 저장한다", async () => {
      const first = fakeMission({ title: "Deploy", repository_path: "/api" });
      const second = fakeMission({ title: "Deploy", repository_path: "/web" });
      localStorage.setItem(key, JSON.stringify([first.id]));
      installListClient([first, second], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        const pin = ui.container.querySelector<HTMLButtonElement>("[data-pin-selection]")!;
        const descriptions = () => pin.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent);
        const targets = () => [...ui.container.querySelectorAll("[data-pin-target]")].map(card => card.getAttribute("data-card-id"));
        expect(targets()).toEqual([second.id]);
        expect(pin.title).toBe([second.title, second.repository_path, second.id].join(" · "));
        expect(descriptions()).toEqual([pin.title]);
        act(() => pin.focus());
        const release = holdFleetButton(pin, "Space");
        localStorage.setItem(key, JSON.stringify([second.id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(pin.textContent).toBe(t("missions.fleet.pinRemaining", { count: 1 }));
        release();
        expect(locks.requests).toHaveLength(0);
        expect(document.activeElement).toBe(pin);
        expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        expect(targets()).toEqual([first.id]);
        expect(pin.title).toBe([first.title, first.repository_path, first.id].join(" · "));
        const warning = ui.container.querySelector(".fleet-selection [role=status]")!.textContent;
        expect(warning).toContain(t("missions.fleet.selectionNotSaved"));
        expect(descriptions()).toEqual([warning, pin.title]);
        const pause = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
        expect(pause.getAttribute("aria-description")).toBe([warning, pause.title].join(" · "));
        click(pin);
        expect(locks.requests).toHaveLength(1);
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([second.id, first.id]);
      } finally { locks.restore(); ui.unmount(); }
    });

    it("일부만 고정된 선택을 저장하는 동안 다른 창에서 해제한 고정을 되살리지 않는다", async () => {
      const pinned = fakeMission(), added = fakeMission(), other = fakeMission();
      localStorage.setItem(key, JSON.stringify([pinned.id]));
      installListClient([pinned, added, other], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        for (const m of [pinned, added]) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
        const pin = ui.container.querySelector("[data-pin-selection]")!;
        expect(pin.textContent).toBe(t("missions.fleet.pinRemaining", { count: 1 }));
        click(pin);
        expect(locks.requests).toHaveLength(1);
        localStorage.setItem(key, JSON.stringify([other.id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(ui.container.querySelector("[data-testid=fleet-pinned-only] .mission-list-count")?.textContent).toBe("2");
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([other.id, added.id]);
      } finally { locks.restore(); ui.unmount(); }
    });

    it("다른 창의 고정 변경으로 일괄 버튼의 동작이 반대로 바뀌면 선택 카드로 초점을 돌린다", async () => {
      const a = fakeMission(), b = fakeMission();
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const pin = () => ui.container.querySelector<HTMLButtonElement>("[data-pin-selection]")!;
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        const card = ui.container.querySelector(`[data-card-id="${a.id}"]`)!;
        click(card);
        for (const pinned of [true, false]) {
          act(() => pin().focus());
          expect(document.activeElement).toBe(pin());
          localStorage.setItem(key, JSON.stringify(pinned ? [a.id] : []));
          act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
          expect(pin().textContent).toBe(t(pinned ? "missions.fleet.unpinSelected" : "missions.fleet.pinSelected"));
          expect(pin().hasAttribute("aria-describedby")).toBe(false);
          expect(ui.container.querySelectorAll("[data-pin-target]")).toHaveLength(1);
          expect(card.hasAttribute("data-pin-target")).toBe(true);
          expect(document.activeElement).toBe(card);
          expect(card.getAttribute("aria-pressed")).toBe("true");
        }
      } finally { ui.unmount(); }
    });

    it("두 화면이 같은 잠금을 기다리는 동안 마지막 선택을 표시하고 잠금을 얻은 순서대로 최신 목록에 합친다", async () => {
      const [a, b, c, d] = Array.from({ length: 4 }, () => fakeMission());
      installListClient([a, b, c, d], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const first = renderUi(<MissionList onClose={vi.fn()} />);
      const second = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      const count = (container: HTMLElement) => container.querySelector("[data-testid=fleet-pinned-only] .mission-list-count")?.textContent;
      try {
        await flushAsync();
        toggleCardPin(first.container, a);
        expect(count(first.container)).toBe("1");
        toggleCardPin(second.container, b);
        toggleCardPin(first.container, a);
        expect(count(first.container)).toBeUndefined();
        toggleCardPin(first.container, c);
        expect(locks.requests.map(request => request.name)).toEqual([key, key]);
        expect(localStorage.getItem(key)).toBeNull();
        localStorage.setItem(key, JSON.stringify([d.id]));
        await act(async () => { locks.requests[0].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([d.id, c.id]);
        expect(count(second.container)).toBe("3");
        await act(async () => { locks.requests[1].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([d.id, c.id, b.id]);
        expect(count(first.container)).toBe("3");
        expect(first.container.textContent).not.toContain(t("missions.fleet.savingPins"));
      } finally { locks.restore(); first.unmount(); second.unmount(); }
    });

    it.each([false, true])("잠금 거절 후 한 번만 재시도하고 완료 시 사용자가 옮긴 초점을 보존한다 (이동 %s)", async moved => {
      const a = fakeMission(), b = fakeMission();
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      try {
        await flushAsync();
        toggleCardPin(ui.container, a);
        await act(async () => { locks.requests[0].deny(); });
        expect(localStorage.getItem(key)).toBeNull();
        expect(ui.container.textContent).toContain(t("missions.fleet.temporary"));
        const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-retry-pins]")!;
        click(retry);
        expect(retry.getAttribute("aria-disabled")).toBe("true");
        click(retry);
        expect(locks.requests).toHaveLength(2);
        const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        if (moved) act(() => sort.focus());
        localStorage.setItem(key, JSON.stringify([b.id]));
        await act(async () => { locks.requests[1].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([b.id, a.id]);
        expect(retry.isConnected).toBe(false);
        expect(document.activeElement).toBe(moved ? sort : ui.container.querySelector("[data-testid=fleet-pinned-only]"));
      } finally { locks.restore(); ui.unmount(); }
    });

    it("다른 창의 알림이 늦어도 개별 고정과 일괄 해제는 조작한 작업에만 적용한다", async () => {
      const [a, b, c, d] = Array.from({ length: 4 }, () => fakeMission());
      localStorage.setItem(key, JSON.stringify([a.id]));
      const client = installListClient([a, b, c, d], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`);
      try {
        await flushAsync();
        click(card(b));
        localStorage.setItem(key, JSON.stringify([c.id]));
        click(ui.container.querySelector("[data-pin]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([c.id, b.id]);
        pressKey(ui.container.querySelector(".fleet-inspector")!, "Escape");
        click(ui.container.querySelector(".fleet-selection button"));
        click(card(b));
        click(card(c));
        localStorage.setItem(key, JSON.stringify([b.id, d.id]));
        click(ui.container.querySelector("[data-pin-selection]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([d.id]);
        expect(client.controlCalls).toHaveLength(0);
      } finally { ui.unmount(); }
    });

    it("같은 창의 관제 화면끼리 고정을 공유하고 수신한 변경을 다시 저장하지 않는다", async () => {
      const a = fakeMission(), b = fakeMission();
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const first = renderUi(<MissionList onClose={vi.fn()} />);
      const second = renderUi(<MissionList onClose={vi.fn()} />);
      const write = vi.spyOn(localStorage, "setItem");
      try {
        await flushAsync();
        click(first.container.querySelector(".fleet-selection button"));
        click(first.container.querySelector(`[data-card-id="${b.id}"]`));
        click(first.container.querySelector("[data-pin-selection]"));
        expect(second.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(b.id);
        expect(second.container.querySelector("[data-testid=fleet-pinned-only] .mission-list-count")?.textContent).toBe("1");
        expect(write.mock.calls.filter(([k]) => k === key)).toHaveLength(1);
      } finally { write.mockRestore(); first.unmount(); second.unmount(); }
    });

    it("고정 전용 화면에서 다른 창의 고정·해제와 전체 삭제를 반영하고 구독을 정리한다", async () => {
      const a = fakeMission(), b = fakeMission();
      localStorage.setItem(key, JSON.stringify([a.id]));
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      const notify = (changedKey: string | null) => act(() => {
        window.dispatchEvent(new StorageEvent("storage", { key: changedKey }));
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const read = vi.spyOn(localStorage, "getItem");
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
        const card = () => ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id");
        expect(card()).toBe(a.id);
        localStorage.setItem(key, JSON.stringify([b.id]));
        notify(key + ".other");
        expect(card()).toBe(a.id);
        notify(key);
        expect(card()).toBe(b.id);
        localStorage.removeItem(key);
        notify(null);
        expect(card()).toBeUndefined();
        expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.fleet.noPins"));
        ui.rerender(<div />);
        read.mockClear();
        notify(key);
        expect(read).not.toHaveBeenCalledWith(key);
      } finally { read.mockRestore(); ui.unmount(); }
    });

    it.each(["cards", "spaces"] as const)("%s에서 다른 창이 고정한 오류 작업이 바뀌면 재확인 버튼이 사라질 때 최신 대상에 초점을 둔다", async view => {
      const healthy = fakeMission({ title: "Build" });
      const first = fakeMission({ title: "Test" });
      const next = fakeMission({ title: "Deploy" });
      localStorage.setItem(key, JSON.stringify([healthy.id, first.id]));
      const missionProgress = vi.fn().mockResolvedValue({ items: [{
        mission_id: healthy.id, revision: healthy.revision, done: 1, total: 3, running: 1,
        automatic_wait: 0, current_task: null, running_binding_ids: [],
      }] });
      installListClient([healthy, first, next], [], { missionProgress });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      const attr = view === "spaces" ? "data-space-id" : "data-card-id";
      const item = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[${attr}="${m.id}"]`)!;
      const failed = () => [...ui.container.querySelectorAll("[data-progress-unavailable]")].map(el => el.getAttribute(attr));
      try {
        await tick(0);
        await tick(150);
        if (view === "spaces") {
          click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.spaces"))!);
          await act(async () => { await vi.dynamicImportSettled(); });
        }
        click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
        expect(failed()).toEqual([first.id]);
        act(() => item(healthy).focus());
        const retry = ui.container.querySelector<HTMLButtonElement>(".fleet-progress-notice button")!;
        act(() => retry.focus());

        localStorage.setItem(key, JSON.stringify([healthy.id, next.id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(failed()).toEqual([next.id]);
        expect(document.activeElement).toBe(retry);
        expect(item(healthy).tabIndex).toBe(0);
        expect(missionProgress).toHaveBeenCalledTimes(1);

        act(() => upsertMissionSummaries([{ ...next, revision: "6" }]));
        expect(ui.container.querySelector(".fleet-progress-notice button")).toBeNull();
        expect(document.activeElement).toBe(item(next));
      } finally { ui.unmount(); vi.useRealTimers(); }
    });

    it("다른 창에서 마지막 고정을 해제해 필터가 사라지면 그 버튼에 있던 초점만 검색창으로 돌린다", async () => {
      const a = fakeMission(), b = fakeMission();
      localStorage.setItem(key, JSON.stringify([a.id]));
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const notify = () => act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      try {
        await flushAsync();
        const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]")!;
        act(() => filter.focus());
        localStorage.removeItem(key);
        notify();
        expect(filter.isConnected).toBe(false);
        expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
        const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        act(() => sort.focus());
        localStorage.setItem(key, JSON.stringify([b.id]));
        notify();
        localStorage.removeItem(key);
        notify();
        expect(document.activeElement).toBe(sort);
      } finally { ui.unmount(); }
    });

    it("고정 저장이 끝나도 표시한 대상이 그대로면 목록을 재사용하고 같은 수의 다른 고정은 반영한다", async () => {
      let state!: ReturnType<typeof useFleetPins>;
      function Probe() {
        state = useFleetPins(loadedProjectId(), true);
        return null;
      }
      const ui = renderUi(<Probe />);
      const locks = holdPinWrites();
      try {
        act(() => state.savePins(["a"], true));
        const preview = state.pins;
        expect(preview.has("a")).toBe(true);
        await act(async () => { locks.requests[0].grant(); });
        expect(state.saving).toBe(false);
        expect(state.pins).toBe(preview);
        localStorage.setItem(key, JSON.stringify(["b"]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect([...state.pins]).toEqual(["b"]);
      } finally { locks.restore(); ui.unmount(); }
    });

    it("일괄 고정 실패 후 다른 창에서 고정했다가 해제한 작업은 재시도에 포함하지 않는다", async () => {
      const a = fakeMission(), b = fakeMission();
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const locks = holdPinWrites();
      const remote = (ids: string[]) => {
        localStorage.setItem(key, JSON.stringify(ids));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      };
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-pin-selection]"));
        await act(async () => { locks.requests[0].deny(); });
        const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-retry-pins]")!;
        act(() => retry.focus());
        remote([a.id]);
        remote([]);
        expect(document.activeElement).toBe(retry);
        expect(ui.container.querySelector("[data-testid=fleet-pinned-only] .mission-list-count")?.textContent).toBe("1");
        expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(b.id);
        click(retry);
        await act(async () => { locks.requests[1].grant(); });
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([b.id]);
        expect(retry.isConnected).toBe(false);
      } finally { locks.restore(); ui.unmount(); }
    });

    it.each(["실패 후", "잠금 승인 전", "잠금 거절 전"] as const)(
      "다른 창이 %s 같은 고정을 해제하면 다시 쓰지 않고 임시 저장 안내를 지운다", async timing => {
        const a = fakeMission(), b = fakeMission();
        localStorage.setItem(key, JSON.stringify([a.id]));
        installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
        openMissionFleet();
        const ui = renderUi(<MissionList onClose={vi.fn()} />);
        const locks = holdPinWrites();
        const write = vi.spyOn(localStorage, "setItem");
        try {
          await flushAsync();
          toggleCardPin(ui.container, a);
          if (timing === "실패 후") {
            await act(async () => { locks.requests[0].deny(); });
            const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-retry-pins]")!;
            act(() => retry.focus());
          }
          localStorage.removeItem(key);
          act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
          if (timing === "실패 후") {
            expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
          } else {
            expect(ui.container.textContent).toContain(t("missions.fleet.savingPins"));
            await act(async () => {
              if (timing === "잠금 승인 전") locks.requests[0].grant();
              else locks.requests[0].deny();
            });
          }
          expect(ui.container.querySelector("[data-testid=fleet-retry-pins]")).toBeNull();
          expect(ui.container.textContent).not.toContain(t("missions.fleet.temporary"));
          expect(ui.container.textContent).not.toContain(t("missions.fleet.savingPins"));
          expect(write.mock.calls.filter(([k]) => k === key)).toHaveLength(0);
          expect(localStorage.getItem(key)).toBeNull();
          expect(locks.requests).toHaveLength(1);
        } finally { write.mockRestore(); locks.restore(); ui.unmount(); }
      },
    );

    it("저장이 실패한 해제는 이 창에 남고 재시도 시 다른 창에서 추가한 고정을 보존한다", async () => {
      const a = fakeMission(), b = fakeMission(), c = fakeMission();
      localStorage.setItem(key, JSON.stringify([a.id, b.id]));
      installListClient([a, b, c], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const write = vi.spyOn(localStorage, "setItem");
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector(`[data-card-id="${a.id}"]`));
        write.mockImplementationOnce(() => { throw new Error("Storage full"); });
        click(ui.container.querySelector("[data-pin-selection]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([a.id, b.id]);
        expect(ui.container.textContent).toContain(t("missions.fleet.temporary"));
        localStorage.setItem(key, JSON.stringify([a.id, c.id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(1);
        expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(c.id);
        click(ui.container.querySelector("[data-testid=fleet-retry-pins]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([c.id]);
        expect(ui.container.querySelector("[data-testid=fleet-retry-pins]")).toBeNull();
        expect(document.activeElement).toBe(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
      } finally { write.mockRestore(); ui.unmount(); }
    });

    it.each([true, false])("고정 전용 화면에서 읽기 실패를 빈 목록과 구분하고 쓰기 없이 다시 읽는다 (고정 있음 %s)", async pinned => {
      const target = fakeMission({ title: "Deploy" });
      localStorage.setItem(key, JSON.stringify(pinned ? [target.id] : []));
      installListClient([target, fakeMission()], [], { missionProgress: async () => ({ items: [] }) });
      const tab = useWorkbenchStore.getState().openMissionTab(target.id, target.title)!;
      rememberMissionList(tab, {
        query: "", filter: "all", sort: "updated", source: null, fleetPage: 0,
        fleetView: { view: "cards", manage: false, moreFilters: false, pinnedOnly: true },
      });
      openMissionFleet();
      const getItem = localStorage.getItem.bind(localStorage);
      let blocked = true;
      const read = vi.spyOn(localStorage, "getItem").mockImplementation(name => {
        if (blocked && name === key) throw new Error("Storage unavailable");
        return getItem(name);
      });
      const write = vi.spyOn(localStorage, "setItem");
      const locks = holdPinWrites();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]")!;
        const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-retry-pins]")!;
        const status = ui.container.querySelector("#mission-list-status")!;
        const warningId = retry.getAttribute("aria-describedby")!;
        expect(document.getElementById(warningId)?.textContent).toBe(t("missions.fleet.pinsReadFailed"));
        expect(search.getAttribute("aria-describedby")?.split(" ")).toContain(warningId);
        expect(filter.getAttribute("aria-describedby")).toBe(warningId);
        expect(filter.hasAttribute("aria-description")).toBe(false);
        expect(ui.container.querySelector(".fleet-metrics .mission-list-count")).toBeNull();
        expect(status.textContent).not.toContain(t("missions.fleet.noPins"));
        expect(status.textContent).toContain(t("missions.fleet.pinsRetryHint"));
        expect(retry.textContent).toBe(t("missions.fleet.reloadPins"));
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(retry);
        const reset = ui.container.querySelector<HTMLButtonElement>(".mission-list-reset")!;
        pressKey(retry, "ArrowDown");
        expect(document.activeElement).toBe(reset);
        pressKey(reset, "ArrowUp");
        expect(document.activeElement).toBe(retry);
        click(retry);
        expect(document.activeElement).toBe(retry);
        blocked = false;
        click(retry);
        expect(retry.isConnected).toBe(false);
        expect(document.activeElement).toBe(filter);
        expect(filter.getAttribute("aria-pressed")).toBe("true");
        expect(filter.getAttribute("aria-description")).toBe(t("missions.list.resultCount", { count: pinned ? 1 : 0 }));
        expect(document.getElementById(warningId)).toBeNull();
        expect(search.getAttribute("aria-describedby")?.split(" ") ?? []).not.toContain(warningId);
        if (pinned) expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(target.id);
        else expect(status.textContent).toContain(t("missions.fleet.noPins"));
        expect(locks.requests).toHaveLength(0);
        expect(write.mock.calls.filter(([name]) => name === key)).toHaveLength(0);
      } finally { ui.unmount(); locks.restore(); write.mockRestore(); read.mockRestore(); }
    });

    it("다른 창의 고정을 읽지 못하면 마지막 목록을 유지하고 복구돼도 사용자가 옮긴 초점을 지킨다", async () => {
      const a = fakeMission(), b = fakeMission();
      localStorage.setItem(key, JSON.stringify([a.id]));
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const notify = () => act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
      const card = () => ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id");
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
        localStorage.setItem(key, "invalid");
        notify();
        expect(card()).toBe(a.id);
        const retry = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-retry-pins]")!;
        click(retry);
        expect(localStorage.getItem(key)).toBe("invalid");
        const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        act(() => sort.focus());
        localStorage.setItem(key, JSON.stringify([b.id]));
        notify();
        expect(card()).toBe(b.id);
        expect(retry.isConnected).toBe(false);
        expect(document.activeElement).toBe(sort);
      } finally { ui.unmount(); }
    });

    it("해석할 수 없는 고정 목록은 덮어쓰지 않고 복구 후 임시 고정만 합친다", async () => {
      const a = fakeMission(), b = fakeMission();
      const unsupported = JSON.stringify({ pins: [b.id] });
      localStorage.setItem(key, unsupported);
      installListClient([a, b], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector(`[data-card-id="${a.id}"]`));
        click(ui.container.querySelector("[data-pin-selection]"));
        expect(localStorage.getItem(key)).toBe(unsupported);
        expect(ui.container.querySelector("[data-testid=fleet-retry-pins]")?.textContent).toBe(t("missions.fleet.retryPins"));
        expect(ui.container.querySelector("[data-testid=fleet-pinned-only] .mission-list-count")?.textContent).toBe("1");
        localStorage.setItem(key, JSON.stringify([b.id]));
        click(ui.container.querySelector("[data-testid=fleet-retry-pins]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([b.id, a.id]);
      } finally { ui.unmount(); }
    });

    it("기존 고정과 새 선택을 합치고 검색·상태 집계와 페이지 제어를 고정 작업으로 한정한다", async () => {
      const running = fakeMission({ title: "UI build" });
      const paused = fakeMission({ title: "API check", state: "paused" });
      const other = fakeMission({ title: "UI test" });
      localStorage.setItem(key, JSON.stringify([running.id]));
      const client = installListClient([other, running, paused], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const card = (m: Mission) => ui.container.querySelector(`[data-card-id="${m.id}"]`);
      const count = (filter: string) => ui.container.querySelector(`[data-testid=mission-list-filter-${filter}] .mission-list-count`)?.textContent;
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(card(running));
        click(card(paused));
        click(ui.container.querySelector("[data-pin-selection]"));
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([running.id, paused.id]);
        expect(client.controlCalls).toHaveLength(0);
        click(ui.container.querySelector("[data-testid=fleet-pinned-only]"));
        expect(count("all")).toBe("2");
        expect(count("running")).toBe("1");
        expect(count("paused")).toBe("1");
        expect(card(other)).toBeNull();
        const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
        setValue(search, "UI");
        expect(count("all")).toBe("1");
        expect(card(running)).not.toBeNull();
        expect(card(other)).toBeNull();
        setValue(search, "UI test");
        expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.noMatch"));
        expect(ui.container.querySelector("[data-card-id]")).toBeNull();
        setValue(search, "");
        click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
        click(ui.container.querySelector("[data-testid=fleet-manage]"));
        expect(ui.container.querySelectorAll(".mission-fleet-grid button")).toHaveLength(1);
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
        await flushAsync();
        expect(client.controlCalls.map(c => c.mission_id)).toEqual([running.id]);
      } finally { ui.unmount(); }
    });

    it.each(["보관", "목록 제외"])("마지막 고정 작업이 %s되면 검색을 유지한 채 필터를 끌 수 있고 복귀 시 고정이 살아난다", async change => {
      const pinned = fakeMission({ title: "Build API", state: "completed", phase: "done" });
      const other = fakeMission({ title: "Build UI" });
      localStorage.setItem(key, JSON.stringify([pinned.id]));
      const client = installListClient([pinned, other], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const filter = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]");
      const refresh = () => click([...ui.container.querySelectorAll(".mission-list-header button")]
        .find(button => button.textContent === t("missions.result.refresh"))!);
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, "Build");
        click(filter());
        expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(pinned.id);
        if (change === "보관") {
          act(() => upsertMissionSummaries([{ ...pinned, revision: "6", archived_at: "2026-09-13T02:00:00Z" }]));
        } else {
          client.lists.active = [other];
          refresh();
          await flushAsync();
        }
        expect(filter()?.getAttribute("aria-pressed")).toBe("true");
        expect(filter()?.querySelector(".mission-list-count")?.textContent).toBe("0");
        expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.fleet.noPins"));
        act(() => filter()!.focus());
        click(filter());
        expect(filter()).toBeNull();
        expect(document.activeElement).toBe(search);
        expect(search.value).toBe("Build");
        expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(other.id);
        expect(JSON.parse(localStorage.getItem(key)!)).toEqual([pinned.id]);
        if (change === "보관") {
          act(() => upsertMissionSummaries([{ ...pinned, revision: "7" }]));
        } else {
          client.lists.active = [pinned, other];
          refresh();
          await flushAsync();
        }
        expect(filter()?.querySelector(".mission-list-count")?.textContent).toBe("1");
        expect(filter()?.getAttribute("aria-pressed")).toBe("false");
      } finally { ui.unmount(); }
    });

    it("검색에서만 제외된 고정은 유지하고 다른 창에서 같은 수의 목록 밖 고정으로 바뀌면 초점을 복원한다", async () => {
      const pinned = fakeMission({ title: "Alpha" });
      const other = fakeMission({ title: "Beta" });
      localStorage.setItem(key, JSON.stringify([pinned.id]));
      installListClient([pinned, other], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, "Beta");
        const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]")!;
        expect(filter.querySelector(".mission-list-count")?.textContent).toBe("0");
        click([...ui.container.querySelectorAll(".mission-list-header button")]
          .find(button => button.textContent === t("missions.result.refresh"))!);
        expect(filter.querySelector(".mission-list-count")).toBeNull();
        expect(filter.hasAttribute("aria-description")).toBe(false);
        await flushAsync();
        expect(filter.getAttribute("aria-description")).toBe(t("missions.list.resultCount", { count: 0 }));
        click(filter);
        expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.noMatch"));
        click(filter);
        act(() => filter.focus());
        localStorage.setItem(key, JSON.stringify([fakeMission().id]));
        act(() => { window.dispatchEvent(new StorageEvent("storage", { key })); });
        expect(filter.isConnected).toBe(false);
        expect(document.activeElement).toBe(search);
        expect(search.value).toBe("Beta");
      } finally { ui.unmount(); }
    });

    function expectPinFilterAfterUnpin(filter: Element) {
      expect(document.activeElement).toBe(filter);
      const enter = (repeat: boolean) => new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, repeat });
      const held = enter(true);
      act(() => { filter.dispatchEvent(held); });
      expect(held.defaultPrevented).toBe(true);
      expect(filter.getAttribute("aria-pressed")).toBe("true");
      const fresh = enter(false);
      act(() => { filter.dispatchEvent(fresh); });
      expect(fresh.defaultPrevented).toBe(false);
    }

    it("고정 작업만 보는 중 마지막 고정을 일괄 해제해도 전체 작업과 검색 초점을 복원할 수 있다", async () => {
      const missions = [fakeMission(), fakeMission(), fakeMission()];
      localStorage.setItem(key, JSON.stringify(missions.slice(0, 2).map(m => m.id)));
      installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pinned-only]")!;
        click(filter);
        click(ui.container.querySelector(".fleet-selection button"));
        for (const card of ui.container.querySelectorAll("[data-card-id]")) click(card);
        const unpin = ui.container.querySelector("[data-pin-selection]")!;
        expect(unpin.textContent).toBe(t("missions.fleet.unpinSelected"));
        click(unpin);
        expect(localStorage.getItem(key)).toBe("[]");
        expectPinFilterAfterUnpin(filter);
        expect(ui.container.querySelector("[data-testid=mission-list-empty]")).toBeNull();
        expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.fleet.noPins"));
        click(ui.container.querySelector(".mission-list-reset"));
        expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(3);
        expect(document.activeElement).toBe(ui.container.querySelector("[type=search]"));
      } finally { ui.unmount(); }
    });

    it("팀 관제에서 돌아와도 고정 필터와 저장소별 선택을 유지하고 개별 해제할 수 있다", async () => {
      const target = fakeMission({ title: "Deploy" });
      installListClient([target, fakeMission()], [], {
        missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
      const ui = renderUi(list);
      const filter = () => ui.container.querySelector("[data-testid=fleet-pinned-only]")!;
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-card-id="${target.id}"]`));
        click(ui.container.querySelector("[data-pin]"));
        click(filter());
        click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.repository"))!);
        click(ui.container.querySelector(".fleet-inspector-actions .primary"));
        ui.rerender(<div />);
        openMissionFleet();
        ui.rerender(list);
        await flushAsync();
        expect(filter().getAttribute("aria-pressed")).toBe("true");
        expect(ui.container.querySelectorAll("[data-map-id]")).toHaveLength(1);
        expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(target.title);
        click(ui.container.querySelector("[data-pin]"));
        expectPinFilterAfterUnpin(filter());
        expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
        click(filter());
        expect(ui.container.querySelectorAll("[data-map-id]")).toHaveLength(2);
        expect(document.activeElement).toBe(ui.container.querySelector("[type=search]"));
      } finally { ui.unmount(); }
    });
  });

  it.each([["pause", "running"], ["resume", "paused"]] as const)(
    "카드 일괄 %s에서 요청 중인 동명 작업은 건수·설명·실패 집계에서 제외한다", async (action, state) => {
      const busy = fakeMission({ title: "배포", state });
      const ready = fakeMission({ title: "배포", state });
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (mission_id === busy.id) await pending;
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      installListClient([busy, ready], [], {
        missionControl: control, missionProgress: async () => ({ items: [] }),
      });
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-mission-id="${busy.id}"] .mission-list-toggle`));
        click(ui.container.querySelector("[data-testid=toggle-fleet]"));
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector(`[data-card-id="${busy.id}"]`));
        const button = ui.container.querySelector<HTMLButtonElement>(`[data-selected-action="${action}"]`)!;
        const label = t(`missions.control.${action}`);
        expect(button.disabled).toBe(true);
        expect(button.textContent).toBe(label + " · 0");
        expect(button.hasAttribute("aria-description")).toBe(false);
        click(ui.container.querySelector(`[data-card-id="${ready.id}"]`));
        expect(button.disabled).toBe(false);
        expect(button.textContent).toBe(label + " · 1");
        expect(button.getAttribute("aria-description")).toBe([ready.title, ready.repository_path, ready.id].join(" · "));
        expect(button.title).toBe(button.getAttribute("aria-description"));
        click(button);
        const live = ui.container.querySelector('.mission-list-result-count[aria-live="polite"]')!;
        for (const m of [busy, ready]) expect(live.textContent).toContain([m.title, m.repository_path, m.id].join(" · "));
        await flushAsync();
        expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([[busy.id, action], [ready.id, action]]);
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent)
          .toBe(t("missions.fleet.controlResult", { action: label, succeeded: 1, failed: 0 }));
      } finally {
        await act(async () => finish());
        ui.unmount();
      }
    },
  );

  it.each([
    ["클라이언트 교체", 8, 1],
    ["동일 클라이언트 재등록", 8, 2],
    ["재접속", 8, 2],
    ["연결 끊김", 8, 1],
    ["클라이언트 교체", 6, 1],
  ] as const)("%s 시 카드 %i건 일괄 요청의 미전송과 실패를 구분한다", async (change, count, listReads) => {
    const missions = Array.from({ length: count }, (_, i) => fakeMission({ title: `작업 ${i}` }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let first = true;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      const fail = first;
      first = false;
      if (!fail || change !== "동일 클라이언트 재등록") await pending;
      if (fail) throw new RpcClientError("INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const missionProgress = async () => ({ items: [] });
    const original = installListClient(missions, [], { missionControl: control, missionProgress });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      for (const card of ui.container.querySelectorAll("[data-card-id]")) click(card);
      click(ui.container.querySelector("[data-selected-action=pause]"));
      expect(control).toHaveBeenCalledTimes(6);
      let current = original;
      if (change === "동일 클라이언트 재등록") {
        await flushAsync();
        expect(ui.container.textContent).toContain(t("missions.error.code.internal"));
        const client = getMissionClient();
        act(() => setMissionClient(null));
        act(() => setMissionClient(client));
      } else {
        act(() => {
          if (change === "클라이언트 교체") current = installListClient(missions, [], { missionProgress });
          else if (change === "재접속") publishTransportStatus({ connected: true, generation: 2 });
          else publishTransportStatus({ connected: false, generation: 1 });
        });
      }
      await flushAsync();
      const summary = ui.container.querySelector("[data-testid=fleet-control-result][role=status]");
      const failed = change === "동일 클라이언트 재등록" ? 1 : 0;
      expect(summary?.textContent).toBe([
        t("missions.fleet.controlUnconfirmed", {
          action: t("missions.control.pause"), count, succeeded: 0, failed, unconfirmed: 6 - failed,
        }),
        ...(count > 6 ? [t("missions.fleet.controlUnsent", { count: count - 6 })] : []),
        t("missions.fleet.controlConnectionChanged"),
      ].join(" · "));
      await act(async () => finish());
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(6);
      expect(current.controlCalls).toHaveLength(0);
      expect(current.listCalls).toHaveLength(listReads);
      expect(summary?.textContent).toBe([
        t("missions.fleet.controlResult", { action: t("missions.control.pause"), succeeded: 5, failed: 1 }),
        ...(count > 6 ? [t("missions.fleet.controlUnsent", { count: count - 6 })] : []),
        t("missions.fleet.controlConnectionChanged"),
      ].join(" · "));
      expect(ui.container.textContent).not.toContain(t("missions.error.code.internal"));
    } finally {
      await act(async () => finish());
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("두 번째 묶음에서 연결이 끊기면 건너뛴 작업과 대기열은 미전송으로, 응답 대기만 미확인으로 표시한다", async () => {
    const missions = Array.from({ length: 14 }, (_, i) => fakeMission({ title: `작업 ${i}`, state: "paused" }));
    let nextBatch!: () => void;
    let finish!: () => void;
    const first = new Promise<void>(resolve => { nextBatch = resolve; });
    const last = new Promise<void>(resolve => { finish = resolve; });
    let sent = 0;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      const position = ++sent;
      if (position === 1) await first;
      if (position === 2) throw new RpcClientError("INTERNAL", "failed");
      if (position === 11) await last;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient(missions, [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      const seventh = ui.container.querySelectorAll<HTMLElement>("[data-card-id]")[6].dataset.cardId;
      const skipped = missions.find(m => m.id === seventh)!;
      click(ui.container.querySelector("[data-selected-action=resume]"));
      expect(control).toHaveBeenCalledTimes(6);
      act(() => upsertMissionSummaries([{ ...skipped, state: "running", revision: "6" }]));
      const summary = ui.container.querySelector("[data-testid=fleet-control-result][role=status]")!;
      const action = t("missions.control.resume");
      expect(summary.textContent).toContain(t("missions.fleet.controlUnsent", { count: 1 }));
      await act(async () => nextBatch());
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(11);
      expect(control.mock.calls.some(([p]) => p.mission_id === skipped.id)).toBe(false);
      expect(summary.textContent).toBe([
        t("missions.fleet.controlProgress", { action, count: 14, processed: 11, succeeded: 9, failed: 1 }),
        t("missions.fleet.controlUnsent", { count: 1 }),
      ].join(" · "));
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      const details = [t("missions.fleet.controlUnsent", { count: 3 }), t("missions.fleet.controlConnectionChanged")];
      const outstanding = missions.find(m => m.id === control.mock.calls[10][0].mission_id)!;
      const live = ui.container.querySelector('.fleet-control-result[aria-live="polite"]')!;
      expect(live.children).toHaveLength(1);
      expect(live.textContent).toBe(`${outstanding.title} · repo · ${t("missions.control.resultUnconfirmed", { action })}`);
      expect(summary.textContent).toBe([
        t("missions.fleet.controlUnconfirmed", { action, count: 14, succeeded: 9, failed: 1, unconfirmed: 1 }), ...details,
      ].join(" · "));
      expect(summary.querySelector(".mission-fleet-progress")).toBeNull();
      await act(async () => finish());
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(11);
      expect(live.textContent).toBe("");
      expect(summary.textContent).toBe([
        t("missions.fleet.controlResult", { action, succeeded: 10, failed: 1 }), ...details,
      ].join(" · "));
    } finally {
      nextBatch();
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each(["이전 요청 먼저", "새 요청 먼저"] as const)(
    "재접속 후 이전 일괄 요청을 기다리지 않고 새 목록을 제어하며 최신 결과만 유지한다 · %s", async order => {
      const mission = fakeMission({ state: "running", revision: "5" });
      let finishOld!: () => void;
      let finishNew!: () => void;
      const old = new Promise<void>(resolve => { finishOld = resolve; });
      const fresh = new Promise<void>(resolve => { finishNew = resolve; });
      const control = vi.fn(async ({ action, mission_id }: MissionControlParams) => {
        if (action === "pause") {
          await old;
          throw new RpcClientError("INTERNAL", "old connection");
        }
        await fresh;
        return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
      });
      const fake = installListClient([mission], [], {
        missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      publishTransportStatus({ connected: true, generation: 1 });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const summary = () => ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent;
      const resume = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-resume]")!;
      const label = t("missions.control.resume");
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
        expect(control).toHaveBeenCalledTimes(1);
        fake.lists.active = [{ ...mission, state: "paused", revision: "7" }];
        act(() => publishTransportStatus({ connected: true, generation: 2 }));
        expect(ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pause]")?.disabled).toBe(true);
        await flushAsync();
        expect(resume().disabled).toBe(false);
        expect(resume().closest(".mission-list-filters")?.nextElementSibling)
          .toBe(ui.container.querySelector("[data-testid=fleet-control-result]"));
        expect(summary()).toBe([
          t("missions.fleet.controlUnconfirmed", {
            action: t("missions.control.pause"), count: 1, succeeded: 0, failed: 0, unconfirmed: 1,
          }),
          t("missions.fleet.controlConnectionChanged"),
        ].join(" · "));
        click(resume());
        expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
          action: "resume", mission_id: mission.id, expected_revision: "7",
        }));
        if (order === "이전 요청 먼저") {
          await act(async () => finishOld());
          await flushAsync();
        }
        expect(resume().disabled).toBe(true);
        expect(summary()).toBe(t("missions.fleet.controlPending", { action: label, count: 1 }));
        fake.lists.active = [{ ...mission, state: "running", revision: "8" }];
        await act(async () => finishNew());
        await flushAsync();
        const result = t("missions.fleet.controlResult", { action: label, succeeded: 1, failed: 0 });
        expect(summary()).toBe(result);
        if (order === "새 요청 먼저") {
          await act(async () => finishOld());
          await flushAsync();
        }
        expect(summary()).toBe(result);
        expect(ui.container.querySelector("[data-fleet-retry]")).toBeNull();
        expect(control).toHaveBeenCalledTimes(2);
        expect(fake.listCalls).toHaveLength(3);
      } finally {
        finishOld();
        finishNew();
        ui.unmount();
        resetTransportFeedForTests();
        resetMissionConnectionForTests();
      }
    },
  );

  it.each([
    ["현재 페이지", 4, 3, "75%"],
    ["선택한 카드", 8, 5, "62.5%"],
  ] as const)("%s 일괄 제어에서 느린 응답을 기다리는 동안 같은 묶음의 성공과 실패를 표시한다", async (scope, count, processed, width) => {
    const missions = Array.from({ length: count }, () => fakeMission());
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let sent = 0;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      const position = ++sent;
      if (position === 1) await pending;
      if (position === 2) throw new RpcClientError("INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient(missions, [], {
      missionControl: control, missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      if (scope === "현재 페이지") {
        click(ui.container.querySelector("[data-testid=fleet-manage]"));
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
      } else {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=pause]"));
      }
      await flushAsync();
      const summary = ui.container.querySelector("[data-testid=fleet-control-result][role=status]")!;
      const progress = () => summary.querySelector<HTMLElement>(".mission-fleet-progress > span");
      const action = t("missions.control.pause");
      expect(summary.textContent).toBe(t("missions.fleet.controlProgress", {
        action, count, processed, succeeded: processed - 1, failed: 1,
      }));
      expect(progress()?.style.width).toBe(width);
      expect(control).toHaveBeenCalledTimes(processed + 1);
      expect(fake.listCalls).toHaveLength(1);
      await act(async () => finish());
      await flushAsync();
      expect(summary.textContent).toBe(t("missions.fleet.controlResult", { action, succeeded: count - 1, failed: 1 }));
      expect(progress()).toBeNull();
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(missions.map(m => m.id).sort());
      expect(fake.listCalls).toHaveLength(2);
    } finally {
      finish();
      ui.unmount();
    }
  });

  it.each(["pause", "resume"] as const)("일괄 일시정지 직후 %s을 눌러도 첫 대기열과 남은 선택만 유지한다", async second => {
    const running = Array.from({ length: 8 }, (_, i) => fakeMission({ title: `Build ${i}` }));
    const paused = fakeMission({ state: "paused", title: "Deploy" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      await gate;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient([...running, paused], [], {
      missionControl: control, missionProgress: async () => ({ items: [] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=pause]")!;
      const resume = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=resume]")!;
      const summary = ui.container.querySelector("[data-testid=fleet-control-result]")!;
      const action = t("missions.control.pause");
      act(() => {
        pause.click();
        (second === "pause" ? pause : resume).click();
      });
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(6);
      expect(summary.textContent).toBe(t("missions.fleet.controlPending", { action, count: 8 }));
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(1);
      expect(ui.container.querySelector(`[data-card-id="${paused.id}"]`)?.getAttribute("aria-pressed")).toBe("true");
      expect(resume.disabled).toBe(true);
      setValue(ui.container.querySelector<HTMLInputElement>("[type=search]")!, paused.title);
      await act(async () => release());
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(8);
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(running.map(m => m.id).sort());
      expect(control.mock.calls.every(([p]) => p.action === "pause")).toBe(true);
      expect(fake.listCalls).toHaveLength(2);
      expect(summary.textContent).toBe(t("missions.fleet.controlResult", { action, succeeded: 8, failed: 0 }));
      expect(resume.disabled).toBe(false);
      click(resume);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(9);
      expect(control.mock.calls[8][0]).toMatchObject({ action: "resume", mission_id: paused.id });
    } finally { release(); ui.unmount(); }
  });

  it("카드 일괄 제어 중 처리한 묶음의 성공·실패와 진행률을 추가 조회 없이 표시한다", async () => {
    const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: `작업 ${i}` }));
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let sent = 0;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      const position = ++sent;
      if (position === 1) throw new RpcClientError("INTERNAL", "failed");
      if (position > 6) await pending;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient(missions, [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      for (const card of ui.container.querySelectorAll("[data-card-id]")) click(card);
      click(ui.container.querySelector("[data-selected-action=pause]"));
      const summary = ui.container.querySelector("[data-testid=fleet-control-result]")!;
      expect(ui.container.querySelector("[data-testid=fleet-control-result], .mission-map")).toBe(summary);
      const progress = () => summary.querySelector<HTMLElement>(".mission-fleet-progress > span");
      const action = t("missions.control.pause");
      expect(summary.textContent).toBe(t("missions.fleet.controlPending", { action, count: 8 }));
      expect(progress()?.style.width).toBe("0%");
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(8);
      expect(summary.textContent).toBe(t("missions.fleet.controlProgress", {
        action, count: 8, processed: 6, succeeded: 5, failed: 1,
      }));
      expect(progress()?.style.width).toBe("75%");
      expect(fake.listCalls).toHaveLength(1);
      await act(async () => finish());
      await flushAsync();
      expect(summary.textContent).toBe(t("missions.fleet.controlResult", { action, succeeded: 7, failed: 1 }));
      expect(progress()).toBeNull();
      expect(fake.listCalls).toHaveLength(2);
    } finally {
      finish();
      ui.unmount();
    }
  });

  it.each([
    ["pause", "running", false],
    ["resume", "paused", true],
  ] as const)("일괄 %s의 다음 묶음을 기다리는 동안 일반 목록에서 같은 요청을 중복 전송하지 않는다 (재시도 %s)",
    async (action, state, retry) => {
      const targets = Array.from({ length: 7 }, (_, i) => fakeMission({ title: "Deploy " + i, state }));
      const other = fakeMission({ title: "Backup", state });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let failAll = retry;
      let sent = 0;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (failAll) throw new RpcClientError("INTERNAL", "failed");
        const position = ++sent;
        if (position === 1) await pending;
        if (position === 2) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      installListClient([...targets, other], [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const button = (id: string, selector = ".mission-list-toggle") =>
        ui.container.querySelector<HTMLButtonElement>(`.mission-list-row[data-mission-id="${id}"] ${selector}`)!;
      try {
        await flushAsync();
        toggle();
        click(ui.container.querySelector(".fleet-selection button"));
        for (const m of targets) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
        click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        await flushAsync();
        if (retry) {
          failAll = false;
          control.mockClear();
          click(ui.container.querySelector("[data-fleet-retry-batch]"));
          await flushAsync();
        }
        expect(control).toHaveBeenCalledTimes(6);
        const queued = targets.find(m => !control.mock.calls.some(([p]) => p.mission_id === m.id))!;
        toggle();
        expect(button(other.id).disabled).toBe(false);
        expect(button(control.mock.calls[1][0].mission_id, "[data-action=retry]").disabled).toBe(false);
        setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, queued.id);
        const label = t(action === "pause" ? "missions.control.pauseQueued" : "missions.control.resumeQueued");
        expect(button(queued.id).disabled).toBe(true);
        expect(button(queued.id).textContent).toBe(label);
        expect(button(queued.id).getAttribute("aria-label")).toContain(label);
        click(button(queued.id));
        if (retry) {
          const retryButton = button(queued.id, "[data-action=retry]");
          expect(retryButton.disabled).toBe(true);
          click(retryButton);
        }
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(6);
        await act(async () => release());
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(targets.map(m => m.id).sort());
        expect(button(queued.id).disabled).toBe(false);
        expect(button(queued.id).textContent).toBe(t(`missions.control.${action}`));
      } finally { release(); ui.unmount(); }
    },
  );

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("일괄 %s 대기 중 실행 상태가 바뀌었다 돌아온 작업은 건너뛰고 제목만 바뀐 작업은 최신 버전으로 제어한다",
    async (action, state, changed) => {
      const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: "Deploy " + i, state }));
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        await pending;
        return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
      });
      installListClient(missions, [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const button = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(
        `[data-mission-id="${m.id}"] .mission-list-toggle`,
      )!;
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        expect(control).toHaveBeenCalledTimes(6);
        const [restored, renamed] = missions.filter(m => !control.mock.calls.some(([p]) => p.mission_id === m.id));
        // 두 상태 알림이 한 번의 화면 갱신으로 합쳐지는 경우에도 이전 요청을 되살리지 않는다.
        act(() => {
          upsertMissionSummaries([{ ...restored, revision: "6", state: changed }]);
          upsertMissionSummaries([{ ...restored, revision: "7" }, { ...renamed, revision: "6", title: "New title" }]);
        });
        toggle();
        expect(button(restored).disabled).toBe(false);
        expect(button(restored).textContent).toBe(t(`missions.control.${action}`));
        expect(button(renamed).disabled).toBe(true);
        toggle();
        await act(async () => release());
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(7);
        expect(control.mock.calls.some(([p]) => p.mission_id === restored.id)).toBe(false);
        expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
          mission_id: renamed.id, action, expected_revision: "6",
        }));
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe([
          t("missions.fleet.controlResult", { action: t(`missions.control.${action}`), succeeded: 7, failed: 0 }),
          t("missions.fleet.controlUnsent", { count: 1 }),
        ].join(" · "));
      } finally { release(); ui.unmount(); }
    },
  );

  it.each(["다른 작업 제외", "대상 제목 변경"])("페이지 재개 직전 전체 목록을 받으면 선택 범위가 바뀐 경우만 멈춘다 · %s", async change => {
    const first = fakeMission({ title: "Deploy API", state: "paused" });
    const second = fakeMission({ title: "Deploy UI", state: "paused" });
    const other = fakeMission({ title: "Backup", state: "paused" });
    const fake = installListClient([first, second, other]);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Deploy");
      const resume = () => ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-resume]")!;
      const renamed = change === "대상 제목 변경";
      fake.lists.active = renamed ? [first, { ...second, title: "Maintenance" }, other] : [first, second];
      const items = await listAllMissions(getMissionClient()!, false);
      const previous = resume();
      act(() => { upsertMissionSummaries(items); previous.click(); });
      if (renamed) {
        expect(fake.controlCalls).toHaveLength(0);
        expect(ui.container.textContent).toContain(t("missions.error.stale"));
        click(resume());
      }
      expect(fake.controlCalls.map(p => p.mission_id).sort()).toEqual(renamed ? [first.id] : [first.id, second.id].sort());
      expect(fake.controlCalls.every(p => p.action === "resume")).toBe(true);
      expect(ui.container.textContent).not.toContain(t("missions.error.stale"));
      await flushAsync();
    } finally { ui.unmount(); }
  });

  it.each(["카드", "페이지"] as const)(
    "%s 일괄 제어를 누른 사이 같은 건수의 다른 작업으로 바뀌면 전송하지 않고 단순 요약 갱신은 허용한다", async mode => {
      const cards = mode === "카드";
      const running = fakeMission(), paused = fakeMission({ state: "paused" });
      const client = installListClient([running, paused]);
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        if (cards) {
          click(ui.container.querySelector(".fleet-selection button"));
          click(ui.container.querySelector("[data-select-shown]"));
        }
        const button = ui.container.querySelector<HTMLButtonElement>(
          cards ? "[data-selected-action=pause]" : "[data-testid=fleet-resume]",
        )!;
        const label = button.textContent;
        const input = cards ? "Space" : "포인터";
        act(() => button.focus());
        const release = holdFleetButton(button, input);
        const nowPaused: Mission = { ...running, state: "paused", revision: "6" };
        const nowRunning: Mission = { ...paused, state: "running", revision: "6" };
        act(() => upsertMissionSummaries([nowPaused, nowRunning]));
        expect(button.textContent).toBe(label);
        release();
        expect(client.controlCalls).toHaveLength(0);
        expect(document.activeElement).toBe(button);
        expect(ui.container.textContent).toContain(t("missions.error.stale"));
        if (cards) expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        const latest = cards ? nowRunning : nowPaused;
        const releaseAgain = holdFleetButton(button, input);
        act(() => upsertMissionSummaries([{ ...latest, title: "Updated", revision: "7" }]));
        releaseAgain();
        expect(client.controlCalls).toEqual([expect.objectContaining({
          mission_id: latest.id, action: cards ? "pause" : "resume", expected_revision: "7",
        })]);
        expect(ui.container.textContent).not.toContain(t("missions.error.stale"));
        await flushAsync();
      } finally { ui.unmount(); }
    },
  );

  it.each(["카드", "페이지", "개별 재시도", "일괄 재시도"] as const)(
    "전체 목록에서 작업이 빠진 직후 이전 %s 버튼을 누르면 전송하지 않고 최신 대상으로 다시 시도할 수 있다", async mode => {
      const missions = [fakeMission(), fakeMission(), fakeMission()];
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        throw new RpcClientError("INTERNAL", mission_id);
      });
      const fake = installListClient(missions, [], { missionControl: control });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const page = "[data-testid=fleet-pause]";
        if (mode === "카드") {
          click(ui.container.querySelector(".fleet-selection button"));
          click(ui.container.querySelector("[data-select-shown]"));
        } else if (mode !== "페이지") {
          click(ui.container.querySelector(page));
          await flushAsync();
          expect(control).toHaveBeenCalledTimes(3);
          control.mockClear();
        }
        const selector = mode === "카드" ? "[data-selected-action=pause]" : mode === "페이지" ? page
          : mode === "개별 재시도" ? "[data-fleet-retry]" : "[data-fleet-retry-batch]";
        const button = ui.container.querySelector<HTMLButtonElement>(selector)!;
        const retryId = (target: HTMLButtonElement) => target.closest(".fleet-control-error")!
          .querySelector<HTMLElement>("[data-fleet-inspect-error]")!.dataset.fleetInspectError!;
        const removed = mode === "개별 재시도" ? retryId(button) : missions[0].id;
        const remaining = missions.filter(m => m.id !== removed);
        fake.lists.active = remaining;
        const items = await listAllMissions(getMissionClient()!, false);
        const reads = fake.listCalls.length;
        act(() => { upsertMissionSummaries(items); button.click(); });
        expect(useMissionStore.getState().missions[removed]).toBeDefined();
        expect(control).not.toHaveBeenCalled();
        expect(fake.listCalls).toHaveLength(reads);
        expect(ui.container.textContent).toContain(t("missions.error.stale"));
        if (mode === "카드") expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        const retry = ui.container.querySelector<HTMLButtonElement>(selector)!;
        const expected = mode === "개별 재시도" ? [retryId(retry)] : remaining.map(m => m.id);
        click(retry);
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(expected.sort());
        expect(ui.container.textContent).not.toContain(t("missions.error.stale"));
        await flushAsync();
      } finally { ui.unmount(); }
    },
  );

  it.each(["카드", "페이지", "개별 재시도", "일괄 재시도"] as const)(
    "갱신 버튼을 누른 직후 %s 제어를 요청해도 이전 목록으로 전송하거나 선택을 지우지 않는다", async mode => {
      const missions = [fakeMission(), fakeMission()];
      const list = vi.fn().mockResolvedValue({ items: missions, next_cursor: null });
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        throw new RpcClientError("INTERNAL", mission_id);
      });
      installListClient([], [], { missionList: list, missionControl: control });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      try {
        await flushAsync();
        if (mode === "카드") {
          click(ui.container.querySelector(".fleet-selection button"));
          click(ui.container.querySelector("[data-select-shown]"));
        } else if (mode !== "페이지") {
          click(ui.container.querySelector("[data-testid=fleet-pause]"));
          await flushAsync();
          expect(control).toHaveBeenCalledTimes(2);
          control.mockClear();
        }
        const selector = mode === "카드" ? "[data-selected-action=pause]" : mode === "페이지" ? "[data-testid=fleet-pause]"
          : mode === "개별 재시도" ? "[data-fleet-retry]" : "[data-fleet-retry-batch]";
        const button = ui.container.querySelector<HTMLButtonElement>(selector)!;
        const refresh = [...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!;
        list.mockImplementationOnce(async () => {
          await pending;
          return { items: [], next_cursor: null };
        });
        act(() => button.focus());
        expect(document.activeElement).toBe(button);
        act(() => { refresh.click(); button.click(); });
        expect(button.disabled).toBe(true);
        expect(control).not.toHaveBeenCalled();
        const fallback = mode === "개별 재시도" ? button.closest(".fleet-control-error")?.querySelector("[data-fleet-inspect-error]")
          : mode === "일괄 재시도" ? ui.container.querySelector(".mission-list-search")
          : mode === "페이지" ? ui.container.querySelector(".mission-fleet-grid .mission-list-open")
          : ui.container.querySelector("[data-card-id][aria-pressed=true]");
        expect(document.activeElement).toBe(fallback);
        if (mode === "카드") expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(2);
        await act(async () => finish());
        await flushAsync();
        expect(control).not.toHaveBeenCalled();
        expect(ui.container.querySelector("[data-fleet-retry]")).toBeNull();
      } finally { finish(); ui.unmount(); }
    },
  );

  it.each([
    ["pause", "running", "paused", "첫 묶음 응답 전"],
    ["resume", "paused", "running", "목록 갱신 대기 중"],
  ] as const)("일괄 %s에서 %s → %s로 남은 대상이 모두 제외되면 보낸 요청의 응답까지만 기다린다 · %s",
    async (action, state, changed, timing) => {
      const missions = Array.from({ length: 8 }, () => fakeMission({ state }));
      let release!: () => void;
      let finish!: () => void;
      const firstBatch = new Promise<void>(resolve => { release = resolve; });
      const refresh = new Promise<void>(resolve => { finish = resolve; });
      let sent = 0;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        const position = ++sent;
        if (position === 1) await firstBatch;
        if (position === 2) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      const list = vi.fn().mockResolvedValue({ items: missions, next_cursor: null });
      installListClient([], [], { missionList: list, missionControl: control, missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        expect(control).toHaveBeenCalledTimes(6);
        const queued = missions.filter(m => !control.mock.calls.some(([p]) => p.mission_id === m.id));
        list.mockImplementationOnce(async () => {
          await refresh;
          return { items: missions, next_cursor: null };
        });
        click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
        const summary = ui.container.querySelector("[data-testid=fleet-control-result]")!;
        if (timing === "목록 갱신 대기 중") {
          await act(async () => release());
          await flushAsync();
          expect(summary.textContent).toContain(t("missions.fleet.controlWaitingForList", { count: 2 }));
        }
        act(() => {
          upsertMissionSummaries(queued.map(m => ({ ...m, state: changed, revision: "6" })));
          upsertMissionSummaries(queued.map(m => ({ ...m, revision: "7" })));
        });
        if (timing === "첫 묶음 응답 전") {
          expect(summary.querySelector(".mission-fleet-progress")).not.toBeNull();
          await act(async () => release());
        }
        await flushAsync();
        const result = [
          t("missions.fleet.controlResult", { action: t(`missions.control.${action}`), succeeded: 5, failed: 1 }),
          t("missions.fleet.controlUnsent", { count: 2 }),
        ].join(" · ");
        expect(summary.textContent).toBe(result);
        expect(summary.querySelector(".mission-fleet-progress")).toBeNull();
        expect(list).toHaveBeenCalledTimes(2);
        expect(control).toHaveBeenCalledTimes(6);
        await act(async () => finish());
        await flushAsync();
        expect(list).toHaveBeenCalledTimes(3);
        expect(control).toHaveBeenCalledTimes(6);
        expect(summary.textContent).toBe(result);
      } finally { release(); finish(); ui.unmount(); }
    },
  );

  it.each(["목록 제외", "대기 중 상태 변경", "조회 실패", "연결 교체"] as const)(
    "일괄 재개 도중 활성 목록의 마지막 페이지가 늦으면 대기 중인 요청만 보류한다 · %s", async mode => {
      const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: "Deploy " + i, state: "paused" }));
      let release!: () => void;
      let finish!: () => void;
      const first = new Promise<void>(resolve => { release = resolve; });
      const lastPage = new Promise<void>(resolve => { finish = resolve; });
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        await first;
        return { mission_id, revision: "9", event_seq: "9", entity_ids: [] };
      });
      const list = vi.fn().mockResolvedValue({ items: missions, next_cursor: null });
      installListClient([], [], { missionList: list, missionControl: control, missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=resume]"));
        expect(control).toHaveBeenCalledTimes(6);
        const sent = new Set(control.mock.calls.map(([p]) => p.mission_id));
        const [removed, kept] = missions.filter(m => !sent.has(m.id));
        list.mockResolvedValueOnce({ items: missions.filter(m => sent.has(m.id)), next_cursor: "last" })
          .mockImplementationOnce(async () => {
            await lastPage;
            if (mode === "조회 실패") throw new Error("offline");
            const items = [{ ...kept, revision: "8" }];
            if (mode === "대기 중 상태 변경") items.push({ ...removed, revision: "8" });
            return { items, next_cursor: null };
          });
        click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
        const summary = () => ui.container.querySelector<HTMLElement>("[data-testid=fleet-control-result][role=status]")!;
        const waiting = (count: number) => t("missions.fleet.controlWaitingForList", { count });
        const progress = () => summary().querySelector<HTMLElement>(".mission-fleet-progress > span")?.style.width;
        // 첫 묶음의 응답을 기다릴 때는 목록 갱신 때문에 멈춘 것으로 안내하지 않는다.
        expect(summary().textContent).not.toContain(waiting(2));
        await act(async () => release());
        await flushAsync();
        expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "last" }));
        expect(control).toHaveBeenCalledTimes(6);
        expect(summary().textContent).toContain(waiting(2));
        expect(progress()).toBe("75%");
        if (mode === "대기 중 상태 변경") {
          act(() => {
            upsertMissionSummaries([{ ...removed, revision: "6", state: "running" }]);
            upsertMissionSummaries([{ ...removed, revision: "7" }]);
          });
          expect(summary().textContent).toContain(waiting(1));
          expect(summary().textContent).toContain(t("missions.fleet.controlUnsent", { count: 1 }));
          expect(summary().textContent).toContain(t("missions.fleet.controlProgress", {
            action: t("missions.control.resume"), processed: 7, count: 8, succeeded: 6, failed: 0,
          }));
          expect(progress()).toBe("87.5%");
          expect(control).toHaveBeenCalledTimes(6);
        }
        let replacement: FakeListClient | undefined;
        if (mode === "연결 교체") {
          act(() => { replacement = installListClient(missions); });
          await flushAsync();
          expect(summary().textContent).not.toContain(waiting(2));
          expect(summary().textContent).toContain(t("missions.fleet.controlUnsent", { count: 2 }));
        }
        await act(async () => finish());
        await flushAsync();
        expect(summary().textContent).not.toContain(waiting(2));
        expect(summary().textContent).not.toContain(waiting(1));
        expect(progress()).toBeUndefined();
        if (mode === "연결 교체") {
          expect(control).toHaveBeenCalledTimes(6);
          expect(replacement?.controlCalls).toHaveLength(0);
          expect(list).toHaveBeenCalledTimes(3);
        } else {
          expect(list).toHaveBeenCalledTimes(4);
          const expected = mode === "조회 실패" ? missions : missions.filter(m => m !== removed);
          expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(expected.map(m => m.id).sort());
          if (mode !== "조회 실패") {
            expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
              action: "resume", mission_id: kept.id, expected_revision: "8",
            }));
            expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent)
              .toContain(t("missions.fleet.controlUnsent", { count: 1 }));
          }
        }
      } finally { release(); finish(); ui.unmount(); }
    },
  );

  it.each(["제외 후 복귀", "제어 직전 조회", "마지막 페이지에 포함", "마지막 페이지 실패", "늦은 이전 응답", "새로고침 중 이전 응답"] as const)(
    "일괄 제어 중 백그라운드 전체 목록으로 대기 대상과 응답 전후의 재시도를 함께 갱신한다 · %s", async mode => {
      const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: "Deploy " + i, state: "running" }));
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let sent = 0;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        const position = ++sent;
        if (position === 1) await pending;
        if (position <= 4) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "9", event_seq: "9", entity_ids: [] };
      });
      const list = vi.fn().mockResolvedValue({ items: missions, next_cursor: null });
      installListClient([], [], {
        missionList: list, missionControl: control, missionProgress: async () => ({ items: [] }),
        events: { subscribe: () => ({ dispose() {} }) },
      });
      const stop = startMissionSync(getMissionClient()!);
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const refresh = useMissionStore.getState().refreshSummaries;
      let deliver!: (items: Mission[]) => void;
      const delayed = new Promise<Mission[]>(resolve => { deliver = resolve; });
      const startDelayed = () => {
        list.mockImplementationOnce(async () => ({ items: await delayed, next_cursor: null }));
        return refresh();
      };
      try {
        await flushAsync();
        list.mockClear();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        const beforeControl = mode === "제어 직전 조회" ? startDelayed() : null;
        click(ui.container.querySelector("[data-selected-action=pause]"));
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(6);
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(3);
        const first = control.mock.calls.map(([p]) => p.mission_id);
        const [queued, kept] = missions.filter(m => !first.includes(m.id));
        const missing = new Set([first[0], first[1], queued.id]);
        const excluded = mode === "제외 후 복귀" || mode === "제어 직전 조회";
        const others = missions.filter(m => !missing.has(m.id));
        if (beforeControl) {
          await act(async () => { deliver(others); await beforeControl; });
        } else if (mode === "늦은 이전 응답" || mode === "새로고침 중 이전 응답") {
          const earlier = startDelayed();
          let finish!: () => void;
          const manual = new Promise<void>(resolve => { finish = resolve; });
          list.mockImplementationOnce(async () => { await manual; return { items: missions, next_cursor: null }; });
          click([...ui.container.querySelectorAll(".mission-list-header button")].find(btn => btn.textContent === t("missions.result.refresh"))!);
          if (mode === "늦은 이전 응답") await act(async () => finish());
          await act(async () => { deliver(others); await earlier; });
          if (mode === "새로고침 중 이전 응답") await act(async () => finish());
        } else {
          list.mockResolvedValueOnce({ items: others, next_cursor: excluded ? null : "last" });
          if (mode === "마지막 페이지에 포함") {
            list.mockResolvedValueOnce({ items: missions.filter(m => missing.has(m.id)), next_cursor: null });
          } else if (mode === "마지막 페이지 실패") list.mockRejectedValueOnce(new Error("offline"));
          await act(async () => { await refresh(); });
        }
        const summary = () => ui.container.querySelector("[data-testid=fleet-control-result]")!.textContent;
        const unsent = t("missions.fleet.controlUnsent", { count: 1 });
        const queuedCard = () => ui.container.querySelector(`[data-card-id="${queued.id}"]`);
        expect(queuedCard() === null).toBe(excluded);
        expect(summary()?.includes(unsent)).toBe(excluded);
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(excluded ? 2 : 3);
        if (excluded) await act(async () => { await refresh(); });
        expect(queuedCard()).not.toBeNull();
        expect(list).toHaveBeenCalledTimes(2);
        expect(control).toHaveBeenCalledTimes(6);
        await act(async () => release());
        await flushAsync();
        expect(list).toHaveBeenCalledTimes(3);
        expect(control.mock.calls.map(([p]) => p.mission_id).slice(6).sort()).toEqual(
          excluded ? [kept.id] : [kept.id, queued.id].sort(),
        );
        expect(summary()).toContain(t("missions.fleet.controlResult", {
          action: t("missions.control.pause"), succeeded: excluded ? 3 : 4, failed: 4,
        }));
        expect(summary()?.includes(unsent)).toBe(excluded);
        const retry = ui.container.querySelector("[data-fleet-retry-batch]")!;
        expect(retry.textContent).toBe(t("missions.fleet.retryBatch", {
          action: t("missions.control.pause"), count: excluded ? 2 : 4,
        }));
        click(retry);
        await flushAsync();
        expect(control.mock.calls.slice(excluded ? 7 : 8).map(([p]) => p.mission_id).sort())
          .toEqual(first.slice(excluded ? 2 : 0, 4).sort());
      } finally { deliver(missions); release(); ui.unmount(); stop(); }
    },
  );

  it.each(["목록에서 제외", "제외 후 복귀", "다음 페이지에 포함", "다음 페이지 조회 실패"] as const)(
    "일괄 제어 대기 중 검색으로 숨겨진 작업을 유지하고 활성 목록 전체로 전송 대상을 확인한다 (%s)", async mode => {
      const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: "Deploy " + i }));
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        await pending;
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      const list = vi.fn().mockResolvedValue({ items: missions, next_cursor: null });
      installListClient([], [], { missionList: list, missionControl: control, missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const refresh = async () => {
        click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.result.refresh"))!);
        await flushAsync();
      };
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=pause]"));
        expect(control).toHaveBeenCalledTimes(6);
        const [target, hidden] = missions.filter(m => !control.mock.calls.some(([p]) => p.mission_id === m.id));
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, target.id);
        expect(ui.container.querySelector(`[data-card-id="${hidden.id}"]`)).toBeNull();
        const excluded = mode === "목록에서 제외" || mode === "제외 후 복귀";
        const others = missions.filter(m => m.id !== target.id);
        list.mockResolvedValueOnce({ items: others, next_cursor: excluded ? null : "second" });
        if (mode === "다음 페이지에 포함") list.mockResolvedValueOnce({ items: [target], next_cursor: null });
        if (mode === "다음 페이지 조회 실패") list.mockRejectedValueOnce(new Error("offline"));
        await refresh();
        if (!excluded) expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ cursor: "second", archived: false }));
        const card = () => ui.container.querySelector(`[data-card-id="${target.id}"]`);
        if (excluded) expect(card()).toBeNull();
        else expect(card()).not.toBeNull();
        if (mode === "제외 후 복귀") {
          await refresh();
          expect(card()).not.toBeNull();
        }
        expect(control).toHaveBeenCalledTimes(6);
        await act(async () => release());
        await flushAsync();
        const expected = excluded ? others : missions;
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(expected.map(m => m.id).sort());
        const result = t("missions.fleet.controlResult", { action: t("missions.control.pause"), succeeded: expected.length, failed: 0 });
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe(
          excluded ? [result, t("missions.fleet.controlUnsent", { count: 1 })].join(" · ") : result,
        );
      } finally { release(); ui.unmount(); }
    },
  );

  it("같은 연결에서 다음 묶음 전 이미 재개된 작업만 건너뛰고 목록을 한 번 갱신한다", async () => {
    const missions = Array.from({ length: 8 }, (_, i) => fakeMission({ title: `작업 ${i}`, state: "paused" }));
    const fake = installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      for (const card of ui.container.querySelectorAll("[data-card-id]")) click(card);
      click(ui.container.querySelector("[data-selected-action=resume]"));
      expect(fake.controlCalls).toHaveLength(6);
      const changed = missions.find(m => !fake.controlCalls.some(p => p.mission_id === m.id))!;
      act(() => upsertMissionSummaries([{ ...changed, revision: "6", state: "running" }]));
      await flushAsync();
      expect(fake.controlCalls.map(p => p.mission_id).sort()).toEqual(missions.filter(m => m !== changed).map(m => m.id).sort());
      expect(fake.listCalls).toHaveLength(2);
      expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe([
        t("missions.fleet.controlResult", { action: t("missions.control.resume"), succeeded: 7, failed: 0 }),
        t("missions.fleet.controlUnsent", { count: 1 }),
      ].join(" · "));
    } finally {
      ui.unmount();
    }
  });

  it.each(["카드", "페이지 관리"])("%s 보기에서 현재 필터에 맞는 제어 실패만 재전송 없이 키보드로 살펴본다", async mode => {
    const visible = ["/api", "/db", "/web"].map(repository_path => fakeMission({ title: "Deploy", repository_path }));
    const hidden = fakeMission({ title: "Backup" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError(mission_id === visible[1].id ? "POLICY_DENIED" : "INTERNAL", "failed");
    });
    const client = installListClient([...visible, hidden], [], {
      missionControl: control, missionProgress: mode === "카드" ? async () => ({ items: [] }) : undefined,
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const jump = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-jump-errors]");
    const details = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-fleet-inspect-error]")];
    try {
      await flushAsync();
      if (mode === "카드") {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=pause]"));
      } else click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(4);
      const reads = client.listCalls.length;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      const result = ui.container.querySelector<HTMLElement>("[data-testid=fleet-control-result]")!;
      const [first, middle, last] = details();
      expect(details()).toHaveLength(3);
      expect(jump()?.textContent).toBe(t("missions.fleet.jumpControlErrors", { count: 3 }));
      const review = ui.container.querySelector<HTMLButtonElement>("[data-fleet-jump-kind=review]")!;
      const retryable = ui.container.querySelector<HTMLButtonElement>("[data-fleet-jump-kind=retry]")!;
      expect(review.textContent).toBe(t("missions.fleet.viewOtherErrors", { count: 1 }));
      expect(retryable.textContent).toBe(t("missions.fleet.viewRetryableErrors", { count: 2 }));
      expect(ui.container.querySelector("[data-fleet-jump-kind=login]")).toBeNull();
      act(() => review.focus());
      pressKey(review, "ArrowDown", { isComposing: true });
      pressKey(review, "ArrowDown", { ctrlKey: true });
      expect(document.activeElement).toBe(review);
      pressKey(review, "ArrowDown");
      expect(document.activeElement).toBe(details().find(button => button.dataset.fleetInspectError === visible[1].id));
      expect(document.getElementById(review.getAttribute("aria-controls")!)).toBe(document.activeElement?.closest(".fleet-control-error"));
      click(retryable);
      expect(document.activeElement).toBe(details().find(button => button.dataset.fleetInspectError !== visible[1].id));
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      expect(document.getElementById(jump()!.getAttribute("aria-controls")!)).toBe(first.closest(".fleet-control-error"));
      expect(document.getElementById(result.getAttribute("aria-describedby")!)?.textContent).toBe(t("missions.fleet.controlErrorKeys"));
      act(() => result.focus());
      pressKey(result, "ArrowDown");
      expect(document.activeElement).toBe(first);
      pressKey(first, "End", { isComposing: true });
      pressKey(first, "ArrowDown", { ctrlKey: true });
      expect(document.activeElement).toBe(first);
      pressKey(first, "ArrowDown");
      expect(document.activeElement).toBe(middle);
      pressKey(middle, "End");
      expect(document.activeElement).toBe(last);
      pressKey(last, "ArrowUp");
      expect(document.activeElement).toBe(middle);
      pressKey(middle, "Home");
      expect(document.activeElement).toBe(first);
      pressKey(first, "ArrowUp");
      expect(document.activeElement).toBe(jump());
      click(jump());
      expect(document.activeElement).toBe(first);
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry]")!;
      act(() => retry.focus());
      pressKey(retry, "End");
      expect(document.activeElement).toBe(last);
      for (const button of [...details(), retry]) {
        const row = button.closest(".fleet-control-error")!;
        expect(button.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)))
          .toEqual([row.querySelector("small bdi"), row.querySelector("span")]);
      }
      act(() => upsertMissionSummaries(visible.slice(0, 2).map(m => ({ ...m, state: "paused" as const, revision: "6" }))));
      expect(jump()?.textContent).toBe(t("missions.fleet.jumpControlErrors", { count: 1 }));
      expect(ui.container.querySelector("[data-fleet-jump-kind]")).toBeNull();
      expect(jump()?.hasAttribute("aria-describedby")).toBe(false);
      click(jump());
      expect(document.activeElement).toBe(details()[0]);
      expect(details()[0].dataset.fleetInspectError).toBe(visible[2].id);
      pressKey(details()[0], "ArrowUp");
      expect(document.activeElement).toBe(jump());
      act(() => upsertMissionSummaries([{ ...visible[2], state: "paused", revision: "6" }]));
      expect(jump()).toBeNull();
      expect(document.activeElement).toBe(search);
      expect(search.value).toBe("Deploy");
      expect(ui.container.querySelector("[data-fleet-show-errors]")).not.toBeNull();
      expect(control).toHaveBeenCalledTimes(4);
      expect(client.listCalls).toHaveLength(reads);
    } finally { ui.unmount(); }
  });

  it.each(["카드", "페이지 관리"])("%s에서 같은 유형의 실패만 양방향으로 순환하고 실시간 해소 후에도 읽던 작업을 유지한다", async mode => {
    const retryable = ["/api", "/db", "/web"].map(repository_path => fakeMission({ title: "Deploy", repository_path }));
    const denied = fakeMission({ title: "Deploy", repository_path: "/restricted" });
    const hidden = fakeMission({ title: "Backup" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError(mission_id === denied.id ? "POLICY_DENIED" : "INTERNAL", "failed");
    });
    const client = installListClient([retryable[0], denied, retryable[1], hidden, retryable[2]], [], {
      missionControl: control, missionProgress: mode === "카드" ? async () => ({ items: [] }) : undefined,
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const row = (button: HTMLElement) => button.closest(".fleet-control-error")!;
    const resolve = (button: HTMLButtonElement) => {
      const mission = retryable.find(m => m.id === button.dataset.fleetInspectError)!;
      act(() => upsertMissionSummaries([{ ...mission, state: "paused", revision: "7" }]));
    };
    try {
      await flushAsync();
      if (mode === "카드") {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=pause]"));
      } else click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      const reads = client.listCalls.length;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      const details = [...ui.container.querySelectorAll<HTMLButtonElement>("[data-fleet-inspect-error]")];
      expect(details).toHaveLength(4);
      const [first, middle, last] = details.filter(button => button.dataset.fleetInspectError !== denied.id);
      const other = details.find(button => button.dataset.fleetInspectError === denied.id)!;
      expect(row(other).querySelector("[data-fleet-next-kind]")).toBeNull();
      expect(other.getAttribute("aria-keyshortcuts")).not.toContain("ArrowRight");
      const next = row(first).querySelector<HTMLButtonElement>("[data-fleet-next-kind]")!;
      expect(document.getElementById(next.getAttribute("aria-controls")!)).toBe(row(middle));
      const destination = () => next.getAttribute("aria-describedby")!.split(" ").map(id => document.getElementById(id)?.textContent);
      expect(destination()[1]).toContain(middle.dataset.fleetInspectError);
      expect(destination()[2]).toBe(t("missions.fleet.controlKindKeys"));
      click(next);
      expect(document.activeElement).toBe(middle);
      pressKey(middle, "ArrowRight", { isComposing: true });
      pressKey(middle, "ArrowLeft", { ctrlKey: true });
      expect(document.activeElement).toBe(middle);
      pressKey(middle, "ArrowRight");
      expect(document.activeElement).toBe(last);
      pressKey(last, "ArrowRight");
      expect(document.activeElement).toBe(first);
      const retry = row(first).querySelector<HTMLButtonElement>("[data-fleet-retry]")!;
      act(() => retry.focus());
      pressKey(retry, "ArrowLeft");
      expect(document.activeElement).toBe(last);
      act(() => next.focus());
      const input = mode === "카드" ? "Space" : "포인터";
      const release = holdFleetButton(next, input);
      resolve(middle);
      expect(document.activeElement).toBe(next);
      expect(destination()[1]).toContain(last.dataset.fleetInspectError);
      release();
      expect(document.activeElement).toBe(next);
      expect(destination()[0]).toBe(t("missions.fleet.destinationChanged"));
      expect(document.getElementById(next.getAttribute("aria-controls")!)).toBe(row(last));

      // 새 목적지를 확인하고 다시 누르면 같은 작업의 제목 갱신은 이동을 막지 않는다.
      const confirm = holdFleetButton(next, input);
      const target = retryable.find(m => m.id === last.dataset.fleetInspectError)!;
      act(() => upsertMissionSummaries([{ ...target, title: "Deploy API", revision: "6" }]));
      expect(next.title).toBe(["Deploy API", target.repository_path, target.id].join(" · "));
      confirm();
      expect(document.activeElement).toBe(last);
      expect(destination()[0]).toContain("Deploy API");
      expect(row(first).textContent).not.toContain(t("missions.fleet.destinationChanged"));
      act(() => next.focus());
      resolve(last);
      expect(next.isConnected).toBe(false);
      expect(document.activeElement).toBe(first);
      expect(first.getAttribute("aria-keyshortcuts")).not.toContain("ArrowLeft");
      expect(ui.container.textContent).not.toContain(t("missions.fleet.controlKindKeys"));
      expect(search.value).toBe("Deploy");
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      expect(control).toHaveBeenCalledTimes(5);
      expect(client.listCalls).toHaveLength(reads);
    } finally { ui.unmount(); }
  });

  it.each(["카드", "페이지 관리", "실행 중 필터"])("%s에서 읽던 실패가 해소되면 같은 위치의 상세로, 마지막이면 앞 항목으로 돌아간다", async mode => {
    const missions = ["/api", "/db", "/web"].map(repository_path => fakeMission({ title: "Deploy", repository_path }));
    const control = vi.fn(async () => { throw new RpcClientError("INTERNAL", "failed"); });
    installListClient(missions, [], {
      missionControl: control, missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const resolveFailure = (detail: HTMLButtonElement) => {
      const mission = missions.find(m => m.id === detail.dataset.fleetInspectError)!;
      act(() => upsertMissionSummaries([{ ...mission, state: "paused", revision: "6" }]));
      expect(detail.isConnected).toBe(false);
    };
    try {
      await flushAsync();
      if (mode === "실행 중 필터") click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      if (mode !== "페이지 관리") {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector("[data-select-shown]"));
        click(ui.container.querySelector("[data-selected-action=pause]"));
      } else {
        click(ui.container.querySelector("[data-testid=fleet-manage]"));
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
      }
      await flushAsync();
      const [first, middle, last] = ui.container.querySelectorAll<HTMLButtonElement>("[data-fleet-inspect-error]");
      const retry = middle.closest(".fleet-control-error")!.querySelector<HTMLButtonElement>("[data-fleet-retry]")!;
      act(() => (mode === "카드" ? middle : retry).focus());
      resolveFailure(middle);
      expect(document.activeElement).toBe(last);
      click(last);
      await flushAsync();
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      expect(document.activeElement).toBe(panel);
      resolveFailure(last);
      if (mode !== "실행 중 필터") {
        expect(document.activeElement).toBe(panel);
        pressKey(panel, "Escape");
      }
      expect(document.activeElement).toBe(first);
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      resolveFailure(first);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      expect(control).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); }
  });

  it.each(["직접 보기", "실시간 해소"])("가려진 제어 실패 안내에서 재전송 없이 초점을 옮긴다 (%s)", async mode => {
    const visible = fakeMission({ title: "Deploy", updated_at: "2026-09-14T01:00:00.000Z" });
    const hidden = fakeMission({ title: "Backup" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError(mission_id === hidden.id ? "POLICY_DENIED" : "INTERNAL", "failed");
    });
    installListClient([visible, hidden], [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const reveal = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-show-errors]");
    const detail = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-fleet-inspect-error="${m.id}"]`);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      setValue(search, visible.title);
      expect(detail(visible)).not.toBeNull();
      expect(detail(hidden)).toBeNull();
      const button = reveal()!;
      expect(document.getElementById(button.getAttribute("aria-describedby")!)?.textContent)
        .toBe(t("missions.fleet.hiddenControlErrors", { count: 1 }));
      act(() => button.focus());
      if (mode === "직접 보기") {
        click(button);
        expect(search.value).toBe("");
        expect(ui.container.querySelector("[data-testid=mission-list-filter-all]")?.getAttribute("aria-pressed")).toBe("true");
        expect(document.activeElement).toBe(detail(hidden));
        expect(detail(hidden)?.getAttribute("aria-expanded")).toBe("false");
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(1);
      } else {
        act(() => upsertMissionSummaries([{ ...hidden, state: "paused", revision: "6" }]));
        expect(document.activeElement).toBe(search);
        expect(search.value).toBe(visible.title);
      }
      expect(reveal()).toBeNull();
      expect(control).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it.each([["pause", "running"], ["resume", "paused"]] as const)(
    "최근 일괄 %s의 실패 중 검색과 재시도 조건을 모두 만족한 작업만 다시 요청한다", async (action, state) => {
      const [previous, a, b, hidden, denied, success] = ["Deploy old", "Deploy API", "Deploy UI", "Backup", "Deploy DB", "Deploy web"]
        .map(title => fakeMission({ title, state }));
      let retrying = false;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (mission_id === denied.id) throw new RpcClientError("POLICY_DENIED", "denied");
        if (!retrying && mission_id !== success.id) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      const fake = installListClient([previous, a, b, hidden, denied, success], [], {
        missionControl: control, missionProgress: async () => ({ items: [] }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const submit = async (targets: Mission[]) => {
        click(ui.container.querySelector(".fleet-selection button"));
        for (const m of targets) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
        click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        await flushAsync();
      };
      const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
      const retry = (m: Mission) => ui.container.querySelector(`[data-fleet-retry][aria-label*="${m.id}"]`);
      try {
        await flushAsync();
        await submit([previous]);
        await submit([a, b, hidden, denied, success]);
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        const label = t(`missions.control.${action}`);
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 3 }));
        click(ui.container.querySelector("[data-testid=mission-list-filter-completed]"));
        expect(batch()).toBeNull();
        expect(ui.container.querySelector("[data-fleet-retry]")).toBeNull();
        expect(ui.container.textContent).toContain(t("missions.fleet.hiddenControlErrors", { count: 5 }));
        click(ui.container.querySelector("[data-testid=mission-list-filter-all]"));
        setValue(search, "Deploy");
        expect(ui.container.textContent).toContain(t("missions.fleet.hiddenControlErrors", { count: 1 }));
        expect(retry(hidden)).toBeNull();
        expect(retry(previous)).not.toBeNull();
        expect(ui.container.querySelector("[data-fleet-jump-kind=retry]")?.textContent)
          .toBe(t("missions.fleet.viewRetryableErrors", { count: 3 }));
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 2 }));
        const description = batch()!.getAttribute("aria-description");
        for (const m of [a, b]) expect(description).toContain(m.id);
        for (const m of [previous, hidden, denied, success]) expect(description).not.toContain(m.id);
        control.mockClear();
        retrying = true;
        const reads = fake.listCalls.length;
        act(() => batch()!.focus());
        click(batch());
        expect(document.activeElement).toBe(search);
        expect(search.value).toBe("Deploy");
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([a.id, b.id].sort());
        expect(control.mock.calls.every(([p]) => p.action === action)).toBe(true);
        expect(fake.listCalls).toHaveLength(reads + 1);
        expect(batch()).toBeNull();
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent)
          .toBe(t("missions.fleet.controlResult", { action: label, succeeded: 2, failed: 0 }));
        click(ui.container.querySelector(".mission-list-reset"));
        expect(retry(hidden)).not.toBeNull();
        expect(retry(previous)).not.toBeNull();
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(2);
        expect(ui.container.textContent).not.toContain(t("missions.fleet.hiddenControlErrors", { count: 1 }));
      } finally { ui.unmount(); }
    },
  );

  it.each([
    ["pause", "running", false],
    ["resume", "paused", true],
  ] as const)("검색한 작업만 일괄 %s 재시도한 뒤 검색을 지우면 같은 요청의 나머지 실패를 이어서 처리한다", async (action, state, partial) => {
    const missions = ["Deploy API", "Deploy UI", "Backup DB", "Backup logs"].map(title => fakeMission({ title, state }));
    const [api, web, db, logs] = missions;
    let attempt = 0;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (!attempt || (attempt === 1 && partial && mission_id === web.id)) throw new RpcClientError("INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient(missions, [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
    const summary = () => ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent;
    const label = t(`missions.control.${action}`);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(4);
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "Deploy");
      control.mockClear();
      attempt = 1;
      click(batch());
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([api.id, web.id].sort());
      const result = t("missions.fleet.controlResult", { action: label, succeeded: partial ? 1 : 2, failed: partial ? 1 : 0 });
      expect(summary()).toBe(result);
      expect(batch()).toBeNull();
      expect(ui.container.textContent).toContain(t("missions.fleet.hiddenControlErrors", { count: 2 }));
      click(ui.container.querySelector(".mission-list-reset"));
      expect(batch()?.textContent).toBe(t("missions.fleet.retryBatchWithDeferred", {
        action: label, count: partial ? 3 : 2, deferred: 2,
      }));
      expect(batch()?.getAttribute("aria-description")).not.toContain(api.id);
      attempt = 2;
      if (partial) {
        click(ui.container.querySelector(`[data-fleet-retry][aria-label*="${db.id}"]`));
        await flushAsync();
        expect(summary()).toBe(result);
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatchWithDeferred", { action: label, count: 2, deferred: 1 }));
      }
      const reads = fake.listCalls.length;
      control.mockClear();
      click(batch());
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([partial ? web.id : db.id, logs.id].sort());
      expect(control.mock.calls.every(([p]) => p.action === action)).toBe(true);
      expect(fake.listCalls).toHaveLength(reads + 1);
      expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 2, failed: 0 }));
      expect(ui.container.querySelector("[data-fleet-retry], [data-fleet-retry-batch]")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("검색 중 새 페이지 제어를 시작하면 이전 재시도에서 남겨 둔 실패를 새 일괄 대상에 섞지 않는다", async () => {
    const missions = ["Deploy API", "Deploy UI", "Backup DB", "Backup logs"].map(title => fakeMission({ title }));
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError("INTERNAL", mission_id);
    });
    installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
    const pausePage = () => click(ui.container.querySelector("[data-testid=fleet-pause]"));
    try {
      await flushAsync();
      pausePage();
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      click(batch());
      await flushAsync();
      setValue(search, "");
      expect(batch()?.textContent).toBe(t("missions.fleet.retryBatchWithDeferred", {
        action: t("missions.control.pause"), count: 4, deferred: 2,
      }));
      setValue(search, "Deploy");
      pausePage();
      await flushAsync();
      setValue(search, "");
      expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(4);
      expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: t("missions.control.pause"), count: 2 }));
      control.mockClear();
      click(batch());
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(missions.slice(0, 2).map(m => m.id).sort());
    } finally { ui.unmount(); }
  });

  it.each([["pause", "running"], ["resume", "paused"]] as const)(
    "일괄 %s 실패 후 개별 재시도의 진행·실패·성공에 따라 남은 대상만 다시 요청한다", async (action, state) => {
      const missions = ["API", "UI", "DB"].map(title => fakeMission({ title, state }));
      const [first, second, third] = missions;
      let succeed = false;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (!succeed) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
      const retry = () => ui.container.querySelector(`[data-fleet-retry][aria-label*="${first.id}"]`);
      const summary = () => ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent;
      const pendingRetry = () => ui.container.querySelector('.fleet-control-result[aria-live="polite"] [data-fleet-retrying]');
      const label = t(`missions.control.${action}`);
      const original = t("missions.fleet.controlResult", { action: label, succeeded: 0, failed: 3 });
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
        await flushAsync();
        expect(summary()).toBe(original);
        control.mockClear();
        click(retry());
        expect(pendingRetry()?.textContent).toBe(`API · repo · ${t("missions.fleet.controlRetryPending", { action: label })}`);
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 2 }));
        expect(batch()?.getAttribute("aria-description")).not.toContain(first.id);
        expect(summary()).toBe(original);
        await flushAsync();
        expect(pendingRetry()).toBeNull();
        expect(summary()).toBe(original);
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 3 }));
        succeed = true;
        click(retry());
        expect(pendingRetry()?.getAttribute("data-fleet-retrying")).toBe(first.id);
        await flushAsync();
        expect(pendingRetry()).toBeNull();
        expect(retry()).toBeNull();
        expect(summary()).toBe([original, t("missions.fleet.controlRecovered", { count: 1 })].join(" · "));
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 2 }));
        expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([first.id, first.id]);
        control.mockClear();
        click(batch());
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([second.id, third.id].sort());
        expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 2, failed: 0 }));
        expect(batch()).toBeNull();
      } finally { ui.unmount(); }
    },
  );

  it("개별 재시도와 일괄 재시도가 겹치면 개별 대상만 표시하고 연결이 끊기면 미확인 요청을 모두 표시한다", async () => {
    const missions = Array.from({ length: 3 }, () => fakeMission({ title: "Deploy", repository_path: "/work/api" }));
    const [first] = missions;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let retrying = false;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (!retrying) throw new RpcClientError("INTERNAL", "failed");
      await pending;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const client = installListClient(missions, [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      click(ui.container.querySelector("[data-selected-action=pause]"));
      await flushAsync();
      const reads = client.listCalls.length;
      retrying = true;
      control.mockClear();
      click(ui.container.querySelector(`[data-fleet-retry][aria-label*="${first.id}"]`));
      click(ui.container.querySelector("[data-fleet-retry-batch]"));
      const live = ui.container.querySelector('.fleet-control-result[aria-live="polite"]')!;
      const visible = () => [...live.children].filter(row => !row.classList.contains("mission-list-result-count"));
      const action = t("missions.control.pause");
      expect(visible()).toHaveLength(1);
      expect(visible()[0].textContent).toBe(`Deploy · /work/api · ${first.id} · ${t("missions.fleet.controlRetryPending", { action })}`);
      expect(live.children).toHaveLength(3);
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual(missions.map(m => m.id).sort());
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(visible()).toHaveLength(3);
      expect(live.querySelector("[data-fleet-retrying]")).toBeNull();
      for (const row of visible()) expect(row.textContent).toContain(t("missions.control.resultUnconfirmed", { action }));
      await act(async () => { finish(); await pending; });
      await flushAsync();
      expect(live.textContent).toBe("");
      expect(control).toHaveBeenCalledTimes(3);
      expect(client.listCalls).toHaveLength(reads);
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("상태 변경으로 해소된 %s 오류와 같은 작업의 새 개별 실패를 일괄 재시도에 섞지 않는다",
    async (action, state, changed) => {
      const missions = ["API", "UI", "DB"].map(title => fakeMission({ title, state }));
      const [first, second, third] = missions;
      let succeed = false;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (!succeed) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
      });
      installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
      const individual = () => ui.container.querySelector(`[data-fleet-retry][aria-label*="${first.id}"]`);
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
        await flushAsync();
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(3);
        act(() => upsertMissionSummaries([{ ...first, state: changed, revision: "6" }]));
        expect(individual()).toBeNull();
        act(() => upsertMissionSummaries([{ ...first, revision: "7" }]));
        toggle();
        click(ui.container.querySelector(`[data-mission-id="${first.id}"] .mission-list-toggle`));
        await flushAsync();
        toggle();
        expect(individual()).not.toBeNull();
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: t(`missions.control.${action}`), count: 2 }));
        expect(batch()?.getAttribute("aria-description")).not.toContain(first.id);
        succeed = true;
        control.mockClear();
        click(batch());
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([second.id, third.id].sort());
        expect(individual()).not.toBeNull();
        expect(batch()).toBeNull();
      } finally { ui.unmount(); }
    },
  );

  it.each([true, false])("목록의 일시정지 버튼으로 이어진 실패만 개별 재시도 성공으로 집계한다 (상태 변경 %s)", async changed => {
    const mission = fakeMission();
    const control = vi.fn().mockRejectedValue(new RpcClientError("INTERNAL", "failed"));
    installListClient([mission], [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      toggle();
      if (changed) {
        act(() => upsertMissionSummaries([{ ...mission, state: "paused", revision: "6" }]));
        act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      }
      click(ui.container.querySelector(".mission-list-toggle"));
      await flushAsync();
      toggle();
      control.mockResolvedValueOnce({ mission_id: mission.id, revision: "8", event_seq: "8", entity_ids: [] });
      click(ui.container.querySelector("[data-fleet-retry]"));
      await flushAsync();
      const result = t("missions.fleet.controlResult", { action: t("missions.control.pause"), succeeded: 0, failed: 1 });
      expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe(
        changed ? result : [result, t("missions.fleet.controlRecovered", { count: 1 })].join(" · "),
      );
      expect(ui.container.querySelector("[data-fleet-retry]")).toBeNull();
      expect(control).toHaveBeenCalledTimes(3);
    } finally { ui.unmount(); }
  });

  it.each([["pause", "running"], ["resume", "paused"]] as const)(
    "일괄 %s의 마지막 응답 전에 목록에서 복구한 작업은 진행률과 최종 결과에 한 번만 반영한다", async (action, state) => {
      const missions = ["API", "UI", "DB", "Logs"].map(title => fakeMission({ title, state }));
      const [first, second, third, slow] = missions;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const attempted = new Set<string>();
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (!attempted.has(mission_id)) {
          attempted.add(mission_id);
          if (mission_id === slow.id) await pending;
          throw new RpcClientError("INTERNAL", "failed");
        }
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const summary = () => ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent;
      const batch = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]");
      const label = t(`missions.control.${action}`);
      const recovered = t("missions.fleet.controlRecovered", { count: 2 });
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
        await flushAsync();
        expect(batch()).toBeNull();
        expect(ui.container.querySelectorAll("[data-fleet-retry]:disabled")).toHaveLength(3);
        toggle();
        click(ui.container.querySelector(`.mission-list-row[data-mission-id="${first.id}"] [data-action=retry]`));
        click(ui.container.querySelector(`.mission-list-row[data-mission-id="${second.id}"] .mission-list-toggle`));
        await flushAsync();
        toggle();
        expect(summary()).toBe([
          t("missions.fleet.controlProgress", { action: label, count: 4, processed: 3, succeeded: 0, failed: 3 }), recovered,
        ].join(" · "));
        expect(control).toHaveBeenCalledTimes(6);
        await act(async () => release());
        await flushAsync();
        expect(summary()).toBe([
          t("missions.fleet.controlResult", { action: label, succeeded: 0, failed: 4 }), recovered,
        ].join(" · "));
        expect(batch()?.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 2 }));
        control.mockClear();
        click(batch());
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([third.id, slow.id].sort());
        expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 2, failed: 0 }));
      } finally { release(); ui.unmount(); }
    },
  );

  it.each(["응답 전", "응답 후"])("목록에서 두 건을 동시에 재시도한 뒤 %s 관제로 돌아오면 진행 상태와 개별 성공 건수를 표시한다", async timing => {
    const missions = [fakeMission(), fakeMission(), fakeMission()];
    let succeed = false;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (!succeed) throw new RpcClientError("INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      toggle();
      succeed = true;
      const secondTrigger = timing === "응답 전" ? ".mission-list-toggle" : "[data-action=retry]";
      click(ui.container.querySelector(`.mission-list-row[data-mission-id="${missions[0].id}"] [data-action=retry]`));
      click(ui.container.querySelector(`.mission-list-row[data-mission-id="${missions[1].id}"] ${secondTrigger}`));
      expect(ui.container.querySelector("[data-fleet-retrying]")).toBeNull();
      if (timing === "응답 전") {
        toggle();
        expect([...ui.container.querySelectorAll("[data-fleet-retrying]")].map(row => row.getAttribute("data-fleet-retrying")).sort())
          .toEqual(missions.slice(0, 2).map(m => m.id).sort());
      }
      await flushAsync();
      if (timing === "응답 후") toggle();
      expect(ui.container.querySelector("[data-fleet-retrying]")).toBeNull();
      expect(control).toHaveBeenCalledTimes(5);
      expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe([
        t("missions.fleet.controlResult", { action: t("missions.control.pause"), succeeded: 0, failed: 3 }),
        t("missions.fleet.controlRecovered", { count: 2 }),
      ].join(" · "));
      expect(ui.container.querySelector("[data-fleet-retry-batch]")).toBeNull();
      expect(ui.container.querySelector("[data-fleet-retry]")?.getAttribute("aria-label")).toContain(missions[2].id);
    } finally { ui.unmount(); }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("일괄 %s 충돌 후 상태가 바뀌었다 돌아온 작업은 건너뛰고 제목만 바뀐 작업은 재전송한다",
    async (action, state, changed) => {
      const restored = fakeMission({ title: "API", state });
      const renamed = fakeMission({ title: "UI", state });
      const control = vi.fn(async ({ mission_id, expected_revision }: MissionControlParams) => {
        if (expected_revision === "5") throw new RpcClientError("REVISION_CONFLICT", "changed");
        return { mission_id, revision: "8", event_seq: "8", entity_ids: [] };
      });
      installListClient([restored, renamed], [], {
        missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      const originalSync = useMissionStore.getState().syncMission;
      const sync = vi.fn(async (id: string) => {
        if (id === restored.id) {
          upsertMissionSummaries([{ ...restored, state: changed, revision: "6" }]);
          upsertMissionSummaries([{ ...restored, revision: "7" }]);
        } else {
          upsertMissionSummaries([{ ...renamed, title: "UI v2", revision: "7" }]);
        }
      });
      useMissionStore.setState({ syncMission: sync });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
        await flushAsync();
        expect(sync.mock.calls.map(([id]) => id).sort()).toEqual([restored.id, renamed.id].sort());
        const revisions = (id: string) => control.mock.calls
          .filter(([p]) => p.mission_id === id && p.action === action)
          .map(([p]) => p.expected_revision);
        expect(revisions(restored.id)).toEqual(["5"]);
        expect(revisions(renamed.id)).toEqual(["5", "7"]);
        expect(ui.container.querySelector("[data-fleet-inspect-error]")).toBeNull();
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe(
          t("missions.fleet.controlResult", { action: t(`missions.control.${action}`), succeeded: 1, failed: 1 }),
        );
      } finally {
        ui.unmount();
        useMissionStore.setState({ syncMission: originalSync });
      }
    },
  );

  it("한 번의 화면 갱신 사이에 일시정지 후 재개한 작업은 기존 오류와 늦은 오류를 모두 지운다", async () => {
    const missions = ["API", "UI", "DB"].map(title => fakeMission({ title }));
    const [failed, pending, unchanged] = missions;
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (mission_id === pending.id) await wait;
      throw new RpcClientError("INTERNAL", "failed");
    });
    installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const errors = () => [...ui.container.querySelectorAll<HTMLElement>("[data-fleet-inspect-error]")]
      .map(button => button.dataset.fleetInspectError).sort();
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      expect(errors()).toEqual([failed.id, unchanged.id].sort());
      act(() => {
        upsertMissionSummaries([failed, pending].map(m => ({ ...m, state: "paused" as const, revision: "6" })));
        upsertMissionSummaries(missions.map(m => ({ ...m, revision: "7" })));
      });
      expect(errors()).toEqual([unchanged.id]);
      await act(async () => release());
      await flushAsync();
      expect(errors()).toEqual([unchanged.id]);
      expect(ui.container.querySelector("[data-fleet-retry-batch]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe(
        t("missions.fleet.controlResult", { action: t("missions.control.pause"), succeeded: 0, failed: 3 }),
      );
      expect(control).toHaveBeenCalledTimes(3);
    } finally { release(); ui.unmount(); }
  });

  it.each([
    ["pause", "running", "응답 후"],
    ["resume", "paused", "응답 전"],
  ] as const)("일괄 %s 실패 %s에 목록에서 빠졌다 돌아온 작업에는 이전 오류와 재시도를 복원하지 않는다",
    async (action, state, timing) => {
      const missions = ["API", "UI", "DB"].map(title => fakeMission({ title, state }));
      const [first, second, third] = missions;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let retrying = false;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (!retrying) {
          if (mission_id === first.id && timing === "응답 전") await pending;
          throw new RpcClientError("INTERNAL", "failed");
        }
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      const fake = installListClient(missions, [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const refresh = async () => {
        click([...ui.container.querySelectorAll(".mission-list-header button")].find(button => button.textContent === t("missions.result.refresh"))!);
        await flushAsync();
      };
      const card = () => ui.container.querySelector(`[data-card-id="${first.id}"]`);
      try {
        await flushAsync();
        click(ui.container.querySelector(`[data-testid=fleet-${action}]`));
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(3);
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(timing === "응답 전" ? 2 : 3);
        fake.lists.active = [second, third];
        await refresh();
        expect(card()).toBeNull();
        fake.lists.active = missions;
        await refresh();
        expect(card()).not.toBeNull();
        await act(async () => release());
        await flushAsync();
        expect(ui.container.querySelector(`[data-fleet-inspect-error="${first.id}"]`)).toBeNull();
        expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(2);
        const label = t(`missions.control.${action}`);
        expect(ui.container.querySelector("[data-testid=fleet-control-result]")?.textContent).toBe(
          t("missions.fleet.controlResult", { action: label, succeeded: 0, failed: 3 }),
        );
        const batch = ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]")!;
        expect(batch.textContent).toBe(t("missions.fleet.retryBatch", { action: label, count: 2 }));
        expect(batch.getAttribute("aria-description")).not.toContain(first.id);
        retrying = true;
        control.mockClear();
        click(batch);
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([second.id, third.id].sort());
      } finally { release(); ui.unmount(); }
    },
  );

  it("보관함 조회와 관제 새로고침은 서로 다른 목록의 재시도 대상을 지우지 않는다", async () => {
    const active = fakeMission({ state: "running" });
    const archived = fakeMission({ state: "completed", phase: "done", archived_at: "2026-09-13T02:00:00Z" });
    const control = vi.fn().mockRejectedValue(new RpcClientError("INTERNAL", "failed"));
    installListClient([active], [archived], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const toggle = () => click(ui.container.querySelector("[data-testid=toggle-fleet]"));
    const archive = () => click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
    try {
      await flushAsync();
      click(ui.container.querySelector(".mission-list-toggle"));
      await flushAsync();
      archive();
      await flushAsync();
      click(ui.container.querySelector(".mission-list-unarchive"));
      await flushAsync();
      toggle();
      click([...ui.container.querySelectorAll(".mission-list-header button")].find(button => button.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(ui.container.querySelector("[data-fleet-retry]")?.getAttribute("aria-label")).toContain(active.id);
      toggle();
      archive();
      await flushAsync();
      expect(ui.container.querySelector(`.mission-list-row[data-mission-id="${archived.id}"] [data-action=retry]`)).not.toBeNull();
    } finally { ui.unmount(); }
  });

  it("일괄 재시도를 누르는 동안 세 건이 두 건으로 줄면 다음 클릭에서만 남은 두 건을 재시도한다", async () => {
    const a = fakeMission(), b = fakeMission(), c = fakeMission();
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError("INTERNAL", mission_id);
    });
    installListClient([a, b, c], [], { missionControl: control });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(3);
      control.mockClear();
      const button = ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]")!;
      act(() => button.focus());
      const release = holdFleetButton(button, "포인터");
      act(() => upsertMissionSummaries([{ ...a, state: "paused", revision: "6" }]));
      release();
      expect(control).not.toHaveBeenCalled();
      expect(document.activeElement).toBe(button);
      expect(ui.container.textContent).toContain(t("missions.error.stale"));
      click(button);
      expect(control.mock.calls.map(([p]) => p.mission_id).sort()).toEqual([b.id, c.id].sort());
      await flushAsync();
    } finally { ui.unmount(); }
  });

  it("일괄 재시도 대상이 실시간 갱신으로 한 건만 남으면 검색창으로 복귀하고 개별 요청만 허용한다", async () => {
    const a = fakeMission(), b = fakeMission();
    const control = vi.fn(async () => { throw new RpcClientError("INTERNAL", "failed"); });
    installListClient([a, b], [], { missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-pause]"));
      await flushAsync();
      const batch = ui.container.querySelector<HTMLButtonElement>("[data-fleet-retry-batch]")!;
      act(() => batch.focus());
      act(() => upsertMissionSummaries([{ ...a, state: "paused", revision: "6" }]));
      expect(batch.isConnected).toBe(false);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-list-search"));
      expect(ui.container.querySelectorAll("[data-fleet-retry]")).toHaveLength(1);
      expect(ui.container.querySelector("[data-fleet-retry]")?.getAttribute("aria-label")).toContain(b.id);
      expect(control).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it.each(["새 그룹", "기존 그룹", "일괄 제어"])("오류 상세를 탐색해도 %s 작업을 이어가고 검색에서 빠진 선택은 복원하지 않는다", async mode => {
    const key = "iyagi.missionGroups.v1." + loadedProjectId();
    const before = localStorage.getItem(key);
    const failed = fakeMission({ title: "Build web" });
    const keep = fakeMission({ title: "Build API" });
    const remove = fakeMission({ title: "Backup" });
    const original = [{ id: "ops", name: "Operations", members: [failed.id] }];
    localStorage.setItem(key, JSON.stringify(original));
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (mission_id === failed.id) throw new RpcClientError("INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient([failed, keep, remove], [], {
      missionControl: control, missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${m.id}"]`)!;
    const select = () => click(ui.container.querySelector(".fleet-selection button"));
    const pause = () => click(ui.container.querySelector("[data-selected-action=pause]"));
    try {
      await flushAsync();
      select();
      click(card(failed));
      pause();
      await flushAsync();
      control.mockClear();
      select();
      click(card(keep));
      click(card(remove));
      if (mode !== "일괄 제어") click(ui.container.querySelector("[data-group-selection]"));
      const editor = ui.container.querySelector(".mission-group-assignment");
      if (mode === "새 그룹") setValue(editor!.querySelector("input")!, "Release");
      if (mode === "기존 그룹") setValue(editor!.querySelector("select")!, "ops");
      const detail = ui.container.querySelector<HTMLButtonElement>("[data-fleet-inspect-error]")!;
      act(() => detail.focus());
      click(detail);
      expect(ui.container.querySelector(".fleet-selection[hidden]")).not.toBeNull();
      expect(card(keep).hasAttribute("aria-pressed")).toBe(false);
      click(card(keep));
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(keep.title);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      act(() => search.focus());
      setValue(search, "Build");
      setValue(search, "");
      act(() => card(keep).focus());
      pressKey(card(keep), "Escape");
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      expect(document.activeElement).toBe(card(keep));
      expect(ui.container.querySelector(".fleet-selection:not([hidden])")).not.toBeNull();
      expect(card(keep).getAttribute("aria-pressed")).toBe("true");
      expect(card(remove).getAttribute("aria-pressed")).toBe("false");
      expect(card(failed).getAttribute("aria-pressed")).toBe("false");
      expect(control).not.toHaveBeenCalled();
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual(original);
      if (mode === "일괄 제어") {
        pause();
        await flushAsync();
        expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([keep.id]);
      } else {
        expect(ui.container.querySelector(".mission-group-assignment")).toBe(editor);
        if (mode === "새 그룹") expect(editor!.querySelector("input")?.value).toBe("Release");
        else expect(editor!.querySelector("select")?.value).toBe("ops");
        click(editor!.querySelector(".primary"));
        const saved = JSON.parse(localStorage.getItem(key)!);
        if (mode === "새 그룹") expect(saved[1]).toMatchObject({ name: "Release", members: [keep.id] });
        else expect(saved[0].members).toEqual([failed.id, keep.id]);
        expect(control).not.toHaveBeenCalled();
      }
    } finally {
      ui.unmount();
      if (before === null) localStorage.removeItem(key);
      else localStorage.setItem(key, before);
    }
  });

  it("로그인 실패 바로가기는 검색 범위의 인증 오류와 안내를 연결하고 해소되면 남은 실패로 초점을 돌린다", async () => {
    const login = fakeMission({ title: "Deploy API" });
    const hidden = fakeMission({ title: "Backup" });
    const retry = fakeMission({ title: "Deploy UI" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      throw new RpcClientError(mission_id === retry.id ? "INTERNAL" : "AUTH_REQUIRED", "failed");
    });
    const client = installListClient([retry, login, hidden], [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const shortcut = () => ui.container.querySelector<HTMLButtonElement>("[data-fleet-jump-kind=login]");
    const detail = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-fleet-inspect-error="${m.id}"]`)!;
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      click(ui.container.querySelector("[data-selected-action=pause]"));
      await flushAsync();
      const reads = client.listCalls.length;
      expect(shortcut()?.textContent).toBe(t("missions.fleet.viewLoginErrors", { count: 2 }));
      click(ui.container.querySelector(`[data-fleet-next-kind="${hidden.id}"]`));
      expect(document.activeElement).toBe(detail(login));
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      expect(shortcut()?.textContent).toBe(t("missions.fleet.viewLoginErrors", { count: 1 }));
      expect(ui.container.querySelector("[data-fleet-next-kind]")).toBeNull();
      expect(ui.container.querySelector("[data-fleet-retry-batch]")).toBeNull();
      click(shortcut());
      expect(document.activeElement).toBe(detail(login));
      const help = ui.container.querySelector(".mission-error-login")!;
      expect(detail(login).getAttribute("aria-describedby")?.split(" ")).toContain(help.id);
      expect(detail(retry).getAttribute("aria-describedby")?.split(" ")).not.toContain(help.id);
      act(() => shortcut()!.focus());
      act(() => upsertMissionSummaries([{ ...login, state: "paused", revision: "6" }]));
      expect(shortcut()).toBeNull();
      expect(help.isConnected).toBe(false);
      expect(document.activeElement).toBe(ui.container.querySelector("[data-fleet-jump-errors]"));
      expect(search.value).toBe("Deploy");
      expect(control).toHaveBeenCalledTimes(3);
      expect(client.listCalls).toHaveLength(reads);
    } finally { ui.unmount(); }
  });

  it("관제 인증 오류는 로그인 안내를 한 번만 번역해 표시하고 선택한 작업만 개별 재시도한다", async () => {
    const a = fakeMission(), b = fakeMission();
    let signedIn = false;
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (!signedIn) throw new RpcClientError("AUTH_REQUIRED", "login required");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const client = installListClient([a, b], [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    const original = useI18nStore.getState().language;
    useI18nStore.setState({ language: "ko" });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(ui.container.querySelector("[data-select-shown]"));
      click(ui.container.querySelector("[data-selected-action=pause]"));
      await flushAsync();
      const reads = client.listCalls.length;
      expect(ui.container.querySelectorAll(".mission-error-login")).toHaveLength(1);
      expect(ui.container.querySelector("[data-fleet-retry-batch]")).toBeNull();
      act(() => useI18nStore.setState({ language: "en" }));
      await flushAsync();
      expect(ui.container.querySelector(".mission-error-login")?.textContent).toBe(t("missions.error.loginHelp"));
      expect(ui.container.querySelectorAll(".fleet-control-error")).toHaveLength(2);
      for (const alert of ui.container.querySelectorAll(".fleet-control-error")) {
        expect(alert.textContent).toContain(t("missions.error.code.authRequired"));
      }
      expect(client.listCalls).toHaveLength(reads);
      expect(control).toHaveBeenCalledTimes(2);
      signedIn = true;
      const retry = ui.container.querySelector(`[data-fleet-retry][aria-label*="${b.id}"]`)!;
      expect(retry.getAttribute("aria-description")).toContain(t("missions.error.loginHelp"));
      expect(retry.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)))
        .toContain(ui.container.querySelector(".mission-error-login"));
      click(retry);
      await flushAsync();
      expect(control).toHaveBeenCalledTimes(3);
      expect(control.mock.calls[2][0]).toMatchObject({ mission_id: b.id, action: "pause" });
      expect(ui.container.querySelector("[data-fleet-inspect-error]")?.getAttribute("data-fleet-inspect-error")).toBe(a.id);
      expect(ui.container.querySelectorAll(".fleet-control-error")).toHaveLength(1);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: original });
    }
  });

  it.each(["카드", "페이지 관리"])("%s 제어 오류에서 동명 작업의 상세만 열고 닫으면 기존 위치와 초점을 복원한다", async mode => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({
      id: "deploy-" + i, title: "Deploy", repository_path: `/team-${i}/app`,
    }));
    const target = missions[1];
    const manage = mode === "페이지 관리";
    const progress = vi.fn(async () => ({ items: [] }));
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (mission_id === target.id) throw new RpcClientError(manage ? "POLICY_DENIED" : "INTERNAL", "failed");
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient(missions, [], {
      missionControl: control, missionProgress: progress, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const pageCard = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")?.getAttribute("data-mission-id");
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      setValue(search, "Deploy");
      if (manage) {
        click(ui.container.querySelector("[data-testid=fleet-manage]"));
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
      } else {
        click(ui.container.querySelector(".fleet-selection button"));
        click(ui.container.querySelector(`[data-card-id="${target.id}"]`));
        click(ui.container.querySelector("[data-selected-action=pause]"));
      }
      await flushAsync();
      if (manage) {
        click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
        expect(pageCard()).toBe(missions[6].id);
      }
      const alert = ui.container.querySelector(".fleet-control-error")!;
      expect(alert.textContent).toContain(target.repository_path);
      expect(!!alert.querySelector("[data-fleet-retry]")).toBe(!manage);
      const detail = alert.querySelector<HTMLButtonElement>("[data-fleet-inspect-error]")!;
      expect(detail.getAttribute("aria-label")).toContain(target.id);
      expect(detail.getAttribute("aria-description")).toBe(target.repository_path);
      control.mockClear();
      progress.mockClear();
      act(() => detail.focus());
      click(detail);
      await flushAsync();
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      expect(document.activeElement).toBe(panel);
      expect(panel.textContent).toContain(target.repository_path);
      expect(panel.textContent).toContain(target.id);
      expect(detail.getAttribute("aria-expanded")).toBe("true");
      expect(detail.getAttribute("aria-controls")).toBe(panel.id);
      if (manage) {
        expect(ui.container.querySelector(".mission-map")).toBeNull();
        expect(progress).not.toHaveBeenCalled();
        act(() => search.focus());
        expect(search.getAttribute("aria-describedby")?.split(" ").map(id => document.getElementById(id)?.textContent))
          .toContain([t("missions.fleet.enterDetailHint"), t("missions.fleet.switchHint")].join(" "));
        pressKey(search, "ArrowDown", { keyCode: 229 });
        expect(document.activeElement).toBe(search);
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(panel);
      }
      pressKey(panel, "Escape");
      expect(document.activeElement).toBe(detail);
      expect(detail.getAttribute("aria-expanded")).toBe("false");
      expect(detail.hasAttribute("aria-controls")).toBe(false);
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      expect(search.value).toBe("Deploy");
      if (manage) expect(pageCard()).toBe(missions[6].id);
      act(() => upsertMissionSummaries([{ ...target, revision: "6", state: "paused" }]));
      expect(detail.isConnected).toBe(false);
      expect(document.activeElement).toBe(search);
      expect(control).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["Esc", "닫기", "현재 작업 제외", "처음과 현재 작업 제외", "모두 해소", "검색창 유지"] as const)(
    "페이지 관리에서 다른 작업의 상세로 이동한 뒤 오류가 해소되면 초점을 복원한다 · %s", async mode => {
      const missions = ["a", "b", "c"].map(id => fakeMission({ id, title: "Deploy " + id }));
      const control = vi.fn(async () => { throw new RpcClientError("INTERNAL", "failed"); });
      installListClient(missions, [], {
        missionControl: control, missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const resolveFailures = (...items: Mission[]) => act(() => upsertMissionSummaries(
        items.map(m => ({ ...m, state: "paused", revision: "6" })),
      ));
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
        click(ui.container.querySelector("[data-testid=fleet-manage]"));
        click(ui.container.querySelector("[data-testid=fleet-pause]"));
        await flushAsync();
        const detail = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-fleet-inspect-error="${id}"]`)!;
        const origin = detail("a");
        click(origin);
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
        pressKey(panel, "ArrowRight");
        pressKey(panel, "ArrowRight");
        expect(panel.querySelector("h3")?.textContent).toBe(missions[2].title);
        expect(detail("c").getAttribute("aria-expanded")).toBe("true");
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        if (mode === "Esc" || mode === "닫기") {
          resolveFailures(missions[0]);
          expect(origin.isConnected).toBe(false);
          expect(document.activeElement).toBe(panel);
          if (mode === "Esc") pressKey(panel, "Escape");
          else click([...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.common.close"))!);
          // B가 원래 순번을 차지해도 현재 상세의 C로 돌아간다.
          expect(document.activeElement).toBe(detail("c"));
        } else if (mode === "처음과 현재 작업 제외") {
          resolveFailures(missions[0], missions[2]);
          expect(document.activeElement).toBe(detail("b"));
        } else if (mode === "모두 해소") {
          resolveFailures(...missions);
          expect(document.activeElement).toBe(search);
        } else {
          if (mode === "검색창 유지") act(() => search.focus());
          resolveFailures(missions[2]);
          expect(document.activeElement).toBe(mode === "검색창 유지" ? search : origin);
        }
        expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
        expect(control).toHaveBeenCalledTimes(3);
      } finally { ui.unmount(); }
    },
  );

  it.each([["카드", "pause", "running"], ["페이지 관리", "resume", "paused"]] as const)(
    "%s에서 상세를 연 채 %s 재시도가 다시 실패하면 Esc로 같은 작업의 새 오류 버튼에 돌아간다", async (mode, action, state) => {
      const other = fakeMission({ title: "Deploy", state, repository_path: "/api" });
      const target = fakeMission({ title: "Deploy", state, repository_path: "/web" });
      const control = vi.fn(async (_params: MissionControlParams) => { throw new RpcClientError("INTERNAL", "failed"); });
      installListClient([other, target], [], {
        missionControl: control, missionProgress: async () => ({ items: [] }),
        missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const detail = () => ui.container.querySelector<HTMLButtonElement>(`[data-fleet-inspect-error="${target.id}"]`)!;
      try {
        await flushAsync();
        if (mode === "페이지 관리") {
          click(ui.container.querySelector("[data-testid=fleet-manage]"));
          click(ui.container.querySelector(`[data-testid="fleet-${action}"]`));
        } else {
          click(ui.container.querySelector(".fleet-selection button"));
          click(ui.container.querySelector("[data-select-shown]"));
          click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        }
        await flushAsync();
        expect(ui.container.querySelectorAll("[data-fleet-inspect-error]")).toHaveLength(2);
        const opener = detail();
        click(opener);
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
        const retry = opener.closest(".fleet-control-error")!.querySelector<HTMLButtonElement>("[data-fleet-retry]")!;
        control.mockClear();
        act(() => retry.focus());
        click(retry);
        expect(opener.isConnected).toBe(false);
        expect(document.activeElement).toBe(panel);
        await flushAsync();
        expect(control).toHaveBeenCalledTimes(1);
        expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: target.id, action }));
        expect(document.activeElement).toBe(panel);
        expect(detail().getAttribute("aria-expanded")).toBe("true");
        pressKey(panel, "Escape");
        expect(document.activeElement).toBe(detail());
        expect(detail().getAttribute("aria-expanded")).toBe("false");
        expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      } finally { ui.unmount(); }
    },
  );

  it.each(["cards", "status", "repository", "groups", "spaces"] as const)(
    "카드 제어 실패를 %s 보기에서 재시도하면 실패한 작업에만 요청하고 그 작업에 초점을 둔다", async view => {
      const a = fakeMission({ title: "배포" });
      const b = fakeMission({ title: "배포" });
      let fail = true;
      const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
        if (fail && mission_id === b.id) throw new RpcClientError("INTERNAL", "failed");
        return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
      });
      installListClient([a, b], [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        click(ui.container.querySelector(".fleet-selection button"));
        for (const card of ui.container.querySelectorAll("[data-card-id]")) click(card);
        click(ui.container.querySelector("[data-selected-action=pause]"));
        await flushAsync();
        if (view !== "cards") {
          click([...ui.container.querySelectorAll(".mission-map header button")].find(button => button.textContent === t(`missions.map.${view}`))!);
          if (view === "spaces") await act(async () => { await vi.dynamicImportSettled(); });
        }
        const target = ui.container.querySelector(
          `[data-card-id="${b.id}"], [data-map-id="${b.id}"], [data-group-mission="${b.id}"], [data-space-id="${b.id}"]`,
        );
        expect(target).not.toBeNull();
        const retry = ui.container.querySelector<HTMLButtonElement>('[role="alert"] button')!;
        expect(retry.getAttribute("aria-label")).toContain(b.id);
        fail = false;
        control.mockClear();
        act(() => retry.focus());
        click(retry);
        expect(document.activeElement).toBe(target);
        await flushAsync();
        expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([[b.id, "pause"]]);
        expect(ui.container.querySelector('[role="alert"] button')).toBeNull();
      } finally { ui.unmount(); }
    },
  );

  it.each([
    ["pause", "running", "resume", "paused"],
    ["resume", "paused", "pause", "running"],
  ] as const)("일괄 %s 대상에서 빠진 카드만 선택을 유지하고 보기 전환 후에도 그 카드만 제어한다",
    async (action, state, followUp, otherState) => {
      const target = fakeMission({ title: "Release API", state });
      const kept = fakeMission({ title: "Release UI", state: otherState });
      const filtered = fakeMission({ title: "Backup", state: otherState });
      const client = installListClient([target, kept, filtered], [], { missionProgress: async () => ({ items: [] }) });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const selected = () => [...ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id][aria-pressed=true]")]
        .map(card => card.dataset.cardId);
      const targets = (key: "pause" | "resume") => [...ui.container.querySelectorAll<HTMLButtonElement>(`[data-control-target="${key}"]`)]
        .map(card => card.dataset.cardId);
      const view = (key: "status" | "cards") => click([...ui.container.querySelectorAll(".mission-map header button")]
        .find(button => button.textContent === t(`missions.map.${key}`))!);
      try {
        await flushAsync();
        const select = ui.container.querySelector<HTMLButtonElement>(".fleet-selection button")!;
        click(select);
        click(ui.container.querySelector("[data-select-shown]"));
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        setValue(search, "Release");
        setValue(search, "");
        expect(selected().sort()).toEqual([target.id, kept.id].sort());
        expect(targets(action)).toEqual([target.id]);
        expect(targets(followUp)).toEqual([kept.id]);
        client.lists.active = [{ ...target, state: otherState, revision: "6" }, kept, filtered];
        click(ui.container.querySelector(`[data-selected-action="${action}"]`));
        expect(document.activeElement).toBe(select);
        expect(selected()).toEqual([kept.id]);
        await flushAsync();
        expect(client.controlCalls.map(c => [c.mission_id, c.action])).toEqual([[target.id, action]]);

        view("status");
        view("cards");
        expect(selected()).toEqual([kept.id]);
        expect(targets(action)).toEqual([]);
        expect(targets(followUp)).toEqual([kept.id]);
        const notice = t("missions.fleet.selectionKept", { count: 1 });
        expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent).toBe(notice);
        const next = ui.container.querySelector<HTMLButtonElement>(`[data-selected-action="${followUp}"]`)!;
        expect(next.title).toBe([kept.title, kept.repository_path, kept.id].join(" · "));
        expect(next.getAttribute("aria-description")).toBe([notice, next.title].join(" · "));
        click(next);
        await flushAsync();
        expect(client.controlCalls.map(c => [c.mission_id, c.action])).toEqual([[target.id, action], [kept.id, followUp]]);
        expect(ui.container.querySelector("[data-selected-action]")).toBeNull();
      } finally { ui.unmount(); }
    },
  );

  it("일괄 제어 응답을 기다리며 바꾼 선택은 요청이 실패해도 그대로 유지한다", async () => {
    const target = fakeMission();
    const kept = fakeMission({ state: "paused" });
    const replacement = fakeMission({ state: "paused" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn(async (_params: MissionControlParams) => {
      await pending;
      throw new RpcClientError("INTERNAL", "failed");
    });
    installListClient([target, kept, replacement], [], { missionControl: control, missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (m: Mission) => ui.container.querySelector<HTMLButtonElement>(`[data-card-id="${m.id}"]`)!;
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      click(card(target));
      click(card(kept));
      click(ui.container.querySelector("[data-selected-action=pause]"));
      const resume = ui.container.querySelector<HTMLButtonElement>("[data-selected-action=resume]")!;
      expect(resume.disabled).toBe(true);
      click(card(kept));
      click(card(replacement));
      await act(async () => finish());
      await flushAsync();
      expect(control.mock.calls.map(([p]) => p.mission_id)).toEqual([target.id]);
      expect(ui.container.querySelector("[data-fleet-inspect-error]")?.getAttribute("data-fleet-inspect-error")).toBe(target.id);
      expect(ui.container.querySelectorAll("[data-card-id][aria-pressed=true]")).toHaveLength(1);
      expect(card(replacement).getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector(".fleet-selection [role=status]")?.textContent).toBe(t("missions.fleet.chosen", { count: 1 }));
      expect(resume.disabled).toBe(false);
      expect(resume.title).toBe([replacement.title, replacement.repository_path, replacement.id].join(" · "));
    } finally { finish(); ui.unmount(); }
  });

  it("선택한 작업 중 실행 중인 작업만 멈추고 다른 카드는 제어하지 않는다", async () => {
    const missions = [fakeMission(), fakeMission({ state: "paused" }), fakeMission()];
    const client = installListClient(missions, [], { missionProgress: async () => ({ items: [] }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-selection button"));
      for (const m of missions.slice(0, 2)) click(ui.container.querySelector(`[data-card-id="${m.id}"]`));
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      click(ui.container.querySelector("[data-selected-action=pause]"));
      await flushAsync();
      expect(client.controlCalls.map(c => [c.mission_id, c.action])).toEqual([[missions[0].id, "pause"]]);
    } finally { ui.unmount(); }
  });

  it("같은 저장소의 9개 작업을 함께 표시하고 선택한 작업의 출력만 읽으며 Esc로 카드에 돌아간다", async () => {
    const missions = Array.from({ length: 9 }, (_, i) => fakeMission({ id: "job-" + i, title: "Build " + i }));
    const missionActivity = vi.fn(async (_params: { mission_id: string }) => ({
      body_ref: null, next_offset: "0", complete: false,
    }));
    installListClient(missions, [], {
      missionActivity,
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => {
        const task = fakeTask(mission_id, "running", { title: "Task " + mission_id });
        return { entities: [{ kind: "task", value: task }, { kind: "run", value: fakeRun(mission_id, task, "running") }], next_cursor: null };
      },
    });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    const cards = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]");
    const inspector = () => ui.container.querySelector<HTMLElement>(".fleet-inspector");
    try {
      await flushAsync();
      expect(cards()).toHaveLength(9);
      expect(missionActivity).not.toHaveBeenCalled();
      const last = cards()[8];
      click(last);
      await flushAsync();
      expect(cards()).toHaveLength(9);
      expect(last.getAttribute("aria-expanded")).toBe("true");
      expect(inspector()?.textContent).toContain("Task " + last.dataset.cardId);
      expect(document.activeElement).toBe(inspector());
      const first = cards()[0];
      click(first);
      await flushAsync();
      expect(missionActivity.mock.calls.map(([params]) => params.mission_id)).toEqual([last.dataset.cardId, first.dataset.cardId]);
      expect(inspector()?.textContent).not.toContain("Task " + last.dataset.cardId);
      pressKey(inspector()!, "Escape");
      expect(inspector()).toBeNull();
      expect(document.activeElement).toBe(first);
      expect(close).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });

  it.each(["질문 열기", "AI 오피스", "팀 관제", "실행 교체"])("%s 후 복귀할 때 대화 수신자와 별도로 고정한 로그를 대조한다", async destination => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ open_decision_count: 1 });
    const builder = fakeTask(mission.id, "running", { title: "API 구현" });
    const review = fakeTask(mission.id, "running", { title: "화면 검토", role: "reviewer" });
    const a = fakeRun(mission.id, builder, "running");
    const b = fakeRun(mission.id, review, "running");
    const question = fakeDecision(mission.id, {
      affected_task_ids: [review.id], requesting_run_id: b.id,
      question_ref: await uploadMockText(client, "Which layout?"),
    });
    let replacement = false;
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: mission },
        { kind: "task" as const, value: replacement ? { ...builder, active_run_id: "new" } : builder },
        { kind: "run" as const, value: replacement ? { ...a, id: "new" } : a },
        { kind: "task" as const, value: review }, { kind: "run" as const, value: b },
        { kind: "decision" as const, value: question },
      ],
    }));
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const send = vi.spyOn(client, "missionMessage");
    const stop = startMissionSync(client);
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const picker = () => ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
    const input = () => ui.container.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]");
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      click(ui.container.querySelector(`[data-fleet-run="${a.id}"] button`));
      await flushAsync();
      setValue(input()!, "API 초안");
      setValue(picker(), b.id);
      if (destination === "팀 관제") {
        click(ui.container.querySelector(".fleet-inspector-actions .primary"));
        const origin = useMissionUiStore.getState().getUi(mission.id).boardOrigin;
        expect(origin).toEqual({ taskId: builder.id, chatRunId: a.id });
        ui.rerender(<OrchestrationBoard mission={mission} decisions={[question]} disconnected={false} returnTo={origin}
          open={vi.fn()} openTab={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} />);
        await flushAsync();
        expect(ui.container.querySelector<HTMLSelectElement>(".team-talk select")?.value).toBe(builder.id);
        expect(document.activeElement).toBe(input());
        expect(input()?.value).toBe("API 초안");
      } else if (destination === "AI 오피스") {
        click([...ui.container.querySelectorAll(".fleet-inspector-actions button")]
          .find(button => button.textContent === t("missions.office.title"))!);
      } else {
        const request = ui.container.querySelector(".fleet-open-decision");
        expect(request?.textContent).toContain("Which layout?");
        click(request);
        expect(useMissionUiStore.getState().getUi(mission.id).decisionPanelId).toBe(question.id);
        expect(useMissionUiStore.getState().getUi(mission.id).boardOrigin).toBeUndefined();
      }
      expect(missionListReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector).toEqual({
        missionId: mission.id, source: b.id, chat: { taskId: builder.id, runId: a.id },
      });
      if (destination === "팀 관제") {
        setValue(ui.container.querySelector<HTMLSelectElement>(".team-talk select")!, review.id);
        await flushAsync();
        setValue(input()!, "화면 검토 초안");
        expect(missionListReturn(useWorkbenchStore.getState())?.dashboardPosition?.inspector).toEqual({
          missionId: mission.id, source: b.id, chat: { taskId: review.id, runId: b.id },
        });
      }
      ui.rerender(<div />);
      replacement = destination === "실행 교체";
      openMissionFleet();
      ui.rerender(list);
      await flushAsync(20);
      expect(picker().value).toBe(b.id);
      if (replacement) {
        expect(input()).toBeNull();
        expect(ui.container.textContent).toContain(t("missions.fleet.previousChatEnded"));
      } else if (destination === "팀 관제") {
        expect(input()?.getAttribute("aria-label")).toContain(review.title);
        expect(input()?.value).toBe("화면 검토 초안");
      } else {
        expect(input()?.getAttribute("aria-label")).toContain(builder.title);
        expect(input()?.value).toBe("API 초안");
      }
      expect(send).not.toHaveBeenCalled();
    } finally { ui.unmount(); stop(); client.dispose(); }
  });

  it.each(["팀 관제", "AI 오피스"])("%s에서 돌아오면 저장소별 보기와 추가 필터, 선택한 작업을 복원한다", async destination => {
    const target = fakeMission({ title: "Release", repository_path: "/work/release" });
    installListClient([fakeMission(), target], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const byRepo = () => [...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t("missions.map.repository"))!;
    const node = () => ui.container.querySelector<HTMLButtonElement>(`[data-map-id="${target.id}"]`)!;
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=fleet-more-filters]"));
      click(byRepo());
      click(node());
      if (destination === "팀 관제") {
        click(ui.container.querySelector(".fleet-inspector-actions .primary"));
        expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ kind: "mission", missionId: target.id });
      } else {
        click([...ui.container.querySelectorAll(".fleet-inspector-actions button")].find(b => b.textContent === t("missions.office.title"))!);
        expect(useWorkbenchStore.getState().modal).toEqual({ kind: "ai-office", missionId: target.id });
      }
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(byRepo().getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelector("[data-testid=fleet-more-filters]")?.getAttribute("aria-expanded")).toBe("true");
      expect(node().getAttribute("aria-current")).toBe("true");
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      expect(panel.querySelector("h3")?.textContent).toBe(target.title);
      expect(document.activeElement).toBe(panel);
      pressKey(panel, "Escape");
      expect(document.activeElement).toBe(node());
    } finally { ui.unmount(); }
  });

  it.each(["팀 관제", "AI 오피스", "방에서 바로 입장"])("%s에서 돌아오면 펼친 카드와 방, 3D 방향을 복원하고 일괄 선택은 해제한다", async destination => {
    const missions = Array.from({ length: 42 }, (_, i) => fakeMission({ title: "Build " + i }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const view = (name: "cards" | "spaces") => click([...ui.container.querySelectorAll(".mission-map header button")]
      .find(button => button.textContent === t(`missions.map.${name}`))!);
    const cards = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]");
    const rooms = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-space-id]");
    const floor = () => ui.container.querySelector(".fleet-room polygon")!.getAttribute("points");
    try {
      await flushAsync();
      click(ui.container.querySelector(".fleet-more"));
      click(ui.container.querySelector(".fleet-selection button"));
      const card = cards()[40];
      act(() => card.focus());
      click(card);
      expect(card.getAttribute("aria-pressed")).toBe("true");
      view("spaces");
      await act(async () => { await vi.dynamicImportSettled(); });
      const original = floor();
      click(ui.container.querySelector(".fleet-spaces > button"));
      const rotated = floor();
      expect(rotated).not.toBe(original);
      click(ui.container.querySelector(".fleet-spaces > button:last-child"));
      const room = rooms()[32];
      expect(room.textContent).toContain(t("missions.phase.implementing"));
      act(() => room.focus());
      if (destination !== "방에서 바로 입장") click(room);
      // 스크롤된 공간이어도 탭·오피스 복귀에는 방별 ID 대조 목록이 필요 없다.
      const readScroll = vi.fn(() => 650);
      Object.defineProperty(ui.container.querySelector(".fleet-spaces")!, "scrollTop", { configurable: true, get: readScroll });
      if (destination === "팀 관제") click(ui.container.querySelector(".fleet-inspector-actions .primary"));
      else if (destination === "방에서 바로 입장") {
        expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
        expect(ui.container.querySelector(".fleet-purpose")?.textContent).toBe(t("missions.fleet.purpose"));
        expect(ui.container.querySelector(".mission-map header")?.textContent).toContain(t("missions.fleet.spaceHint"));
        const entry = ui.container.querySelectorAll<HTMLButtonElement>('[data-office-id][tabindex="0"]');
        expect(entry).toHaveLength(1);
        expect(entry[0].dataset.officeId).toBe(room.dataset.spaceId);
        act(() => entry[0].focus());
        click(entry[0]);
        expect(useWorkbenchStore.getState().modal).toEqual({ kind: "ai-office", missionId: room.dataset.spaceId });
      } else click([...ui.container.querySelectorAll(".fleet-inspector-actions button")]
        .find(button => button.textContent === t("missions.office.title"))!);
      expect(readScroll).not.toHaveBeenCalled();
      expect(missionListReturn(useWorkbenchStore.getState())?.dashboardPosition).toEqual({
        cards: { limit: 72, cursor: card.dataset.cardId },
        spaces: { limit: 48, cursor: room.dataset.spaceId, side: -1 },
      });
      if (destination === "팀 관제") {
        const target = missions.find(m => m.id === room.dataset.spaceId)!;
        ui.rerender(<OrchestrationBoard mission={target} decisions={[]} disconnected={false}
          open={vi.fn()} openTab={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} />);
        expect(ui.container.querySelector('.mission-flow [aria-current="step"]')?.getAttribute("aria-expanded")).toBe("true");
        click([...ui.container.querySelectorAll(".orchestration-summary button")]
          .find(button => button.textContent?.includes(t("missions.fleet.backToSpaces")))!);
      } else {
        ui.rerender(<div />);
        openMissionFleet();
      }
      ui.rerender(list);
      await flushAsync();
      expect(rooms()).toHaveLength(42);
      expect(floor()).toBe(rotated);
      expect(rooms()[32].dataset.spaceId).toBe(room.dataset.spaceId);
      expect(rooms()[32].getAttribute("aria-expanded")).toBe("true");
      pressKey(ui.container.querySelector<HTMLElement>(".fleet-inspector")!, "Escape");
      expect(document.activeElement).toBe(rooms()[32]);
      view("cards");
      expect(cards()).toHaveLength(42);
      expect(cards()[40].dataset.cardId).toBe(card.dataset.cardId);
      expect(cards()[40].tabIndex).toBe(0);
      expect(ui.container.querySelector("[data-card-id][aria-pressed]")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("작업 생성이 비활성이라 첫 응답 전 카드가 없어도 오피스 복귀 시 펼친 범위를 유지한다", async () => {
    resetWorkbench({ missionProtocol: 999 });
    const missions = Array.from({ length: 40 }, (_, i) => fakeMission({ title: "Build " + i }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const list = <MissionList onClose={vi.fn()} />;
    const ui = renderUi(list);
    const cards = () => ui.container.querySelectorAll<HTMLButtonElement>("[data-card-id]");
    try {
      await flushAsync();
      expect(cards()).toHaveLength(36);
      click(ui.container.querySelector(".fleet-more"));
      const target = cards()[38];
      click(target);
      const readScroll = vi.fn(() => 850);
      Object.defineProperty(ui.container.querySelector(".fleet-cards")!, "scrollTop", { configurable: true, get: readScroll });
      click([...ui.container.querySelectorAll(".fleet-inspector-actions button")]
        .find(button => button.textContent === t("missions.office.title"))!);
      expect(readScroll).not.toHaveBeenCalled();
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      expect(ui.container.querySelector(".fleet-cards")).toBeNull();
      await flushAsync();
      expect(cards()).toHaveLength(40);
      expect(cards()[38].dataset.cardId).toBe(target.dataset.cardId);
      expect(cards()[38].getAttribute("aria-expanded")).toBe("true");
      expect(ui.container.querySelector(".fleet-more")).toBeNull();
    } finally { ui.unmount(); }
  });

  it.each(["관리", "검색", "정렬", "Escape"])("복귀 중 %s 조작을 시작하면 늦은 응답이 상세 패널을 다시 열지 않는다", async action => {
    const mission = fakeMission({ title: "Release" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    installListClient([mission], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
      missionList: async () => {
        await pending;
        return { items: [mission], next_cursor: null };
      },
    });
    openFleetOffice(mission.id, { query: action === "Escape" ? "Release" : "", filter: "all", fleetPage: 0 });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      if (action === "관리") click(ui.container.querySelector("[data-testid=fleet-manage]"));
      else if (action === "검색") setValue(search, "Release");
      else if (action === "Escape") {
        expect(search.value).toBe("Release");
        pressKey(search, "Escape");
        expect(search.value).toBe("");
      } else act(() => sort.focus());
      finish();
      await flushAsync();
      expect(close).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      if (action === "관리") {
        expect(ui.container.querySelector(".mission-fleet-grid [data-mission-id]")?.getAttribute("data-mission-id")).toBe(mission.id);
      } else {
        expect(ui.container.querySelector("[data-card-id]")?.getAttribute("data-card-id")).toBe(mission.id);
        expect(document.activeElement).toBe(action === "정렬" ? sort : search);
      }
    } finally { finish(); ui.unmount(); }
  });

  it("페이지별 관리에서 작업을 열고 돌아오면 같은 페이지를 표시하고 이전 보기로 전환할 수 있다", async () => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ title: "Demo " + i }));
    installListClient(missions, [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const manage = () => ui.container.querySelector("[data-testid=fleet-manage]")!;
    const last = () => ui.container.querySelector<HTMLButtonElement>(".mission-fleet-grid .mission-list-open")!;
    try {
      await flushAsync();
      click([...ui.container.querySelectorAll(".mission-map header button")].find(b => b.textContent === t("missions.map.status"))!);
      click(manage());
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      const id = last().dataset.missionId;
      click(last());
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(manage().getAttribute("aria-pressed")).toBe("true");
      expect(last().dataset.missionId).toBe(id);
      expect(ui.container.querySelector(".fleet-inspector")).toBeNull();
      click(manage());
      expect(ui.container.querySelector('.mission-map header button[aria-pressed="true"]')?.textContent).toBe(t("missions.map.status"));
    } finally { ui.unmount(); }
  });

  it("완료 필터와 선택한 작업을 AI 오피스에서 돌아와도 유지하고 전체 보기로 복귀한다", async () => {
    const done = fakeMission({ state: "completed", phase: "done", title: "Release" });
    installListClient([done, fakeMission()], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const list = <MissionList onClose={vi.fn()} />;
    const ui = renderUi(list);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-completed]"));
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(1);
      click(ui.container.querySelector("[data-card-id]"));
      click([...ui.container.querySelectorAll(".fleet-inspector button")].find(b => b.textContent === t("missions.office.title"))!);
      expect(useWorkbenchStore.getState().modal).toEqual({ kind: "ai-office", missionId: done.id });
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(ui.container.querySelector(".fleet-inspector h3")?.textContent).toBe(done.title);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-completed]")?.getAttribute("aria-pressed")).toBe("true");
      click(ui.container.querySelector(".mission-list-reset"));
      expect(ui.container.querySelectorAll("[data-card-id]")).toHaveLength(2);
    } finally { ui.unmount(); }
  });

  it("자동 대기는 가장 이른 재시도부터 안내하고 결정 요청이 생긴 할 일은 확인 필요로 옮긴다", async () => {
    const mission = fakeMission();
    const later = fakeTask(mission.id, "blocked", {
      title: "빌드", blocked_code: "provider_rate_limited", dispatch_after_unix_ms: String(Date.now() + 600000),
    });
    const first = fakeTask(mission.id, "blocked", {
      title: "API 구현", blocked_code: "transient_retry", dispatch_after_unix_ms: String(Date.now() + 60000),
    });
    const decision = fakeDecision(mission.id, { affected_task_ids: [first.id] });
    const tasks = [later, first].map(value => ({ kind: "task", value }));
    const missionSnapshot = vi.fn()
      .mockResolvedValueOnce({ entities: tasks, next_cursor: null })
      .mockResolvedValueOnce({ entities: [...tasks, { kind: "decision", value: decision }], next_cursor: null });
    installListClient([mission], [], { missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
    try {
      await flushAsync();
      expect(card().querySelector(".mission-fleet-wait")?.textContent).toContain(first.title);
      expect(card().textContent).toContain(t("missions.board.waiting") + " 2");
      expect(card().textContent).not.toContain(t("missions.board.blockedDetails"));
      expect(card().textContent).not.toContain(t("missions.fleet.waitingTasks"));
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(card().querySelector(".mission-fleet-wait")?.textContent).toContain(later.title);
      expect(card().textContent).toContain(t("missions.board.attention") + " 1");
      expect(card().textContent).toContain(t("missions.fleet.blockedTask", {
        task: first.title, action: t("missions.board.decide"),
      }));
    } finally { ui.unmount(); }
  });

  it("시간 갱신에는 단일 실행 집계를 재사용하고 출력을 끈 동안에도 실제 상태 변경을 반영한다", async () => {
    const mission = fakeMission({ revision: "5", semantic_revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const missionSnapshot = vi.fn().mockImplementation(async () => ({
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }], next_cursor: null,
    }));
    const missionActivity = vi.fn().mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    installListClient([mission], [], { missionSnapshot, missionActivity });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const toggle = () => ui.container.querySelector<HTMLInputElement>('[data-testid="fleet-output-toggle"]')!;
    const advance = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await advance(0);
      expect(toggle().checked).toBe(true);
      expect(missionActivity).toHaveBeenCalledTimes(1);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", active_time_ms: "61000" }]));
      await advance(1000);
      expect(missionSnapshot).toHaveBeenCalledTimes(1);
      expect(missionActivity).toHaveBeenCalledTimes(2);
      click(toggle());
      expect(toggle().checked).toBe(false);
      run.observed_model = "updated-model";
      act(() => upsertMissionSummaries([{ ...mission, revision: "7", semantic_revision: "7" }]));
      await advance(3000);
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
      expect(ui.container.querySelector(".mission-fleet-grid")?.textContent).toContain("updated-model");
      expect(missionActivity).toHaveBeenCalledTimes(2);
      click(toggle());
      await advance(0);
      expect(missionActivity).toHaveBeenCalledTimes(3);
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("권한을 위임한 작업 카드에만 FULL ACCESS를 표시한다", async () => {
    const delegated = fakeMission({ state: "running", title: "자동 구현" });
    delegated.policy.full_access = true;
    const previous = fakeMission({ state: "running", title: "기존 구현" });
    installListClient([delegated, previous], []);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = (id: string) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!;
      expect(card(delegated.id).textContent).toContain("FULL ACCESS");
      expect(card(previous.id).textContent).not.toContain("FULL ACCESS");
    } finally {
      ui.unmount();
    }
  });


  it.each(["completed", "failed"] as const)("초기 목록보다 새 스냅샷의 %s 상태와 실행 건수를 새로고침 후에도 함께 표시한다", async state => {
    const mission = fakeMission({ state: "running", revision: "9" });
    const ended = { ...mission, state, phase: "done", revision: "10" };
    const task = fakeTask(mission.id, state === "completed" ? "succeeded" : "failed");
    const missionSnapshot = vi.fn().mockResolvedValue({
      mission_id: mission.id, revision: ended.revision, at_seq: "10", snapshot_id: "ended",
      next_cursor: null, entities: [{ kind: "mission", value: ended }, { kind: "task", value: task }],
    });
    installListClient([mission], [], { missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      for (const count of [1, 2]) {
        if (count === 2) click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
        await flushAsync();
        const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
        expect(card.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
        expect(card.textContent).toContain(t(`missions.missionState.${state}`));
        expect(useMissionStore.getState().missions[mission.id]).toMatchObject({ state, revision: "10" });
        expect(missionSnapshot).toHaveBeenCalledTimes(count);
      }
    } finally { ui.unmount(); }
  });

  it("관제 갱신 실패 후 마지막 카드가 사라지면 다음 전체 목록으로 경고를 해제하고 빈 목록을 표시한다", async () => {
    const mission = fakeMission({ title: "이전 작업" });
    const list = vi.fn().mockResolvedValue({ items: [mission], next_cursor: null });
    installListClient([], [], {
      missionList: list, missionProgress: async () => ({ items: [] }), events: { subscribe: () => ({ dispose() {} }) },
    });
    const stop = startMissionSync(getMissionClient()!);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      list.mockClear().mockRejectedValueOnce(new Error("offline"));
      click([...ui.container.querySelectorAll(".mission-list-header button")].find(btn => btn.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=mission-error]")).not.toBeNull();
      expect(ui.container.querySelector("[data-card-id]")).not.toBeNull();
      list.mockResolvedValueOnce({ items: [], next_cursor: null });
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      expect(ui.container.querySelector("[data-card-id]")).toBeNull();
      expect(ui.container.querySelector("[data-testid=mission-list-empty]")).not.toBeNull();
      expect(list).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); stop(); }
  });

  it.each(["이전 목록", "이전 오류", "남은 페이지"])("관제 갱신보다 최신인 전체 목록이 먼저 도착하면 즉시 반영한다 · %s", async mode => {
    const old = fakeMission({ title: "이전 작업" });
    const current = fakeMission({ title: "새 작업" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const list = vi.fn().mockResolvedValue({ items: [old], next_cursor: null });
    installListClient([], [], {
      missionList: list, missionProgress: async () => ({ items: [] }), events: { subscribe: () => ({ dispose() {} }) },
    });
    const stop = startMissionSync(getMissionClient()!);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const refresh = [...ui.container.querySelectorAll(".mission-list-header button")]
        .find(button => button.textContent === t("missions.result.refresh"))!;
      const cards = () => [...ui.container.querySelectorAll<HTMLElement>("[data-card-id]")].map(card => card.dataset.cardId);
      expect(cards()).toEqual([old.id]);
      list.mockClear().mockImplementationOnce(async () => {
        await pending;
        if (mode === "이전 오류") throw new Error("timeout");
        return { items: [old], next_cursor: mode === "남은 페이지" ? "old" : null };
      }).mockResolvedValue({ items: [current], next_cursor: null });
      click(refresh);
      expect(refresh.getAttribute("aria-disabled")).toBe("true");
      await act(async () => { await useMissionStore.getState().refreshSummaries(); });
      expect(cards()).toEqual([current.id]);
      expect(refresh.getAttribute("aria-disabled")).toBe("false");
      await act(async () => finish());
      await flushAsync();
      expect(cards()).toEqual([current.id]);
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      expect(list).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); stop(); }
  });

  it.each(["background", "fleet"])("같은 버전의 관제 목록과 요약이 겹치면 늦은 이전 응답을 무시한다 (%s 먼저 요청)", async first => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const latest = fakeMission({ title: "최신 제목", revision: "5", state: "running" });
    const old = { ...latest, title: "이전 제목" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const list = vi.spyOn(client, "missionList")
      .mockImplementationOnce(async () => { await pending; return { items: [old], next_cursor: null }; })
      .mockResolvedValue({ items: [latest], next_cursor: null });
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    const refresh = () => useMissionStore.getState().refreshSummaries();
    const background = first === "background" ? refresh() : null;
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { if (!background) await refresh(); });
      expect(list).toHaveBeenCalledTimes(2);
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
      await act(async () => { finish(); await background; });
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe(latest.title);
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
    } finally {
      ui.unmount();
      stop();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each(["교체", "닫기"])("클라이언트 %s 후 이전 목록 응답이 현재 요약을 덮지 않는다", async mode => {
    const latest = fakeMission({ title: "새 목록", revision: "2" });
    const old = { ...latest, title: "이전 목록", revision: "9" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    installListClient([], [], { missionList: async () => {
      await pending;
      return { items: [old], next_cursor: null };
    } });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      if (mode === "닫기") ui.unmount();
      act(() => {
        installListClient([latest]);
        upsertMissionSummaries([latest]);
      });
      await flushAsync();
      await act(async () => finish());
      expect(useMissionStore.getState().missions[latest.id].title).toBe(latest.title);
      if (mode === "교체") expect(rows(ui.container)[0]?.textContent).toContain(latest.title);
    } finally {
      if (mode === "교체") ui.unmount();
    }
  });

  it("같은 렌더 사이에 클라이언트를 해제하고 다시 등록하면 새 목록만 반영하고 늦은 이전 응답을 버린다", async () => {
    const fresh = fakeMission({ title: "새 목록", revision: "3" });
    const stale = { ...fresh, title: "이전 목록", revision: "9" };
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn().mockImplementationOnce(async () => {
      await pending;
      return { items: [stale], next_cursor: null };
    }).mockResolvedValue({ items: [fresh], next_cursor: null });
    installListClient([], [], { missionList });
    const client = getMissionClient();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    try {
      expect(missionList).toHaveBeenCalledTimes(1);
      act(() => { setMissionClient(null); setMissionClient(client); });
      await flushAsync();
      expect(missionList).toHaveBeenCalledTimes(2);
      expect(rows(ui.container)[0]?.textContent).toContain(fresh.title);
      await act(async () => finish());
      await flushAsync();
      expect(useMissionStore.getState().missions[fresh.id]?.title).toBe(fresh.title);
      expect(rows(ui.container)[0]?.textContent).toContain(fresh.title);
      expect(missionList).toHaveBeenCalledTimes(2);
    } finally { finish(); ui.unmount(); }
  });

  it.each(["연속", "분리"])("연결 해제 후 같은 클라이언트를 다시 등록해도 이전 관제 상세 응답을 재사용하지 않는다 · %s", async mode => {
    const mission = fakeMission({ state: "running" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionSnapshot = vi.fn().mockImplementationOnce(async () => {
      await pending;
      throw new Error("old snapshot");
    }).mockResolvedValue({ entities: [], next_cursor: null });
    installListClient([mission], [], { missionSnapshot });
    const client = getMissionClient();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(missionSnapshot).toHaveBeenCalledOnce();
      if (mode === "연속") act(() => { setMissionClient(null); setMissionClient(client); });
      else {
        act(() => setMissionClient(null));
        act(() => setMissionClient(client));
      }
      await flushAsync();
      await act(async () => finish());
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card.textContent).not.toContain(t("missions.fleet.snapshotError"));
      expect(card.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
    } finally { ui.unmount(); }
  });

  it("StrictMode에서도 같은 관제 화면의 목록·상세·출력을 한 번씩만 요청하고 수동 갱신은 다시 조회한다", async () => {
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const missionList = vi.fn(async () => ({ items: [mission], next_cursor: null }));
    const missionSnapshot = vi.fn(async () => ({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "fleet",
      next_cursor: null, entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    }));
    const missionActivity = vi.fn(async () => ({ body_ref: null, next_offset: "0", complete: true }));
    installListClient([], [], { missionList, missionSnapshot, missionActivity });
    openMissionFleet();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    const calls = () => [missionList, missionSnapshot, missionActivity].map(request => request.mock.calls.length);
    try {
      await flushAsync();
      expect(calls()).toEqual([1, 1, 1]);
      click([...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(calls()).toEqual([2, 2, 2]);
    } finally { ui.unmount(); }
  });

  it("실패 카드에서 보드의 실행 기록을 열면 마지막 실패 시도의 원인과 로그를 표시한다", async () => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "failed", failure_code: null });
    const task = fakeTask(mission.id, "failed", { attempt_count: 2 });
    const first = fakeRun(mission.id, task, "failed", { attempt: 1, failure_code: "AUTH_REQUIRED" });
    const latest = fakeRun(mission.id, task, "failed", { attempt: 2, failure_code: "MODEL_UNAVAILABLE" });
    task.active_run_id = null;
    const log = await uploadMockText(client, "attempt 2: model_not_found");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "history",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission", value: mission }, { kind: "task", value: task },
        { kind: "run", value: latest }, { kind: "run", value: first },
      ],
    });
    const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({
      body_ref: log, next_offset: log.bytes, complete: true,
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const description = document.getElementById(card.getAttribute("aria-describedby")!)!;
      expect(description.textContent).toContain(task.title);
      expect(description.textContent).toContain(t("missions.error.code.modelUnavailable"));
      expect(description.textContent).toContain(t("missions.fleet.changeModel", {
        action: t("missions.outcome.sameGoal"), team: t("missions.create.team"),
      }));
      expect(card.textContent).not.toContain(t("missions.error.code.authRequired"));
      expect(card.textContent).not.toContain(t("missions.outcome.failedNoCode"));
      click(card);
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      ui.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      const row = ui.container.querySelector(`[data-board-task="${task.id}"]`)!;
      expect(row.textContent).toContain(t("missions.error.code.modelUnavailable"));
      click([...row.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.tab.activity"))!);
      await flushAsync();
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, run_id: latest.id }));
      expect(activity).not.toHaveBeenCalledWith(expect.objectContaining({ run_id: first.id }));
      expect(ui.container.querySelector("[data-testid=run-failure-line]")?.textContent).toBe(t("missions.error.code.modelUnavailable"));
      expect(ui.container.querySelector("[data-testid=activity-log]")?.textContent).toBe("attempt 2: model_not_found");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it("관제 카드에서 단계가 바뀌면 취소·대체된 할 일을 제외한 완료 건수도 갱신한다", async () => {
    const mission = fakeMission({ state: "running", phase: "implementing", revision: "5" });
    const active = fakeTask(mission.id, "running");
    const tasks = [active, fakeTask(mission.id, "succeeded"), fakeTask(mission.id, "cancelled"),
      fakeTask(mission.id, "superseded"), fakeTask(mission.id, "failed")];
    installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: tasks.map(value => ({ kind: "task", value })), next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
    try {
      await flushAsync();
      expect(card().textContent).toContain(t("missions.phase.implementing"));
      expect(card().textContent).toContain(t("missions.board.finished") + " 3");
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 1 }) + " / 3");
      const progress = () => card().querySelector<HTMLElement>(".mission-fleet-progress > span")!;
      expect(parseFloat(progress().style.width)).toBeCloseTo(100 / 3);
      tasks[0] = { ...active, state: "succeeded" };
      act(() => upsertMissionSummaries([{ ...mission, phase: "reviewing", revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.phase.reviewing"));
      expect(card().textContent).toContain(t("missions.board.finished") + " 4");
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 2 }) + " / 3");
      expect(parseFloat(progress().style.width)).toBeCloseTo(200 / 3);
    } finally { ui.unmount(); }
  });

  it("관제 카드는 종료 상태를 단독으로 표시하고 진행 중인 미션에만 현재 단계를 붙인다", async () => {
    const completed = fakeMission({ state: "completed", phase: "done" });
    const cancelled = fakeMission({ state: "cancelled", phase: "implementing" });
    const failed = fakeMission({ state: "failed", phase: "reviewing" });
    const running = fakeMission({ state: "running", phase: "implementing" });
    installListClient([completed, cancelled, failed, running], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = (mission: Mission) => ui.container.querySelector(
        `.mission-fleet-grid [data-mission-id="${mission.id}"]`,
      )!;
      for (const mission of [cancelled, completed, failed]) {
        const label = t(`missions.missionState.${mission.state}`);
        expect(card(mission).textContent).toContain(label);
        expect(card(mission).textContent).not.toContain(`${label} · `);
      }
      expect(card(running).textContent).toContain(`${t("missions.missionState.running")} · ${t("missions.phase.implementing")}`);
    } finally { ui.unmount(); }
  });

  it.each([
    [newBinding("codex"), "AUTH_REQUIRED", "codex login"],
    [{ ...newBinding("opencode"), credential_ref: "private-credential" }, null, "API 키"],
    [null, "AUTH_REQUIRED", "인증 방식"],
  ] as const)("실패 카드에 인증 방식에 맞는 복구 안내를 표시한다 (%#)", async (binding, failure_code, expected) => {
    const mission = fakeMission({ state: "failed", failure_code });
    const task = fakeTask(mission.id, "failed");
    const run = fakeRun(mission.id, task, "failed", { failure_code: "AUTH_REQUIRED", binding_snapshot: binding });
    installListClient([mission], [], {
      missionSnapshot: async () => ({
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }], next_cursor: null,
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const text = document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
      expect(text).toContain(t("missions.error.code.authRequired"));
      expect(text).toContain(expected);
      expect(text).toContain(t("missions.outcome.sameGoal"));
      expect(text).not.toContain("private-credential");
      if (binding?.runtime !== "codex") expect(text).not.toMatch(/codex login|\/login/);
    } finally { ui.unmount(); }
  });

  it("실패 카드에 원인 또는 실행 기록과 함께 같은 목표로 새 작업을 여는 방법을 안내한다", async () => {
    const failed = fakeMission({ state: "failed", failure_code: "PROVIDER_UNAVAILABLE" });
    const task = fakeTask(failed.id, "failed");
    const run = fakeRun(failed.id, task, "failed", { failure_code: "AUTH_REQUIRED" });
    const unknown = fakeMission({ state: "failed", failure_code: null });
    const running = fakeMission({ state: "running" });
    installListClient([failed, unknown, running], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        entities: mission_id === failed.id ? [{ kind: "task", value: task }, { kind: "run", value: run }] : [],
        next_cursor: null,
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (id: string) => ui.container.querySelector<HTMLButtonElement>(
      `.mission-fleet-grid [data-mission-id="${id}"]`,
    )!;
    try {
      await flushAsync();
      const reason = t("missions.error.code.providerUnavailable");
      const history = t("missions.outcome.failedNoCode");
      expect(card(failed.id).textContent).toContain(reason);
      expect(card(failed.id).textContent).not.toContain(t("missions.error.code.authRequired"));
      expect(card(failed.id).textContent).not.toContain("인증 방식");
      expect(card(failed.id).textContent).not.toContain(history);
      expect(card(unknown.id).textContent).toContain(history);
      expect(card(running.id).textContent).not.toContain(history);
      const action = t("missions.outcome.sameGoal");
      for (const mission of [failed, unknown]) {
        const description = document.getElementById(card(mission.id).getAttribute("aria-describedby")!);
        expect(description?.textContent).toContain(action);
      }
      expect(card(running.id).textContent).not.toContain(action);
      click(card(unknown.id));
      expect(useMissionUiStore.getState().perMission[unknown.id]?.rightPane).toBe("board");
    } finally { ui.unmount(); }
  });

  it("갱신 중에도 갱신 버튼을 탭 순서에 유지하고 정렬·검색·상태 필터로 탐색한다", async () => {
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn().mockResolvedValueOnce({ items: [], next_cursor: null })
      .mockImplementationOnce(async () => { await pending; return { items: [], next_cursor: null }; });
    installListClient([], [], { missionList });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const dialog = ui.container.querySelector<HTMLElement>(".mission-list-dialog")!;
      const tab = (shiftKey = false) =>
        keepTabInModal(new KeyboardEvent("keydown", { key: "Tab", shiftKey }), dialog, null, true);
      const enter = () => {
        const button = document.activeElement as HTMLButtonElement;
        const event = new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true });
        // 합성 키 이벤트에는 브라우저의 기본 버튼 활성화가 없다.
        if (button.dispatchEvent(event)) click(button);
      };
      const refresh = [...dialog.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!;
      refresh.focus();
      enter();
      expect(document.activeElement).toBe(refresh);
      tab();
      expect(document.activeElement).toBe(dialog.querySelector(".mission-list-sort select"));
      expect(document.activeElement?.closest("label")?.textContent).toContain(t("missions.list.sort.label"));
      tab(true);
      expect(document.activeElement).toBe(refresh);
      expect(refresh.getAttribute("aria-disabled")).toBe("true");
      enter();
      expect(missionList).toHaveBeenCalledTimes(2);
      tab();
      tab();
      expect(document.activeElement?.getAttribute("aria-label")).toBe(t("missions.fleet.search"));
      tab();
      expect(document.activeElement?.closest('[role="group"]')?.getAttribute("aria-label")).toBe(t("missions.list.filterAria"));
      tab();
      expect(document.activeElement).toBe(dialog.querySelector("[data-testid=mission-list-filter-attention]"));
      tab();
      const running = dialog.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      expect(document.activeElement).toBe(running);
      expect(running.textContent).toContain(t("missions.missionState.running"));
      enter();
      await act(async () => finish());
      expect(running.getAttribute("aria-pressed")).toBe("true");
      expect(document.activeElement).toBe(running);
      expect(refresh.getAttribute("aria-disabled")).not.toBe("true");
    } finally { ui.unmount(); }
  });

  it.each(["빈 목록", "같은 버전의 카드"])("관제 목록 갱신 실패 시 남은 카드의 상태를 경고하고 재시도 성공 후 갱신한다 (%s)", async result => {
    const mission = fakeMission({ state: "running" });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const missionList = vi.fn()
      .mockResolvedValueOnce({ items: [mission], next_cursor: null })
      .mockRejectedValueOnce(new Error("offline"))
      .mockImplementationOnce(async () => { await pending; return { items: result === "빈 목록" ? [] : [mission], next_cursor: null }; });
    const missionSnapshot = vi.fn().mockResolvedValueOnce({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision,
      snapshot_id: "fleet", next_cursor: null, entities: [],
    }).mockRejectedValue(new Error("offline"));
    installListClient([], [], { missionList, missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    const empty = () => ui.container.querySelector("[data-testid=mission-list-empty]");
    try {
      await flushAsync();
      const lanes = card()?.querySelector(".mission-fleet-lanes");
      expect(lanes).toBeTruthy();
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      const alert = ui.container.querySelector("[data-testid=mission-error]")!;
      expect(alert.textContent).toContain(t("missions.error.generic"));
      expect(alert.textContent).toContain(t("missions.fleet.staleList"));
      expect(card()?.querySelector(".mission-fleet-lanes")).toBe(lanes);
      expect(missionSnapshot).toHaveBeenCalledTimes(1);
      expect(card()?.textContent).toContain(t("missions.team.doneCount", { count: 0 }));
      expect(empty()).toBeNull();
      click(alert.querySelector('[data-action="retry"]'));
      expect(card()?.querySelector(".mission-fleet-lanes")).toBe(lanes);
      expect(ui.container.querySelector("#mission-list-status")?.textContent).toContain(t("missions.list.loading"));
      expect(empty()).toBeNull();
      missionSnapshot.mockResolvedValueOnce({
        mission_id: mission.id, revision: mission.revision, at_seq: mission.revision,
        snapshot_id: "refreshed", next_cursor: null, entities: [{ kind: "task", value: fakeTask(mission.id, "succeeded") }],
      });
      await act(async () => finish());
      await flushAsync();
      expect(ui.container.querySelector("[data-testid=mission-error]")).toBeNull();
      if (result === "빈 목록") {
        expect(card()).toBeNull();
        expect(empty()).not.toBeNull();
      } else {
        expect(missionSnapshot).toHaveBeenCalledTimes(2);
        expect(card()?.textContent).toContain(t("missions.team.doneCount", { count: 1 }));
        expect(empty()).toBeNull();
      }
    } finally { ui.unmount(); }
  });

  it("제목과 저장소 경로가 같은 관제 카드는 미션 ID로 구분해 해당 미션을 연다", async () => {
    const missions = [1, 2].map(() => fakeMission({ id: crypto.randomUUID(), title: "배포 확인", repository_path: "/team/api", state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open")];
      const targets = missions.map(mission => {
        const card = cards.find(button => button.textContent?.includes(mission.id));
        expect(card?.getAttribute("aria-label")).toContain(mission.id);
        return card!;
      });
      expect(targets[0]).not.toBe(targets[1]);
      const search = ui.container.querySelector<HTMLInputElement>("[data-testid=mission-list-search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
      const ids = () => [...ui.container.querySelectorAll<HTMLElement>(".mission-fleet-grid [data-mission-id]")]
        .map(card => card.dataset.missionId);
      setValue(sort, "title");
      const original = ids();
      const id = missions[1].id;
      setValue(search, id.slice(0, -1));
      setValue(search, ` ${id.toUpperCase()} `);
      expect(ids()).toEqual([id]);
      expect(ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
      setValue(search, id.slice(0, -1));
      expect(ids()).toEqual([]);
      setValue(search, "");
      expect(ids()).toEqual(original);
      expect(sort.value).toBe("title");
      setValue(search, id);
      click(ui.container.querySelector(".mission-fleet-grid .mission-list-open"));
      const { tabs, activeTabId } = useWorkbenchStore.getState();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({ kind: "mission", missionId: missions[1].id });
    } finally {
      ui.unmount();
    }
  });

  it("같은 제목과 저장소 이름이 겹치는 카드에서 경로를 구분하고 선택한 미션을 연다", async () => {
    const [first, second, other] = ["/team-a/api", "/team-b/api", "/team-a/web"].map(repository_path =>
      fakeMission({ title: "배포 확인", repository_path }));
    installListClient([first, second, other], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        mission_id, revision: "5", at_seq: "5", snapshot_id: mission_id, next_cursor: null, entities: [],
      }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const cards = [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      expect(cards).toHaveLength(3);
      expect(cards.some(card => card.textContent?.includes(first.repository_path))).toBe(true);
      const target = cards.find(card => card.textContent?.includes(second.repository_path));
      expect(target).toBeDefined();
      expect(ui.container.querySelector(`[data-mission-id="${other.id}"] .mission-list-repo`)?.textContent).toBe("web");
      click(target!);
      const { tabs, activeTabId } = useWorkbenchStore.getState();
      expect(tabs.find(tab => tab.id === activeTabId)).toMatchObject({ kind: "mission", missionId: second.id });
    } finally {
      ui.unmount();
    }
  });

  it("관제 카드에서 현재 Claude Code와 이전 시도의 OpenCode 실행 이력을 별도 라벨로 표시한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running", { attempt_count: 2 });
    const past = fakeRun(mission.id, task, "failed", { attempt: 1, binding_snapshot: newBinding("opencode") });
    const current = fakeRun(mission.id, task, "running", { attempt: 2, binding_snapshot: newBinding("claude") });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "mixed",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task },
        { kind: "run", value: past }, { kind: "run", value: current }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const labels = [...card.querySelectorAll("span")].map(span => span.textContent);
      expect(labels).toContain("CLI · Claude Code");
      expect(labels).toContain(t("missions.list.cliHistory", { names: "OpenCode" }));
    } finally { ui.unmount(); client.dispose(); }
  });

  it("관제에서 변경 확인 중인 할 일과 상세 진입 방법을 안내하고 검토 완료 후 지운다", async () => {
    const mission = fakeMission({ state: "running", phase: "reviewing", revision: "5" });
    const task = fakeTask(mission.id, "awaiting_review", { title: "로그인 화면 수정" });
    const snapshot = vi.fn().mockResolvedValue({ entities: [{ kind: "task", value: task }], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.reviewTask", { task: task.title, status: t("missions.taskStatus.awaitingReview") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      expect(card().textContent).not.toContain(t("missions.board.decide"));
      snapshot.mockResolvedValue({ entities: [{ kind: "task", value: { ...task, state: "succeeded" } }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.doneCount", { count: 1 }));
      expect(card().textContent).not.toContain(hint);
    } finally { ui.unmount(); }
  });

  it("관제에서 복구된 실행은 종료 확인이 필요하며 확인 후에는 그 안내를 지운다", async () => {
    const mission = fakeMission({ state: "running", revision: "5", open_decision_count: 1 });
    const task = fakeTask(mission.id, "blocked", { blocked_code: "outcome_unknown" });
    const run = fakeRun(mission.id, task, "unknown", { failure_code: "OUTCOME_UNKNOWN" });
    const decision = fakeDecision(mission.id, { kind: "recovery", requesting_run_id: run.id, affected_task_ids: [task.id] });
    const snapshot = vi.fn().mockResolvedValue({ entities: [
      { kind: "task", value: task }, { kind: "run", value: run }, { kind: "decision", value: decision },
    ], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = () => {
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    try {
      await flushAsync();
      expect(description()).toContain(t("missions.runState.unknown"));
      expect(description()).toContain(t("missions.board.decide"));
      expect(description()).toContain(t("missions.team.liveCount", { count: 0 }));
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: { ...task, blocked_code: "outcome_unknown_ended" } },
        { kind: "run", value: { ...run, reconciliation_ref: run.context_ref } },
        { kind: "decision", value: decision },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(description()).not.toContain(t("missions.runState.unknown"));
      expect(description()).toContain(t("missions.board.decide"));
    } finally { ui.unmount(); }
  });

  it("관제에서 진행 불가 할 일의 결정 여부에 맞춰 상세 보기와 결정 열기를 안내한다", async () => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const blocked = fakeTask(mission.id, "blocked", { title: "배포 준비", blocked_code: "dependency_failed" });
    const task = { kind: "task", value: blocked };
    const snapshot = vi.fn().mockResolvedValue({ entities: [task], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const description = () => {
        const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
        return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
      };
      await flushAsync();
      expect(description()).toContain(blocked.title);
      expect(description()).toContain(t("missions.board.blockedDetails"));
      const decision = fakeDecision(mission.id, { affected_task_ids: [blocked.id] });
      snapshot.mockResolvedValue({ entities: [task, { kind: "decision", value: decision }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(description()).toContain(blocked.title);
      expect(description()).toContain(t("missions.board.decide"));
      expect(description()).not.toContain(t("missions.board.blockedDetails"));
    } finally { ui.unmount(); }
  });

  it("관제 상세에서 같은 팀의 열린 차단 요청을 먼저 열고 결정은 직접 제출하지 않는다", async () => {
    const mission = fakeMission({ open_decision_count: 2 });
    const task = fakeTask(mission.id, "awaiting_input", { title: "배포 범위 선택" });
    const question = fakeDecision(mission.id, { affected_task_ids: [task.id] });
    const blocker = fakeDecision(mission.id, { blocking: true, kind: "budget", created_at: "2026-10-11T12:00:00Z" });
    const close = vi.fn();
    installListClient([mission], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ mission_id: mission.id, revision: mission.revision, next_cursor: null,
        entities: [{ kind: "mission", value: mission }, { kind: "task", value: task },
          { kind: "decision", value: { ...blocker, id: "closed", state: "answered" } },
          { kind: "decision", value: question }, { kind: "decision", value: blocker }] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      const button = ui.container.querySelector(".fleet-inspector .fleet-open-decision");
      expect(button?.textContent).toContain(t("missions.banner.kind.budget"));
      const more = ui.container.querySelector<HTMLDetailsElement>(".fleet-inspector .fleet-other-requests")!;
      expect(more.open).toBe(false);
      expect(more.querySelector(".fleet-open-decision")?.textContent).toContain(task.title);
      expect(more.querySelectorAll(".fleet-open-decision")).toHaveLength(1);
      click(button);
      expect(close).toHaveBeenCalledOnce();
      expect(useMissionUiStore.getState().getUi(mission.id)).toMatchObject({
        rightPane: "board", decisionPanelId: blocker.id,
      });
    } finally { ui.unmount(); }
  });

  it.each([1, 2])("승인 %i건이 남은 병렬 실행의 상태를 관리 카드와 상세 패널에 동일하게 표시한다", async count => {
    const mission = fakeMission({ open_decision_count: count + 1 });
    const api = fakeTask(mission.id, "running", { title: "API" });
    const web = fakeTask(mission.id, "running", { title: "UI" });
    const docs = fakeTask(mission.id, "awaiting_input", { title: "문서" });
    const build = fakeTask(mission.id, "awaiting_input", { title: "빌드" });
    const tasks = [api, web, docs, build];
    const runs = tasks.map(task => fakeRun(mission.id, task, task === build ? "stopping" : "running"));
    const [pending, independent, waiting, stopping] = runs;
    const approvals = Array.from({ length: count }, () => fakeDecision(mission.id, {
      kind: "approval", requesting_run_id: pending.id, affected_task_ids: [api.id],
    }));
    const stale = fakeDecision(mission.id, {
      kind: "approval", requesting_run_id: "previous-run", affected_task_ids: [web.id],
    });
    let snapshot = mission;
    installListClient([mission], [], {
      missionProgress: async () => ({ items: [] }),
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
      missionSnapshot: async () => ({ mission_id: mission.id, revision: snapshot.revision, next_cursor: null, entities: [
        ...[stale, ...approvals].map(value => ({
          kind: "decision", value: snapshot.open_decision_count ? value : { ...value, state: "answered" },
        })),
        ...tasks.map(value => ({ kind: "task", value })),
        ...runs.map(value => ({ kind: "run", value })),
      ] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const checkRows = (root: Element) => {
      const row = (id: string) => root.querySelector(`[data-fleet-run="${id}"]`)?.textContent;
      expect(row(pending.id)).toContain(count > 1 ? t("missions.tabBadge.decision", { count }) : t("missions.runState.awaitingInput"));
      expect(row(pending.id)).not.toContain(t("missions.runState.running"));
      expect(row(independent.id)).toContain(t("missions.runState.running"));
      expect(row(waiting.id)).toContain(t("missions.runState.awaitingInput"));
      expect(row(stopping.id)).toContain(t("missions.runState.stopping"));
    };
    try {
      await flushAsync();
      // 관리 카드는 간결한 관제에서 `관리`를 켜야 보인다.
      click(ui.container.querySelector("[data-testid=fleet-manage]"));
      await flushAsync();
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      checkRows(document.getElementById(card.getAttribute("aria-describedby")!)!);
      click(ui.container.querySelector("[data-testid=fleet-manage]"));
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      const panel = ui.container.querySelector(".fleet-inspector")!;
      checkRows(panel);
      expect(panel.querySelectorAll("[data-fleet-request]")).toHaveLength(1);
      expect(panel.querySelector(`[data-fleet-run="${pending.id}"] [data-fleet-request]`)).not.toBeNull();
      snapshot = { ...mission, revision: "6", open_decision_count: 0 };
      act(() => upsertMissionSummaries([snapshot]));
      await flushAsync();
      const resumed = ui.container.querySelector(`.fleet-inspector [data-fleet-run="${pending.id}"]`)!;
      expect(resumed.textContent).toContain(t("missions.runState.running"));
      expect(resumed.querySelector("[data-fleet-request]")).toBeNull();
    } finally { ui.unmount(); }
  });

  it("통합 관제에서 현재 실행의 승인 요청을 열고 이전 시도의 승인으로 연결하지 않는다", async () => {
    const mission = fakeMission({ open_decision_count: 2 });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "awaiting_input");
    const approval = fakeDecision(mission.id, { kind: "approval", requesting_run_id: run.id, affected_task_ids: [task.id] });
    const stale = { ...approval, id: "earlier", requesting_run_id: "previous-run", created_at: "2026-01-01T00:00:00Z" };
    installListClient([mission], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ mission_id: mission.id, revision: mission.revision, next_cursor: null,
        entities: [{ kind: "mission", value: mission }, { kind: "decision", value: stale }, { kind: "decision", value: approval },
          { kind: "task", value: task }, { kind: "run", value: run }] }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      const button = ui.container.querySelector(".fleet-inspector .fleet-open-decision");
      expect(button?.textContent).toContain(t("missions.talk.reviewApproval"));
      expect(ui.container.querySelector(".fleet-other-requests")).toBeNull();
      click(button);
      expect(useMissionUiStore.getState().getUi(mission.id).decisionPanelId).toBe(approval.id);
    } finally { ui.unmount(); }
  });

  it("관제에서 응답 대기 할 일에 연결된 결정이 열려 있을 때만 답변 경로를 안내한다", async () => {
    const mission = fakeMission({ state: "running", revision: "5", open_decision_count: 1 });
    const waiting = fakeTask(mission.id, "awaiting_input", { title: "배포 범위 선택" });
    const task = { kind: "task", value: waiting };
    const decision = fakeDecision(mission.id, { affected_task_ids: [waiting.id] });
    const snapshot = vi.fn().mockResolvedValue({ entities: [task, { kind: "decision", value: decision }], next_cursor: null });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.awaitingInput", { task: waiting.title, action: t("missions.board.decide") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      snapshot.mockResolvedValue({ entities: [task, { kind: "decision", value: { ...decision, state: "answered" } }], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 0 }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.board.attention") + " 1");
      expect(card().textContent).not.toContain(hint);
    } finally { ui.unmount(); }
  });

  it.each(["planned", "blocked"] as const)("관제에서 실행 중인 선행 작업을 기다리는 %s 할 일을 구분하고 ready 전환 후 안내를 지운다", async state => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const parent = fakeTask(mission.id, "running", { title: "API 구현" });
    const child = fakeTask(mission.id, state, { title: "통합 검사", depends_on: [parent.id],
      blocked_code: state === "blocked" ? "awaiting_dependency" : null });
    const run = fakeRun(mission.id, parent, "running");
    const snapshot = vi.fn().mockResolvedValue({ entities: [
      { kind: "task", value: child }, { kind: "task", value: parent }, { kind: "run", value: run },
    ], next_cursor: null });
    installListClient([mission], [], {
      missionSnapshot: snapshot,
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.waitingDependency", {
        task: child.title, parent: parent.title, section: t("missions.board.requires"),
      });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      expect(card().textContent).not.toContain(t("missions.fleet.plannedTask", {
        task: child.title, section: t("missions.board.waiting"),
      }));
      expect(card().textContent).not.toContain(t("missions.fleet.waitingTasks"));
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: { ...child, state: "ready", blocked_code: null } },
        { kind: "task", value: { ...parent, state: "succeeded" } },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      expect(card().textContent).toContain(t("missions.fleet.waitingTasks"));
    } finally { ui.unmount(); }
  });

  it("실행 중 미션 중 일반 대기 건수를 구분하고 필터와 결정 요청에 맞춰 페이지 요약을 갱신한다", async () => {
    const running = fakeMission({ title: "구현 중" });
    const waiting = fakeMission({ title: "배포 준비", revision: "5" });
    const failed = fakeMission({ title: "검증 실패", state: "failed" });
    const active = fakeTask(running.id, "running");
    const ready = fakeTask(waiting.id, "ready");
    installListClient([running, waiting, failed], [], {
      missionSnapshot: async ({ mission_id }: { mission_id: string }) => ({
        entities: mission_id === running.id ? [
          { kind: "task", value: active }, { kind: "run", value: fakeRun(running.id, active, "running") },
        ] : mission_id === waiting.id ? [{ kind: "task", value: ready }] : [],
        next_cursor: null,
      }),
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<StrictMode><MissionList onClose={vi.fn()} /></StrictMode>);
    const summary = () => ui.container.querySelector('[data-testid="fleet-page-summary"][role="status"]');
    const card = (id: string) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!.textContent;
    try {
      await flushAsync();
      expect(summary()?.textContent).toBe(t("missions.fleet.pageSummary", { running: 2, waiting: 1, failed: 1 }));
      expect(card(running.id)).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card(running.id)).not.toContain(t("missions.fleet.waitingTasks"));
      expect(card(waiting.id)).toContain(t("missions.fleet.waitingTasks"));
      expect(card(failed.id)).toContain(t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") }));
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      expect(summary()?.textContent).toBe(t("missions.fleet.pageSummary", { running: 2, waiting: 1, failed: 0 }));
      act(() => upsertMissionSummaries([{ ...waiting, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(summary()).toBeNull();
      expect(card(waiting.id)).toContain(t("missions.fleet.openDecision", { action: t("missions.banner.open") }));
    } finally { ui.unmount(); }
  });

  it.each(["ready", "planned"] as const)("관제에서 활성 실행 유무에 따라 %s인 할 일의 확인 경로를 구분한다", async state => {
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, state, { title: "배포 파일 검사" });
    const snapshot = vi.fn().mockResolvedValue({ entities: [{ kind: "task", value: task }], next_cursor: null });
    installListClient([mission], [], {
      missionSnapshot: snapshot,
      missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const hint = t("missions.fleet.waitingTasks");
      expect(card().textContent).toContain(t("missions.board.waiting") + " 1");
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", open_decision_count: 1 }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      const active = fakeTask(mission.id, "running");
      snapshot.mockResolvedValue({ entities: [
        { kind: "task", value: task }, { kind: "task", value: active },
        { kind: "run", value: fakeRun(mission.id, active, "running") },
      ], next_cursor: null });
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card().textContent).not.toContain(hint);
      const readyHint = t("missions.fleet.readyTask", { task: task.title, section: t("missions.board.waiting") });
      const plannedHint = t("missions.fleet.plannedTask", { task: task.title, section: t("missions.board.waiting") });
      const description = document.getElementById(card().getAttribute("aria-describedby")!)?.textContent;
      expect(description).toContain(state === "ready" ? readyHint : plannedHint);
      expect(description).not.toContain(state === "ready" ? plannedHint : readyHint);
    } finally { ui.unmount(); }
  });

  it("관제에서 첫 계획의 할 일이 없을 때만 Lead 대화를 안내한다", async () => {
    const mission = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    const page = { mission_id: mission.id, snapshot_id: "first", revision: "5", at_seq: "5",
      expires_at: mission.created_at, next_cursor: null };
    const snapshot = vi.fn().mockResolvedValue({ ...page, entities: [] });
    installListClient([mission], [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const lead = t("missions.workspace.lead");
      const hint = t("missions.fleet.firstPlan", { lead });
      await flushAsync();
      expect(hint).toContain(lead);
      expect(card().textContent).not.toContain(t("missions.detail.noTasks", { lead }));
      expect(card().textContent).toContain(t("missions.missionState.running"));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(hint);
      const task = fakeTask(mission.id, "ready", { kind: "plan", role: "lead" });
      snapshot.mockResolvedValue({ ...page, revision: "6", at_seq: "6", entities: [{ kind: "task", value: task }] });
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(card().textContent).not.toContain(hint);
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
    } finally { ui.unmount(); }
  });

  it("같은 관제 카드의 상태가 갱신되면 첫 계획 대기와 실패 안내가 서로 남지 않는다", async () => {
    const mission = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = () => {
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    const waiting = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
    const failure = t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") });
    try {
      await flushAsync();
      expect(description()).toContain(waiting);
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed", failure_code: null }]));
      await flushAsync();
      expect(description()).not.toContain(waiting);
      expect(description()).toContain(failure);
      expect(description()).toContain(t("missions.outcome.failedNoCode"));

      // 실패한 작업을 재실행하지 않고 더 높은 버전으로 상태가 정정된 경우를 모의한다.
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      await flushAsync();
      expect(description()).toContain(waiting);
      expect(description()).not.toContain(failure);
      expect(description()).not.toContain(t("missions.outcome.failedNoCode"));
    } finally { ui.unmount(); }
  });

  it.each(["completed", "cancelled"] as const)("관제 카드가 %s로 갱신되면 이전 대기·실패 안내를 지운다", async state => {
    const waiting = fakeMission({ state: "running", phase: "planning", plan_revision: 0, revision: "5" });
    const failed = fakeMission({ state: "failed", phase: "done", failure_code: null, revision: "5" });
    installListClient([waiting, failed], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const description = (id: string) => {
      const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!;
      return document.getElementById(card.getAttribute("aria-describedby")!)!.textContent;
    };
    const plan = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
    const retry = t("missions.fleet.afterFailure", { action: t("missions.outcome.sameGoal") });
    const history = t("missions.outcome.failedNoCode");
    try {
      await flushAsync();
      expect(description(waiting.id)).toContain(plan);
      expect(description(failed.id)).toContain(retry);
      expect(description(failed.id)).toContain(history);
      // 실패 카드에는 서버에서 종료 상태가 정정된 경우를 반영한다.
      act(() => upsertMissionSummaries([waiting, failed].map(mission => ({
        ...mission, state, phase: "done", revision: "6",
      }))));
      await flushAsync();
      for (const { id } of [waiting, failed]) {
        const current = description(id);
        expect(current).toContain(t(`missions.missionState.${state}`));
        expect(current).not.toContain(plan);
        expect(current).not.toContain(retry);
        expect(current).not.toContain(history);
      }
    } finally { ui.unmount(); }
  });

  it("관제의 단일 초안에 기본 CLI를 표시하고 실행이 시작되면 실제 CLI로 바꾼다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const primary = newBinding("codex");
    const fallback = newBinding("claude");
    const draft = fakeMission({ state: "draft", phase: "planning", revision: "5", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
    ] });
    const bindings = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [primary, fallback] });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [draft], next_cursor: null });
    const page = { mission_id: draft.id, revision: "5", at_seq: "5", snapshot_id: "draft",
      expires_at: draft.created_at, next_cursor: null };
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({ ...page, entities: [] });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${draft.id}"]`)!;
    try {
      await flushAsync();
      expect(card().textContent).toContain(t("missions.list.primaryCli", { names: "Codex" }));
      expect(card().textContent?.match(/Codex/g)).toHaveLength(1);
      expect(card().textContent).not.toContain("Claude Code");
      const startHint = t("missions.fleet.startDraft", { start: t("missions.draft.start") });
      expect(document.getElementById(card().getAttribute("aria-describedby")!)?.textContent).toContain(startHint);
      expect(card().textContent).not.toContain(t("missions.phase.planning"));
      const task = fakeTask(draft.id, "running");
      const run = fakeRun(draft.id, task, "running", { binding_snapshot: fallback });
      snapshot.mockResolvedValue({ ...page, revision: "6", at_seq: "6", snapshot_id: "live",
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }] });
      act(() => upsertMissionSummaries([{ ...draft, state: "running", revision: "6" }]));
      await flushAsync();
      expect(card().textContent).toContain("CLI · Claude Code");
      expect(card().textContent).not.toContain("Codex");
      expect(card().textContent).not.toContain(startHint);
      expect(card().textContent).toContain(t("missions.phase.planning"));
      expect(bindings).toHaveBeenCalledTimes(1);
    } finally { ui.unmount(); client.dispose(); }
  });

  it.each(["running", "failed"] as const)("%s 목록의 기본 CLI와 관제·상세의 실제 실행 CLI를 구분하고 상세에 저장소를 표시한다", async state => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const primary = newBinding("codex");
    const fallback = newBinding(state === "running" ? "claude" : "opencode");
    const cli = state === "running" ? "Claude Code" : "OpenCode";
    const label = state === "running" ? "CLI · " + cli : t("missions.list.cliHistory", { names: cli });
    const mission = fakeMission({ state, repository_path: "/work/checkout", role_bindings: [
      { role: "lead", primary_binding_id: primary.id, fallback_binding_ids: [] },
      { role: "builder", primary_binding_id: primary.id, fallback_binding_ids: [fallback.id] },
    ] });
    const task = fakeTask(mission.id, state);
    const run = fakeRun(mission.id, task, state, { binding_snapshot: fallback });
    const bindings = vi.spyOn(client, "bindingList").mockResolvedValue({ bindings: [primary, fallback] });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission", value: mission }, { kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const stop = startMissionSync(client);
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const row = () => ui.container.querySelector(".mission-list-open")!;
      expect(row().textContent?.match(/Codex/g)).toHaveLength(1);
      expect(row().textContent).not.toContain(cli);
      expect(bindings).toHaveBeenCalledTimes(1);
      expect(snapshot).not.toHaveBeenCalled();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await flushAsync();
      expect(row().textContent).toContain(label);
      expect(row().textContent).not.toContain("Codex");
      click(row());
      ui.rerender(<MissionPage missionId={mission.id} />);
      await flushAsync(4);
      const header = ui.container.querySelector(".mission-header-title")!;
      expect(header.textContent).toContain("checkout");
      expect(header.querySelector('[title="/work/checkout"]')).not.toBeNull();
      expect(header.textContent).toContain(label);
      click(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`));
      expect(ui.container.querySelector(".mission-detail-meta")?.textContent).toContain(cli);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["failed", "completed", "cancelled"] as const)("새 미션의 시작과 %s 알림이 한 번에 처리돼도 빈 관제에 종료 카드를 표시한다", async state => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state, revision: "3", phase: "done" });
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: "3", at_seq: "3", snapshot_id: "ended",
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission", value: mission }],
    });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
      expect(card()).toBeNull();
      list.mockResolvedValue({ items: [mission], next_cursor: null });
      for (const latest_seq of ["2", "3"]) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(useMissionStore.getState().missions[mission.id]?.state).toBe(state);
      expect(card()).not.toBeNull();
      expect(card()?.textContent).toContain(t(`missions.missionState.${state}`));
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("빈 관제를 연 뒤 새 미션 시작에 성공하면 변경 알림 없이 실행 카드와 건수를 표시한다", async () => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const draft = fakeMission({ state: "draft", revision: "1", goal_ref: await uploadMockText(client, "목표") });
    const running = { ...draft, state: "running" as const, revision: "2" };
    const task = fakeTask(draft.id, "running");
    let started = false;
    vi.spyOn(client.events, "subscribe").mockReturnValue({ dispose: () => {} });
    vi.spyOn(client, "missionList").mockImplementation(async () => ({
      items: started ? [running] : [], next_cursor: null,
    }));
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: draft.id, revision: started ? "2" : "1", at_seq: started ? "2" : "1",
      snapshot_id: "board", expires_at: draft.created_at, next_cursor: null,
      entities: started ? [{ kind: "mission" as const, value: running }, { kind: "task" as const, value: task }]
        : [{ kind: "mission" as const, value: draft }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      started = true;
      return { mission_id: draft.id, revision: "2", event_seq: "2", entity_ids: [] };
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const fleet = renderUi(<MissionList onClose={vi.fn()} />);
    let detail: ReturnType<typeof renderUi> | undefined;
    try {
      await flushAsync();
      expect(fleet.container.querySelector(".mission-fleet-lanes")).toBeNull();
      useMissionUiStore.getState().patchUi(draft.id, { startRequested: true });
      detail = renderUi(<MissionPage missionId={draft.id} />);
      await flushAsync(60);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ action: "start", mission_id: draft.id }));
      expect(useMissionStore.getState().missions[draft.id].state).toBe("running");
      expect(fleet.container.querySelector(`[data-mission-id="${draft.id}"] .mission-fleet-lanes`)?.textContent)
        .toContain(t("missions.board.running") + " 1");
      expect(fleet.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent).toBe("1");
    } finally {
      detail?.unmount();
      fleet.unmount();
      stop();
      client.dispose();
    }
  });

  it("이전 상세 조회가 실패해도 그 사이 도착한 실행 시작 알림을 관제 카드와 실행 상세에 반영한다", async () => {
    const { MissionAgentView } = await import("./MissionAgentView");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5", goal_ref: await uploadMockText(client, "목표") });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "starting");
    const page = (revision: string, state: typeof run.state) => ({
      mission_id: mission.id, revision, at_seq: revision, snapshot_id: revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: { ...mission, revision } },
        { kind: "task" as const, value: task },
        { kind: "run" as const, value: { ...run, state } },
      ],
    });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue(page("5", "starting"));
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<>
      <MissionAgentView missionId={mission.id} taskId={task.id} />
      <MissionList onClose={vi.fn()} />
    </>);
    try {
      await flushAsync(4);
      const detail = () => ui.container.querySelector("[data-testid=detail-run-state]")?.textContent;
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")?.textContent;
      expect(detail()).toBe(t("missions.runState.starting"));
      expect(card()).toContain(t("missions.runState.starting"));
      let fail!: (error: Error) => void;
      snapshot.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }))
        .mockResolvedValue(page("7", "running"));
      for (const latest_seq of ["6", "7", "7"]) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
      }
      expect(snapshot).toHaveBeenCalledTimes(1);
      act(() => fail(new Error("timeout")));
      await flushAsync(4);
      expect(detail()).toBe(t("missions.runState.running"));
      expect(card()).not.toContain(t("missions.runState.starting"));
      expect(card()).toContain(t("missions.runState.running") + " · " + task.title);
      expect(snapshot).toHaveBeenCalledTimes(3); // 실패한 조회, 상세 갱신, 카드 갱신
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each([
    ["completed", ["6", "7"]],
    ["failed", ["6", "7"]],
    ["completed", ["7"]],
  ] as const)("요약 조회가 실패해도 %s 전환을 관제에 반영한다 (알림 %j)", async (state, hints) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: "5", at_seq: "5", snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      let rejectRead!: (error: Error) => void;
      list.mockClear().mockImplementationOnce(() => new Promise((_, reject) => { rejectRead = reject; }))
        .mockResolvedValue({ items: [{ ...mission, revision: "7", state, phase: "done" }], next_cursor: null });
      const terminal = state === "completed" ? "succeeded" : "failed";
      snapshot.mockResolvedValue({
        mission_id: mission.id, revision: "7", at_seq: "7", snapshot_id: "terminal",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "task", value: { ...task, state: terminal } }, { kind: "run", value: { ...run, state: terminal } }],
      });
      for (const latest_seq of hints) {
        act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq } }));
        await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      }
      expect(list).toHaveBeenCalledTimes(1);
      await act(async () => { rejectRead(new Error("timeout")); });
      if (hints.length === 1) {
        expect(list).toHaveBeenCalledTimes(1);
        await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      }
      expect(list).toHaveBeenCalledTimes(2);
      expect(card().textContent).toContain(t(`missions.missionState.${state}`));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(card().textContent).toContain(t(state === "completed" ? "missions.board.finished" : "missions.board.attention") + " 1");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("새로고침과 재접속 때 여러 페이지의 실행 로그를 다음 폴링 전에 복원한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    // 보존 한도(1MiB) 가까이 쌓이고 한글 문자가 64KiB 경계에 걸리면 17번째 페이지에 최신 출력이 온다.
    const first = await uploadMockText(client, "x".repeat(65534) + "\n");
    const full = await uploadMockText(client, "한" + "x".repeat(65531) + "\n");
    const latest = await uploadMockText(client, "최신 출력\n");
    const pages = [first, ...Array.from({ length: 15 }, () => full), latest];
    const offsets = pages.map((_, i) => String(i * Number(first.bytes)));
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "snapshot",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ after_offset }) => {
      const body = pages[offsets.indexOf(after_offset)] ?? null;
      return { body_ref: body, next_offset: String(Number(after_offset) + Number(body?.bytes ?? 0)), complete: false };
    });
    vi.useFakeTimers();
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const checkOutput = async () => {
        await act(async () => { await vi.advanceTimersByTimeAsync(0); });
        const card = ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
        expect(card.textContent).toContain(t("missions.missionState.running"));
        expect(card.textContent).toContain(t("missions.team.liveCount", { count: 1 }));
        expect(card.querySelector(".mission-fleet-output")?.textContent).toBe("최신 출력");
        expect(card.textContent).not.toContain(t("missions.fleet.lastOutput"));
        expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(offsets);
        activity.mockClear();
      };
      await checkOutput();
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await checkOutput();
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await checkOutput();
      act(() => publishTransportStatus({ connected: false, generation: 2 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(activity).not.toHaveBeenCalled();
      expect(ui.container.querySelector(".mission-fleet-output")?.textContent).toBe("최신 출력");
      expect(ui.container.querySelector(".mission-fleet-grid")?.textContent).toContain(t("missions.fleet.lastOutput"));
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await checkOutput();
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("개별 요청 중인 미션을 일괄 %s 건수와 대상 안내, 요청에서 제외한다", async (action, state, other) => {
    const busy = fakeMission({ title: "처리 중", state });
    const ready = fakeMission({ title: "배포 확인", state });
    const opposite = fakeMission({ title: "다른 상태", state: other });
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      await pending;
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    installListClient([busy, ready, opposite, fakeMission({ state: "pausing" })], [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(`[data-mission-id="${busy.id}"] .mission-list-toggle`));
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!;
      expect(button.disabled).toBe(false);
      expect(button.textContent).toBe(t("missions.fleet.pageControl", { action: t(`missions.control.${action}`), count: 1 }));
      expect(button.getAttribute("aria-description")).toContain(ready.title);
      expect(button.getAttribute("aria-description")).not.toContain(busy.title);
      const name = button.textContent;
      click(button);
      expect(button.disabled).toBe(true);
      expect(button.textContent).toBe(name);
      expect(button.getAttribute("aria-description")).toContain(ready.title);
      expect(button.getAttribute("aria-description")).not.toContain(busy.title);
      expect(control.mock.calls.map(([p]) => [p.mission_id, p.action])).toEqual([[busy.id, action], [ready.id, action]]);
    } finally {
      await act(async () => finish());
      ui.unmount();
    }
  });

  it.each([
    ["pause", "running", "paused", "카드"],
    ["resume", "paused", "running", "카드"],
    ["pause", "running", "completed", "필터"],
    ["resume", "paused", "running", "검색창"],
  ] as const)("실시간 갱신으로 페이지 %s 버튼이 사라지면 %s → %s 전환 후 %s에서 이어 간다", async (action, state, next, focus) => {
    const mission = fakeMission({ state });
    const client = installListClient([mission], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      if (focus === "필터") click(filter);
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid=fleet-${action}]`)!;
      act(() => button.focus());
      expect(document.activeElement).toBe(button);
      if (focus === "검색창") act(() => search.focus());
      act(() => upsertMissionSummaries([{ ...mission, state: next, revision: "6" }]));
      expect(button.isConnected).toBe(false);
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open");
      expect(document.activeElement).toBe(focus === "필터" ? filter : focus === "검색창" ? search : card);
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); }
  });

  it("연결이 끊겨 페이지 제어 버튼이 비활성화되면 첫 카드에서 탐색을 이어 간다", async () => {
    const client = installListClient([fakeMission(), fakeMission()], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pause]")!;
      act(() => pause.focus());
      expect(document.activeElement).toBe(pause);
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(pause.disabled).toBe(true);
      expect(document.activeElement).toBe(ui.container.querySelector(".mission-fleet-grid .mission-list-open"));
      expect(client.controlCalls).toHaveLength(0);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each([false, true])("페이지 제어 후 결과에 초점을 두고 사용자가 이동한 초점을 되돌리지 않는다 (검색으로 이동 %s)", async move => {
    const mission = fakeMission({ state: "running" });
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const fake = installListClient([mission], [], {
      missionControl: async () => {
        await gate;
        return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
      },
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const pause = ui.container.querySelector<HTMLButtonElement>("[data-testid=fleet-pause]")!;
      const result = ui.container.querySelector<HTMLElement>("[data-testid=fleet-control-result]")!;
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      act(() => pause.focus());
      click(pause);
      expect(document.activeElement).toBe(result);
      expect(result.getAttribute("tabindex")).toBe("-1");
      if (move) act(() => search.focus());
      fake.lists.active = [{ ...mission, state: "paused", revision: "6" }];
      await act(async () => release());
      await flushAsync();
      expect(pause.isConnected).toBe(false);
      expect(ui.container.querySelector("[data-testid=fleet-resume]")).not.toBeNull();
      expect(document.activeElement).toBe(move ? search : result);
    } finally { release(); ui.unmount(); }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("관제 현재 페이지에서만 일괄 %s하고 일부 실패와 변경된 상태를 표시한다", async (action, state, next) => {
    const missions = Array.from({ length: 8 }, (_, i) => fakeMission({
      title: `작업 ${i}`, state: i === 0 ? next : state,
    }));
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (mission_id === missions[1].id && failOnce) {
        failOnce = false;
        throw new RpcClientError("INTERNAL", "failed");
      }
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: next, revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    let failOnce = true;
    const fake = installListClient(missions, [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      const button = ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!;
      expect(button.textContent).toContain("5");
      const summary = () => ui.container.querySelector('[data-testid="fleet-control-result"][role="status"]')?.textContent;
      const label = t(`missions.control.${action}`);
      click(button);
      expect(button.disabled).toBe(true);
      expect(summary()).toBe(t("missions.fleet.controlPending", { action: label, count: 5 }));
      await flushAsync(4);
      expect(control.mock.calls.map(([p]) => p)).toMatchObject(missions.slice(1, 6).map(m => ({
        mission_id: m.id, expected_revision: m.revision, action,
      })));
      expect(fake.listCalls).toHaveLength(2);
      const card = (i: number) => ui.container.querySelector(`[data-mission-id="${missions[i].id}"]`)?.textContent;
      expect(card(1)).toContain(t(`missions.missionState.${state}`));
      expect(card(2)).toContain(t(`missions.missionState.${next}`));
      const alert = ui.container.querySelector('[role="alert"]')?.textContent;
      expect(alert).toContain(missions[1].title);
      expect(alert).toContain(t("missions.error.code.internal"));
      expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 4, failed: 1 }));
      click(button);
      expect(summary()).toBe(t("missions.fleet.controlPending", { action: label, count: 1 }));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(6);
      expect(control.mock.calls[5][0].mission_id).toBe(missions[1].id);
      expect(card(1)).toContain(t(`missions.missionState.${next}`));
      expect(ui.container.querySelector('[role="alert"]')).toBeNull();
      expect(summary()).toBe(t("missions.fleet.controlResult", { action: label, succeeded: 1, failed: 0 }));
    } finally {
      ui.unmount();
    }
  });

  it.each([
    ["pause", "running", "paused"],
    ["resume", "paused", "running"],
  ] as const)("관제 일괄 %s 실패 후 같은 제목의 미션 중 선택한 한 건만 재시도한다", async (action, state, next) => {
    const missions = [fakeMission({ title: "배포", state }), fakeMission({ title: "배포", state })];
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      if (fail) throw new RpcClientError("INTERNAL", "failed");
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: next, revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    let fail = true;
    const fake = installListClient(missions, [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector<HTMLButtonElement>(`[data-testid="fleet-${action}"]`)!);
      await flushAsync(4);
      const retry = (id: string) => Array.from(ui.container.querySelectorAll<HTMLButtonElement>('[role="alert"] button'))
        .find(button => button.getAttribute("aria-label") === `${t("missions.error.action.retry")} · 배포 · ${id} · ${t(`missions.control.${action}`)}`);
      expect(retry(missions[0].id)).toBeDefined();
      fail = false;
      control.mockClear();
      const target = missions[1];
      click(retry(target.id)!);
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(target.id);
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control.mock.calls[0][0]).toMatchObject({ mission_id: target.id, action, expected_revision: target.revision });
      expect(retry(target.id)).toBeUndefined();
      expect(retry(missions[0].id)).toBeDefined();
      expect(ui.container.querySelector(`[data-mission-id="${target.id}"]`)?.textContent).toContain(t(`missions.missionState.${next}`));
    } finally {
      ui.unmount();
    }
  });

  it("관제에서 연결 끊김을 알리고 재접속하면 안내를 지우고 카드 상태를 자동 갱신한다", async () => {
    const mission = fakeMission({ state: "running" });
    const fake = installListClient([mission], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")?.textContent;
      await flushAsync();
      expect(card()).toContain(t("missions.missionState.running"));
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(ui.container.querySelector('[role="alert"]')?.textContent).toContain(t("missions.fleet.disconnected"));
      expect(card()).toContain(t("missions.missionState.running"));
      fake.lists.active = [{ ...mission, state: "paused", revision: String(Number(mission.revision) + 1) }];
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.disconnected"));
      expect(card()).toContain(t("missions.missionState.paused"));
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each(["상세", "페이지 관리"])("%s에서 연결이 끊기면 완료 수를 보존하고 실행과 자동 재시도는 새 응답으로만 표시한다", async mode => {
    const mission = fakeMission();
    const done = fakeTask(mission.id, "succeeded");
    const task = fakeTask(mission.id, "running", { title: "Compile API" });
    const run = fakeRun(mission.id, task, "running", { binding_snapshot: newBinding("codex") });
    const waiting = fakeTask(mission.id, "blocked", {
      title: "Retry UI", blocked_code: "transient_retry", dispatch_after_unix_ms: String(Date.now() + 60000),
    });
    let restored = false;
    const missionSnapshot = vi.fn(async () => ({
      entities: restored ? [{ kind: "task", value: done }] : [
        { kind: "task", value: done }, { kind: "task", value: task },
        { kind: "run", value: run }, { kind: "task", value: waiting },
      ],
      next_cursor: null,
    }));
    installListClient([mission], [], {
      missionSnapshot, missionActivity: async () => ({ body_ref: null, next_offset: "0", complete: false }),
      ...(mode === "상세" && { missionProgress: async () => ({ items: [] }) }),
    });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const panel = () => ui.container.querySelector(mode === "상세" ? ".fleet-inspector" : ".mission-fleet-grid .mission-list-open")!;
    const status = () => panel().querySelector("[data-execution-status]")?.textContent;
    const lastKnown = t("missions.fleet.lastKnownState", { state: t("missions.missionState.running") });
    const completed = t("missions.team.doneCount", { count: 1 });
    try {
      await flushAsync();
      if (mode === "상세") {
        click(ui.container.querySelector("[data-card-id]"));
        await flushAsync();
      }
      expect(status()).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(panel().querySelector("[data-fleet-run]")?.textContent).toContain(task.title);
      expect(panel().querySelector(".mission-fleet-wait")?.textContent).toContain(waiting.title);
      missionSnapshot.mockClear();
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      expect(panel().querySelector(".mission-fleet-state")?.textContent).toContain(lastKnown);
      expect(status()).toBe(`${t("missions.office.offline")} · ${completed} / 3`);
      expect(panel().querySelector(".mission-fleet-progress")).not.toBeNull();
      expect(panel().querySelector("[data-fleet-run], .mission-fleet-wait, .mission-fleet-lanes")).toBeNull();
      expect(panel().textContent).not.toContain("CLI · Codex");
      if (mode === "상세") expect(panel().querySelector(".fleet-usage")).not.toBeNull();
      expect(missionSnapshot).not.toHaveBeenCalled();
      restored = true;
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await flushAsync();
      expect(panel().textContent).not.toContain(lastKnown);
      expect(status()).toBe(`${t("missions.team.liveCount", { count: 0 })} · ${completed} / 1`);
      expect(panel().querySelector(".mission-fleet-lanes")).not.toBeNull();
      expect(panel().textContent).not.toContain(task.title);
      expect(panel().textContent).not.toContain(waiting.title);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it("연결이 끊기면 실행 현황 재시도와 다음 페이지 요청을 멈추고 재접속 시 처음부터 읽는다", async () => {
    const busy = fakeMission();
    const slow = fakeMission();
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    let initial = true;
    const missionSnapshot = vi.fn(async ({ mission_id }: Parameters<DaemonClient["missionSnapshot"]>[0]) => {
      if (initial) {
        if (mission_id === busy.id) throw new RpcClientError("BUSY", "busy", true);
        await pending;
        return { entities: [], snapshot_id: "old", next_cursor: "next" };
      }
      return { entities: [], next_cursor: null };
    });
    installListClient([busy, slow], [], { missionSnapshot });
    vi.useFakeTimers();
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
      expect(ui.container.textContent).toContain(t("missions.fleet.retrying"));
      act(() => publishTransportStatus({ connected: false, generation: 1 }));
      initial = false;
      await act(async () => { finish(); await pending; });
      await tick(5000);
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
      const statuses = ui.container.querySelectorAll(".mission-fleet-grid [data-execution-status]");
      expect([...statuses].map(el => el.textContent)).toEqual([t("missions.office.offline"), t("missions.office.offline")]);
      missionSnapshot.mockClear();
      act(() => publishTransportStatus({ connected: true, generation: 1 }));
      await tick(0);
      expect(missionSnapshot).toHaveBeenCalledTimes(2);
      for (const m of [busy, slow]) {
        expect(missionSnapshot).toHaveBeenCalledWith({ mission_id: m.id, snapshot_id: null, cursor: null });
      }
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(2);
    } finally {
      finish();
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
      vi.useRealTimers();
    }
  });

  it("재접속 후 같은 버전의 카드도 초기 조회 실패에서 복구하고 보관함은 읽지 않는다", async () => {
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const snapshot = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({
      mission_id: mission.id, revision: mission.revision, at_seq: mission.revision, snapshot_id: "fresh",
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "task", value: task }],
    });
    const fake = installListClient([mission], [], { missionSnapshot: snapshot });
    publishTransportStatus({ connected: true, generation: 1 });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(ui.container.textContent).toContain(t("missions.fleet.snapshotError"));
      act(() => publishTransportStatus({ connected: true, generation: 2 }));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.snapshotError"));
      expect(ui.container.querySelector(".mission-fleet-lanes")?.textContent).toContain(t("missions.board.running") + " 1");
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(fake.listCalls.map(call => call.archived)).toEqual([false, false]);
    } finally {
      ui.unmount();
      resetTransportFeedForTests();
      resetMissionConnectionForTests();
    }
  });

  it.each([
    ["pause", "running", "running"],
    ["pause", "running", "pausing"],
    ["pause", "running", "paused"],
    ["resume", "paused", "paused"],
    ["resume", "paused", "running"],
  ] as const)("%s 응답 실패 후 알림 없이 관제와 상세를 서버 상태로 맞춘다 (%s → %s)", async (action, initial, next) => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: initial, revision: "5" });
    let current = mission;
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, revision: current.revision, at_seq: current.revision, snapshot_id: current.revision,
      expires_at: mission.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value: current }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      if (next !== initial) current = { ...mission, state: next, revision: "6" };
      throw new RpcClientError("INTERNAL", "control failed");
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<><MissionPage missionId={mission.id} /><MissionList onClose={vi.fn()} /></>);
    const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`);
    try {
      await flushAsync();
      expect(card()?.textContent).toContain(`${t(`missions.missionState.${initial}`)} · `);
      click(ui.container.querySelector('[data-testid="mission-quick-toggle"]'));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, action, expected_revision: "5" }));
      const label = t(`missions.missionState.${next}`);
      expect(card()?.textContent).toContain(`${label} · `);
      expect(ui.container.querySelector(".mission-header .mission-state")?.textContent).toBe(label);
      const alert = ui.container.querySelector('.mission-control-error [role="alert"]');
      if (initial === next) {
        expect(alert?.textContent).toContain(t(`missions.control.${action}`));
        expect(alert?.textContent).toContain(t("missions.error.code.internal"));
        expect(alert?.querySelector<HTMLButtonElement>('[data-action="retry"]')?.disabled).toBe(false);
      } else {
        expect(alert).toBeNull();
      }
    } finally {
      ui.unmount();
      stop();
      client.dispose();
    }
  });

  it.each([
    ["성공", "stopping"],
    ["성공", "cancelled"],
    ["실패", "running"],
    ["실패", "stopping"],
    ["실패", "cancelled"],
  ] as const)("중단 응답 %s 시 변경 알림 없이도 서버의 %s 상태를 관제와 상세에 반영한다", async (response, state) => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const other = fakeMission({ title: mission.title, repository_path: mission.repository_path, repository_id: mission.repository_id });
    let current = mission;
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [other, mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async ({ mission_id }) => {
      const value = mission_id === other.id ? other : current;
      return {
        mission_id, revision: value.revision, at_seq: value.revision, snapshot_id: value.revision,
        expires_at: value.created_at, next_cursor: null, entities: [{ kind: "mission" as const, value }],
      };
    });
    const control = vi.spyOn(client, "missionControl").mockImplementation(async () => {
      if (state !== "running") current = { ...mission, state, revision: "6" };
      if (response === "실패") throw new RpcClientError("INTERNAL", "cancel reply lost");
      return { mission_id: mission.id, revision: current.revision, event_seq: current.revision, entity_ids: [] };
    });
    const stop = startMissionSync(client);
    const page = renderUi(<></>);
    openMissionFleet();
    const fleet = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (id = mission.id) => fleet.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`);
    const find = (id: string) => page.container.querySelector(`[data-testid="${id}"]`);
    try {
      await flushAsync();
      expect(card()?.textContent).toContain(t("missions.missionState.running"));
      expect(card()?.textContent).toContain(mission.id);
      click(card());
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      page.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      click(find("mission-quick-stop"));
      expect(find("mission-cancel-confirm")?.textContent).toContain(mission.id);
      expect(control).not.toHaveBeenCalled();
      click(find("mission-cancel-ok"));
      const header = page.container.querySelector(".mission-header-title")!;
      expect(header.textContent).toContain(t("missions.control.cancelPending"));
      expect(header.textContent).toContain(mission.id);
      await flushAsync(4);
      expect(header.textContent).not.toContain(t("missions.control.cancelPending"));
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: mission.id, action: "cancel" }));
      const label = t(`missions.missionState.${state}`);
      expect(card()?.textContent).toContain(label);
      expect(page.container.querySelector(".mission-state")?.textContent).toBe(label);
      expect(Boolean(find("mission-control-error"))).toBe(state === "running");
      expect(Boolean(find("mission-quick-stop"))).toBe(state === "running");
      if (state === "running") {
        const alert = find("mission-control-error")!.querySelector('[role="alert"]')!;
        expect(alert.textContent).toContain(t("missions.control.cancelFailed"));
        expect(alert.textContent).toContain(mission.id);
        expect(alert.textContent).toContain(t("missions.error.code.internal"));
        click(alert.querySelector('[data-action="retry"]'));
        expect(find("mission-cancel-confirm")?.textContent).toContain(mission.id);
        expect(control).toHaveBeenCalledTimes(1);
        control.mockImplementationOnce(async () => {
          current = { ...mission, state: "cancelled", revision: "6" };
          return { mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: [] };
        });
        click(find("mission-cancel-ok"));
        await flushAsync(4);
        expect(control).toHaveBeenCalledTimes(2);
        expect(control).toHaveBeenLastCalledWith(expect.objectContaining({
          mission_id: mission.id, action: "cancel", expected_revision: mission.revision,
        }));
        expect(card()?.textContent).toContain(t("missions.missionState.cancelled"));
        expect(page.container.querySelector(".mission-state")?.textContent).toBe(t("missions.missionState.cancelled"));
        expect(find("mission-control-error")).toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
      }
      expect(card(other.id)?.textContent).toContain(t("missions.missionState.running"));
    } finally {
      fleet.unmount();
      page.unmount();
      stop();
      client.dispose();
    }
  });

  it.each(["running", "failed"] as const)("%s 카드에서 보드와 상세를 열고 미션 상태에 맞는 제어만 보낸다", async state => {
    const { MissionPage } = await import("./MissionPage");
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state, revision: "5", repository_path: "/work/project/repo" });
    let task = fakeTask(mission.id, "failed", { active_run_id: null });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    let current = mission;
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, revision: current.revision, at_seq: current.revision, snapshot_id: "snapshot",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "mission" as const, value: current }, { kind: "task" as const, value: task }],
    }));
    const control = vi.spyOn(client, "missionControl").mockImplementation(async ({ action }) => {
      const revision = String(Number(current.revision) + 1);
      current = action === "cancel" ? { ...current, revision, state: "cancelled" }
        : { ...current, revision, archived_at: mission.updated_at };
      return { mission_id: mission.id, revision, event_seq: revision, entity_ids: [] };
    });
    const taskControl = vi.spyOn(client, "missionTaskControl").mockImplementation(async ({ action }) => {
      const revision = String(Number(current.revision) + 1);
      task = { ...task, state: action === "retry" ? "ready" : "cancelled" };
      current = { ...current, revision };
      return { mission_id: mission.id, revision, event_seq: revision, entity_ids: [] };
    });
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    let fleet: ReturnType<typeof renderUi> | undefined;
    const find = (id: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`);
    try {
      await flushAsync();
      click(find(`mission-list-filter-${state}`));
      click(ui.container.querySelector(".mission-fleet-grid button"));
      const store = useWorkbenchStore.getState();
      const tab = store.tabs.find(item => item.id === store.activeTabId);
      if (tab?.kind !== "mission") throw new Error("mission tab missing");
      expect(tab.missionId).toBe(mission.id);
      ui.rerender(<MissionPage missionId={tab.missionId} />);
      await flushAsync();
      click(ui.container.querySelector(`[data-board-task="${task.id}"] .orchestration-title`));
      expect(find("task-retry")?.disabled).toBe(state === "failed");
      // 변경 알림 없이 응답만으로 이미 열린 관제 카드와 상세가 함께 갱신돼야 한다.
      act(() => openMissionFleet());
      fleet = renderUi(<MissionList onClose={vi.fn()} />);
      await flushAsync();
      const card = () => fleet?.container.querySelector(`[data-mission-id="${mission.id}"] .mission-fleet-lanes`);
      expect(card()?.querySelector(".mission-list-decisions b")?.textContent).toBe("1");
      const taskStatus = () => ui.container.querySelector('.mission-task-actions [role="status"]')?.textContent;
      if (state === "running") {
        click(find("task-retry"));
        expect(taskStatus()).toBe(t("missions.detail.retryPending"));
        expect(find("task-retry")?.disabled).toBe(true);
        await flushAsync();
        expect(taskStatus()).toBeFalsy();
        expect(taskControl).toHaveBeenCalledWith(expect.objectContaining({
          mission_id: mission.id, task_id: task.id, action: "retry", expected_revision: "5",
        }));
        expect(find("task-retry")).toBeNull();
        expect(card()).not.toBeNull();
        expect(card()?.querySelector(".mission-list-decisions")).toBeNull();
        expect(card()?.textContent).toContain(t("missions.board.waiting") + " 1");
        click(find("task-cancel"));
        click(find("task-cancel-confirm")?.querySelector("button.danger") ?? null);
        expect(taskStatus()).toBe(t("missions.detail.cancelPending"));
        await flushAsync();
        expect(taskStatus()).toBeFalsy();
        expect(taskControl).toHaveBeenLastCalledWith(expect.objectContaining({
          mission_id: mission.id, task_id: task.id, action: "cancel", expected_revision: "6",
        }));
        expect(find("task-cancel")).toBeNull();
        expect(card()?.textContent).toContain(t("missions.board.finished") + " 1");
        click(find("mission-quick-stop"));
        const dialog = find("mission-cancel-confirm")!;
        const description = dialog.querySelector(`[id="${dialog.getAttribute("aria-describedby")}"]`);
        expect(description?.textContent).toContain(mission.title);
        expect(description?.textContent).toContain(mission.repository_path);
        expect(description?.textContent).toContain(t("missions.control.cancelBody", { runs: 0 }));
      } else {
        expect(find("task-cancel")).toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
        expect(taskControl).not.toHaveBeenCalled();
        click(find("mission-archive"));
      }
      expect(control).not.toHaveBeenCalled();
      const action = state === "running" ? "cancel" : "archive";
      click(find(`mission-${action}-ok`));
      const pending = t(`missions.control.${action}Pending`);
      expect(find(`mission-${action}-confirm`)).toBeNull();
      expect(ui.container.querySelector(".mission-header-title")?.textContent).toContain(pending);
      if (action === "cancel") expect(document.activeElement).toBe(ui.container.querySelector(".mission-state"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(pending);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: mission.id, action, expected_revision: state === "running" ? "7" : "5",
      }));
      if (state === "running") {
        expect(ui.container.querySelector(".mission-state.state-cancelled")).not.toBeNull();
        expect(find("mission-quick-stop")).toBeNull();
      } else {
        expect(useWorkbenchStore.getState().tabs.some(item => item.id === tab.id)).toBe(false);
      }
      expect(card()).toBeNull();
    } finally {
      fleet?.unmount();
      ui.unmount();
      dismissArchiveUndoToast();
      await flushAsync(1);
      stop();
      client.dispose();
    }
  });

  it("보관함에서 관제로 전환하면 검색창에 초점이 돌아오는 순간 전체 필터의 검색 결과를 설명한다", async () => {
    installListClient([fakeMission({ title: "결제 연동" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const ui = renderUi(<MissionList onClose={() => undefined} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      setValue(search, "결제");
      const toggle = ui.container.querySelector<HTMLButtonElement>("[data-testid=toggle-fleet]")!;
      toggle.focus();
      const onFocus = vi.fn(() => search.getAttribute("aria-describedby")?.split(" ")
        .map(id => document.getElementById(id)?.textContent));
      search.addEventListener("focus", onFocus, { once: true });
      click(toggle);
      expect(document.activeElement).toBe(search);
      expect(onFocus).toHaveReturnedWith(["결제 · 검색 결과 1개", t("missions.list.keyboardHint")]);
    } finally { ui.unmount(); }
  });

  it("보관함을 본 뒤에도 보관된 실패는 제외하고 관리 화면에서 돌아오면 실패 필터를 복원한다", async () => {
    const failed = fakeMission({ state: "failed" });
    const archived = fakeMission({ state: "failed", archived_at: "2026-09-13T03:00:00Z" });
    installListClient([failed, fakeMission({ state: "completed" })], [archived], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    const failedFilter = () => ui.container.querySelector('[data-testid="mission-list-filter-failed"]')!;
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-archived]"));
      await flushAsync();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(failedFilter().querySelector(".mission-list-count")?.textContent).toBe("1");
      click(failedFilter());
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(useMissionUiStore.getState().perMission[failed.id]?.rightPane).toBe("board");
      ui.rerender(<div />);
      openMissionFleet();
      ui.rerender(list);
      await flushAsync();
      expect(failedFilter().getAttribute("aria-pressed")).toBe("true");
      expect(ui.container.querySelectorAll(".mission-fleet-grid button")).toHaveLength(1);
      expect(ui.container.querySelector(".mission-fleet-grid button")?.getAttribute("data-mission-id")).toBe(failed.id);
    } finally { ui.unmount(); }
  });

  it("관제에서 선택한 필터를 다시 활성화하면 초점과 페이지를 유지하고 다른 필터만 첫 페이지로 이동한다", async () => {
    const missions = Array.from({ length: 7 }, () => fakeMission({ state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (key: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${key}]`)!;
    const selected = () => [...ui.container.querySelectorAll('.mission-list-filter[aria-pressed="true"]')];
    const page = () => ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent;
    try {
      await flushAsync();
      click(filter("running"));
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(page()).toBe("2 / 2");
      const running = filter("running");
      running.focus();
      click(running);
      expect(document.activeElement).toBe(running);
      expect(selected()).toEqual([running]);
      expect(page()).toBe("2 / 2");
      filter("all").focus();
      click(filter("all"));
      expect(selected()).toEqual([filter("all")]);
      expect(page()).toBe("1 / 2");
    } finally { ui.unmount(); }
  });

  it("관제 검색어 앞부분을 지워도 결과가 같으면 500건의 상태를 다시 집계하지 않는다", async () => {
    let reads = 0;
    let pathReads = 0;
    const missions = Array.from({ length: 500 }, (_, i) => ({
      ...fakeMission({ id: `deploy-${i}`, title: "배포 검토" }),
      get repository_path() { pathReads++; return `/work/repo-${i}`; },
      get state() {
        reads++;
        return "running" as const;
      },
    }));
    installListClient([...missions, fakeMission({ title: "설계 검증", state: "running" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("[type=search]")!;
      const count = () => ui.container.querySelector("[data-testid=mission-list-filter-running] .mission-list-count")?.textContent;
      setValue(search, "배포 검토");
      expect(count()).toBe("500");
      pathReads = 0;
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent).toMatch(/^2 /);
      // 페이지의 6건만 카드 이름·저장소 표시·일괄 조작 설명에서 각각 한 번 읽는다.
      const pageReads = 6 * 3;
      expect(pathReads).toBe(pageReads);
      pathReads = 0;
      reads = 0;
      setValue(search, "검토");
      expect(pathReads).toBe(pageReads);
      expect(reads).toBeLessThan(500);
      expect(count()).toBe("500");
      setValue(search, "검");
      expect(count()).toBe("501");
    } finally { ui.unmount(); }
  });

  it("관제 상태 필터를 다시 선택하면 500건의 저장소 이름을 다시 비교하지 않는다", async () => {
    let reads = 0;
    const missions = Array.from({ length: 500 }, (_, i) => ({
      ...fakeMission({ id: String(i), title: "배포", state: i % 2 ? "running" : "failed" }),
      get repository_path() { reads++; return `/work/repo-${i}`; },
    }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const select = (filter: string) => click(ui.container.querySelector(`[data-testid=mission-list-filter-${filter}]`)!);
    try {
      await flushAsync();
      select("running");
      select("failed");
      reads = 0;
      select("all");
      select("running");
      select("failed");
      // 각 전환에서 현재 페이지 6건의 이름·저장소·일괄 조작 설명만 읽는다.
      expect(reads).toBeLessThanOrEqual(3 * 6 * 3);
      const cards = ui.container.querySelectorAll(".mission-fleet-grid .mission-list-open");
      expect(cards).toHaveLength(6);
      for (const card of cards) expect(Number(card.getAttribute("data-mission-id")) % 2).toBe(0);
      const first = missions[Number(cards[0].getAttribute("data-mission-id"))];
      const second = missions[Number(cards[1].getAttribute("data-mission-id"))];
      expect(cards[0].textContent).not.toContain("ID · ");
      act(() => upsertMissionSummaries([{ ...second, repository_path: first.repository_path, revision: "6" }]));
      expect(cards[0].textContent).toContain(`ID · ${first.id}`);
    } finally { ui.unmount(); }
  });

  it("결정·확정 대기를 포함한 일시정지 미션을 모아 보고 현재 페이지의 미션만 재개한다", async () => {
    const paused = Array.from({ length: 7 }, (_, i) => fakeMission({
      title: `작업 ${i}`, state: "paused", revision: "5",
      open_decision_count: i === 0 ? 1 : 0, phase: i === 1 ? "awaiting_acceptance" : "planning",
    }));
    const running = fakeMission({ state: "running" });
    const control = vi.fn(async ({ mission_id }: MissionControlParams) => {
      fake.lists.active = fake.lists.active.map(m => m.id === mission_id ? { ...m, state: "running", revision: "6" } : m);
      return { mission_id, revision: "6", event_seq: "6", entity_ids: [] };
    });
    const fake = installListClient([running, ...paused], [], {
      missionControl: control, missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (state: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${state}]`)!;
    const cards = () => [...ui.container.querySelectorAll(".mission-fleet-grid button")].map(card => card.getAttribute("data-mission-id"));
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      expect(filter("paused")?.textContent).toBe(t("missions.missionState.paused") + "7");
      click(filter("paused"));
      expect(cards()).toEqual(paused.slice(0, 6).map(m => m.id));
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(cards()).toEqual([paused[6].id]);
      click(ui.container.querySelector("[data-testid=fleet-resume]"));
      await flushAsync(4);
      expect(control).toHaveBeenCalledTimes(1);
      expect(control).toHaveBeenCalledWith(expect.objectContaining({ mission_id: paused[6].id, action: "resume" }));
      expect(filter("paused").querySelector(".mission-list-count")?.textContent).toBe("6");
      expect(filter("running").querySelector(".mission-list-count")?.textContent).toBe("2");
      expect(cards()).toEqual(paused.slice(0, 6).map(m => m.id));
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(filter("paused")).toBeNull();
      expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("관제 조치 필요는 결정·확정·실패를 한 번씩 모으고 해결되면 카드와 건수를 갱신한다", async () => {
    const decision = fakeMission({ state: "running", phase: "awaiting_acceptance", open_decision_count: 2, revision: "5" });
    const acceptance = fakeMission({ state: "running", phase: "awaiting_acceptance", open_decision_count: 0 });
    const failed = fakeMission({ state: "failed", open_decision_count: 1 });
    const others = Array.from({ length: 7 }, () => fakeMission({ state: "running", phase: "planning", open_decision_count: 0 }));
    installListClient([...others, decision, acceptance, failed, fakeMission({ state: "completed" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const filter = ui.container.querySelector('[data-testid="mission-list-filter-attention"]')!;
      expect(filter.textContent).toBe(t("missions.fleet.attention") + "3");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(filter);
      const cards = () => ui.container.querySelectorAll(".mission-fleet-grid button");
      const reason = (id: string) => ui.container.querySelector(`[data-mission-id="${id}"] [data-attention]`);
      expect(cards()).toHaveLength(3);
      expect(reason(decision.id)?.textContent).toContain(t("missions.list.group.decision"));
      expect(reason(acceptance.id)?.getAttribute("data-attention")).toBe("acceptance");
      expect(reason(failed.id)?.textContent).toContain(t("missions.missionState.failed"));
      act(() => upsertMissionSummaries([{ ...decision, revision: "6", open_decision_count: 0 }]));
      expect(reason(decision.id)?.getAttribute("data-attention")).toBe("acceptance");
      act(() => upsertMissionSummaries([{ ...decision, revision: "7", state: "completed", open_decision_count: 0 }]));
      expect(cards()).toHaveLength(2);
      expect(filter.querySelector(".mission-list-count")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(ui.container.querySelector('[data-testid="mission-list-filter-attention"]')).toBeNull();
      expect(ui.container.querySelector('[data-testid="mission-list-filter-all"]')?.getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("실행 중·확정 대기·실패 건수를 전체 페이지에서 집계하고 검색과 상태 변경을 반영한다", async () => {
    const active = fakeMission({ title: "API 작업", state: "running" });
    const decision = fakeMission({ title: "API 결정", state: "running", phase: "planning", plan_revision: 0, open_decision_count: 1 });
    const failed = fakeMission({ title: "API 실패", state: "failed" });
    const others = (["draft", "paused", "pausing", "stopping", "completed", "cancelled"] as const)
      .map(state => fakeMission({ title: `API ${state}`, state }));
    installListClient([active, decision, failed, ...others, fakeMission({ title: "다른 실패", state: "failed" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const filter = (state: string) => ui.container.querySelector<HTMLButtonElement>(`[data-testid=mission-list-filter-${state}]`)!;
    const cards = () => [...ui.container.querySelectorAll(".mission-fleet-grid button")].map(card => card.getAttribute("data-mission-id"));
    try {
      await flushAsync();
      expect(filter("running")?.textContent).toBe(t("missions.missionState.running") + "2");
      expect(filter("failed")?.textContent).toBe(t("missions.missionState.failed") + "2");
      const pending = { ...active, phase: "awaiting_acceptance" as const, revision: "6" };
      act(() => upsertMissionSummaries([pending]));
      expect(filter("acceptance").classList.contains("attention")).toBe(true);
      expect(filter("acceptance").textContent).toBe(t("missions.list.group.acceptance") + "1");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(filter("running"));
      expect(filter("running").getAttribute("aria-pressed")).toBe("true");
      expect(cards().sort()).toEqual([active.id, decision.id].sort());
      const hint = t("missions.fleet.reviewResult", { result: t("missions.result.title") });
      expect(ui.container.querySelector(`[data-mission-id="${active.id}"]`)?.textContent).toContain(hint);
      expect(ui.container.querySelector(`[data-mission-id="${decision.id}"]`)?.textContent).not.toContain(hint);
      expect(filter("decision").textContent).toBe(t("missions.list.group.decision") + "1");
      click(filter("decision"));
      expect(cards()).toEqual([decision.id]);
      await flushAsync();
      const openDecision = t("missions.fleet.openDecision", { action: t("missions.banner.open") });
      const waiting = t("missions.fleet.firstPlan", { lead: t("missions.workspace.lead") });
      expect(ui.container.textContent).toContain(openDecision);
      expect(ui.container.textContent).not.toContain(waiting);
      act(() => upsertMissionSummaries([{ ...decision, open_decision_count: 0, revision: "6" }]));
      expect(cards()).toEqual([]);
      click(filter("running"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(openDecision);
      expect(ui.container.textContent).toContain(waiting);
      setValue(ui.container.querySelector("input")!, "API");
      click(filter("failed"));
      expect(cards()).toEqual([failed.id]);
      expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("1");
      act(() => upsertMissionSummaries([{ ...pending, state: "failed", revision: "7" }]));
      expect(cards().sort()).toEqual([active.id, failed.id].sort());
      expect(filter("acceptance").classList.contains("attention")).toBe(false);
      expect(ui.container.textContent).not.toContain(hint);
      expect(filter("running").querySelector(".mission-list-count")?.textContent).toBe("1");
      expect(filter("failed").querySelector(".mission-list-count")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(filter("failed")).toBeNull();
      expect(filter("running")).toBeNull();
      expect(filter("all").getAttribute("aria-pressed")).toBe("true");
    } finally { ui.unmount(); }
  });

  it("실행 중 카드가 필터에서 빠지면 인접 카드에서 관리를 이어가고 마지막에는 필터로 돌아간다", async () => {
    const missions = Array.from({ length: 3 }, (_, i) => fakeMission({ state: "running", title: `작업 ${i}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const running = ui.container.querySelector<HTMLButtonElement>("[data-testid=mission-list-filter-running]")!;
      click(running);
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      const [first, middle, last] = cards();
      const finish = (card: HTMLButtonElement) => {
        const mission = missions.find(item => item.id === card.dataset.missionId)!;
        act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "failed" }]));
      };
      middle.focus();
      finish(middle);
      expect(document.activeElement).toBe(last);
      expect(running.querySelector(".mission-list-count")?.textContent).toBe("2");
      finish(last);
      expect(document.activeElement).toBe(first);
      finish(first);
      expect(cards()).toHaveLength(0);
      expect(document.activeElement).toBe(running);
      click(ui.container.querySelector("[data-testid=mission-list-filter-failed]"));
      expect(cards()).toHaveLength(3);
      const target = cards()[0];
      click(target);
      expect(useMissionUiStore.getState().perMission[target.dataset.missionId!]?.rightPane).toBe("board");
    } finally { ui.unmount(); }
  });

  it.each([7, 13])("실행 중 미션 %i개에서 완료로 다음 페이지 버튼이 사라지거나 비활성화되면 첫 카드로 초점을 옮긴다", async size => {
    const missions = Array.from({ length: size }, () => fakeMission({ state: "running" }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const next = ui.container.querySelector<HTMLButtonElement>(".mission-fleet-pages button:last-child")!;
      next.focus();
      if (size === 13) click(next);
      expect(document.activeElement).toBe(next);
      act(() => upsertMissionSummaries([{ ...missions[size - 1], revision: "6", state: "completed" }]));
      expect(next.isConnected && !next.disabled).toBe(false);
      const cards = ui.container.querySelectorAll(".mission-fleet-grid button");
      expect(document.activeElement).toBe(cards[0]);
      pressKey(cards[0], "ArrowDown");
      expect(document.activeElement).toBe(cards[1]);
    } finally { ui.unmount(); }
  });

  it("관제 카드에서 검색창으로 옮긴 초점은 해당 미션이 완료돼도 유지한다", async () => {
    const mission = fakeMission({ state: "running" });
    installListClient([mission], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(mission.id);
      search.focus();
      act(() => upsertMissionSummaries([{ ...mission, revision: "6", state: "completed" }]));
      expect(ui.container.querySelector(".mission-fleet-grid")).toBeNull();
      expect(document.activeElement).toBe(search);
    } finally { ui.unmount(); }
  });

  it.each(["Escape", "결과 없음 초기화"])("%s로 관제 검색을 지우면 정렬을 유지하고 첫 페이지부터 탐색한다", async mode => {
    const matches = Array.from({ length: 7 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    const first = fakeMission({ title: "Alpha" });
    installListClient([...matches, first], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      const sort = ui.container.querySelector<HTMLSelectElement>("select")!;
      const filter = (key: string) => ui.container.querySelector(`[data-testid=mission-list-filter-${key}]`)!;
      const page = () => ui.container.querySelector(".mission-fleet-pages [role=status]")?.textContent;
      click(filter("running"));
      setValue(sort, "title");
      setValue(search, "Demo");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      expect(page()).toBe("2 / 2");
      if (mode === "Escape") {
        search.focus();
        pressKey(search, "Escape");
        expect(filter("running").getAttribute("aria-pressed")).toBe("true");
      } else {
        act(() => upsertMissionSummaries(matches.map(mission => ({ ...mission, revision: "6", state: "completed" }))));
        const reset = [...ui.container.querySelectorAll("button")].find(button => button.textContent === t("missions.list.resetFilters"))!;
        search.focus();
        pressKey(search, "ArrowDown");
        expect(document.activeElement).toBe(reset);
        const status = document.getElementById(search.getAttribute("aria-describedby")!)!;
        expect(status.textContent).toContain(t("missions.list.noMatch"));
        expect(status.textContent).toContain(t("missions.fleet.resetHint"));
        pressKey(reset, "ArrowUp");
        expect(document.activeElement).toBe(search);
        pressKey(search, "ArrowDown");
        click(reset);
        expect(filter("all").getAttribute("aria-pressed")).toBe("true");
      }
      expect(close).not.toHaveBeenCalled();
      expect(search.value).toBe("");
      expect(sort.value).toBe("title");
      expect(page()).toBe("1 / 2");
      expect(document.activeElement).toBe(search);
      pressKey(search, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(first.id);
    } finally { ui.unmount(); }
  });

  it.each([7, 13])("%i건 중 마지막 페이지가 사라지면 이전 페이지에 머물고 결과가 늘어도 건너뛰지 않는다", async size => {
    const missions = Array.from({ length: size }, (_, i) => fakeMission({ title: "Demo " + (i + 1) }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      click(ui.container.querySelector("[data-testid=mission-list-filter-running]"));
      const cards = () => [...ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid button")];
      const last = missions[size - 1];
      const next = ui.container.querySelector(".mission-fleet-pages button:last-child");
      click(next);
      if (size === 13) click(next);
      expect(cards().map(card => card.dataset.missionId)).toEqual([last.id]);
      act(() => upsertMissionSummaries([{ ...last, state: "paused", revision: "6" }]));
      const previous = missions.slice(-7, -1).map(m => m.id);
      expect(cards().map(card => card.dataset.missionId)).toEqual(previous);
      act(() => upsertMissionSummaries([{ ...last, state: "running", revision: "7" }]));
      expect(cards().map(card => card.dataset.missionId)).toEqual(previous);
      click(cards()[0]);
      expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(size === 7 ? 0 : 1);
    } finally { ui.unmount(); }
  });

  it.each(["ko", "en"] as const)("%s 관제 페이지 버튼은 목적지를 알리고 비활성화될 때 첫 카드로 초점을 넘긴다", async language => {
    const original = useI18nStore.getState().language;
    useI18nStore.setState({ language });
    const missions = Array.from({ length: 13 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("select")!, "title");
      const nav = ui.container.querySelector("nav.mission-fleet-pages")!;
      expect(nav.getAttribute("aria-label")).toBe(t("missions.fleet.title"));
      const [previous, next] = nav.querySelectorAll<HTMLButtonElement>("button");
      expect(previous.disabled).toBe(true);
      expect(previous.hasAttribute("aria-label")).toBe(false);
      expect(previous.textContent).toBe(t("missions.fleet.previous"));
      next.focus();
      click(next);
      expect(document.activeElement).toBe(next);
      const lastPageName = next.getAttribute("aria-label");
      const firstPageName = previous.getAttribute("aria-label");
      click(next);
      expect(next.disabled).toBe(true);
      expect(next.hasAttribute("aria-label")).toBe(false);
      expect(next.textContent).toBe(t("missions.fleet.next"));
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[12].id);
      const repeat = new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true });
      document.activeElement!.dispatchEvent(repeat);
      expect(repeat.defaultPrevented).toBe(true);
      expect(lastPageName).toBe(language === "ko" ? "다음 페이지 · 3페이지" : "Next page · Page 3");
      expect(firstPageName).toBe(language === "ko" ? "이전 페이지 · 1페이지" : "Previous page · Page 1");
      previous.focus();
      click(previous);
      expect(document.activeElement).toBe(previous);
      click(previous);
      expect(previous.disabled).toBe(true);
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[0].id);
      pressKey(document.activeElement!, "ArrowDown");
      expect(document.activeElement?.getAttribute("data-mission-id")).toBe(missions[1].id);
    } finally {
      ui.unmount();
      useI18nStore.setState({ language: original });
    }
  });

  it("검색 결과의 페이지 경계를 방향키로 넘고 Home·End로 처음과 끝의 미션 관리 화면에 접근한다", async () => {
    const missions = Array.from({ length: 14 }, (_, i) => fakeMission({ title: `Demo ${i + 1}` }));
    installListClient([...missions, fakeMission({ title: "Other" })], [], {
      missionSnapshot: async () => ({ entities: [], next_cursor: null }),
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={useWorkbenchStore.getState().closeModal} />);
    try {
      await flushAsync();
      const search = ui.container.querySelector<HTMLInputElement>("input[type=search]")!;
      setValue(search, "Demo");
      setValue(ui.container.querySelector("select")!, "title");
      const focusedId = () => document.activeElement?.getAttribute("data-mission-id");
      const move = (key: string) => pressKey(document.activeElement!, key);
      pressKey(search, "ArrowDown");
      expect(focusedId()).toBe(missions[0].id);
      for (let n = 0; n < 5; n++) move("ArrowDown");
      expect(focusedId()).toBe(missions[5].id);
      pressKey(document.activeElement!, "ArrowDown", { shiftKey: true });
      expect(focusedId()).toBe(missions[5].id);
      move("ArrowDown");
      expect(focusedId()).toBe(missions[6].id);
      move("ArrowUp");
      expect(focusedId()).toBe(missions[5].id);
      move("End");
      expect(focusedId()).toBe(missions[13].id);
      move("ArrowDown");
      expect(focusedId()).toBe(missions[13].id);
      move("Home");
      expect(focusedId()).toBe(missions[0].id);
      move("ArrowUp");
      expect(document.activeElement).toBe(search);
      move("ArrowDown");
      move("End");
      click(document.activeElement);
      expect(useMissionUiStore.getState().perMission[missions[13].id]?.rightPane).toBe("board");
      expect(missionListReturn(useWorkbenchStore.getState())?.fleetPage).toBe(2);
    } finally { ui.unmount(); }
  });

  it.each([
    ["관리 카드", 250], ["상세 패널", 250],
    ["관리 카드", 5000], ["상세 패널", 5000],
  ] as const)("화면 밖으로 나간 %s의 로그를 %ims 후 마지막 위치부터 재개한다", async (mode, awayMs) => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = await uploadMockText(client, "[command:failed] npm test · exit 1\nAPI 검사");
    const next = await uploadMockText(client, " 완료");
    const end = String(Number(first.bytes) + Number(next.bytes));
    const read = vi.spyOn(client, "artifactRead");
    const nextReads = () => read.mock.calls.filter(([params]) => params.artifact_id === next.id);
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "1", revision: mission.revision, at_seq: "1",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let releaseLatest!: () => void;
    const latest = new Promise<void>(resolve => { releaseLatest = resolve; });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockImplementationOnce(async () => { await pending; return { body_ref: next, next_offset: end, complete: false }; })
      .mockImplementation(async () => { await latest; return { body_ref: null, next_offset: end, complete: false }; });
    const observe = vi.fn();
    const disconnect = vi.fn();
    let intersect!: (...states: boolean[]) => void;
    vi.stubGlobal("IntersectionObserver", class {
      observe = observe;
      disconnect = disconnect;
      constructor(notify: (entries: { isIntersecting: boolean }[]) => void) {
        intersect = (...states) => act(() => notify(states.map(isIntersecting => ({ isIntersecting }))));
      }
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      if (mode === "상세 패널") {
        click(ui.container.querySelector("[data-card-id]"));
        await tick(0);
      }
      const host = ui.container.querySelector(mode === "상세 패널" ? ".fleet-inspector" : ".mission-fleet-grid .mission-list-open")!;
      expect(observe).toHaveBeenLastCalledWith(host);
      intersect(true, false);
      await tick(2000);
      expect(activity).not.toHaveBeenCalled();
      intersect(true);
      await tick(0);
      expect(host.querySelector(".mission-fleet-output")?.textContent).toBe("API 검사");
      expect(host.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test");
      intersect(false);
      await tick(awayMs);
      expect(activity).toHaveBeenCalledTimes(1);
      intersect(true);
      if (awayMs < 1000) {
        await tick(999 - awayMs);
        expect(activity).toHaveBeenCalledTimes(1);
        expect(host.querySelector(".mission-fleet-output")?.textContent).toBe("API 검사");
        expect(host.textContent).not.toContain(t("missions.detail.activityLoading"));
        await tick(1);
      } else {
        await tick(0);
        expect(host.querySelector(".mission-fleet-output, .mission-fleet-recent-issue")).toBeNull();
        expect(host.querySelector('[aria-busy="true"]')?.textContent).toBe(t("missions.detail.activityLoading"));
        expect(host.querySelector("[data-last-output] bdi")?.textContent).toBe(mode === "상세 패널" ? "API 검사" : undefined);
      }
      expect(activity).toHaveBeenCalledTimes(2);
      intersect(false);
      await act(async () => release());
      await tick(5000);
      expect(activity).toHaveBeenCalledTimes(2);
      expect(nextReads()).toHaveLength(0);
      // 복귀 알림 직후 다시 화면 밖으로 나가면 대기하던 본문도 계속 보류한다.
      intersect(true);
      intersect(false);
      await tick(0);
      expect(nextReads()).toHaveLength(0);
      intersect(true);
      await tick(0);
      expect(nextReads()).toHaveLength(1);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, end]);
      expect(host.querySelector(".mission-fleet-output")).toBeNull();
      if (mode === "상세 패널") {
        expect(host.querySelector("[data-last-output] bdi")?.textContent).toBe("API 검사");
      }
      await act(async () => releaseLatest());
      await tick(0);
      expect(host.querySelector(".mission-fleet-output")?.textContent).toBe("API 검사 완료");
      expect(host.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test");
      expect(host.querySelector("[data-last-output]")).toBeNull();
      expect(host.textContent).not.toContain(t("missions.detail.activityLoading"));
      disconnect.mockClear();
      click(ui.container.querySelector("[data-testid=fleet-output-toggle]"));
      expect(disconnect).toHaveBeenCalledOnce();
      intersect(false);
      intersect(true);
      await tick(2000);
      expect(activity).toHaveBeenCalledTimes(3);
    } finally {
      ui.unmount();
      release();
      releaseLatest();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      client.dispose();
    }
  });

  it.each([
    { mode: "빠른 응답", changed: false, delayedLog: false, wait: 250 },
    { mode: "같은 실행", changed: false, delayedLog: false, wait: 3000 },
    { mode: "다른 실행", changed: true, delayedLog: false, wait: 3000 },
    { mode: "로그 응답 대기 중", changed: false, delayedLog: true, wait: 3000 },
    { mode: "로그 응답 대기 중 빠른 복귀", changed: false, delayedLog: true, wait: 250 },
    { mode: "로그 응답 대기 중 실행 교체", changed: true, delayedLog: true, wait: 3000 },
  ])("새 실행 현황을 기다리는 동안 이전 로그를 폴링하지 않고 확인한 실행의 위치에서 재개한다 ($mode)",
    async ({ changed, delayedLog, wait }) => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission({ revision: "5", semantic_revision: "5" });
      const task = fakeTask(mission.id, "running");
      const run = fakeRun(mission.id, task, "running");
      const nextTask = changed ? fakeTask(mission.id, "running") : task;
      const nextRun = changed ? fakeRun(mission.id, nextTask, "running") : run;
      const first = await uploadMockText(client, "API 검사");
      const next = await uploadMockText(client, changed ? "UI 빌드" : " 완료");
      const read = vi.spyOn(client, "artifactRead");
      const firstReads = () => read.mock.calls.filter(([params]) => params.artifact_id === first.id);
      const page = (revision: string, currentTask: typeof task, currentRun: typeof run) => ({
        mission_id: mission.id, snapshot_id: revision, revision, at_seq: revision,
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "task" as const, value: currentTask }, { kind: "run" as const, value: currentRun }],
      });
      let releaseSnapshot!: () => void;
      let releaseLog!: () => void;
      const pendingSnapshot = new Promise<void>(resolve => { releaseSnapshot = resolve; });
      const pendingLog = new Promise<void>(resolve => { releaseLog = resolve; });
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValueOnce(page("5", task, run))
        .mockImplementationOnce(async () => { await pendingSnapshot; return page("6", nextTask, nextRun); });
      const activity = vi.spyOn(client, "missionActivity")
        .mockImplementationOnce(async () => {
          if (delayedLog) await pendingLog;
          return { body_ref: first, next_offset: first.bytes, complete: false };
        })
        .mockResolvedValue({ body_ref: next, next_offset: String(Number(next.bytes) + (changed ? 0 : Number(first.bytes))), complete: false });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      const output = () => ui.container.querySelector(".mission-fleet-output")?.textContent;
      try {
        await tick(0);
        expect(activity).toHaveBeenCalledOnce();
        if (!delayedLog) expect(output()).toBe("API 검사");
        act(() => upsertMissionSummaries([{ ...mission, revision: "6", semantic_revision: "6" }]));
        await tick(0);
        expect(snapshot).toHaveBeenCalledTimes(2);
        await act(async () => releaseLog());
        await tick(wait);
        expect(output()).toBeUndefined();
        expect(activity).toHaveBeenCalledOnce();
        if (delayedLog) expect(firstReads()).toHaveLength(0);
        await act(async () => releaseSnapshot());
        if (wait < 1000) {
          await tick(1000 - wait - 1);
          expect(activity).toHaveBeenCalledOnce();
          expect(output()).toBe("API 검사");
          await tick(1);
        } else await tick(0);
        expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([
          [run.id, "0"], [nextRun.id, changed ? "0" : first.bytes],
        ]);
        expect(output()).toBe(changed ? "UI 빌드" : "API 검사 완료");
        expect(firstReads()).toHaveLength(delayedLog && changed ? 0 : 1);
      } finally {
        ui.unmount();
        releaseLog();
        releaseSnapshot();
        vi.useRealTimers();
        client.dispose();
      }
    },
  );

  function logSourceIds(container: HTMLElement) {
    return Array.from(container.querySelectorAll(".mission-fleet-log-source"),
      badge => badge.closest<HTMLElement>("[data-fleet-run]")?.dataset.fleetRun);
  }

  it.each(["같은 실행", "다른 실행", "조회 중 숨김"])("숨긴 창의 관제 갱신을 합치고 복귀 시 최신 실행만 조회한다 (%s)", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ revision: "5", semantic_revision: "5" });
    const a = fakeTask(mission.id, "running");
    const b = fakeTask(mission.id, "running");
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:02.000Z" });
    const second = fakeRun(mission.id, b, "running", { last_activity_at: "2026-09-13T01:00:01.000Z" });
    const start = await uploadMockText(client, "API 검사");
    const same = mode === "같은 실행";
    const next = await uploadMockText(client, same ? " 완료" : "UI 빌드");
    const page = (revision: string) => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: { ...mission, revision } },
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: {
          ...second, last_activity_at: revision === "8" && !same ? "2026-09-13T01:00:03.000Z" : second.last_activity_at,
        } },
      ],
    });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValueOnce(page("5"))
      .mockImplementation(async () => { await pending; return page("8"); });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: start, next_offset: start.bytes, complete: false })
      .mockResolvedValue({ body_ref: next, next_offset: String(Number(next.bytes) + (same ? Number(start.bytes) : 0)), complete: false });
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const setHidden = (value: boolean) => act(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick(0);
      expect(ui.container.querySelector(".mission-fleet-output")?.textContent).toBe("API 검사");
      if (mode === "조회 중 숨김") act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      const started = mode === "조회 중 숨김" ? 2 : 1;
      expect(snapshot).toHaveBeenCalledTimes(started);
      setHidden(true);
      for (const revision of ["7", "8"]) {
        act(() => upsertMissionSummaries([{ ...mission, revision }]));
        await tick(1000);
      }
      if (mode === "조회 중 숨김") await act(async () => release());
      await tick(1000);
      expect(snapshot).toHaveBeenCalledTimes(started);
      expect(activity).toHaveBeenCalledTimes(1);

      setHidden(false);
      await tick(0);
      if (mode !== "조회 중 숨김") {
        await tick(1500);
        expect(logSourceIds(ui.container)).toEqual([]);
        expect(ui.container.querySelector(".mission-fleet-output")).toBeNull();
        expect(activity).toHaveBeenCalledTimes(1);
        await act(async () => release());
        await tick(0);
      }
      // 숨기기 전 시작한 요청이 최신 상태를 받았다면 복귀하면서 다시 조회하지 않는다.
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(logSourceIds(ui.container)).toEqual([same ? first.id : second.id]);
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([
        [first.id, "0"], same ? [first.id, start.bytes] : [second.id, "0"],
      ]);
      expect(ui.container.querySelector(".mission-fleet-output")?.textContent).toBe(same ? "API 검사 완료" : "UI 빌드");
    } finally {
      ui.unmount();
      release();
      vi.useRealTimers();
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Reflect.deleteProperty(document, "hidden");
      client.dispose();
    }
  });

  it.each(["활동 갱신", "최신 응답", "상태 변경", "출력 재개"])("병렬 실행 조회 중 연속된 활동 알림을 합치고 최신 출력을 표시한다 (%s)", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ revision: "5", semantic_revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "API" });
    const b = fakeTask(mission.id, "running", { title: "UI" });
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:02.000Z" });
    const second = fakeRun(mission.id, b, "running", { last_activity_at: "2026-09-13T01:00:01.000Z" });
    const api = await uploadMockText(client, "API 검사 중");
    const uiBuild = await uploadMockText(client, "UI 빌드 중");
    const page = (revision: string) => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: { ...mission, revision, semantic_revision: revision === "9" ? "9" : "5" } },
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: {
          ...second, last_activity_at: Number(revision) >= 8 ? "2026-09-13T01:00:03.000Z" : second.last_activity_at,
          observed_model: revision === "9" ? "ui-observed" : null,
        } },
      ],
    });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot")
      .mockResolvedValueOnce(page("5"))
      .mockImplementationOnce(async () => { await pending; return page(mode === "최신 응답" ? "8" : "6"); })
      .mockResolvedValue(page(mode === "상태 변경" ? "9" : "8"));
    const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
      const body = run_id === first.id ? api : uiBuild;
      return { body_ref: after_offset === "0" ? body : null, next_offset: body.bytes, complete: false };
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const flush = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
    const output = () => ui.container.querySelector(".mission-fleet-output")?.textContent;
    const toggle = () => click(ui.container.querySelector("[data-testid=fleet-output-toggle]"));
    try {
      await flush();
      expect(output()).toBe("API 검사 중");
      expect(logSourceIds(ui.container)).toEqual([first.id]);
      if (mode === "출력 재개") toggle();
      for (const revision of ["6", "7", "8"]) {
        act(() => upsertMissionSummaries([{ ...mission, revision }]));
        if (mode === "출력 재개" && revision === "6") toggle();
        await flush();
      }
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(activity).toHaveBeenCalledTimes(1);
      expect(output()).toBe(mode === "출력 재개" ? undefined : "API 검사 중");
      expect(logSourceIds(ui.container)).toEqual(mode === "출력 재개" ? [] : [first.id]);
      if (mode === "상태 변경") {
        act(() => upsertMissionSummaries([{ ...mission, revision: "9", semantic_revision: "9" }]));
        await flush();
        expect(snapshot).toHaveBeenCalledTimes(3);
        expect(output()).toBe("UI 빌드 중");
      }
      await act(async () => release());
      await flush();
      expect(snapshot).toHaveBeenCalledTimes(mode === "최신 응답" ? 2 : 3);
      expect(activity.mock.calls.map(([p]) => p.run_id)).toEqual([first.id, second.id]);
      expect(output()).toBe("UI 빌드 중");
      expect(logSourceIds(ui.container)).toEqual([second.id]);
      if (mode === "상태 변경") expect(ui.container.textContent).toContain("ui-observed");
    } finally {
      ui.unmount();
      release();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("상세 패널에서 동명 실행의 ID가 겹칠 때만 전체 ID를 표시하고 단일 실행으로 돌아오면 보조 표시를 지운다", async () => {
    const mission = fakeMission();
    const entries = ["api-123456", "web-123456", "cli-789012"].map(id => {
      const task = fakeTask(mission.id, "running", { title: "Build" });
      const run = fakeRun(mission.id, task, "running", {
        id, binding_snapshot: newBinding("codex"), last_activity_at: id === "api-123456" ? "2026-09-13T01:00:02.000Z" : null,
      });
      task.active_run_id = id;
      return [{ kind: "task", value: task }, { kind: "run", value: run }];
    });
    let count = entries.length;
    const activity = vi.fn(async () => ({ body_ref: null, next_offset: "0", complete: false }));
    installListClient([mission], [], {
      missionProgress: async () => ({ items: [] }),
      missionSnapshot: async () => ({ entities: entries.slice(0, count).flat(), next_cursor: null }),
      missionActivity: activity,
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const row = (id: string) => ui.container.querySelector(`.fleet-inspector [data-fleet-run="${id}"]`)!;
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      expect(row("api-123456").textContent).toContain("api-123456");
      expect(row("web-123456").textContent).toContain("web-123456");
      expect(row("cli-789012").textContent).toContain("789012");
      expect(row("cli-789012").textContent).not.toContain("cli-789012");
      expect(row("api-123456").querySelector(".mission-fleet-log-source")?.textContent).toBe(t("missions.fleet.outputSource"));
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({ run_id: "api-123456" }));
      count = 1;
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(row("api-123456").textContent).not.toContain("123456");
      expect(ui.container.querySelector(".mission-fleet-log-source")).toBeNull();
      expect(ui.container.querySelector(".fleet-inspector")?.textContent).toContain("CLI · Codex");
    } finally { ui.unmount(); }
  });

  it("관제에서 로그를 바꿔도 지정한 담당자에게만 보내고 실행이 교체되면 초안을 보존한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const api = fakeTask(mission.id, "running", { title: "API 구현" });
    const review = fakeTask(mission.id, "running", { title: "화면 검토", role: "reviewer" });
    const first = fakeRun(mission.id, api, "running");
    const second = fakeRun(mission.id, review, "running");
    const old = { ...first, id: "previous-run" };
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: "snap", at_seq: mission.revision, revision: mission.revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "mission" as const, value: mission },
        { kind: "task" as const, value: api }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: review }, { kind: "run" as const, value: second },
        { kind: "run" as const, value: old },
      ],
    }));
    const question = await uploadMockText(client, JSON.stringify({ result: { question_text: "어느 경로를 쓸까요?" } }) + "\n");
    vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id }) => ({
      body_ref: run_id === first.id ? question : null, next_offset: question.bytes, complete: true,
    }));
    const send = vi.spyOn(client, "missionMessage").mockResolvedValue({
      mission_id: mission.id, revision: "6", event_seq: "6", entity_ids: ["instruction"],
    });
    // 목 데몬은 이 작업을 모른다. 본문 업로드만 작업 없이 받고 전송 경로는 그대로 둔다.
    const begin = client.artifactBegin.bind(client);
    vi.spyOn(client, "artifactBegin").mockImplementation(params => begin({ ...params, mission_id: null }));
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-card-id]"));
      await flushAsync();
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const chat = (id: string) => panel.querySelector(`[data-fleet-run="${id}"] button`);
      const input = () => panel.querySelector<HTMLTextAreaElement>("[data-testid=task-composer-input]")!;
      const submit = () => panel.querySelector<HTMLButtonElement>("[data-testid=task-composer-send]")!;
      expect(chat(old.id)).toBeNull();
      click(chat(first.id));
      await flushAsync();
      expect(document.activeElement).toBe(input());
      expect(panel.querySelector(".mission-fleet-output")?.textContent).toBe("어느 경로를 쓸까요?");
      setValue(input(), "새 경로로 구현");
      const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
      expect(picker.value).toBe(first.id);
      setValue(picker, second.id);
      expect(input().getAttribute("aria-label")).toContain(api.title);
      click([...panel.querySelectorAll(".fleet-agent-chat button")].find(b => b.textContent === t("missions.fleet.recipientLog"))!);
      expect(picker.value).toBe(first.id);
      expect(input().value).toBe("새 경로로 구현");
      setValue(picker, second.id);
      click(submit());
      await flushAsync(20);
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].target_task_id).toBe(api.id);
      click(chat(second.id));
      await flushAsync();
      setValue(input(), "검토 초안");
      pressKey(input(), "Escape");
      expect(panel.querySelector(".fleet-agent-chat")).toBeNull();
      expect(document.activeElement).toBe(chat(second.id));
      click(chat(second.id));
      await flushAsync();
      expect(input().value).toBe("검토 초안");
      const commit = client.artifactCommit.bind(client);
      vi.spyOn(client, "artifactCommit").mockImplementationOnce(async params => {
        const ref = await commit(params);
        useMissionStore.setState(s => ({
          tasks: { ...s.tasks, [review.id]: { ...review, active_run_id: "reassigned" } },
        }));
        return ref;
      });
      click(submit());
      await flushAsync(20);
      expect(submit().disabled).toBe(true);
      expect(panel.textContent).toContain(t("missions.fleet.recipientChanged"));
      expect(input().value).toBe("검토 초안");
      pressKey(input(), "Enter", { ctrlKey: true });
      expect(send).toHaveBeenCalledTimes(1);
      const decision = fakeDecision(mission.id, { requesting_run_id: second.id, affected_task_ids: [review.id] });
      act(() => useMissionStore.setState(s => ({
        tasks: { ...s.tasks, [review.id]: { ...review, active_run_id: null, state: "awaiting_input" as const } },
        runs: { ...s.runs, [second.id]: { ...second, state: "succeeded" as const } },
        decisions: { [decision.id]: decision },
      })));
      expect(panel.querySelector(".fleet-agent-chat")?.textContent).toContain(t("missions.talk.answer"));
      expect(submit().disabled).toBe(true);
      expect(input().value).toBe("검토 초안");
    } finally { ui.unmount(); stop(); client.dispose(); }
  });

  it("상세 패널에서 동명 실행의 출력을 고정하고 선택 해제나 실행 종료 시 최신 로그로 복귀한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ revision: "5", semantic_revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "검사" });
    const b = fakeTask(mission.id, "running", { title: "검사" });
    const first = fakeRun(mission.id, a, "running", {
      binding_snapshot: newBinding("codex"), last_activity_at: "2026-09-13T01:00:02Z",
    });
    const second = fakeRun(mission.id, b, "running", {
      binding_snapshot: newBinding("claude"), last_activity_at: "2026-09-13T01:00:01Z",
    });
    const api = await uploadMockText(client, "API 검사 중\n");
    const uiLog = await uploadMockText(client, "[command:failed] npm run build · exit 2\nUI 빌드 중\n");
    let revision = "5";
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: { ...first } },
        { kind: "task" as const, value: { ...b } }, { kind: "run" as const, value: { ...second } },
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
      const body = run_id === first.id ? api : uiLog;
      return { body_ref: after_offset === "0" ? body : null, next_offset: body.bytes, complete: false };
    });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async () => { await act(async () => { await vi.advanceTimersByTimeAsync(0); }); };
    try {
      await tick();
      expect(ui.container.querySelector(".mission-fleet-grid select")).toBeNull();
      click(ui.container.querySelector("[data-card-id]"));
      await tick();
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
      const output = () => panel.querySelector(".mission-fleet-output")?.textContent;
      const issue = () => panel.querySelector(".mission-fleet-recent-issue");
      expect(picker.value).toBe("");
      expect(output()).toBe("API 검사 중");
      for (const run of [first, second]) {
        expect(Array.from(picker.options).find(option => option.value === run.id)?.text).toContain(run.id.slice(-6));
      }
      setValue(picker, second.id);
      await tick();
      expect(output()).toBe("UI 빌드 중");
      expect(issue()?.textContent).toContain("npm run build");
      expect(logSourceIds(panel)).toEqual([second.id]);
      snapshot.mockClear();
      activity.mockClear();
      revision = "6";
      first.last_activity_at = "2026-09-13T01:00:04Z";
      act(() => upsertMissionSummaries([{ ...mission, revision }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(snapshot).not.toHaveBeenCalled();
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[second.id, uiLog.bytes]]);
      expect(picker.value).toBe(second.id);
      expect(output()).toBe("UI 빌드 중");

      activity.mockClear();
      setValue(picker, "");
      await tick();
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, api.bytes]]);
      expect(logSourceIds(panel)).toEqual([first.id]);
      expect(output()).toBe("API 검사 중");
      expect(issue()).toBeNull();
      setValue(picker, second.id);
      await tick();
      expect(issue()?.textContent).toContain("npm run build");
      picker.focus();
      second.state = "succeeded";
      b.state = "succeeded";
      b.active_run_id = null;
      revision = "7";
      act(() => upsertMissionSummaries([{ ...mission, revision, semantic_revision: revision }]));
      await tick();
      expect(panel.querySelector(".fleet-output-picker")).toBeNull();
      expect(document.activeElement).toBe(panel);
      expect(panel.textContent).toContain(t("missions.fleet.followResumed"));
      expect(output()).toBe("API 검사 중");
      expect(issue()).toBeNull();
    } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
  });

  it.each(["출력 없이 종료", "출력 후 종료", "조회 위치 만료"])(
    "관제 상세에서 첫 조회, 출력 대기, 종료를 구분하고 유효한 로그만 표시한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const task = fakeTask(mission.id, "running");
      const run = fakeRun(mission.id, task, "running");
      const last = await uploadMockText(client, "API 검사 완료\n");
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
      });
      const empty = { body_ref: null, next_offset: "0", complete: false };
      const activity = vi.spyOn(client, "missionActivity").mockResolvedValue(empty);
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick();
        expect(ui.container.querySelector(".mission-fleet-grid")?.textContent).not.toContain(t("missions.fleet.waitingOutput"));
        activity.mockClear().mockImplementationOnce(async () => { await pending; return empty; });
        click(ui.container.querySelector("[data-card-id]"));
        await tick();
        const panel = ui.container.querySelector(".fleet-inspector")!;
        const output = () => panel.querySelector(".mission-fleet-output")?.textContent;
        expect(panel.querySelector('[role="status"][aria-busy="true"]')?.textContent).toBe(t("missions.detail.activityLoading"));
        expect(panel.textContent).not.toContain(t("missions.fleet.waitingOutput"));
        release();
        await tick();
        expect(panel.textContent).toContain(t("missions.fleet.waitingOutput"));
        expect(panel.textContent).not.toContain(t("missions.detail.activityLoading"));
        expect(output()).toBeUndefined();
        if (mode !== "출력 없이 종료") {
          activity.mockResolvedValueOnce({ body_ref: last, next_offset: last.bytes, complete: false });
          await tick(1000);
          expect(output()).toBe("API 검사 완료");
          expect(panel.textContent).not.toContain(t("missions.fleet.waitingOutput"));
        }
        if (mode === "조회 위치 만료") {
          activity.mockRejectedValueOnce(new RpcClientError("INVALID_ARGUMENT", "invalid offset"));
          await tick(1000);
          expect(panel.textContent).toContain(t("missions.fleet.activityRetry"));
          expect(panel.textContent).not.toContain("API 검사 완료");
          expect(panel.querySelector("[data-last-output]")).toBeNull();
        }
        const hasOutput = mode === "출력 후 종료";
        activity.mockResolvedValueOnce({ ...empty, next_offset: hasOutput ? last.bytes : "0", complete: true });
        await tick(1000);
        expect(panel.textContent).toContain(t(hasOutput ? "missions.detail.activityFinished" : "missions.detail.activityFinishedEmpty"));
        expect(panel.textContent).not.toContain(t("missions.fleet.waitingOutput"));
        expect(panel.textContent).not.toContain(t("missions.fleet.activityRetry"));
        expect(output()).toBe(hasOutput ? "API 검사 완료" : undefined);
        activity.mockClear();
        await tick(3000);
        expect(activity).not.toHaveBeenCalled();
      } finally { ui.unmount(); release(); vi.useRealTimers(); client.dispose(); }
    },
  );

  it.each(["조회 중", "다른 실행으로 전환 후"])("%s 로그 보존 범위가 바뀌면 새 출력 대기와 재시도 중에 이전 구간을 지운다", async mode => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
    const otherTask = fakeTask(mission.id, "running", { title: "UI" });
    const otherRun = fakeRun(mission.id, otherTask, "running");
    const away = mode === "다른 실행으로 전환 후";
    const first = await uploadMockText(client, "[command:failed] npm test · exit 1\n이전 출력");
    const next = await uploadMockText(client, "새 출력");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task", value: task }, { kind: "run", value: run },
        { kind: "task", value: otherTask }, { kind: "run", value: otherRun },
      ],
    });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValue({ body_ref: first, next_offset: first.bytes, complete: false });
    let releaseGap!: () => void;
    const gap = new Promise<void>(resolve => { releaseGap = resolve; });
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    try {
      await tick();
      click(ui.container.querySelector("[data-card-id]"));
      await tick();
      const panel = ui.container.querySelector(".fleet-inspector")!;
      expect(panel.querySelector(".mission-fleet-output")?.textContent).toBe("이전 출력");
      expect(panel.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test");
      const page = { body_ref: next, next_offset: String(Number(first.bytes) + 100 + Number(next.bytes)), complete: false };
      let reads = 0;
      activity.mockClear().mockImplementation(async ({ run_id }) => {
        if (run_id === otherRun.id) return { body_ref: null, next_offset: "0", complete: false };
        reads++;
        if (away && reads === 1) await gap;
        if (away && reads === 2) await pending;
        return page;
      });
      const artifact = vi.spyOn(client, "artifactRead").mockImplementationOnce(async () => { await pending; throw new Error("timeout"); });
      await tick(1000);
      if (away) {
        const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
        setValue(picker, otherRun.id);
        await tick();
        releaseGap();
        await tick();
        expect(artifact).not.toHaveBeenCalled();
        setValue(picker, run.id);
        await tick();
        expect(reads).toBe(2);
        expect(artifact).not.toHaveBeenCalled();
      }
      expect(panel.textContent).toContain(t("missions.detail.activityLoading"));
      expect(panel.querySelector(".mission-fleet-output, .mission-fleet-recent-issue, [data-last-output]")).toBeNull();
      release();
      await tick();
      expect(panel.textContent).toContain(t("missions.fleet.activityRetry"));
      expect(panel.textContent).not.toContain("이전 출력");
      expect(panel.querySelector("[data-last-output]")).toBeNull();
      await tick(1000);
      const offsets = activity.mock.calls.filter(([p]) => p.run_id === run.id).map(([p]) => p.after_offset);
      expect(offsets).toEqual(Array(away ? 3 : 2).fill(first.bytes));
      expect(panel.querySelector(".mission-fleet-output")?.textContent).toBe("새 출력");
      expect(panel.querySelector(".mission-fleet-recent-issue")).toBeNull();
    } finally { ui.unmount(); releaseGap(); release(); vi.useRealTimers(); client.dispose(); }
  });

  it.each(["진행 중", "출력 후 종료", "출력 없이 종료"])(
    "같은 관제 상태에서 출처를 빠르게 바꾸면 기존 출력과 다음 조회 시각을 복원한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const api = fakeTask(mission.id, "running", { title: "API" });
      const web = fakeTask(mission.id, "running", { title: "UI" });
      const first = fakeRun(mission.id, api, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
      const second = fakeRun(mission.id, web, "running");
      const start = mode === "출력 없이 종료" ? null : await uploadMockText(client, "API 검사");
      const next = await uploadMockText(client, " 완료");
      const other = await uploadMockText(client, "UI 빌드 중");
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
        expires_at: mission.created_at, next_cursor: null,
        entities: [
          { kind: "task", value: api }, { kind: "run", value: first },
          { kind: "task", value: web }, { kind: "run", value: second },
        ],
      });
      const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
        if (run_id === second.id) return { body_ref: other, next_offset: other.bytes, complete: false };
        if (after_offset === "0") return { body_ref: start, next_offset: start?.bytes ?? "0", complete: mode !== "진행 중" };
        return { body_ref: next, next_offset: String(Number(after_offset) + Number(next.bytes)), complete: true };
      });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick();
        click(ui.container.querySelector("[data-card-id]"));
        await tick();
        const panel = ui.container.querySelector(".fleet-inspector")!;
        const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
        const output = () => panel.querySelector(".mission-fleet-output")?.textContent;
        activity.mockClear();
        for (let i = 0; i < 2; i++) {
          setValue(picker, second.id);
          await tick(200);
          expect(output()).toBe("UI 빌드 중");
          setValue(picker, first.id);
          await tick();
          expect(output()).toBe(start ? "API 검사" : undefined);
          expect(panel.textContent).not.toContain("UI 빌드 중");
          expect(panel.textContent).not.toContain(t("missions.detail.activityLoading"));
        }
        await tick(599);
        expect(activity.mock.calls.map(([p]) => p.run_id)).toEqual([second.id]);
        activity.mockClear();
        if (mode === "진행 중") {
          await tick(1);
          expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, start!.bytes]]);
          expect(output()).toBe("API 검사 완료");
        } else {
          expect(panel.textContent).toContain(t(start ? "missions.detail.activityFinished" : "missions.detail.activityFinishedEmpty"));
          await tick(3000);
          expect(activity).not.toHaveBeenCalled();
        }
      } finally { ui.unmount(); vi.useRealTimers(); client.dispose(); }
    },
  );

  it.each(["출력 없이 종료", "마지막 본문 완료", "마지막 본문 대기", "마지막 본문 재시도", "실행 없음", "출력 끄기"])(
    "로그 출처 전환 전후의 종료 응답은 같은 관제 화면에서만 한 번 반영한다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const api = fakeTask(mission.id, "running", { title: "API" });
      const web = fakeTask(mission.id, "running", { title: "UI" });
      const first = fakeRun(mission.id, api, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
      const second = fakeRun(mission.id, web, "running");
      const final = await uploadMockText(client, "API 검사 완료");
      const other = await uploadMockText(client, "UI 빌드 중");
      const retryBody = mode === "마지막 본문 재시도";
      const readingBody = mode === "마지막 본문 완료" || retryBody;
      const hasBody = readingBody || mode === "마지막 본문 대기";
      const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
        expires_at: mission.created_at, next_cursor: null,
        entities: [
          { kind: "task", value: api }, { kind: "run", value: first },
          { kind: "task", value: web }, { kind: "run", value: second },
        ],
      });
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      const read = client.artifactRead.bind(client);
      let finalReads = 0;
      vi.spyOn(client, "artifactRead").mockImplementation(async params => {
        if (params.artifact_id === final.id) {
          finalReads++;
          await pending;
          if (retryBody && finalReads === 1) throw new RpcClientError("NOT_FOUND", "missing artifact");
        }
        return read(params);
      });
      const activity = vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: null, next_offset: "0", complete: false });
      vi.useFakeTimers();
      const stop = startMissionSync(client);
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick();
        list.mockClear();
        activity.mockClear().mockImplementation(async ({ run_id }) => {
          if (run_id === second.id) return { body_ref: other, next_offset: other.bytes, complete: false };
          if (!readingBody) await pending;
          if (hasBody) return { body_ref: final, next_offset: final.bytes, complete: true };
          if (mode === "실행 없음") throw new RpcClientError("NOT_FOUND", "missing run");
          return { body_ref: null, next_offset: "0", complete: true };
        });
        click(ui.container.querySelector("[data-card-id]"));
        await tick();
        const panel = ui.container.querySelector(".fleet-inspector")!;
        const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
        const output = () => panel.querySelector(".mission-fleet-output")?.textContent;
        if (readingBody) {
          expect(list).toHaveBeenCalledOnce();
          expect(panel.textContent).toContain(t("missions.fleet.activityFinalLoading"));
          expect(panel.textContent).not.toContain(t("missions.detail.activityFinished"));
        }
        setValue(picker, second.id);
        await tick();
        if (mode === "마지막 본문 대기") {
          // 같은 미완료 요청을 다시 인계한 뒤 양쪽 화면이 같은 종료 응답을 받는다.
          setValue(picker, first.id);
          await tick();
          setValue(picker, second.id);
          await tick();
        }
        expect(output()).toBe("UI 빌드 중");
        expect(activity.mock.calls.map(([p]) => p.run_id)).toEqual([first.id, second.id]);
        if (mode === "출력 끄기") {
          click(ui.container.querySelector("[data-testid=fleet-output-toggle]"));
          await tick();
        }
        release();
        await tick();
        if (mode === "출력 끄기") {
          expect(list).not.toHaveBeenCalled();
          return;
        }
        expect(list).toHaveBeenCalledOnce();
        expect(output()).toBe("UI 빌드 중");
        expect(finalReads).toBe(readingBody ? 1 : 0);
        setValue(picker, first.id);
        await tick();
        if (retryBody) {
          expect(panel.textContent).toContain(t("missions.fleet.activityFinalRetry"));
          expect(panel.textContent).not.toContain(t("missions.detail.activityFinishedEmpty"));
          expect(output()).toBeUndefined();
          await tick(999);
          expect(activity).toHaveBeenCalledTimes(2);
          await tick(1);
          expect(activity.mock.calls.at(-1)?.[0]).toMatchObject({ run_id: first.id, after_offset: "0" });
          expect(panel.textContent).not.toContain(t("missions.fleet.activityFinalRetry"));
        }
        const message = mode === "실행 없음" ? "missions.fleet.activityMissing"
          : hasBody ? "missions.detail.activityFinished" : "missions.detail.activityFinishedEmpty";
        expect(panel.textContent).toContain(t(message));
        expect(output()).toBe(hasBody ? "API 검사 완료" : undefined);
        await tick(3000);
        expect(activity).toHaveBeenCalledTimes(retryBody ? 3 : 2);
        expect(list).toHaveBeenCalledOnce();
        expect(finalReads).toBe(retryBody ? 2 : hasBody ? 1 : 0);
      } finally { ui.unmount(); release(); stop(); vi.useRealTimers(); client.dispose(); }
    },
  );

  it.each([
    "로그 조회 중", "본문 조회 중", "추가 출력 없음", "다른 실행에서 완료", "다른 실행에서 실패", "복귀 후 실패",
    "전환 후 빈 응답", "전환 후 본문 완료",
  ])(
    "로그 출처로 돌아오면 진행 중인 요청과 이미 읽은 위치를 이어받는다 · %s", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const api = fakeTask(mission.id, "running", { title: "API" });
      const web = fakeTask(mission.id, "running", { title: "UI" });
      const first = fakeRun(mission.id, api, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
      const second = fakeRun(mission.id, web, "running");
      const start = await uploadMockText(client, "[command:failed] npm test · exit 1\nAPI 검사");
      const next = await uploadMockText(client, " 완료");
      const other = await uploadMockText(client, "UI 빌드 중");
      const unchanged = mode === "추가 출력 없음" || mode === "전환 후 빈 응답";
      const delayedBody = mode === "본문 조회 중" || mode === "전환 후 본문 완료";
      const readAway = mode === "전환 후 빈 응답" || mode === "전환 후 본문 완료";
      const end = unchanged ? start.bytes : String(Number(start.bytes) + Number(next.bytes));
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
        expires_at: mission.created_at, next_cursor: null,
        entities: [
          { kind: "task", value: api }, { kind: "run", value: first },
          { kind: "task", value: web }, { kind: "run", value: second },
        ],
      });
      const read = client.artifactRead.bind(client);
      const artifacts = vi.spyOn(client, "artifactRead").mockImplementation(async params => {
        if (params.artifact_id === next.id && delayedBody) await pending;
        return read(params);
      });
      let attempts = 0;
      const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
        if (after_offset === "0") {
          const body = run_id === first.id ? start : other;
          return { body_ref: body, next_offset: body.bytes, complete: false };
        }
        if (run_id === first.id && after_offset === start.bytes) {
          attempts++;
          if (!delayedBody) await pending;
          if ((mode === "복귀 후 실패" || mode === "다른 실행에서 실패") && attempts === 1) throw new Error("timeout");
          return { body_ref: unchanged ? null : next, next_offset: end, complete: false };
        }
        return { body_ref: null, next_offset: after_offset, complete: false };
      });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick();
        click(ui.container.querySelector("[data-card-id]"));
        await tick();
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
        const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
        const output = () => panel.querySelector(".mission-fleet-output")?.textContent;
        expect(output()).toBe("API 검사");
        expect(panel.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test");
        await tick(1000);
        expect(attempts).toBe(1);
        setValue(picker, second.id);
        await tick();
        expect(output()).toBe("UI 빌드 중");
        const elapsed = readAway || mode === "다른 실행에서 실패" ? 250 : 0;
        const settledAway = readAway || mode === "다른 실행에서 완료" || mode === "다른 실행에서 실패";
        if (settledAway) {
          release();
          await tick();
          if (elapsed) await tick(elapsed);
          expect(output()).toBe("UI 빌드 중");
          expect(panel.textContent).not.toContain(t("missions.fleet.activityRetry"));
          expect(artifacts.mock.calls.some(([p]) => p.artifact_id === next.id)).toBe(delayedBody);
        }
        activity.mockClear();
        setValue(picker, first.id);
        await tick();
        if (readAway) expect(activity).not.toHaveBeenCalled();
        expect(attempts).toBe(mode === "다른 실행에서 완료" ? 2 : 1);
        if (!settledAway) {
          expect(panel.querySelector('[role="status"][aria-busy="true"]')?.textContent).toBe(t("missions.detail.activityLoading"));
          const previous = panel.querySelector("[data-last-output]");
          expect(previous?.textContent).toContain(t("missions.fleet.previousOutput"));
          expect(previous?.querySelector("bdi")?.textContent).toBe("API 검사");
          expect(panel.textContent).not.toContain("UI 빌드 중");
          expect(panel.querySelector(".mission-fleet-output, .mission-fleet-recent-issue")).toBeNull();
        }
        release();
        await tick();
        if (mode === "복귀 후 실패" || mode === "다른 실행에서 실패") {
          expect(panel.textContent).toContain(t("missions.fleet.activityRetry"));
          expect(output()).toBeUndefined();
          const previous = panel.querySelector("[data-last-output]");
          expect(previous?.textContent).toContain(t("missions.fleet.previousOutput"));
          expect(previous?.querySelector("bdi")?.textContent).toBe("API 검사");
          expect(panel.textContent).not.toContain("UI 빌드 중");
          setValue(picker, second.id);
          await tick();
          expect(output()).toBe("UI 빌드 중");
          expect(panel.querySelector("[data-last-output]")).toBeNull();
          setValue(picker, first.id);
          await tick();
          expect(panel.querySelector("[data-last-output] bdi")?.textContent).toBe("API 검사");
          expect(output()).toBeUndefined();
          await tick(999 - elapsed);
          expect(attempts).toBe(1);
          await tick(1);
          expect(attempts).toBe(2);
        }
        expect(output()).toBe(unchanged ? "API 검사" : "API 검사 완료");
        expect(panel.querySelector("[data-last-output]")).toBeNull();
        expect(panel.textContent).not.toContain(t("missions.detail.activityLoading"));
        expect(panel.querySelector(".mission-fleet-recent-issue")?.textContent).toContain("npm test");
        expect(artifacts.mock.calls.filter(([p]) => p.artifact_id === next.id)).toHaveLength(unchanged ? 0 : 1);
        activity.mockClear();
        await tick(999 - (readAway ? elapsed : 0));
        expect(activity).not.toHaveBeenCalled();
        await tick(1);
        expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, end]]);
      } finally { ui.unmount(); release(); vi.useRealTimers(); client.dispose(); }
    },
  );

  it.each(["상태 변경", "새로고침", "연결 세대 변경", "재접속", "재접속 후 실행 교체"])(
    "상세 패널의 로그 고정은 새 응답에서 같은 실행이 확인될 때만 이어진다 · %s", async mode => {
      const mission = fakeMission({ revision: "5" });
      const api = fakeTask(mission.id, "running", { title: "API" });
      const uiTask = fakeTask(mission.id, "running", { title: "UI" });
      const latest = fakeRun(mission.id, api, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
      const pinned = fakeRun(mission.id, uiTask, "running");
      let current = pinned;
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      let refreshing = false;
      const activity = vi.fn(async ({ after_offset }: { run_id: string; after_offset: string }) => ({
        body_ref: null, next_offset: after_offset, complete: false,
      }));
      installListClient([mission], [], {
        missionProgress: async () => ({ items: [] }),
        missionActivity: activity,
        missionSnapshot: async () => {
          if (refreshing) await pending;
          return { next_cursor: null, entities: [
            { kind: "task", value: api }, { kind: "run", value: latest },
            { kind: "task", value: uiTask }, { kind: "run", value: current },
          ] };
        },
      });
      publishTransportStatus({ connected: true, generation: 1 });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const picker = () => ui.container.querySelector<HTMLSelectElement>(".fleet-output-picker select");
      try {
        await flushAsync();
        click(ui.container.querySelector("[data-card-id]"));
        await flushAsync();
        const original = picker()!;
        setValue(original, pinned.id);
        await flushAsync();
        expect(logSourceIds(ui.container)).toEqual([pinned.id]);
        activity.mockClear();
        refreshing = true;
        const panel = ui.container.querySelector(".fleet-inspector")!;
        if (mode === "새로고침") {
          click([...ui.container.querySelectorAll(".mission-list-header button")]
            .find(button => button.textContent === t("missions.result.refresh"))!);
        }
        act(() => original.focus());
        expect(document.activeElement).toBe(original);
        if (mode === "상태 변경") {
          act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
        } else if (mode === "연결 세대 변경") {
          act(() => publishTransportStatus({ connected: true, generation: 2 }));
        } else if (mode !== "새로고침") {
          act(() => publishTransportStatus({ connected: false, generation: 1 }));
          expect(picker()).toBeNull();
          if (mode === "재접속 후 실행 교체") current = fakeRun(mission.id, uiTask, "running");
          act(() => publishTransportStatus({ connected: true, generation: 2 }));
        }
        await flushAsync();
        expect(activity).not.toHaveBeenCalled();
        expect(logSourceIds(ui.container)).toEqual([]);
        if (mode === "상태 변경") {
          expect(document.activeElement).toBe(original);
          expect(original.getAttribute("aria-busy")).toBe("true");
          expect(original.options).toHaveLength(1);
          expect(original.options[0].text).toBe(t("missions.fleet.loading"));
        } else {
          expect(original.isConnected).toBe(false);
          expect(document.activeElement).toBe(panel);
        }
        release();
        await flushAsync();
        const replaced = current !== pinned;
        const expected = replaced ? latest.id : pinned.id;
        expect(picker()?.value).toBe(replaced ? "" : pinned.id);
        expect(logSourceIds(ui.container)).toEqual([expected]);
        if (mode === "상태 변경") {
          expect(document.activeElement).toBe(original);
          expect(original.hasAttribute("aria-busy")).toBe(false);
        } else {
          expect(document.activeElement).toBe(panel);
          expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[expected, "0"]]);
        }
        if (replaced) expect(ui.container.textContent).toContain(t("missions.fleet.followResumed"));
      } finally {
        ui.unmount();
        release();
        resetTransportFeedForTests();
        resetMissionConnectionForTests();
      }
    },
  );

  it("병렬 작업의 첫 활동 알림으로 최근 출력을 바꾸고 해당 작업만 요청 모델에서 관측 모델로 전환한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "API" });
    const b = fakeTask(mission.id, "running", { title: "UI" });
    const first = fakeRun(mission.id, a, "running", {
      binding_snapshot: newBinding("codex"), last_activity_at: "2026-09-13T01:00:01Z", requested_model: "api-request",
    });
    const second = fakeRun(mission.id, b, "starting", {
      binding_snapshot: newBinding("claude"),
      started_at: "2026-09-13T01:00:02Z", last_activity_at: null, requested_model: "ui-request", observed_model: "  ",
    });
    const old = await uploadMockText(client, "API 검사 중");
    const next = await uploadMockText(client, "UI 빌드 중");
    let revision = "5";
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: { ...second } },
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
      const body = run_id === first.id ? old : second.last_activity_at ? next : null;
      return { body_ref: after_offset === "0" ? body : null, next_offset: body?.bytes ?? after_offset, complete: false };
    });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      const source = () => card().querySelector(".mission-fleet-log-source")?.closest("[data-fleet-run]");
      const row = (id: string) => card().querySelector(`[data-fleet-run="${id}"]`)!;
      const apiRow = `${t("missions.runState.running")} · API · ${t("missions.office.requestedModel")} · api-request`;
      expect(row(first.id).textContent).toContain("Codex · " + apiRow);
      expect(row(second.id).textContent).toContain(`Claude Code · ${t("missions.runState.starting")} · UI`);
      expect(source()).toBe(row(first.id));
      expect(card().querySelectorAll(".mission-fleet-log-source")).toHaveLength(1);
      expect(card().textContent).toContain(apiRow);
      expect(card().textContent).toContain(`${t("missions.runState.starting")} · UI · ${t("missions.office.requestedModel")} · ui-request`);
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("API 검사 중");
      revision = "6";
      second.state = "running";
      second.observed_model = " ui-observed ";
      second.last_activity_at = "2026-09-13T01:00:03Z";
      list.mockResolvedValue({ items: [{ ...mission, revision }], next_cursor: null });
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(snapshot).toHaveBeenCalledTimes(2);
      expect(card().textContent).toContain(apiRow);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · UI · ${t("missions.detail.model")} · ui-observed`);
      expect(card().textContent).not.toContain("ui-request");
      expect(source()).toBe(row(second.id));
      expect(source()?.textContent).toContain("Claude Code");
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("UI 빌드 중");
      // 상태 변경 없이 활동 시각만 바뀌어도 여러 실행 중 최신 출력을 다시 고른다.
      activity.mockClear();
      revision = "7";
      first.last_activity_at = "2026-09-13T01:00:04Z";
      act(() => upsertMissionSummaries([{ ...mission, revision, semantic_revision: "6" }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(snapshot).toHaveBeenCalledTimes(3);
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, old.bytes]]);
      expect(source()).toBe(row(first.id));
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("API 검사 중");
      activity.mockClear();
      click(ui.container.querySelector('[data-testid="fleet-output-toggle"]'));
      revision = "8";
      second.last_activity_at = "2026-09-13T01:00:05Z";
      act(() => upsertMissionSummaries([{ ...mission, revision, semantic_revision: "6" }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(snapshot).toHaveBeenCalledTimes(3);
      expect(card().querySelector(".mission-fleet-output")).toBeNull();
      expect(source()).toBeUndefined();
      expect(row(first.id).textContent).toContain("Codex");
      expect(row(second.id).textContent).toContain("Claude Code");
      click(ui.container.querySelector('[data-testid="fleet-output-toggle"]'));
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(snapshot).toHaveBeenCalledTimes(4);
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[second.id, "0"]]);
      expect(source()).toBe(row(second.id));
      expect(card().querySelector(".mission-fleet-output")?.textContent).toBe("UI 빌드 중");
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("병렬 실행을 번갈아 표시해도 실패한 실행의 재시도 시각과 미완성 줄을 유지한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission();
    const a = fakeTask(mission.id, "running");
    const b = fakeTask(mission.id, "running");
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:02Z" });
    const second = fakeRun(mission.id, b, "running", { last_activity_at: "2026-09-13T01:00:01Z" });
    const start = await uploadMockText(client, "API 검사");
    const other = await uploadMockText(client, "UI 빌드");
    const end = await uploadMockText(client, " 완료\n");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: "snapshot", at_seq: "7", revision: "7",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: { ...first } },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: { ...second } },
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: start, next_offset: start.bytes, complete: false })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ body_ref: other, next_offset: other.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: end, next_offset: String(Number(start.bytes) + Number(end.bytes)), complete: false });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const output = () => ui.container.querySelector(".mission-fleet-output")?.textContent;
    try {
      await tick(0);
      expect(output()).toBe("API 검사");
      await tick(1000);
      expect(ui.container.textContent).toContain(t("missions.fleet.activityRetry"));
      second.last_activity_at = "2026-09-13T01:00:03Z";
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await tick(0);
      expect(output()).toBe("UI 빌드");
      await tick(250);
      first.last_activity_at = "2026-09-13T01:00:04Z";
      act(() => upsertMissionSummaries([{ ...mission, revision: "7" }]));
      await tick(0);
      expect(output()).toBeUndefined();
      expect(ui.container.textContent).toContain(t("missions.fleet.activityRetry"));
      await tick(749);
      expect(activity).toHaveBeenCalledTimes(3);
      await tick(1);
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([
        [first.id, "0"], [first.id, start.bytes], [second.id, "0"], [first.id, start.bytes],
      ]);
      expect(output()).toBe("API 검사 완료");
      expect(ui.container.textContent).not.toContain(t("missions.fleet.activityRetry"));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it("병렬 실행 중 각 작업의 상태와 제목을 표시하고 최근 활동 대상이 바뀌면 이전 실행의 늦은 출력은 표시하지 않는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const a = fakeTask(mission.id, "running", { title: "Alpha" });
    const b = fakeTask(mission.id, "running", { title: "Beta" });
    const first = fakeRun(mission.id, a, "running", { last_activity_at: "2026-09-13T01:00:02Z" });
    const second = fakeRun(mission.id, b, "starting", { last_activity_at: "2026-09-13T01:00:01Z" });
    const old = await uploadMockText(client, "이전 출력");
    const latest = await uploadMockText(client, "최근 출력");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: "snapshot", at_seq: "6", revision: "6",
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: a }, { kind: "run" as const, value: first },
        { kind: "task" as const, value: b }, { kind: "run" as const, value: second },
      ],
    }));
    let finish!: () => void;
    const activity = vi.spyOn(client, "missionActivity")
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ body_ref: old, next_offset: old.bytes, complete: false });
      }))
      .mockResolvedValue({ body_ref: latest, next_offset: latest.bytes, complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = () => ui.container.querySelector(".mission-fleet-grid button")!;
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Alpha`);
      expect(card().textContent).toContain(`${t("missions.runState.starting")} · Beta`);
      second.state = "running";
      second.last_activity_at = "2026-09-13T01:00:03Z";
      act(() => upsertMissionSummaries([{ ...mission, revision: "6" }]));
      await flushAsync();
      expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, "0"], [second.id, "0"]]);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Alpha`);
      expect(card().textContent).toContain(`${t("missions.runState.running")} · Beta`);
      expect(card().textContent).not.toContain(`${t("missions.runState.starting")} · Beta`);
      expect(card().textContent).toContain("최근 출력");
      await act(async () => finish());
      expect(card().textContent).not.toContain("이전 출력");
      expect(card().textContent).toContain("최근 출력");
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("중단 반영 뒤 실행 현황 조회 중에는 이전 실행을 숨기고 조회 실패와 갱신 성공을 구분한다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const output = await uploadMockText(client, "처리 중");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "5", revision: "5", at_seq: "5",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    vi.spyOn(client, "missionActivity").mockResolvedValue({ body_ref: output, next_offset: output.bytes, complete: false });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = () => ui.container.querySelector<HTMLButtonElement>(".mission-fleet-grid button")!;
    try {
      await flushAsync();
      expect(card().textContent).toContain("처리 중");
      const live = () => card().querySelector('[aria-live="polite"]');
      expect(live()).toBeNull();
      act(() => card().focus());
      const status = live();
      expect(status?.textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      expect(status?.textContent).not.toContain("처리 중");
      let fail!: (e: Error) => void;
      snapshot.mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
      const cancelled = { ...mission, state: "cancelled" as const, revision: "6" };
      act(() => upsertMissionSummaries([cancelled]));
      expect(card().textContent).toContain(t("missions.missionState.cancelled"));
      expect(card().textContent).not.toContain("처리 중");
      expect(card().textContent).not.toContain(t("missions.team.liveCount", { count: 1 }));
      expect(card().textContent).toContain(t("missions.fleet.loading"));
      expect(live()).toBe(status);
      expect(status?.textContent).toBe(t("missions.fleet.loading"));
      expect(card().disabled).toBe(false);
      await act(async () => fail(new Error("timeout")));
      expect(card().textContent).not.toContain(t("missions.fleet.loading"));
      expect(card().textContent).toContain(t("missions.fleet.snapshotError"));
      expect(card().textContent).toContain(t("missions.missionState.cancelled"));
      expect(live()).toBe(status);
      expect(status?.textContent).toBe(t("missions.fleet.snapshotError"));
      expect(document.activeElement).toBe(card());
      act(() => ui.container.querySelector<HTMLInputElement>("[type=search]")!.focus());
      expect(live()).toBeNull();
      list.mockResolvedValue({ items: [cancelled], next_cursor: null });
      snapshot.mockResolvedValue({
        mission_id: mission.id, snapshot_id: "6", revision: "6", at_seq: "6",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "run", value: { ...run, state: "cancelled" } }],
      });
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.result.refresh"))!);
      await flushAsync();
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(card().textContent).not.toContain(t("missions.fleet.snapshotError"));
    } finally {
      ui.unmount();
      client.dispose();
    }
  });

  it("관제 카드가 최신 출력과 최근 문제를 함께 표시하고 중복과 보존 범위 밖의 문제를 지운다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "1", revision: mission.revision, at_seq: "1",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity");
    const offsets: string[] = [];
    let offset = 0;
    const page = async (text: string, gap = 0) => {
      const body = await uploadMockText(client, text);
      offsets.push(String(offset));
      offset += gap + Number(body.bytes);
      activity.mockResolvedValueOnce({ body_ref: body, next_offset: String(offset), complete: false });
    };
    await page("[command:fai");
    await page("led] npm run build · exit 2\n");
    await page("대안 확인 중\n");
    await page("[review.network:declined] 92 ms\n대안 확인 중\n");
    await page("진행 중\n".repeat(6));
    await page("다음 단계\n");
    await page("[provider error, retry 2]\n다음 단계\n");
    // 보존 범위가 바뀌어 첫 줄은 인용문 중간에서 시작했을 수 있다.
    await page("[command:failed] example\n다음 단계\n", 100);
    const path = "nested/".repeat(500) + "release.txt";
    const result = " · exit 123 · 2301 ms";
    await page("[search:failed] project-search-tool · " + path + result + "\n");
    await page("다른 경로 검색 중\n");
    await page("[command:failed] npm test · exit 1\n");
    await page("[command:failed] npm test · exit 1\n");
    await page("계속 진행 중\n" + " \t\r\n".repeat(1024));
    await page("\n".repeat(4096));
    await page("[commandExecution] completed\n[reasoning] completed\n".repeat(9));
    await page("배포 준비 중\n");

    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const tick = async (ms = 1000) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
    const output = () => ui.container.querySelector(".mission-fleet-output");
    const issue = () => ui.container.querySelector(".mission-fleet-recent-issue");
    try {
      await tick(0);
      await tick();
      expect(output()?.textContent).toBe("[명령 실패] npm run build · exit 2");
      expect(output()?.hasAttribute("data-problem")).toBe(true);
      expect(issue()).toBeNull();
      await tick();
      expect(output()?.textContent).toBe("대안 확인 중");
      expect(output()?.hasAttribute("data-problem")).toBe(false);
      expect(issue()?.textContent).toContain("[명령 실패] npm run build · exit 2");
      await tick();
      expect(output()?.textContent).toBe("대안 확인 중");
      expect(issue()?.textContent).toContain("[네트워크 접근 검토 거절] 92 ms");
      expect(issue()?.querySelector("strong")?.textContent).toBe(t("missions.fleet.recentIssues", { count: 2 }));
      expect(issue()?.textContent).not.toContain("npm");
      await tick();
      expect(issue()?.querySelector("strong")?.textContent).toBe(t("missions.fleet.recentIssue"));
      await tick();
      expect(issue()).toBeNull();
      await tick();
      expect(issue()?.textContent).toContain(t("missions.activity.providerRetry"));
      await tick();
      expect(output()?.textContent).toBe("다음 단계");
      expect(issue()).toBeNull();
      await tick();
      const failure = output()!.textContent!;
      expect(Array.from(failure)).toHaveLength(160);
      expect(failure).toContain("[검색 실패] project-search-tool · nested/");
      expect(failure).toContain("…");
      expect(failure.endsWith("release.txt" + result)).toBe(true);
      expect(output()?.querySelector(".mission-fleet-exit")?.textContent).toBe(result);
      expect(issue()).toBeNull();
      await tick();
      expect(output()?.textContent).toBe("다른 경로 검색 중");
      expect(output()?.querySelector(".mission-fleet-exit")).toBeNull();
      expect(issue()?.textContent).toContain(failure);
      expect(issue()?.querySelector(".mission-fleet-exit")?.textContent).toBe(result);
      await tick();
      expect(output()?.querySelector("strong")?.textContent).toBe(t("missions.fleet.recentIssues", { count: 2 }));
      expect(output()?.querySelector(".mission-fleet-exit")?.textContent).toBe(" · exit 1");
      expect(issue()).toBeNull();
      await tick();
      const count = t("missions.fleet.recentIssues", { count: 3 });
      expect(output()?.querySelector("strong")?.textContent).toBe(count);
      expect(output()?.getAttribute("title")).toContain(count);
      await tick();
      expect(output()?.textContent).toBe("계속 진행 중");
      expect(issue()?.querySelector("strong")?.textContent).toBe(count);
      expect(issue()?.textContent).toContain("npm test · exit 1");
      await tick();
      expect(output()?.textContent).toBe("계속 진행 중");
      expect(issue()?.querySelector("strong")?.textContent).toBe(count);
      await tick();
      const notice = t("missions.activity.laterCommands", { count: 9 });
      expect(output()?.textContent).toBe("계속 진행 중");
      expect(output()?.nextElementSibling?.textContent).toBe(notice);
      expect(issue()?.querySelector("strong")?.textContent).toBe(count);
      expect(issue()?.textContent).toContain("npm test · exit 1");
      await tick();
      expect(output()?.textContent).toBe("배포 준비 중");
      expect(ui.container.textContent).not.toContain(notice);
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(offsets);
    } finally {
      ui.unmount();
      vi.useRealTimers();
      client.dispose();
    }
  });

  it.each([
    { code: "POLICY_DENIED", message: "missions.fleet.activityDenied", body: false, late: false },
    { code: "AUTH_REQUIRED", message: "missions.fleet.activityAuthRequired", body: true, late: false },
    { code: "NOT_FOUND", message: "missions.fleet.activityMissing", body: false, late: false },
    { code: "POLICY_DENIED", message: "missions.fleet.activityDenied", body: false, late: true },
    { code: "AUTH_REQUIRED", message: "missions.fleet.activityAuthRequired", body: true, late: true },
  ] as const)("관제 출력 조회 중단 시 출처를 바꿔도 재요청하지 않고 수동 갱신으로 복구한다 · $code · 전환 후 응답 $late",
    async ({ code, message, body, late }) => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const api = fakeTask(mission.id, "running", { title: "API" });
      const web = fakeTask(mission.id, "running", { title: "UI" });
      const first = fakeRun(mission.id, api, "running", { last_activity_at: "2026-09-13T01:00:04Z" });
      const second = fakeRun(mission.id, web, "running");
      const start = await uploadMockText(client, "이전 출력");
      const next = await uploadMockText(client, "새 출력");
      const other = await uploadMockText(client, "UI 빌드 중");
      const recovered = await uploadMockText(client, "조회 복구 완료");
      const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "5", revision: mission.revision, at_seq: "5",
        expires_at: mission.created_at, next_cursor: null,
        entities: [
          { kind: "task", value: api }, { kind: "run", value: first },
          { kind: "task", value: web }, { kind: "run", value: second },
        ],
      });
      const failure = new RpcClientError(code, "private server message", code === "POLICY_DENIED");
      let release: (() => void) | undefined;
      let pending: Promise<void> | undefined;
      const activity = vi.spyOn(client, "missionActivity").mockImplementation(async ({ run_id, after_offset }) => {
        if (run_id === second.id) return { body_ref: other, next_offset: other.bytes, complete: false };
        if (after_offset === "0") return { body_ref: start, next_offset: start.bytes, complete: false };
        if (!body) {
          if (pending) await pending;
          throw failure;
        }
        return { body_ref: next, next_offset: String(Number(start.bytes) + Number(next.bytes)), complete: false };
      });
      const read = client.artifactRead.bind(client);
      vi.spyOn(client, "artifactRead").mockImplementation(async params => {
        if (body && params.artifact_id === next.id) {
          if (pending) await pending;
          throw failure;
        }
        return read(params);
      });
      const language = useI18nStore.getState().language;
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms = 0) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      try {
        await tick();
        await tick(1000);
        const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
        expect(card.textContent).toContain(t(message));
        expect(card.querySelector("button")).toBeNull();
        click(ui.container.querySelector("[data-card-id]"));
        await tick();
        const panel = ui.container.querySelector(".fleet-inspector")!;
        const picker = panel.querySelector<HTMLSelectElement>(".fleet-output-picker select")!;
        expect(panel.textContent).toContain("이전 출력");
        activity.mockClear();
        if (late) pending = new Promise<void>(resolve => { release = resolve; });
        await tick(1000);
        if (late) {
          setValue(picker, second.id);
          await tick();
          if (body) {
            // 첫 실행을 다시 선택했지만 화면이 보이기 전에 본문 읽기가 거부된다.
            const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
            try {
              Object.defineProperty(document, "hidden", { configurable: true, value: true });
              setValue(picker, first.id);
              await tick();
              release!();
              await tick();
            } finally {
              if (hidden) Object.defineProperty(document, "hidden", hidden);
              else Reflect.deleteProperty(document, "hidden");
            }
            act(() => { document.dispatchEvent(new Event("visibilitychange")); });
          } else {
            release!();
            await tick();
            expect(panel.textContent).toContain("UI 빌드 중");
            expect(panel.textContent).not.toContain(t(message));
            setValue(picker, first.id);
          }
          await tick();
          expect(activity.mock.calls.map(([p]) => p.run_id)).toEqual([first.id, second.id]);
        }
        expect(panel.textContent).toContain(t(message));
        expect(panel.textContent).not.toContain(t("missions.fleet.activityRetry"));
        expect(panel.textContent).not.toContain("private server message");
        expect(panel.textContent).not.toContain("이전 출력");
        act(() => useI18nStore.setState({ language: "en" }));
        expect(panel.textContent).toContain(t(message));
        setValue(picker, second.id);
        await tick();
        expect(panel.textContent).toContain("UI 빌드 중");
        setValue(picker, first.id);
        await tick();
        act(() => { document.dispatchEvent(new Event("visibilitychange")); });
        await tick(31000);
        expect(activity.mock.calls.map(([p]) => p.run_id)).toEqual([first.id, second.id]);
        expect(panel.textContent).toContain(t(message));
        expect(panel.textContent).not.toContain("UI 빌드 중");
        activity.mockClear().mockResolvedValue({ body_ref: recovered, next_offset: recovered.bytes, complete: false });
        list.mockClear();
        snapshot.mockClear();
        const refresh = [...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.activityRefresh"))!;
        expect(document.getElementById(refresh.getAttribute("aria-describedby")!)?.textContent).toBe(t(message));
        refresh.focus();
        click(refresh);
        await tick();
        expect(document.activeElement).toBe(panel);
        expect(list).not.toHaveBeenCalled();
        expect(snapshot).not.toHaveBeenCalled();
        expect(activity.mock.calls.map(([p]) => [p.run_id, p.after_offset])).toEqual([[first.id, "0"]]);
        expect(panel.textContent).not.toContain(t(message));
        expect(panel.querySelector(".mission-fleet-output")?.textContent).toBe("조회 복구 완료");
      } finally {
        ui.unmount();
        release?.();
        useI18nStore.setState({ language });
        vi.useRealTimers();
        client.dispose();
      }
    },
  );

  it.each(["기록 새로고침", "검색창"])("실행 종료로 기록 새로고침 버튼이 사라지면 초점이 있던 곳에 따라 탐색을 이어간다 · %s",
    async focus => {
      const mission = fakeMission({ revision: "5", semantic_revision: "5" });
      const task = fakeTask(mission.id, "running");
      const run = fakeRun(mission.id, task, "running");
      let finished = false;
      const activity = vi.fn().mockRejectedValue(new RpcClientError("POLICY_DENIED", "denied"));
      installListClient([mission], [], {
        missionProgress: async () => ({ items: [] }),
        missionActivity: activity,
        missionSnapshot: async () => ({
          next_cursor: null, entities: [
            { kind: "task", value: finished ? { ...task, state: "succeeded", active_run_id: null } : task },
            { kind: "run", value: finished ? { ...run, state: "succeeded" } : run },
          ],
        }),
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      try {
        await flushAsync();
        const card = ui.container.querySelector<HTMLButtonElement>("[data-card-id]")!;
        click(card);
        await flushAsync();
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
        const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
        const refresh = [...panel.querySelectorAll("button")].find(button => button.textContent === t("missions.detail.activityRefresh"))!;
        act(() => refresh.focus());
        expect(document.activeElement).toBe(refresh);
        if (focus === "검색창") act(() => search.focus());
        activity.mockClear();
        finished = true;
        act(() => upsertMissionSummaries([{ ...mission, revision: "6", semantic_revision: "6" }]));
        await flushAsync();
        expect(refresh.isConnected).toBe(false);
        expect(panel.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
        expect(document.activeElement).toBe(focus === "검색창" ? search : panel);
        expect(activity).not.toHaveBeenCalled();
        if (focus === "기록 새로고침") {
          pressKey(panel, "Escape");
          expect(document.activeElement).toBe(card);
        }
      } finally { ui.unmount(); }
    },
  );

  it.each(["위치 거부", "빈 로그로 초기화", "본문 읽기 실패", "본문 누락", "보존 범위 변경"])(
    "관제 출력의 연속성이 끊기면 이전 줄을 섞지 않고 본문 오류는 같은 위치에서 복구한다 (%s)", async mode => {
      const client = installMockClient({ resourceIntervalMs: 0 });
      const mission = fakeMission();
      const task = fakeTask(mission.id, "running");
      const run = fakeRun(mission.id, task, "running");
      const first = await uploadMockText(client, "이전");
      const next = await uploadMockText(client, "출력");
      const blank = await uploadMockText(client, "\n");
      vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
      vi.spyOn(client, "missionSnapshot").mockResolvedValue({
        mission_id: mission.id, snapshot_id: "1", revision: mission.revision, at_seq: "1",
        expires_at: mission.created_at, next_cursor: null,
        entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
      });
      const activity = vi.spyOn(client, "missionActivity")
        .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false });
      vi.useFakeTimers();
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      const tick = async (ms: number) => { await act(async () => { await vi.advanceTimersByTimeAsync(ms); }); };
      const output = () => ui.container.querySelector(".mission-fleet-output")?.textContent;
      try {
        await tick(0);
        expect(output()).toBe("이전");
        const error = mode === "본문 누락" ? new RpcClientError("NOT_FOUND", "missing body")
          : new RpcClientError("INVALID_ARGUMENT", "invalid offset");
        const bodyFailure = mode === "본문 읽기 실패" || mode === "본문 누락";
        let resume = "0";
        if (bodyFailure) {
          resume = first.bytes;
          vi.spyOn(client, "artifactRead").mockRejectedValueOnce(error);
          activity.mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(resume) + Number(next.bytes)), complete: false });
        } else if (mode === "보존 범위 변경") {
          resume = "100";
          activity.mockResolvedValueOnce({ body_ref: blank, next_offset: resume, complete: false });
        } else activity.mockRejectedValueOnce(error);
        const empty = mode === "빈 로그로 초기화";
        activity.mockResolvedValueOnce({
          body_ref: empty ? null : next, next_offset: empty ? "0" : String(Number(resume) + Number(next.bytes)), complete: false,
        });
        await tick(1000);
        expect(output()).toBeUndefined();
        expect(ui.container.textContent?.includes(t("missions.fleet.activityRetry"))).toBe(mode !== "보존 범위 변경");
        await tick(999);
        expect(activity).toHaveBeenCalledTimes(2);
        await tick(1);
        expect(activity.mock.calls.map(([params]) => params.after_offset)).toEqual(["0", first.bytes, resume]);
        expect(output()).toBe(empty ? undefined : bodyFailure ? "이전출력" : "출력");
        expect(ui.container.textContent).not.toContain(t("missions.fleet.activityRetry"));
      } finally {
        ui.unmount();
        vi.useRealTimers();
        client.dispose();
      }
    },
  );

  it.each([0, 250, 1500])("관제 출력 조회 실패 후 자동 재시도 시각과 마지막 위치를 유지한다 (창 숨김 %ims)", async hiddenMs => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = await uploadMockText(client, "분석 중\n");
    const next = await uploadMockText(client, "검증 중\n");
    vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      mission_id: mission.id, snapshot_id: "1", revision: mission.revision, at_seq: "1",
      expires_at: mission.created_at, next_cursor: null,
      entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({ body_ref: next, next_offset: String(Number(first.bytes) + Number(next.bytes)), complete: false });
    const hidden = Object.getOwnPropertyDescriptor(document, "hidden");
    const setHidden = (value: boolean) => {
      Object.defineProperty(document, "hidden", { configurable: true, value });
      document.dispatchEvent(new Event("visibilitychange"));
    };
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card.textContent).toContain("분석 중");
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card.textContent).not.toContain("분석 중");
      expect(card.textContent).toContain(t("missions.fleet.activityRetry"));
      expect(card.textContent).toContain(t("missions.missionState.running"));
      if (hiddenMs) {
        act(() => setHidden(true));
        await act(async () => { await vi.advanceTimersByTimeAsync(hiddenMs); });
        expect(activity).toHaveBeenCalledTimes(2);
        await act(async () => setHidden(false));
      }
      if (hiddenMs < 1000) {
        await act(async () => { await vi.advanceTimersByTimeAsync(999 - hiddenMs); });
        expect(activity).toHaveBeenCalledTimes(2);
        await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      }
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, first.bytes]);
      expect(card.textContent).toContain("검증 중");
      expect(card.textContent).not.toContain(t("missions.fleet.activityRetry"));
    } finally {
      ui.unmount();
      vi.useRealTimers();
      if (hidden) Object.defineProperty(document, "hidden", hidden);
      else Reflect.deleteProperty(document, "hidden");
      client.dispose();
    }
  });

  it.each(["completed", "failed"] as const)("변경 알림을 놓쳐도 출력 폴링이 끝나면 서버의 %s 상태로 관제 카드를 갱신한다", async state => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const list = vi.spyOn(client, "missionList").mockResolvedValue({ items: [mission], next_cursor: null });
    const page = {
      mission_id: mission.id, revision: "5", at_seq: "5", snapshot_id: "live",
      expires_at: mission.created_at, next_cursor: null,
    };
    const snapshot = vi.spyOn(client, "missionSnapshot").mockResolvedValue({
      ...page, entities: [{ kind: "task", value: task }, { kind: "run", value: run }],
    });
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: null, next_offset: "0", complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: "0", complete: true });
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(".mission-fleet-grid .mission-list-open")!;
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 1 }));
      list.mockClear().mockResolvedValue({ items: [{ ...mission, revision: "6", state, phase: "done" }], next_cursor: null });
      const terminal = state === "completed" ? "succeeded" : "failed";
      snapshot.mockResolvedValue({
        ...page, revision: "6", at_seq: "6", snapshot_id: "ended",
        entities: [{ kind: "task", value: { ...task, state: terminal } }, { kind: "run", value: { ...run, state: terminal } }],
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card().textContent).toContain(t(`missions.missionState.${state}`));
      expect(card().textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(2);
      expect(list).toHaveBeenCalledTimes(1);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("변경 알림으로 실행 상태를 갱신하고 같은 실행의 출력은 중복 없이 이어 읽는다", async () => {
    const client = installMockClient({ resourceIntervalMs: 0 });
    const mission = fakeMission({ state: "running", revision: "5" });
    const task = fakeTask(mission.id, "running");
    const run = fakeRun(mission.id, task, "running");
    const first = await uploadMockText(client, "분석 중\n");
    const next = await uploadMockText(client, "수정 중\n");
    const end = String(Number(first.bytes) + Number(next.bytes));
    let revision = "5";
    vi.spyOn(client, "missionList").mockImplementation(async () => ({
      items: [{ ...mission, revision }], next_cursor: null,
    }));
    const snapshot = vi.spyOn(client, "missionSnapshot").mockImplementation(async () => ({
      mission_id: mission.id, snapshot_id: revision, at_seq: revision, revision,
      expires_at: mission.created_at, next_cursor: null,
      entities: [
        { kind: "task" as const, value: task },
        { kind: "run" as const, value: {
          ...run, state: revision === "7" ? "awaiting_input" as const : "running" as const,
          observed_model: revision === "5" ? null : "observed-model",
        } },
      ],
    }));
    const activity = vi.spyOn(client, "missionActivity")
      .mockResolvedValueOnce({ body_ref: first, next_offset: first.bytes, complete: false })
      .mockResolvedValueOnce({ body_ref: next, next_offset: end, complete: false })
      .mockResolvedValue({ body_ref: null, next_offset: end, complete: false });
    const subscribe = vi.spyOn(client.events, "subscribe");
    vi.useFakeTimers();
    const stop = startMissionSync(client);
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      const card = () => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
      const name = [mission.title, mission.repository_path, t("missions.workspace.board"), t("missions.board.manage")].join(" · ");
      expect(card().querySelector(".mission-fleet-link")?.textContent).toContain(t("missions.workspace.board"));
      const description = () => document.getElementById(card().getAttribute("aria-describedby")!)?.textContent;
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain(t("missions.missionState.running"));
      expect(description()).toContain("분석 중");
      expect(card().textContent).toContain("분석 중");
      expect(activity).toHaveBeenCalledWith(expect.objectContaining({
        mission_id: mission.id, run_id: run.id, after_offset: "0",
      }));
      // 출력만 추가되어 미션 변경 알림이 오지 않아도 다음 위치부터 읽는다.
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card().textContent).toContain("수정 중");
      expect(card().textContent).not.toContain("분석 중");
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain("수정 중");
      expect(description()).not.toContain("분석 중");
      expect(snapshot).toHaveBeenCalledTimes(1);
      expect(description()).toContain(`${task.title} · ${t("missions.office.requestedModel")} · ${run.requested_model}`);
      expect(description()).not.toContain(`${task.title} · ${t("missions.detail.model")} · `);
      // 실행 상태는 그대로이고 실제 모델만 보고된 경우에도 해당 작업 행을 갱신한다.
      revision = "6";
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(description()).toContain(`${t("missions.runState.running")} · ${task.title} · ${t("missions.detail.model")} · observed-model`);
      expect(description()).not.toContain(run.requested_model!);
      expect(description()).not.toContain(t("missions.office.requestedModel"));
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, end]);
      revision = "7";
      act(() => subscribe.mock.calls[0][0]({ kind: "mission.changed", payload: { mission_id: mission.id, latest_seq: revision } }));
      await act(async () => { await vi.advanceTimersByTimeAsync(SUMMARY_REFRESH_DELAY_MS); });
      expect(card().textContent).toContain(t("missions.runState.awaitingInput"));
      expect(card().getAttribute("aria-label")).toBe(name);
      expect(description()).toContain(t("missions.runState.awaitingInput"));
      expect(activity.mock.calls.map(([p]) => p.after_offset)).toEqual(["0", first.bytes, end, end]);
      expect(card().textContent).toContain("수정 중");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(activity).toHaveBeenCalledTimes(4);
    } finally {
      ui.unmount();
      stop();
      client.dispose();
      vi.useRealTimers();
    }
  });

  it("스냅샷의 모든 페이지에서 미션별 실행과 결정 대상을 집계하고 해당 탭의 보드를 연다", async () => {
    const a = fakeMission({ title: "Alpha", open_decision_count: 1 });
    const b = fakeMission({ title: "Beta", phase: "awaiting_acceptance" });
    const task = fakeTask(a.id, "running");
    const decision = fakeDecision(a.id, { affected_task_ids: [task.id] });
    resetWorkbench({ tabs: [{ kind: "mission", id: "existing", title: b.title, missionId: b.id }] });
    installListClient([a, b], [], {
      missionSnapshot: async ({ mission_id, cursor }: { mission_id: string; cursor: string | null }) => {
        if (mission_id === b.id) return { entities: [{ kind: "task", value: fakeTask(b.id, "ready") }], next_cursor: null };
        if (cursor) return { entities: [{ kind: "decision", value: decision }], next_cursor: null };
        return { snapshot_id: "first", next_cursor: "second", entities: [
          { kind: "task", value: task }, { kind: "run", value: fakeRun(a.id, task, "running") },
        ] };
      },
    });
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      await flushAsync();
      const card = (id: string) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${id}"]`)!;
      expect(card(a.id).textContent).toContain("실행 1");
      expect(card(a.id).textContent).toContain("확인 필요 1");
      expect(card(a.id).textContent).toContain("실행 중 0");
      expect(card(b.id).textContent).toContain("대기 중 1");
      expect(card(b.id).textContent).toContain("확인 필요 0");
      click(card(b.id));
      const store = useWorkbenchStore.getState();
      expect(store.tabs).toHaveLength(1);
      expect(store.activeTabId).toBe("existing");
      expect(missionListReturn(store)?.fleetPage).toBe(0);
      expect(useMissionUiStore.getState().perMission[b.id]).toMatchObject({
        rightPane: "board", observedPhase: b.phase, sheetOpen: false,
      });
      expect(close).toHaveBeenCalledOnce();
    } finally { ui.unmount(); }
  });

  it("연속 실패 후 시간 갱신으로 자동 재시도 한도를 넘지 않고 수동 재조회는 실패한 카드만 복구한다", async () => {
    const recover = fakeMission();
    const busy = fakeMission({ semantic_revision: "5" });
    const seen = new Map<string, number>();
    const missionSnapshot = vi.fn(async ({ mission_id }: { mission_id: string }) => {
      const count = (seen.get(mission_id) ?? 0) + 1;
      seen.set(mission_id, count);
      if ((mission_id === busy.id && count <= 4) || count === 1) throw new RpcClientError("BUSY", "busy", true);
      return { entities: [], next_cursor: null };
    });
    const client = installListClient([recover, busy], [], { missionSnapshot });
    vi.useFakeTimers();
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    const card = (mission: Mission) => ui.container.querySelector(`.mission-fleet-grid [data-mission-id="${mission.id}"]`)!;
    try {
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(card(recover).textContent).toContain(t("missions.fleet.retrying"));
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card(recover).querySelector(".mission-fleet-lanes")).not.toBeNull();
      expect(card(busy).textContent).toContain(t("missions.fleet.retrying"));
      expect(ui.container.querySelector("[data-retry-snapshot]")).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(card(busy).textContent).toContain(t("missions.fleet.snapshotError"));
      act(() => upsertMissionSummaries([{ ...busy, revision: "6", active_time_ms: "10000" }]));
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(seen.get(recover.id)).toBe(2);
      expect(seen.get(busy.id)).toBe(3);
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-retry-snapshot]")!;
      expect(retry.closest(".mission-list-open")).toBeNull();
      expect(retry.textContent).toBe(t("missions.fleet.retrySnapshots", { count: 1 }));
      expect(retry.getAttribute("aria-description")).toBe([busy.title, busy.repository_path, busy.id].join(" · "));
      act(() => retry.focus());
      click(retry);
      await act(async () => { await vi.advanceTimersByTimeAsync(0); });
      expect(document.activeElement).toBe(card(busy));
      expect(card(busy).textContent).toContain(t("missions.fleet.retrying"));
      expect(retry.isConnected).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(card(busy).querySelector(".mission-fleet-lanes")).not.toBeNull();
      expect(seen.get(busy.id)).toBe(5);
      expect(seen.get(recover.id)).toBe(2);
      expect(client.listCalls).toHaveLength(1);
      expect(client.controlCalls).toHaveLength(0);
    } finally {
      ui.unmount();
      vi.useRealTimers();
    }
  });

  it("페이지 재조회는 검색 결과에 남아 있는 작업의 실행 현황만 복구한다", async () => {
    const matches = [fakeMission({ title: "배포 준비" }), fakeMission({ title: "배포 확인" })];
    const hidden = fakeMission({ title: "백업" });
    let offline = true;
    const requests: string[] = [];
    const missionSnapshot = async ({ mission_id }: { mission_id: string }) => {
      requests.push(mission_id);
      if (offline) throw new Error("offline");
      return { entities: [], next_cursor: null };
    };
    const client = installListClient([...matches, hidden], [], { missionSnapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(requests).toHaveLength(3);
      setValue(ui.container.querySelector<HTMLInputElement>(".mission-list-search")!, "배포");
      await flushAsync();
      const retry = ui.container.querySelector<HTMLButtonElement>("[data-retry-snapshot]")!;
      expect(retry.textContent).toBe(t("missions.fleet.retrySnapshots", { count: 2 }));
      expect(retry.getAttribute("aria-description")).not.toContain(hidden.title);
      offline = false;
      click(retry);
      await flushAsync();
      expect(requests.slice(3).sort()).toEqual(matches.map(m => m.id).sort());
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(2);
      expect(ui.container.querySelector("[data-retry-snapshot]")).toBeNull();
      expect(client.listCalls).toHaveLength(1);
      expect(client.controlCalls).toHaveLength(0);
    } finally { ui.unmount(); }
  });

  it.each(["직접 재조회", "상태 변경", "검색창으로 이동"])("상세 패널에서 실행 현황을 복구해도 선택한 작업과 초점을 유지한다 · %s", async mode => {
    const mission = fakeMission({ semantic_revision: "5" });
    const snapshot = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ entities: [], next_cursor: null });
    const client = installListClient([mission, fakeMission()], [], {
      missionProgress: async () => ({ items: [] }), missionSnapshot: snapshot,
    });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      const card = ui.container.querySelector(`[data-card-id="${mission.id}"]`)!;
      click(card);
      await flushAsync();
      const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector")!;
      const retry = panel.querySelector<HTMLButtonElement>("[data-retry-snapshot]")!;
      const status = panel.querySelector("[data-execution-status]")!;
      const search = ui.container.querySelector<HTMLInputElement>(".mission-list-search")!;
      expect(status.textContent).toBe(t("missions.fleet.snapshotError"));
      expect(retry.textContent).toBe(t("missions.fleet.retrySnapshot"));
      act(() => retry.focus());
      if (mode === "직접 재조회") click(retry);
      else {
        if (mode === "검색창으로 이동") act(() => search.focus());
        act(() => upsertMissionSummaries([{ ...mission, revision: "6", semantic_revision: "6", state: "paused" }]));
      }
      await flushAsync();
      expect(snapshot.mock.calls.map(([p]) => p.mission_id)).toEqual([mission.id, mission.id]);
      expect(client.listCalls).toHaveLength(1);
      expect(client.controlCalls).toHaveLength(0);
      expect(card.getAttribute("aria-expanded")).toBe("true");
      expect(retry.isConnected).toBe(false);
      expect(status.textContent).toContain(t("missions.team.liveCount", { count: 0 }));
      expect(document.activeElement).toBe(mode === "검색창으로 이동" ? search : panel);
    } finally { ui.unmount(); }
  });

  it.each(["상세", "카드 순서 변경", "작업 삭제", "정렬로 이동"])(
    "전체 갱신 중 실행 현황 재조회 버튼에 초점을 두면 갱신 후에도 탐색을 이어 간다 · %s", async mode => {
      const failed = fakeMission({ title: "배포 확인" });
      const other = fakeMission({ title: "배포 준비", updated_at: "2026-09-12T01:00:00.000Z" });
      const items = [failed, other];
      const list = vi.fn().mockResolvedValue({ items, next_cursor: null });
      let offline = true;
      const client = installListClient(items, [], {
        missionList: list,
        ...(mode === "상세" && { missionProgress: async () => ({ items: [] }) }),
        missionSnapshot: async ({ mission_id }: { mission_id: string }) => {
          if (offline && mission_id === failed.id) throw new Error("offline");
          return { entities: [], next_cursor: null };
        },
      });
      openMissionFleet();
      const ui = renderUi(<MissionList onClose={vi.fn()} />);
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      try {
        await flushAsync();
        if (mode === "상세") {
          click(ui.container.querySelector(`[data-card-id="${failed.id}"]`));
          await flushAsync();
        }
        const panel = ui.container.querySelector<HTMLElement>(".fleet-inspector");
        const retry = ui.container.querySelector<HTMLButtonElement>("[data-retry-snapshot]")!;
        const sort = ui.container.querySelector<HTMLSelectElement>(".mission-list-sort select")!;
        const cards = () => ui.container.querySelectorAll<HTMLButtonElement>(".mission-fleet-grid .mission-list-open");
        if (mode === "카드 순서 변경") expect(cards()[0].dataset.missionId).toBe(failed.id);
        list.mockImplementationOnce(async () => {
          await pending;
          if (mode === "카드 순서 변경") {
            const updated = { ...other, revision: "6", updated_at: "2026-09-14T01:00:00.000Z" };
            return { items: [updated, failed], next_cursor: null };
          }
          return { items: mode === "작업 삭제" ? [other] : items, next_cursor: null };
        });
        click([...ui.container.querySelectorAll(".mission-list-header button")]
          .find(button => button.textContent === t("missions.result.refresh"))!);
        act(() => retry.focus());
        expect(document.activeElement).toBe(retry);
        if (mode === "정렬로 이동") act(() => sort.focus());
        offline = false;
        await act(async () => finish());
        await flushAsync();
        expect(retry.isConnected).toBe(false);
        expect(ui.container.querySelector("[data-retry-snapshot]")).toBeNull();
        if (mode === "카드 순서 변경") {
          expect(cards()[1].dataset.missionId).toBe(failed.id);
          expect(document.activeElement).toBe(cards()[1]);
        } else {
          expect(document.activeElement).toBe(mode === "상세" ? panel : mode === "정렬로 이동" ? sort
            : ui.container.querySelector(".mission-list-search"));
        }
        expect(list).toHaveBeenCalledTimes(2);
        expect(client.controlCalls).toHaveLength(0);
      } finally { finish(); ui.unmount(); }
    },
  );

  it("현재 페이지만 조회하고 한 미션의 조회 실패를 갱신으로 복구한다", async () => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ title: String(i) }));
    let fail = true;
    const snapshot = vi.fn(async () => {
      if (fail) { fail = false; throw new Error("offline"); }
      return { entities: [], next_cursor: null };
    });
    installListClient(missions, [], { missionSnapshot: snapshot });
    openMissionFleet();
    const ui = renderUi(<MissionList onClose={vi.fn()} />);
    try {
      await flushAsync();
      expect(snapshot).toHaveBeenCalledTimes(6);
      expect(ui.container.textContent).toContain(t("missions.fleet.snapshotError"));
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(5);
      const button = (key: string) => [...ui.container.querySelectorAll("button")].find(b => b.textContent === t(key))!;
      click(button("missions.result.refresh"));
      await flushAsync();
      expect(ui.container.textContent).not.toContain(t("missions.fleet.snapshotError"));
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(6);
      click(button("missions.fleet.next"));
      await flushAsync();
      expect(ui.container.querySelectorAll(".mission-fleet-lanes")).toHaveLength(1);
      setValue(ui.container.querySelector("input")!, "2");
      await flushAsync();
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe("2");
      click(ui.container.querySelector("[data-testid=toggle-fleet]"));
      expect(rows(ui.container)).toHaveLength(1);
    } finally { ui.unmount(); }
  });

  it("새 미션 탭에서 통합 관제로 돌아오면 검색어와 정렬, 페이지를 복원한다", async () => {
    const missions = Array.from({ length: 7 }, (_, i) => fakeMission({ title: `Demo ${6 - i}` }));
    installListClient(missions, [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const list = <MissionList onClose={useWorkbenchStore.getState().closeModal} />;
    const ui = renderUi(list);
    try {
      await flushAsync();
      setValue(ui.container.querySelector("input")!, "Demo");
      setValue(ui.container.querySelector("select")!, "title");
      click(ui.container.querySelector(".mission-fleet-pages button:last-child"));
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(useWorkbenchStore.getState().tabs[0]).toMatchObject({ kind: "mission", missionId: missions[0].id });
      expect(useWorkbenchStore.getState().modal).toBeNull();
      ui.rerender(<OrchestrationBoard mission={missions[0]} decisions={[]} disconnected={false}
        open={vi.fn()} openTab={vi.fn()} openDecision={vi.fn()} openLead={vi.fn()} />);
      click([...ui.container.querySelectorAll("button")].find(b => b.textContent === t("missions.fleet.title"))!);
      expect(useWorkbenchStore.getState().modal?.kind).toBe("mission-list");
      ui.rerender(list);
      await flushAsync();
      expect(ui.container.querySelector("input")?.value).toBe("Demo");
      expect(ui.container.querySelector("select")?.value).toBe("title");
      expect(ui.container.querySelector(".mission-fleet-grid .mission-list-title")?.textContent).toBe("Demo 6");
    } finally { ui.unmount(); }
  });

  it("탭 상한에서 열리지 않은 미션의 화면 선택을 변경하지 않는다", async () => {
    const tabs: TabState[] = Array.from({ length: MAX_MISSION_TABS }, (_, i) => ({
      kind: "mission", id: String(i), missionId: String(i), title: "",
    }));
    resetWorkbench({ tabs, activeTabId: "0" });
    const mission = fakeMission();
    installListClient([mission], [], { missionSnapshot: async () => ({ entities: [], next_cursor: null }) });
    openMissionFleet();
    const close = vi.fn();
    const ui = renderUi(<MissionList onClose={close} />);
    try {
      await flushAsync();
      click(ui.container.querySelector(".mission-fleet-grid button"));
      expect(ui.container.querySelector("[data-testid=mission-list-tab-limit]")).not.toBeNull();
      expect(useMissionUiStore.getState().perMission[mission.id]).toBeUndefined();
      expect(close).not.toHaveBeenCalled();
    } finally { ui.unmount(); }
  });
});
