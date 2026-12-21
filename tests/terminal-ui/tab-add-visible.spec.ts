import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 좁은 창에서 탭이 늘어 탭 막대가 가로로 말리면 끝의 새 탭 `+`가 막대 밖으로 밀려 보이지 않았다.
 * `+`는 막대 오른쪽에 붙어 늘 보이고, 활성 탭(특히 막 연 마지막 탭)은 그 밑에 숨지 않는다.
 */

/** 활성 탭의 닫기 단추 한가운데를 실제로 누르면 그 단추가 맞는가 — `+`가 덮고 있지 않은가. */
function activeCloseIsReachable(page: Page): Promise<boolean> {
  return page.evaluate(() => {
    const close = document.querySelector<HTMLElement>('[role="tab"][aria-selected="true"] .tab-close');
    if (!close) return false;
    const r = close.getBoundingClientRect();
    return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === close;
  });
}

test("탭이 막대를 넘쳐도 새 탭 +는 늘 보이고 활성 탭을 가리지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const add = page.getByTestId("new-tab-button");
  const tabs = page.getByRole("tab");
  const bar = page.locator("nav.tab-bar");
  // 준비 함수는 +가 보일 때 반환한다. 작업 공간 복원과 첫 탭 생성까지 확인한다.
  await expect(bar).toHaveAttribute("aria-busy", "false");
  await expect(tabs).toHaveCount(1);
  // WebKit은 막대 끝에서 소수점 픽셀(0.07px 남짓)을 잘라 비율이 0.997쯤 나온다 — 눈에 띄지 않는 반올림이다.
  const whole = { ratio: 0.99 };

  for (let count = 2; count <= 6; count += 1) {
    await add.click();
    await expect(tabs).toHaveCount(count);
    await expect(tabs.nth(count - 1)).toHaveAttribute("aria-selected", "true");
    await expect(add).toBeInViewport(whole);
    await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
  }
  // 정말로 막대가 넘친 상황을 시험했는가.
  expect(await bar.evaluate((el) => el.scrollWidth > el.clientWidth + 40)).toBe(true);

  // 맨 앞 탭으로 돌아가 막대가 왼쪽으로 말려도 +는 오른쪽 끝에 남아 바로 누를 수 있다.
  await tabs.first().scrollIntoViewIfNeeded();
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => bar.evaluate((el) => el.scrollLeft)).toBe(0);
  await expect(add).toBeInViewport(whole);
  await add.click();
  await expect(tabs).toHaveCount(7);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

test("막대가 좁아져도 활성 탭은 가려지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Mac mini"));
  await expect(page.locator(".top-actions .host-select option[value='host-a']")).toHaveCount(1);
  const tabs = page.getByRole("tab");
  const barWidth = () => page.locator("nav.tab-bar").evaluate((el) => el.clientWidth);
  for (let count = 2; count <= 6; count += 1) {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(count);
  }

  // 창을 줄이면 마지막 탭이 통째로 막대 밖에 남았다.
  await page.setViewportSize({ width: 640, height: 600 });
  await expect.poll(barWidth).toBeLessThan(300);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);

  // 좁은 창의 호스트 칸은 원격 호스트를 고르면 이름만큼 넓어지고 막대는 그만큼 좁아진다.
  await page.locator(".top-actions .host-select").selectOption("host-a");
  await expect.poll(barWidth).toBeLessThan(200);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

test("창을 좁혀도 End로 초점을 옮긴 탭은 새 탭 단추 앞에 보이고 Enter로 선택할 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  for (let count = 2; count <= 6; count += 1) {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(count);
  }
  await tabs.first().click();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  // 탭을 선택한 다음 프레임에 터미널로 초점이 돌아간 뒤 키보드 탐색을 시작한다.
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await tabs.first().press("End");
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.last()).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 640, height: 600 });
  await expect(tabs.last()).toBeFocused();
  await expect.poll(() => tabs.last().evaluate(tab => {
    const bar = tab.closest(".tab-bar")!;
    const add = bar.querySelector(".tab-add")!.getBoundingClientRect();
    const rect = tab.getBoundingClientRect();
    return Math.max(bar.getBoundingClientRect().left - rect.left, rect.right - add.left);
  })).toBeLessThanOrEqual(1);
  await expect(tabs.last()).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
});

