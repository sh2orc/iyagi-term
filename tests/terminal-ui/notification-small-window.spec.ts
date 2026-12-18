import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 알림 패널은 벨의 오른쪽 끝에 맞춰 왼쪽으로 펼친다. 벨은 상단 도구의 맨 왼쪽이라, 창이 좁으면 알림 종류와 제목 앞부분이 창 밖으로
 * 잘렸고(640px 창에서 67px, 원격 호스트를 고르면 143px) 낮은 창에서는 아래가 잘렸다. 도구 폭은 언어·호스트·창 폭에 따라
 * 오르내려서 영어에서는 1000px 창에서도 잘렸다.
 */

const REMOTE = "a".repeat(64);

/** 패널을 최대 높이까지 채울 알림 12개와 원격 호스트 하나를 두고 패널을 연다. */
async function openPanel(page: Page, language: "ko" | "en"): Promise<void> {
  await prepare(page);
  await page.evaluate(async ({ language, host }) => {
    const load = (path: string) => import(path);
    (await load("/src/i18n/index.ts")).useI18nStore.setState({ language });
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    for (let i = 0; i < 12; i += 1) {
      useNotificationStore.getState().push({
        id: `n${i}`, kind: "workload-finished", title: `npm test ${i}`, detail: null, at: new Date().toISOString(), sessionId: null, acknowledged: true,
      });
    }
    window.__mockHosts!.add(host, "Mac mini");
  }, { language, host: REMOTE });
  await page.locator(".notif-bell").press("Enter");
  await expect(page.locator(".notif-item")).toHaveCount(12);
}

for (const language of ["ko", "en"] as const) {
  test(`알림 패널은 창 크기와 고른 호스트가 무엇이든 벨 아래, 창 안에 있다 (${language})`, async ({ page }) => {
    await openPanel(page, language);
    const wrong: string[] = [];
    for (const host of ["local", REMOTE]) {
      await page.locator(".top-actions .host-select").selectOption(host);
      // 글자 단추와 호스트 칸은 780·900px에서 줄어든다 — 그 앞뒤가 벨이 가장 왼쪽에 오는 자리다.
      for (const [width, height] of [[640, 400], [780, 500], [781, 500], [900, 600], [901, 600], [1000, 600], [1280, 800]]) {
        await page.setViewportSize({ width, height });
        const { panel, bell } = await page.evaluate(() => ({
          panel: document.querySelector(".notif-panel")!.getBoundingClientRect().toJSON(),
          bell: document.querySelector(".notif-bell")!.getBoundingClientRect().toJSON(),
        })) as Record<"panel" | "bell", DOMRect>;
        const inside = Math.min(panel.left, width - panel.right, height - panel.bottom) >= 7;
        const underBell = panel.left <= bell.left && panel.right >= bell.right && panel.top >= bell.bottom && panel.top - bell.bottom <= 12;
        // 자리가 있으면 예전처럼 벨의 오른쪽 끝에 맞춘다.
        const aligned = bell.right < panel.width + 8 || Math.abs(panel.right - bell.right) < 1;
        if (!inside || !underBell || !aligned) wrong.push(`${width}×${height} ${host.slice(0, 9)}: ${Math.round(panel.left)}~${Math.round(panel.right)}, 아래 ${Math.round(panel.bottom)}`);
      }
    }
    expect(wrong).toEqual([]);
  });
}

test("작은 창에서 200% 확대해도 알림 시각과 마지막 항목을 읽을 수 있다", async ({ page }) => {
  await openPanel(page, "ko");
  await page.setViewportSize({ width: 640, height: 400 });
  await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
  const panel = page.locator(".notif-panel");
  await expect(panel).toBeInViewport({ ratio: 1 });
  const last = panel.locator(".notif-item").last();
  await last.scrollIntoViewIfNeeded();
  for (const part of [".notif-kind", ".notif-title", ".notif-at"]) {
    await expect(last.locator(part)).toBeInViewport({ ratio: 1 });
  }
  expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
});

test("작은 창에서 알림 패널이 초안 복사 오류를 가리지 않고 재시도와 닫기가 가능하다", async ({ page }) => {
  await openPanel(page, "ko");
  await page.setViewportSize({ width: 640, height: 400 });
  await page.evaluate(async () => {
    let first = true;
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async () => {
        if (first) {
          first = false;
          throw new DOMException("Denied", "NotAllowedError");
        }
      },
    });
    const path = "/src/features/notifications/notificationStore.ts";
    const { useNotificationStore } = await import(path);
    useNotificationStore.getState().push({
      id: "draft", kind: "automation", title: "테스트", detail: "초안: run the tests", draftText: "run the tests",
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  });
  const copy = page.locator(".notif-action").first();
  await copy.press("Enter");
  const toast = page.locator(".toast");
  await expect(toast).toHaveRole("status");
  await expect(toast).toHaveAttribute("aria-atomic", "true");
  const dismiss = toast.getByRole("button");
  await expect(dismiss).toHaveAccessibleName(/초안을 복사하지 못했습니다.*복사하세요.*알림 닫기/);
  expect(await page.evaluate(() => document.getSelection()?.toString())).toBe("run the tests");
  expect(await dismiss.evaluate(button => {
    const range = document.createRange();
    range.selectNodeContents(button);
    const line = range.getClientRects()[0];
    return document.elementFromPoint(line.left + 2, line.top + line.height / 2) === button;
  })).toBe(true);
  await expect(copy).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(toast).toContainText("초안을 복사했습니다");
  await dismiss.click();
  await expect(toast).toHaveCount(0);
});
