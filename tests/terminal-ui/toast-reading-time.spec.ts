import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

async function prepareToastClock(page: Page) {
  await prepare(page);
  await page.mouse.move(5, 5);
  await page.clock.install();
  await page.clock.pauseAt(new Date(Date.now() + 5000));
}

test("새 토스트는 첫 렌더에서 스크롤 위치를 쓰지 않는다", async ({ page }) => {
  await prepare(page);
  const dismiss = page.locator(".toast-dismiss");
  await page.evaluate(async () => {
    (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState().setToast(null);
  });
  await expect(dismiss).toHaveCount(0);
  await page.evaluate(async () => {
    const scroll = Object.getOwnPropertyDescriptor(Element.prototype, "scrollTop")!;
    Object.defineProperty(HTMLButtonElement.prototype, "scrollTop", {
      ...scroll,
      set(value) {
        if (this.classList.contains("toast-dismiss")) this.dataset.scrollWritten = "true";
        scroll.set!.call(this, value);
      },
    });
    (await import("/src/store/workbenchStore.ts")).flashToast("첫 안내");
  });
  await expect(dismiss).toHaveText("첫 안내");
  expect(await dismiss.getAttribute("data-scroll-written")).toBeNull();
});

test("긴 토스트를 읽다가 다른 안내가 오면 초점을 유지하고 첫 줄부터 보여 준다", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 400 });
  await prepare(page);
  const show = (text: string) => page.evaluate(async message => {
    (await import("/src/store/workbenchStore.ts")).flashToast(message);
  }, text);
  const dismiss = page.locator(".toast-dismiss");
  const detail = "상세 안내입니다. ".repeat(180);
  await show("첫 번째 안내. " + detail);
  await dismiss.focus();
  await dismiss.evaluate(button => { button.scrollTop = button.scrollHeight; });
  const position = await dismiss.evaluate(button => button.scrollTop);
  expect(position).toBeGreaterThan(0);
  await show("첫 번째 안내. " + detail);
  await expect(page.locator(".toast-repeat")).toBeAttached();
  await expect(dismiss).toHaveJSProperty("scrollTop", position);

  await show("두 번째 안내. " + detail);
  await expect(dismiss).toContainText("두 번째 안내.");
  await expect(dismiss).toBeFocused();
  await expect(dismiss).toHaveJSProperty("scrollTop", 0, { timeout: 1500 });
});

test("긴 안내 토스트는 4초보다 오래 보이고 포인터가 떠난 뒤 남은 시간만큼 유지된다", async ({ page }) => {
  await prepareToastClock(page);
  const toast = page.locator(".toast");
  // 65자 — 6.5초.
  const long = "아직 이전 기록을 재생 중인 터미널이라 입력을 보관할 수 없어 보내지 못했습니다. 재생이 끝난 뒤 다시 입력해 주세요";
  await page.evaluate(async (message) => (await import("/src/store/workbenchStore.ts")).flashToast(message), long);
  await expect(toast).toHaveText(long);

  // 예전 표시 시간(4초)이 지나도 남아 있다.
  await page.clock.fastForward(4500);
  await expect(toast).toBeVisible();

  // 포인터를 올려 두면 제 시간이 지나도 남는다.
  await toast.hover();
  await page.clock.fastForward(3000);
  await expect(toast).toHaveText(long);

  // 포인터를 올리기 직전 남아 있던 2초만 이어서 센다.
  await page.mouse.move(5, 5);
  await page.clock.fastForward(1900);
  await expect(toast).toHaveText(long, { timeout: 1000 });
  await page.clock.fastForward(100);
  await expect(toast).toHaveCount(0, { timeout: 1000 });
});

