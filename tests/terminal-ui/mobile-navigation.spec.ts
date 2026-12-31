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

for (const back of [false, true]) {
  test(`Enter를 길게 눌러도 ${back ? "홈으로 복귀한 뒤" : "열린 터미널로 이동한 뒤"} 반대 동작이 실행되지 않는다`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await openPair(page, "Office B");
    const entry = page.locator(".mobile-open-terminal", { hasText: "Office B" });
    const home = page.locator(".mobile-terminal-header button").first();
    if (back) await entry.press("Enter");
    await expect(back ? home : entry).toBeFocused();
    await page.keyboard.down("Enter");
    const destination = back ? entry : home;
    await expect(destination).toBeFocused();
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    await expect(destination).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("Enter");
    await expect(back ? home : entry).toBeFocused();
  });
}

test("키보드로 호스트 관리를 열고 돌아와 닫으면 초점과 펼침 상태가 일치한다", async ({ page, browserName }) => {
  await page.goto("/");
  const toggle = page.locator(".mobile-home > button");
  const panel = page.locator(".mobile-home .hosts-panel");
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await page.locator(".mobile-host-card button").last().focus();
  await page.keyboard.press(tab);
  await expect(toggle).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter"); // 키를 떼기 전 반복 입력으로 다시 닫히지 않는다.
  await page.keyboard.up("Enter");
  await expect(panel).toBeVisible();
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(toggle).toHaveAttribute("aria-expanded", "true");
  await page.keyboard.press(tab);
  await expect(panel.locator(":focus-visible")).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(`Shift+${tab}`);
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Space");
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });

  await page.keyboard.press("Enter");
  await expect(panel).toBeVisible();
  await page.keyboard.press(tab);
  await expect(panel.locator(":focus-visible")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });
});

test("320×667에서 여러 호스트를 양방향으로 탐색할 때 초점 링이 홈 경계에 잘리지 않는다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await page.evaluate(() => {
    for (let i = 0; i < 5; i++) window.__mockHosts!.add("host-" + i, "Office " + i);
  });
  const home = page.locator(".mobile-home");
  const buttons = home.getByRole("button");
  // 로컬과 원격 호스트마다 터미널 열기·자동 입력 제어, 마지막은 호스트 관리.
  await expect(buttons).toHaveCount(13);
  const order = await buttons.all();
  await order[0].focus();
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (const key of [tab, `Shift+${tab}`]) {
    const targets = key === tab ? order.slice(1) : order.slice(0, -1).reverse();
    for (const target of targets) {
      await page.keyboard.press(key);
      await expect(target).toBeFocused();
      const gap = await target.evaluate(button => {
        const bounds = button.closest(".mobile-home")!.getBoundingClientRect();
        const rect = button.getBoundingClientRect();
        const style = getComputedStyle(button);
        if (!button.matches(":focus-visible") || style.outlineStyle === "none") return -Infinity;
        const ring = parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset);
        return Math.min(rect.top - bounds.top, bounds.bottom - rect.bottom) - ring;
      });
      expect.soft(gap, key).toBeGreaterThanOrEqual(-0.5);
    }
  }
});

