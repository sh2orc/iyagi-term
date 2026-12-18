import { expect, test } from "@playwright/test";
import type { WorkbenchState } from "../../src/store/workbenchStore";
import { prepare } from "../mission-ui/helpers";

test("탭을 양방향으로 끌어도 선택과 각 탭의 세션이 유지된다", async ({ page }) => {
  // 가로 스크롤 없이 세 탭의 양 끝을 모두 드래그 대상으로 쓸 수 있게 한다.
  await page.setViewportSize({ width: 1600, height: 850 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]:visible');
  const tabs = page.locator('.tab-bar [role="tab"]');
  await expect(live).toHaveCount(1);
  for (let i = 0; i < 2; i++) {
    await page.getByTestId("new-tab-button").click();
    await page.locator(".empty-actions .primary").click();
    await expect(live).toHaveCount(1);
  }

  const snapshot = () => page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useWorkbenchStore } = await load("/src/store/workbenchStore.ts");
    const state: WorkbenchState = useWorkbenchStore.getState();
    const links = Object.fromEntries(state.tabs.map(tab => {
      if (tab.kind !== "terminal" || tab.root?.kind !== "leaf") throw new Error("Expected one pane per tab");
      const { sessionId, viewId, workloadId } = state.panes[tab.root.id];
      return [tab.id, { leafId: tab.root.id, sessionId, viewId, workloadId }] as const;
    }));
    return { active: state.activeTabId, focus: state.focusedLeafId, links };
  });
  const ids = () => tabs.evaluateAll(nodes => nodes.map(node => node.getAttribute("data-tab-id")!));
  const initial = await ids();
  const [a, b, c] = initial;
  const before = await snapshot();
  const sessions = Object.values(before.links).map(link => link.sessionId);
  expect(new Set(sessions.filter(Boolean)).size).toBe(3);
  expect(before.active).toBe(c);
  const visibleLeaf = () => live.evaluate(node => node.closest("[data-leaf-id]")?.getAttribute("data-leaf-id"));

  const drag = async (from: number, to: number, order: string[]) => {
    // WebKit의 가로 스크롤 막대와 겹치지 않도록 탭 위쪽을 잡고 대상의 가장자리에 놓는다.
    await tabs.nth(from).hover({ position: { x: 20, y: 6 } });
    await expect(tabs.nth(to)).toBeInViewport({ ratio: 1 });
    const target = (await tabs.nth(to).boundingBox())!;
    await page.mouse.down();
    await page.mouse.move(target.x + (to < from ? 2 : target.width - 2), target.y + 6, { steps: 4 });
    await page.mouse.up();
    await expect.poll(ids).toEqual(order);
    expect(await snapshot()).toEqual(before);
    await expect(page.getByRole("tab", { selected: true })).toHaveAttribute("data-tab-id", c);
    expect(await visibleLeaf()).toBe(before.links[c].leafId);
  };
  await drag(0, 2, [b, c, a]);
  await drag(1, 0, [c, b, a]);
  await drag(0, 2, [b, a, c]);
  await drag(1, 0, initial);

  for (const [i, id] of initial.entries()) {
    await tabs.nth(i).click({ position: { x: 20, y: 6 } });
    await expect.poll(visibleLeaf).toBe(before.links[id].leafId);
    expect(await snapshot()).toEqual({ ...before, active: id, focus: before.links[id].leafId });
  }
});
