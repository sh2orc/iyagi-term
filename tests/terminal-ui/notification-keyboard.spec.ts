import { expect, test } from "@playwright/test";

/**
 * The notification panel is a scroll box (max-height 380px) that arrow keys move through.
 * - focus() scrolls an item only until its border box is inside the box, and the focus ring is
 *   drawn outside that border box: an item scrolled flush with the panel edge lost the top or
 *   bottom of its ring. The panel keeps room for it with scroll-padding.
 * - WebKit's default ring stood out from the panel by about 2:1 (2.5 dark, 2.2 light); the panel
 *   draws the house ring (accent, 2px, offset) instead, at 3:1 or more in both themes.
 */

test.beforeEach(async ({ page }) => {
  await page.goto("/", { waitUntil: "load" });
  await page.getByRole("dialog").getByRole("button", { name: /^zsh/ }).click();
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
});

test("모두 지우기에서 Enter를 누른 채 새 알림이 와도 다시 누르기 전까지 남는다", async ({ page }) => {
  const push = (id: string) => page.evaluate(async id => {
    const path = "/src/features/notifications/notificationStore.ts";
    const { useNotificationStore } = await import(path);
    useNotificationStore.getState().push({
      id, kind: "workload-finished", title: id, detail: null,
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  }, id);
  await push("first");
  await page.locator(".notif-bell").press("Enter");
  const clear = page.locator(".notif-clear");
  const titles = page.locator(".notif-item .notif-title");
  await clear.focus();
  const empty = page.locator('.notif-panel [aria-live="polite"]');
  await expect(empty).toBeEmpty();
  await page.keyboard.down("Enter");
  await expect(titles).toHaveCount(0);
  await expect(clear).toBeFocused();
  await expect(empty).toHaveText(/^(알림이 없습니다|No notifications)$/, { timeout: 1500 });
  await push("new arrival");
  await expect(titles).toHaveText("new arrival");
  await expect(empty).toBeEmpty();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(titles).toHaveText("new arrival", { timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(titles).toHaveCount(0);
});

test("알림 패널을 열지 않아도 새 상태와 실패를 구분해 알리고 초점은 유지한다", async ({ page }) => {
  const status = page.locator(".notif-announcements").getByRole("status");
  const alert = page.locator(".notif-announcements").getByRole("alert");
  const input = await page.locator('.pane-body[data-phase="live"] .xterm-helper-textarea:focus').elementHandle();
  await expect(status).toBeEmpty();
  await expect(alert).toBeEmpty();
  const push = (id: string, kind: string, title: string, missionEvent?: string, acknowledged = false) =>
    page.evaluate(async item => {
      const load = (path: string) => import(path);
      const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
      useNotificationStore.getState().push({
        ...item, at: new Date().toISOString(), sessionId: null, detail: "private detail", draftText: "private draft",
      });
    }, { id, kind, title, missionEvent, acknowledged });

  await push("old", "intervention", "restored", undefined, true);
  await push("auto", "automation", "already toasted");
  await expect(status).toBeEmpty();
  await push("done", "workload-finished", "Build complete");
  await expect(status).toHaveText(/^(작업 종료|Workload finished) · Build complete$/);
  await expect(alert).toBeEmpty();
  await push("failed", "mission", "Publish", "failed");
  await expect(alert).toHaveText(/^(AI 작업 실패|AI mission failed) · Publish$/);
  await push("delivery", "mission", "Reply", "deliveryFailed");
  await expect(alert).toHaveText(/^(전달 실패|Delivery failed) · Reply$/);
  expect(await input.evaluate(el => document.activeElement === el)).toBe(true);
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  await page.locator(".notif-bell").click();
  await expect(status).toBeEmpty();
  await expect(alert).toBeEmpty();
});

test("arrow keys move through a scrolled notification panel with a visible, unclipped focus ring", async ({ page }) => {
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    for (let i = 30; i >= 1; i -= 1) {
      useNotificationStore.getState().push({
        id: `keys:${i}`, kind: "workload-finished", title: `item ${i}`, detail: null,
        at: new Date().toISOString(), sessionId: null, acknowledged: i % 2 === 0,
      });
    }
  });
  const bell = page.locator(".notif-bell");
  await bell.focus();
  await page.keyboard.press("Enter");
  await expect(page.locator(".notif-panel")).toBeVisible();

  const focused = () => page.evaluate(() => {
    const luminance = (color: string) => {
      const [r, g, b] = (color.match(/[\d.]+/g) ?? []).slice(0, 3).map((part) => {
        const v = Number(part) / 255;
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const el = document.activeElement as HTMLElement;
    const panel = document.querySelector(".notif-panel") as HTMLElement;
    const box = panel.getBoundingClientRect();
    const panelStyle = getComputedStyle(panel);
    const style = getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const [light, dark] = [luminance(style.outlineColor), luminance(panelStyle.backgroundColor)].sort((a, b) => b - a);
    return {
      title: el.querySelector(".notif-title")?.textContent ?? null,
      focusVisible: el.matches(":focus-visible"),
      style: style.outlineStyle,
      width: style.outlineWidth,
      contrast: (light + 0.05) / (dark + 0.05),
      // How far the ring reaches outside the button, and the room the scroll box leaves for it.
      reach: parseFloat(style.outlineWidth) + parseFloat(style.outlineOffset),
      room: Math.min(
        rect.top - box.top - parseFloat(panelStyle.borderTopWidth),
        box.bottom - parseFloat(panelStyle.borderBottomWidth) - rect.bottom,
      ),
    };
  });
  const moved: Array<{ key: string } & Awaited<ReturnType<typeof focused>>> = [];
  const press = async (key: string, title: string) => {
    await page.keyboard.press(key);
    const state = await focused();
    expect(state.title, key).toBe(title);
    moved.push({ key, ...state });
  };

  for (let i = 1; i <= 14; i += 1) await press("ArrowDown", `item ${i}`);
  await press("End", "item 30");
  for (let i = 29; i >= 18; i -= 1) await press("ArrowUp", `item ${i}`);
  await press("Home", "item 1");
  for (const state of moved) {
    const where = `${state.key} → ${state.title}`;
    expect(state.focusVisible, where).toBe(true);
    expect(state, where).toMatchObject({ style: "solid", width: "2px" });
    expect(state.room, where).toBeGreaterThanOrEqual(state.reach);
  }

  // The ring stands out from the panel in both themes, on read and unread items alike.
  for (const theme of ["dark", "light"] as const) {
    await page.evaluate((theme) => {
      if (theme === "light") document.documentElement.dataset.theme = "light";
      else delete document.documentElement.dataset.theme;
    }, theme);
    for (const [key, title] of [["Home", "item 1"], ["ArrowDown", "item 2"]] as const) {
      await page.keyboard.press(key);
      const state = await focused();
      expect(state.title, theme).toBe(title);
      expect(state.contrast, `${theme} ${title}`).toBeGreaterThanOrEqual(3);
    }
  }

  await page.keyboard.press("Escape");
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  await expect(bell).toBeFocused();
});

test("자동 재개 중단 알림을 Tab으로 순회할 때 터미널 이동 버튼의 이름으로 대상을 구별한다", async ({ page }) => {
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    (await load("/src/i18n/index.ts")).useI18nStore.setState({ language: "ko" });
    for (const title of ["build", "test"]) {
      useNotificationStore.getState().push({
        id: title, kind: "intervention", notificationType: "quota_auto_resume_stale", title, sessionId: title,
        at: new Date().toISOString(), detail: null, acknowledged: false,
      });
    }
  });
  const bell = page.locator(".notif-bell");
  await bell.press("Enter");
  const panel = page.getByRole("dialog", { name: "알림 센터" });
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "모두 지우기" })).toBeFocused();
  for (const title of ["test", "build"]) {
    await page.keyboard.press("Tab");
    await expect(panel.locator(".notif-item > button:focus")).toHaveAccessibleName(new RegExp(title));
    await page.keyboard.press("Tab");
    await expect(panel.locator(".notif-action:focus")).toHaveAccessibleName(`터미널로 이동 · ${title}`);
  }
  await page.keyboard.press("Tab");
  await expect(bell).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(panel.getByRole("button", { name: "터미널로 이동 · build" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(bell).toBeFocused();
});

test("알림 패널과 벨 사이에서 Tab을 순환하고 도움말을 닫으면 원래 동작으로 돌아온다", async ({ page }) => {
  await page.evaluate(async () => {
    const path = "/src/features/notifications/notificationStore.ts";
    const { useNotificationStore } = await import(path);
    useNotificationStore.getState().push({
      id: "cycle", kind: "workload-finished", title: "completed", detail: null,
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  });
  const bell = page.locator(".notif-bell");
  await bell.press("Enter");
  const panel = page.locator(".notif-panel");
  await expect(panel).toHaveAccessibleName(/알림 센터|Notification center/i);
  await expect(bell).toHaveAttribute("aria-controls", (await panel.getAttribute("id"))!);
  const item = panel.locator(".notif-item > button");
  await page.keyboard.press("Shift+Tab");
  await expect(item).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(bell).toBeFocused();
  await page.keyboard.press("Tab");
  const clear = panel.locator(".notif-clear");
  await expect(clear).toBeFocused();
  await page.keyboard.press("Shift+Slash");
  await expect(page.locator('[data-kind="shortcut-help"]')).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(clear).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(bell).toBeFocused();
});

test("Escape closes a mouse-opened panel after a click inside it left focus nowhere", async ({ page }) => {
  // WebKit never focuses a clicked button, and a click on plain text clears focus in every engine — focus fell to <body>,
  // outside the panel's own key handler, and Escape no longer closed it. With focus on the terminal, Escape stays the shell's.
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    useNotificationStore.getState().push({
      id: "esc:1", kind: "workload-finished", title: "build finished", detail: "exit 0 after 12 s",
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  });
  const panel = page.locator(".notif-panel");
  const terminal = page.locator(".xterm-helper-textarea").first();
  for (const target of [".notif-header strong", ".notif-detail button"]) {
    await page.locator(".terminal-view").first().click();
    await page.locator(".notif-bell").click();
    await expect(panel).toBeVisible();
    await panel.locator(target).click();
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await page.keyboard.press("Escape");
    await expect(panel, target).toHaveCount(0);
    await expect(terminal, target).toBeFocused();
  }
  // The terminal keeps its own Escape while the panel is open.
  await page.locator(".notif-bell").click();
  await expect(panel).toBeVisible();
  await expect(terminal).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toBeVisible();
});

test("긴 알림 상세를 키보드로 펼쳐도 초점이 있는 접기 버튼과 본문 시작이 함께 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await page.evaluate(async () => {
    const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
    useNotificationStore.getState().push({
      id: "long-detail", kind: "workload-finished", title: "Build log", detail: "build output\n".repeat(50),
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
  });
  await page.locator(".notif-bell").press("Enter");
  const toggle = page.locator(".notif-detail button").first();
  await toggle.press("Enter");
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1, timeout: 1500 });
  await expect(page.locator(".notif-detail p")).toBeInViewport();
  await toggle.press("Enter");
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
  const title = page.locator(".notif-item > button").first();
  await title.press("ArrowRight");
  await expect(toggle).toBeFocused();
  await expect(toggle).toBeInViewport({ ratio: 1 });
  await expect(page.locator(".notif-detail p")).toBeInViewport();
  await page.keyboard.press("ArrowLeft");
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport({ ratio: 1 });
  await expect(toggle).toHaveAttribute("aria-expanded", "false");
});

test("Details opened on the bottom row of a scrolled panel come into view", async ({ page }) => {
  // The opened text sat below the panel's scroll edge (about 10% showed) — also when a refused draft copy opened it and selected
  // the draft there, so the person was told the text was selected without seeing it.
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    for (let i = 12; i >= 1; i -= 1) {
      useNotificationStore.getState().push({
        id: `reveal:${i}`, kind: "workload-finished", title: `item ${i}`, detail: `line one of ${i}\nline two\nline three\nline four`,
        at: new Date(Date.now() - i * 1000).toISOString(), sessionId: null, acknowledged: false,
      });
    }
  });
  await page.locator(".notif-bell").click();
  const panel = page.locator(".notif-panel");
  const last = panel.locator(".notif-item").last();
  await last.evaluate((row) => row.scrollIntoView({ block: "end" }));
  await last.locator(".notif-detail button").click();
  await expect(last.locator(".notif-detail p")).toBeInViewport({ ratio: 0.99 });
  // The row's own title is still in view too: the text was revealed, not scrolled to the top of the list.
  await expect(last.locator(":scope > button")).toBeInViewport();
});

