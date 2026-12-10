import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 응답 종료 알림: 다른 탭에서 돌던 에이전트(Claude·Codex가 스스로 알리는 작업 중 → idle)가 응답을 마치면
 * 알림센터에 "응답 종료"가 오르고 그 탭에 "확인 필요" 배지가 뜬다. 항목을 누르면 그 터미널로 가고 배지가
 * 꺼진다. 지금 보고 있는 터미널의 응답 종료는 알리지 않는다. 예전에는 README가 약속한 이 알림을 아무도
 * 만들지 않아, 배경 탭의 에이전트가 끝났는지 알려면 탭을 하나씩 열어 봐야 했다.
 */

/** 첫 탭 터미널의 작업 id(데몬이 에이전트를 감지한 대상). 세션이 아직 없으면 null. */
function firstTabWorkload(page: Page): Promise<string | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const leaf = tree.listLeaves(s.tabs[0].root).find((leaf) => s.panes[leaf.id]?.workloadId);
      return leaf ? s.panes[leaf.id].workloadId : null;
    })`);
}

/** 그 작업 pane이 지금 가진 에이전트 상태 보고. */
function paneStatus(page: Page, workloadId: string): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((p) => p.workloadId === ${JSON.stringify(workloadId)})?.agent?.session_status ?? null)`);
}

/** 데몬(mock)의 에이전트 감시가 Claude의 상태 보고를 받은 것처럼 흘린다 — 작업 중이었다가 응답을 마친다. */
async function claudeTurn(page: Page, workloadId: string): Promise<void> {
  for (const status of ["busy", "idle"]) {
    await page.evaluate(({ workloadId, status }) => {
      (window.__mockDaemon!.client as MockDaemonClient).reportAgent(workloadId, {
        agent: "claude", pid: 4242, detected_at_ms: 1, session_status: status,
      });
    }, { workloadId, status });
    // 상태가 pane까지 내려온 뒤에 다음 보고를 보낸다(한 번에 둘 다 오면 중간 상태를 못 본다).
    await expect.poll(() => paneStatus(page, workloadId)).toBe(status);
  }
}

test("다른 탭 에이전트의 응답 종료는 알림센터와 탭 배지로 알리고, 보고 있는 터미널은 조용하다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await prepare(page);
  await expect.poll(() => firstTabWorkload(page)).not.toBeNull();
  const workloadId = (await firstTabWorkload(page))!;
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  const badge = tabs.nth(0).locator(".tab-badge-intervention");
  const bell = page.locator(".notif-bell");
  const count = bell.locator(".notif-count");

  await claudeTurn(page, workloadId);
  await expect(badge).toBeVisible();
  await expect(count).toHaveText("1");
  await bell.click();
  const item = page.locator(".notif-list li").first();
  await expect(item.locator(".notif-kind")).toHaveText("응답 종료");
  await expect(item.locator(".notif-title")).toContainText("Claude");

  // 항목을 누르면 그 터미널의 탭으로 가고, 배지가 꺼진다.
  await item.locator("button").first().click();
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect(badge).toHaveCount(0);

  // 지금 보고 있는 터미널이 응답을 마치면 알리지 않는다.
  await claudeTurn(page, workloadId);
  await expect(count).toHaveCount(0);
  await expect(badge).toHaveCount(0);
});
