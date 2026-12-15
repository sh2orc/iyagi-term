import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test.use({ viewport: { width: 620, height: 720 } });

test("remote host statuses remain visible in a narrow window with long names", async ({ page }) => {
  await prepare(page);
  const names = ["Alpha development host", "Beta build host", "verylonghostname".repeat(8)];
  await page.evaluate((hostNames) => {
    hostNames.forEach((name, index) => window.__mockHosts!.add(String(index + 1).repeat(64), name));
  }, names);

  const bar = page.locator(".hosts-status");
  await expect(bar.locator("span")).toHaveCount(4, { timeout: 10_000 }); // local plus three remote hosts
  for (const name of names) await expect(bar.getByText(name, { exact: false })).toBeVisible();

  const layout = await bar.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return {
      width: element.clientWidth,
      scrollWidth: element.scrollWidth,
      items: [...element.querySelectorAll("span")].map((item) => {
        const rect = item.getBoundingClientRect();
        return { left: rect.left - box.left, right: rect.right - box.right, width: item.clientWidth, scrollWidth: item.scrollWidth };
      }),
    };
  });
  expect(layout.scrollWidth).toBeLessThanOrEqual(layout.width + 1);
  for (const item of layout.items) {
    expect(item.left).toBeGreaterThanOrEqual(-1);
    expect(item.right).toBeLessThanOrEqual(1);
    expect(item.scrollWidth).toBeLessThanOrEqual(item.width + 1);
  }
});

test.describe("모바일 호스트 연결 진단", () => {
  test.use({ viewport: { width: 320, height: 568 }, isMobile: true, hasTouch: true, locale: "ko-KR" });

  test("등록된 호스트의 긴 IPv6 주소와 포트가 말줄임 없이 보인다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    const address = "[fd7a:115c:a1e0:abcd:1234:5678:90ab:cdef]:47391";
    await page.evaluate(addr => window.__mockHosts!.add("ab".repeat(32), "Build", addr), address);
    await home.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const detail = home.locator(".host-row-main small", { hasText: address });
    await expect(detail).toHaveText(address);
    for (const width of [320, 360, 390]) {
      await page.setViewportSize({ width, height: 640 });
      await detail.scrollIntoViewIfNeeded();
      expect(await detail.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px 주소 잘림`).toBeLessThanOrEqual(1);
      expect(await home.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await expect(detail).toBeInViewport({ ratio: 1 });
    }
  });

  test("호스트 조회 오류에 긴 식별자가 있어도 가로 스크롤 없이 재시도할 수 있다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    const card = home.locator(".mobile-host-card").first();
    await expect(card).toBeVisible();
    const message = "Host unavailable: " + "ab".repeat(32);
    await page.evaluate(error => {
      const client = window.__mockDaemon!.client;
      const snapshot = client.systemSnapshot.bind(client);
      client.systemSnapshot = async () => {
        client.systemSnapshot = snapshot;
        throw new Error(error);
      };
      document.dispatchEvent(new Event("visibilitychange"));
    }, message);
    const alert = card.getByRole("alert");
    await expect(alert).toHaveText(message);
    const retry = card.getByRole("button", { name: "재시도", exact: true });
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 568 });
      expect(await home.evaluate(el => el.scrollWidth - el.clientWidth), `${width}px 홈 가로 넘침`).toBeLessThanOrEqual(1);
      await expect(alert).toBeInViewport({ ratio: 1 });
      await expect(retry).toBeInViewport({ ratio: 1 });
    }
    await retry.tap();
    await expect(alert).toHaveCount(0);
  });

  test("공백 없는 긴 호스트명이 있어도 진단 결과와 다시 연결 버튼이 화면 안에 남는다", async ({ page }) => {
    await page.goto("/");
    const home = page.locator(".mobile-home");
    await expect(home).toBeVisible();
    const id = "cd".repeat(32);
    const name = "productionBuildRunnerSouthKoreaEnterpriseIntegration";
    await page.evaluate(({ id, name }) => {
      window.__mockHosts!.add(id, name);
      window.__mockHosts!.setConnected(id, false);
    }, { id, name });
    const header = home.locator(".mobile-host-card header", { hasText: name });
    await expect(header.getByRole("heading")).toHaveText(name);
    await home.getByRole("button", { name: "호스트 관리", exact: true }).tap();
    const row = home.locator(`.host-row[data-host-id="${id}"]`);
    await row.getByRole("button", { name: /연결 진단/ }).tap();
    const report = row.locator(".host-probe");
    const retry = report.getByRole("button", { name: "다시 연결" });
    await expect(report).toContainText("터미널 연결이 일부 끊어졌습니다");

    for (const [width, height] of [[320, 568], [360, 640], [375, 667]]) {
      await page.setViewportSize({ width, height });
      const overflow = await home.evaluate(el => el.scrollWidth - el.clientWidth);
      expect(overflow, `${width}px 호스트 상세 가로 넘침`).toBeLessThanOrEqual(1);
      await report.scrollIntoViewIfNeeded();
      await expect(report).toBeInViewport({ ratio: 0.99 });
      await expect(retry).toBeInViewport({ ratio: 1 });
    }

    await page.evaluate(id => window.__mockHosts!.setConnected(id, true), id);
    await retry.tap();
    await expect(report).toContainText("데몬이 응답했습니다.");
    await expect(retry).toHaveCount(0);
    await report.getByRole("button", { name: "진단 닫기" }).tap();
    await expect(report).toHaveCount(0);
  });
});
