import { expect, test, type Locator, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 창 머리글 ⋯ 메뉴를 닫은 직후의 초점과 입력(실제 엔진). 메뉴는 연 순간 첫 항목에 초점을 준다.
 *  - 마우스로 연 사람(치다가 ⋯을 누른 사람)은 닫히는 그 순간 그 창의 터미널로 돌아가 다음 글이 빠지지
 *    않는다 — 다음 프레임이 늦게 오는 동안에도(메뉴 닫기를 프레임 뒤로 미루면 그 사이에 친 글이 body로 간다).
 *  - 키보드로 연 사람은 연 단추로 돌아온다(터미널로 보내면 Tab이 셸로 간다).
 *  - 메뉴를 열어 둔 채 다른 창의 머리글을 누르면 그 창이 초점을 가진다 — 메뉴를 연 창으로 되돌아오지 않는다.
 */

type RecordWindow = Window & {
  __typed: Array<[string, string]>;
  __frames?: { request: typeof requestAnimationFrame; cancel: typeof cancelAnimationFrame };
};

/** 세션별로 받은 입력을 기록한다. */
async function record(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    (window as unknown as RecordWindow).__typed = [];
    const input = client.sessionInput.bind(client);
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as RecordWindow).__typed.push([params.session_id, new TextDecoder().decode(bytes)]);
      return input(params);
    };
  });
}

/** 그 세션이 지금까지 받은 글. */
const typedFor = (page: Page, sessionId: string): Promise<string> => page.evaluate(
  (id) => ((window as unknown as RecordWindow).__typed ?? []).filter(([session]) => session === id).map(([, text]) => text).join(""),
  sessionId,
);

/** 키보드 초점이 어느 창의 터미널 입력 칸에 있는가. */
const focusedLeaf = (page: Page): Promise<string | null> => page.evaluate(() =>
  document.activeElement?.classList.contains("xterm-helper-textarea")
    ? document.activeElement.closest("[data-leaf-id]")?.getAttribute("data-leaf-id") ?? null
    : null);

function pane(page: Page, leafId: string): Locator {
  return page.locator(`.terminal-pane[data-leaf-id="${leafId}"]`);
}

