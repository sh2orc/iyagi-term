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

async function retryWithKeyboard(page: Page, direct: boolean) {
  const editor = await openPhoneTerminal(page);
  await editor.fill("echo pending");
  const input = direct ? page.locator(".mobile-terminal-view").getByRole("textbox", { name: "터미널 입력" }) : editor;
  if (direct) {
    await page.getByRole("button", { name: "직접 입력", exact: true }).click();
    await expect(input).toBeFocused();
  }
  await page.evaluate(() => {
    const hosts = window.__mockHosts!;
    const client = hosts.client("host-a");
    const reconnect = client.reconnectTransport!.bind(client);
    let first = true;
    client.reconnectTransport = async () => {
      if (!first) await new Promise(resolve => window.addEventListener("finish-redial", resolve, { once: true }));
      first = false;
      await reconnect();
    };
    hosts.setConnected("host-a", false);
  });
  const retry = page.locator(".mobile-owner button");
  await expect(retry).toBeVisible();
  if (!direct) await expect(editor).toBeDisabled();
  await retry.focus();
  for (const connected of [false, true]) {
    await page.keyboard.press("Enter");
    await expect(retry).toHaveCount(0);
    await page.evaluate(online => {
      window.__mockHosts!.setConnected("host-a", online);
      window.dispatchEvent(new Event("finish-redial"));
    }, connected);
    await expect(connected ? input : retry).toBeFocused({ timeout: 1500 });
    if (!direct) await expect(editor).toHaveValue("echo pending");
    expect(await page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("");
  }
  return editor;
}

test("phone: keyboard retry keeps the draft and restores focus after failure and reconnection", async ({ page }) => {
  const editor = await retryWithKeyboard(page, false);
  await page.keyboard.press("End");
  await page.keyboard.type("!");
  await expect(editor).toHaveValue("echo pending!");
});

test("phone: keyboard retry restores direct input without sending the saved draft", async ({ page }) => {
  const editor = await retryWithKeyboard(page, true);
  await page.keyboard.type("x");
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("x");
  await page.getByRole("button", { name: "입력창 모드", exact: true }).click();
  await expect(editor).toHaveValue("echo pending");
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

  test("보조 키의 기호를 이름으로 찾아 키보드로 입력한다", async ({ page, browserName }) => {
    await openPhoneTerminal(page);
    await page.setViewportSize({ width: 320, height: 568 });
    const group = page.getByRole("group", { name: "보조 키" });
    const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
    await group.getByRole("button", { name: "오른쪽 화살표" }).focus();
    for (const [symbol, name] of [["|", "파이프"], ["~", "물결표"], ["/", "슬래시"]]) {
      await page.keyboard.press(tab);
      const key = group.locator("button:focus");
      await expect(key).toHaveText(symbol);
      await expect.soft(key).toHaveAccessibleName(new RegExp(name), { timeout: 500 });
      await page.keyboard.press("Space");
    }
    await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("|~/");
  });

  test("직접 입력 중 왼쪽 화살표를 터치한 뒤 터미널을 다시 누르지 않고 입력한다", async ({ page }) => {
    await openPhoneTerminal(page);
    await page.setViewportSize({ width: 320, height: 568 });
    await page.getByRole("button", { name: "직접 입력", exact: true }).tap();
    const direct = page.locator(".mobile-terminal-view .xterm-helper-textarea:not([readonly])");
    await expect(direct).toBeFocused();
    const received = () => page.evaluate(() => window.__mockHosts!.input("host-a"));
    await page.keyboard.type("ab");
    await page.getByRole("button", { name: "왼쪽 화살표" }).tap();
    await expect.poll(received).toBe("ab\x1b[D");
    await page.keyboard.type("x");
    await expect.poll(received, { timeout: 1000 }).toBe("ab\x1b[Dx");
    await expect(direct).toBeFocused();
  });

  test("화면 방향키로 셸 이력을 탐색한 뒤 키보드로 이어서 탐색하고 초안을 편집한다", async ({ page }) => {
    const editor = await openPhoneTerminal(page);
    const received = () => page.evaluate(() => window.__mockHosts!.input("host-a"));
    await editor.tap();
    await page.getByRole("button", { name: "위쪽 화살표" }).tap();
    await expect.poll(received).toBe("\x1b[A");
    await expect(editor).toBeFocused({ timeout: 1000 });
    await page.keyboard.press("ArrowDown");
    await expect.poll(received).toBe("\x1b[A\x1b[B");

    await editor.fill("echo draft");
    await editor.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(5, 5));
    await page.getByRole("button", { name: "아래쪽 화살표" }).tap();
    await expect.poll(received).toBe("\x1b[A\x1b[B\x1b[B");
    await page.keyboard.type("my ");
    await expect(editor).toHaveValue("echo my draft");
    await page.keyboard.press("ArrowUp");
    await page.keyboard.press("ArrowDown");
    expect(await received()).toBe("\x1b[A\x1b[B\x1b[B");
  });

  test("가로 화면에서 세션 상세의 홈 복귀와 입력 모드 전환 버튼이 좌우 안전 영역 안에 남는다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
    await openPhoneTerminal(page);
    await page.setViewportSize({ width: 568, height: 320 });
    const cdp = await page.context().newCDPSession(page);
    const insets = { left: 44, right: 24 };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
    const back = page.getByRole("button", { name: "호스트 홈으로" });
    const direct = page.getByRole("button", { name: "직접 입력", exact: true });
    expect.soft(await back.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(insets.left);
    expect.soft(await direct.evaluate(el => window.innerWidth - el.getBoundingClientRect().right)).toBeGreaterThanOrEqual(insets.right);
    await direct.tap();
    await expect(page.getByRole("button", { name: "입력창 모드", exact: true })).toBeVisible();
    await back.tap();
    await expect(page.locator(".mobile-home-header")).toBeVisible();
  });

  test("가로 화면에서 노치 방향이 바뀌어도 터미널 출력의 첫 열과 마지막 열이 보인다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
    await openPhoneTerminal(page);
    await page.setViewportSize({ width: 568, height: 320 });
    const cdp = await page.context().newCDPSession(page);
    const screen = page.locator(".mobile-terminal-view .xterm-screen").first();
    await expect(screen).toBeVisible();
    for (const insets of [{ left: 44, right: 24 }, { left: 24, right: 44 }, { left: 0, right: 0 }]) {
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
      await expect(async () => {
        const rect = (await screen.boundingBox())!;
        expect(rect.x).toBeGreaterThanOrEqual(insets.left);
        expect(rect.x + rect.width).toBeLessThanOrEqual(568 - insets.right);
        // 회전 후 xterm이 줄어든 너비에 머물지 않고 가용 공간을 채워야 한다.
        expect(rect.width).toBeGreaterThan(568 - insets.left - insets.right - 40);
      }).toPass({ timeout: 3000 });
    }
  });

  test("가로 화면에서 고정 입력창과 전송 버튼이 좌우 안전 영역 안에 남는다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
    const editor = await openPhoneTerminal(page);
    await page.setViewportSize({ width: 568, height: 320 });
    const cdp = await page.context().newCDPSession(page);
    const insets = { left: 44, right: 24 };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
    const send = page.locator(".mobile-input button.primary");
    expect.soft(await editor.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(insets.left);
    expect(await send.evaluate(el => window.innerWidth - el.getBoundingClientRect().right)).toBeGreaterThanOrEqual(insets.right);
  });

  test("가로 화면에서 키보드 위에 64px만 남아도 초안 입력창과 전송 버튼이 모두 보인다", async ({ page }) => {
    const keyboard = await installPhoneViewport(page);
    const editor = await openPhoneTerminal(page);
    await page.setViewportSize({ width: 568, height: 320 });
    await editor.focus();
    await keyboard(64, 0);
    await editor.fill("echo short");
    await expect(page.locator(".mobile-input small[role=status]")).toBeVisible();
    const send = page.locator(".mobile-input button.primary");
    for (const top of [0, 120]) {
      await keyboard(64, top);
      await expect(editor).toBeFocused();
      for (const control of [editor, send]) {
        const box = (await control.boundingBox())!;
        expect(box.y).toBeGreaterThanOrEqual(top);
        expect(box.y + box.height).toBeLessThanOrEqual(top + 64);
      }
    }
    await send.tap();
    await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("echo short\r");
  });

  test("가로 화면에서 보조 키를 양 끝까지 스크롤하면 Ctrl과 / 키가 노치에 가리지 않는다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
    await openPhoneTerminal(page);
    await page.setViewportSize({ width: 480, height: 320 });
    const cdp = await page.context().newCDPSession(page);
    const insets = { left: 44, right: 24 };
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
    const row = page.locator(".mobile-aux");
    const ctrl = row.getByRole("button", { name: "Ctrl", exact: true });
    const slash = row.getByRole("button", { name: "/ 슬래시", exact: true });
    expect.soft(await ctrl.evaluate(el => el.getBoundingClientRect().left)).toBeGreaterThanOrEqual(insets.left);
    await ctrl.tap();
    await expect(ctrl).toHaveAttribute("aria-pressed", "true");
    await ctrl.tap();
    await row.evaluate(el => { el.scrollLeft = el.scrollWidth; });
    expect.soft(await slash.evaluate(el => window.innerWidth - el.getBoundingClientRect().right)).toBeGreaterThanOrEqual(insets.right);
    await slash.tap();
    await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("/");
  });

  test("직접 입력 모드에서도 보조 키가 하단 안전 영역을 침범하지 않는다", async ({ page, browserName }) => {
    test.skip(browserName !== "chromium", "안전 영역 재현에 Chromium CDP 사용");
    await openPhoneTerminal(page);
    const cdp = await page.context().newCDPSession(page);
    const bottom = 34;
    await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { bottom } });
    await expect(page.locator(".mobile-input")).toHaveCSS("padding-bottom", `${bottom}px`);
    await page.getByRole("button", { name: "직접 입력", exact: true }).tap();
    await expect(page.locator(".mobile-input")).toHaveCount(0);
    const ctrl = page.getByRole("button", { name: "Ctrl", exact: true });
    expect(await ctrl.evaluate(key => window.innerHeight - key.getBoundingClientRect().bottom)).toBeGreaterThanOrEqual(bottom);
  });

  test("초점 이탈 시 가상 키보드가 닫히는 환경에서도 전송을 한 번 탭하면 명령이 실행된다", async ({ page }) => {
    const keyboard = await installPhoneViewport(page);
    const editor = await openPhoneTerminal(page);
    await editor.fill("echo once");
    await keyboard(240, 0);
    await expect(editor).toBeFocused();
    await editor.evaluate(field => {
      field.addEventListener("blur", () => {
        Object.assign(window.visualViewport!, { height: 844, offsetTop: 0 }).dispatchEvent(new Event("resize"));
      }, { once: true });
    });
    const send = page.locator(".mobile-input button.primary");
    const box = (await send.boundingBox())!;
    expect(box.y + box.height).toBeLessThanOrEqual(240);
    await send.tap();
    await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a")), { timeout: 1500 }).toBe("echo once\r");
    await expect(editor).toHaveValue("");
    await expect(editor).toBeFocused();
    await expect(page.locator(".mobile-terminal")).toHaveCSS("height", "240px");
  });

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