test("좁은 홈의 제목과 호스트 관리 버튼이 좌우 안전 영역 안에 남는다", async ({ page, browserName }) => {
  await page.goto("/");
  const manage = page.locator(".mobile-home > button");
  await expect(manage).toBeVisible();
  const cdp = browserName === "chromium" ? await page.context().newCDPSession(page) : null;
  const cases = [{ left: 0, right: 0 }];
  if (cdp) cases.push({ left: 44, right: 24 });
  for (const insets of cases) {
    await cdp?.send("Emulation.setSafeAreaInsetsOverride", { insets });
    for (const [width, height] of [[320, 568], [375, 667]]) {
      await page.setViewportSize({ width, height });
      for (const item of [page.locator(".mobile-home-header h1"), manage]) {
        const gaps = await item.evaluate(el => {
          const rect = el.getBoundingClientRect();
          return { left: rect.left, right: innerWidth - rect.right };
        });
        expect.soft(gaps.left, `${width}px`).toBeGreaterThanOrEqual(insets.left);
        expect.soft(gaps.right, `${width}px`).toBeGreaterThanOrEqual(insets.right);
      }
      await manage.click();
      await expect(page.locator(".mobile-home .host-invite-field")).toBeVisible();
      expect(await page.locator(".mobile-home").evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await manage.click();
      await expect(page.locator(".mobile-home .host-invite-field")).toBeHidden();
    }
  }
});

for (const [width, height] of [[320, 568], [375, 667]]) {
  test(`${width}px 긴 홈에서 호스트 관리를 펼치면 제목과 닫기 버튼이 함께 보인다`, async ({ page }) => {
    await page.setViewportSize({ width, height });
    await openPair(page, "Office B");
    const home = page.locator(".mobile-home");
    const manage = page.locator(".mobile-home > button");
    const title = home.locator(".hosts-panel > h2");
    await home.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await manage.click();
    await expect(title).toBeInViewport({ ratio: 1, timeout: 2000 });
    await expect(manage).toBeInViewport({ ratio: 1 });
    await expect(page.locator(".mobile-open-tabs")).toBeInViewport({ ratio: 1 });
    expect(await home.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await manage.click();
    await expect(title).toBeHidden();
    await expect(manage).toBeInViewport({ ratio: 1 });
  });
}

test("홈 세션 목록을 기다리며 옮긴 초점은 응답이 와도 유지한다", async ({ page }) => {
  await openPair(page, "Office B");
  const row = page.locator(".mobile-host-card", { hasText: firstHost }).locator(".mobile-session-open");
  await row.press("Enter");
  const back = page.locator(".mobile-terminal-header button").first();
  await expect(back).toBeFocused();
  const pending = await page.evaluateHandle(() => {
    const client = window.__mockHosts!.client("host-a");
    const snapshot = client.systemSnapshot.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.systemSnapshot = async () => { await gate; return snapshot(); };
    return { release };
  });
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-open-terminal", { hasText: firstHost })).toBeFocused();
  const remove = page.locator(".mobile-open-tab").first().locator("button").last();
  await remove.focus();
  await pending.evaluate(handle => handle.release());
  await expect(row).toBeVisible();
  await expect(remove).toBeFocused();
});

test("긴 세션 목록에서 터미널을 보고 돌아오면 선택한 행의 위치와 초점을 복원한다", async ({ page, browserName }) => {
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
  await expect(back).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(row).toBeFocused({ timeout: 1500 });
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(row).toBeFocused({ timeout: 1500 });
  await expect(row).toBeInViewport({ ratio: 1 });
  expect(await row.evaluate(el => el.getBoundingClientRect().top)).toBeCloseTo(top, 0);

  // 다음 복귀 때 목록을 기다리며 홈 첫 버튼으로 이동하면 이전 행까지 스크롤하지 않는다.
  await row.press("Enter");
  await expect(back).toBeFocused();
  const pending = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const snapshot = client.systemSnapshot.bind(client);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    client.systemSnapshot = async () => { await gate; return snapshot(); };
    return { release };
  });
  await back.press("Enter");
  await expect(page.locator(".mobile-open-terminal")).toBeFocused();
  const launch = page.locator(".mobile-host-card button.primary").first();
  const previous = browserName === "webkit" ? "Shift+Alt+Tab" : "Shift+Tab";
  for (let i = 0; i < 6 && !await launch.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(previous);
  }
  await expect(launch).toBeFocused();
  await expect(launch).toBeInViewport({ ratio: 1 });
  await pending.evaluate(handle => handle.release());
  await expect(row).toBeAttached();
  await expect(launch).toBeFocused();
  await expect(launch).toBeInViewport({ ratio: 1, timeout: 1000 });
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

test("하단 열린 탭을 키보드로 전환해도 탭과 제거 버튼이 안전 영역 안에 보인다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
  await page.setViewportSize({ width: 568, height: 320 });
  const cdp = await page.context().newCDPSession(page);
  const insets = { left: 44, right: 24, bottom: 21 };
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
  await openPair(page, "Deployment Staging East · Long-running integration environment");
  const tabs = page.locator(".mobile-open-tab");
  const gaps = () => tabs.locator("button:focus").evaluate(button => {
    const rect = button.parentElement!.getBoundingClientRect();
    return { left: rect.left, right: innerWidth - rect.right, bottom: innerHeight - rect.bottom };
  });
  const last = await gaps();
  expect.soft(last.right).toBeGreaterThanOrEqual(insets.right);
  expect.soft(last.bottom).toBeGreaterThanOrEqual(insets.bottom);
  await page.keyboard.press("Shift+Tab");
  await expect(tabs.first().locator("button").last()).toBeFocused();
  expect((await gaps()).left).toBeGreaterThanOrEqual(insets.left);
});

test("가로 전환 뒤 안전 영역이 늦게 바뀌어도 포커스된 제거 버튼이 잘리지 않는다", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
  await openPair(page, "Deployment Staging East · Integration");
  await page.keyboard.press("Tab");
  const remove = page.locator(".mobile-open-tab button").last();
  await expect(remove).toBeFocused();
  await page.setViewportSize({ width: 568, height: 320 });
  await expect(remove).toBeInViewport({ ratio: 1 });
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { left: 44, right: 44 } });
  await expect(page.locator(".mobile-open-tabs")).toHaveCSS("margin-right", "44px");
  await expect(remove).toBeFocused();
  await expect(remove).toBeInViewport({ ratio: 1 });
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

