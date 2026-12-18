import { chromium, expect, test, webkit } from "@playwright/test";
import { harnessAddMessage, prepare, seedAndOpen } from "./helpers";

for (const browserName of ["chromium", "webkit"] as const) {
  test.describe(browserName, () => {
    test("키보드로 메시지 본문만 복사하고 권한 거절 후 직접 복사하거나 재시도한다", async ({ baseURL }) => {
      const browser = await (browserName === "webkit" ? webkit : chromium).launch();
      try {
        const page = await browser.newPage({ baseURL });
        await prepare(page);
        const mission = await seedAndOpen(page);
        const text = "  첫 줄 😀\n두 번째 줄  ";
        const id = await harnessAddMessage(page, mission, { role: "agent", text });
        await page.getByTestId("toggle-lead").click();
        const message = page.locator(`[id="mission-message-${id}"]`);
        await expect(message.locator(".mission-msg-body")).toHaveText(text);
        const writes: string[] = [];
        await page.exposeFunction("recordCopy", (body: string) => writes.push(body));
        await page.evaluate(() => {
          let denied = true;
          Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
            async writeText(body: string) {
              await (window as unknown as { recordCopy(text: string): Promise<void> }).recordCopy(body);
              if (denied) {
                denied = false;
                throw new DOMException("Denied", "NotAllowedError");
              }
            },
          } });
        });
        await message.focus();
        const option = browserName === "webkit" && process.platform === "darwin" ? "Alt+" : "";
        await page.keyboard.press(option + "Tab");
        const copy = message.getByRole("button", { name: /메시지 복사/ });
        await expect(copy).toBeFocused({ timeout: 2000 });
        await page.keyboard.press("Enter");
        const status = message.getByRole("status");
        await expect(status).toContainText("직접");
        const manual = message.getByRole("textbox");
        await expect(manual).toHaveValue(text);
        await page.keyboard.press("Tab");
        await expect(manual).toBeFocused();
        await expect.poll(() => manual.evaluate((el: HTMLTextAreaElement) =>
          el.value.slice(el.selectionStart, el.selectionEnd))).toBe(text);
        await page.keyboard.press(option + "Shift+Tab");
        await expect(copy).toBeFocused();
        await page.keyboard.press("Space");
        await expect(status).toContainText("복사했습니다");
        await expect(manual).toHaveCount(0);
        await expect(copy).toBeFocused();
        expect(writes).toEqual([text, text]);
      } finally {
        await browser.close();
      }
    });
  });
}