test.describe("모바일 터미널 명령 검색", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("새 명령을 저장하지 않고 목록으로 돌아오면 검색어를 유지하고 지울 수 있다", async ({ page }) => {
    await openPhoneTerminal(page);
    await page.locator(".mobile-terminal-header [aria-haspopup=dialog]").tap();
    const dialog = page.locator("dialog.mobile-library");
    const search = dialog.getByRole("combobox");
    const clear = dialog.getByRole("button", { name: "검색어 지우기" });
    await search.fill("no_match_321");
    await expect(clear).toBeVisible();
    await dialog.getByRole("button", { name: "+ 새 명령" }).tap();
    await dialog.getByRole("button", { name: "← 목록" }).tap();
    await expect(search).toHaveValue("no_match_321");
    await clear.tap();
    await expect(search).toHaveValue("");
    await expect(search).toBeFocused();
  });

  test("좁은 화면에서 검색 범위와 검색어 지우기를 44px 이상의 터치 영역으로 조작한다", async ({ page }) => {
    await openPhoneTerminal(page);
    const dialog = page.locator("dialog.mobile-library");
    const search = dialog.getByRole("combobox");
    const recent = dialog.getByRole("button", { name: "최근 실행" });
    const clear = dialog.getByRole("button", { name: "검색어 지우기" });
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 568 });
      await page.locator(".mobile-terminal-header [aria-haspopup=dialog]").tap();
      await recent.tap();
      await expect(recent).toHaveAttribute("aria-pressed", "true");
      await search.tap();
      await search.fill("no_match_321");
      await expect(clear).toBeVisible();
      for (const control of await dialog.locator("button, .palette-input").all()) {
        const box = (await control.boundingBox())!;
        expect(Math.min(box.width, box.height), width + "px " + await control.textContent()).toBeGreaterThanOrEqual(44);
      }
      await clear.tap();
      await expect(search).toHaveValue("");
      await dialog.locator(":scope > button").tap();
      await expect(dialog).toBeHidden();
    }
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