test("마지막 탭으로 말리는 도중에 이미 보이는 탭을 고르면 막대는 그 자리에 멈춘다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tab");
  for (let count = 2; count <= 6; count += 1) {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(count);
  }
  const scrollLeft = () => page.locator("nav.tab-bar").evaluate((el) => el.scrollLeft);

  // 브라우저는 멈추라고 한 뒤에도 조금 더 갈 때가 있다. 때를 맞출 수 없어 마지막 경우에서 extra만큼 흉내 낸다.
  for (const { index, frames, extra } of [
    { index: 0, frames: 1, extra: 0 },
    { index: 1, frames: 3, extra: 0 },
    { index: 0, frames: 1, extra: 160 },
  ]) {
    await tabs.first().click();
    await expect.poll(scrollLeft).toBe(0);
    const stoppedAt = await page.evaluate(async ({ index, frames, extra }) => {
      const frame = () => new Promise(requestAnimationFrame);
      const bar = document.querySelector("nav.tab-bar")!;
      const all = document.querySelectorAll<HTMLElement>('[role="tab"]');
      all[all.length - 1].click();
      for (let count = 0; count < frames; count += 1) await frame();
      all[index].click();
      const left = bar.scrollLeft;
      await frame();
      await frame();
      bar.scrollLeft += extra;
      return left;
    }, { index, frames, extra });
    await page.waitForTimeout(600); // 앞의 스크롤이 남아 있으면 이 안에 더 말린다.
    const when = `${index + 1}번째 탭, ${frames}프레임 뒤, ${extra}px 더`;
    expect(await activeCloseIsReachable(page), when).toBe(true);
    expect(await scrollLeft(), when).toBeLessThan(stoppedAt + 60);
  }
});

// 여기부터는 탭 목록이 그대로인데 탭 폭만 바뀌는 경우다. 자원 수치는 세션이 뜬 뒤에, 배지는 아무 때나 붙는다.

test("끝의 빈 탭에서 터미널을 열어 탭이 넓어져도 활성 탭이 + 밑에 숨지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tab");
  for (let count = 2; count <= 5; count += 1) {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(count);
  }
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);

  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(tabs.last().locator(".tab-usage")).toBeVisible();
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

/** 앞의 세 탭에는 터미널이 있고 맨 끝의 빈 탭이 활성인, 넘친 막대. */
async function openOverflowingTabs(page: Page): Promise<void> {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const add = page.getByTestId("new-tab-button");
  for (let count = 2; count <= 3; count += 1) {
    await add.click();
    await page.getByRole("button", { name: "새 터미널", exact: true }).click();
    await expect(page.locator(".tab-usage")).toHaveCount(count);
  }
  await add.click();
  await expect(page.getByRole("tab")).toHaveCount(4);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
}

/**
 * 이 탭들에 차례로 "확인 필요" 배지를 붙여 넓힌다. 둘째 배지부터는 앞 배지 때문에 막대가 부드럽게 말리기
 * 시작한 순간에 붙는다.
 */
const widenTabs = (page: Page, ...indexes: number[]) => page.evaluate(async (indexes) => {
  const load = (path: string) => import(path);
  const [{ useWorkbenchStore }, { listLeaves }, { useNotificationStore }] = await Promise.all(
    ["/src/store/workbenchStore.ts", "/src/features/terminal/splitTree.ts", "/src/features/notifications/notificationStore.ts"].map(load));
  const { tabs, panes } = useWorkbenchStore.getState();
  const next = () => {
    const index = indexes.shift();
    if (index === undefined) return;
    document.querySelector("nav.tab-bar")!.addEventListener("scroll", next, { once: true });
    useNotificationStore.getState().push({
      id: `widen-${index}`, kind: "intervention", title: "계속할까요?", detail: null, at: new Date().toISOString(),
      sessionId: panes[listLeaves(tabs[index].root)[0].id].sessionId, acknowledged: false, awaitingVisit: true,
    });
  };
  next();
}, indexes);

