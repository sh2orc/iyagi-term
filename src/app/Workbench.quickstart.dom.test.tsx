import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { MockDaemonClient } from "../features/daemon/mockClient";
import { getManagedRunDeps, setManagedRunDeps } from "../features/workloads/managedRunDeps";
import { t } from "../i18n";
import { useWorkbenchStore } from "../store/workbenchStore";
import { Workbench } from "./Workbench";

it("빈 상태의 빠른 실행 카드를 관리 실행으로 구분해 낭독한다", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    setManagedRunDeps({ client, probe: {
      listClis: async () => [{ kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: "native" }],
      queryVersion: async () => null,
    } });
    useWorkbenchStore.getState().addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const card = host.querySelector<HTMLButtonElement>(".empty-cli-card")!;
    expect(card.getAttribute("aria-label")).toBe(t("app.empty.cliRun", { name: "codex" }));
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});

it("submits a quick start once while pending and allows another launch after failure", async () => {
  const client = new MockDaemonClient({ resourceIntervalMs: 0 });
  const previousDeps = getManagedRunDeps();
  const previousState = useWorkbenchStore.getState();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  let fail!: (error: Error) => void;
  const pending = new Promise<never>((_, reject) => { fail = reject; });
  const launch = vi.spyOn(client, "workloadLaunch").mockReturnValue(pending);
  try {
    setManagedRunDeps({ client, probe: {
      listClis: async () => [
        { kind: "codex", program: "/tools/codex", resolvedTarget: null, installForm: "native" },
        { kind: "opencode", program: "/tools/opencode", resolvedTarget: null, installForm: "native" },
      ],
      queryVersion: async () => null,
    } });
    useWorkbenchStore.getState().addTab("empty", "Empty");
    await act(async () => root.render(<Workbench client={client} platform="darwin" home="/home/test" />));
    const codex = host.querySelector<HTMLButtonElement>('button[title="/tools/codex"]')!;
    const opencode = host.querySelector<HTMLButtonElement>('button[title="/tools/opencode"]')!;
    const entry = codex.closest(".empty-cli-entry")!;
    const autonomy = entry.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const note = document.getElementById(autonomy.getAttribute("aria-describedby") ?? "");
    expect(note?.textContent).toBe(t("settings.item.codexFullAutonomy.compact"));
    expect(note?.hidden).toBe(false);
    act(() => { codex.click(); codex.click(); });
    expect(launch.mock.calls.map(([request]) => request.program)).toEqual(["/tools/codex"]);
    expect(codex.disabled).toBe(true);
    expect(codex.textContent).toContain(t("app.empty.cliPending"));
    expect(opencode.disabled).toBe(false);

    await act(async () => fail(new Error("launch unavailable")));
    expect(host.textContent).toContain("launch unavailable");
    expect(codex.disabled).toBe(false);
    expect(codex.textContent).toContain("/tools/codex");

    launch.mockImplementation(async request => ({
      workload_id: "retry", session_id: null, state: "QUEUED",
      effective_policy: request.policy, missing_capabilities: [],
    }));
    await act(async () => codex.click());
    expect(launch).toHaveBeenCalledTimes(2);
    expect(useWorkbenchStore.getState().queueDrawerOpen).toBe(true);
    expect(codex.disabled).toBe(false);
  } finally {
    act(() => root.unmount());
    host.remove();
    client.dispose();
    setManagedRunDeps(previousDeps);
    useWorkbenchStore.setState(previousState);
  }
});