test("키보드로 명령 편집 창이 줄어들어도 작성 중인 명령 입력란이 가려지지 않는다", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  await openPhoneTerminal(page);
  await page.locator(".mobile-terminal-header [aria-haspopup=dialog]").click();
  const dialog = page.locator("dialog.mobile-library");
  await dialog.getByRole("button", { name: "+ 새 명령" }).click();
  const pattern = dialog.getByLabel("명령 또는 실행 흐름");
  await pattern.fill("git status");
  await pattern.evaluate((el: HTMLTextAreaElement) => el.setSelectionRange(4, 4));
  await expect(pattern).toBeInViewport({ ratio: 0.99 });
  for (const [height, top] of [[300, 0], [220, 624]]) {
    await keyboard(height, top);
    await expect(pattern).toBeFocused();
    await expect(pattern).toBeInViewport({ ratio: 0.99, timeout: 1500 });
    const box = (await pattern.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(top);
    expect(box.y + box.height).toBeLessThanOrEqual(top + height);
  }
  await page.keyboard.type("branch && git ");
  await expect(pattern).toHaveValue("git branch && git status");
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

test("phone: keyboard send keeps focus through a delayed failure and retry", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").click();
  const editor = page.locator(".mobile-input textarea");
  const send = page.locator(".mobile-input button.primary");
  await editor.fill("echo retry");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const input = client.sessionInput.bind(client);
    const state = { calls: 0, fail: () => {} };
    client.sessionInput = request => {
      if (++state.calls > 1) return input(request);
      return new Promise<never>((_, reject) => {
        state.fail = () => reject(new Error("mock rejection"));
      });
    };
    return state;
  });
  await send.press("Enter");
  await expect.poll(() => probe.evaluate(state => state.calls)).toBe(1);
  await expect(send).toBeDisabled();
  await expect.soft(send).toBeFocused({ timeout: 1000 });
  await page.keyboard.press("Space");
  await probe.evaluate(state => state.fail());
  await expect(page.locator(".mobile-error")).toHaveText("mock rejection");
  await expect(editor).toHaveValue("echo retry");
  await expect(send).toBeFocused({ timeout: 1000 });
  expect(await probe.evaluate(state => state.calls)).toBe(1);
  await page.keyboard.press("Enter");
  await expect(editor).toHaveValue("");
  expect(await probe.evaluate(state => state.calls)).toBe(2);
});

