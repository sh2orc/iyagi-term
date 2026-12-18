import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("320px 터미널 관제에서 긴 제목과 경로가 잘리지 않고 44px 이상인 버튼으로 이동한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const title = "빌드" + "A".repeat(96);
  const cwd = "/workspace/" + "x".repeat(180);
  await page.evaluate(async ({ title, cwd }) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { panes, focusedLeafId } = useWorkbenchStore.getState();
    const id = focusedLeafId!;
    useWorkbenchStore.setState({ panes: { ...panes, [id]: { ...panes[id], title, cwd } } });
  }, { title, cwd });
  await page.getByRole("button", { name: "터미널 관제", exact: true }).tap();
  const dialog = page.locator('.modal[data-kind="terminal-overview"]');
  const card = dialog.getByRole("article");
  await expect(card).toBeVisible();
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(card.getByRole("heading")).toHaveText(title);
  await expect(card.locator("code")).toHaveText(cwd);
  expect(await dialog.evaluate(el => [document.documentElement, el, ...el.querySelectorAll("article, article > *")]
    .filter(node => node.scrollWidth > node.clientWidth + 1 ||
      (node.matches("article, article > *") && node.scrollHeight > node.clientHeight + 1))
    .map(node => node.tagName))).toEqual([]);

  const small = await dialog.locator("button, input, select").evaluateAll(controls => controls.flatMap(control => {
    const { width, height } = control.getBoundingClientRect();
    return Math.min(width, height) < 44 ? [[control.tagName, control.textContent, width, height]] : [];
  }));
  expect(small).toEqual([]);
  const jump = card.getByRole("button", { name: /^터미널로 이동/ });
  await jump.scrollIntoViewIfNeeded();
  await expect(jump).toBeInViewport({ ratio: 1 });
  await jump.tap();
  await expect(dialog).toBeHidden();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});