/**
 * 호스트가 지워지면 그 호스트의 열린 항목도 사라진다. 초점이 그 항목에 있었다면 이웃 항목으로 옮기지만, 호스트 관리에서
 * 키보드로 지울 때는 초점이 호스트 관리에 있다 — 예전에는 방금 본 터미널의 항목(홈으로 돌아올 때 초점을 받는다)을
 * 여전히 초점 있는 항목으로 기억해, 그 호스트를 지우면 초점이 화면 아래 열린 목록으로 끌려갔다.
 */
test("초점이 있던 열린 항목이 호스트와 함께 사라지면 이웃 항목으로 가고, 호스트 관리에서 키보드로 지우면 초점이 호스트 관리에 남는다", async ({ page }) => {
  await openPair(page, "Office B");
  await page.evaluate(async () => {
    window.__mockHosts!.add("host-c", "Office C");
    const path = "/src/features/bridge/ipc.ts";
    const { tauriIpcAdapter } = await import(path);
    tauriIpcAdapter.invoke = async (command: string) => {
      if (command !== "hosts_remove") throw new Error(command);
      return true;
    };
  });
  await openAndReturn(page, "Office C");
  const entries = page.locator(".mobile-open-terminal");
  const row = (id: string) => page.locator(`.host-row[data-host-id="${id}"]`);
  const click = (button: HTMLElement) => button.click();
  // 누른 단추가 초점을 받지 않을 때(WebKit의 터치)처럼 초점을 항목에 둔 채 지운다.
  await entries.filter({ hasText: "Office B" }).focus();
  await page.locator(".mobile-home > button").evaluate(click);
  await row("host-b").locator("button").last().evaluate(click);
  await row("host-b").locator("button.danger").evaluate(click);
  await expect(entries).toHaveCount(2);
  await expect(entries.filter({ hasText: "Office C" })).toBeFocused();

  await row("host-c").locator("button").last().press("Enter");
  await row("host-c").locator("button.danger").press("Enter");
  await expect(entries).toHaveCount(1);
  await expect(page.locator(".host-local button")).toBeFocused();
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
  test("320px 홈에서 원격 터미널 버튼의 접근 가능한 이름으로 호스트를 구별해 연다", async ({ page }) => {
    await page.goto("/");
    await expect(page.locator(".mobile-home-header")).toBeVisible();
    await page.evaluate(() => {
      window.__mockHosts!.add("host-a", "Office A");
      window.__mockHosts!.add("host-b", "Office B");
    });
    for (const host of ["Office A", "Office B"]) {
      const button = page.locator(".mobile-host-card", { hasText: host }).locator("button.primary");
      await expect(button).toBeVisible();
      const label = await button.innerText();
      await expect(button).toHaveAccessibleName(`${label} · ${host}`, { timeout: 1500 });
      await button.scrollIntoViewIfNeeded();
      await expect(button).toBeInViewport({ ratio: 1 });
      if (host === "Office A") await button.press("Enter");
      else await button.tap();
      await expect(page.locator(".mobile-terminal-header small")).toContainText(host);
      await page.locator(".mobile-terminal-header button").first().tap();
      await expect(page.locator(".mobile-open-terminal", { hasText: host })).toBeFocused();
    }
  });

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
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Office A"));
  const other = page.locator(".mobile-host-card", { hasText: "Office A" }).locator("button.primary");
  await expect(other).toBeEnabled();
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
  await expect(create).toBeFocused({ timeout: 1000 });
  await expect(other).toBeDisabled();
  const creating = /터미널을 만드는 중…|Creating terminal…/;
  await expect(create).toHaveAccessibleName(creating);
  const progress = page.getByRole("status").filter({ hasText: creating });
  await expect(progress).toHaveCount(1);
  await expect(progress).toContainText(await card.locator("h2").innerText());
  await page.keyboard.down("Enter");
  await page.keyboard.press("Space");
  expect(await probe.evaluate(state => state.calls)).toBe(1);
  await probe.evaluate(state => state.fail());
  await expect(card.getByRole("alert")).toContainText("launch failed");
  await expect(progress).toHaveCount(0);
  await expect(create).toHaveAttribute("aria-busy", "false");
  await expect(other).toBeEnabled();
  await expect(create).toBeEnabled();
  await expect(create).toBeFocused({ timeout: 1000 });
  // 실패 전에 누른 Enter의 자동 반복은 새 재시도 요청이 아니다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await probe.evaluate(state => state.calls)).toBe(1);
  await expect(card.getByRole("alert")).toContainText("launch failed");
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  await expect(card.getByRole("alert")).toHaveCount(0);
  expect(await probe.evaluate(state => state.calls)).toBe(2);
});