for (const gesture of ["double click", "held Enter"]) {
  test(`phone: ${gesture} cannot resubmit a rejected draft before an explicit retry`, async ({ page }) => {
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/");
    await page.locator(".mobile-host-card").first().locator("button.primary").click();
    const editor = page.locator(".mobile-input textarea");
    const send = page.locator(".mobile-input button.primary");
    await editor.fill("mock-input");
    const calls = await page.evaluateHandle(() => {
      const payloads: string[] = [];
      window.__mockDaemon!.client.sessionInput = async request => {
        const text = atob(request.data_b64);
        payloads.push(text);
        if (payloads.length === 1) throw new Error("mock rejection");
        return { input_id: request.input_id, accepted_bytes: text.length };
      };
      return payloads;
    });
    const submit = async () => {
      if (gesture === "double click") return send.dblclick();
      await send.focus();
      await page.keyboard.down("Enter");
      await page.keyboard.down("Enter");
      await page.keyboard.up("Enter");
    };
    await submit();
    expect(await calls.jsonValue()).toEqual(["mock-input\r"]);
    await expect(editor).toHaveValue("mock-input");
    await expect(page.locator(".mobile-error")).toHaveText("mock rejection");
    await submit();
    await expect(editor).toHaveValue("");
    await expect(page.locator(".mobile-error")).toHaveCount(0);
    expect(await calls.jsonValue()).toEqual(["mock-input\r", "mock-input\r"]);
  });
}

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