test("긴 터미널 이름이 포함된 입력 경고 토스트를 좁은 창에서도 끝까지 읽고 닫을 수 있다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live] .xterm-helper-textarea:focus")).toHaveCount(1);
  const title = "build_" + "0123456789abcdef".repeat(4);
  await page.evaluate(async name => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    state.paneTitle(state.focusedLeafId!, name, null);
    window.__mockDaemon!.client.sessionInput = async () => {
      throw Object.assign(new Error("input outcome unknown"), { code: "INPUT_OUTCOME_UNKNOWN" });
    };
  }, title);
  await page.keyboard.type("a");
  const toast = page.locator(".toast");
  const dismiss = toast.getByRole("button", { name: /알림 닫기/ });
  await expect(dismiss).toContainText(title);
  await expect(dismiss).toContainText("터미널을 확인하세요.");

  // 일반 터미널은 600px 이하에서 모바일 홈으로 전환된다. 회전해도 유지되는 자동 입력 화면에서 확인한다.
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-page")).toBeVisible();
  for (const [width, height] of [[640, 400], [390, 844], [320, 568]]) {
    await page.setViewportSize({ width, height });
    await expect(dismiss).toBeVisible();
    const overflow = await dismiss.evaluate(button => {
      const rect = button.getBoundingClientRect();
      return {
        outside: Math.max(0, -rect.left, rect.right - window.innerWidth),
        inside: button.scrollWidth - button.clientWidth,
      };
    });
    expect.soft(overflow, `${width}×${height}`).toEqual({ outside: 0, inside: 0 });
  }
  await dismiss.click();
  await expect(toast).toHaveCount(0);
});

for (const [width, height, review] of [[320, 568, false], [390, 844, false], [320, 568, true]] as const) {
  test(`여러 줄로 감긴 긴 오류 토스트를 처음부터 끝까지 읽고 닫는다 (${width}×${height}${review ? ", 검토 중" : ""})`, async ({ page }) => {
    await prepare(page);
    if (review) {
      await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
      await page.evaluate(async () => {
        const client = window.__mockDaemon!.client;
        await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
        const rule = await client.automationCreate({ spec: {
          name: "검토", target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
          text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
        } });
        await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
      });
    }
    await page.locator(".automation-button").click();
    await expect(page.locator(".automation-page")).toBeVisible();
    if (review) await expect(page.locator("[data-pending-review]")).toBeVisible();
    await page.setViewportSize({ width, height });
    const path = "/workspace/" + "build_output_0123456789abcdef/".repeat(60) + "a".repeat(96) + ".log";
    const message = `파일을 열지 못했습니다. ${path} 경로와 권한을 확인하세요.`;
    await page.evaluate(async text => (await import("/src/store/workbenchStore.ts")).flashToast(text), message);
    const dismiss = page.locator(".toast").getByRole("button", { name: /알림 닫기/ });
    await expect(dismiss).toHaveText(message);
    const bounds = await dismiss.evaluate(button => {
      const box = button.getBoundingClientRect();
      const text = document.createRange();
      text.selectNodeContents(button);
      const lines = text.getClientRects();
      return {
        top: box.top, bottom: box.bottom, left: box.left, right: box.right,
        firstLine: lines[0].top, lines: lines.length,
        outerOverflow: button.parentElement!.scrollHeight - button.parentElement!.clientHeight,
        overflow: button.scrollWidth - button.clientWidth,
        reachable: document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2) === button,
      };
    });
    expect(bounds.lines).toBeGreaterThan(1);
    expect(bounds.overflow).toBe(0);
    expect(bounds.outerOverflow).toBe(0);
    expect(bounds.left).toBeGreaterThanOrEqual(0);
    expect(bounds.right).toBeLessThanOrEqual(width);
    expect(bounds.top).toBeGreaterThanOrEqual(0);
    expect(bounds.bottom).toBeLessThanOrEqual(height);
    expect(bounds.firstLine).toBeGreaterThanOrEqual(bounds.top);
    expect(bounds.reachable).toBe(true);
    await dismiss.press("End");
    await expect.poll(() => dismiss.evaluate(button => {
      const text = document.createRange();
      text.selectNodeContents(button);
      return text.getBoundingClientRect().bottom - button.getBoundingClientRect().bottom;
    })).toBeLessThanOrEqual(1);
    await dismiss.click();
    await expect(dismiss).toHaveCount(0);
  });
}

