import { expect, test, type Page } from "@playwright/test";

const firstHost = "Office A";

async function openAndReturn(page: Page, host: string) {
  await page.locator(".mobile-host-card", { hasText: host }).locator("button.primary").click();
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  await page.locator(".mobile-terminal-header button").first().click();
  await expect(page.locator(".mobile-open-terminal", { hasText: host })).toBeFocused();
}

async function openPair(page: Page, secondHost: string) {
  await page.goto("/");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await page.evaluate(([first, second]) => {
    window.__mockHosts!.add("host-a", first);
    window.__mockHosts!.add("host-b", second);
  }, [firstHost, secondHost]);
  await openAndReturn(page, firstHost);
  await openAndReturn(page, secondHost);
}

test.use({ viewport: { width: 320, height: 568 } });

test("긴 세션 목록에서 터미널을 보고 돌아오면 선택한 행의 위치를 유지한다", async ({ page }) => {
  await page.goto("/");
  await page.locator(".mobile-host-card button.primary").first().click();
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const snapshot = client.systemSnapshot.bind(client);
    client.systemSnapshot = async () => {
      const current = await snapshot();
      const session = current.workloads.find(row => row.session_id)!;
      const workloads = Array.from({ length: 40 }, (_, index) => index === 25
        ? { ...session, title: "selected-shell" }
        : { ...session, workload_id: "work-" + index, session_id: "session-" + index, title: "shell " + index });
      return { ...current, workloads };
    };
  });
  const back = page.locator(".mobile-terminal-header button").first();
  await back.click();
  const row = page.locator(".mobile-session-open", { hasText: "selected-shell" });
  await row.evaluate(el => el.scrollIntoView({ block: "center" }));
  const top = await row.evaluate(el => el.getBoundingClientRect().top);
  await row.click();
  await expect(back).toBeVisible();
  await back.click();
  await expect(page.locator(".mobile-open-terminal")).toBeFocused();
  await expect(row).toBeInViewport({ ratio: 1 });
  expect(await row.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);
});

test("좁은 홈에서 헤더와 열린 목록이 본문을 가리지 않고 초점이 있는 항목 전체가 보인다", async ({ page }) => {
  await openPair(page, "Deployment Staging East · Long-running integration environment");
  const pairs = page.locator(".mobile-open-tab");
  for (const [width, height] of [[320, 568], [360, 640], [375, 667], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await expect.poll(() => page.evaluate(() => {
      const rect = (selector: string) => document.querySelector(selector)!.getBoundingClientRect();
      const header = rect(".mobile-home-header");
      const home = rect(".mobile-home");
      const nav = rect(".mobile-open-tabs");
      return header.top >= 0 && header.bottom <= home.top && home.bottom <= nav.top && nav.bottom === innerHeight;
    })).toBe(true);
    await expect(pairs.last()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Shift+Tab");
    await expect(pairs.first().locator("button").last()).toBeFocused();
    await expect(pairs.first()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("Tab");
    await expect(pairs.last().locator(".mobile-open-terminal")).toBeFocused();
    await expect(pairs.last()).toBeInViewport({ ratio: 1 });
  }
});

test("키보드로 열린 목록에서 제거하면 이웃 항목과 홈의 원래 세션으로 이동한다", async ({ page }) => {
  await openPair(page, "Deployment Staging East");
  const first = page.locator(".mobile-open-terminal", { hasText: firstHost });
  const session = page.locator(".mobile-host-card", { hasText: firstHost }).locator(".mobile-session-open");
  await expect(session).toBeVisible();
  await page.keyboard.press("Tab");
  await expect(page.locator(".mobile-open-tabs button").last()).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(first).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-terminal-header small")).toContainText(firstHost);
  await page.locator(".mobile-terminal-header button").first().press("Enter");
  await expect(first).toBeFocused();
  await expect(session).toBeVisible();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  await expect(page.locator(".mobile-open-tabs")).toHaveCount(0);
  await expect(session).toBeFocused();
  await expect(session).toBeInViewport({ ratio: 1 });
});

test("창을 좁혀도 선택한 항목이 보이고 옆 항목의 제거 단추는 한 번에 눌린다", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 667 });
  await openPair(page, "Deployment Staging East");
  const pairs = page.locator(".mobile-open-tab");
  await page.setViewportSize({ width: 320, height: 568 });
  await expect(pairs.last()).toBeInViewport({ ratio: 1 });
  const remove = pairs.first().locator("button").last();
  await expect(remove).toBeInViewport({ ratio: 1 });
  await remove.click();
  await expect(pairs).toHaveCount(1);
  await expect(pairs).toContainText("Deployment Staging East");
});

