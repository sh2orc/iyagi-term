import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

type Point = { x: number; y: number };

async function openPalette(page: Page, query: string): Promise<Locator> {
  await page.getByTestId("command-palette-button").click();
  const palette = page.locator('[role="dialog"][data-kind="palette"]');
  await palette.locator(".palette-input").fill(query);
  return palette;
}

// 누른 채로 두면 자판이 같은 키를 되풀이해 보낸다 — 떼지 않고 다시 내리는 down이 그 반복이다.
async function holdEnter(page: Page, focused: Locator): Promise<void> {
  await page.keyboard.down("Enter");
  await expect(focused).toBeFocused();
  for (let i = 0; i < 3; i++) await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
}

/** 팔레트의 닫기 줄을, 창 닫기 확인이 열리면 '터미널도 종료'가 놓일 자리로 굴려 두고 그 자리를 돌려준다. */
async function closeRowOverTerminate(page: Page): Promise<Point> {
  const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
  await (await openPalette(page, "터미널 창 닫기")).getByRole("option", { name: /터미널 창 닫기/ }).click();
  const target = (await confirm.getByRole("button", { name: "터미널도 종료" }).boundingBox())!;
  const x = target.x + target.width / 2, y = target.y + target.height / 2;
  await confirm.getByRole("button", { name: "취소" }).click();
  await expect(confirm).toHaveCount(0);

  const row = (await openPalette(page, "")).getByRole("option", { name: /터미널 창 닫기/ });
  const box = (await row.boundingBox())!;
  await page.mouse.move(x, box.y + box.height / 2);
  await page.mouse.wheel(0, box.y + box.height / 2 - y);
  await expect.poll(async () => {
    const moved = await row.boundingBox();
    return moved !== null && moved.y <= y - 4 && y + 4 <= moved.y + moved.height && moved.x < x && x < moved.x + moved.width;
  }).toBe(true);
  return { x, y };
}

/** 낮은 창에서는 가운데에 놓이는 종료 확인의 첫 단추가 팔레트 첫 줄의 아래쪽과 겹친다 — 그 겹친 자리를 돌려준다. */
async function quitRowOverKeep(page: Page): Promise<Point> {
  const confirm = page.locator('[role="dialog"][data-kind="quit"]');
  await (await openPalette(page, "IYAGI 종료")).getByRole("option").click();
  const target = (await confirm.getByRole("button", { name: /터미널 유지하고 종료/ }).boundingBox())!;
  await confirm.getByRole("button", { name: "취소" }).click();
  await expect(confirm).toHaveCount(0);

  const row = (await (await openPalette(page, "IYAGI 종료")).getByRole("option").boundingBox())!;
  const top = Math.max(row.y, target.y), bottom = Math.min(row.y + row.height, target.y + target.height);
  expect(bottom - top, "팔레트의 줄과 종료 확인의 단추가 겹치는 창 크기여야 한다").toBeGreaterThan(6);
  return { x: target.x + target.width / 2, y: (top + bottom) / 2 };
}

/** 같은 자리를 두 번 두드리고, 두 클릭이 모두 처리된 뒤 두 누름 사이의 시간(ms)을 돌려준다. */
async function tapTwice(page: Page, { x, y }: Point): Promise<number> {
  await page.evaluate(() => {
    const seen = { downs: [] as number[], clicks: 0 };
    Object.assign(window, { __taps: seen });
    document.addEventListener("pointerdown", event => seen.downs.push(event.timeStamp), true);
    document.addEventListener("click", () => { seen.clicks += 1; }, true);
  });
  const seen = () => page.evaluate(() => (window as unknown as { __taps: { downs: number[]; clicks: number } }).__taps);
  await page.touchscreen.tap(x, y);
  await page.touchscreen.tap(x, y);
  await expect.poll(async () => (await seen()).clicks).toBe(2);
  const [first, second] = (await seen()).downs;
  return second - first;
}

type Paced = { tap: (after: number) => Promise<void>; seen: () => Promise<{ gaps: number[]; details: number[] }> };

/**
 * 가상 시계를 멈추고 두드림 사이의 시간을 정확히 정한다 — 실제 대기로는 0.3~0.5초를 부하와 무관하게 맞출 수 없다.
 * `tap(ms)`은 가상 시간을 ms만큼 보낸 뒤 같은 자리를 두드리고, `seen`은 첫 누름부터의 가상 시간과 클릭의 누름 횟수를 돌려준다.
 */
async function pacedTaps(page: Page, { x, y }: Point): Promise<Paced> {
  await page.evaluate(() => {
    const seen = { downs: [] as number[], details: [] as number[] };
    Object.assign(window, { __paced: seen });
    // 가상 시계는 이벤트의 timeStamp를 처음 읽는 순간의 가상 시각으로 정한다 — 누르는 순간에 읽어 둔다.
    document.addEventListener("pointerdown", event => seen.downs.push(event.timeStamp), true);
    document.addEventListener("click", event => seen.details.push(event.detail), true);
  });
  const seen = async () => {
    const { downs, details } = await page.evaluate(() => (window as unknown as { __paced: { downs: number[]; details: number[] } }).__paced);
    return { gaps: downs.map(at => at - downs[0]), details };
  };
  await page.clock.pauseAt(new Date(Date.now() + 1000));
  let taps = 0;
  return {
    seen,
    tap: async after => {
      if (after > 0) {
        // 실제로는 0.7초를 띄운다: Chromium은 실제 시간으로 0.3초쯤 안의 두드림만 누름 횟수 2로 알린다.
        // 누름 횟수 1로 와야 더블클릭 규칙이 아니라 시각 규칙이 막는지 볼 수 있다. 규칙이 재는 시간은 가상 시계의 것이다.
        await page.waitForTimeout(700);
        await page.clock.fastForward(after);
      }
      await page.touchscreen.tap(x, y);
      taps += 1;
      await expect.poll(async () => (await seen()).details.length).toBe(taps);
    },
  };
}

