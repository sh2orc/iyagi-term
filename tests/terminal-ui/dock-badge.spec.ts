import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 앱 아이콘 배지(macOS Dock·Linux 런처, 브라우저는 표준 Badging API): 나를 기다리는 터미널 수. 예전에는
 * 창이 뒤에 있으면 잠깐 뜨는 데스크톱 알림을 놓치는 순간 몇 개의 터미널이 기다리는지 알 길이 없었다.
 * 여기서는 navigator.setAppBadge·clearAppBadge를 기록하는 것으로 바꿔 앱이 어떤 숫자를 그리는지 본다.
 */

declare global {
  interface Window {
    __badge?: Array<number | null>;
    __away?: boolean;
  }
}

async function openWithBadgeRecorder(page: Page): Promise<void> {
  await page.addInitScript(() => {
    window.__badge = [];
    Object.defineProperty(navigator, "setAppBadge", { configurable: true, value: async (count?: number) => { window.__badge!.push(count ?? null); } });
    Object.defineProperty(navigator, "clearAppBadge", { configurable: true, value: async () => { window.__badge!.push(0); } });
    // 다른 앱을 보는 중인가 — 시험이 바꾼다.
    const realHasFocus = document.hasFocus.bind(document);
    document.hasFocus = () => (window.__away ? false : realHasFocus());
  });
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
}

/** 그 탭 터미널의 세션 id(아직 없으면 null). */
function tabSession(page: Page, index: number): Promise<string | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const tab = s.tabs[${index}];
      if (!tab) return null; // The project may still be loading.
      const leaf = tree.listLeaves(tab.root).find((leaf) => s.panes[leaf.id]?.sessionId);
      return leaf ? s.panes[leaf.id].sessionId : null;
    })`);
}

/** 데몬(mock)이 그 터미널의 CLI hook에서 받은 권한 요청을 흘린다. */
async function permissionRequest(page: Page, sessionId: string, id: string): Promise<void> {
  await page.evaluate(({ sessionId, id }) => {
    (window.__mockDaemon!.client as MockDaemonClient).pushIntervention({
      reported_at: new Date().toISOString(), report_id: id, kind: "permission", title: `파일을 고쳐도 될까요? ${id}`,
      source: "hook", pty_session_id: sessionId,
    });
  }, { sessionId, id });
}

const lastBadge = (page: Page) => page.evaluate(() => window.__badge!.at(-1) ?? null);

test("다른 탭 터미널의 요청 수를 앱 배지로 보이고, 그 탭에 가면 지운다", async ({ page }) => {
  await openWithBadgeRecorder(page);
  await expect.poll(() => tabSession(page, 0)).not.toBeNull();
  const first = (await tabSession(page, 0))!;
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect.poll(() => tabSession(page, 1)).not.toBeNull();
  const second = (await tabSession(page, 1))!;
  // 둘째 탭을 보는 중 — 첫 탭 터미널이 두 번 묻는다(한 터미널은 한 번만 센다).
  // mock은 요청을 다음 배달 때 흘린다 — 벨 숫자로 도착을 확인한다.
  const unread = page.locator(".notif-bell .notif-count");
  await permissionRequest(page, first, "p-1");
  await permissionRequest(page, first, "p-2");
  await expect(unread).toHaveText("2");
  await expect(tabs.nth(0).locator(".tab-badge-intervention")).toBeVisible();
  await expect.poll(() => lastBadge(page)).toBe(1);
  // 보고 있는 탭에 온 요청은 탭 배지가 곧 꺼지므로 배지를 늘리지 않는다(깜빡이지도 않는다).
  await permissionRequest(page, second, "p-3");
  await expect(unread).toHaveText("3");
  await page.waitForTimeout(600);
  expect(await page.evaluate(() => window.__badge)).toEqual([1]);

  await tabs.nth(0).click();
  await expect.poll(() => lastBadge(page)).toBe(0);
});

test("다른 앱을 보는 동안 보고 있던 탭에 온 요청도 세고, 창으로 돌아오면 지운다", async ({ page }) => {
  await openWithBadgeRecorder(page);
  await expect.poll(() => tabSession(page, 0)).not.toBeNull();
  const session = (await tabSession(page, 0))!;
  await page.evaluate(() => { window.__away = true; window.dispatchEvent(new Event("blur")); });
  await permissionRequest(page, session, "away-1");
  await expect.poll(() => lastBadge(page)).toBe(1);
  await page.evaluate(() => { window.__away = false; window.dispatchEvent(new Event("focus")); });
  await expect.poll(() => lastBadge(page)).toBe(0);
});
