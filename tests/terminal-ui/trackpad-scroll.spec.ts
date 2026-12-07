import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/** Observe the wheel on its way into xterm, before the terminal handles it. */
async function horizontalWheelReachesPane(pane: Locator): Promise<boolean> {
  return pane.evaluate(element => {
    let delivered = false;
    const record = () => { delivered = true; };
    element.addEventListener("wheel", record, true);
    element.querySelector(".xterm-screen")!.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, deltaX: 160,
    }));
    element.removeEventListener("wheel", record, true);
    return delivered;
  });
}

test("horizontal scrolling reaches the only terminal and switches tabs when another is open", async ({ page }) => {
  await prepare(page);
  const tabs = page.getByRole("tab");
  const pane = page.locator('.pane-body[data-phase="live"]');
  await expect(tabs).toHaveCount(1);
  await expect(pane.locator(".xterm-screen")).toBeVisible();
  expect(await horizontalWheelReachesPane(pane)).toBe(true);

  await page.getByTestId("new-tab-button").click();
  await expect(tabs).toHaveCount(2);
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect(pane.locator(".xterm-screen")).toBeVisible();
  expect(await horizontalWheelReachesPane(pane)).toBe(false);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");

  await tabs.last().getByRole("button").click();
  await expect(tabs).toHaveCount(1);
  await expect(pane.locator(".xterm-screen")).toBeVisible();
  expect(await horizontalWheelReachesPane(pane)).toBe(true);
});
