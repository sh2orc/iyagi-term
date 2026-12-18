import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("낮은 가로 화면에서 설정 안내와 터미널 복귀 버튼이 스크롤 없이 보인다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const header = page.locator(".settings-header");
  const back = header.locator(".settings-return");
  await expect(header.locator("h1")).toBeFocused();
  for (const width of [480, 568]) {
    await page.setViewportSize({ width, height: 320 });
    await expect(back).toBeInViewport({ ratio: 0.99, timeout: 1500 });
    await expect(header.locator("p")).toBeInViewport({ ratio: 0.99 });
    expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await back.click();
  await expect(header).toBeHidden();
});

test("초기화 확인에서 설정 그룹으로 이동해도 첫 Esc는 초기화만 취소한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const nav = page.getByRole("navigation", { name: "설정 그룹" });
  const reset = nav.locator(".settings-reset-all");
  await reset.press("Enter");
  await expect(nav.getByRole("button", { name: "취소", exact: true })).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Shift+Alt+Tab" : "Shift+Tab");
  const group = nav.locator(":scope > button").last();
  await expect(group).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(reset).toBeVisible();
  await expect(group).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(nav).toBeHidden();
});

test("설정 사이드바에서 Enter를 길게 눌러도 초기화 확인의 취소 버튼에 초점이 유지된다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const nav = page.getByRole("navigation", { name: "설정 그룹" });
  const reset = nav.locator(".settings-reset-all");
  const cancel = nav.getByRole("button", { name: "취소", exact: true });
  await reset.focus();
  await page.keyboard.down("Enter");
  await expect(cancel).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(cancel).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(reset).toBeFocused();
  await page.keyboard.press("Space");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(reset).toBeFocused();
});

for (const viewport of [{ width: 320, height: 667 }, { width: 1280, height: 800 }]) {
  test(`${viewport.width}px 설정 본문을 양방향으로 탐색해도 초점 링이 잘리지 않는다`, async ({ page, browserName }) => {
    await prepare(page);
    await page.getByRole("button", { name: "설정", exact: true }).click();
    const nav = page.locator(".settings-nav");
    await expect(nav).toBeVisible();
    await page.setViewportSize(viewport);
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    for (const group of [/^터미널/, /^호환성/]) {
      await nav.getByRole("button", { name: group }).press("Enter");
      const panel = page.locator(".settings-panel:visible");
      // WebKit의 기본 색상 선택기는 Alt+Tab 순서에도 들지 않아 직접 초점을 주고 링을 확인한다.
      const input = browserName === "webkit" ? 'input:not([type="color"])' : "input";
      const fields = await panel.locator(`${input}:enabled:visible, select:enabled:visible, button:enabled:visible`).all();
      const colors = browserName === "webkit" ? await panel.locator('input[type="color"]:enabled:visible').all() : [];
      expect(fields.length).toBeGreaterThan(0);
      const reset = nav.locator(".settings-reset-all");
      await reset.focus();
      for (const [key, targets] of [[tab, fields], [`Shift+${tab}`, fields.slice(0, -1).reverse()], ["", colors]] as const) {
        for (const target of targets) {
          if (key) await page.keyboard.press(key);
          else await target.focus();
          await expect(target).toBeFocused();
          const gap = await target.evaluate(el => {
            const style = getComputedStyle(el);
            if (!el.matches(":focus-visible") || style.outlineStyle === "none") return -Infinity;
            const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            const rect = el.getBoundingClientRect();
            const content = el.closest(".settings-content")!.getBoundingClientRect();
            const frame = el.closest(".compat-matrix")?.getBoundingClientRect() ?? content;
            return Math.min(rect.top - content.top, content.bottom - rect.bottom,
              rect.left - frame.left, frame.right - rect.right) - ring;
          });
          expect.soft(gap, key + " " + target).toBeGreaterThanOrEqual(-0.5);
        }
        if (key === `Shift+${tab}`) {
          await page.keyboard.press(key);
          await expect(reset).toBeFocused();
        }
      }
    }
  });
}

test("320px 설정에서 Tab과 Shift+Tab으로 이동해도 그룹 초점 링이 검색창과 스크롤 경계에 잘리지 않는다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  await expect(nav).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await nav.getByRole("combobox").focus();
  const groups = nav.locator(":scope > button");
  const count = await groups.count();
  expect(count).toBeGreaterThan(2);
  for (const key of ["Tab", "Shift+Tab"]) {
    for (let i = 0; i < count; i++) {
      await page.keyboard.press(key);
      const group = groups.nth(key === "Tab" ? i : count - 1 - i);
      await expect(group).toBeFocused();
      const gaps = await group.evaluate(button => {
        const nav = button.closest("nav")!;
        const search = nav.querySelector("input")!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        const ring = parseFloat(style.outlineOffset) + parseFloat(style.outlineWidth);
        return {
          visible: button.matches(":focus-visible") && style.outlineStyle !== "none",
          top: rect.top - search.bottom - ring,
          bottom: nav.getBoundingClientRect().bottom - parseFloat(getComputedStyle(nav).borderBottomWidth) - rect.bottom - ring,
        };
      });
      expect(gaps.visible).toBe(true);
      expect.soft(Math.min(gaps.top, gaps.bottom), key + " " + i).toBeGreaterThanOrEqual(-0.5);
    }
    if (key === "Tab") await page.keyboard.press("Tab");
  }
});

test("미션 탭에서 키보드로 설정을 열고 Escape로 돌아오면 설정 버튼에 초점이 보인다", async ({ page }) => {
  await prepare(page);
  await seedAndOpen(page, { agents: 1 });
  const settings = page.locator(".top-actions").getByRole("button", { name: "설정", exact: true });
  await settings.press("Enter");
  await expect(page.getByRole("heading", { name: "설정", exact: true })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mission-page")).toBeVisible();
  await expect(settings).toBeFocused({ timeout: 2000 });
  await expect(settings).toBeInViewport({ ratio: 1 });
  expect(await settings.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none")).toBe(true);
});

test("설정 검색에서 Tab으로 그룹을 선택하고 Shift+Tab으로 터미널에 돌아간다", async ({ page }) => {
  await prepare(page);
  const terminal = page.locator(".pane-body[data-phase=live]").getByRole("textbox", { name: "터미널 입력", exact: true });
  await expect(terminal).toBeFocused();
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  // 팔레트에서 설정으로 진입한다. locator.press는 도달할 수 없는 단추에도 초점을 주므로 쓰지 않는다.
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  await expect(page.locator(".palette-input")).toBeFocused();
  await page.keyboard.insertText("관리 실행");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("region", { name: "관리 실행" })).toBeVisible();
  const nav = page.getByRole("navigation", { name: "설정 그룹" });
  const search = nav.getByRole("combobox", { name: "설정 검색", exact: true });
  const general = nav.getByRole("button", { name: /^일반 / });
  const back = page.getByRole("button", { name: "터미널로 이동", exact: true });
  await expect(page.getByRole("heading", { name: "설정", exact: true })).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(back).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(search).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(general).toBeFocused();
  await page.keyboard.press("Tab");
  const group = nav.getByRole("button", { name: /^터미널 / });
  await expect(group).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(group).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("region", { name: "터미널", exact: true })).toBeFocused();
  for (const target of [group, general, search, back]) {
    await page.keyboard.press("Shift+Tab");
    await expect(target).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(nav).toHaveCount(0);
  await expect(terminal).toBeFocused();
});
