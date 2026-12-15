import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("기본값 복원 확인을 열면 취소에 초점을 두고 복원 범위를 안내하며 닫으면 원래 단추로 돌아간다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const footer = page.locator(".settings-nav-footer");
  // 복원을 실행하면 앱 언어도 시스템 기본값으로 돌아간다.
  const open = footer.getByRole("button", { name: /^(기본값으로 되돌리기|Reset to defaults)$/ });
  const cancel = footer.getByRole("button", { name: "취소" });
  const reset = footer.getByRole("button", { name: "되돌리기", exact: true });
  for (const action of [cancel, reset]) {
    await open.press("Enter");
    await expect(cancel).toBeFocused();
    await expect(action).toHaveAccessibleDescription(/실행 프로필과 추가한 셸/);
    await action.press("Enter");
    await expect(open).toBeFocused();
  }
});

test("긴 설정 검색 결과를 탐색한 뒤 검색어를 고치고 빈 결과에서 초기화한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  const search = nav.getByRole("combobox");
  const group = nav.locator('[aria-current="page"]');
  const original = await group.innerText();
  await search.fill("a");
  const options = nav.getByRole("option");
  expect(await options.count()).toBeGreaterThan(5);
  for (const key of ["ArrowDown", "ArrowUp"]) {
    await page.keyboard.press(key);
    const selected = nav.locator('[role="option"][aria-selected="true"]');
    await expect(selected).toBeInViewport({ ratio: 1 });
    await expect(search).toBeFocused();
    await expect(search).toBeInViewport({ ratio: 1 });
    const searchBottom = await search.evaluate(el => el.getBoundingClientRect().bottom);
    expect(await selected.evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(searchBottom);
  }
  await page.keyboard.type("zzzz987654");
  await expect(nav.getByRole("status")).toHaveText("일치하는 설정이 없습니다.");
  await expect(nav.getByRole("status")).toBeInViewport({ ratio: 1 });
  await expect(search).not.toHaveAttribute("aria-activedescendant");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.press("Backspace");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();
  await expect(nav.getByRole("status")).toHaveCount(0);
  await expect(group).toHaveText(original, { useInnerText: true });
  await expect(group).toBeInViewport({ ratio: 1 });
});

test("좁은 설정 화면에서 긴 사용자 셸 이름 옆의 삭제 버튼이 가로 스크롤 없이 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.locator(".settings-search");
  await search.fill("customShell");
  await search.press("Enter");
  const form = page.locator(".custom-shell-form");
  const name = "ProductionIntegrationEnvironmentLinuxDevelopmentShellProfile2026EastRegionBuildWorker";
  await form.locator("input").first().fill(name);
  await form.locator("input").nth(1).fill("/bin/sh");
  await form.locator("button").click();
  const row = page.locator(".custom-shell-list li", { hasText: name });
  await expect(row).toBeVisible();
  await row.evaluate(el => el.scrollIntoView({ block: "center", inline: "nearest" }));
  const remove = row.getByRole("button");
  expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(page.locator(".settings-content")).toHaveJSProperty("scrollLeft", 0);
  await expect(remove).toBeInViewport({ ratio: 1 });
  await remove.click();
  await expect(row).toHaveCount(0);
});

test("keyboard users can edit a setting directly from search results", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  // 결과 목록을 화살표로 고르는 칸이라 combobox다(명령 팔레트와 같다).
  const search = page.getByRole("combobox", { name: "설정 검색" });
  await search.fill("fontFamily");
  await search.press("Enter");
  const field = page.locator('[data-setting-id="fontFamily"] input');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
  await page.keyboard.type("Menlo");
  await expect(field).toHaveValue("Menlo");

  await search.fill("missionGuide");
  await search.press("Enter");
  const guide = page.locator('details[data-setting-id="missionGuide"]');
  await expect(guide.locator(":scope > summary")).toBeFocused();
  await expect(guide).toHaveJSProperty("open", false);
  await page.keyboard.press("Enter");
  await expect(guide).toHaveJSProperty("open", true);
});

test("검색 결과가 여럿이면 화살표로 고른 결과가 보이게 표시되고 Enter로 그 설정을 연다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.getByRole("combobox", { name: "설정 검색" });
  const options = page.locator('.settings-results [role="option"]');
  const background = (index: number) => options.nth(index).locator("button").evaluate((el) => getComputedStyle(el).backgroundColor);

  // 결과가 많으면 맨 아래까지 내려가도 고른 결과가 목록 안에 보인다.
  await search.fill("a");
  const count = await options.count();
  expect(count).toBeGreaterThan(5);
  await expect(options.nth(0)).toHaveAttribute("aria-selected", "true");
  for (let i = 0; i < count - 1; i++) await search.press("ArrowDown");
  await expect(options.nth(count - 1)).toHaveAttribute("aria-selected", "true");
  await expect(options.nth(count - 1)).toBeInViewport();
  await expect(search).toBeFocused();

  await search.fill("font");
  const target = (await options.locator("button > span").allTextContents()).indexOf("글꼴 패밀리");
  expect(target).toBeGreaterThan(0);
  for (let i = 0; i < target; i++) await search.press("ArrowDown");
  await expect(options.nth(target)).toHaveAttribute("aria-selected", "true");
  expect(await background(target)).not.toBe(await background(0));
  await search.press("Enter");
  const field = page.locator('[data-setting-id="fontFamily"] input');
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport();
});
