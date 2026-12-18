import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";
import { mockSystemProbe } from "../features/bridge/systemProbe";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { SessionController } from "../features/terminal/sessionController";
import { setShellProbe } from "../features/terminal/shellDeps";
import * as xtermSetup from "../features/terminal/xtermSetup";
import type { WorkloadSummary } from "../generated/WorkloadSummary";
import { t } from "../i18n";
import { TerminalProjects } from "../store/terminalProjects";
import { useWorkbenchStore } from "../store/workbenchStore";
import { flushWorkspaceSave } from "../store/workspaceStorage";
import { useShellProfileStore } from "../stores/shellProfileStore";
import { Workbench } from "./Workbench";

beforeEach(() => {
  flushWorkspaceSave();
  localStorage.clear();
});

it.each([false, true])("첫 화면의 세션 복원 실패는 토스트가 사라져도 다시 시도할 수 있다 (대기 중 탭 생성 %s)", async addTab => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const profiles = useShellProfileStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const snapshot = client.systemSnapshot.bind(client);
  let resume!: () => void;
  const waiting = new Promise<void>(resolve => { resume = resolve; });
  const read = vi.spyOn(client, "systemSnapshot")
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(async () => { await waiting; return snapshot(); });
  const launch = vi.spyOn(SessionController.prototype, "newTerminal").mockReturnValue(true);
  setShellProbe(mockSystemProbe());
  try {
    profiles.setDefault(null);
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    expect(read).toHaveBeenCalledTimes(1);
    act(() => useWorkbenchStore.getState().setToast(null));
    const error = () => host.querySelector(".empty-project [role=alert]");
    const retry = () => [...host.querySelectorAll<HTMLButtonElement>(".empty-project button")]
      .find(button => button.textContent === t("app.startup.retry"));
    expect(error()?.textContent).toContain(t("terminal.session.restoreFailed"));
    expect(retry()).toBeDefined();
    expect(useWorkbenchStore.getState().modal).toBeNull();
    await act(async () => retry()!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    expect(retry()).toBeUndefined();
    expect(error()).toBeNull();
    if (addTab) act(() => useWorkbenchStore.getState().addTab("opened", "Opened"));
    await act(async () => resume());
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(error()).toBeNull();
    expect(retry()).toBeUndefined();
    expect(useWorkbenchStore.getState().modal?.kind).toBe(addTab ? undefined : "shell-select");
    expect(useWorkbenchStore.getState().tabs.map(tab => tab.id)).toEqual(addTab ? ["opened"] : []);
    expect(launch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    launch.mockRestore();
    client.dispose();
    setShellProbe(null);
    profiles.setDefault(profiles.defaultProfileId);
    useWorkbenchStore.setState(previous);
  }
});

it.each([false, true])("터미널 개요에서 복원 중·실패를 빈 상태와 구분하고 다시 시도한다 (기존 카드: %s)", async hasCard => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  const snapshot = client.systemSnapshot.bind(client);
  const read = vi.spyOn(client, "systemSnapshot")
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.getState().addTab("blank", "Blank"));
    await act(async () => {
      host.querySelector<HTMLButtonElement>(`button[aria-label="${t("terminalOverview.title")}"]`)!.click();
    });
    await act(async () => { await vi.dynamicImportSettled(); });
    const overview = host.querySelector(".terminal-overview")!;
    expect(overview.textContent).not.toContain(t("terminalOverview.empty"));
    expect(overview.querySelector('[role="status"]')?.textContent).toBe(t("terminalOverview.restoring"));
    if (hasCard) {
      act(() => useWorkbenchStore.getState().upsertWorkload({
        workload_id: "job", session_id: "existing", title: "Worker", cwd: "/jobs",
        program: "/bin/zsh", state: "RUNNING",
      } as WorkloadSummary));
      expect(overview.querySelector("article")?.textContent).toContain("/jobs");
    }
    await act(async () => fail(new Error("offline")));
    if (hasCard) expect(overview.querySelector("article")?.textContent).toContain("/jobs");
    expect(useWorkbenchStore.getState().toast).toContain("offline");
    expect(overview.querySelector('[role="alert"]')?.textContent).toBe(t("terminal.session.restoreFailed"));
    expect(overview.textContent).not.toContain(t("terminalOverview.empty"));
    const retry = [...overview.querySelectorAll("button")].find(button => button.textContent === t("app.startup.retry"));
    let resume!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve; });
    read.mockImplementationOnce(async () => {
      await pending;
      return snapshot();
    });
    retry!.focus();
    await act(async () => retry!.click());
    expect(document.activeElement).toBe(overview.querySelector("input"));
    expect(read).toHaveBeenCalledTimes(2);
    expect(overview.querySelector('[role="status"]')?.textContent).toBe(t("terminalOverview.restoring"));
    if (hasCard) expect(overview.querySelector("article")?.textContent).toContain("/jobs");
    if (hasCard) act(() => useWorkbenchStore.getState().setToast("다른 작업 안내"));
    await act(async () => resume());
    expect(overview.querySelector('[role="alert"]')).toBeNull();
    expect(overview.querySelector('[role="status"]')?.textContent).toBe(t("terminalOverview.empty"));
    expect(useWorkbenchStore.getState().toast).toBe(hasCard ? "다른 작업 안내" : null);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("저장한 셸 탐지에 실패하면 다른 셸을 자동 실행하지 않고 건너뛴 뒤 다음 시작에 복귀한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const profiles = useShellProfileStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const launch = vi.spyOn(SessionController.prototype, "newTerminal").mockReturnValue(true);
  const program = "/opt/homebrew/bin/fish";
  const saved = "unix:" + program;
  const workbench = <Workbench client={client} platform="darwin" home="/home/test" />;
  try {
    profiles.setDefault(saved);
    setShellProbe({ ...mockSystemProbe(), listShells: async () => { throw new Error("offline"); } });
    await act(async () => root.render(workbench));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(launch).not.toHaveBeenCalled();
    const cancel = host.querySelector<HTMLButtonElement>(".shell-select .modal-actions button")!;
    await act(async () => cancel.click());
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(useShellProfileStore.getState().defaultProfileId).toBe(saved);
    expect(launch).not.toHaveBeenCalled();

    await act(async () => root.render(null));
    setShellProbe({ ...mockSystemProbe(), listShells: async () => [{ kind: "unix", program, distro: null }] });
    await act(async () => root.render(workbench));
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ program }));
    expect(useWorkbenchStore.getState().modal).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    launch.mockRestore();
    client.dispose();
    setShellProbe(null);
    profiles.setDefault(profiles.defaultProfileId);
    useWorkbenchStore.setState(previous);
  }
});

