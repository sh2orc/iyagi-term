import { expect, type Locator, type Page } from "@playwright/test";

export type Probe = { unguarded: string[]; guarded: { text: string; outcome: string }[] };
export const probe = (page: Page) => page.evaluate(() => (window as unknown as { __draftProbe: Probe }).__draftProbe);

export async function editDuringSummaryRefresh(page: Page, editor: Locator, send: Locator) {
  await editor.fill("echo first");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const list = client.summaryList!.bind(client);
    const pending = new Promise<void>((resolve) => {
      window.addEventListener("resume-summary", () => resolve(), { once: true });
    });
    client.summaryList = async (params) => {
      await pending;
      return list(params);
    };
  });
  await send.click();
  await expect(send).toBeDisabled();
  await editor.fill("echo reviewed");
  await page.evaluate(() => { window.dispatchEvent(new Event("resume-summary")); });
  await expect(send.and(page.locator(":disabled"))).toHaveCount(0);
  expect(await probe(page)).toEqual({ unguarded: [], guarded: [] });
  await expect(editor).toHaveValue("echo reviewed");
  await expect(page.getByRole("alert").filter({ hasText: "초안이 수정되어" })).toBeVisible();
}