test("키보드로 알림을 이동하며 제목 끝에 있는 작업 번호를 확인한다", async ({ page }) => {
  await page.evaluate(async () => {
    const path = "/src/features/notifications/notificationStore.ts";
    const { useNotificationStore }: typeof import("../../src/features/notifications/notificationStore") = await import(path);
    for (const id of ["102", "101"]) {
      useNotificationStore.getState().push({
        id, kind: "workload-finished", title: "Nightly integration build for the desktop terminal application · release candidate #" + id,
        detail: null, at: new Date().toISOString(), sessionId: null, acknowledged: false,
      });
    }
  });
  await page.locator(".notif-bell").press("Enter");
  for (const id of ["101", "102"]) {
    await page.keyboard.press("ArrowDown");
    const title = page.locator(".notif-item > button:focus .notif-title");
    await expect(title).toContainText("#" + id);
    await expect(title).toBeInViewport({ ratio: 1 });
    expect(await title.evaluate(el => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1);
  }
});

test("an English notice from another day keeps its whole title readable next to the date", async ({ page }) => {
  // The date ("Dec 10 at 1:02 AM") took ~30px more than a clock time, and the title column lost it: the end of the title was cut off.
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useI18nStore } = await load("/src/i18n/index.ts");
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    useI18nStore.setState({ language: "en" });
    const yesterday = new Date(Date.now() - 25 * 3_600_000).toISOString();
    for (const [id, title] of [["long", "Auto Input — nightly driver"], ["short", "build finished"]]) {
      useNotificationStore.getState().push({
        id, kind: "workload-finished", title, detail: null, at: yesterday, sessionId: null, acknowledged: false,
      });
    }
  });
  await page.locator(".notif-bell").click();
  const titles = page.locator(".notif-panel .notif-title");
  await expect(titles).toHaveCount(2);
  for (const title of await titles.all()) {
    const fit = await title.evaluate((el) => ({
      text: el.textContent,
      hidden: el.scrollWidth - el.clientWidth + Math.max(0, el.scrollHeight - el.clientHeight),
    }));
    expect(fit.hidden, `${fit.text} is cut off`).toBeLessThanOrEqual(1);
  }
  // The time still shows the date.
  await expect(page.locator(".notif-panel .notif-at").first()).toContainText(/[A-Z][a-z]{2} \d{1,2}/);
});