function sessionOf(page: Page, leafId: string): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().panes[${JSON.stringify(leafId)}]?.sessionId ?? null)`);
}

/** 다음 프레임을 `delay`만큼 늦춘다 — 브라우저는 바쁠 때 rAF를 그만큼 미룬다. 프레임 뒤로 미뤄진 일은 그동안 일어나지 않는다. */
async function delayFrames(page: Page, delay: number): Promise<void> {
  await page.evaluate((ms) => {
    const w = window as unknown as RecordWindow;
    w.__frames = { request: w.requestAnimationFrame, cancel: w.cancelAnimationFrame };
    w.requestAnimationFrame = (callback: FrameRequestCallback) => w.setTimeout(() => callback(performance.now()), ms);
    w.cancelAnimationFrame = (handle: number) => { w.clearTimeout(handle); };
  }, delay);
}

async function restoreFrames(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as RecordWindow;
    const real = w.__frames!;
    w.requestAnimationFrame = real.request;
    w.cancelAnimationFrame = real.cancel;
    delete w.__frames;
  });
}

interface Scene { left: string; right: string; leftSession: string; rightSession: string }

/** 창 둘(가로 분할) — 왼쪽 A에 이어 오른쪽 B가 새로 열리고 B의 터미널에 초점이 있다. */
async function scene(page: Page): Promise<Scene> {
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const live = page.locator('.terminal-pane:has(.pane-body[data-phase="live"])');
  await expect(live).toHaveCount(1);
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const left = (await page.locator(".terminal-pane").nth(0).getAttribute("data-leaf-id"))!;
  const right = (await page.locator(".terminal-pane").nth(1).getAttribute("data-leaf-id"))!;
  await expect.poll(() => sessionOf(page, left)).not.toBeNull();
  await expect.poll(() => sessionOf(page, right)).not.toBeNull();
  // 분할한 직후의 측정(프레임 몇 장)이 끝나고 새 창의 입력 칸에 초점이 오기를 기다린다.
  await expect.poll(() => focusedLeaf(page)).toBe(right);
  await record(page);
  return { left, right, leftSession: (await sessionOf(page, left))!, rightSession: (await sessionOf(page, right))! };
}

test("740px 세 창 분할에서 사용량이 메뉴와 닫기 버튼을 밀어내지 않는다", async ({ page, browserName }) => {
  await scene(page);
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  const headers = page.locator(".pane-header");
  await expect(headers.locator(".pane-usage")).toHaveCount(3);
  await page.setViewportSize({ width: 740, height: 320 });
  for (const header of await headers.all()) {
    const bounds = (await header.boundingBox())!;
    for (const selector of [".pane-menu", ".pane-close"]) {
      const box = (await header.locator(selector).boundingBox())!;
      expect(box.x + box.width, selector).toBeLessThanOrEqual(bounds.x + bounds.width);
    }
  }
  const menu = headers.first().locator(".pane-menu");
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await page.getByTestId("new-tab-button").focus();
  for (let i = 0; i < 28 && !await menu.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(tab);
  }
  await expect(menu).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("End");
  await expect(page.getByRole("menuitem", { name: "터미널 창 닫기" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toBeFocused();
  await page.keyboard.press(tab);
  await expect(headers.first().locator(".pane-close")).toBeFocused();
});

/** 마우스로 A의 터미널을 눌러 치다가 A의 ⋯ 메뉴를 연다. */
async function openMenuByMouse(page: Page, current: Scene): Promise<void> {
  await pane(page, current.left).locator(".terminal-view").click();
  await expect.poll(() => focusedLeaf(page)).toBe(current.left);
  await pane(page, current.left).locator(".pane-menu").click();
  await expect(page.getByRole("menu")).toBeVisible();
}

type Close = { name: string; close: (page: Page, current: Scene) => Promise<void> };

const ESCAPE: Close = {
  name: "Esc",
  close: async (page) => { await page.keyboard.press("Escape"); },
};
const ITEM: Close = {
  name: "항목 클릭(창 최대화)",
  close: async (page, current) => {
    await page.getByRole("menuitem", { name: "창 최대화" }).click();
    await expect(page.locator(".terminal-pane")).toHaveCount(1);
    await expect(pane(page, current.left)).toHaveAttribute("data-leaf-id", current.left);
  },
};
const OTHER_HEADER: Close = {
  name: "다른 창의 머리글 클릭",
  close: async (page, current) => { await pane(page, current.right).locator(".pane-title").click(); },
};
const OWN_HEADER: Close = {
  name: "같은 창의 머리글 클릭",
  close: async (page, current) => { await pane(page, current.left).locator(".pane-title").click(); },
};

/** 닫은 직후(아무것도 기다리지 않고) 글 하나를 친다 — 돌아온 자리의 세션이 받아야 한다. */
async function typeRightAfter(page: Page, close: Close, current: Scene, key: string): Promise<void> {
  await close.close(page, current);
  await page.keyboard.type(key);
}

for (const lateFrame of [false, true]) {
  const timing = lateFrame ? " — 다음 프레임이 늦게 와도" : "";

  for (const close of [ESCAPE, ITEM, OTHER_HEADER, OWN_HEADER]) {
    const expected = close === OTHER_HEADER ? "right" : "left";

    test(`마우스로 연 메뉴를 ${close.name}으로 닫은 직후 친 글이 누른 창의 터미널에 닿는다${timing}`, async ({ page }) => {
      const current = await scene(page);
      await openMenuByMouse(page, current);
      if (lateFrame) await delayFrames(page, 600);
      try {
        await typeRightAfter(page, close, current, "x");
        const expectedSession = expected === "left" ? current.leftSession : current.rightSession;
        const otherSession = expected === "left" ? current.rightSession : current.leftSession;
        await expect.poll(() => typedFor(page, expectedSession)).toContain("x");
        expect(await typedFor(page, otherSession)).not.toContain("x");
        expect(await focusedLeaf(page)).toBe(expected === "left" ? current.left : current.right);
        await expect(page.getByRole("menu")).toHaveCount(0);
      } finally {
        if (lateFrame) await restoreFrames(page);
      }
    });
  }
}

test("창 ⋯ 메뉴에서 비활성 항목이나 여백을 눌러도 방향키 이동과 Esc 초점 복귀가 유지된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const trigger = page.locator(".pane-menu");
  await trigger.press("Enter");
  const menu = page.getByRole("menu", { name: "터미널 창 메뉴" });
  const enabled = menu.locator('button[role="menuitem"]:enabled');
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(enabled.first()).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(enabled.nth(1)).toBeFocused();

  // 비활성 단추도 실제 포인터로 누를 수 있다. Playwright의 활성화 대기만 건너뛴다.
  const maximize = menu.getByRole("menuitem", { name: "창 최대화" });
  await expect(maximize).toBeDisabled();
  await maximize.click({ force: true });
  await expect(menu).toBeVisible();
  await expect(enabled.nth(1)).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(enabled.first()).toBeFocused();

  await menu.click({ position: { x: 10, y: 2 } });
  await expect(enabled.first()).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(enabled.last()).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(menu).toHaveCount(0);
  await expect(trigger).toHaveAttribute("aria-expanded", "false");
  await expect(trigger).toBeFocused();
});

test("창 메뉴를 연 Enter를 길게 눌러도 첫 항목이 실행되지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const trigger = page.locator(".pane-menu");
  await trigger.focus();
  await page.keyboard.down("Enter");
  const menu = page.getByRole("menu");
  const first = menu.locator('button[role="menuitem"]:enabled').first();
  await expect(first).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(trigger).toHaveAttribute("aria-expanded", "true");
  await expect(first).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("키보드로 분할 창 자리를 양방향으로 바꾸면 입력 초점은 옮긴 세션을 따라간다", async ({ page }) => {
  const { left, right, leftSession, rightSession } = await scene(page);
  const order = () => page.locator(".terminal-pane").evaluateAll(nodes => nodes.map(node => node.getAttribute("data-leaf-id")));
  for (const [direction, blocked, expected] of [
    ["이전", "다음", [right, left]],
    ["다음", "이전", [left, right]],
  ] as const) {
    await pane(page, right).locator(".pane-menu").press("Enter");
    const menu = page.getByRole("menu", { name: "터미널 창 메뉴" });
    await expect(menu.getByRole("menuitem", { name: blocked + " 창과 자리 바꾸기" })).toBeDisabled();
    await page.keyboard.press("End");
    await page.keyboard.press("ArrowUp");
    await expect(menu.getByRole("menuitem", { name: direction + " 창과 자리 바꾸기" })).toBeFocused();
    await page.keyboard.press("Enter");
    await expect.poll(order).toEqual(expected);
    await expect.poll(() => focusedLeaf(page)).toBe(right);
  }
  await page.keyboard.type("x");
  await expect.poll(() => typedFor(page, rightSession)).toBe("x");
  expect(await typedFor(page, leftSession)).toBe("");
});

test("키보드로 연 메뉴를 Esc로 닫으면 연 단추로 돌아와 Enter로 다시 열 수 있다", async ({ page }) => {
  const current = await scene(page);
  await pane(page, current.left).locator(".terminal-view").click();
  // Tab으로 연 단추에 온 상태(터미널에서는 Shift+Tab으로만 나올 수 있다).
  await pane(page, current.left).locator(".pane-menu").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("menu")).toHaveCount(0);
  const button = pane(page, current.left).locator(".pane-menu");
  await expect(button).toBeFocused();
  await page.keyboard.type("x");
  // 연 단추에 초점이 있으니 글은 어느 터미널에도 가지 않는다.
  expect(await typedFor(page, current.leftSession)).not.toContain("x");
  expect(await typedFor(page, current.rightSession)).not.toContain("x");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
});

test("키보드로 연 메뉴 — 다른 창의 머리글을 누르면 그 창이 초점을 가진다(연 단추로 돌아오지 않는다)", async ({ page }) => {
  const current = await scene(page);
  await pane(page, current.left).locator(".pane-menu").focus();
  await page.keyboard.press("Enter");
  await expect(page.getByRole("menu")).toBeVisible();
  await typeRightAfter(page, OTHER_HEADER, current, "x");
  await expect.poll(() => typedFor(page, current.rightSession)).toContain("x");
  expect(await typedFor(page, current.leftSession)).not.toContain("x");
  expect(await focusedLeaf(page)).toBe(current.right);
  await expect(pane(page, current.left).locator(".pane-menu")).not.toBeFocused();
});
