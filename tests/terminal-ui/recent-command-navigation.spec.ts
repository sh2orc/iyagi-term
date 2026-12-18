import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

test.use({ locale: "ko-KR" });

test("최근 실행에서 가려진 기록을 양방향으로 건너뛰고 만료된 미리보기는 다시 확인한다", async ({ page }) => {
  await page.goto("/");
  await page.locator('[data-kind="shell-select"]').waitFor();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const recent = dialog.getByRole("button", { name: "최근 실행", exact: true });
  await recent.press("Enter");
  await expect(dialog.getByRole("status")).toContainText("실행 기록이 없습니다");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.palette.recent = Array.from({ length: 75 }, (_, i) => ({
      id: String(i), name: i === 0 || i === 74 ? "build" : "[redacted]",
      pattern: i === 0 || i === 74 ? "echo " + i : "",
      at_ms: Date.now() - i, pinned: false, outcome: "sent" as const,
    }));
  });
  const input = dialog.getByRole("combobox");
  await input.fill("build");
  await input.fill("");
  const selected = dialog.locator('[role="option"][aria-selected="true"]');
  await expect(selected).toContainText("echo 0");
  await input.press("ArrowDown");
  await expect(selected).toContainText("echo 74");
  await input.press("ArrowUp");
  await expect(selected).toContainText("echo 0");
  await input.press("ArrowDown");
  await expect(selected).toContainText("echo 74");
  await input.press("Enter");
  await expect(dialog.locator("textarea")).toHaveValue("echo 74");
  const preview = dialog.getByRole("button", { name: "미리보기", exact: true });
  const execute = dialog.getByRole("button", { name: "승인하고 실행" });
  const now = Date.now();
  await page.clock.setFixedTime(now);
  await preview.press("Enter");
  await expect(execute).toBeVisible();
  await page.clock.setFixedTime(now + 120_000);
  await execute.press("Enter");
  await expect(dialog.getByRole("alert")).toContainText("만료");
  await expect(execute).toHaveCount(0);
  await preview.press("Enter");
  await expect(dialog.locator(".library-preview pre")).toHaveText("echo 74");
  await execute.press("Enter");
  await expect(execute).toHaveCount(0);
  expect(await page.evaluate(() => {
    const history = (window.__mockDaemon!.client as MockDaemonClient).palette.recent;
    return [history.length, history[0].pattern];
  })).toEqual([76, "echo 74"]);
});