test("토스트에 키보드 초점이 있는 동안 자동 닫힘을 멈추고 초점이 떠나면 남은 시간만 이어간다", async ({ page }) => {
  await prepareToastClock(page);
  await page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).flashToast("notice", 4000));
  const dismiss = page.locator(".toast-dismiss");
  await page.clock.fastForward(1000);
  await dismiss.focus();
  await page.clock.fastForward(4500);
  await expect(dismiss).toBeFocused({ timeout: 1000 });

  const next = page.getByTestId("new-tab-button");
  await next.focus();
  await page.clock.fastForward(2900);
  await expect(dismiss).toBeVisible({ timeout: 1000 });
  await page.clock.fastForward(100);
  await expect(dismiss).toHaveCount(0, { timeout: 1000 });
  await expect(next).toBeFocused();
});

test("토스트를 읽는 중 같은 안내가 다시 오면 포인터와 초점이 모두 떠난 뒤 새 표시 시간을 센다", async ({ page }) => {
  await prepareToastClock(page);
  const show = () => page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).flashToast("notice", 4000));
  await show();
  const dismiss = page.locator(".toast-dismiss");
  await page.clock.fastForward(2500);
  await dismiss.hover();
  await dismiss.focus();
  await show();
  await page.clock.fastForward(5000);
  await page.mouse.move(5, 5);
  await page.clock.fastForward(5000);
  await expect(dismiss).toBeFocused();
  await page.getByTestId("new-tab-button").focus();
  await page.clock.fastForward(3900);
  await expect(dismiss).toBeVisible({ timeout: 1000 });
  await page.clock.fastForward(100);
  await expect(dismiss).toHaveCount(0, { timeout: 1000 });
});

test("Escape dismisses an open toast without consuming Escape when no toast is open", async ({ page }) => {
  await prepare(page);
  const toast = page.locator(".toast");
  await page.evaluate(async () => (await import("/src/store/workbenchStore.ts")).flashToast("notice"));
  await expect(toast).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(toast).toHaveCount(0);

  const prevented = await page.evaluate(() => {
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return event.defaultPrevented;
  });
  expect(prevented).toBe(false);
});

test("알림 패널에서 초점이 빠져도 첫 Escape는 패널만 닫고 다음 Escape가 토스트를 닫는다", async ({ page }) => {
  await prepare(page);
  const shell = page.locator('.modal[data-kind="shell-select"]');
  await expect(shell.or(page.locator('.pane-body[data-phase="live"]')).first()).toBeVisible();
  if (await shell.isVisible()) await page.keyboard.press("Escape");
  await page.evaluate(async () => {
    const { useNotificationStore } = await import("/src/features/notifications/notificationStore.ts");
    useNotificationStore.getState().push({
      id: "done", kind: "workload-finished", title: "Build complete", detail: null,
      at: new Date().toISOString(), sessionId: null, acknowledged: false,
    });
    (await import("/src/store/workbenchStore.ts")).useWorkbenchStore.getState().setToast("notice");
  });
  const bell = page.locator(".notif-bell");
  await bell.press("Enter");
  const panel = page.locator(".notif-panel");
  const toast = page.locator(".toast");
  await expect(panel).toBeVisible();
  await expect(toast).toBeVisible();
  await page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await expect(page.locator("body")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(panel).toHaveCount(0);
  await expect(toast).toContainText("notice", { timeout: 1000 });
  await expect(bell).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(toast).toHaveCount(0);
});

test("layout Escape keeps priority over an open toast", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    const store = await import("/src/store/workbenchStore.ts");
    store.useWorkbenchStore.getState().setPage("layout");
    store.flashToast("notice");
  });
  await expect(page.locator(".toast")).toBeVisible();
  const result = await page.evaluate(async () => {
    const store = await import("/src/store/workbenchStore.ts");
    const event = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(event);
    return { page: store.useWorkbenchStore.getState().page, toast: store.useWorkbenchStore.getState().toast };
  });
  expect(result).toEqual({ page: "terminal", toast: "notice" });
});