it("셸 탐지 실패 후 선택을 취소해도 첫 화면에서 즉시 다시 탐지해 원하는 셸을 연다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const profiles = useShellProfileStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const launch = vi.spyOn(SessionController.prototype, "newTerminal").mockReturnValue(true);
  const program = "/opt/homebrew/bin/fish";
  const listShells = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValue([{ kind: "unix", program, distro: null }]);
  try {
    profiles.setDefault(null);
    setShellProbe({ ...mockSystemProbe(), listShells });
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(listShells).toHaveBeenCalledTimes(1);
    await act(async () => host.querySelector<HTMLButtonElement>(".shell-select .modal-actions button")!.click());
    expect(useWorkbenchStore.getState().modal).toBeNull();
    const reopen = [...host.querySelectorAll<HTMLButtonElement>(".empty-project button")]
      .find(button => button.textContent === t("terminal.select.title"));
    expect(reopen).toBeDefined();
    await act(async () => reopen!.click());
    expect(listShells).toHaveBeenCalledTimes(2);
    expect(launch).not.toHaveBeenCalled();
    await act(async () => host.querySelector<HTMLInputElement>("#shell-select-default")!.click());
    await act(async () => host.querySelector<HTMLButtonElement>(".shell-select-item")!.click());
    expect(launch).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ program }));
    expect(useShellProfileStore.getState().defaultProfileId).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    launch.mockRestore();
    client.dispose();
    setShellProbe(null);
    profiles.setDefault(profiles.defaultProfileId);
    useWorkbenchStore.setState(previous);
  }
});

