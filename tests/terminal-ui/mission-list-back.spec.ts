import { expect, test } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

test("본문으로 건너뛰기는 선택한 AI 작업 상세의 이름 있는 본문으로 매번 진입한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await seedAndOpen(page, { agents: 2 });
  const row = page.getByTestId("team-row").last();
  const title = await row.locator(".mission-task-title").innerText();
  await row.press("Enter");
  const main = page.getByRole("main", { name: title, exact: true });
  await expect(main).toBeVisible();
  const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
  const url = page.url();
  for (let i = 0; i < 2; i++) {
    await skip.press("Enter");
    await expect(main).toBeFocused({ timeout: 1500 });
    await expect(page).toHaveURL(url);
  }
});

test("화면을 바꾼 뒤 본문으로 건너뛰면 선택한 화면 이름이 초점과 함께 전달된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await seedAndOpen(page, { agents: 2 });
  const skip = page.getByRole("link", { name: "본문으로 건너뛰기" });
  const main = page.getByRole("main");
  const url = page.url();
  for (const [pane, name] of [["board", "팀 관제"], ["lead", "Lead 대화"], ["result", "결과"]]) {
    const toggle = page.getByTestId("toggle-" + pane);
    await toggle.press("Enter");
    await expect(toggle).toHaveAttribute("aria-pressed", "true");
    await skip.press("Enter");
    await expect(main).toBeFocused({ timeout: 1500 });
    await expect(main).toHaveAccessibleName(name);
    await expect(page).toHaveURL(url);
  }
});

test("검색하지 않고 미션 상세를 열어도 뒤로 가면 목록을 키보드로 다시 탐색할 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    await window.__mockDaemon!.seedMission({ title: "결제 검토" });
    await window.__mockDaemon!.seedMission({ title: "배포 검토" });
  });
  await page.getByTestId("mission-list-button").press("Enter");
  const list = page.getByTestId("mission-list");
  const search = list.getByRole("searchbox");
  const cards = list.locator(".mission-list-open");
  await expect(search).toBeFocused();
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("ArrowDown");
  await expect(cards.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(cards.last()).toBeFocused();
  const title = await cards.last().locator(".mission-list-title").innerText();
  await page.keyboard.press("Enter");
  const heading = page.getByTestId("mission-page").getByRole("heading", { name: title });
  await expect(heading).toBeVisible();
  await page.goBack();
  await expect(list).toBeVisible();
  // 방금 본 작업의 카드에서 탐색을 이어 간다.
  await expect(cards.last()).toBeFocused();
  await expect(search).toHaveValue("");
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("ArrowUp");
  await expect(cards.first()).toBeFocused();
  await page.goForward();
  await expect(list).toBeHidden();
  await expect(heading).toBeVisible();
});
