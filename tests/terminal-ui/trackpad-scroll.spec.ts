import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/** Observe the wheel on its way into xterm, before the terminal handles it. */
async function horizontalWheelReachesPane(pane: Locator): Promise<boolean> {
  // Resizing can briefly leave an inert copy of the screen in the zoom preview.
  const screen = pane.locator(".xterm-screen:not(.terminal-zoom-preview *)");
  await expect(screen).toBeVisible();
  return screen.evaluate(element => {
    const body = element.closest(".pane-body")!;
    let delivered = false;
    const record = () => { delivered = true; };
    body.addEventListener("wheel", record, true);
    element.dispatchEvent(new WheelEvent("wheel", {
      bubbles: true, cancelable: true, deltaX: 160,
    }));
    body.removeEventListener("wheel", record, true);
    return delivered;
  });
}

test("horizontal scrolling reaches the only terminal and switches tabs when another is open", async ({ page }) => {
  await prepare(page);
  const tabs = page.getByRole("tab");
  const pane = page.locator('.pane-body[data-phase="live"]');
  await expect(tabs).toHaveCount(1);
  expect(await horizontalWheelReachesPane(pane)).toBe(true);

  await page.getByTestId("new-tab-button").click();
  await expect(tabs).toHaveCount(2);
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  expect(await horizontalWheelReachesPane(pane)).toBe(false);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");

  await tabs.last().getByRole("button").click();
  await expect(tabs).toHaveCount(1);
  expect(await horizontalWheelReachesPane(pane)).toBe(true);
});
