import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("포인터가 머무는 동안 탭 이름이 바뀌면 툴팁을 갱신하고 짧아지면 제거한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const rename = (title: string) => page.evaluate(async title => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    state.renameTab(state.activeTabId!, title);
  }, title);
  const name = page.locator(".tab-title").first();
  const long = "배포 전 빌드 결과와 통합 테스트 실패 원인 및 수정 내역 검토";
  await rename(long);
  await expect(name).toHaveText(long);
  await name.hover({ position: { x: 3, y: 5 } });
  await expect(name).toHaveAttribute("title", long);
  const updated = long + " 완료";
  await rename(updated);
  await expect(name).toHaveText(updated);
  await expect(name).toHaveAttribute("title", updated, { timeout: 1500 });
  await rename("완료");
  await expect(name).toHaveText("완료");
  await expect(name).not.toHaveAttribute("title");
});

/**
 * AI 작업 탭 이름은 목표 첫 줄 48자까지라, 탭 하나가 막대(1100px 창에서 622px)의 대부분을 차지해 옆 터미널 탭을
 * 밖으로 밀어냈다 — 그 탭은 이름이 사라지고 "· 705 MiB ×"만 보였다. 이제 이름은 폭 상한에서 말줄임되고,
 * 잘린 이름만 마우스를 올리면 툴팁으로 끝까지 읽는다.
 */
test("긴 AI 작업 탭 이름은 말줄임되어 다른 탭을 밀어내지 않고, 잘린 이름만 툴팁으로 끝까지 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const title = "결제 모듈의 환불 처리 오류를 고치고 실패하는 경우마다 회귀 테스트를 추가한 뒤 문서를";
  await page.evaluate((name) => import("/src/features/missions/store.ts").then((m) => m.openMissionTabAndSync("m-long", name)), title);
  const tabs = page.locator(".tab");
  await expect(tabs).toHaveCount(2);

  // 막대가 넘치지 않고 첫 탭의 이름이 막대 안에 보인다.
  const layout = await page.evaluate(() => {
    const bar = document.querySelector<HTMLElement>(".tab-bar")!;
    const first = document.querySelector<HTMLElement>(".tab .tab-title")!.getBoundingClientRect();
    const barBox = bar.getBoundingClientRect();
    return { overflow: bar.scrollWidth - bar.clientWidth, firstInside: first.left >= barBox.left && first.right <= barBox.right };
  });
  expect(layout).toEqual({ overflow: 0, firstInside: true });
  const names = page.locator(".tab .tab-title");
  expect(await names.nth(1).evaluate((name) => name.scrollWidth > name.clientWidth)).toBe(true);
  // 이름은 화면에서만 줄었다 — 탭 내용(보조 기술이 읽는 이름)은 그대로다.
  await expect(tabs.nth(1)).toContainText(title);

  await names.nth(1).hover();
  await expect(names.nth(1)).toHaveAttribute("title", title);
  // 다 보이는 이름은 툴팁을 덮어쓰지 않는다(탭의 활동 툴팁이 그대로 보인다).
  await names.nth(0).hover();
  await expect(names.nth(0)).not.toHaveAttribute("title");
});
