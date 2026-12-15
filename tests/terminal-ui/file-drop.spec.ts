import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 본문 양쪽 여백에 파일을 놓아도 같은 터미널을 대상으로 잡는다", async ({ page }) => {
  await prepare(page);
  const view = page.locator('.pane-body[data-phase="live"] .terminal-view').first();
  await expect(view.locator(".xterm")).toBeVisible();
  const { id, targets } = await view.evaluate(async (element) => {
    const path = "/src/features/terminal/dropPaste.ts";
    const { leafIdAtPoint } = await import(path);
    const { left, right, top, height } = element.getBoundingClientRect();
    return {
      id: element.closest("[data-leaf-id]")!.getAttribute("data-leaf-id"),
      targets: [left + 1, right - 1].map(x => leafIdAtPoint(x, top + height / 2, document)),
    };
  });
  expect(id).toBeTruthy();
  expect(targets).toEqual([id, id]);
});
