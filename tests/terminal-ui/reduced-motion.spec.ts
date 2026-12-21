import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("터미널 기본 커서는 모션 감소 설정에 따라 열린 상태에서도 깜박임을 전환한다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const term = await page.evaluateHandle(async () => {
    const path = "/src/features/terminal/xtermSetup.ts";
    const { createDefaultTerminalFactory } = await import(path);
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const terminal = createDefaultTerminalFactory()();
    terminal.open(host);
    terminal.focus();
    return terminal;
  });
  const cursor = page.locator(".xterm-rows.xterm-focus .xterm-cursor");
  await expect(cursor).toHaveCSS("animation-name", "none");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await expect(cursor).toHaveCSS("animation-name", /^blink_/);
  await page.emulateMedia({ reducedMotion: "reduce" });
  await expect(cursor).toHaveCSS("animation-name", "none");
  await term.evaluate(terminal => terminal.dispose());
});

test("열린 터미널의 스크롤바는 모션 감소 시 페이드 없이 나타나고 사라진다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const term = await page.evaluateHandle(async () => {
    const path = "/src/features/terminal/xtermSetup.ts";
    const { createDefaultTerminalFactory } = await import(path);
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    const terminal = createDefaultTerminalFactory()();
    terminal.open(host);
    await new Promise<void>(resolve => terminal.write("line\r\n".repeat(100), resolve));
    return terminal;
  });
  const area = page.locator(".xterm-scrollable-element");
  const bar = area.locator(".scrollbar.vertical");
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion });
    await area.dispatchEvent("mouseover");
    await expect(bar).toHaveClass(/\bvisible\b/);
    await expect(bar).toHaveCSS("transition-duration", reducedMotion === "reduce" ? "0s" : "0.1s");
    await expect(bar).toHaveCSS("opacity", "1");
    await area.dispatchEvent("mouseleave");
    await expect(bar).toHaveClass(/\binvisible\b.*\bfade\b/);
    await expect(bar).toHaveCSS("transition-duration", reducedMotion === "reduce" ? "0s" : "0.8s");
    await expect(bar).toHaveCSS("opacity", "0");
  }
  await term.evaluate(terminal => terminal.dispose());
});

test("입력 언어 표시는 모션 감소 시 제자리에 머물고 두 설정 모두 1초 뒤에 사라진다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  for (const reducedMotion of ["no-preference", "reduce"] as const) {
    await page.emulateMedia({ reducedMotion });
    const sample = await page.evaluate(async () => {
      const { showImeBalloon } = await import("/src/features/terminal/imeToggle.ts");
      const element = document.querySelector(".xterm")!;
      showImeBalloon({ element }, { available: true, native: true, family: "ko", sourceId: "ko", reason: null });
      const balloon = element.querySelector(".ime-mode-balloon")!;
      const animation = balloon.getAnimations()[0];
      animation.pause();
      const transforms = [0, 350, 999].map(ms => {
        animation.currentTime = ms;
        return getComputedStyle(balloon).transform;
      });
      animation.currentTime = 350;
      const visible = getComputedStyle(balloon).opacity;
      const duration = animation.effect!.getTiming().duration;
      animation.finish();
      return { transforms, visible, duration };
    });
    expect(sample.duration).toBe(1000);
    expect(sample.visible).toBe("1");
    expect(new Set(sample.transforms).size).toBe(reducedMotion === "reduce" ? 1 : 3);
    await expect(page.locator(".ime-mode-balloon")).toHaveCount(0);
  }
});

function tabEffects(panel: Locator) {
  return panel.evaluateHandle(el => {
    const ended: string[] = [];
    el.addEventListener("animationend", event => {
      if (event.target === el) ended.push((event as AnimationEvent).animationName);
    });
    return ended;
  });
}

test("탭 전환이 끝난 뒤 모션 설정만 변경해도 전환 효과를 다시 재생하지 않는다", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await expect(page.locator(".tab-bar")).toHaveAttribute("aria-busy", "false");
  const panel = page.locator(".split-scroll");
  const effects = await tabEffects(panel);
  await page.getByTestId("new-tab-button").click();
  await expect.poll(() => effects.jsonValue()).toEqual(["tab-slide-next"]);
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    await panel.evaluate(el => Promise.all(el.getAnimations().map(animation => animation.finished)));
  }
  expect(await effects.jsonValue()).toEqual(["tab-slide-next"]);
});

test("넘치는 탭 막대는 활성 탭과 키보드 초점을 표시할 때 현재 모션 설정을 따른다", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 580 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const bar = page.locator(".tab-bar");
  await expect(bar).toHaveAttribute("aria-busy", "false");
  const tabs = page.getByRole("tab");
  const add = page.getByTestId("new-tab-button");
  for (let i = 0; i < 6; i++) await add.click();
  await expect(tabs.last()).toBeInViewport({ ratio: 0.99 });
  expect(await bar.evaluate(el => el.scrollLeft)).toBeGreaterThan(0);

  // 프레임 속도와 무관하게 앱이 요청한 방식을 확인하고 실제 스크롤도 그대로 수행한다.
  const calls = await bar.evaluateHandle(el => {
    const behaviors: ScrollBehavior[] = [];
    const scroll = el.scrollTo.bind(el);
    el.scrollTo = (options: ScrollToOptions | number = {}, y?: number) => {
      if (typeof options === "number") return scroll(options, y ?? 0);
      if (options.behavior) behaviors.push(options.behavior);
      scroll(options);
    };
    return behaviors;
  });
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    const expected = reducedMotion === "reduce" ? "instant" : "smooth";
    await tabs.last().focus();
    await page.keyboard.press("Home");
    await expect(tabs.first()).toBeFocused();
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    if (reducedMotion === "reduce") {
      // 즉시 이동 직후 0을 읽어도 직전 스크롤의 마지막 프레임이 첫 탭을 다시 밀 수 있다.
      await bar.evaluate(() => new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      await expect(tabs.first()).toBeInViewport({ ratio: 1 });
    }
    await expect.poll(() => bar.evaluate(el => el.scrollLeft)).toBe(0);
    expect(await calls.evaluate(list => list.splice(0))).toContain(expected);

    const effects = await tabEffects(page.locator(".split-scroll"));
    await add.click();
    await expect(tabs.last()).toBeInViewport({ ratio: 0.99 });
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    expect(await calls.evaluate(list => list.splice(0))).toContain(expected);
    await expect.poll(() => effects.jsonValue()).toEqual([reducedMotion === "reduce" ? "tab-fade" : "tab-slide-next"]);
  }
});

test("탭 막대 이동 도중 모션 감소를 켜면 초점이 있는 탭까지 즉시 이동한다", async ({ page }) => {
  await page.setViewportSize({ width: 700, height: 580 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const bar = page.locator(".tab-bar");
  await expect(bar).toHaveAttribute("aria-busy", "false");
  const tabs = page.getByRole("tab");
  for (let i = 0; i < 8; i++) await page.getByTestId("new-tab-button").click();
  await expect(tabs.last()).toBeInViewport({ ratio: 0.99 });
  await tabs.last().focus();
  const start = await bar.evaluate(el => el.scrollLeft);
  expect(start).toBeGreaterThan(0);
  await page.keyboard.press("Home");
  await page.waitForFunction(x => document.querySelector(".tab-bar")!.scrollLeft < x, start);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const position = await bar.evaluate(el => new Promise<number>(resolve => {
    requestAnimationFrame(() => requestAnimationFrame(() => resolve(el.scrollLeft)));
  }));
  expect(position).toBe(0);
  await expect(tabs.first()).toBeFocused();
  await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
});
