import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("그룹을 끌거나 키보드로 옮긴 순서와 현재 그룹을 새로고침 후에도 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const edit = page.getByRole("button", { name: "배치 편집", exact: true });
  await edit.click();
  const cards = page.locator("[data-layout-tab-id]");
  const titles = cards.locator(".layout-group-title");
  const first = await titles.first().innerText();
  for (const name of ["화면", "서버"]) {
    await page.getByRole("button", { name: "+ 새 그룹" }).click();
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await input.fill(name);
    await input.press("Enter");
  }
  const server = cards.filter({ has: page.getByText("서버", { exact: true }) });
  const current = page.locator(".layout-group.current .layout-group-title");
  const active = await current.innerText();
  const checkOrder = async (expected: string[]) => {
    await expect(titles).toHaveText(expected);
    await expect(current).toHaveText(active);
    const ids = await cards.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-layout-tab-id")));
    await expect.poll(() => page.evaluate(() => {
      const saved = JSON.parse(localStorage.getItem("iyagi.workspace.v3") ?? "{}");
      return saved.tabs?.map((tab: { id: string }) => tab.id);
    })).toEqual(ids);
    await page.reload();
    await edit.click();
    await expect(titles).toHaveText(expected);
    await expect(current).toHaveText(active);
  };

  await server.locator(".layout-group-grip").dragTo(cards.first(), { targetPosition: { x: 30, y: 70 } });
  await checkOrder(["서버", first, "화면"]);

  const earlier = server.getByRole("button", { name: /서버.*앞으로/ });
  const later = server.getByRole("button", { name: /서버.*뒤로/ });
  await expect(earlier).toBeDisabled();
  await server.getByRole("button", { name: /그룹 삭제/ }).focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(later).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(titles).toHaveText([first, "서버", "화면"]);
  await expect(page.locator(".layout-editor-page").getByRole("status")).toContainText("‘서버’ 그룹을 3개 중 2번째");
  await expect(later).toBeFocused();
  await page.keyboard.press("Space");
  await expect(titles).toHaveText([first, "화면", "서버"]);
  await expect(later).toBeDisabled();
  await expect(earlier).toBeFocused();
  await page.keyboard.press("Enter");
  await checkOrder([first, "서버", "화면"]);
});