test.describe("모바일 홈 터치 탐색", () => {
  test.use({ hasTouch: true, isMobile: true });
  for (const [width, height] of [[320, 568], [375, 667]]) {
    test(`${width}px에서 열린 터미널을 터치로 다시 열고 목록에서 제거한다`, async ({ page }) => {
      await page.setViewportSize({ width, height });
      const host = "Deployment Staging East · Long-running integration environment";
      await openPair(page, host);
      const pair = page.locator(".mobile-open-tab").last();
      const tapCenter = async (index: number) => {
        const button = pair.locator("button").nth(index);
        await expect(button).toBeInViewport({ ratio: 1 });
        const box = (await button.boundingBox())!;
        expect(Math.min(box.width, box.height)).toBeGreaterThanOrEqual(44);
        await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
      };
      expect(await page.evaluate(() => [document.documentElement, document.querySelector(".mobile-home")!]
        .map(el => el.scrollWidth - el.clientWidth))).toEqual([0, 0]);
      await tapCenter(0);
      await expect(page.locator(".mobile-terminal-header small")).toContainText(host);
      await page.locator(".mobile-terminal-header button").first().tap();
      await expect(pair).toContainText(host);
      await tapCenter(1);
      await expect(page.locator(".mobile-open-tab")).toHaveCount(1);
      await expect(pair).toContainText(firstHost);
      await expect(pair.locator(".mobile-open-terminal")).toBeFocused({ timeout: 1000 });
      await expect(page.locator(".mobile-terminal-header")).toHaveCount(0);
    });
  }
});

test("목록 오류에서 키보드로 재시도하면 같은 호스트에서 빈 목록을 확인한다", async ({ page }) => {
  await page.addInitScript(() => {
    window.addEventListener("DOMContentLoaded", () => {
      const client = window.__mockDaemon!.client;
      const snapshot = client.systemSnapshot.bind(client);
      client.systemSnapshot = async () => {
        client.systemSnapshot = snapshot;
        throw new Error("snapshot offline");
      };
    }, { once: true });
  });
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  await expect(card.locator(":scope > [role=alert]")).toContainText("snapshot offline");
  const retry = card.locator(":scope > button:not(.primary)");
  await card.locator("button.primary").focus();
  await page.keyboard.press("Tab");
  await expect(retry).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(retry).toHaveCount(0);
  await expect(card.locator(".mobile-session-list [role=status]")).toContainText(/열 수 있는 터미널이 없습니다|No terminals available/);
  await expect(card.getByRole("heading")).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Tab");
  await expect(card.locator("button.primary")).toBeFocused({ timeout: 1000 });
});

test("터미널 생성 대기 중 중복 실행을 막고 실패 뒤 같은 버튼에서 키보드로 다시 연다", async ({ page }) => {
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  const create = card.locator("button.primary");
  await expect(create).toBeVisible();
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const state = { calls: 0, fail: () => {} };
    client.workloadLaunch = request => {
      if (++state.calls > 1) return launch(request);
      return new Promise<never>((_, reject) => {
        state.fail = () => reject(new Error("launch failed"));
      });
    };
    return state;
  });
  await create.press("Enter");
  await expect.poll(() => probe.evaluate(state => state.calls)).toBe(1);
  await expect(create).toHaveAttribute("aria-busy", "true");
  await expect(create).toBeDisabled();
  await expect.soft(create).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await page.keyboard.press("Space");
  expect(await probe.evaluate(state => state.calls)).toBe(1);
  await probe.evaluate(state => state.fail());
  await expect(card.getByRole("alert")).toContainText("launch failed");
  await expect(create).toBeEnabled();
  await expect(create).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  expect(await probe.evaluate(state => state.calls)).toBe(2);
});

test("키보드로 두 터미널을 번갈아 열어도 읽기 상태와 세션별 초안이 유지된다", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  const hosts = [firstHost, "Office B"];
  await page.evaluate(names => {
    names.forEach((name, i) => window.__mockHosts!.add("host-" + i, name));
  }, hosts);
  const editor = page.locator(".mobile-input textarea");
  const back = page.locator(".mobile-terminal-header button").first();
  for (const name of hosts) {
    await page.locator(".mobile-host-card", { hasText: name }).locator("button.primary").click();
    await editor.fill("draft " + name);
    await back.click();
  }
  for (const name of hosts) {
    const entry = page.locator(".mobile-open-terminal", { hasText: name });
    await entry.press("Enter");
    await expect(page.locator(".mobile-terminal-header small")).toContainText(name);
    await expect(editor).toHaveValue("draft " + name);
    await expect(editor).toBeDisabled();
    await expect(back).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Enter");
    await expect(entry).toBeFocused();
    await expect(entry).toBeInViewport({ ratio: 1 });
  }
});
