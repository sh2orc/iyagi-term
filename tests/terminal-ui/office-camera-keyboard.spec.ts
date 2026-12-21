import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

// AI 오피스의 카메라(배율 단추와 스크롤되는 좌석 화면)를 키보드만으로 쓸 수 있는지 본다.
// macOS WebKit의 기본 Tab은 tabindex 없는 단추를 지나치지만, 오피스 대화상자는 Tab을 직접 순환해
// (src/app/Modals.tsx의 cycleAll, src/app/dialogFocus.ts) 카메라 단추에도 닿아야 한다.

/** 초점이 `target`에 올 때까지 `key`를 누른다. 대화상자 안에서 한 바퀴를 넘기면 실패한다. */
async function pressUntilFocused(page: Page, key: string, target: Locator) {
  for (let press = 0; press < 40; press++) {
    if (await target.evaluate(element => element === document.activeElement)) return;
    await page.keyboard.press(key);
  }
  await expect(target).toBeFocused();
}

test("AI 오피스 카메라: 배율 단추에 Tab으로 닿고, 확대한 채 키보드로 좌석을 옮겨도 초점과 좌석이 보인다", async ({ page }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await prepare(page);
  await seedAndOpen(page, { agents: 30 });
  await page.locator(".top-actions").getByRole("button", { name: "AI 오피스", exact: true }).press("Enter");
  const office = page.getByRole("dialog", { name: "AI 오피스" });
  const desks = office.locator(".office-desk");
  const selected = office.locator('.office-desk[aria-pressed="true"]');
  const zoomIn = office.getByRole("button", { name: "확대", exact: true });
  const zoomOut = office.getByRole("button", { name: "축소", exact: true });
  const reset = office.getByRole("button", { name: /^기본 배율로 복원/ });
  const expectSeen = async () => {
    await expect(selected).toBeFocused();
    await expect(selected).toBeInViewport({ ratio: 0.99 });
  };
  await expect(desks).toHaveCount(30);
  await office.getByRole("button", { name: /선택 좌석 찾기/ }).press("Enter");
  await expect(selected).toBeFocused();

  // 좌석에서 plain Tab으로 확대 단추에 닿아 Enter로 최대 배율까지 키운다.
  await pressUntilFocused(page, "Tab", zoomIn);
  for (const zoom of ["120%", "140%", "160%"]) {
    await page.keyboard.press("Enter");
    await expect(reset).toHaveText(zoom);
  }
  await expect(zoomIn).toHaveAttribute("aria-disabled", "true");

  // 최대 배율에서 Shift+Tab으로 좌석에 돌아와 화살표·Home·End로 옮겨도 선택 좌석이 초점과 함께 보인다.
  await pressUntilFocused(page, "Shift+Tab", selected);
  await expectSeen();
  for (const key of ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight",
    "ArrowDown", "ArrowDown", "ArrowLeft", "ArrowUp"]) {
    await page.keyboard.press(key);
    await expectSeen();
  }
  await page.keyboard.press("End");
  await expect(desks.last()).toHaveAttribute("aria-pressed", "true");
  await expectSeen();
  await page.keyboard.press("Home");
  await expect(desks.first()).toHaveAttribute("aria-pressed", "true");
  await expectSeen();

  // 스크롤로 선택 좌석을 화면 밖에 두어도 다음 화살표가 새 좌석을 보이는 곳으로 데려온다.
  const viewport = office.locator(".office-viewport");
  await viewport.evaluate(element => { element.scrollLeft = element.scrollWidth; element.scrollTop = element.scrollHeight; });
  await expect(selected).not.toBeInViewport();
  await page.keyboard.press("ArrowRight");
  await expect(desks.nth(1)).toHaveAttribute("aria-pressed", "true");
  await expectSeen();

  // 다시 숨긴 뒤 배율 복원을 Enter로 누르면 100%로 돌아와 선택 좌석을 가운데로 가져온다.
  await viewport.evaluate(element => { element.scrollLeft = 0; element.scrollTop = element.scrollHeight; });
  await expect(selected).not.toBeInViewport();
  await pressUntilFocused(page, "Tab", reset);
  await page.keyboard.press("Enter");
  await expect(reset).toHaveText("100%");
  await expect(selected).toBeInViewport({ ratio: 0.99 });

  // 축소는 Space로도 눌리고, 최소 배율에서 단추가 비활성으로 표시된다.
  await page.keyboard.press("Shift+Tab");
  await expect(zoomOut).toBeFocused();
  await page.keyboard.press("Space");
  await expect(reset).toHaveText("80%");
  await expect(zoomOut).toHaveAttribute("aria-disabled", "true");
  await expect(selected).toBeInViewport({ ratio: 0.99 });
});
