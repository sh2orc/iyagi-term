import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ viewport: { width: 620, height: 720 } });

test("remote host statuses remain visible in a narrow window with long names", async ({ page }) => {
  await prepare(page);
  const names = ["Alpha development host", "Beta build host", "verylonghostname".repeat(8)];
  await page.evaluate((hostNames) => {
    hostNames.forEach((name, index) => window.__mockHosts!.add(String(index + 1).repeat(64), name));
  }, names);

  const bar = page.locator(".hosts-status");
  await expect(bar.locator("span")).toHaveCount(4, { timeout: 10_000 }); // local plus three remote hosts
  for (const name of names) await expect(bar.getByText(name, { exact: false })).toBeVisible();

  const layout = await bar.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      items: [...element.querySelectorAll("span")].map((item) => {
        const rect = item.getBoundingClientRect();
        return { left: rect.left - box.left, right: rect.right - box.right, width: item.clientWidth, scrollWidth: item.scrollWidth };
      }),
    };
  });
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1);
  for (const item of layout.items) {
    expect(item.left).toBeGreaterThanOrEqual(-1);
    expect(item.right).toBeLessThanOrEqual(1);
    expect(item.scrollWidth).toBeLessThanOrEqual(item.width + 1);
  }
});
