import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";

/**
 * 배치 편집의 보드는 칸 너비가 같아, 그룹을 지우면 옆 그룹의 ×가 바로 그 자리로 온다. 그래서 ×를 두 번
 * 누르거나 두드리면 둘째 누름이 옆 그룹까지 지웠다(터미널이 든 그룹이면 그 터미널들도 배치에서 빠진다).
 * 같은 누름의 나머지는 받지 않고, 다시 누른 것은 받는다.
 */

/** 첫 탭 뒤에 빈 그룹 가·나·다를 만든다 — 키보드로 만들어, 시험할 누름 앞에 다른 포인터 누름이 없다. */
async function openEditor(page: Page): Promise<string> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".layout-editor-button").press("Enter");
  for (const name of ["가", "나", "다"]) {
    await page.locator(".layout-group-new").press("Enter");
    await page.keyboard.insertText(name);
    await page.keyboard.press("Enter");
  }
  await expect(page.locator(".layout-group")).toHaveCount(4);
  return (await page.locator(".layout-group-title").first().textContent())!;
}

/** 둘째 그룹("가" 또는 그 자리에 온 그룹)의 × 한가운데. */
async function secondDelete(page: Page): Promise<[number, number]> {
  const box = (await page.locator(".layout-group-delete").nth(1).boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2];
}

test("그룹 삭제 ×를 더블클릭해도 한 그룹만 지우고, 다시 누르면 그 자리에 온 그룹을 지운다", async ({ page }) => {
  const first = await openEditor(page);
  const titles = page.locator(".layout-group-title");
  const [x, y] = await secondDelete(page);
  await page.mouse.dblclick(x, y);
  await expect(titles).toHaveText([first, "나", "다"]);
  // 둘째 누름이 닿은 곳이 "나"의 ×였다 — 지워진 그룹의 자리에 그대로 와 있다.
  expect(await secondDelete(page)).toEqual([x, y]);
  await page.waitForTimeout(700);
  await page.mouse.click(x, y);
  await expect(titles).toHaveText([first, "다"]);
});

test.describe("터치", () => {
  test.use({ hasTouch: true });

  test("그룹 삭제 ×를 두 번 두드려도 한 그룹만 지우고, 0.5초 뒤의 두드림은 그 자리에 온 그룹을 지운다", async ({ page }) => {
    const first = await openEditor(page);
    const titles = page.locator(".layout-group-title");
    const [x, y] = await secondDelete(page);
    await page.touchscreen.tap(x, y);
    await page.waitForTimeout(150);
    await page.touchscreen.tap(x, y);
    await expect(titles).toHaveText([first, "나", "다"]);
    expect(await secondDelete(page)).toEqual([x, y]);
    await page.waitForTimeout(700);
    await page.touchscreen.tap(x, y);
    await expect(titles).toHaveText([first, "다"]);
  });
});

// 누른 채로 두면 자판이 같은 키를 되풀이해 보낸다 — 떼지 않고 다시 내리는 down이 그 반복이다.
async function holdEnter(page: Page, focusedAfterDelete: Locator): Promise<void> {
  await page.keyboard.down("Enter");
  await expect(focusedAfterDelete).toBeFocused();
  for (let i = 0; i < 4; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
}

/**
 * 키보드로 지우면 초점이 옆 그룹의 열기로 간다(연달아 지우지 않도록). 그런데 Enter를 누르고 있으면 그 반복이
 * 열기를 눌러 편집기를 떠났고, 남은 반복은 그 그룹의 터미널에 Enter로 들어갔다.
 */
test("×에서 Enter를 길게 눌러도 그 그룹만 지우고 편집기에 남으며, 옆 그룹의 터미널에 Enter가 들어가지 않는다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(live).toBeVisible();
  const inputs = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const send = client.sessionInput.bind(client);
    const seen: string[] = [];
    client.sessionInput = async request => { seen.push(request.data_b64); return send(request); };
    return seen;
  });
  await page.locator(".layout-editor-button").press("Enter");
  const groups = page.locator(".layout-group");
  await expect(groups).toHaveCount(2);
  const neighbour = await groups.nth(1).getAttribute("data-layout-tab-id");
  const open = page.locator(`[data-layout-tab-id="${neighbour}"] .layout-group-open`);
  await page.locator(".layout-group-delete").first().focus();
  await holdEnter(page, open);
  await expect(groups).toHaveCount(1);
  await expect(groups).toHaveAttribute("data-layout-tab-id", neighbour!);
  await expect(page.locator(".layout-editor-page")).toBeVisible();
  await expect(open).toBeFocused();
  expect(await inputs.jsonValue()).toEqual([]);
  // 새로 누른 Enter는 그 그룹을 연다.
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-editor-page")).toBeHidden();
});

test("하나 남은 그룹의 ×에서 Enter를 길게 눌러도 새 그룹을 만들지 않고, 새로 누르면 만든다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".layout-editor-button").press("Enter");
  const groups = page.locator(".layout-group");
  await expect(groups).toHaveCount(1);
  const add = page.locator(".layout-group-new");
  await page.locator(".layout-group-delete").focus();
  await holdEnter(page, add);
  await expect(groups).toHaveCount(0);
  await expect(add).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(groups).toHaveCount(1);
});
