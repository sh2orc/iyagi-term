import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test.use({ timezoneId: "America/New_York" });

test.describe("한 번 예약의 시간 빠른 선택", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 390, height: 844 } });

  test("390×844에서 네 버튼이 한 줄에 44×44px 이상으로 표시되고 가장자리 터치로 시각을 바꾼다", async ({ page }) => {
    await page.clock.setFixedTime(new Date("2026-01-15T12:00:00-05:00"));
    await page.addInitScript(() => {
      localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    });
    await page.goto("/");
    await expect(page.locator(".mobile-home")).toBeVisible();
    // 세로 홈에는 Workbench 도구 모음이 없으므로 화면을 회전하지 않고 자동 입력을 연다.
    await page.evaluate(async () => {
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.getState().openAutomation();
    });
    const form = page.locator(".automation-form");
    await expect(form).toBeVisible();
    expect(await page.evaluate(() => [innerWidth, innerHeight])).toEqual([390, 844]);
    await form.locator('label:has(input[name="automation-trigger"][value="once"])').tap();
    const presets = form.locator("#automation-once ~ .automation-presets");
    await presets.scrollIntoViewIfNeeded();
    for (const [name, time] of [
      ["+1분", "12:01"], ["+5분", "12:05"], ["+30분", "12:30"], ["+1시간", "13:00"],
    ]) {
      const button = presets.getByRole("button", { name, exact: true });
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.width, name).toBeGreaterThanOrEqual(44);
      expect(box.height, name).toBeGreaterThanOrEqual(44);
      expect(box.height).toBe((await presets.boundingBox())!.height);
      await page.touchscreen.tap(box.x + box.width / 2, box.y + 2);
      await expect(form.locator("#automation-once")).toHaveValue("2026-01-15T" + time);
    }
    expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(390);
  });
});

test("320×667에서 한 번 예약이 거부되면 제출 버튼에서 바로 다시 시도한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const mock = await page.evaluateHandle(async () => {
    const path = "/src/features/daemon/client.ts";
    const { RpcClientError } = await import(path);
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const create = client.scheduleCreate.bind(client);
    let release!: () => void;
    let calls = 0;
    client.scheduleCreate = async params => {
      if (++calls === 1) {
        await new Promise<void>(resolve => { release = resolve; });
        throw new RpcClientError("BUSY", "예약 거부", true);
      }
      return create(params);
    };
    return { release: () => release(), count: () => calls };
  });
  await page.locator(".automation-button").press("Enter");
  const form = page.locator(".automation-form");
  await expect(form).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await form.locator('input[name="automation-trigger"][value="once"]').press("Space");
  await form.locator("#automation-once ~ .automation-presets").getByText("+1시간", { exact: true }).press("Enter");
  const time = form.locator("#automation-once");
  const picked = await time.inputValue();
  const text = form.locator("#automation-text");
  await text.fill("모의 예약");
  const submit = form.locator('button[type="submit"]');
  await submit.press("Enter");
  await expect(submit).toBeDisabled();
  await expect(submit).toBeFocused();
  await page.keyboard.press("Enter");
  expect(await mock.evaluate(m => m.count())).toBe(1);
  await mock.evaluate(m => m.release());
  await expect(form.getByRole("alert")).toContainText("예약 거부");
  await expect(text).toHaveValue("모의 예약");
  await expect(time).toHaveValue(picked);
  await expect(submit).toBeEnabled();
  await expect(submit).toBeFocused();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Space");
  await expect(page.locator(".automation-once-status")).toBeFocused();
  await expect(form.getByRole("alert")).toHaveCount(0);
  expect(await mock.evaluate(m => m.count())).toBe(2);
  expect(await page.evaluate(async () => (await window.__mockDaemon!.client.scheduleList()).length)).toBe(1);
});

test("두 번째 1시 10분에 직접 입력한 1시 30분은 20분 뒤로 예약한다", async ({ page }) => {
  const now = Date.parse("2026-11-01T01:10:00-05:00");
  await page.clock.setFixedTime(now);
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".automation-button").click();
  await page.locator('label:has(input[name="automation-trigger"][value="once"])').click();
  await page.locator("#automation-text").fill("echo later");
  await page.locator("#automation-once").fill("2026-11-01T01:30");
  expect(await page.locator("#automation-once-picked").innerText()).toContain("GMT-05:00");
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-once-row")).toContainText("echo later");
  const times = await page.evaluate(async () => (await window.__mockDaemon!.client.scheduleList()).map(item => item.fire_at_ms));
  expect(times).toEqual([now + 20 * 60_000]);
});

test("서머타임 종료로 1시 30분이 반복돼도 +1시간 예약은 한 시간 뒤에 등록한다", async ({ page }) => {
  await page.clock.setFixedTime(new Date("2026-11-01T01:30:00-04:00"));
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.locator(".automation-button").click();
  await page.locator('label:has(input[name="automation-trigger"][value="once"])').click();
  await page.locator("#automation-text").fill("echo scheduled");
  const picked = page.locator("#automation-once-picked");
  await page.locator("#automation-once").fill("2026-11-01T01:30");
  const first = await picked.innerText();
  await page.locator("#automation-once ~ .automation-presets").getByText("+1시간", { exact: true }).click();
  await expect(page.locator("#automation-once")).toHaveValue("2026-11-01T01:30");
  const second = await picked.innerText();
  expect(second).not.toBe(first);
  expect(first).toContain("GMT-04:00");
  expect(second).toContain("GMT-05:00");
  await page.locator('.automation-form button[type="submit"]').click();
  await expect(page.locator(".automation-once-row")).toContainText("echo scheduled");
  const times = await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    return (await client.scheduleList()).map(item => item.fire_at_ms);
  });
  expect(times).toEqual([Date.parse("2026-11-01T01:30:00-05:00")]);
});
