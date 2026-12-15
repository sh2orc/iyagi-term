import { expect, test, type Page } from "@playwright/test";

async function openPhoneTerminal(page: Page) {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
  });
  await page.goto("/");
  await expect(page.locator(".mobile-host-card").first()).toBeVisible();
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".mobile-host-card", { hasText: "Host A" }).locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  return editor;
}

/** Pixels of the terminal area below the last row: less than one row when it fits, negative when rows are cut off. */
const spaceBelow = (page: Page) => page.evaluate(() => {
  const bottom = (selector: string) => document.querySelector(selector)!.getBoundingClientRect().bottom;
  return bottom(".mobile-terminal-view") - bottom(".mobile-terminal-view .xterm-screen");
});

const expectTerminalFits = (page: Page) => expect(async () => {
  const space = await spaceBelow(page);
  expect(space).toBeGreaterThanOrEqual(0);
  expect(space).toBeLessThan(30);
}).toPass({ timeout: 5000 });

// The connection of an open phone terminal can drop at any time (Wi-Fi to LTE).
test("phone: an open terminal rejoins its host by itself and accepts input again", async ({ page }) => {
  const editor = await openPhoneTerminal(page);

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", false));
  const notice = page.locator(".mobile-owner");
  await expect(notice).toContainText("호스트에 다시 연결하는 중");
  await expect(editor).toBeDisabled();
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow).toBeLessThanOrEqual(0);

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", true));
  await expect(notice).toHaveCount(0, { timeout: 20_000 });
  await expect(editor).toBeEnabled();
  await expectTerminalFits(page);
  await editor.fill("echo back");
  await page.locator(".mobile-input button.primary").click();
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("echo back\r");
});

test("phone: long session titles fit the home card and remain tappable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").click();
  await expect(page.locator(".mobile-input textarea")).toBeEnabled();
  const title = "build-" + "a".repeat(64);
  await page.evaluate(name => {
    const client = window.__mockDaemon!.client;
    const snapshot = client.systemSnapshot.bind(client);
    client.systemSnapshot = async () => {
      const current = await snapshot();
      return { ...current, workloads: current.workloads.map(workload => ({ ...workload, title: name })) };
    };
  }, title);
  await page.locator(".mobile-terminal-header button").first().click();
  const session = page.locator(".mobile-session-open", { hasText: title }).first();
  await expect(session).toBeVisible();
  // Remove the open tab so reopening uses the title from the latest snapshot.
  await page.locator(".mobile-open-tab button").last().click();
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 568 });
    expect(await session.evaluate(button => button.scrollWidth - button.clientWidth)).toBeLessThanOrEqual(1);
    await expect(session).toBeInViewport({ ratio: 1 });
  }
  await session.click();
  await expect(page.locator(".mobile-terminal-header strong")).toHaveText(title);
});

test("phone: a long owner ID leaves the take-control button fully reachable", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  const owner = "desktop-" + "a".repeat(48);
  await page.evaluate(async viewId => {
    const client = window.__mockDaemon!.client;
    const snapshot = await client.systemSnapshot();
    const session = snapshot.workloads.find(workload => workload.session_id)!;
    await client.sessionAttach({ session_id: session.session_id!, view_id: viewId, access: "writer" });
  }, owner);
  const notice = page.locator(".mobile-owner");
  await expect(notice).toContainText(owner);
  await expect(editor).toBeDisabled();
  const take = notice.getByRole("button");
  for (const width of [390, 320]) {
    await page.setViewportSize({ width, height: 568 });
    expect(await notice.evaluate(row => row.scrollWidth - row.clientWidth)).toBeLessThanOrEqual(1);
    await expect(take).toBeInViewport({ ratio: 1 });
  }
  await take.click();
  await expect(notice).toHaveCount(0);
  await expect(editor).toBeEnabled();
});

