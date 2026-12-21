import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("Enter를 길게 눌러도 구독 사용량 창이 유지되고 Esc로 닫으면 초점이 돌아온다", async ({ page }) => {
  await prepare(page);
  await page.addLocatorHandler(page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" }),
    async shell => { await shell.getByRole("button", { name: "취소" }).click(); }, { times: 1 });
  const trigger = page.getByRole("button", { name: /AI 잔여량/ });
  await trigger.click({ trial: true });
  await trigger.focus();
  const dialog = page.getByRole("dialog", { name: "AI 구독 사용량" });
  await page.keyboard.down("Enter");
  await expect(dialog).toBeVisible();
  await expect(trigger).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "확인" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(trigger).toBeFocused();
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await page.keyboard.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
});

test("명령 팔레트를 닫은 Escape를 누르고 있어도 구독 사용량 창과 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const trigger = page.getByRole("button", { name: /AI 잔여량/ });
  await trigger.press("Enter");
  const usage = page.getByRole("dialog", { name: "AI 구독 사용량" });
  const confirm = usage.getByRole("button", { name: "확인" });
  await page.keyboard.press("Tab");
  await expect(confirm).toBeFocused();
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  const palette = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(palette).toBeVisible();
  await page.keyboard.down("Escape");
  await expect(palette).toHaveCount(0);
  await expect(confirm).toBeFocused();
  await page.keyboard.down("Escape");
  await page.keyboard.up("Escape");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(usage).toHaveCount(0);
  await expect(trigger).toBeFocused();
});
