import { expect, test, type Page } from "@playwright/test";

async function openPhoneTerminal(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  await expect(page.locator(".mobile-host-card").first()).toBeVisible();
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".mobile-host-card", { hasText: "Host A" }).locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  return editor;
}

/** Pixels of the terminal area below the last row: less than one row when it fits, negative when rows are cut off. */
const spaceBelow = (page: Page) => page.evaluate(() => {
  const bottom = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().bottom;
  return bottom(".mobile-terminal-view") - bottom(".mobile-terminal-view .xterm-screen");
});

const expectTerminalFits = (page: Page) => expect(async () => {
  const space = await spaceBelow(page);
  expect(space).toBeGreaterThanOrEqual(0);
  expect(space).toBeLessThan(30);
}).toPass({ timeout: 5000 });

// The connection of an open phone terminal can drop at any time (Wi-Fi to LTE).
test("phone: an open terminal rejoins its host by itself and accepts input again", async ({ page }) => {
  const editor = await openPhoneTerminal(page);

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", false));
  const notice = page.locator(".mobile-owner");
  await expect(notice).toContainText("호스트에 다시 연결하는 중");
  await expect(editor).toBeDisabled();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", true));
  await expect(notice).toHaveCount(0, { timeout: 20_000 });
  await expect(editor).toBeEnabled();
  await expectTerminalFits(page);
  await editor.fill("echo back");
  await page.locator(".mobile-input button.primary").click();
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("echo back\r");
});

test("phone: terminal controls expose at least 44px touch targets", async ({ page }) => {
  await openPhoneTerminal(page);
  const controls = page.locator(".mobile-terminal-header button, .mobile-aux button, .mobile-input button");
  const count = await controls.count();
  expect(count).toBeGreaterThan(10);
  for (let index = 0; index < count; index++) {
    const control = controls.nth(index);
    const bounds = await control.boundingBox();
    expect(bounds?.width, await control.textContent()).toBeGreaterThanOrEqual(44);
    expect(bounds?.height, await control.textContent()).toBeGreaterThanOrEqual(44);
  }
});

test("phone: the terminal fits the screen after a rotation", async ({ page }) => {
  await openPhoneTerminal(page);
  await expectTerminalFits(page);
  // A browser shows the phone layout only up to 600 px.
  await page.setViewportSize({ width: 600, height: 390 });
  await expectTerminalFits(page);
});

// Android's WebView shrinks and moves only the visual viewport for its keyboard; the page keeps its size.
test("phone: the terminal and the input box stay above the on-screen keyboard", async ({ page }) => {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: viewport });
  });
  const editor = await openPhoneTerminal(page);
  const keyboard = (height: number, offsetTop: number) => page.evaluate(([visible, top]) => {
    Object.assign(window.visualViewport!, { height: visible, offsetTop: top }).dispatchEvent(new Event("resize"));
  }, [height, offsetTop]);
  const edges = () => page.evaluate(() => {
    const box = document.querySelector(".mobile-terminal")!.getBoundingClientRect();
    return [box.top, box.bottom];
  });
  await editor.focus();

  await keyboard(460, 384);
  await expect.poll(edges).toEqual([384, 844]);
  await expectTerminalFits(page);
  await expect(editor).toBeFocused();

  await keyboard(844, 0);
  await expect.poll(edges).toEqual([0, 844]);
  await expectTerminalFits(page);
});
