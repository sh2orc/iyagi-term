import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { panePhaseText } from "../features/monitor/statusStrings";
import * as statusStrings from "../features/monitor/statusStrings";
import * as roster from "../features/terminal/layoutRoster";
import { activitySessionKey, clearTerminalActivity, recordSessionOutput } from "../features/terminal/activity";
import { makeLeaf, split } from "../features/terminal/splitTree";
import type { SessionController } from "../features/terminal/sessionController";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import { t, useI18nStore } from "../i18n";
import { useWorkbenchStore as store, type PaneMeta } from "../store/workbenchStore";
import { ControllerContext } from "./controllerContext";
import { TerminalOverview } from "./TerminalOverview";
import { activeOfficeTab } from "../features/missions/entryPoints";
import { ModalHost } from "./Modals";

const initial = store.getState();
const attachSessionAt = vi.fn();
let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

function pane(leafId: string, changes: Partial<PaneMeta>): PaneMeta {
  return {
    leafId, viewId: "view-" + leafId, title: "Shell", phase: "live", sessionId: null, workloadId: null,
    cwd: null, error: null, usage: null, flowBlocked: false, ...changes,
  };
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  attachSessionAt.mockReset();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  store.setState({
    tabs: [
      { kind: "terminal", id: "first", title: "Local", root: makeLeaf("a", "view-a") },
      { kind: "terminal", id: "second", title: "Backend", root: split(makeLeaf("b", "view-b"), "b",
        { id: "c", view_id: "view-c" }, { axis: "row", splitId: "pair" })! },
    ],
    panes: {
      a: pane("a", { title: "Local shell", sessionId: "overview", cwd: "/home" }),
      b: pane("b", { title: "Build", phase: "failed", cwd: "/repo" }),
      c: pane("c", { title: "Review", sessionId: "overview", hostId: "remote", cwd: "/repo/api",
        agent: { agent: "codex", pid: 10, detected_at_ms: 1 } }),
    },
    activeTabId: "first", focusedLeafId: "a", page: "terminal",
  });
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  store.setState(initial);
  clearTerminalActivity(activitySessionKey("remote", "overview"));
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function OfficeTab() {
  const office = store(activeOfficeTab);
  return office && <TerminalOverview office={office} />;
}

function render(palette = false, restore: { restoring?: boolean; onRetryRestore?: () => void } = {}) {
  act(() => {
    store.getState().openModal(palette ? { kind: "palette" } : { kind: "terminal-overview" });
    root.render(<ControllerContext.Provider value={{ attachSessionAt } as unknown as SessionController}>
      <OfficeTab />
      <ModalHost platform="darwin" {...restore} />
    </ControllerContext.Provider>);
  });
}

function search(text: string) {
  const input = host.querySelector("input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

const cards = () => [...host.querySelectorAll("article")];

it("opens from the palette, combines CLI/path search with live status and jumps to the exact split", () => {
  render(true);
  search(t("terminalOverview.title"));
  act(() => host.querySelector<HTMLButtonElement>(".palette-list button")!.click());
  expect(host.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby")).toBe("terminal-overview-title");
  expect(cards()).toHaveLength(3);
  expect(cards()[0].textContent).toContain(t("terminalOverview.unknown"));
  search(" CODEX ");
  expect(cards()).toHaveLength(1);
  expect(cards()[0].textContent).toContain("Review");
  search("/REPO");
  expect(cards()).toHaveLength(2);
  const select = host.querySelector("select")!;
  act(() => {
    select.value = "live";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(cards()).toHaveLength(1);
  const jump = cards()[0].querySelector("button")!;
  jump.focus();
  expect(document.activeElement).toBe(jump);
  act(() => store.setState(s => ({ panes: { ...s.panes, c: { ...s.panes.c, phase: "exited" } } })));
  expect(host.textContent).toContain(t("terminalOverview.noMatch"));
  expect(document.activeElement).toBe(select);
  act(() => host.querySelector<HTMLButtonElement>(".terminal-overview-tools button")!.click());
  expect(cards()).toHaveLength(3);
  expect(cards()[2].querySelector('[data-phase="exited"]')).toBeTruthy();
  act(() => cards()[2].querySelector("button")!.click());
  expect(store.getState()).toMatchObject({ activeTabId: "second", focusedLeafId: "c", page: "terminal", modal: null });
  expect(attachSessionAt).not.toHaveBeenCalled();
});

it("검색 결과가 없을 때 첫 Escape는 검색어만 지우고 다음 Escape는 관제를 닫는다", () => {
  store.setState({ terminalOverviewFilters: { query: "", filter: "failed" } });
  render();
  const input = host.querySelector("input")!;
  const escape = (options: KeyboardEventInit = {}) => act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, ...options }));
  });
  search("missing");
  expect(cards()).toHaveLength(0);
  escape({ isComposing: true });
  expect(input.value).toBe("missing");
  escape();
  expect(store.getState().modal?.kind).toBe("terminal-overview");
  expect(document.activeElement).toBe(input);
  expect(input.value).toBe("");
  expect(host.querySelector("select")!.value).toBe("failed");
  expect(cards()).toHaveLength(1);
  expect(cards()[0].textContent).toContain("Build");
  escape({ repeat: true });
  expect(store.getState().modal?.kind).toBe("terminal-overview");
  escape();
  expect(store.getState().modal).toBeNull();
});

it("검색 결과에서 End와 Home으로 끝과 처음에 초점을 옮기고 마지막 분할 창만 연다", () => {
  render();
  search("/repo");
  const [first, last] = cards().map(card => card.querySelector("button")!);
  const press = (key: string, options: KeyboardEventInit = {}) => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...options });
    act(() => { document.activeElement!.dispatchEvent(event); });
    return event.defaultPrevented;
  };
  first.focus();
  expect(press("End", { ctrlKey: true })).toBe(false);
  expect(press("End", { isComposing: true })).toBe(false);
  expect(document.activeElement).toBe(first);
  expect(press("End")).toBe(true);
  expect(document.activeElement).toBe(last);
  expect(press("Home")).toBe(true);
  expect(document.activeElement).toBe(first);
  press("End");
  expect(store.getState().focusedLeafId).toBe("a");
  act(() => (document.activeElement as HTMLButtonElement).click());
  expect(store.getState()).toMatchObject({ activeTabId: "second", focusedLeafId: "c", modal: null });
});