test("왼쪽 탭이 넓어져 밀려도 활성 탭은 보인다 — 막대가 말리는 중에 또 넓어져도 같다", async ({ page }) => {
  await openOverflowingTabs(page);
  const badges = page.locator(".tab-badge-intervention");
  // 첫 알림은 상단에 종도 만들어 막대를 좁힌다 — 그다음부터는 탭 폭만 바뀐다.
  await widenTabs(page, 0);
  await expect(badges).toHaveCount(1);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);

  await widenTabs(page, 1, 2);
  await expect(badges, "막대가 따라 말려야 마지막 배지가 붙는다").toHaveCount(3);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

test("사용자가 다른 탭을 보려고 밀어 둔 막대는 폭이 바뀌어도 그대로다", async ({ page }) => {
  await openOverflowingTabs(page);
  const bar = page.locator("nav.tab-bar");
  const hidden = () => bar.evaluate((el) => el.scrollWidth - el.clientWidth);
  const scrollAway = async () => {
    await bar.hover();
    await page.mouse.wheel(-2000, 0);
    await expect.poll(() => bar.evaluate((el) => el.scrollLeft)).toBe(0);
  };
  await scrollAway();
  const before = await hidden();
  await widenTabs(page, 0);
  await expect.poll(hidden).toBeGreaterThan(before + 60); // 종이 막대를 좁히고 배지가 탭을 넓혔다.
  await page.waitForTimeout(800); // 되감긴다면 이 안에 움직인다.
  expect(await bar.evaluate((el) => el.scrollLeft)).toBe(0);

  // 활성 탭이 다시 다 보이면 그때부터 또 따라간다 — 사용자가 되돌아왔을 때(바로 이어서 탭이 넓어져도),
  await page.mouse.wheel(2000, 0);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
  await widenTabs(page, 1);
  await expect(page.locator(".tab-badge-intervention")).toHaveCount(2);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);

  // 그리고 스크롤 없이 창이 넓어져 다 보이게 됐을 때.
  await scrollAway();
  await page.setViewportSize({ width: 1600, height: 600 });
  await expect.poll(hidden).toBe(0);
  await page.evaluate(() => new Promise((painted) => requestAnimationFrame(() => requestAnimationFrame(painted))));
  await page.setViewportSize({ width: 640, height: 600 });
  await expect.poll(hidden).toBeGreaterThan(before);
  await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
});

test("창을 좁혀도 Tab으로 이동한 비활성 탭의 닫기 단추가 새 탭 단추에 가려지지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 600 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  for (let count = 2; count <= 6; count++) {
    await page.getByTestId("new-tab-button").press("Enter");
    await expect(tabs).toHaveCount(count);
    // 새 탭이 초점을 가져간 뒤에 다음 단추를 눌러야 Enter가 새 탭 화면의 단추로 가지 않는다.
    await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  }
  await tabs.last().press("Home");
  await page.keyboard.press("Enter");
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  await tabs.first().press("End");
  await page.keyboard.press("Tab");
  const close = tabs.last().locator(".tab-close");
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ ratio: 1 });

  await page.setViewportSize({ width: 640, height: 600 });
  await expect.poll(() => close.evaluate(button => {
    const add = button.closest(".tab-bar")!.querySelector(".tab-add")!;
    return button.getBoundingClientRect().right - add.getBoundingClientRect().left;
  })).toBeLessThanOrEqual(0);
  await expect(close).toBeInViewport({ ratio: 1 });
  await expect(close).toBeFocused();
  await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
});

