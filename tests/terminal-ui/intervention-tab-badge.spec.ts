import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 다른 탭 터미널의 확인 요청: 벨을 열어 목록만 보면 벨 숫자는 꺼져도 그 탭의 "확인 필요" 배지는 남는다 —
 * 그 탭에 가야(직접, 또는 알림 항목을 눌러) 꺼진다. 예전에는 벨을 열면 모든 탭 배지가 함께 사라져
 * 어느 탭이 기다리는지 잃었다.
 */

/** 그 탭 터미널의 세션 id(데몬이 보낼 요청의 대상)와 창 id — 세션이 아직 없으면 null. */
function tabTerminal(page: Page, index: number): Promise<{ sessionId: string; leafId: string } | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const leaf = tree.listLeaves(s.tabs[${index}].root).find((leaf) => s.panes[leaf.id]?.sessionId);
      return leaf ? { sessionId: s.panes[leaf.id].sessionId, leafId: leaf.id } : null;
    })`);
}

async function firstTabSession(page: Page): Promise<string | null> {
  return (await tabTerminal(page, 0))?.sessionId ?? null;
}

/** 데몬(mock)이 그 터미널의 CLI hook에서 받은 "질문" 요청을 흘린다. */
async function requestInput(page: Page, sessionId: string, id: string): Promise<void> {
  await page.evaluate(({ sessionId, id }) => {
    (window.__mockDaemon!.client as MockDaemonClient).pushIntervention({
      reported_at: new Date().toISOString(), report_id: id, kind: "question", title: `계속할까요? ${id}`,
      source: "hook", pty_session_id: sessionId,
    });
  }, { sessionId, id });
}

test("다른 탭의 확인 요청 배지는 벨을 열어 봐도 남고, 그 탭에 가야 꺼진다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect.poll(() => firstTabSession(page)).not.toBeNull();
  const sessionId = (await firstTabSession(page))!;
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  const badge = tabs.nth(0).locator(".tab-badge-intervention");
  const bell = page.locator(".notif-bell");
  const count = bell.locator(".notif-count");
  const panel = page.locator(".notif-panel");

  // 벨을 열어 목록만 본다 — 벨 숫자는 꺼지고 탭 배지는 남는다(닫은 뒤에도).
  await requestInput(page, sessionId, "q-1");
  await expect(badge).toBeVisible();
  await expect(count).toHaveText("1");
  await bell.click();
  await expect(panel).toBeVisible();
  await expect(count).toHaveCount(0);
  await expect(badge).toBeVisible();
  await bell.click();
  await expect(panel).toHaveCount(0);
  await expect(badge).toBeVisible();

  // 그 탭에 갔다 오면 꺼진다.
  await tabs.nth(0).click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(badge).toHaveCount(0);

  // 알림 항목을 눌러 그 터미널로 가도 꺼진다.
  await requestInput(page, sessionId, "q-2");
  await expect(badge).toBeVisible();
  await bell.click();
  await panel.locator(".notif-item").filter({ hasText: "q-2" }).locator(":scope > button").first().click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(badge).toHaveCount(0);

  // 보고 있던 탭에 온 요청은, 그 탭을 떠난 뒤에도 배지를 남기지 않는다 — 이미 그 탭에 있었다.
  await tabs.nth(0).click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await requestInput(page, sessionId, "q-3");
  await expect(count).toHaveText("1");
  await tabs.nth(1).click();
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect(badge).toHaveCount(0);
});

test("확인이 필요한 다음 터미널로 가는 단축키·팔레트는 가장 오래 기다린 터미널부터 차례로 데려가고, 없으면 알려 준다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const jump = darwin ? "Meta+Shift+j" : "Control+Shift+j";
  const tabs = page.getByRole("tab");
  // 두 번째 탭에도 터미널을 연다(새 탭은 비어 있다) — 세 번째 탭은 빈 채로 보고 있는 자리다.
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await page.getByTestId("new-tab-button").click();
  await expect(tabs).toHaveCount(3);
  await expect.poll(async () => Boolean((await tabTerminal(page, 0)) && (await tabTerminal(page, 1)))).toBe(true);
  const [first, second] = [(await tabTerminal(page, 0))!, (await tabTerminal(page, 1))!];
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");

  // 두 번째 탭이 먼저 묻고, 첫 탭이 나중에 묻는다.
  await requestInput(page, second.sessionId, "j-1");
  await requestInput(page, first.sessionId, "j-2");
  await expect(page.locator(".tab-badge-intervention")).toHaveCount(2);
  const focusedLeaf = () => page.evaluate(() => document.activeElement?.closest(".terminal-pane")?.getAttribute("data-leaf-id") ?? null);

  // 가장 오래 기다린 두 번째 탭으로 — 키보드 초점도 그 터미널에 있고, 그 요청은 읽음이 된다.
  await page.keyboard.press(jump);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect.poll(focusedLeaf).toBe(second.leafId);
  await expect(tabs.nth(0).locator(".tab-badge-intervention")).toBeVisible();
  await expect(page.locator(".notif-bell .notif-count")).toHaveText("1");

  // 다음은 첫 탭 — 배치 편집 화면의 명령 팔레트에서 골라도 터미널 화면으로 돌아와 데려간다.
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  await expect(page.locator(".layout-editor-page")).toBeVisible();
  await page.keyboard.press(darwin ? "Meta+Shift+p" : "Control+Shift+p");
  await page.getByRole("combobox").fill("확인이 필요한");
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-editor-page")).toBeHidden();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect.poll(focusedLeaf).toBe(first.leafId);
  await expect(page.locator(".tab-badge-intervention")).toHaveCount(0);
  await expect(page.locator(".notif-bell .notif-count")).toHaveCount(0);

  // 더 기다리는 터미널이 없으면 그 자리에 있고 안내만 한다.
  await page.keyboard.press(jump);
  await expect(page.getByText("확인을 기다리는 터미널이 없습니다")).toBeVisible();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
});
