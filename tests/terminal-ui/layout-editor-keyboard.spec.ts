import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const width of [400, 568]) {
  test(`낮은 가로 화면에서 배치 편집을 열면 정리와 복귀 버튼이 스크롤 없이 모두 보인다 (${width}px)`, async ({ page }) => {
    await prepare(page);
    const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
    await page.setViewportSize({ width, height: 320 });
    await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
    const header = page.locator(".layout-editor-header");
    await expect(header.locator("h1")).toBeFocused();
    const buttons = header.getByRole("button");
    await expect(buttons).toHaveCount(2);
    for (const button of await buttons.all()) {
      await expect(button).toBeInViewport({ ratio: 0.99, timeout: 1500 });
    }
    expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await header.locator(".layout-editor-return").click();
    await expect(header).toBeHidden();
  });
}

test.describe("첫 배치", () => {
  test.use({ locale: "ko-KR", userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" });

  test("터미널이 없는 첫 그룹에서 안내에 따라 터미널을 연다", async ({ page }) => {
    await page.goto("/");
    await page.getByRole("dialog").getByRole("button", { name: "취소" }).press("Enter");
    await page.locator(".layout-editor-button").press("Enter");
    await page.locator(".layout-group-new").press("Enter");
    await page.locator(".layout-group-title-input").press("Enter");
    await expect(page.locator(".layout-roster-item")).toHaveCount(0);
    await expect(page.locator(".layout-group-empty")).toHaveText(/열기.*새 터미널/, { timeout: 2000 });
    await page.getByRole("button", { name: /^열기 ·/ }).press("Enter");
    await page.getByRole("button", { name: "새 터미널", exact: true }).press("Enter");
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await expect(page.getByRole("tab")).toHaveCount(1);
  });
});

/**
 * 배치 편집 화면(⇧⌘G)의 터미널 블록과 오른쪽 "배치됨" 항목은 끌거나 두 번 누르는 것으로만 다룰 수
 * 있어, Tab으로는 건너뛰어졌다(키보드로는 이 화면에서 터미널 하나 열 수 없었다). 이제 Tab으로 골라
 * Enter로 그 터미널로 가고, 배치됨 항목을 고르면 보드에서 그 블록을 짚는다.
 */

/** 그 탭 터미널의 leaf id(아직 세션이 없으면 null). */
function tabLeaf(page: Page, index: number): Promise<string | null> {
  return page.evaluate(`Promise.all([import("/src/store/workbenchStore.ts"), import("/src/features/terminal/splitTree.ts")])
    .then(([store, tree]) => {
      const s = store.useWorkbenchStore.getState();
      const leaf = tree.listLeaves(s.tabs[${index}].root).find((leaf) => s.panes[leaf.id]?.sessionId);
      return leaf ? leaf.id : null;
    })`);
}

const focusedLeaf = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().focusedLeafId)`);

/** Tab을 눌러 그 요소에 초점이 갈 때까지(최대 limit번) — 닿았는가. */
async function tabTo(page: Page, selector: string, key = "Tab", limit = 20): Promise<boolean> {
  for (let i = 0; i < limit; i += 1) {
    await page.keyboard.press(key);
    if (await page.evaluate((s) => document.activeElement?.matches(s) ?? false, selector)) return true;
  }
  return false;
}

test("배치 편집의 블록·배치됨 항목을 Tab으로 골라 Enter로 그 터미널로 간다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const layoutKey = darwin ? "Meta+Shift+g" : "Control+Shift+g";
  const tabs = page.getByRole("tab");
  // 두 번째 탭에도 터미널을 연다(새 탭은 비어 있다) — 보고 있는 탭은 두 번째다.
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(tabs).toHaveCount(2);
  await expect.poll(async () => Boolean((await tabLeaf(page, 0)) && (await tabLeaf(page, 1)))).toBe(true);
  const [first, second] = [(await tabLeaf(page, 0))!, (await tabLeaf(page, 1))!];
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");

  // 보드: 첫 탭의 블록까지 Tab으로 가서 Enter — 그 탭의 그 터미널로 돌아간다.
  await page.keyboard.press(layoutKey);
  const block = page.locator(`[data-layout-leaf-id="${first}"]`);
  await expect(block).toBeVisible();
  expect(await tabTo(page, `[data-layout-leaf-id="${first}"]`)).toBe(true);
  await expect(block).toHaveAttribute("role", "button");
  // 초점이 보인다(테두리 안쪽 2px 강조색 윤곽선).
  expect(await block.evaluate((el) => getComputedStyle(el).outlineStyle)).toBe("solid");
  await page.keyboard.press("Enter");
  await expect(block).toHaveCount(0);
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusedLeaf(page)).toBe(first);

  // 목록: 두 번째 탭 터미널의 배치됨 항목을 고르면 보드에서 그 블록을 짚고, Enter로 그리로 간다.
  await page.keyboard.press(layoutKey);
  await expect(page.locator(`[data-layout-leaf-id="${second}"]`)).toBeVisible();
  expect(await tabTo(page, `[data-layout-roster-leaf="${second}"]`)).toBe(true);
  await expect(page.locator(`[data-layout-leaf-id="${second}"]`)).toHaveClass(/\bhighlighted\b/);
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await expect.poll(() => focusedLeaf(page)).toBe(second);
});

test("사이드바에서 Tab으로 고른 터미널의 화면 밖 블록을 보여 주고 Space로 연다", async ({ page }) => {
  await page.setViewportSize({ width: 800, height: 420 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect.poll(() => tabLeaf(page, 1)).toBeTruthy();
  const second = await tabLeaf(page, 1);
  await page.getByRole("tab").first().click();
  await expect(page.getByRole("tab").first()).toHaveAttribute("aria-selected", "true");
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  const block = page.locator(`[data-layout-leaf-id="${second}"]`);
  await expect(block).toBeVisible();
  await expect(block).not.toBeInViewport({ ratio: 1 });
  await page.locator(".layout-roster-filter").focus();
  expect(await tabTo(page, `[data-layout-roster-leaf="${second}"]`)).toBe(true);
  await expect(block).toHaveClass(/\bhighlighted\b/);
  await expect(block).toBeInViewport({ ratio: 1 });
  await expect(page.locator(`[data-layout-roster-leaf="${second}"]`)).toBeFocused();
  await page.keyboard.press("Space");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
  await expect.poll(() => focusedLeaf(page)).toBe(second);
});

test("배치 편집 목록에서 실패한 터미널을 상태 라벨로 찾는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const leaf = (await tabLeaf(page, 0))!;
  await page.evaluate(async (leafId) => {
    const store = await import("/src/store/workbenchStore.ts");
    store.useWorkbenchStore.getState().panePhase(leafId, "failed", "injected failure");
  }, leaf);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  const item = page.locator(`[data-layout-roster-leaf="${leaf}"]`);
  await expect(item.locator(".layout-roster-state")).toHaveText("실패");
  await page.getByRole("searchbox", { name: "이름, 경로, 그룹 또는 상태로 검색" }).fill("실패");
  await expect(item).toBeVisible();
  await expect(page.locator(".layout-roster-item")).toHaveCount(1);
  await item.press("Enter");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
  await expect.poll(() => focusedLeaf(page)).toBe(leaf);
});

test("Tab으로 이동한 이름 바꾸기와 열기 버튼이 대상 그룹을 알려 준다", async ({ page, browserName }) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  await expect(page.locator(".layout-group-new")).toBeVisible();
  expect(await tabTo(page, ".layout-group-new", tab)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(page.getByRole("textbox", { name: "그룹 이름" })).toBeFocused();
  await page.keyboard.insertText("서버");
  await page.keyboard.press("Enter");
  const card = page.locator("[data-layout-tab-id]").last();
  for (const [action, label] of [["rename", "그룹 이름 바꾸기"], ["open", "열기"]]) {
    if (action === "open") await page.keyboard.press(tab);
    const button = card.locator(".layout-group-" + action);
    await expect(button).toBeFocused();
    await expect(button).toHaveCSS("outline-style", "solid");
    await expect(button).toHaveAccessibleName(new RegExp(label + ".*서버"), { timeout: 1000 });
  }
});

test("키보드로 그룹을 삭제하면 다음 그룹, 끝에서는 이전 그룹의 열기 버튼으로 이동한다", async ({ page, browserName }) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  const cards = page.locator("[data-layout-tab-id]");
  await expect(cards).toHaveCount(1);
  for (const name of ["화면", "서버"]) {
    expect(await tabTo(page, ".layout-group-new", tab)).toBe(true);
    await page.keyboard.press("Enter");
    const input = page.getByRole("textbox", { name: "그룹 이름" });
    await expect(input).toBeFocused();
    await page.keyboard.insertText(name);
    await page.keyboard.press("Enter");
  }

  // 새 그룹 이름을 확정한 뒤 두 번째 카드의 삭제 버튼으로 돌아간다.
  expect(await tabTo(page, ".layout-group:nth-child(2) .layout-group-delete", "Shift+" + tab)).toBe(true);
  await page.keyboard.press("Enter");
  await expect(cards).toHaveCount(2);
  await expect(cards.last().locator(".layout-group-open")).toBeFocused();
  await page.keyboard.press(tab);
  await expect(cards.last().locator(".layout-group-delete")).toBeFocused();
  await page.keyboard.press("Space");
  await expect(cards).toHaveCount(1);
  await expect(cards.first().locator(".layout-group-open")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".layout-editor-page")).toHaveCount(0);
});

test("그룹 이름·순서·삭제 이력을 되돌리고 새 편집 시 다시 실행을 비운다", async ({ page, browserName }) => {
  await prepare(page);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  const mod = process.platform === "darwin" ? "Meta" : "Control";
  const key = (key: string) => page.keyboard.press(key);
  await page.getByRole("button", { name: "배치 편집", exact: true }).press("Enter");
  const titles = page.locator(".layout-group-title");
  const first = await titles.first().innerText();
  expect(await tabTo(page, ".layout-group-new", tab)).toBe(true);
  await key("Enter");
  const input = page.locator(".layout-group-title-input");
  await expect(input).toBeFocused();
  const original = await input.inputValue();
  await page.keyboard.type("Server");
  await key("Enter");
  expect(await tabTo(page, ".layout-group-order button", tab)).toBe(true);
  await key("Space");
  await expect(titles).toHaveText(["Server", first]);
  await key("Control+z");
  await expect(titles).toHaveText([first, "Server"]);
  await expect(page.getByRole("button", { name: /Server.*앞으로/ })).toBeFocused({ timeout: 1200 });
  await key("Control+Shift+z");
  await expect(titles).toHaveText(["Server", first]);
  await expect(page.getByRole("button", { name: /Server.*뒤로/ })).toBeFocused({ timeout: 1200 });
  expect(await tabTo(page, ".layout-group-delete", "Shift+" + tab)).toBe(true);
  await key("Enter");
  await expect(titles).toHaveText([first]);
  await expect(page.locator(".layout-group-open")).toBeFocused();

  for (const names of [["Server", first], [first, "Server"], [first, original]]) {
    await key("Control+z");
    await expect(titles).toHaveText(names);
  }
  for (const names of [[first, "Server"], ["Server", first], [first]]) {
    await key("Meta+Shift+z");
    await expect(titles).toHaveText(names);
  }
  await key(mod + "+z");
  await expect(titles).toHaveText(["Server", first]);
  await page.locator(".layout-group-rename").first().press("Enter");
  await page.keyboard.type("Other");
  await key(mod + "+z");
  await expect(input).toHaveValue("Server");
  await key(mod + "+Shift+z");
  await expect(input).toHaveValue("Other");
  await key("Enter");
  await key(mod + "+Shift+z");
  await expect(titles).toHaveText(["Other", first]);
  const cards = page.locator(".layout-group");
  await cards.last().locator(".layout-group-grip").dragTo(cards.first(), { targetPosition: { x: 30, y: 70 } });
  await expect(titles).toHaveText([first, "Other"]);
  await key(mod + "+z");
  await expect(titles).toHaveText(["Other", first]);
});

test("그룹 삭제 실행 취소는 원래 그룹의 실행 중 세션을 새 화면에 한 번만 연결한다", async ({ page }) => {
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toBeVisible();
  await page.locator(".layout-editor-button").press("Enter");
  const card = page.locator(".layout-group");
  const id = await card.getAttribute("data-layout-tab-id");
  await page.locator(".layout-group-delete").press("Enter");
  const unplaced = page.locator("[data-layout-roster-session]");
  await expect(unplaced).toHaveCount(1);
  const session = await unplaced.getAttribute("data-layout-roster-session");
  await expect(page.locator(".layout-group-new")).toBeFocused();
  for (let i = 0; i < 2; i++) {
    await page.keyboard.press("Control+z");
    await expect(card).toHaveAttribute("data-layout-tab-id", id!);
    await expect(unplaced).toHaveCount(0);
    await expect(page.locator(".layout-block.phase-live")).toHaveCount(1);
    if (!i) {
      await page.keyboard.press("Control+Shift+z");
      await expect(unplaced).toHaveAttribute("data-layout-roster-session", session!);
    }
  }
  await page.locator(".layout-group-open").press("Enter");
  await expect(live).toHaveCount(1);
  // 돌아온 pane의 크기 변경 덮개가 화면을 복제해 둔 동안 CSS로는 입력 요소가 둘로 잡힌다 — 역할로 찾으면 가려진 사본은 빠진다.
  await expect(live.getByRole("textbox", { name: "터미널 입력" })).toBeFocused();
  expect(await page.evaluate(`import("/src/store/workbenchStore.ts").then(m =>
    Object.values(m.useWorkbenchStore.getState().panes).map(p => p.sessionId))`)).toEqual([session]);
});
