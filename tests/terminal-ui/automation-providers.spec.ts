import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("전체 실행을 키보드로 멈추고 제공자 장애와 비용·추적 기록을 확인한 후 재개한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 510 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationProviders.bind(client);
    client.automationProviders = async request => {
      const report = await read(request);
      const provider_id = "123abc456def7890";
      report.providers = [{ provider_id, label: "API_KEY=should-stay-hidden", requests: 5, errors: 3,
        elapsed_ms: 1200, input_tokens: 48, output_tokens: 12, token_samples: 2, cost_microusd: 353,
        cost_samples: 1, consecutive_failures: 3, open_until_ms: Date.now() + 60000,
        last_outcome: "timeout", in_flight: 0 }];
      report.recent.push({ provider_id, request_id: "061d8204-9881-4f0f-8768-5b3d10d98a10",
        correlation_id: "invalid-should-stay-hidden", elapsed_ms: 500, attempt: 1,
        outcome: "timeout", fallback: true, at_ms: Date.now() });
      return report;
    };
  });
  await page.locator(".automation-button").click();
  const panel = page.getByRole("region", { name: "제공자 상태와 요청 기록" });
  const pause = panel.getByRole("button", { name: "전체 자동 실행 일시정지" });
  await expect(pause).toHaveAttribute("aria-disabled", "false");
  await pause.press("Enter");
  const resume = panel.getByRole("button", { name: "전체 자동 실행 재개" });
  await expect(resume).toBeFocused();
  await expect(panel.locator("[aria-live]")).toContainText("일시정지 중");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(panel.getByRole("button", { name: "제공자 상태 새로고침" })).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(panel.locator("summary")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(panel).toContainText("연속 장애로 요청 중지");
  await expect(panel).toContainText("240 ms");
  await expect(panel).toContainText("48 / 12");
  await expect(panel).toContainText("$0.000353");
  await expect(panel).toContainText("대체 제공자");
  await expect(panel).toContainText("061d8204-9881-4f0f-8768-5b3d10d98a10");
  await expect(panel).not.toContainText("should-stay-hidden");
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await resume.press("Space");
  await expect(pause).toBeFocused();
  await expect(panel.getByRole("list")).toContainText("전체 실행 재개됨");
  expect(await page.evaluate(async () => (await window.__mockDaemon!.client.automationProviders!({ action: "read" })).revision)).toBe(2);
});

test("응답 유실 후 전체 실행 요청을 반복하지 않고 상태를 다시 읽는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const call = client.automationProviders.bind(client);
    client.automationProviders = async request => {
      const result = await call(request);
      if (request.action === "pause") {
        document.body.dataset.pauseCalls = String(Number(document.body.dataset.pauseCalls ?? 0) + 1);
        throw new Error("password=never-print-this");
      }
      return result;
    };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-providers");
  const pause = panel.getByRole("button", { name: "전체 자동 실행 일시정지" });
  await expect(pause).toHaveAttribute("aria-disabled", "false");
  await pause.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("상태를 확인할 수 없습니다");
  await expect(panel).not.toContainText("never-print-this");
  await pause.press("Enter");
  await panel.locator("summary").press("Enter");
  await panel.getByRole("button", { name: "제공자 상태 새로고침" }).press("Enter");
  await expect(panel.getByRole("button", { name: "전체 자동 실행 재개" })).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-pause-calls", "1");
});

for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 667 }]) {
  test(`${viewport.width}px에서 제공자 첫 조회 실패 후 키보드로 상태와 요청 기록을 복구한다`, async ({ page, browserName }) => {
    await prepare(page);
    const mock = await page.evaluateHandle(() => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const read = client.automationProviders.bind(client);
      // 개발 모드에서 마운트 효과가 반복되어도 사용자가 재시도하기 전까지 실패시킨다.
      const state = { offline: true, reads: 0 };
      client.automationProviders = async request => {
        state.reads++;
        if (state.offline) throw new Error("private-provider-error");
        const report = await read(request);
        const provider_id = "123abc456def7890";
        report.providers = [{ provider_id, label: "검토 제공자", requests: 5, errors: 0,
          elapsed_ms: 1200, input_tokens: 48, output_tokens: 12, token_samples: 2, cost_microusd: 353,
          cost_samples: 1, consecutive_failures: 0, open_until_ms: null, last_outcome: "success", in_flight: 0 }];
        report.recent.push({ provider_id, request_id: "061d8204-9881-4f0f-8768-5b3d10d98a10",
          correlation_id: "061d8204-9881-4f0f-8768-5b3d10d98a11", elapsed_ms: 240, attempt: 1,
          outcome: "success", fallback: false, at_ms: Date.now() });
        return report;
      };
      return state;
    });
    await page.locator(".automation-button").press("Enter");
    const panel = page.getByRole("region", { name: "제공자 상태와 요청 기록" });
    await panel.waitFor();
    await page.setViewportSize(viewport);
    const error = panel.getByRole("alert");
    const retry = panel.getByRole("button", { name: "제공자 상태 새로고침" });
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await expect(error).toContainText("상태를 확인할 수 없습니다");
    await expect(panel).not.toContainText("private-provider-error");
    await panel.getByRole("button", { name: "전체 자동 실행 일시정지" }).press(tab);
    await expect(retry).toBeFocused();
    await expect(retry).toHaveAccessibleDescription(/새로고침/);
    await expect(error).toBeInViewport({ ratio: 0.99 });
    await expect(retry).toBeInViewport({ ratio: 0.99 });
    const before = await mock.evaluate(state => { state.offline = false; return state.reads; });
    await page.keyboard.press("Enter");
    await expect(error).toHaveCount(0);
    await expect(retry).toBeFocused();
    await expect(panel).toContainText("전체 실행 허용");
    expect(await mock.evaluate(state => state.reads)).toBe(before + 1);
    await page.keyboard.press(tab);
    await expect(panel.locator("summary")).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("article")).toContainText("검토 제공자");
    await expect(panel.getByRole("article")).toContainText("240 ms");
    await expect(panel.getByRole("list")).toContainText("061d8204-9881-4f0f-8768-5b3d10d98a10");
    expect(await panel.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(viewport.width);
  });
}