test.describe("320px 터미널 터치 탐색", () => {
  test.use({ isMobile: true, hasTouch: true, viewport: { width: 320, height: 568 } });

  test("가상 키보드가 열린 채 직접 입력을 누르면 추가 탭 없이 입력하고 기존 초안으로 돌아간다", async ({ page }) => {
    const keyboard = await installPhoneViewport(page);
    const editor = await openPhoneTerminal(page);
    await page.setViewportSize({ width: 320, height: 568 });
    await editor.tap();
    await editor.fill("echo draft");
    await keyboard(320, 0);
    await page.getByRole("button", { name: "직접 입력", exact: true }).tap();
    const direct = page.locator(".mobile-terminal-view .xterm-helper-textarea:not([readonly])");
    await expect(direct).toBeEditable();
    await expect(direct).toBeFocused();
    await page.keyboard.type("x");
    await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("x");
    await page.getByRole("button", { name: "입력창 모드", exact: true }).tap();
    await expect(editor).toBeFocused();
    await expect(editor).toHaveValue("echo draft");
  });

  test("입력란을 가로로 밀면 현재 세션을 유지하고 출력 영역을 밀면 전환한다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "연속 터치 입력에 Chromium CDP 사용");
    await page.goto("/");
    await expect(page.locator(".mobile-home-header")).toBeVisible();
    await page.evaluate(() => {
      window.__mockHosts!.add("host-a", "Host A");
      window.__mockHosts!.add("host-b", "Host B");
    });
    const launch = (name: string) => page.locator(".mobile-host-card", { hasText: name }).locator("button.primary").tap();
    const editor = page.locator(".mobile-input textarea");
    const header = page.locator(".mobile-terminal-header");
    await launch("Host A");
    await expect(editor).toBeEnabled();
    await header.locator("button").first().tap();
    await launch("Host B");
    await expect(editor).toBeEnabled();
    await editor.fill("echo draft");
    const session = await page.context().newCDPSession(page);
    const swipe = async (selector: string) => {
      const box = (await page.locator(selector).boundingBox())!;
      const y = box.y + box.height / 2;
      await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: box.x + 24, y }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: box.x + 136, y }] });
      await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => resolve())));
    };
    await swipe(".mobile-input textarea");
    await expect(header).toContainText("Host B");
    await expect(editor).toHaveValue("echo draft");
    await swipe(".mobile-terminal-view");
    await expect(header).toContainText("Host A");
  });
});

test("phone: terminal controls expose at least 44px touch targets", async ({ page }) => {
  await openPhoneTerminal(page);
  const controls = page.locator(".mobile-terminal-header button, .mobile-aux button, .mobile-input button");
  const count = await controls.count();
  expect(count).toBeGreaterThan(10);
  for (let index = 0; index < count; index++) {
    const control = controls.nth(index);
    const bounds = await control.boundingBox();
    expect(bounds?.width, await control.textContent()).toBeGreaterThanOrEqual(44);
    expect(bounds?.height, await control.textContent()).toBeGreaterThanOrEqual(44);
  }
});

test("phone: the terminal fits the screen after a rotation", async ({ page }) => {
  await openPhoneTerminal(page);
  await expectTerminalFits(page);
  // A browser shows the phone layout only up to 600 px.
  await page.setViewportSize({ width: 600, height: 390 });
  await expectTerminalFits(page);
});

// Android's WebView shrinks and moves only the visual viewport for its keyboard; the page keeps its size.
async function installPhoneViewport(page: Page) {
  await page.addInitScript(() => {
    const viewport = Object.assign(new EventTarget(), { height: 844, offsetTop: 0, scale: 1 });
    Object.defineProperty(window, "visualViewport", { value: viewport });
  });
  return (height: number, offsetTop: number) => page.evaluate(([visible, top]) => {
    Object.assign(window.visualViewport!, { height: visible, offsetTop: top }).dispatchEvent(new Event("resize"));
  }, [height, offsetTop]);
}

test("phone: saved commands remain reachable when the keyboard leaves little vertical space", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  await openPhoneTerminal(page);
  await page.locator(".mobile-terminal-header [aria-haspopup=dialog]").click();
  const dialog = page.locator("dialog.mobile-library");
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  await dialog.getByLabel("템플릿 이름").fill("작업 확인");
  await dialog.getByLabel("명령 또는 실행 흐름").fill("git status");
  await dialog.getByRole("button", { name: "템플릿 저장" }).click();
  const command = dialog.getByRole("option", { name: /작업 확인/ });
  await expect(command).toBeVisible();
  await dialog.getByRole("combobox").focus();
  for (const top of [0, 624]) {
    await keyboard(220, top);
    await expect.poll(async () => {
      const box = (await dialog.boundingBox())!;
      return box.y >= top && box.y + box.height <= top + 220;
    }).toBe(true);
    await command.scrollIntoViewIfNeeded();
    await expect(command).toBeInViewport({ ratio: 0.99 });
  }
  await command.click();
  await expect(dialog.getByLabel("템플릿 이름")).toHaveValue("작업 확인");
});

