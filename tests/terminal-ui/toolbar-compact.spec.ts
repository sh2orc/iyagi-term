import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 좁은 창(900px 이하)에서는 상단 도구 막대의 글자 단추가 줄어(+ 새 AI 작업 → + AI, + 새 터미널 · zsh → + zsh)
 * 탭 자리를 남긴다 — 640px 영어 창에서 탭 막대가 94px까지 줄어 탭이 하나도 다 보이지 않았다. 줄인 글자는
 * 화면에서만 감추므로 단추 이름(낭독)은 그대로이고, 넓은 창은 예전 그대로다.
 */

const width = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().width);

/** 화면에 그려진 글자(textContent와 달리 display:none인 줄인 글자는 빠진다). */
const shown = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => (el as HTMLElement).innerText.trim());

async function open(page: Page, size: number, language: "ko" | "en"): Promise<void> {
  await page.setViewportSize({ width: size, height: 600 });
  await prepare(page);
  if (language === "en") await page.evaluate(`import("/src/i18n/index.ts").then((m) => m.useI18nStore.setState({ language: "en" }))`);
}

const shellButton = ".shell-picker > button.primary:not(.shell-picker-toggle)";

test("좁은 영어 창: 글자 단추가 줄어 탭이 보이고, 이름과 동작은 그대로다", async ({ page }) => {
  await open(page, 640, "en");
  for (let i = 0; i < 2; i += 1) await page.getByTestId("new-tab-button").click();
  await expect(page.getByRole("tab")).toHaveCount(3);

  const mission = page.getByRole("button", { name: "+ New AI mission", exact: true });
  await expect(mission).toBeVisible();
  expect(await width(page, ".new-mission-button")).toBeLessThan(60);
  await expect(page.locator(".new-mission-button .toolbar-label-short")).toBeVisible();
  expect(await width(page, ".new-mission-button .toolbar-label-full")).toBeLessThanOrEqual(1);
  await expect(page.locator(shellButton)).toHaveAccessibleName("New terminal (zsh)");
  expect(await width(page, shellButton)).toBeLessThan(70);
  // 예전에는 탭 막대가 94px이라 탭이 하나도 다 보이지 않았다 — 이제 둘 이상이 다 보인다(글꼴에 따라 셋).
  expect(await width(page, "nav.tab-bar")).toBeGreaterThan(240);
  // 막 연 탭으로 막대가 부드럽게 말리는 중일 수 있다 — 멈출 때까지 다시 잰다.
  const wholeTabs = () => page.evaluate(() => {
    const bar = document.querySelector("nav.tab-bar")!.getBoundingClientRect();
    return Array.from(document.querySelectorAll('[role="tab"]'))
      .map((tab) => tab.getBoundingClientRect())
      .filter((r) => r.left >= bar.left - 0.5 && r.right <= bar.right + 0.5).length;
  });
  await expect.poll(wholeTabs).toBeGreaterThanOrEqual(2);

  // 줄인 단추도 예전과 같은 일을 한다.
  const panes = page.locator(".terminal-pane");
  const before = await panes.count();
  await page.locator(shellButton).click();
  await expect(panes).toHaveCount(before + 1);
  await mission.click();
  await expect(page.getByTestId("mission-create")).toBeVisible();
});

test("넓은 창은 예전 그대로 전체 글자를 보인다", async ({ page }) => {
  await open(page, 1280, "ko");
  const mission = page.getByRole("button", { name: "+ 새 AI 작업", exact: true });
  await expect(mission).toBeVisible();
  expect(await shown(page, ".new-mission-button")).toBe("+ 새 AI 작업");
  expect(await shown(page, shellButton)).toBe("+ 새 터미널 · zsh");
  await expect(page.locator(shellButton)).toHaveAccessibleName("새 터미널(zsh)");
  expect(await width(page, ".new-mission-button")).toBeGreaterThan(70);
});
