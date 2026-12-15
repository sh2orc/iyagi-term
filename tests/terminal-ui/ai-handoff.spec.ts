import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("다른 AI로 이어서 재시도하면 원본 창의 연결 해제를 기다리지 않고 새 AI에 입력할 수 있다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { getManagedRunDeps } = await import("/src/features/workloads/managedRunDeps.ts");
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const state = useWorkbenchStore.getState();
    const pane = state.panes[state.focusedLeafId!];
    const agent = { agent: "claude", pid: 123, detected_at_ms: Date.now(), session_status: "idle" };
    client.reportAgent(pane.workloadId!, agent);
    state.paneAgent(pane.leafId, agent);
    client.seedJournalLine(pane.sessionId!, 1, "continue this work");
    getManagedRunDeps()!.probe.listClis = async () => [
      { kind: "codex", program: "/mock/codex", resolvedTarget: null, installForm: "native" },
    ];

    const launch = client.workloadLaunch.bind(client);
    const detach = client.sessionDetach.bind(client);
    const send = client.sessionInput.bind(client);
    const prompts: string[] = [];
    let rejectFirst = true;
    let target: string | null = null;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    let detaching = false;
    const inputs: string[] = [];
    client.workloadLaunch = async request => {
      if (rejectFirst) {
        rejectFirst = false;
        throw new RpcClientError("SESSION_LIMIT", "session limit");
      }
      const result = await launch(request);
      target = result.session_id ?? null;
      prompts.push(request.argv.at(-1)!);
      return result;
    };
    client.sessionDetach = async request => {
      if (request.session_id === pane.sessionId) {
        detaching = true;
        await pending;
      }
      return detach(request);
    };
    client.sessionInput = async request => {
      if (request.session_id === target) inputs.push(atob(request.data_b64));
      return send(request);
    };
    return { release, prompts, inputs, detaching: () => detaching };
  });

  await page.locator(".pane-menu").click();
  await page.getByText("다른 AI로 이어서", { exact: true }).click();
  const dialog = page.locator(".handoff-dialog");
  const launch = dialog.getByRole("button", { name: "Codex CLI로 이어서" });
  try {
    await launch.click();
    await expect(dialog.getByRole("alert")).toContainText("SESSION_LIMIT");
    expect(await probe.evaluate(p => p.detaching())).toBe(false);
    await launch.click();
    await expect.poll(() => probe.evaluate(p => p.detaching())).toBe(true);
    await expect(dialog).toHaveCount(0);
    await expect(live.locator(".xterm-helper-textarea")).toBeFocused();
    await page.keyboard.type("x");
    await expect.poll(() => probe.evaluate(p => p.inputs)).toEqual(["x"]);
    expect(await probe.evaluate(p => p.prompts)).toEqual([expect.stringContaining("continue this work")]);
  } finally {
    await probe.evaluate(p => p.release());
  }
});