test("터미널 생성 오류가 공백이어도 실패를 알리고 재시도 후 기존 창의 초안을 유지한다", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  const create = card.locator("button.primary");
  const editor = page.locator(".mobile-input textarea");
  const back = page.locator(".mobile-terminal-header button").first();
  await create.press("Enter");
  await editor.fill("first draft");
  await back.press("Enter");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    client.workloadLaunch = async () => {
      client.workloadLaunch = launch;
      throw new Error("   ");
    };
  });
  await create.press("Enter");
  await expect(card.getByRole("alert")).toHaveText(/터미널이 만들어지지 않았습니다\.|The terminal was not created\./);
  await expect(create).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(editor).toBeEnabled();
  await expect(editor).toHaveValue("");
  await back.press("Enter");
  await expect(card.getByRole("alert")).toHaveCount(0);
  const tabs = page.locator(".mobile-open-terminal");
  await expect(tabs).toHaveCount(2);
  await tabs.first().press("Enter");
  await expect(editor).toHaveValue("first draft");
});

test("원격 터미널 생성 응답의 세션 ID가 공백이면 홈에서 오류를 알리고 같은 호스트로 재시도한다", async ({ page }) => {
  await page.goto("/");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await page.evaluate(name => {
    window.__mockHosts!.add("host-a", name);
    const client = window.__mockHosts!.client("host-a");
    const launch = client.workloadLaunch.bind(client);
    client.workloadLaunch = async request => {
      client.workloadLaunch = launch;
      return {
        workload_id: "invalid-session", state: "RUNNING", session_id: "   ",
        effective_policy: request.policy, missing_capabilities: [],
      };
    };
  }, firstHost);
  const card = page.locator(".mobile-host-card", { hasText: firstHost });
  const create = card.locator("button.primary");
  await create.press("Enter");
  await expect(card.getByRole("alert")).toHaveText(/터미널이 만들어지지 않았습니다\.|The terminal was not created\./);
  await expect(page.locator(".mobile-terminal-header")).toHaveCount(0);
  await expect(create).toBeEnabled();
  await expect(create).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-terminal-header small")).toContainText(firstHost);
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  await page.locator(".mobile-terminal-header button").first().press("Enter");
  await expect(card.getByRole("alert")).toHaveCount(0);
  await expect(page.locator(".mobile-open-terminal")).toHaveCount(1);
});

