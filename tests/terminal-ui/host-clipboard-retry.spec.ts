import { expect, test } from "@playwright/test";

test("초대 붙여넣기에 사용한 Enter를 계속 눌러도 초대 코드가 지워지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  const invite = "IYAGI1/" + "AB".repeat(32) + "/100.64.4.5:47391/ABCDEF23/" + (Date.now() + 300_000);
  await page.addInitScript(text => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    Object.defineProperty(navigator, "clipboard", { value: { readText: async () => text } });
  }, invite);
  await page.goto("/");
  await page.locator(".mobile-home > button").press("Enter");
  const card = page.locator(".host-join");
  const input = card.getByLabel("초대 코드", { exact: true });
  await card.getByRole("button", { name: "붙여넣기" }).focus();
  await page.keyboard.down("Enter");
  await expect(card.locator(".host-preview")).toContainText("100.64.4.5:47391");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(input).toHaveValue(invite, { timeout: 1000 });
  await expect(card.getByRole("button", { name: "이 호스트에 연결" })).toBeEnabled();
  await card.getByRole("button", { name: "지우기" }).press("Enter");
  await expect(input).toHaveValue("");
  await expect(input).toBeFocused();
});

test("모바일 초대 붙여넣기 권한 거부 후 키보드로 재시도하고 수동 입력을 보존한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  const mock = await page.evaluateHandle(() => {
    const invite = "IYAGI1/" + "AB".repeat(32) + "/100.64.4.5:47391/ABCDEF23/" + (Date.now() + 300_000);
    let calls = 0;
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    Object.defineProperty(navigator, "clipboard", { value: {
      readText: async () => {
        if (++calls === 1) {
          await pending;
          throw new DOMException("Denied", "NotAllowedError");
        }
        return invite;
      },
    } });
    return { release, invite, calls: () => calls };
  });
  await page.locator(".mobile-home > button").press("Enter");
  const card = page.locator(".host-join");
  await card.locator("summary").last().press("Enter");
  const address = card.getByPlaceholder("100.x.y.z:47391");
  await address.focus();
  await page.keyboard.type("100.64.1.2:47391");
  const input = card.locator(".host-invite-field input");
  await input.focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const paste = card.getByRole("button", { name: "붙여넣기" });
  await expect(paste).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.getByRole("status")).toBeVisible();
  await expect(paste).toBeDisabled();
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await page.keyboard.press("Enter");
  await mock.evaluate(m => m.release());
  await expect(card.getByRole("alert")).toContainText("클립보드를 읽지 못했습니다");
  await expect(address).toHaveValue("100.64.1.2:47391");
  await expect(input).toHaveValue("");
  expect(await mock.evaluate(m => m.calls())).toBe(1);
  await expect(paste).toBeFocused();
  await page.keyboard.press("Space");
  await expect(card.locator(".host-preview")).toContainText("100.64.4.5:47391");
  await expect(input).toHaveValue(await mock.evaluate(m => m.invite));
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(address).toHaveValue("100.64.1.2:47391");
  expect(await mock.evaluate(m => m.calls())).toBe(2);
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(card.getByRole("button", { name: "이 호스트에 연결" })).toBeFocused();
});
