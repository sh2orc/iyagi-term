import { expect, test, type Page } from "@playwright/test";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

/**
 * 좁은 창(900px 이하)에서는 상단 도구 막대의 글자 단추가 줄어(+ 새 AI 작업 → + AI, + 새 터미널 · zsh → + zsh)
 * 탭 자리를 남긴다 — 640px 영어 창에서 탭 막대가 94px까지 줄어 탭이 하나도 다 보이지 않았다. 줄인 글자는
 * 화면에서만 감추므로 단추 이름(낭독)은 그대로이고, 넓은 창은 예전 그대로다.
 * 그 뒤 상단에 들어온 호스트 선택 칸이 탭 막대를 다시 119px로, 원격 호스트를 고르면 0px로 눌렀다 — 이 칸은
 * 좁은 창에서 이 컴퓨터면 아이콘만 남고, 길이가 변하는 글(호스트 설명·자동 배치 결과)은 줄 밖에 보인다.
 */

const width = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => el.getBoundingClientRect().width);

/** 화면에 그려진 글자(textContent와 달리 display:none인 줄인 글자는 빠진다). */
const shown = (page: Page, selector: string) =>
  page.locator(selector).first().evaluate((el) => (el as HTMLElement).innerText.trim());

async function open(page: Page, size: number, language: "ko" | "en"): Promise<void> {
  await page.setViewportSize({ width: size, height: 600 });
  await prepare(page);
  if (language === "en") await page.evaluate(`import("/src/i18n/index.ts").then((m) => m.useI18nStore.setState({ language: "en" }))`);
}

const shellButton = ".shell-picker > button.primary:not(.shell-picker-toggle)";

test("320px 상단 탐색에서 Enter를 길게 눌러도 언어가 한 번만 전환된다", async ({ page }) => {
  await open(page, 640, "ko");
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  await page.setViewportSize({ width: 320, height: 600 });
  const language = page.locator(".top-actions .lang-toggle");
  await expect(language).toHaveAccessibleName("영어로 전환");
  await language.focus();
  await page.keyboard.down("Enter");
  await expect(language).toHaveAccessibleName("Switch to Korean");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(language).toHaveAccessibleName("Switch to Korean", { timeout: 1000 });
  await expect(language).toBeFocused();
  await expect(language).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(language).toHaveAccessibleName("영어로 전환");
});

test("상단 탐색의 모든 활성 도구에 일반 Tab과 Shift+Tab으로 초점 표시를 유지하며 이동한다", async ({ page }) => {
  await open(page, 640, "ko");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await expect(page.locator(shellButton)).toBeEnabled();
  const tools = page.locator(".top-actions :is(button:enabled, select:enabled, summary):visible");
  const add = page.getByTestId("new-tab-button");
  const stops = [add, ...await tools.all()];
  await add.focus();
  for (const key of ["Tab", "Shift+Tab"]) {
    for (const target of stops.slice(1)) {
      await page.keyboard.press(key);
      await expect(target).toBeFocused({ timeout: 1000 });
      await expect(target).toBeInViewport({ ratio: 1 });
      expect(await target.evaluate(el => el.matches(":focus-visible") && getComputedStyle(el).outlineStyle !== "none")).toBe(true);
    }
    stops.reverse();
  }
});

