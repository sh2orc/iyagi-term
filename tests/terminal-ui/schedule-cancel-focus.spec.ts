import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("같은 터미널의 예약 단추를 명령과 시각으로 구별하고 선택한 예약만 키보드로 취소한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const selected = await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const session = Object.values(useWorkbenchStore.getState().panes)[0].sessionId!;
    const time = Date.now() + 600_000;
    const create = (command: string, fire_at_ms: number) => client.scheduleCreate({ session_id: session, command, fire_at_ms });
    await create("echo first", time);
    const second = await create("echo later", time + 60_000);
    await create("echo later", time + 120_000);
    return second.schedule_id;
  });
  await page.locator(".automation-button").press("Enter");
  const rows = page.locator(".automation-once-row");
  await expect(rows).toHaveCount(3);
  const cancel = rows.nth(1).getByRole("button").first();
  await expect(cancel).toHaveAccessibleName(/^취소.*echo later/, { timeout: 1500 });
  const names = await rows.getByRole("button", { name: /^취소/ }).evaluateAll(buttons =>
    buttons.map(button => button.getAttribute("aria-label")));
  expect(new Set(names).size).toBe(3);
  const expand = rows.nth(1).getByRole("button", { name: /^펼치기.*echo later/ });
  await expand.press("Space");
  await expect(expand).toHaveCount(0);
  await expect(rows.nth(1).getByRole("button", { name: /^접기.*echo later/ })).toBeFocused();
  await cancel.press("Enter");
  const status = page.locator(".automation-once-row.status-cancelled .automation-once-status");
  await expect(status).toBeFocused();
  await expect(status).toHaveAttribute("data-schedule-status", selected);
  await expect(page.locator(".automation-once-row.status-pending")).toHaveCount(2);
});

test("예약 명령 취소 실패 후 같은 단추에서 재시도하고 성공하면 해당 상태로 이동한다", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-kind="shell-select"]').waitFor();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    const session = Object.values(useWorkbenchStore.getState().panes)[0].sessionId!;
    await client.scheduleCreate({ session_id: session, command: "echo later", fire_at_ms: Date.now() + 600_000 });
    const cancel = client.scheduleCancel.bind(client);
    let attempts = 0;
    client.scheduleCancel = async () => {
      if (++attempts === 2) client.scheduleCancel = cancel;
      await new Promise(resolve => window.addEventListener("fail-cancel", resolve, { once: true }));
      throw new Error("daemon connection closed");
    };
  });
  await page.locator(".automation-button").click();
  const row = page.locator(".automation-once-row").filter({ hasText: "echo later" });
  const cancel = row.locator("button:not(.automation-collapse-toggle)");
  const expand = row.locator(".automation-collapse-toggle");
  await cancel.press("Enter");
  await expect(cancel).toBeDisabled();
  await expand.focus();
  await page.evaluate(() => window.dispatchEvent(new Event("fail-cancel")));
  await expect(cancel).toBeEnabled();
  await expect(expand).toBeFocused();

  await cancel.press("Enter");
  await expect(cancel).toBeDisabled();
  await page.evaluate(() => window.dispatchEvent(new Event("fail-cancel")));
  await expect(page.locator('.automation-once [role="alert"]')).toContainText("daemon connection closed");
  await expect(cancel).toBeEnabled();
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row).toHaveClass(/status-cancelled/);
  await expect(row.locator(".automation-once-status")).toBeFocused();
  await expect(page.locator('.automation-once [role="alert"]')).toHaveCount(0);
});