test("phone: command editor stays inside the visible area while the keyboard moves", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  await openPhoneTerminal(page);
  await page.locator(".mobile-terminal-header [aria-haspopup=dialog]").click();
  const dialog = page.locator("dialog.mobile-library");
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  await dialog.getByLabel("템플릿 이름").fill("작업 확인");
  await dialog.getByLabel("명령 또는 실행 흐름").fill("git status");
  const save = dialog.getByRole("button", { name: "템플릿 저장" });
  for (const top of [0, 484]) {
    await keyboard(360, top);
    const box = await dialog.boundingBox();
    expect(box!.y).toBeGreaterThanOrEqual(top);
    expect(box!.y + box!.height).toBeLessThanOrEqual(top + 360);
    await save.scrollIntoViewIfNeeded();
    const button = await save.boundingBox();
    expect(button!.y).toBeGreaterThanOrEqual(top);
    expect(button!.y + button!.height).toBeLessThanOrEqual(top + 360);
  }
  await save.click();
  await keyboard(844, 0);
  await expect(dialog.getByRole("option", { name: /작업 확인/ })).toBeVisible();
});

test("phone: draft notices keep the input and send button usable above the keyboard", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  await page.setViewportSize({ width: 320, height: 844 });
  await keyboard(360, 0);
  const before = await editor.boundingBox();
  const text = "echo mobile";
  await editor.fill(text);
  const notice = page.locator(".mobile-input small[role=status]");
  await expect(notice).toBeVisible();
  const after = await editor.boundingBox();
  expect(after!.width).toBeGreaterThanOrEqual(before!.width - 1);
  const message = await notice.boundingBox();
  expect(message!.y + message!.height).toBeLessThanOrEqual(after!.y);
  const send = page.locator(".mobile-input button.primary");
  const button = await send.boundingBox();
  expect(button!.y + button!.height).toBeLessThanOrEqual(360);
  await expect(editor).toBeFocused();
  await send.click();
  await expect(editor).toHaveValue("");
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe(text + "\r");
});

test("phone: the terminal and the input box stay above the on-screen keyboard", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  const edges = () => page.evaluate(() => {
    const box = document.querySelector(".mobile-terminal")!.getBoundingClientRect();
    return [box.top, box.bottom];
  });
  await editor.focus();

  await keyboard(460, 384);
  await expect.poll(edges).toEqual([384, 844]);
  await expectTerminalFits(page);
  await expect(editor).toBeFocused();

  await keyboard(844, 0);
  await expect.poll(edges).toEqual([0, 844]);
  await expectTerminalFits(page);
});

test("phone: long send errors stay readable without pushing retry controls off screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  const message = "input rejected: " + "a".repeat(320);
  await page.evaluate(text => {
    const client = window.__mockDaemon!.client;
    const send = client.sessionInput.bind(client);
    client.sessionInput = async () => {
      client.sessionInput = send;
      throw new Error(text);
    };
  }, message);
  await editor.fill("echo retry");
  const send = page.locator(".mobile-input button.primary");
  await send.click();
  const error = page.locator(".mobile-error");
  await expect(error).toHaveText(message);
  await expect(editor).toHaveValue("echo retry");
  for (const [width, height] of [[320, 568], [390, 568], [320, 320]]) {
    await page.setViewportSize({ width, height });
    expect(await error.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(error).toBeInViewport({ ratio: 1 });
    await expect(editor).toBeInViewport({ ratio: 1 });
    await expect(send).toBeInViewport({ ratio: 1 });
  }
  expect(await error.evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  })).toBe(true);
  await send.click();
  await expect(editor).toHaveValue("");
  await expect(error).toHaveCount(0);
});

test("phone: a short visual viewport keeps the focused editor and send button reachable", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  const send = page.locator(".mobile-input button.primary");
  await editor.focus();
  await keyboard(180, 120);
  await editor.fill("echo short");
  await expect(page.locator(".mobile-input small[role=status]")).toBeVisible();
  for (const [height, top] of [[180, 120], [150, 0]]) {
    await keyboard(height, top);
    await expect(editor).toBeFocused();
    if (height === 180) {
      const terminal = page.locator(".mobile-terminal");
      await expect(terminal).toHaveCSS("overflow-y", "auto");
      await terminal.evaluate(el => { el.scrollTop = el.scrollHeight; });
      const aux = (await page.locator(".mobile-aux button").first().boundingBox())!;
      expect(aux.y).toBeGreaterThanOrEqual(top);
      expect(aux.y + aux.height).toBeLessThanOrEqual((await page.locator(".mobile-input").boundingBox())!.y);
      await terminal.evaluate(el => { el.scrollTop = 0; });
    }
    for (const control of [editor, send]) {
      const box = (await control.boundingBox())!;
      expect(box.y).toBeGreaterThanOrEqual(top);
      expect(box.y + box.height).toBeLessThanOrEqual(top + height);
      expect(await control.evaluate(el => {
        const rect = el.getBoundingClientRect();
        return document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === el;
      })).toBe(true);
    }
  }
  await send.click();
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("echo short\r");
  await keyboard(844, 0);
  await expectTerminalFits(page);
});