it("초기 복원을 다시 시도하면 사라지는 버튼 대신 첫 화면 제목에서 키보드 탐색을 이어간다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  vi.spyOn(client, "systemSnapshot")
    .mockRejectedValueOnce(new Error("offline"))
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const retry = () => host.querySelector<HTMLButtonElement>('[aria-describedby="workspace-restore-error"]');
    retry()!.focus();
    expect(document.activeElement).toBe(retry());
    await act(async () => retry()!.click());
    expect(retry()).toBeNull();
    expect(document.activeElement?.matches(".empty-project h2")).toBe(true);
    const newTerminal = host.querySelector<HTMLButtonElement>(".empty-actions .primary")!;
    newTerminal.focus();
    await act(async () => fail(new Error("still offline")));
    expect(retry()).not.toBeNull();
    expect(document.activeElement).toBe(newTerminal);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it.each([false, true])("빈 탭을 연 뒤 초기 세션 복원에 실패해도 탭을 닫지 않고 다시 시도할 수 있다 (미션 탭 동시 열림: %s)", async (withMission) => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  const read = vi.spyOn(client, "systemSnapshot")
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { fail = reject; }));
  const launch = vi.spyOn(SessionController.prototype, "newTerminal").mockReturnValue(true);
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    expect(read).toHaveBeenCalledTimes(1);
    act(() => host.querySelector<HTMLButtonElement>('[data-testid="new-tab-button"]')!.click());
    const tabId = useWorkbenchStore.getState().activeTabId;
    expect(tabId).not.toBeNull();
    const expectedTabs = [tabId];
    if (withMission) {
      act(() => {
        const store = useWorkbenchStore.getState();
        expectedTabs.push(store.openMissionTab("mission-1", "AI 작업"));
        store.setActiveTab(tabId!);
      });
    }
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    expect(host.querySelector(".project-loading")?.textContent).toBe(t("project.loading"));
    const title = () => host.querySelector(".empty-project h2")?.textContent;
    expect(title()).toBe(t("project.loading"));

    await act(async () => fail(new Error("offline")));
    act(() => useWorkbenchStore.getState().setToast(null));
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(host.querySelector(".project-loading")).toBeNull();
    const retry = () => host.querySelector<HTMLButtonElement>('.empty-project button[aria-describedby="workspace-restore-error"]');
    expect(retry()?.textContent).toBe(t("app.startup.retry"));
    expect(host.querySelector("#workspace-restore-error")?.textContent).toBe(t("terminal.session.restoreFailed"));
    expect(title()).toBe(t("terminal.session.restoreFailed"));

    await act(async () => retry()!.click());
    expect(read).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(host.querySelector("#workspace-restore-error")).toBeNull();
    expect(title()).toBe(t("app.empty.title"));
    expect(host.querySelector<HTMLButtonElement>(".empty-actions .primary")?.disabled).toBe(false);
    expect(retry()).toBeNull();
    expect(useWorkbenchStore.getState().tabs.map(tab => tab.id)).toEqual(expectedTabs);
    expect(useWorkbenchStore.getState().activeTabId).toBe(tabId);
    expect(useWorkbenchStore.getState().modal).toBeNull();
    expect(launch).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
    host.remove();
    launch.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("재마운트 후 새 복원이 성공하면 이전 요청이 늦게 실패해도 터미널 개요에 오류가 나타나지 않는다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const snapshot = await client.systemSnapshot();
  let failOld!: (error: Error) => void;
  let finishNew!: (value: typeof snapshot) => void;
  const read = vi.spyOn(client, "systemSnapshot")
    .mockImplementationOnce(() => new Promise<never>((_, reject) => { failOld = reject; }))
    .mockImplementationOnce(() => new Promise<typeof snapshot>(resolve => { finishNew = resolve; }));
  try {
    for (const key of ["old", "new"]) {
      await act(async () => root.render(<Workbench key={key} client={client} platform="darwin" home="/home/test" />));
      expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    }
    expect(read).toHaveBeenCalledTimes(2);
    act(() => useWorkbenchStore.getState().addTab("blank", "Blank"));
    act(() => useWorkbenchStore.getState().openModal({ kind: "terminal-overview" }));
    await act(async () => { await vi.dynamicImportSettled(); });
    const status = () => host.querySelector('.terminal-overview [role="status"]')?.textContent;
    expect(status()).toBe(t("terminalOverview.restoring"));

    await act(async () => finishNew(snapshot));
    expect(status()).toBe(t("terminalOverview.empty"));
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");

    await act(async () => failOld(new Error("offline")));
    expect(status()).toBe(t("terminalOverview.empty"));
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(host.querySelector('.terminal-overview [role="alert"], #workspace-restore-error')).toBeNull();
    expect(host.querySelector(".terminal-overview")?.textContent).not.toContain(t("app.startup.retry"));
    expect(read).toHaveBeenCalledTimes(2);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    useWorkbenchStore.setState(previous);
  }
});