test("좁은 막대에서 새 탭 단추로부터 Shift+Tab으로 돌아오면 가려진 닫기 단추가 드러난다", async ({ page }) => {
  await openOverflowingTabs(page);
  const tabs = page.getByRole("tab");
  const close = tabs.last().locator(".tab-close");
  const add = page.getByTestId("new-tab-button");
  await add.focus();
  // 사용자가 막대를 밀어 활성 탭의 닫기 단추가 고정된 + 바로 아래에 놓인 상태.
  await add.evaluate(async button => {
    const bar = button.closest(".tab-bar")!;
    const close = bar.querySelector('[aria-selected="true"] .tab-close')!;
    for (let i = 0; i < 6; i++) await new Promise(requestAnimationFrame);
    const center = (el: Element) => el.getBoundingClientRect().left + el.getBoundingClientRect().width / 2;
    bar.scrollTo({ left: bar.scrollLeft + center(close) - center(button), behavior: "instant" });
  });
  expect(await activeCloseIsReachable(page)).toBe(false);
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await expect.poll(() => activeCloseIsReachable(page), { timeout: 1500 }).toBe(true);
  await page.keyboard.press("Enter");
  await expect(tabs).toHaveCount(3);
});

for (const width of [320, 375]) {
  test(`${width}px 미션 작성 화면에서 Home·End로 이동한 탭의 초점과 닫기 단추가 보인다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const tabs = page.getByRole("tablist").getByRole("tab");
    const bar = page.locator("nav.tab-bar");
    const add = page.getByTestId("new-tab-button");
    await expect(tabs.first().locator(".tab-usage")).toBeVisible();
    for (let i = 0; i < 5; i++) await add.click();
    await expect(tabs).toHaveCount(6);
    await page.getByTestId("new-mission-button").click();
    await expect(page.getByTestId("create-goal")).toBeFocused();
    await page.setViewportSize({ width, height: 568 });
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await tabs.last().focus();
    for (const [key, target] of [["Home", tabs.first()], ["End", tabs.last()]] as const) {
      await page.keyboard.press(key);
      await expect(target).toBeFocused();
      await expect(target).toHaveCSS("outline-style", "solid");
      await expect.poll(() => target.evaluate(tab => {
        const strip = tab.closest(".tab-bar")!;
        const rect = tab.getBoundingClientRect();
        return Math.max(strip.getBoundingClientRect().left - rect.left,
          rect.right - strip.querySelector(".tab-add")!.getBoundingClientRect().left);
      }), { timeout: 1500 }).toBeLessThanOrEqual(1);
      await expect(add).toBeInViewport({ ratio: 0.99 });
    }
    expect(await bar.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true);
    await expect.poll(() => activeCloseIsReachable(page)).toBe(true);
    await page.keyboard.press("ArrowLeft");
    await expect(tabs.nth(4)).toBeFocused();
    // 탭을 고르면 작성 화면이 닫히므로 이 폭에서는 휴대폰 화면으로 넘어간다.
    await page.keyboard.press("Enter");
    await expect(page.locator(".mobile-app")).toBeVisible();
  });
}

test("320px에서 비활성 탭 이름을 편집해도 입력 칸이 막대와 + 사이에 남는다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const tabs = page.getByRole("tablist").getByRole("tab");
  const add = page.getByTestId("new-tab-button");
  for (let i = 0; i < 5; i++) await add.click();
  await page.getByTestId("new-mission-button").click();
  await expect(page.getByTestId("create-goal")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 667 });
  await tabs.last().focus();
  await page.keyboard.press("Home");
  await expect(tabs.first()).toBeFocused();
  await page.keyboard.press("F2");
  const editor = tabs.first().getByRole("textbox");
  await expect(editor).toBeFocused();
  const visible = () => editor.evaluate(input => {
    const bar = input.closest(".tab-bar")!;
    const rect = input.getBoundingClientRect();
    return rect.left >= bar.getBoundingClientRect().left &&
      rect.right <= bar.querySelector(".tab-add")!.getBoundingClientRect().left;
  });
  await expect.poll(visible, { timeout: 1500 }).toBe(true);
  const title = "개발 서버 작업 로그 확인".repeat(8);
  await page.keyboard.insertText(title);
  await expect.poll(visible, { timeout: 1500 }).toBe(true);
  await expect(add).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.first().locator(".tab-title")).toHaveText(title);
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});
