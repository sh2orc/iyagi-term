import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it.each(["wait", "retry"])("offers a retry during a stalled CLI scan and accepts only the current result (%s)", async mode => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  let finish!: (result: []) => void;
  const listClis = vi.fn().mockReturnValueOnce(new Promise<[]>(resolve => { finish = resolve; }))
    .mockResolvedValueOnce([{ kind: "codex", program: "/tools/codex", installForm: "native", resolvedTarget: null }]);
  try {
    setManagedRunDeps({ client, probe: { listClis, queryVersion: async () => null } });
    useWorkbenchStore.getState().addTab("empty-slow", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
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
      return;
    }
    await act(async () => retry()!.click());
    expect(listClis).toHaveBeenCalledTimes(2);
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain("/tools/codex");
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

it("distinguishes failed and empty CLI scans and allows retrying both", async () => {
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
    const status = () => host.querySelector(".empty-quickstart [role='status']")?.textContent;
    expect(status()).toBe(t("app.empty.cliDetecting"));

    await act(async () => rejectScan(new Error("probe unavailable")));
    expect(status()).toBe(t("app.empty.cliDetectionFailed"));
    expect(host.textContent).not.toContain(t("app.empty.cliNone"));
    const retryButton = () => [...host.querySelectorAll<HTMLButtonElement>(".empty-quickstart button")]
      .find((item) => item.textContent === t("app.empty.cliRetry"));
    expect(retryButton()).toBeDefined();
    await act(async () => retryButton()!.click());
    expect(listClis).toHaveBeenCalledTimes(2);
    expect(status()).toBe(t("app.empty.cliDetecting"));

    await act(async () => completeRetry([]));
    expect(host.textContent).toContain(t("app.empty.cliNone"));
    expect(status()).toBe(t("app.empty.cliNone"));
    expect(retryButton()).toBeDefined();
    listClis.mockResolvedValueOnce([
      { kind: "codex", program: "/usr/local/bin/codex", installForm: "native", resolvedTarget: null },
    ]);
    await act(async () => retryButton()!.click());
    expect(listClis).toHaveBeenCalledTimes(3);
    expect(host.querySelector(".empty-cli-card")?.textContent).toContain("/usr/local/bin/codex");
    expect(retryButton()).toBeUndefined();
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});