test("AI 작업 탭에서 키보드로 작성 사이드바를 열고 Esc로 닫으면 새 AI 작업 버튼으로 돌아간다", async ({ page }) => {
  await open(page, 640, "ko");
  await seedAndOpen(page);
  const button = page.getByTestId("new-mission-button");
  await button.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mission-create-sidebar")).toHaveCount(0);
  await expect(button).toBeFocused({ timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
});

test("새 AI 작업 버튼이 키보드로 연 작성 패널의 펼침 상태를 알린다", async ({ page }) => {
  await open(page, 640, "ko");
  const button = page.getByTestId("new-mission-button");
  await expect(button).toBeEnabled();
  await expect(button).toHaveAccessibleName(/새 AI 작업/);
  await expect.soft(button).toHaveAttribute("aria-expanded", "false", { timeout: 1000 });
  await button.press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  await expect(button).toHaveAttribute("aria-expanded", "true", { timeout: 1000 });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("mission-create-sidebar")).toHaveCount(0);
  await expect(button).toHaveAttribute("aria-expanded", "false");
});

/** 상단 줄 밖으로 나간 컨트롤의 이름. */
const outsideTopBar = (page: Page) => page.evaluate(() => {
  const row = document.querySelector(".top-bar")!.getBoundingClientRect();
  return Array.from(document.querySelectorAll(".top-actions :is(button, select, summary)"))
    .filter((el) => {
      const r = el.getBoundingClientRect();
      return r.left < row.left || r.right > row.right || r.top < row.top || r.bottom > row.bottom;
    })
    .map((el) => el.getAttribute("aria-label") ?? el.textContent);
});

test("원격 호스트 선택 후 창을 좁혀도 상단 조작이 화면 안에 있고 키보드로 설정을 열 수 있다", async ({ page, browserName }) => {
  await open(page, 640, "ko");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(() => window.__mockHosts!.add("a".repeat(64), "Mac mini"));
  await page.locator(".top-actions .host-select").selectOption("a".repeat(64));
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  const settings = page.locator(".top-actions").getByRole("button", { name: "설정", exact: true });
  for (const width of [600, 560, 520, 481, 375, 320]) {
    await page.setViewportSize({ width, height: 600 });
    expect(await outsideTopBar(page), `${width}px`).toEqual([]);
    expect(await page.locator(".top-bar").evaluate(el => el.scrollWidth - el.clientWidth), `${width}px`).toBe(0);
    await page.locator(".top-actions .shell-picker-toggle").click({ trial: true });
  }
  await page.getByTestId("new-tab-button").focus();
  for (let i = 0; i < 20 && !await settings.evaluate(el => el === document.activeElement); i++) {
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  }
  await expect(settings).toBeFocused();
  await expect(settings).toBeInViewport({ ratio: 1 });
  expect(await page.locator(".top-bar").evaluate(el => el.getBoundingClientRect().left)).toBe(0);
  await page.keyboard.press("Enter");
  await expect(page.locator(".settings-page")).toBeVisible();
});

test("작업 작성 중 상단 도구가 줄바꿈돼도 셸 메뉴와 키보드 초점이 화면 안에 남는다", async ({ page }) => {
  await open(page, 640, "ko");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const load = (path: string) => import(path);
    const { customProfile } = await load("/src/features/terminal/shellProfiles.ts");
    const { useShellProfileStore } = await load("/src/stores/shellProfileStore.ts");
    for (let i = 0; i < 16; i++) {
      useShellProfileStore.getState().addCustom(customProfile("Profile " + i, "/bin/zsh", []));
    }
  });
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  const toggle = page.getByRole("button", { name: "셸 프로필 선택", exact: true });
  const menu = page.getByRole("menu", { name: "셸 프로필", exact: true });
  const items = menu.locator(".shell-picker-start");
  for (const [width, height] of [[320, 568], [375, 600], [568, 320]]) {
    await page.setViewportSize({ width, height });
    await toggle.press("ArrowDown");
    await expect(items.first()).toBeFocused();
    await expect(menu).toBeInViewport({ ratio: 1 });
    await expect(items.first()).toBeInViewport({ ratio: 1 });
    await page.keyboard.press("End");
    await expect(items.last()).toBeFocused();
    await expect(items.last()).toBeInViewport({ ratio: 1 });
    await expect(page.getByTestId("new-tab-button")).toBeInViewport({ ratio: 1 });
    await items.last().click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(menu).toBeHidden();
    await expect(toggle).toBeFocused();
  }
});

