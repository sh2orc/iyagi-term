import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 자동 입력 폼 오류는 고칠 칸으로 초점을 옮기지만, 초점이 떠나면 그 칸은 다른 칸과 똑같아 보였다 — 오류 문구는
 * 300px 넘게 아래의 단추 줄에만 있었다. 이제 그 칸은 위험 색 테두리와 aria-invalid로 남고, 고치면 사라진다.
 */

const border = (field: Locator) => field.evaluate((element) => getComputedStyle(element).borderTopColor);

test("자동 입력 폼에서 오류를 낸 칸은 초점이 떠나도 위험 색 테두리로 남고, 고치면 돌아온다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openAutomation()));
  await page.locator('label:has(input[name="automation-trigger"][value="every"])').click();
  const every = page.locator("#automation-every");
  const name = page.locator("#automation-name");
  const normal = await border(every);
  const danger = await page.evaluate(() => {
    const probe = document.createElement("span");
    probe.style.color = "var(--danger)";
    document.querySelector(".automation-page")!.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    return color;
  });
  expect(danger).not.toBe(normal);

  await every.fill("5");
  await page.locator(".automation-duration:has(#automation-every) select").selectOption("s");
  await page.locator(".automation-form button[type=submit]").click();
  const alert = page.locator('.automation-form [role="alert"]');
  await expect(alert).toHaveText("간격은 10초에서 7일 사이여야 합니다.");
  await expect(every).toBeFocused();
  await expect(every).toHaveAttribute("aria-invalid", "true");
  await expect(every).toHaveAttribute("aria-errormessage", (await alert.getAttribute("id"))!);
  // 초점이 다른 데로 가도 칸에 남는다 — 다른 칸은 보통 테두리다.
  await every.evaluate((element) => (element as HTMLElement).blur());
  expect(await border(every)).toBe(danger);
  expect(await border(name)).toBe(normal);

  // 고치면 오류 문구와 함께 표시도 사라진다.
  await every.fill("30");
  await expect(alert).toHaveCount(0);
  await expect(every).not.toHaveAttribute("aria-invalid", "true");
  await every.evaluate((element) => (element as HTMLElement).blur());
  expect(await border(every)).toBe(normal);
});
