import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const routes = [
  { page: ".settings-page", trigger: '.top-actions button[aria-label="설정"]', module: "/src/app/SettingsPage.tsx" },
  { page: ".automation-page", trigger: ".automation-button", module: "/src/features/automation/AutomationPagePlainTab.tsx" },
];

for (const route of routes) {
  test(`${route.page} 코드는 처음 누를 때 한 번만 요청하고 클릭 전에는 화면을 전환하지 않는다`, async ({ page }) => {
    const requests: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (routes.some(entry => entry.module === path)) requests.push(path);
    });
    await prepare(page);
    const button = page.locator(route.trigger);
    const target = page.locator(route.page);
    await button.hover();
    expect(requests).toEqual([]);
    await page.mouse.down();
    await expect.poll(() => requests, { timeout: 2000 }).toEqual([route.module]);
    await expect(target).toHaveCount(0);

    // 단추 밖에서 놓으면 준비한 코드만 남고 화면은 그대로다.
    await page.mouse.move(10, 200);
    await page.mouse.up();
    await expect(button).toBeVisible();
    await expect(target).toHaveCount(0);
    // 위에서 요청한 모듈이 준비된 상태를 시간 지연 없이 만든다.
    const loading = await page.evaluateHandle(async path => {
      await import(path);
      const seen: string[] = [];
      const observer = new MutationObserver(records => {
        for (const record of records) for (const node of record.addedNodes) {
          if (node instanceof HTMLElement && node.matches('[role="status"]')) seen.push(node.textContent ?? "");
        }
      });
      observer.observe(document.getElementById("root")!, { childList: true, subtree: true });
      return { seen, observer };
    }, route.module);
    await button.click();
    await expect(target).toBeVisible();
    expect(await loading.evaluate(({ seen, observer }) => {
      observer.disconnect();
      return seen;
    })).not.toContain("불러오는 중…");
    expect(requests).toEqual([route.module]);
  });
}

test("Space를 누른 동안 시작한 요청이 늦어져도 키를 놓으면 같은 요청을 기다린다", async ({ page }) => {
  const route = routes[0];
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  await page.route(url => url.pathname === route.module, async request => {
    requests++;
    await pending;
    await request.continue();
  });
  await prepare(page);
  await page.locator(route.trigger).focus();
  await page.keyboard.down("Space");
  try {
    await expect.poll(() => requests).toBe(1);
    await expect(page.locator(route.page)).toHaveCount(0);
    await page.keyboard.up("Space");
    await expect(page.getByRole("status").filter({ hasText: "불러오는 중…" })).toBeVisible();
  } finally {
    release();
  }
  await expect(page.locator(route.page)).toBeVisible();
  expect(requests).toBe(1);
});