it("초기 복원 중 재마운트하면 이전 응답이 먼저 와도 새 화면에서 세션 재생을 마친다", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const fit = vi.spyOn(xtermSetup, "createDefaultFitAddon").mockReturnValue({ proposeDimensions: () => undefined });
  const factory = vi.spyOn(xtermSetup, "createDefaultTerminalFactory").mockReturnValue(() => ({
    open() {}, write() {}, resize() {}, dispose() {}, onData: () => ({ dispose() {} }),
    hasSelection: () => false, getSelection: () => "", attachCustomKeyEventHandler() {}, loadAddon() {}, element: null,
  }));
  const watch = vi.spyOn(TerminalProjects.prototype, "watch").mockImplementation(() => {});
  try {
    const session = await client.workloadLaunch({
      request_id: "restore", profile_id: "shell", cwd: "/tmp", program: "/bin/sh", argv: [],
      env_overrides: {}, mode: "shell", executor: { kind: "local" }, cols: 80, rows: 24, priority: 1,
      policy: { reservation_bytes: "0", cpu_slots: 1, enforcement: "observe", memory_max_bytes: null, cpu_max_cores: null, pids_max: null },
    });
    const snapshot = await client.systemSnapshot();
    const reads: Array<(value: typeof snapshot) => void> = [];
    vi.spyOn(client, "systemSnapshot").mockImplementation(() =>
      new Promise(resolve => { reads.push(resolve); }));
    let finishAttach!: () => void;
    const waiting = new Promise<void>(resolve => { finishAttach = resolve; });
    const attach = vi.spyOn(client, "sessionAttach").mockImplementation(async ({ view_id }) => {
      await waiting;
      return { epoch: "new", replay_from_seq: "1", last_seq: "0", cols: 80, rows: 24, owner_view_id: view_id };
    });

    for (const key of ["old", "new"]) {
      await act(async () => root.render(
        <StrictMode><Workbench key={key} client={client} platform="darwin" home="/home/test" /></StrictMode>,
      ));
      expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    }
    expect(reads).toHaveLength(2);
    // 이전 응답이 도착한 다음 지연된 컨트롤러 정리가 끝나고 새 요청이 완료된다.
    await act(async () => reads[0](snapshot));
    expect(attach).not.toHaveBeenCalled();
    expect(watch).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    await act(async () => reads[1](snapshot));
    expect(host.querySelector(".pane-body")?.getAttribute("aria-busy")).toBe("true");
    await act(async () => finishAttach());

    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(host.querySelector(".pane-body")?.getAttribute("data-phase")).toBe("live");
    expect(host.querySelector(".pane-body[aria-busy=true]")).toBeNull();
    expect(attach).toHaveBeenCalledTimes(1);
    expect(attach).toHaveBeenCalledWith(expect.objectContaining({ session_id: session.session_id }));
    expect(watch).toHaveBeenCalledTimes(1);
  } finally {
    act(() => root.unmount());
    await vi.advanceTimersByTimeAsync(0);
    host.remove();
    factory.mockRestore();
    fit.mockRestore();
    watch.mockRestore();
    client.dispose();
    useWorkbenchStore.setState(previous);
    flushWorkspaceSave();
    vi.useRealTimers();
  }
});

it.each([false, true])("첫 실행 셸 탐지가 단축키 도움말을 덮지 않는다 (대기 중 탭 생성 %s)", async (addTab) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let finishScan!: () => void;
  const scanning = new Promise<void>(resolve => { finishScan = resolve; });
  setShellProbe({
    ...mockSystemProbe(),
    async listShells() {
      await scanning;
      return [{ kind: "unix", program: "/bin/zsh", distro: null }];
    },
  });
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    act(() => { document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "?", bubbles: true })); });
    await act(async () => { await vi.dynamicImportSettled(); });
    const close = host.querySelector<HTMLButtonElement>(".shortcut-help-header button")!;
    expect(document.activeElement).toBe(close);

    await act(async () => finishScan());
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(host.querySelector(".shell-select")).toBeNull();
    expect(document.activeElement).toBe(close);

    if (addTab) act(() => useWorkbenchStore.getState().addTab("opened", "Opened"));
    act(() => close.click());
    if (addTab) {
      expect(host.querySelector('[role="dialog"]')).toBeNull();
      act(() => useWorkbenchStore.getState().closeTab("opened"));
    } else {
      const shell = host.querySelector<HTMLButtonElement>(".shell-select-item")!;
      expect(shell.textContent).toContain("zsh");
      expect(document.activeElement).toBe(shell);
      expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
      act(() => { shell.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    }
    expect(host.querySelector('[role="dialog"]')).toBeNull();
    expect(useShellProfileStore.getState().defaultProfileId).toBeNull();
    expect(useWorkbenchStore.getState().tabs).toHaveLength(0);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setShellProbe(null);
    useWorkbenchStore.setState(previous);
    vi.unstubAllGlobals();
  }
});

