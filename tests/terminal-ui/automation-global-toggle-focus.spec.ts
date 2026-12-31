import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// 상단 막대의 전체 자동 실행 일시정지 버튼은 데몬 응답을 기다리는 동안 disabled였다. 응답이 몇 ms만 걸려도
// (실제 데몬은 늘 그렇다) 초점이 문서로 빠져, 키보드로 누른 뒤의 다음 키가 버튼에 닿지 않았다.
async function focusToggle(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  // 모의 데몬은 같은 작업 안에서 답해 이 문제가 드러나지 않는다. 실제 데몬처럼 답을 조금 늦추고 요청을 적어 둔다.
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const call = client.automationProviders.bind(client);
    const sent: string[] = (window as unknown as { providerRequests: string[] }).providerRequests = [];
    client.automationProviders = async request => {
      sent.push(request.action);
      const report = await call(request);
      await new Promise(resolve => setTimeout(resolve, 30));
      return report;
    };
  });
  const toggle = page.locator(".automation-global-toggle");
  await toggle.focus();
  await expect(toggle).toBeFocused();
  const settled = async (label: string) => {
    await expect(toggle).toHaveAttribute("aria-label", label);
    await expect(toggle).toHaveAttribute("aria-busy", "false");
  };
  const requests = () => page.evaluate(() => (window as unknown as { providerRequests: string[] }).providerRequests);
  return { toggle, settled, requests };
}

for (const key of ["Enter", "Space"]) {
  test(`${key}로 전체 자동 실행을 일시정지한 뒤에도 초점이 버튼에 남아 같은 키로 바로 재개한다`, async ({ page }) => {
    const { toggle, settled, requests } = await focusToggle(page);
    await page.keyboard.press(key);
    await settled("전체 자동 실행 재개");
    await expect(toggle).toBeFocused();
    await expect(page.locator(".automation-global-badge")).toHaveText("전체 실행 일시정지 중");
    await page.keyboard.press(key);
    await settled("전체 자동 실행 일시정지");
    await expect(toggle).toBeFocused();
    expect(await requests()).toEqual(["read", "pause", "read", "resume"]);
  });
}

test("Enter를 길게 눌러도 일시정지는 한 번만 보내고, 뗀 뒤 다시 누르면 재개한다", async ({ page }) => {
  const { toggle, settled, requests } = await focusToggle(page);
  await page.keyboard.down("Enter");
  await settled("전체 자동 실행 재개");
  // 누르고 있는 동안의 반복 입력: 응답이 끝나 버튼이 다시 눌릴 수 있는 때에 온다.
  for (let repeat = 0; repeat < 3; repeat++) {
    await page.keyboard.down("Enter");
    await page.waitForTimeout(150);
  }
  await page.keyboard.up("Enter");
  expect(await requests()).toEqual(["read", "pause"]);
  await settled("전체 자동 실행 재개");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  await settled("전체 자동 실행 일시정지");
  expect(await requests()).toEqual(["read", "pause", "read", "resume"]);
});
