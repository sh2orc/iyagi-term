import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 안내 토스트는 길이와 상관없이 4초 만에 사라졌다 — 65자 안내("…재생이 끝난 뒤 다시 입력해 주세요")를 끝까지 읽기
 * 어려웠고, 포인터를 올려 읽는 중에도 사라졌다. 이제 긴 안내는 글자 수만큼 더 보이고(10초까지), 포인터를 올려 둔
 * 동안은 남았다가 떠나면 사라진다.
 */

test("긴 안내 토스트는 4초보다 오래 보이고, 포인터를 올려 둔 동안은 사라지지 않는다", async ({ page }) => {
  await prepare(page);
  const toast = page.locator(".toast");
  // 65자 — 6.5초.
  const long = "아직 이전 기록을 재생 중인 터미널이라 입력을 보관할 수 없어 보내지 못했습니다. 재생이 끝난 뒤 다시 입력해 주세요";
  await page.mouse.move(5, 5);
  await page.evaluate(async (message) => (await import("/src/store/workbenchStore.ts")).flashToast(message), long);
  await expect(toast).toHaveText(long);
  const shown = Date.now();

  // 예전 표시 시간(4초)이 지나도 남아 있다.
  await page.waitForTimeout(4500);
  await expect(toast).toBeVisible();

  // 포인터를 올려 두면 제 시간이 지나도 남는다.
  await toast.hover();
  await page.waitForTimeout(Math.max(0, 7500 - (Date.now() - shown)));
  await expect(toast).toHaveText(long);

  // 떠나면 사라진다.
  await page.mouse.move(5, 5);
  await expect(toast).toHaveCount(0, { timeout: 1000 });
});

test("Escape dismisses an open toast without consuming Escape when no toast is open", async ({ page }) => {
  await prepare(page);
  const toast = page.locator(".toast");
  await page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).flashToast("notice"));
  await expect(toast).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toast).toHaveCount(0);

  const prevented = await page.evaluate(() => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
});

test("layout Escape keeps priority over an open toast", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const store = await import("/src/store/workbenchStore.ts");
    store.useWorkbenchStore.getState().setPage("layout");
    store.flashToast("notice");
  });
  await expect(page.locator(".toast")).toBeVisible();
  const result = await page.evaluate(async () => {
    const store = await import("/src/store/workbenchStore.ts");
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return { page: store.useWorkbenchStore.getState().page, toast: store.useWorkbenchStore.getState().toast };
  });
  expect(result).toEqual({ page: "terminal", toast: "notice" });
});