test("생성 응답에 session_id가 없으면 오류를 알리고 새 request_id로 재시도한다", async ({ page }) => {
  await page.goto("/");
  const card = page.locator(".mobile-host-card").first();
  const create = card.locator("button.primary");
  await expect(create).toBeVisible();
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    const ids: string[] = [];
    let resume!: () => void;
    const gate = new Promise<void>(resolve => { resume = resolve; });
    client.workloadLaunch = async request => {
      ids.push(request.request_id);
      if (ids.length === 1) {
        // 정상 응답에서 session_id 필드만 빠진 경우를 재현한다.
        const response: Awaited<ReturnType<typeof launch>> = {
          workload_id: "missing-session", state: "RUNNING", session_id: null,
          effective_policy: request.policy, missing_capabilities: [],
        };
        Reflect.deleteProperty(response, "session_id");
        return response;
      }
      await gate;
      return launch(request);
    };
    return { ids, resume };
  });
  await create.press("Enter");
  const alert = card.getByRole("alert");
  await expect(alert).toHaveText(/터미널이 만들어지지 않았습니다\.|The terminal was not created\./);
  await expect(page.locator(".mobile-terminal-header")).toHaveCount(0);
  await expect(create).toHaveAttribute("aria-busy", "false");
  await expect(create).toBeEnabled();
  await expect(create).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(create).toHaveAttribute("aria-busy", "true");
  await expect(alert).toHaveCount(0);
  await expect.poll(() => probe.evaluate(state => state.ids.length)).toBe(2);
  const ids = await probe.evaluate(state => state.ids);
  expect(ids).toEqual([expect.stringMatching(/\S/), expect.stringMatching(/\S/)]);
  expect(ids[1]).not.toBe(ids[0]);
  await probe.evaluate(state => state.resume());
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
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

test("320px에서 터미널 입력란에서 홈으로 이동하는 동안 보조 키 초점 링이 잘리지 않는다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  await page.evaluate(host => window.__mockHosts!.add("host-a", host), firstHost);
  const open = page.locator(".mobile-host-card", { hasText: firstHost }).locator("button.primary");
  for (let i = 0; i < 10 && !await open.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  }
  await expect(open).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-input textarea")).toBeFocused();
  const keys = page.locator(".mobile-aux button");
  await expect(keys.first()).toBeVisible();
  const back = browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab";
  for (let i = await keys.count() - 1; i >= 0; i--) {
    await page.keyboard.press(back);
    const key = keys.nth(i);
    await expect(key).toBeFocused();
    await expect(key).toHaveCSS("outline-style", "solid");
    await expect.poll(() => key.evaluate(el => {
      const row = el.parentElement!.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return Math.min(box.left - row.left, row.right - box.right)
        - parseFloat(style.outlineWidth) - parseFloat(style.outlineOffset);
    })).toBeGreaterThanOrEqual(0);
  }
  const home = page.locator(".mobile-terminal-header button").first();
  for (let i = 0; i < 8 && !await home.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(back);
  }
  await expect(home).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".mobile-open-terminal", { hasText: firstHost })).toBeFocused();
});