test("a long English kind name wraps instead of taking the title's room", async ({ page }) => {
  // "AI mission awaiting confirmation" took 171px of a ~300px row and left the title 56px.
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { useI18nStore } = await load("/src/i18n/index.ts");
    const { useNotificationStore } = await load("/src/features/notifications/notificationStore.ts");
    useI18nStore.setState({ language: "en" });
    const at = new Date().toISOString();
    useNotificationStore.getState().push({
      id: "short", kind: "workload-finished", title: "build finished", detail: null, at, sessionId: null, acknowledged: true,
    });
    useNotificationStore.getState().push({
      id: "long", kind: "mission", missionEvent: "acceptance", title: "Import the CSV files", detail: null, at, sessionId: null,
      acknowledged: true,
    });
  });
  await page.locator(".notif-bell").click();
  const measure = (row: number) => page.locator(".notif-panel .notif-item > button").nth(row).evaluate((button) => {
    const kind = button.querySelector(".notif-kind")!;
    const lines = document.createRange();
    lines.selectNodeContents(kind);
    const style = getComputedStyle(button);
    return {
      kind: kind.getBoundingClientRect().width,
      kindLines: lines.getClientRects().length,
      title: button.querySelector(".notif-title")!.getBoundingClientRect().width,
      inner: button.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
    };
  });
  const long = await measure(0);
  expect(long.kind / long.inner, "kind share of the row").toBeLessThanOrEqual(0.36);
  expect(long.title, "title gets more room than the kind name").toBeGreaterThan(long.kind);
  // A kind name that already fits stays on one line.
  expect((await measure(1)).kindLines).toBe(1);
});
