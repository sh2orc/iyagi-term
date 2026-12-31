import { act, StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { tauriSystemProbe } from "../features/bridge/systemProbe";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t, translate, useI18nStore } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it.each(["ko", "en"] as const)("%s 첫 화면에서 CLI 자동 검색을 지원하지 않으면 다시 검색 대신 직접 설정을 안내한다", async language => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const previousLanguage = useI18nStore.getState().language;
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    useI18nStore.setState({ language });
    setManagedRunDeps({ client, probe: null });
    useWorkbenchStore.getState().addTab("empty-manual", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const guidance = host.querySelector(".empty-quickstart [role='status']")!.textContent;
    expect(host.querySelector(".empty-quickstart button")).toBeNull();
    expect(guidance).not.toContain(t("app.empty.cliRetry"));
    expect(guidance).toContain(t("app.empty.managedRun"));
    expect(guidance).toContain(t("managed.editProfile"));
    const managed = [...host.querySelectorAll<HTMLButtonElement>(".empty-actions button")]
      .find(button => button.textContent === t("app.empty.managedRun"))!;
    await act(async () => managed.click());
    expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "run" });
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
    useI18nStore.setState({ language: previousLanguage });
  }
});

it.each(["wait", "retry", "late-success"])("offers a retry during a stalled CLI scan and accepts only the current result (%s)", async mode => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const detected = [{ kind: "codex", program: "/tools/codex", installForm: "native", resolvedTarget: null }];
  let finish!: (result: typeof detected) => void;
  const listClis = vi.fn().mockReturnValueOnce(new Promise<typeof detected>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce(detected);
  try {
    setManagedRunDeps({ client, probe: tauriSystemProbe({ invoke: listClis, channel: vi.fn() }) });
    useWorkbenchStore.getState().addTab("empty-slow", "Empty");
    await act(async () => root.render(
      <StrictMode><Workbench client={client} platform="darwin" home="/home/test" /></StrictMode>,
    ));
    expect(listClis).toHaveBeenCalledTimes(1);
    const retry = () => host.querySelector<HTMLButtonElement>(".empty-quickstart button");
    expect(retry()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_999); });
    expect(retry()).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(retry()?.textContent).toBe(t("app.empty.cliRetry"));
    expect(host.textContent).toContain(t("app.empty.cliDetecting"));
    expect(listClis).toHaveBeenCalledTimes(1);
    if (mode === "wait") {
      await act(async () => finish([]));
      expect(host.textContent).toContain(t("app.empty.cliNone"));
      expect(listClis).toHaveBeenCalledTimes(1);
      const guidance = host.querySelector(".empty-quickstart [role='status']")?.textContent;
      expect(guidance).toContain(t("app.empty.cliRetry"));
      expect(guidance).toContain(t("app.empty.managedRun"));
      expect(guidance).toContain(t("managed.editProfile"));
      const managed = [...host.querySelectorAll<HTMLButtonElement>(".empty-actions button")]
        .find(button => button.textContent === t("app.empty.managedRun"));
      await act(async () => managed!.click());
      expect(useWorkbenchStore.getState()).toMatchObject({ page: "settings", settingsGroup: "run" });
      return;
    }
    retry()!.focus();
    if (mode === "late-success") {
      await act(async () => finish(detected));
      expect(listClis).toHaveBeenCalledTimes(1);
    } else {
      await act(async () => retry()!.click());
      expect(listClis).toHaveBeenCalledTimes(2);
      expect(listClis).toHaveBeenLastCalledWith("system_list_clis");
    }
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain("/tools/codex");
    expect(document.activeElement).toBe(host.querySelector(".empty-quickstart h3"));
    if (mode === "late-success") return;
    await act(async () => finish([]));
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain("/tools/codex");
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
    // 언마운트와 상태 복원이 예약한 컨트롤러 정리·작업공간 저장을 마친다.
    try {
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
  }
});

it("Windows에서 감지한 CLI를 바로 실행할 수 없으면 설치 안내 대신 재검색을 제공한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const locateProgram = vi.fn().mockResolvedValueOnce(null).mockResolvedValueOnce("C:/node.exe");
  try {
    setManagedRunDeps({ client, probe: {
      listClis: async () => [{
        kind: "claude", program: "C:/npm/claude.cmd", installForm: "cmd-shim",
        resolvedTarget: "C:/npm/node_modules/@anthropic-ai/claude-code/cli.js",
      }],
      locateProgram, queryVersion: async () => null,
    } });
    useWorkbenchStore.getState().addTab("empty-shim", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="windows" home="C:/Users/test" />));
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const status = host.querySelector(".empty-quickstart [role='status']")!;
    expect(status.textContent).toContain(t("app.empty.cliUnavailable"));
    expect(host.querySelector(".empty-mission-card li")?.textContent).toContain(t("missions.start.setup"));
    expect(host.querySelector(".empty-cli-card")).toBeNull();
    const retry = host.querySelector<HTMLButtonElement>(".empty-quickstart button")!;
    expect(retry.textContent).toBe(t("app.empty.cliRetry"));
    await act(async () => retry.click());
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain("C:/npm/claude.cmd");
    expect(status.textContent).not.toContain(t("app.empty.cliUnavailable"));
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});

