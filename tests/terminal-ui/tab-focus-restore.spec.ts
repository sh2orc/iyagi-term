import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("분할 탭으로 돌아오면 읽던 줄을 유지하고 마지막 창의 세션으로 입력한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  const tabs = page.getByRole("tab");
  const focused = page.locator(".terminal-pane.focused");
  await expect(live).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { currentPlatform } = await import("/src/features/terminal/shortcuts.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.sessionInput.bind(client);
    const inputs: string[][] = [];
    client.sessionInput = async request => {
      inputs.push([request.session_id, atob(request.data_b64)]);
      return send(request);
    };
    return {
      inputs, darwin: currentPlatform() === "darwin",
      session() {
        const state = useWorkbenchStore.getState();
        return state.panes[state.focusedLeafId!].sessionId!;
      },
    };
  });

  await live.click();
  await page.keyboard.press(await probe.evaluate(p => p.darwin) ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const right = live.nth(1).locator(".xterm-helper-textarea");
  await expect(right).toBeFocused();
  const first = await probe.evaluate(p => p.session());
  await page.evaluate(id => {
    const lines = Array.from({ length: 180 }, (_, i) => `line ${i}\r\n`).join("");
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(id, new TextEncoder().encode(lines));
  }, first);
  const scrollTop = () => focused.locator(".xterm .vertical .slider").evaluate(el => parseFloat(el.style.top));
  await expect.poll(scrollTop).toBeGreaterThan(0);
  const bottom = await scrollTop();
  await focused.locator(".terminal-view").hover();
  await page.mouse.wheel(0, -540);
  await expect.poll(scrollTop).toBeLessThan(bottom);
  const reading = await scrollTop();

  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions .primary").click();
  await expect(live).toHaveCount(1);
  await expect(live.locator(".xterm-helper-textarea")).toBeFocused();
  const second = await probe.evaluate(p => p.session());
  expect(second).not.toBe(first);
  await page.keyboard.type("b");
  await tabs.first().click();
  await expect(right).toBeFocused();
  await expect.poll(scrollTop).toBe(reading);
  await tabs.nth(1).click();
  await expect(live.locator(".xterm-helper-textarea")).toBeFocused();
  await tabs.first().press("Enter");
  await expect(right).toBeFocused();
  await expect.poll(scrollTop).toBe(reading);
  await page.keyboard.type("a");
  await expect.poll(() => probe.evaluate(p => p.inputs)).toEqual([[second, "b"], [first, "a"]]);
});