it.each(["설정", "새 AI 작업"])("첫 실행 탐지 중 연 %s 화면을 닫은 뒤 셸 선택을 한 번만 표시한다", async screen => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let finishScan!: () => void;
  const scanning = new Promise<void>(resolve => { finishScan = resolve; });
  setShellProbe({
    ...mockSystemProbe(),
    async listShells() {
      await scanning;
      return [{ kind: "unix", program: "/bin/zsh", distro: null }];
    },
  });
  try {
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const settings = screen === "설정";
    const open = () => host.querySelector<HTMLButtonElement>(settings
      ? `button[aria-label="${t("settings.title")}"]` : '[data-testid="new-mission-button"]')!.click();
    act(open);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector(settings ? ".settings-page" : ".mission-create-sidebar")).not.toBeNull();
    await act(async () => finishScan());
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    expect(useWorkbenchStore.getState().modal).toBeNull();

    const back = () => host.querySelector<HTMLButtonElement>(settings
      ? ".settings-return" : `.mission-create-sidebar button[aria-label="${t("missions.common.close")}"]`)!.click();
    act(back);
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector(".shell-select")).not.toBeNull();
    act(() => useWorkbenchStore.getState().closeModal());
    act(open);
    act(back);
    expect(useWorkbenchStore.getState().modal).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setShellProbe(null);
    useWorkbenchStore.setState(previous);
    vi.unstubAllGlobals();
  }
});

it.each([
  { saved: null, finishBeforePick: false, replace: false },
  { saved: "bash", finishBeforePick: false, replace: false },
  { saved: "bash", finishBeforePick: false, replace: true },
  { saved: null, finishBeforePick: true, replace: false },
])("첫 실행 셸 탐지가 늦어도 선택과 초점을 유지한다 (기본값 $saved, 교체 $replace, 선택 전 탐지 완료 $finishBeforePick)", async ({ saved, finishBeforePick, replace }) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previous = useWorkbenchStore.getState();
  const profiles = useShellProfileStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const launch = vi.spyOn(SessionController.prototype, "newTerminal").mockReturnValue(true);
  let finishScan!: () => void;
  const scanning = new Promise<void>(resolve => { finishScan = resolve; });
  const listShells = vi.fn(async () => {
    await scanning;
    if (finishBeforePick) return [
      { kind: "unix" as const, program: "/opt/homebrew/bin/fish", distro: null, isDefault: true },
      { kind: "unix" as const, program: "/bin/zsh", distro: null, isDefault: false },
    ];
    return [{ kind: "unix" as const, program: "/bin/bash", distro: null, isDefault: true }];
  });
  setShellProbe({ ...mockSystemProbe(), listShells });
  try {
    profiles.setDefault(saved);
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("true");
    expect(useWorkbenchStore.getState().modal).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    await act(async () => { await vi.dynamicImportSettled(); });
    expect(host.querySelector(".tab-bar")?.getAttribute("aria-busy")).toBe("false");
    const shell = host.querySelector<HTMLButtonElement>('.shell-select-item[title^="/bin/zsh"]');
    expect(shell).not.toBeNull();
    expect(launch).not.toHaveBeenCalled();
    const checkbox = host.querySelector<HTMLInputElement>("#shell-select-default")!;
    expect(checkbox.checked).toBe(saved === null);
    checkbox.focus();
    if (saved === null || replace) act(() => checkbox.click());
    expect(host.querySelector("#shell-select-hint")?.textContent).toBe(t(replace ? "terminal.select.body" : "terminal.select.once"));
    if (finishBeforePick) {
      await act(async () => finishScan());
      expect(host.querySelector('.shell-select-item[title="/opt/homebrew/bin/fish"]')).not.toBeNull();
      expect(document.activeElement).toBe(checkbox);
      expect(checkbox.checked).toBe(false);
    }
    act(() => shell!.click());
    expect(launch).toHaveBeenCalledWith(expect.objectContaining({ program: "/bin/zsh" }));

    await act(async () => finishScan());
    expect(listShells).toHaveBeenCalledTimes(1);
    expect(launch).toHaveBeenCalledTimes(1);
    const expected = replace ? "zsh" : saved;
    expect(useShellProfileStore.getState().defaultProfileId).toBe(expected);
    expect(JSON.parse(localStorage.getItem("iyagi.shellprofiles.v1")!).state.defaultProfileId).toBe(expected);
    expect(host.querySelector(".shell-select")).toBeNull();
  } finally {
    act(() => root.unmount());
    host.remove();
    launch.mockRestore();
    client.dispose();
    setShellProbe(null);
    profiles.setDefault(profiles.defaultProfileId);
    useWorkbenchStore.setState(previous);
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