it.each(["codex", "gemini"])("distinguishes failed and empty CLI scans and guides setup after detecting %s", async kind => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let rejectScan!: (error: Error) => void;
  let completeRetry!: (candidates: []) => void;
  const firstScan = new Promise<never>((_, reject) => { rejectScan = reject; });
  const retry = new Promise<[]>((resolve) => { completeRetry = resolve; });
  const listClis = vi.fn().mockReturnValueOnce(firstScan).mockReturnValueOnce(retry);
  try {
    setManagedRunDeps({ client, probe: { listClis, queryVersion: async () => null } });
    useWorkbenchStore.getState().addTab("empty-discovery", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    act(() => useWorkbenchStore.setState({ missionProtocol: 1 }));
    const setupStep = () => host.querySelector(".empty-mission-card li")?.textContent;
    const nextStep = () => host.querySelector('.empty-mission-card [aria-current="step"]')?.textContent;
    const status = () => host.querySelector(".empty-quickstart [role='status']")?.textContent;
    expect(status()).toBe(t("app.empty.cliDetecting"));

    await act(async () => rejectScan(new Error("probe unavailable")));
    expect(status()).toBe(t("app.empty.cliDetectionFailed"));
    expect(host.textContent).not.toContain(t("app.empty.cliHint"));
    expect(setupStep()).toContain(t("missions.start.setup"));
    expect(host.textContent).not.toContain(t("app.empty.cliNone"));
    const retryButton = () => [...host.querySelectorAll<HTMLButtonElement>(".empty-quickstart button")]
      .find((item) => item.textContent === t("app.empty.cliRetry"));
    const retryDescription = () =>
      document.getElementById(retryButton()?.getAttribute("aria-describedby") ?? "")?.textContent;
    expect(retryButton()).toBeDefined();
    retryButton()!.focus();
    expect(retryDescription()).toBe(t("app.empty.cliDetectionFailed"));
    await act(async () => retryButton()!.click());
    expect(listClis).toHaveBeenCalledTimes(2);
    expect(status()).toBe(t("app.empty.cliDetecting"));
    expect(document.activeElement).toBe(host.querySelector(".empty-quickstart h3"));

    const otherAction = host.querySelector<HTMLButtonElement>(".empty-actions .primary")!;
    otherAction.focus();
    await act(async () => completeRetry([]));
    expect(document.activeElement).toBe(otherAction);
    expect(host.textContent).toContain(t("app.empty.cliNone"));
    expect(status()).toBe(t("app.empty.cliNone"));
    expect(host.textContent).not.toContain(t("app.empty.cliHint"));
    expect(setupStep()).toContain(t("missions.start.install"));
    expect(nextStep()).toContain(t("missions.start.install"));
    expect(retryButton()).toBeDefined();
    expect(retryDescription()).toBe(t("app.empty.cliNone"));
    const liveRegion = host.querySelector(".empty-quickstart [role='status']");
    listClis.mockResolvedValueOnce([
      { kind, program: `/usr/local/bin/${kind}`, installForm: "native", resolvedTarget: null },
    ]);
    await act(async () => retryButton()!.click());
    expect(listClis).toHaveBeenCalledTimes(3);
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain(`/usr/local/bin/${kind}`);
    const list = host.querySelector('.empty-cli-list[role="group"]')!;
    expect(document.getElementById(list.getAttribute("aria-labelledby")!)?.textContent).toBe(t("app.empty.cliSection"));
    expect(document.getElementById(list.getAttribute("aria-describedby")!)?.textContent).toBe(t("app.empty.cliHint"));
    expect(status()).toContain(kind);
    expect(setupStep()).toContain(t("missions.start.setup"));
    expect(nextStep()).toContain(t("missions.start.create"));
    for (const language of ["ko", "en"] as const) {
      expect(translate(language, "missions.start.install")).toContain("Gemini CLI");
    }
    expect(host.querySelector(".empty-quickstart [role='status']")).toBe(liveRegion);
    expect(document.activeElement).toBe(otherAction);
    expect(retryButton()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});