test("phone: terminal output remains readable above the draft in a narrow keyboard viewport", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await keyboard(220, 0);
  await editor.fill("echo draft");
  await expect(page.locator(".mobile-input small[role=status]")).toBeVisible();
  const terminal = page.locator(".mobile-terminal");
  await terminal.evaluate(el => { el.scrollTop = 0; });
  await expectTerminalFits(page);
  const screen = page.locator(".mobile-terminal-view .xterm-screen").first();
  await expect(screen).toBeVisible();
  const output = (await screen.boundingBox())!;
  expect(output.y).toBeGreaterThanOrEqual(0);
  expect(output.y + output.height).toBeLessThanOrEqual((await page.locator(".mobile-input").boundingBox())!.y);
  const send = (await page.locator(".mobile-input button.primary").boundingBox())!;
  expect(send.y + send.height).toBeLessThanOrEqual(220);
  await expect(editor).toBeFocused();
});

test("좁은 화면에서 가상 키보드가 열려도 초안 입력창에서 이전 보조 키로 이동하면 포커스가 보인다", async ({ page, browserName }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await editor.fill("echo draft");
  await keyboard(220, 0);
  await expect(page.locator(".mobile-terminal")).toHaveCSS("height", "220px");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  const key = page.locator(".mobile-aux button").last();
  await expect(key).toBeFocused();
  const bounds = (await key.boundingBox())!;
  expect(bounds.y).toBeGreaterThanOrEqual(0);
  expect(bounds.y + bounds.height).toBeLessThanOrEqual((await page.locator(".mobile-input").boundingBox())!.y);
  expect(await key.evaluate(el => {
    const box = el.getBoundingClientRect();
    return document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === el;
  })).toBe(true);
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("echo draft");
  const send = (await page.locator(".mobile-input button.primary").boundingBox())!;
  expect(send.y + send.height).toBeLessThanOrEqual(220);
});