for (const size of [320, 375]) {
  test(`${size}px에서 키보드로 탭을 선택하고 화면 밀림 없이 설정으로 이동한다`, async ({ page, browserName }) => {
    await open(page, 640, "ko");
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const add = page.getByTestId("new-tab-button");
    await add.press("Enter");
    const tabs = page.getByRole("tablist").getByRole("tab");
    await expect(tabs).toHaveCount(2);
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await tabs.last().press("ArrowLeft");
    await expect(tabs.first()).toBeFocused();
    await expect(tabs.last()).toHaveAttribute("aria-selected", "true");
    await page.keyboard.press("Enter");
    await expect(tabs.first()).toHaveAttribute("aria-selected", "true");
    await page.getByTestId("new-mission-button").press("Enter");
    await expect(page.getByTestId("create-goal")).toBeFocused();
    await page.setViewportSize({ width: size, height: 600 });
    await expect.poll(() => outsideTopBar(page), { timeout: 1300 }).toEqual([]);
    const settings = page.locator(".top-actions").getByRole("button", { name: "설정", exact: true });
    await add.focus();
    for (let i = 0; i < 20 && !await settings.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    }
    await expect(settings).toBeFocused();
    await expect(settings).toBeInViewport({ ratio: 1 });
    expect(await page.locator(".top-bar").evaluate(el => el.getBoundingClientRect().left)).toBe(0);
    await page.keyboard.press("Enter");
    await expect(page.locator('.settings-nav [aria-current="page"]')).toHaveCount(1);
  });
}

test("좁은 영어 창: 글자 단추가 줄어 탭이 보이고, 이름과 동작은 그대로다", async ({ page }) => {
  await open(page, 640, "en");
  for (let i = 0; i < 2; i += 1) await page.getByTestId("new-tab-button").click();
  await expect(page.getByRole("tab")).toHaveCount(3);

  const mission = page.getByRole("button", { name: "+ New AI mission", exact: true });
  await expect(mission).toBeVisible();
  expect(await width(page, ".new-mission-button")).toBeLessThan(60);
  await expect(page.locator(".new-mission-button .toolbar-label-short")).toBeVisible();
  expect(await width(page, ".new-mission-button .toolbar-label-full")).toBeLessThanOrEqual(1);
  await expect(page.locator(shellButton)).toHaveAccessibleName("New terminal (zsh)");
  expect(await width(page, shellButton)).toBeLessThan(70);
  // 아이콘만 남은 호스트 칸도 이름이 있고, 무엇이 골라져 있는지 툴팁으로 읽는다.
  const host = page.locator(".top-actions .host-select");
  expect(await width(page, ".top-actions .host-select")).toBeLessThan(30);
  await expect(host).toHaveAccessibleName("New terminal host");
  await expect(page.locator(".top-actions .host-select-control")).toHaveAttribute("title", "New terminal host: This computer");
  // 예전에는 탭 막대가 94px이라 탭이 하나도 다 보이지 않았다 — 이제 둘 이상이 다 보인다(글꼴에 따라 셋).
  expect(await width(page, "nav.tab-bar")).toBeGreaterThan(240);
  // 막 연 탭으로 막대가 부드럽게 말리는 중일 수 있다 — 멈출 때까지 다시 잰다.
  const wholeTabs = () => page.evaluate(() => {
    const bar = document.querySelector("nav.tab-bar")!.getBoundingClientRect();
    return Array.from(document.querySelectorAll('[role="tab"]'))
      .map((tab) => tab.getBoundingClientRect())
      .filter((r) => r.left >= bar.left - 0.5 && r.right <= bar.right + 0.5).length;
  });
  await expect.poll(wholeTabs).toBeGreaterThanOrEqual(2);

  // 줄인 단추도 예전과 같은 일을 한다.
  const panes = page.locator(".terminal-pane");
  const before = await panes.count();
  await page.locator(shellButton).click();
  await expect(panes).toHaveCount(before + 1);
  await mission.click();
  await expect(page.getByTestId("mission-create")).toBeVisible();
});

test("넓은 창은 예전 그대로 전체 글자를 보인다", async ({ page }) => {
  await open(page, 1280, "ko");
  const mission = page.getByRole("button", { name: "+ 새 AI 작업", exact: true });
  await expect(mission).toBeVisible();
  expect(await shown(page, ".new-mission-button")).toBe("+ 새 AI 작업");
  expect(await shown(page, shellButton)).toBe("+ 새 터미널 · zsh");
  await expect(page.locator(shellButton)).toHaveAccessibleName("새 터미널(zsh)");
  expect(await width(page, ".new-mission-button")).toBeGreaterThan(70);
});

