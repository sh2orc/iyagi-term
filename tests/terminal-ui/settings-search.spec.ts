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

test("설정 검색을 지우면 검색창에 초점을 유지하고 목록 아래쪽의 원래 그룹을 다시 보여 준다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  const group = nav.getByRole("button", { name: /^호환성/ });
  await group.press("Enter");
  await expect(group).toHaveAttribute("aria-current", "page");
  const search = nav.getByRole("combobox");
  await search.fill("없는설정987");
  await expect(group).toHaveCount(0);
  await search.fill("");
  await expect(search).toBeFocused();
  await expect(group).toHaveAttribute("aria-current", "page");
  await expect(group).toBeInViewport({ ratio: 1, timeout: 1500 });
  await expect(search).toBeInViewport({ ratio: 1 });
});

test("설정 그룹 하나만 일치할 때 검색창에서 Enter로 선택을 확정한다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  const search = nav.getByRole("combobox");
  const group = nav.getByRole("button", { name: /^호환성/ });
  await search.fill("호환성");
  await expect(nav.getByRole("option")).toHaveCount(0);
  await expect(group).toHaveAttribute("aria-current", "page");
  await search.press("Enter");
  await expect(group).toBeFocused();
  await search.fill("");
  await expect(group).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("heading", { name: "호환성", exact: true })).toBeVisible();
});

test("긴 설정 검색 결과를 탐색한 뒤 검색어를 고치고 빈 결과에서 초기화한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const nav = page.locator(".settings-nav");
  const search = nav.getByRole("combobox");
  const status = nav.getByRole("status");
  await expect(status).toBeEmpty();
  const group = nav.locator('[aria-current="page"]');
  const original = await group.innerText();
  await search.fill("a");
  const options = nav.getByRole("option");
  expect(await options.count()).toBeGreaterThan(5);
  await expect(status).toHaveText(`검색 결과 ${await options.count()}개`);
  // 화살표를 누르기 전에도 Enter로 열릴 항목이 고정 검색창 아래에 보여야 한다.
  const first = options.first();
  await expect(first).toBeInViewport({ ratio: 1 });
  await expect(search).toHaveAttribute("aria-activedescendant", await first.getAttribute("id") ?? "");
  await expect(search).toBeFocused();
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
  await expect(status).toBeEmpty();
  await expect(group).toHaveText(original, { useInnerText: true });
  await expect(group).toBeInViewport({ ratio: 1 });
});

test("CPU 한도 오류를 키보드로 돌아와 확인하고 수정하면 오류 연결이 사라진다", async ({ page }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.locator(".settings-search");
  await search.fill("resourceCpuLimit");
  await search.press("Enter");
  const row = page.locator('[data-setting-id="resourceCpuLimit"]');
  const cpu = row.getByRole("spinbutton");
  await expect(cpu).toBeFocused();
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("0");
  await page.keyboard.press("Tab");
  const error = "CPU 한도는 1–1024 사이의 정수(코어)여야 합니다.";
  await expect(row.getByRole("alert")).toHaveText(error);
  await expect(cpu).not.toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(cpu).toBeFocused();
  await expect(cpu).toHaveAccessibleDescription(error);
  await expect(cpu).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.press("ControlOrMeta+a");
  await page.keyboard.type("3");
  await page.keyboard.press("Enter");
  await expect(row.getByRole("alert")).toHaveCount(0);
  await expect(cpu).toHaveAccessibleDescription("");
  await expect(cpu).not.toHaveAttribute("aria-invalid", "true");
  await expect(cpu).toHaveValue("3");
  await expect(cpu).toBeFocused();
});

test("사용자 셸 추가 오류를 해당 입력란에서 확인하고 키보드로 수정한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.getByRole("button", { name: "설정", exact: true }).click();
  const search = page.locator(".settings-search");
  await search.fill("customShell");
  await search.press("Enter");
  const panel = page.locator(".custom-shells");
  const fields = panel.getByRole("textbox");
  const add = panel.getByRole("button", { name: "추가", exact: true });
  const alert = panel.getByRole("alert");
  const submit = async (tabs: number) => {
    for (let i = 0; i < tabs; i++) await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await expect(add).toBeFocused();
    await page.keyboard.press("Enter");
  };
  await expect(fields.first()).toBeFocused();
  await submit(3);
  const required = "이름과 실행 파일 경로가 필요합니다.";
  await expect(alert).toHaveText(required);
  await expect(fields.first()).toBeFocused();
  for (const field of [fields.first(), fields.nth(1)]) {
    await expect(field).toHaveAttribute("aria-invalid", "true");
    await expect(field).toHaveAccessibleDescription(required);
  }
  await page.keyboard.type("Dev");
  await page.keyboard.press("Tab");
  await page.keyboard.type("pwsh");
  await expect(alert).toHaveCount(0);
  await page.keyboard.press("Tab");
  await page.keyboard.type('"test');
  await submit(1);
  await expect(fields.last()).toBeFocused();
  await expect(fields.last()).toHaveAccessibleDescription(/따옴표의 짝을 확인하세요/);
  await page.keyboard.press("End");
  await page.keyboard.type("2");
  await expect(fields.last()).toHaveAttribute("aria-invalid", "true");
  await page.keyboard.type('"');
  await expect(alert).toHaveCount(0);
  await submit(1);
  await expect(alert).toHaveCount(0);
  await expect(panel.locator(".custom-shell-list")).toContainText("Dev");
  for (let i = 0; i < 3; i++) await page.keyboard.press("Shift+Tab");
  await page.keyboard.type("Dev");
  await page.keyboard.press("Tab");
  await page.keyboard.type("pwsh");
  await submit(2);
  await expect(fields.first()).toBeFocused();
  await expect(fields.first()).toHaveAccessibleDescription("같은 이름의 셸이 이미 있습니다.");
  await page.keyboard.press("End");
  await page.keyboard.type("2");
  await expect(alert).toHaveCount(0);
  await expect(fields.first()).not.toHaveAttribute("aria-invalid", "true");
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
  const original = await remove.boundingBox();
  await remove.click();
  // 같은 자리를 다시 눌러도 삭제 확인이 되지 않아야 한다.
  expect(await row.getByRole("button", { name: "셸 삭제 확인 · " + name }).evaluate((el, rect) =>
    el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)), original!)).toBe(false);
  await row.getByRole("button", { name: "취소", exact: true }).click();
  await expect(row).toBeVisible();
  await remove.click();
  const confirm = row.getByRole("button", { name: "셸 삭제 확인 · " + name });
  expect(await row.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await confirm.click();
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

  await search.fill("e");
  await expect(options.first()).toBeInViewport({ ratio: 1 });
  const searchBottom = await search.evaluate(el => el.getBoundingClientRect().bottom);
  expect(await options.first().evaluate(el => el.getBoundingClientRect().top)).toBeGreaterThanOrEqual(searchBottom);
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