test("키보드 위 320×130 화면에서 초안 안내가 입력 모드 전환을 가리지 않는다", async ({ page }) => {
  const keyboard = await installPhoneViewport(page);
  const editor = await openPhoneTerminal(page);
  await page.setViewportSize({ width: 320, height: 568 });
  await editor.fill("echo draft");
  await keyboard(130, 0);
  const terminal = page.locator(".mobile-terminal");
  await expect(terminal).toHaveCSS("height", "130px");
  await terminal.evaluate(el => { el.scrollTop = 0; });
  const direct = page.getByRole("button", { name: "직접 입력", exact: true });
  const button = (await direct.boundingBox())!;
  expect(button.y + button.height).toBeLessThanOrEqual((await page.locator(".mobile-input").boundingBox())!.y);
  expect(await page.locator(".mobile-input small[role=status]").evaluate(el => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop > 0 && el.scrollTop + el.clientHeight >= el.scrollHeight - 1;
  })).toBe(true);
  await direct.click();
  await page.getByRole("button", { name: "입력창 모드", exact: true }).click();
  await expect(editor).toHaveValue("echo draft");
  const send = page.locator(".mobile-input button.primary");
  for (const control of [editor, send]) {
    const box = (await control.boundingBox())!;
    expect(box.y).toBeGreaterThanOrEqual(0);
    expect(box.y + box.height).toBeLessThanOrEqual(130);
  }
  await send.click();
  await expect.poll(() => page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("echo draft\r");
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

test("320px에서 입력 권한 재시도 후 키보드로 미전송 초안을 이어 쓴다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 320, height: 667 });
  await page.goto("/");
  await page.locator(".mobile-host-card").first().locator("button.primary").press("Enter");
  const editor = page.locator(".mobile-input textarea");
  await expect(editor).toBeEnabled();
  await editor.press("a");
  const attempts = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    const snapshot = await client.systemSnapshot();
    const session = snapshot.workloads.find(workload => workload.session_id)!;
    const take = client.sessionTakeControl.bind(client);
    let calls = 0;
    client.sessionTakeControl = async params => {
      if (++calls === 1) throw new Error("control refused");
      return take(params);
    };
    await client.sessionAttach({ session_id: session.session_id!, view_id: "desktop", access: "writer" });
    return () => calls;
  });
  await expect(editor).toBeDisabled();
  const take = page.locator(".mobile-owner button");
  // Disabling the editor can leave WebKit's tab sequence outside the document.
  await page.locator(".mobile-terminal-header button").last().focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(take).toBeFocused({ timeout: 1000 });
  await page.keyboard.down("Enter");
  const error = page.locator(".mobile-error[role=alert]");
  await expect(error).toBeInViewport();
  await expect(take).toBeFocused();
  // 거절 뒤에도 누르고 있던 Enter의 자동 반복은 새 권한 요청이 아니다.
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await attempts.evaluate(count => count())).toBe(1);
  await expect(editor).toBeDisabled();
  await expect(error).toBeVisible();
  await expect(editor).toHaveValue("a");
  await page.keyboard.press("Enter");
  await expect(editor).toBeEnabled();
  await expect(error).toHaveCount(0);
  expect(await attempts.evaluate(count => count())).toBe(2);
  await expect(editor).toBeFocused();
  await page.keyboard.press("b");
  await expect(editor).toHaveValue("ab");
});

test("320×667에서 초안과 명령 팔레트 사이를 양방향으로 탐색할 때 xterm에 갇히지 않는다", async ({ page, browserName }) => {
  const editor = await openPhoneTerminal(page);
  await page.setViewportSize({ width: 320, height: 667 });
  await editor.fill("미전송 초안");
  const palette = page.getByRole("button", { name: "명령 팔레트" });
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  for (let i = 0; i < 18 && !await palette.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press("Shift+" + tab);
  }
  await expect(palette).toBeFocused();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(palette).toBeFocused();
  for (let i = 0; i < 18 && !await editor.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(tab);
  }
  await expect(editor).toBeFocused();
  await expect(editor).toHaveValue("미전송 초안");
  expect(await page.evaluate(() => window.__mockHosts!.input("host-a"))).toBe("");
});
