import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function prepareHandoff(page: Page, recent = "continue this work") {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.evaluate(async recent => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { getManagedRunDeps } = await import("/src/features/workloads/managedRunDeps.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const state = useWorkbenchStore.getState();
    const pane = state.panes[state.focusedLeafId!];
    const agent = { agent: "claude", pid: 123, detected_at_ms: Date.now(), session_status: "idle" };
    client.reportAgent(pane.workloadId!, agent);
    state.paneAgent(pane.leafId, agent);
    client.seedJournalLine(pane.sessionId!, 1, recent);
    getManagedRunDeps()!.probe.listClis = async () => [
      { kind: "codex", program: "/mock/codex", resolvedTarget: null, installForm: "native" },
    ];
  }, recent);
  return live;
}

test("키보드로 인계 기록을 스크롤하고 Escape로 원래 창 메뉴에 돌아간다", async ({ page }) => {
  await prepareHandoff(page, "recent output\n".repeat(60));
  const menu = page.locator(".pane-menu");
  await menu.press("Enter");
  await expect(page.getByText("다른 AI로 이어서", { exact: true })).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "다른 AI로 이어서" });
  const summary = dialog.getByText("전달할 최근 터미널 기록", { exact: true });
  const close = dialog.getByRole("button", { name: "닫기", exact: true });
  await expect(summary).toBeVisible();
  await expect(dialog.getByRole("button", { name: "다시 조회" })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(summary).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Enter");
  const output = dialog.getByRole("region", { name: "전달할 최근 터미널 기록" });
  await expect(output).toBeVisible();
  expect(await output.evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
  await page.keyboard.press("Tab");
  await expect(output).toBeFocused();
  await page.keyboard.press("PageDown");
  await expect.poll(() => output.evaluate(el => el.scrollTop)).toBeGreaterThan(0);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(menu).toBeFocused();
});

for (const theme of ["dark", "light"] as const) {
  test(`다른 AI로 이어서의 직접 입력 안내가 배경과 구분된다 (${theme})`, async ({ page }) => {
    await prepareHandoff(page);
    await page.evaluate(async theme => {
      const { usePreferences } = await import("/src/store/preferences.ts");
      usePreferences.getState().setTheme(theme);
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.locator(".pane-menu").click();
    await page.getByText("다른 AI로 이어서", { exact: true }).click();
    const fields = page.locator(".handoff-choice .handoff-model-fields");
    await expect(fields.getByRole("combobox")).toHaveCount(2);
    for (const select of await fields.getByRole("combobox").all()) {
      await select.selectOption({ label: "직접 입력…" });
    }
    await expect(fields.getByRole("textbox")).toHaveCount(2);
    for (const input of await fields.getByRole("textbox").all()) {
      await input.fill("");
      await expect(input).toHaveAttribute("placeholder", "CLI 기본값");
      const contrast = await input.evaluate(el => {
        const luminance = (color: string) => {
          const [r, g, b] = color.match(/\d+/g)!.map(Number).map(value => {
            const c = value / 255;
            return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
          });
          return 0.2126 * r + 0.7152 * g + 0.0722 * b;
        };
        const text = luminance(getComputedStyle(el, "::placeholder").color);
        const bg = luminance(getComputedStyle(el).backgroundColor);
        return (Math.max(text, bg) + 0.05) / (Math.min(text, bg) + 0.05);
      });
      expect.soft(contrast).toBeGreaterThanOrEqual(4.5);
    }
  });
}

test("다른 AI로 이어서 재시도하면 원본 창의 연결 해제를 기다리지 않고 새 AI에 입력할 수 있다", async ({ page }) => {
  const live = await prepareHandoff(page);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const state = useWorkbenchStore.getState();
    const pane = state.panes[state.focusedLeafId!];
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

test("320×667로 좁힌 인계 창에서 직접 입력한 모델과 추론 강도로 다시 시도한다", async ({ page }) => {
  await prepareHandoff(page);
  const attempts = await page.evaluateHandle(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const calls: string[][] = [];
    client.workloadLaunch = async request => {
      calls.push([...request.argv]);
      if (calls.length === 1) throw new RpcClientError("SESSION_LIMIT", "session limit");
      return launch(request);
    };
    return calls;
  });
  await page.locator(".pane-menu").press("Enter");
  await page.getByText("다른 AI로 이어서", { exact: true }).press("Enter");
  const dialog = page.locator(".handoff-dialog");
  const fields = dialog.locator(".handoff-choice .handoff-model-fields");
  const inputs = fields.getByRole("textbox");
  const values = ["codex-test-model", "high"];
  for (const [index, value] of values.entries()) {
    const select = fields.getByRole("combobox").nth(index);
    await select.focus();
    await select.selectOption({ label: "직접 입력…" });
    await page.keyboard.press("Tab");
    await expect(inputs.nth(index)).toBeFocused();
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(value);
  }
  await page.setViewportSize({ width: 320, height: 667 });
  const launch = dialog.getByRole("button", { name: "Codex CLI로 이어서" });
  for (let i = 0; i < 5 && !await launch.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(launch).toBeFocused();
  await page.keyboard.press("Enter");
  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("SESSION_LIMIT");
  await expect(alert).toBeInViewport({ ratio: 1 });
  await expect(launch).toBeFocused();
  await expect(launch).toBeInViewport({ ratio: 1 });
  for (const [index, value] of values.entries()) await expect(inputs.nth(index)).toHaveValue(value);
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  const calls = await attempts.jsonValue();
  expect(calls).toHaveLength(2);
  expect(calls[1]).toEqual(calls[0]);
  expect(calls[1]).toContain(values[0]);
  expect(calls[1]).toContain('model_reasoning_effort="high"');
});