test("팔레트의 닫기 줄을 더블클릭해도 그 자리에 열린 '터미널도 종료'가 눌리지 않고, 새로 누르면 종료한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
  const terminate = confirm.getByRole("button", { name: "터미널도 종료" });
  const { x, y } = await closeRowOverTerminate(page);

  await page.mouse.dblclick(x, y);
  await expect(terminate).toBeVisible();
  const again = (await terminate.boundingBox())!;
  expect(again.x < x && x < again.x + again.width && again.y < y && y < again.y + again.height).toBe(true);
  await expect(live).toBeVisible();
  await expect(confirm.getByRole("checkbox")).not.toBeChecked();

  await page.mouse.click(x, y);
  await expect(confirm).toHaveCount(0);
  await expect(page.locator(".pane-body")).toHaveCount(0);
});

test("확인창을 연 Enter를 누른 채로 두어도 창 닫기·종료 확인이 남고, 새로 누른 Enter가 취소한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  for (const [query, kind] of [["터미널 창 닫기", "close-panes"], ["IYAGI 종료", "quit"]]) {
    const confirm = page.locator(`[role="dialog"][data-kind="${kind}"]`);
    const cancel = confirm.getByRole("button", { name: "취소" });
    const palette = await openPalette(page, query);
    await expect(palette.getByRole("option")).toHaveCount(1);
    await holdEnter(page, cancel);
    await expect(cancel).toBeFocused();
    await expect(live).toBeVisible();

    await page.keyboard.press("Enter");
    await expect(confirm).toHaveCount(0);
    await expect(live).toBeVisible();
  }
});

// WebKit은 이어진 두드림의 클릭도 누름 횟수 1로 알려, 더블클릭 규칙(누름 횟수 2)만으로는 걸러지지 않았다.
test.describe("터치", () => {
  test.use({ hasTouch: true });

  test("팔레트의 닫기 줄을 두 번 두드려도 그 자리에 열린 '터미널도 종료'가 눌리지 않고, 0.5초 뒤의 두드림은 종료한다", async ({ page }) => {
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toBeVisible();
    const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
    const at = await closeRowOverTerminate(page);

    expect(await tapTwice(page, at), "두 두드림이 0.5초 안이어야 한다").toBeLessThan(500);
    await expect(confirm.getByRole("button", { name: "터미널도 종료" })).toBeVisible();
    await expect(live).toBeVisible();

    await page.waitForTimeout(600);
    await page.touchscreen.tap(at.x, at.y);
    await expect(confirm).toHaveCount(0);
    await expect(page.locator(".pane-body")).toHaveCount(0);
  });

  test("닫기 줄을 두드린 뒤 0.35초·0.45초의 두드림은 '터미널도 종료'를 누르지 못하고, 0.6초의 두드림이 종료한다 (가상 시계)", async ({ page }) => {
    await page.clock.install();
    await prepare(page);
    const live = page.locator('.pane-body[data-phase="live"]');
    await expect(live).toBeVisible();
    const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
    const paced = await pacedTaps(page, await closeRowOverTerminate(page));

    await paced.tap(0);
    for (const after of [350, 100]) {
      await paced.tap(after);
      await expect(confirm.getByRole("button", { name: "터미널도 종료" })).toBeVisible();
      await expect(live).toBeVisible();
    }
    await paced.tap(150);
    expect(await paced.seen()).toEqual({ gaps: [0, 350, 450, 600], details: [1, 1, 1, 1] });
    await page.clock.resume();
    await expect(confirm).toHaveCount(0);
    await expect(page.locator(".pane-body")).toHaveCount(0);
  });

  test.describe("낮은 창", () => {
    test.use({ viewport: { width: 700, height: 450 } });

    test("팔레트의 종료 줄을 두 번 두드려도 그 자리에 열린 '터미널 유지하고 종료'가 눌리지 않고, 0.5초 뒤의 두드림은 받는다", async ({ page }) => {
      await prepare(page);
      await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
      const confirm = page.locator('[role="dialog"][data-kind="quit"]');
      const at = await quitRowOverKeep(page);

      expect(await tapTwice(page, at), "두 두드림이 0.5초 안이어야 한다").toBeLessThan(500);
      await expect(confirm.getByRole("button", { name: /터미널 유지하고 종료/ })).toBeEnabled();
      await expect(confirm.getByRole("checkbox")).not.toBeChecked();

      await page.waitForTimeout(600);
      await page.touchscreen.tap(at.x, at.y);
      await expect(confirm).toHaveCount(0);
    });

    test("종료 줄을 두드린 뒤 0.35초·0.45초의 두드림은 '터미널 유지하고 종료'를 누르지 못하고, 0.6초의 두드림을 받는다 (가상 시계)", async ({ page }) => {
      await page.clock.install();
      await prepare(page);
      await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
      const confirm = page.locator('[role="dialog"][data-kind="quit"]');
      const paced = await pacedTaps(page, await quitRowOverKeep(page));

      await paced.tap(0);
      for (const after of [350, 100]) {
        await paced.tap(after);
        await expect(confirm.getByRole("button", { name: /터미널 유지하고 종료/ })).toBeEnabled();
      }
      await paced.tap(150);
      expect(await paced.seen()).toEqual({ gaps: [0, 350, 450, 600], details: [1, 1, 1, 1] });
      await page.clock.resume();
      await expect(confirm).toHaveCount(0);
    });
  });
});