for (const [size, room] of [[640, 170], [1280, 500]] as const) {
  test(`호스트 칸의 값이 무엇이든 탭 막대와 단추를 밀어내지 않는다 (${size}px)`, async ({ page }) => {
    await open(page, size, "en");
    await page.evaluate(() => window.__mockHosts!.add("a".repeat(64), "Mac mini"));
    const host = page.locator(".top-actions .host-select");
    for (const value of ["a".repeat(64), "__auto_custom_resources__", "__auto__"]) {
      await host.selectOption(value);
      expect(await outsideTopBar(page), value).toEqual([]);
      expect(await width(page, "nav.tab-bar"), value).toBeGreaterThan(room);
      // 다른 컴퓨터에 여는 것은 좁은 창에서도 이름으로 보인다.
      expect(await width(page, ".top-actions .host-select"), value).toBeGreaterThan(90);
    }
    await expect(page.getByRole("button", { name: "New terminal", exact: true })).toBeVisible();

    // 목업에는 자원 정보가 없어 자동 배치가 실패한다 — 이유는 토스트로 보이고 줄은 그대로다.
    await page.locator(shellButton).click();
    await expect(page.locator(".toast")).toContainText("Connected hosts or recent resource information are unavailable.");
    expect(await outsideTopBar(page)).toEqual([]);
    expect(await width(page, "nav.tab-bar")).toBeGreaterThan(room);
  });
}

test("기본 셸의 이름이 길면 모자란 만큼만 말줄임으로 줄어든다 — 도구는 창 안에, 탭은 제자리에 남는다", async ({ page }) => {
  // 사용자가 지은 이름에는 길이 제한이 없다. 640px 창에서 이 이름이면 ▾와 설정 단추가 창 밖으로 나가고 탭 막대가 0px이 됐다 —
  // Tab으로 그 단추에 가면 앱 화면 전체가 옆으로 밀려 돌아오지 않았다.
  const label = "Production bastion (Tokyo) with kube context and audit log";
  const sizes = [640, 781, 901, 1000];
  const start = page.locator(shellButton);
  const cut = () => start.evaluate((el) => el.scrollWidth > el.clientWidth);
  const others = async () => [await width(page, ".new-mission-button"), await width(page, ".top-actions .host-select-control")];

  await open(page, 640, "en");
  for (let i = 0; i < 3; i += 1) await page.getByTestId("new-tab-button").click();
  await expect(page.getByRole("tab")).toHaveCount(4);
  const natural: number[][] = [];
  for (const size of sizes) {
    await page.setViewportSize({ width: size, height: 600 });
    // 탭이 많아 막대가 넘쳐도 짧은 이름은 줄지 않는다 — 탭이 막대 안에서 말린다.
    expect(await cut(), `zsh ${size}px`).toBe(false);
    natural.push(await others());
  }

  await page.evaluate(async (label) => {
    const load = (path: string) => import(path);
    const { customProfile } = await load("/src/features/terminal/shellProfiles.ts");
    const { useShellProfileStore } = await load("/src/stores/shellProfileStore.ts");
    useShellProfileStore.getState().addCustom(customProfile(label, "/bin/zsh", []));
    useShellProfileStore.getState().setDefault(`custom:${label}`);
  }, label);
  // 줄인 글자는 화면에서만 줄고, 이름(낭독)과 툴팁에는 전체가 남는다.
  await expect(start).toHaveAccessibleName(`New terminal (${label})`);
  await expect(start).toHaveAttribute("title", `New terminal (${label})`);
  for (const [i, size] of sizes.entries()) {
    await page.setViewportSize({ width: size, height: 600 });
    expect(await outsideTopBar(page), `${size}px`).toEqual([]);
    expect(await width(page, "nav.tab-bar"), `${size}px`).toBeGreaterThanOrEqual(110);
    expect(await cut(), `${size}px`).toBe(true);
    // 줄어드는 것은 셸 이름뿐이다 — 다른 글자 단추와 호스트 칸은 그대로다.
    for (const [j, value] of (await others()).entries()) expect(value, `${size}px`).toBeCloseTo(natural[i][j], 0);
  }
  await expect(start).toHaveCSS("text-overflow", "ellipsis");

  // 자리가 있는 창에서는 이름이 다 보인다.
  await page.setViewportSize({ width: 1440, height: 600 });
  expect(await cut()).toBe(false);
});

