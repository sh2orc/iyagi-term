import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 터미널의 벨(BEL)과 데스크톱 알림 시퀀스(OSC 9, OSC 777 notify)가 보고 있지 않은 터미널에서 오면 알림센터·탭의
 * "확인 필요" 배지로 온다. 예전에는 xterm이 버려 훅이 없는 CLI나 `make; tput bel`이 다른 탭에서 불러도 몰랐다.
 * 제목을 끝내는 BEL, 진행률(OSC 9;4), 보고 있는 터미널의 벨, 재접속 재생 속 지난 벨은 조용하다.
 */

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return Object.values(s.panes).find((pane) => pane.sessionId)?.sessionId ?? null;
  })`);
}

async function emit(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text });
}

/** 알림센터 항목의 [제목, 설명] — 최신이 앞. */
function notices(page: Page): Promise<Array<[string, string | null]>> {
  return page.evaluate(`import("/src/features/notifications/notificationStore.ts").then((m) =>
    m.useNotificationStore.getState().items.map((item) => [item.title, item.detail]))`);
}

/** 출력이 xterm까지 갔는지 기다릴 표지 — 화면 글자를 직접 읽을 수 없어(캔버스) 잠시 쉰다. */
const settle = (page: Page) => page.waitForTimeout(400);

test("다른 탭의 벨·OSC 9는 알림센터와 탭 배지로 오고, 제목·진행률·보고 있는 터미널의 벨은 조용하다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  // 붙는 중에 낸 출력은 저널 재생으로 들어와 (맞게) 조용하다 — live가 된 뒤에 낸다.
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  const badge = tabs.nth(0).locator(".tab-badge-intervention");
  const count = page.locator(".notif-bell .notif-count");

  // 제목(OSC 0, BEL로 끝난다)·진행률(OSC 9;4)·보통 출력은 부르지 않는다.
  await emit(page, sessionId, "\x1b]0;빌드 창\x07\x1b]9;4;1;50\x07compiling\r\n");
  await settle(page);
  expect(await notices(page)).toEqual([]);
  await expect(badge).toHaveCount(0);

  await emit(page, sessionId, "done\x07\r\n");
  await expect(count).toHaveText("1");
  await expect(badge).toBeVisible();
  const [[title, detail]] = await notices(page);
  expect([title, detail]).toEqual(["빌드 창", "터미널이 벨을 울렸습니다"]);
  // 항목은 "알림"과 그 터미널 이름으로 보인다(설명은 "상세 내용"에 접혀 있다).
  await page.locator(".notif-bell").click();
  await expect(page.locator(".notif-panel .notif-item")).toContainText(/알림.*빌드 창/);
  await page.locator(".notif-bell").click();

  // 와 보기 전에는 거듭 울려도 하나다.
  await emit(page, sessionId, "\x07\x1b]9;두 번째\x07");
  await settle(page);
  expect(await notices(page)).toHaveLength(1);

  // 그 탭에 가면 배지가 꺼지고, 보고 있는 터미널의 벨은 조용하다.
  await tabs.nth(0).click();
  await expect(badge).toHaveCount(0);
  await emit(page, sessionId, "\x07");
  await settle(page);
  expect(await notices(page)).toHaveLength(1);

  // 다시 떠나 있으면 OSC 9 문구가 그대로 온다.
  await tabs.nth(1).click();
  await emit(page, sessionId, "\x1b]9;빌드 완료\x07");
  await expect.poll(() => notices(page)).toHaveLength(2);
  expect((await notices(page))[0][1]).toBe("빌드 완료");
  await expect(badge).toBeVisible();
});

test("재접속 재생 속 지난 벨은 다시 알리지 않고, 재접속 뒤 새 벨은 알린다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  // 붙는 중에 낸 출력은 저널 재생으로 들어와 (맞게) 조용하다 — live가 된 뒤에 낸다.
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  // 창이 앞에 없다 — 보고 있는 터미널이어도 알린다(재생이 다시 울리면 드러난다).
  await page.evaluate(() => { document.hasFocus = () => false; });
  await emit(page, sessionId, "old bell\x07\r\n");
  await expect.poll(() => notices(page)).toHaveLength(1);
  await page.evaluate(`import("/src/features/notifications/notificationStore.ts").then((m) => m.useNotificationStore.getState().clear())`);

  // 그룹을 지웠다가 새 탭에서 다시 열면 저널을 처음부터 재생한다.
  await page.getByRole("button", { name: /^(Layout|배치 편집)$/ }).click();
  await page.getByRole("button", { name: /^(Delete group|그룹 삭제)/ }).click();
  await page.locator("[data-layout-roster-session]").filter({ has: page.getByRole("button", { name: /Open in new tab|새 탭에서 열기/ }) })
    .getByRole("button").click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  expect(await firstSession(page)).toBe(sessionId);
  await settle(page);
  expect(await notices(page)).toEqual([]);

  await emit(page, sessionId, "new bell\x07\r\n");
  await expect.poll(() => notices(page)).toHaveLength(1);
});