it("검색 결과로 이동한 뒤 관제를 다시 열면 검색어와 상태를 유지하고 초기화하면 다음 진입에도 전체를 보인다", () => {
  render();
  search("/repo");
  const select = host.querySelector("select")!;
  act(() => {
    select.value = "live";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(cards()).toHaveLength(1);
  act(() => cards()[0].querySelector("button")!.click());
  expect(store.getState()).toMatchObject({ modal: null, activeTabId: "second", focusedLeafId: "c" });
  render();
  expect(host.querySelector("input")?.value).toBe("/repo");
  expect(host.querySelector("select")?.value).toBe("live");
  expect(cards()).toHaveLength(1);
  expect(cards()[0].textContent).toContain("Review");
  act(() => host.querySelector<HTMLButtonElement>(".terminal-overview-tools button")!.click());
  act(() => store.getState().closeModal());
  render();
  expect(host.querySelector("input")?.value).toBe("");
  expect(host.querySelector("select")?.value).toBe("");
  expect(cards()).toHaveLength(3);
});

it.each([true, false])("falls back to search only when the removed card still had focus (%s)", keepFocus => {
  render();
  const select = host.querySelector("select")!;
  cards()[0].querySelector("button")!.focus();
  if (!keepFocus) select.focus();
  act(() => store.setState(s => ({ tabs: s.tabs.slice(1) })));
  expect(cards()).toHaveLength(2);
  expect(document.activeElement).toBe(keepFocus ? host.querySelector("input") : select);
});

it("결과 수가 같아도 검색어와 상태를 각각 또는 함께 바꾸면 결과 안내가 갱신된다", () => {
  store.setState(s => ({ panes: { ...s.panes, a: { ...s.panes.a, phase: "starting" } } }));
  render();
  const select = host.querySelector("select")!;
  const phase = (value: string) => act(() => {
    select.value = value;
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const result = host.querySelector("header output")!;
  const check = (title: string, criterion: string) => {
    expect(cards()).toHaveLength(1);
    expect(cards()[0].textContent).toContain(title);
    expect(result.textContent).toContain("1 / 3");
    expect(result.textContent).toContain(criterion);
  };
  search("/home");
  check("Local shell", "/home");
  search("/repo/api");
  check("Review", "/repo/api");
  search("");
  phase("failed");
  check("Build", panePhaseText("failed"));
  phase("live");
  check("Review", panePhaseText("live"));
  search("/repo");
  check("Review", panePhaseText("live"));
  expect(result.textContent).toContain("/repo");
  phase("failed");
  check("Build", panePhaseText("failed"));
  expect(result.textContent).toContain("/repo");
  expect(result.getAttribute("aria-atomic")).toBe("true");
  expect(result.getAttribute("aria-live")).toBe("polite");
});

it("검색·상태 필터 초기화 후 검색창에 초점이 돌아올 때 전체 결과가 반영된다", () => {
  render();
  const input = host.querySelector<HTMLInputElement>('input[type="search"]')!;
  const select = host.querySelector("select")!;
  const reset = host.querySelector<HTMLButtonElement>(".terminal-overview-tools button")!;
  expect(input.getAttribute("aria-label")).toBe(t("terminalOverview.search"));
  expect(select.getAttribute("aria-label")).toBe(t("terminalOverview.phase"));
  expect(reset.textContent).toBe(t("terminalOverview.reset"));
  search("/repo");
  act(() => {
    select.value = "failed";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const count = host.querySelector("header output")!;
  expect(count.textContent).toContain("1 / 3");
  reset.focus();
  expect(document.activeElement).toBe(reset);
  const atFocus = vi.fn(() => [input.value, select.value, count.textContent]);
  input.addEventListener("focus", atFocus, { once: true });
  act(() => reset.click());
  expect(document.activeElement).toBe(input);
  expect(atFocus.mock.results[0]?.value).toEqual(["", "", "3 / 3"]);
  expect(cards()).toHaveLength(3);
});

it("전체 수가 같아도 상태별 이름과 건수를 필터와 같은 알림 영역에 갱신한다", () => {
  render();
  const select = host.querySelector("select")!;
  expect(select.getAttribute("aria-label")).toBe(t("terminalOverview.phase"));
  const label = (phase: string) => select.querySelector(`option[value="${phase}"]`)!.textContent!;
  expect(label("live")).toBe(`${panePhaseText("live")} (2)`);
  const summary = () => host.querySelector('.terminal-overview-phase-summary[aria-live="polite"][aria-atomic="true"]');
  const region = summary();
  expect(region?.getAttribute("aria-label")).toBe(t("terminalOverview.phase"));
  expect(region?.textContent).toContain(label("live"));
  expect(host.querySelector("header output")?.textContent).toBe("3 / 3");
  act(() => store.setState(s => ({ panes: { ...s.panes, c: { ...s.panes.c, phase: "exited" } } })));
  expect(host.querySelector("header output")?.textContent).toBe("3 / 3");
  expect(summary()).toBe(region);
  expect(label("live")).toBe(`${panePhaseText("live")} (1)`);
  expect(label("exited")).toBe(`${panePhaseText("exited")} (1)`);
  expect(region?.textContent).toContain(label("live"));
  expect(region?.textContent).toContain(label("exited"));
});

it("1,000건의 검색·필터 변경 시 세션 정보를 다시 조회하지 않고 상태 변경 시 집계를 갱신한다", () => {
  store.setState({ tabs: [], panes: {}, workloads: [] });
  render();
  search("worker-999");
  const workloads = Array.from({ length: 1000 }, (_, i) => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `worker-${i}`,
    cwd: "/jobs", program: "/bin/zsh", state: "RUNNING",
  } as WorkloadSummary));
  const bySession = new Map(workloads.map(work => [work.session_id!, work]));
  const lookup = vi.spyOn(bySession, "get");
  act(() => store.setState({ workloads, workloadBySession: bySession }));
  expect(cards()).toHaveLength(1);
  expect(lookup).toHaveBeenCalledTimes(1000);
  lookup.mockClear();
  search("worker-9990");
  expect(cards()).toHaveLength(0);
  search("worker-999");
  const select = host.querySelector("select")!;
  act(() => {
    select.value = "starting";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(cards()).toHaveLength(0);
  expect(select.selectedOptions[0].textContent).toContain("(0)");
  expect(lookup.mock.calls.length).toBe(0);
  const changed = [...workloads];
  changed[999] = { ...changed[999], state: "STARTING" };
  act(() => store.setState({ workloads: changed, workloadBySession: new Map(bySession).set("session-999", changed[999]) }));
  expect(select.selectedOptions[0].textContent).toContain("(1)");
  expect(cards()[0].textContent).toContain("worker-999");
});

it("사용량만 바뀌면 1,000건의 관제 목록을 다시 만들지 않고 프로그램 변경은 반영한다", () => {
  const workloads = Array.from({ length: 1000 }, (_, i) => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `worker-${i}`,
    cwd: "/jobs", program: "/bin/zsh", state: "RUNNING",
  } as WorkloadSummary));
  store.setState({
    panes: { a: pane("a", { workloadId: "job-0", sessionId: "session-0" }) },
    workloads, workloadBySession: new Map(workloads.map(w => [w.session_id!, w])),
  });
  render();
  search("worker-999");
  expect(cards()).toHaveLength(1);
  const build = vi.spyOn(roster, "layoutRoster");
  try {
    const metric = { source: "test", quality: "measured", reason: null } as const;
    for (let value = 1; value <= 5; value++) {
      act(() => {
        store.getState().applyUsage(["job-0", "job-999"].map(workload_id => ({
          workload_id, cpu_cores: { ...metric, value }, resident_bytes: { ...metric, value: "1024" },
        })));
      });
    }
    expect(store.getState().panes.a.usage?.cpuCores).toBe(5);
    expect(build).not.toHaveBeenCalled();
    act(() => store.getState().upsertWorkload({ ...workloads[999], program: "/bin/fish" }));
    expect(cards()[0].textContent).toContain("/bin/fish");
  } finally {
    build.mockRestore();
  }
});

it("1,000건에서 검색어를 연달아 고칠 때 기존 검색 필드를 다시 정규화하지 않는다", () => {
  const workloads = Array.from({ length: 1000 }, (_, i) => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `worker-${i}`,
    cwd: `/jobs/Cafe\u0301-${i}`, program: "/bin/zsh", state: "RUNNING",
  } as WorkloadSummary));
  store.setState({ tabs: [], panes: {}, workloads, workloadBySession: new Map(workloads.map(w => [w.session_id!, w])),
    terminalOverviewFilters: { query: "worker-999", filter: "" } });
  render();
  expect(cards()).toHaveLength(1);
  const normalize = vi.spyOn(String.prototype, "normalize");
  try {
    search("worker-9990");
    expect(cards()).toHaveLength(0);
    search("CAFÉ-998");
    expect(cards()).toHaveLength(1);
    expect(cards()[0].textContent).toContain("worker-998");
    search("CAFÉ-9980");
    expect(cards()).toHaveLength(0);
    expect(normalize).toHaveBeenCalledTimes(3);
  } finally {
    normalize.mockRestore();
  }
  act(() => store.getState().upsertWorkload({ ...workloads[998], cwd: "/jobs/café-9980" }));
  expect(cards()).toHaveLength(1);
  expect(cards()[0].textContent).toContain("worker-998");
});

it("1,000건에서 검색 결과가 같거나 한 항목만 바뀌면 나머지 카드의 상태 문구를 다시 그리지 않는다", () => {
  const workloads = Array.from({ length: 1000 }, (_, i) => ({
    workload_id: `job-${i}`, session_id: `session-${i}`, title: `worker-${i}`,
    cwd: "/jobs", program: "/bin/zsh", state: "RUNNING",
  } as WorkloadSummary));
  store.setState({ tabs: [], panes: {}, workloads, workloadBySession: new Map(workloads.map(w => [w.session_id!, w])) });
  render();
  expect(cards()).toHaveLength(1000);
  const phaseText = vi.spyOn(statusStrings, "panePhaseText");
  try {
    // 필터 선택지의 상태별 문구는 카드와 별도로 한 번씩 계산한다.
    const phaseCount = host.querySelectorAll("select option[value]:not([value=''])").length;
    search("worker");
    expect(cards()).toHaveLength(1000);
    expect.soft(phaseText.mock.calls.length).toBeLessThanOrEqual(phaseCount);
    phaseText.mockClear();
    act(() => store.getState().upsertWorkload({ ...workloads[999], state: "STARTING" }));
    expect(host.querySelectorAll('article strong[data-phase="starting"]')).toHaveLength(1);
    expect(phaseText.mock.calls.length).toBeLessThanOrEqual(phaseCount + 1);
  } finally {
    phaseText.mockRestore();
  }
});

it("does not reformat unchanged output times when narrowing a search", () => {
  const sessions = Array.from({ length: 100 }, (_, i) => `worker-${i}`);
  const format = vi.spyOn(Date.prototype, "toLocaleString");
  try {
    for (const id of sessions) {
      store.getState().upsertWorkload({ workload_id: id, session_id: id, title: id,
        cwd: "/jobs", program: "/bin/zsh", state: "RUNNING" } as WorkloadSummary);
      recordSessionOutput(id);
    }
    render();
    expect(host.querySelectorAll("time")).toHaveLength(100);
    expect(format).toHaveBeenCalledTimes(100);
    format.mockClear();
    search("worker");
    search("worker-1");
    expect(host.querySelectorAll("time")).toHaveLength(11);
    expect(format).not.toHaveBeenCalled();
  } finally {
    format.mockRestore();
    for (const id of sessions) clearTerminalActivity(activitySessionKey("local", id));
  }
});

it("원격 터미널 카드에 표시된 그룹명을 그대로 검색하면 해당 호스트의 카드만 남는다", () => {
  render();
  const label = cards()[2].querySelector("header span")!.textContent!;
  expect(label).toBe("remote · Backend");
  search(label);
  expect(cards()).toHaveLength(1);
  expect(cards()[0].querySelector("h3")?.textContent).toBe("Review");
  search("backend");
  expect(cards()).toHaveLength(2);
  search("REMOTE");
  expect(cards()).toHaveLength(1);
  search("Backend · Review");
  expect(cards()).toHaveLength(0);
});

it("같은 탭에서 이름과 경로가 같은 세션의 이동 버튼을 호스트로 구별한다", () => {
  store.setState(s => ({ panes: {
    ...s.panes,
    b: pane("b", { title: "Build", cwd: "/repo", sessionId: "local-build" }),
    c: pane("c", { title: "Build", cwd: "/repo", sessionId: "remote-build", hostId: "server-2" }),
  } }));
  render();
  const [local, remote] = cards().slice(1).map(card => {
    const button = card.querySelector("button")!;
    expect(button.tabIndex).toBe(0);
    button.focus();
    expect(document.activeElement).toBe(button);
    expect(button.closest("article")?.querySelectorAll("button, a[href], [role=button]")).toHaveLength(1);
    expect(button.getAttribute("aria-label")).toContain(t("terminalOverview.jump"));
    return button;
  });
  expect(remote.getAttribute("aria-label")).toContain("server-2");
  expect(local.getAttribute("aria-label")).not.toEqual(remote.getAttribute("aria-label"));
  act(() => remote.click());
  expect(store.getState().focusedLeafId).toBe("c");
});

it("updates last observed output for the originating host only", () => {
  vi.useFakeTimers();
  render();
  expect(host.querySelector("time")).toBeNull();
  const at = new Date();
  act(() => {
    recordSessionOutput("overview", "remote");
    vi.advanceTimersByTime(1000);
  });
  expect(cards()[2].querySelector("time")?.dateTime).toBe(at.toISOString());
  expect(cards()[0].textContent).toContain(t("terminalOverview.none"));
});

it("같은 세션 열기가 연속 실패해도 목록과 초점을 유지하고 매번 오류를 열기 버튼에 연결한다", () => {
  store.getState().upsertWorkload({
    workload_id: "job", session_id: "unplaced", title: "Worker", cwd: "/jobs",
    program: "/bin/zsh", state: "RUNNING",
  } as WorkloadSummary);
  attachSessionAt.mockReturnValueOnce(false).mockReturnValueOnce(false).mockReturnValueOnce(true);
  render();
  search("Worker");
  const filter = host.querySelector("select")!;
  act(() => {
    filter.value = "live";
    filter.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const { tabs, activeTabId } = store.getState();
  const button = cards()[0].querySelector("button")!;
  button.focus();
  let previous: Element | null = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    act(() => button.click());
    expect(store.getState().tabs).toBe(tabs);
    expect(store.getState().activeTabId).toBe(activeTabId);
    expect(host.querySelector("input")!.value).toBe("Worker");
    expect(filter.value).toBe("live");
    expect(cards()).toHaveLength(1);
    expect(document.activeElement).toBe(button);
    const alert = cards()[0].querySelector('[role="alert"]')!;
    expect(alert.textContent).toBe(t("terminalOverview.failed"));
    expect.soft(alert === previous).toBe(false);
    expect.soft(document.getElementById(button.getAttribute("aria-describedby") ?? "") === alert).toBe(true);
    previous = alert;
  }
  act(() => button.click());
  expect(attachSessionAt).toHaveBeenCalledTimes(3);
  expect(store.getState().modal).toBeNull();
});

it("lists a running workload once, keeps failed attachment recoverable and reopens its existing session", () => {
  const work = { workload_id: "job", session_id: "unplaced", title: "Worker", cwd: "/jobs",
    program: "/bin/zsh", state: "RUNNING" } as WorkloadSummary;
  store.getState().upsertWorkload(work);
  store.getState().upsertWorkload({ ...work, workload_id: "active", session_id: "overview" });
  attachSessionAt.mockReturnValueOnce(false).mockReturnValueOnce(true);
  render();
  expect(cards()).toHaveLength(4);
  expect(cards()[3].textContent).toContain("/bin/zsh");
  const button = cards()[3].querySelector("button")!;
  act(() => button.click());
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("terminalOverview.failed"));
  act(() => button.click());
  expect(attachSessionAt).toHaveBeenLastCalledWith("unplaced", "job", { kind: "new-tab", atIndex: 2 });
  expect(store.getState().modal).toBeNull();
});

it.each([
  ["ko", "터미널 세션 복원 중…"],
  ["en", "Restoring terminal sessions…"],
] as const)("기존 카드만으로 복원 중이나 실패 시 검색 결과 없음을 알리지 않고 재시도 후 판정한다 (%s)", (language, loading) => {
  const previous = useI18nStore.getState().language;
  useI18nStore.setState({ language });
  try {
    const retry = vi.fn();
    render(false, { restoring: true });
    search("/jobs");
    expect(host.querySelector('[role="status"]')?.textContent).toBe(loading);
    expect(host.textContent).not.toContain(t("terminalOverview.noMatch"));

    render(false, { onRetryRestore: retry });
    expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.session.restoreFailed"));
    expect(host.textContent).not.toContain(t("terminalOverview.noMatch"));
    const retryButton = [...host.querySelectorAll("button")].find(b => b.textContent === t("app.startup.retry"))!;
    expect(document.getElementById(retryButton.getAttribute("aria-describedby") ?? ""))
      .toBe(host.querySelector('[role="alert"]'));
    act(() => retryButton.click());
    expect(retry).toHaveBeenCalledTimes(1);
    render(false, { restoring: true });
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')?.textContent).toBe(loading);
    expect(host.textContent).not.toContain(t("app.startup.retry"));
    expect(host.textContent).not.toContain(t("terminalOverview.noMatch"));

    render();
    expect(host.querySelector("input")?.value).toBe("/jobs");
    expect(host.textContent).toContain(t("terminalOverview.noMatch"));
    expect(host.textContent).not.toContain(loading);
  } finally {
    act(() => useI18nStore.setState({ language: previous }));
  }
});

it("복원 실패와 재시도 중에는 미확인 상태별 건수를 숨기고 빈 응답이 확정되면 0건을 표시한다", () => {
  store.setState({ tabs: [], panes: {}, workloads: [] });
  const counts = () => [...host.querySelectorAll(".terminal-overview select option[value]:not([value=''])")]
    .map(option => option.textContent);
  const retry = vi.fn();
  render(false, { restoring: true });
  const pending = counts();
  expect(pending).toHaveLength(6);
  expect(pending.every(label => label && !label.includes("(0)"))).toBe(true);
  render(false, { onRetryRestore: retry });
  expect(counts()).toEqual(pending);
  act(() => host.querySelector<HTMLButtonElement>('[aria-describedby="terminal-overview-restore-error"]')!.click());
  expect(retry).toHaveBeenCalledTimes(1);
  render(false, { restoring: true });
  expect(counts()).toEqual(pending);
  render();
  expect(counts()).toEqual(pending.map(label => `${label} (0)`));
});

it("distinguishes an empty workspace from a search miss", () => {
  store.setState({ tabs: [], panes: {}, workloads: [] });
  render();
  expect(host.textContent).toContain(t("terminalOverview.empty"));
  expect(host.textContent).not.toContain(t("terminalOverview.noMatch"));
});

it("opens AI Office from overview and jumps to the selected remote pane", async () => {
  recordSessionOutput("overview", "remote");
  render();
  const open = [...host.querySelectorAll("button")].find(button => button.textContent === t("missions.office.title"));
  await act(async () => {
    open!.click();
    await import("./office/AiOffice");
  });
  expect(host.querySelector('[role="dialog"]')).toBeNull();
  expect(activeOfficeTab(store.getState())).toBeDefined();
  expect(host.querySelector("#ai-office-title")?.textContent).toBe(t("missions.office.title"));
  const desks = host.querySelectorAll<HTMLButtonElement>(".office-desk");
  expect(desks).toHaveLength(3);
  expect(desks[0].textContent).not.toContain(t("missions.office.output"));
  expect(desks[2].textContent).toContain(t("missions.office.output"));
  expect(desks[2].hasAttribute("data-typing")).toBe(false);
  expect(desks[2].querySelector(".office-output")).not.toBeNull();
  act(() => desks[2].click());
  expect(host.querySelector(".office-terminal")?.textContent).toContain("remote");
  act(() => host.querySelector<HTMLButtonElement>(".office-terminal button:not(.office-chat-toggle)")!.click());
  expect(store.getState()).toMatchObject({ activeTabId: "second", focusedLeafId: "c", modal: null });
});

it("스피너 글리프만 바뀐 제목으로는 AI 오피스 좌석을 다시 만들지 않고, 대기 표시·제목·출력 변경은 반영한다", async () => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
  // Claude Code는 작업 중 제목 맨 앞 반원(◐ \u25d0, ◑ \u25d1)을 초당 한 번 바꾸고, 대기 중에는 ✳(\u2733)을 붙인다.
  const title = (value: string) => act(() => store.setState(s => ({ panes: { ...s.panes, c: { ...s.panes.c, title: value } } })));
  title("\u25d0 Review");
  render();
  await act(async () => {
    [...host.querySelectorAll("button")].find(button => button.textContent === t("missions.office.title"))!.click();
    await import("./office/AiOffice");
  });
  const desk = () => host.querySelectorAll<HTMLButtonElement>(".office-desk")[2];
  const seatTitle = () => desk().querySelector(".office-seat-title")!.textContent;
  expect(seatTitle()).toBe("\u25d0 Review");
  const build = vi.spyOn(roster, "layoutRoster");
  try {
    title("\u25d1 Review");
    title("\u25d0 Review");
    expect(build).not.toHaveBeenCalled();
    expect(seatTitle()).toBe("\u25d0 Review");
    title("\u2733 Review");
    expect(seatTitle()).toBe("\u2733 Review");
    title("\u2733 Review the API");
    expect(seatTitle()).toBe("\u2733 Review the API");
    expect(build).toHaveBeenCalled();
  } finally {
    build.mockRestore();
  }
  expect(desk().textContent).not.toContain(t("missions.office.output"));
  act(() => {
    recordSessionOutput("overview", "remote");
    vi.advanceTimersByTime(3000);
  });
  expect(desk().textContent).toContain(t("missions.office.output"));
});

it("AI 오피스는 따라가는 좌석의 상태 변경만 스크린 리더에 알리고 스피너 프레임·제목 변경·좌석 이동으로는 알리지 않는다", async () => {
  const update = (changes: Partial<PaneMeta>) =>
    act(() => store.setState(s => ({ panes: { ...s.panes, c: { ...s.panes.c, ...changes } } })));
  update({ title: "\u25d0 Review" });
  render();
  await act(async () => {
    [...host.querySelectorAll("button")].find(button => button.textContent === t("missions.office.title"))!.click();
    await import("./office/AiOffice");
  });
  const notice = () => host.querySelector(".office-state-notice");
  act(() => host.querySelectorAll<HTMLButtonElement>(".office-desk")[2].click());
  expect(notice()?.getAttribute("role")).toBe("status");
  expect(notice()!.textContent).toBe("");
  update({ title: "\u25d1 Review" });
  update({ title: "\u2733 Review" });
  expect(notice()!.textContent).toBe("");
  update({ phase: "failed" });
  // 맨 앞 상태 글리프(✳)는 읽지 않는다.
  expect(notice()!.textContent).toBe(`Review · ${panePhaseText("failed")}`);
  act(() => host.querySelectorAll<HTMLButtonElement>(".office-desk")[0].click());
  expect(notice()!.textContent).toBe("");
});
