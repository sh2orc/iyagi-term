import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test.use({ hasTouch: true });

test("페이지를 오간 뒤 초기화하면 첫 페이지의 검색 칸부터 키보드 탐색을 이어간다", async ({ page, browserName }) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  test.skip(await page.evaluate(() => !("automationHistoryQuery" in window.__mockDaemon!.client)),
    "페이지 조회를 지원하는 데몬에서만 검색과 페이지 이동을 제공한다");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], Array.from({ length: 140 }, (_, i) => ({
      rule_id: "r", session_id: i < 110 ? "session-A" : "session-B",
      event_id: "id-" + i, change: "fired", text: "build " + i, at_ms: 3000 - i,
    })));
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const target = panel.getByRole("combobox", { name: "대상 터미널" });
  const next = panel.getByRole("button", { name: "다음 페이지" });
  const prev = panel.getByRole("button", { name: "이전 페이지" });
  const reset = panel.getByRole("button", { name: "필터 초기화" });
  const search = panel.getByRole("searchbox");
  const first = panel.locator(".automation-history-row").first().locator("code");
  await target.selectOption("session-A");
  await expect(panel).toContainText("110건 일치");
  await next.press("Enter");
  await expect(first).toHaveText("build 50");
  await expect(next).toBeFocused();
  await page.keyboard.press("Space");
  await expect(first).toHaveText("build 100");
  await expect(next).toBeDisabled();
  await expect(next).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await expect(prev).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toHaveText("build 50");
  await expect(prev).toBeFocused();

  await reset.press("Enter");
  await expect(first).toHaveText("build 0");
  await expect(target).toHaveValue("");
  await expect(prev).toBeDisabled();
  await expect(search).toBeFocused();
  await expect(search).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(tab);
  await expect(panel.getByRole("combobox", { name: "상태", exact: true })).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await page.keyboard.type("missing");
  await expect(panel.locator(".automation-empty")).toBeVisible();
  await reset.press("Space");
  await expect(first).toHaveText("build 0");
  await expect(search).toHaveValue("");
  await expect(search).toBeFocused();

  await target.selectOption("session-A");
  await expect(panel).toContainText("110건 일치");
  await reset.tap();
  await expect(panel).toContainText("140건 일치");
  await expect(search).not.toBeFocused();
});

test.describe("최근 기록 키보드 탐색", () => {
  test.use({ hasTouch: false });
  for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 667 }]) {
    test(`${viewport.width}px에서 필터와 첫 기록을 오갈 때 초점 테두리가 잘리지 않는다`, async ({ page, browserName }) => {
      await prepare(page);
      await page.evaluate(() => {
        const client = window.__mockDaemon!.client as MockDaemonClient;
        client.seedAutomationRules([], Array.from({ length: 4 }, (_, i) => ({
          rule_id: "r" + i, name: "빌드 " + i, session_id: "session-" + i,
          change: "fired", event_id: "id-" + i, text: "build " + i, at_ms: 3000 - i,
        })));
      });
      await page.locator(".automation-button").press("Enter");
      const panel = page.locator(".automation-history-disclosure");
      await panel.waitFor();
      await page.setViewportSize(viewport);
      await panel.locator(":scope > summary").press("Enter");
      const first = panel.locator(".automation-history-row").first();
      await expect(first).toBeVisible();
      expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
      const path = await panel.locator("select:enabled, input:enabled, button:enabled, summary").filter({ visible: true }).all();
      const end = first.getByRole("button", { name: /펼치기/ });
      const steps = [];
      for (const item of path) {
        steps.push(item);
        if (await item.and(end).count()) break;
      }
      for (const [key, targets] of [[tab, steps.slice(1)], ["Shift+" + tab, steps.slice(0, -1).reverse()]] as const) {
        for (const target of targets) {
          await page.keyboard.press(key);
          await expect(target).toBeFocused();
          await expect(target).toHaveAccessibleName(/.+/);
          if (!await target.evaluate(el => el.matches("input"))) await expect(target).toHaveCSS("outline-style", "solid");
          const gap = await target.evaluate(el => {
            const style = getComputedStyle(el);
            const ring = style.outlineStyle === "none" ? 0 : parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
            const rect = el.getBoundingClientRect();
            let top = 0, bottom = innerHeight;
            for (let parent = el.parentElement; parent; parent = parent.parentElement) {
              if (getComputedStyle(parent).overflowY === "visible") continue;
              const box = parent.getBoundingClientRect();
              top = Math.max(top, box.top);
              bottom = Math.min(bottom, box.bottom);
            }
            return Math.min(rect.top - top, bottom - rect.bottom) - ring;
          });
          expect.soft(gap, key + " " + target).toBeGreaterThanOrEqual(-0.5);
        }
      }
    });
  }
});