test("좁은 영어 작성 패널에서 미확인 비용 처리 방식을 가로 스크롤 없이 변경한다", async ({ page }) => {
  await open(page, 640, "en");
  await page.getByTestId("new-mission-button").press("Enter");
  const form = page.getByTestId("mission-create");
  const settings = form.getByTestId("create-run-settings");
  await settings.locator("summary").press("Enter");
  const policy = settings.getByRole("combobox", { name: "When cost cannot be established" });
  await expect(policy).toBeVisible();
  const overhang = await policy.evaluate(select =>
    select.getBoundingClientRect().right - select.closest("details")!.getBoundingClientRect().right);
  expect(overhang).toBeLessThanOrEqual(1);
  expect(await form.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await policy.selectOption("allow_with_notice");
  await expect(policy).toHaveValue("allow_with_notice");
});

test("좁은 창에서 작업 작성 사이드바를 Tab으로 이동하면 하단 버튼이 초점을 가리지 않는다", async ({ page }) => {
  await open(page, 640, "ko");
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  // 작성 화면은 팀 전체 모델 하나를 먼저 보여 준다. 그 앞에 목표 예시·이동 단추들이 Tab 순서에 든다.
  const model = page.getByTestId("assign-team-model");
  await expect(model).toBeVisible();
  for (let i = 0; i < 20 && !(await model.evaluate(el => el === document.activeElement)); i++) {
    await page.keyboard.press("Tab");
  }
  await expect(model).toBeFocused();
  await expect.poll(() => model.evaluate(el => {
    const actions = el.closest(".mission-create")!.querySelector(".mission-create-actions")!;
    return el.getBoundingClientRect().bottom - actions.getBoundingClientRect().top;
  }), { timeout: 1500 }).toBeLessThanOrEqual(0);
});

test("키보드로 상단 도구를 열면 화면 제목의 초점 표시가 보인다", async ({ page, browserName }) => {
  await open(page, 601, "ko");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+t" : "Control+Shift+t");
  for (const [button, title] of [
    [".layout-editor-button", "#layout-editor-title"],
    [".automation-button", "#automation-title"],
  ]) {
    await expect(page.locator(".empty-actions .primary")).toBeFocused();
    const trigger = page.locator(button);
    for (let i = 0; i < 20 && !await trigger.evaluate(el => el === document.activeElement); i++) {
      await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
    }
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    const heading = page.locator(title);
    await expect(heading).toBeFocused();
    await expect(heading).toHaveCSS("outline-style", "solid");
    await page.keyboard.press("Escape");
  }
});

test("좁은 창의 긴 셸 프로필 이름이 기본 설정 단추를 덮거나 가로 스크롤을 만들지 않는다", async ({ page }) => {
  await open(page, 640, "ko");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const label = "DevelopmentEnvironment".repeat(4) + "staging";
  await page.evaluate(async label => {
    const load = (path: string) => import(path);
    const { customProfile } = await load("/src/features/terminal/shellProfiles.ts");
    const { useShellProfileStore } = await load("/src/stores/shellProfileStore.ts");
    useShellProfileStore.getState().addCustom(customProfile(label, "/bin/zsh", []));
  }, label);
  await page.getByTestId("new-mission-button").press("Enter");
  await expect(page.getByTestId("create-goal")).toBeFocused();
  const toggle = page.locator(".top-actions .shell-picker-toggle");
  const menu = page.locator(".shell-picker-menu");
  const item = menu.locator(".shell-picker-item").filter({ hasText: label });
  for (const width of [320, 375, 640]) {
    await page.setViewportSize({ width, height: 600 });
    await toggle.press("ArrowDown");
    await expect(menu.locator(".shell-picker-start").first()).toBeFocused();
    await page.keyboard.press("End");
    await expect(item.locator(".shell-picker-start")).toBeFocused();
    expect(await menu.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    expect(await item.evaluate(row => {
      const label = row.querySelector(".shell-picker-label")!;
      const button = row.querySelector(".shell-picker-setdefault")!;
      return label.getBoundingClientRect().right <= button.getBoundingClientRect().left;
    })).toBe(true);
    await expect(item.locator(".shell-picker-label")).toBeInViewport({ ratio: 0.99 });
    await expect(item.locator(".shell-picker-setdefault")).toBeInViewport({ ratio: 0.99 });
    await item.locator(".shell-picker-setdefault").click({ trial: true });
    await page.keyboard.press("Escape");
    await expect(toggle).toBeFocused();
  }
});
