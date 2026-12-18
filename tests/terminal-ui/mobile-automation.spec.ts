import { expect, test } from "@playwright/test";
import type { AutomationProviderRequest } from "../../src/generated/AutomationProviderRequest";

test.use({ isMobile: true, hasTouch: true });

async function openMobileHome(page: import("@playwright/test").Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  await expect(card.locator(".mobile-automation")).toBeVisible();
  return card;
}

test("phone: pauses and resumes all auto input once without duplicate taps", async ({ page }) => {
  const card = await openMobileHome(page);
  const requests = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const original = client.automationProviders!.bind(client);
    const calls: AutomationProviderRequest[] = [];
    client.automationProviders = async request => {
      calls.push(request);
      if (request.action === "pause") {
        await new Promise<void>(resolve => {
          (window as unknown as { __releaseAutomation: () => void }).__releaseAutomation = resolve;
        });
      }
      return original(request);
    };
    return calls;
  });
  try {
    const pause = card.getByRole("button", { name: "자동 입력 모두 일시정지 · 이 컴퓨터" });
    await expect(pause).toBeEnabled();
    await pause.tap();
    await expect(card.locator(".mobile-automation")).toHaveAttribute("aria-busy", "true");
    await expect.poll(() => page.evaluate(() =>
      typeof (window as unknown as { __releaseAutomation?: () => void }).__releaseAutomation)).toBe("function");
    await card.getByRole("button", { name: "변경 중… · 이 컴퓨터" })
      .evaluate(button => { button.click(); button.click(); });
    await page.evaluate(() => (window as unknown as { __releaseAutomation: () => void }).__releaseAutomation());
    await expect(card.locator(".mobile-automation").getByRole("status")).toContainText("모든 자동 전송 일시정지됨");
    const resume = card.getByRole("button", { name: "자동 입력 모두 재개 · 이 컴퓨터" });
    await expect(resume).toBeEnabled();
    await resume.tap();
    await expect(card.locator(".mobile-automation").getByRole("status")).toContainText("자동 전송 허용 중");
    expect((await requests.jsonValue()).filter(request => request.action !== "read")).toEqual([
      { action: "pause", revision: 0 },
      { action: "resume", revision: 1 },
    ]);
    const buttons = page.locator(".mobile-home button:visible");
    for (let index = 0; index < await buttons.count(); index++) {
      const bounds = await buttons.nth(index).boundingBox();
      expect(bounds?.height, await buttons.nth(index).textContent()).toBeGreaterThanOrEqual(44);
    }
  } finally {
    await requests.dispose();
  }
});

test("phone: keeps the person's pause intent when another device paused first", async ({ page }) => {
  const card = await openMobileHome(page);
  const pause = card.getByRole("button", { name: "자동 입력 모두 일시정지 · 이 컴퓨터" });
  await expect(pause).toBeEnabled();
  await page.evaluate(() => window.__mockDaemon!.client.automationProviders!({ action: "pause", revision: 0 }));
  await expect(card.locator(".mobile-automation").getByRole("status")).toContainText("자동 전송 허용 중");
  await pause.tap();
  await expect(card.locator(".mobile-automation").getByRole("status")).toContainText("모든 자동 전송 일시정지됨");
  expect(await page.evaluate(() => window.__mockDaemon!.client.automationProviders!({ action: "read" }))).toMatchObject({
    paused: true, revision: 1,
  });
});

test("phone: offers an in-place retry when auto-input status cannot be read", async ({ page }) => {
  await page.addInitScript(() => {
    window.addEventListener("DOMContentLoaded", () => {
      const client = window.__mockDaemon!.client;
      const original = client.automationProviders!.bind(client);
      let fail = true;
      client.automationProviders = async request => {
        if (fail && request.action === "read") throw new Error("offline: " + "a".repeat(64) + ".example.org");
        return original(request);
      };
      (window as unknown as { __repairAutomation: () => void }).__repairAutomation = () => { fail = false; };
    }, { once: true });
  });
  const card = await openMobileHome(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(card.locator(".mobile-automation [role=alert]")).toContainText("offline");
  const retry = card.getByRole("button", { name: "재시도 · 이 컴퓨터" });
  await expect(retry).toBeEnabled();
  expect(await page.locator(".mobile-home").evaluate(home => home.scrollWidth - home.clientWidth)).toBe(0);
  await expect(card.locator("button.primary")).toBeInViewport({ ratio: 1 });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => (window as unknown as { __repairAutomation: () => void }).__repairAutomation());
  await retry.tap();
  await expect(card.locator(".mobile-automation").getByRole("status")).toContainText("자동 전송 허용 중");
  await expect(card.getByRole("button", { name: "자동 입력 모두 일시정지 · 이 컴퓨터" })).toBeEnabled();
});

for (const offline of [false, true]) {
  test(`재개 응답 유실 후 ${offline ? "상태 확인 실패를 알리고 재조회한다" : "실제 자동 전송 상태를 복원한다"}`, async ({ page, browserName }) => {
    const card = await openMobileHome(page);
    await page.setViewportSize({ width: 320, height: 667 });
    const group = card.getByRole("group", { name: "자동 입력" });
    const button = group.getByRole("button");
    const status = group.getByRole("status");
    await expect(button).toBeEnabled();
    await card.locator("button.primary").press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await expect(button).toBeFocused();
    await page.keyboard.press("Space");
    await expect(status).toHaveText("모든 자동 전송 일시정지됨");

    const calls = await page.evaluateHandle(failRead => {
      const client = window.__mockDaemon!.client;
      const original = client.automationProviders!.bind(client);
      const actions: string[] = [];
      client.automationProviders = async request => {
        actions.push(request.action);
        if (failRead && actions.length === 3) throw new Error("offline");
        const result = await original(request);
        if (request.action === "resume") throw new Error("connection lost");
        return result;
      };
      return actions;
    }, offline);
    await page.keyboard.press("Enter");
    if (offline) {
      await expect(status).toHaveText("상태 확인 필요");
      await expect(group.getByRole("alert")).toContainText("상태를 불러오지 못했습니다");
      await expect(button).toHaveAccessibleName("재시도 · 이 컴퓨터");
      await expect(button).toBeFocused();
      await page.keyboard.press("Space");
    }
    await expect(status).toHaveText("자동 전송 허용 중");
    await expect(group.getByRole("alert")).toHaveCount(0);
    await expect(button).toHaveAccessibleName("자동 입력 모두 일시정지 · 이 컴퓨터");
    await expect(button).toBeFocused();
    await expect(button).toBeInViewport({ ratio: 1 });
    expect(await calls.jsonValue()).toEqual(["read", "resume", "read", ...(offline ? ["read"] : [])]);
  });
}
