import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("뒤로·앞으로 이동하면 설정 그룹과 이전 터미널 탭을 순서대로 복원한다", async ({ page }) => {
  await prepare(page);
  const tabs = page.getByRole("tab");
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await tabs.first().click();
  await expect(live).toBeVisible();

  await page.getByRole("button", { name: "설정", exact: true }).click();
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  const panel = page.locator(".settings-panel:not([hidden])");
  await expect(selected).toHaveText("일반");
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(panel).toHaveAccessibleName("터미널");

  await page.goBack();
  await expect(selected).toHaveText("일반");
  await expect(panel).toHaveAccessibleName("일반");
  await page.goBack();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeVisible();
  await page.goBack();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeHidden();

  await page.goForward();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(live).toBeVisible();
  await page.goForward();
  await expect(selected).toHaveText("일반");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(panel).toHaveAccessibleName("터미널");
});

test("다른 URL에서 뒤로 돌아오면 마지막 설정 그룹을 복원하고 앞으로 갈 주소를 유지한다", async ({ page }) => {
  await prepare(page);
  const first = page.url();
  const second = new URL("/index.html?preview=2#workbench", first).href;
  const panel = page.locator(".settings-panel:not([hidden])");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(panel).toHaveAccessibleName("터미널");
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe("terminal");

  await page.goto(second);
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(first);
  await expect(panel).toHaveAccessibleName("터미널");
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "settings", settingsGroup: "terminal" });

  await page.goBack();
  await expect(panel).toHaveAccessibleName("일반");
  await page.goForward();
  await expect(panel).toHaveAccessibleName("터미널");
  await page.goForward();
  await expect(page).toHaveURL(second);
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  await expect(panel).toBeHidden();
});

test("같은 문서의 해시 주소로 직접 이동한 뒤 새로고침해도 선택한 설정 그룹을 유지한다", async ({ page }) => {
  await prepare(page);
  await page.goto("/index.html?preview=2#workbench");
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  const panel = page.locator(".settings-panel:not([hidden])");
  await expect(panel).toHaveAccessibleName("터미널");
  const previous = page.url();
  const url = new URL("#settings-title", previous).href;
  await page.goto(url);
  await expect(panel).toHaveAccessibleName("터미널");
  await expect.poll(() => page.evaluate(() => history.state?.iyagiWorkbench?.settingsGroup)).toBe("terminal");
  await page.reload();
  await expect(page).toHaveURL(url);
  await expect(panel).toHaveAccessibleName("터미널");
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "settings", settingsGroup: "terminal" });
  await page.goBack();
  await expect(page).toHaveURL(previous);
  await expect(panel).toHaveAccessibleName("터미널");
  await page.goForward();
  await expect(page).toHaveURL(url);
  await expect(panel).toHaveAccessibleName("터미널");
});

test("설정 검색 미리보기는 건너뛰고 직접 고른 결과만 복원한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.getByRole("combobox", { name: "설정 검색" });
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  await expect(selected).toHaveText("일반");
  const before = await page.evaluate(() => history.length);
  await search.fill("missionGuide");
  await expect(selected).toHaveText("AI 작업");
  await search.fill("fontFamily");
  await expect(selected).toHaveText("터미널");
  expect(await page.evaluate(() => history.length)).toBe(before);
  await search.press("Enter");
  await expect(page.locator('[data-setting-id="fontFamily"] input')).toBeFocused();

  await page.goBack();
  await expect(selected).toHaveText("일반");
  await expect(search).toHaveValue("");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(page.locator('[data-setting-id="fontFamily"] input')).toBeVisible();
});

test("뒤로 간 뒤 설정 미리보기를 지우면 기록된 그룹으로 돌아가고 앞으로 가기를 유지한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const selected = page.locator('.settings-nav [aria-current="page"] > span');
  const panel = page.locator(".settings-panel:not([hidden])");
  const search = page.getByRole("combobox", { name: "설정 검색" });
  await page.locator(".settings-nav").getByText("터미널", { exact: true }).click();
  await expect(selected).toHaveText("터미널");
  await page.goBack();
  await expect(selected).toHaveText("일반");
  await search.fill("missionGuide");
  await expect(selected).toHaveText("AI 작업");
  await search.clear();
  expect(await page.evaluate(() => history.state.iyagiWorkbench.settingsGroup)).toBe("general");
  await expect(selected).toHaveText("일반");
  await expect(panel).toHaveAccessibleName("일반");
  await page.goForward();
  await expect(selected).toHaveText("터미널");
  await expect(panel).toHaveAccessibleName("터미널");
});

test("같은 그룹은 중복 기록하지 않고 뒤로 간 뒤 새로 연 화면으로 앞으로 간다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const url = page.url();
  await page.getByRole("button", { name: "설정", exact: true }).click();
  await page.locator(".settings-nav").getByText("일반", { exact: true }).click();
  await page.goBack();
  await expect(live).toBeVisible();
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-page")).toBeVisible();
  await page.goBack();
  await expect(live).toBeVisible();
  await page.goForward();
  await expect(page.locator(".automation-page")).toBeVisible();
  expect(page.url()).toBe(url);
});

test("분할한 탭의 입력 초점을 복원하고 닫은 탭을 다시 만들지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.locator(".terminal-view").click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  const right = page.locator(".terminal-pane").nth(1);
  await expect(right.locator(".xterm-helper-textarea")).toBeFocused();
  const url = page.url();
  const selected = {
    activeTabId: await page.getByRole("tab", { selected: true }).getAttribute("data-tab-id"),
    focusedLeafId: await right.getAttribute("data-leaf-id"),
  };
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.locator(".layout-editor-button").click();
  await expect(page.locator(".layout-editor-page")).toBeVisible();

  await page.goBack();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.goBack();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(right.locator(".xterm-helper-textarea")).toBeFocused();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "terminal", ...selected });
  await tabs.nth(1).click({ button: "middle" });
  await expect(tabs).toHaveCount(1);

  await page.goForward();
  await expect(tabs).toHaveCount(1);
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(right).toHaveClass(/focused/);
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "terminal", ...selected });
  await page.goForward();
  await expect(page.locator(".layout-editor-page")).toBeVisible();
  await expect(page).toHaveURL(url);
  expect(await page.evaluate(() => history.state.iyagiWorkbench)).toMatchObject({ page: "layout", ...selected });
});
