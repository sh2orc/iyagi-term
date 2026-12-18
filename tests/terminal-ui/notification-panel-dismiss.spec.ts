import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("최신 실패 알림을 Delete로 지우면 이전 항목에 초점을 주되 새 실패로 다시 알리지 않는다", async ({ page }) => {
  await prepare(page);
  const push = (title: string) => page.evaluate(async title => {
    const path = "/src/features/notifications/notificationStore.ts";
    const { useNotificationStore } = await import(path);
    useNotificationStore.getState().push({
      id: title, kind: "mission", missionEvent: "failed", title, detail: null,
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  }, title);
  await push("기존 기록");
  const bell = page.locator(".notif-bell");
  await bell.press("Enter");
  await expect(page.locator(".notif-panel")).toBeVisible();
  const alert = page.locator(".notif-announcements").getByRole("alert");
  await push("첫 번째 실패");
  await expect(alert).toContainText("첫 번째 실패");
  await push("두 번째 실패");
  await expect(alert).toContainText("두 번째 실패");
  const first = page.locator(".notif-item > button").first();
  await page.keyboard.press("ArrowDown");
  await expect(first).toBeFocused();
  await page.keyboard.press("Delete");
  await expect(first).toContainText("첫 번째 실패");
  await expect(first).toBeFocused();
  await expect(alert).toBeEmpty();
});

/**
 * 알림 패널은 벨을 다시 누르거나 항목을 골라야만 닫혀, 터미널 위를 340px 가린 채 남았다 — 터미널을 눌러도,
 * 키보드로 열고 Esc를 눌러도 그대로였다. 이제 바깥을 누르거나 벨·패널에서 Esc를 누르면 닫힌다.
 * 터미널에 초점이 있을 때의 Esc는 셸(에이전트 중단 등)의 것이라 패널이 가로채지 않는다.
 */
test("알림 패널은 바깥을 누르거나 벨에서 Esc를 누르면 닫히고, 패널 안을 누르거나 터미널의 Esc로는 닫히지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => import("/src/features/notifications/notificationStore.ts").then((m) => {
    m.useNotificationStore.getState().push({
      id: "dismiss:1", kind: "intervention", title: "확인 요청", detail: "계속할까요?",
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  }));
  const terminal = page.locator(".xterm-helper-textarea").first();
  const bell = page.locator(".notif-bell");
  const panel = page.locator(".notif-panel");

  await terminal.focus();
  await bell.click();
  await expect(panel).toBeVisible();
  await expect(terminal).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
  // 패널 안(상세 내용 펼치기)을 눌러도 열려 있다.
  await panel.getByRole("button", { name: /상세 내용/ }).click();
  await expect(panel).toContainText("계속할까요?");
  // 터미널을 누르면 닫히고, 그 클릭은 터미널이 그대로 받는다.
  const pane = page.locator(".pane-body").first();
  const bounds = await pane.boundingBox();
  if (!bounds) throw new Error("terminal pane is not visible");
  await pane.click({ position: { x: 10, y: bounds.height - 10 } });
  await expect(panel).toHaveCount(0);
  await expect(terminal).toBeFocused();

  // 키보드로 열고 Esc — 벨이 초점을 지켜 Tab으로 이어 갈 수 있다.
  await bell.focus();
  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(bell).toBeFocused();
});
