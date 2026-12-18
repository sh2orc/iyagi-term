import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const theme of ["dark", "light"] as const) {
  test(`명령 팔레트의 검색 안내와 입력 글자가 일반 텍스트 대비를 충족한다 (${theme})`, async ({ page }) => {
    await page.addInitScript(theme => {
      localStorage.setItem("iyagi.terminal-preferences.v1", JSON.stringify({ state: { theme }, version: 0 }));
    }, theme);
    await prepare(page);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    await page.getByTestId("command-palette-button").press("Enter");
    const input = page.getByRole("combobox", { name: "명령 팔레트" });
    await expect(input).toBeVisible();
    const ratios = await input.evaluate(field => {
      const style = getComputedStyle(field);
      const hint = getComputedStyle(field, "::placeholder");
      // 반투명 안내색도 실제 입력창 배경에 합성한 뒤 비교한다.
      const ctx = document.createElement("canvas").getContext("2d")!;
      function luminance(color: string, opacity = 1) {
        ctx.globalAlpha = 1;
        ctx.fillStyle = style.backgroundColor;
        ctx.fillRect(0, 0, 1, 1);
        ctx.globalAlpha = opacity;
        ctx.fillStyle = color;
        ctx.fillRect(0, 0, 1, 1);
        const [r, g, b] = Array.from(ctx.getImageData(0, 0, 1, 1).data, byte => {
          const c = byte / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      }
      const bg = luminance(style.backgroundColor);
      const contrast = (fg: number) => (Math.max(bg, fg) + 0.05) / (Math.min(bg, fg) + 0.05);
      return { text: contrast(luminance(style.color)), hint: contrast(luminance(hint.color, Number(hint.opacity))) };
    });
    expect(ratios.text).toBeGreaterThanOrEqual(4.5);
    expect(ratios.hint).toBeGreaterThanOrEqual(4.5);
  });
}

test("전역 검색은 목록 자동완성을 알리고 방향키로 이동해도 입력창에 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  const trigger = page.getByTestId("command-palette-button");
  await trigger.press("Enter");
  const input = page.getByRole("combobox", { name: "명령 팔레트" });
  await expect(input).toBeFocused();
  await input.fill("탭 이동");
  const list = page.getByRole("listbox", { name: "명령 팔레트" });
  const option = list.getByRole("option").filter({ hasText: "탭을 오른쪽으로 이동" });
  await expect(option).toBeVisible();
  await expect(input).toHaveAttribute("aria-controls", (await list.getAttribute("id"))!);
  await expect(input).toHaveAttribute("aria-autocomplete", "list");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await expect(input).toBeFocused();
  await expect(option).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await option.getAttribute("id"))!);
  await expect(option).toHaveAccessibleName("탭을 오른쪽으로 이동");
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
});

test("전역 검색의 긴 목록에서 선택한 탭이 닫히면 다음 실행 대상이 화면에 보인다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("command-palette-button").press("Enter");
  const input = page.getByRole("combobox", { name: "명령 팔레트" });
  await input.fill("batchXYZ");
  await expect(page.locator("#palette-search-status")).toContainText("일치하는 항목이 없습니다");
  await expect(input).not.toHaveAttribute("aria-activedescendant");
  await input.press("Enter");
  await expect(input).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    for (let i = 0; i < 32; i++) useWorkbenchStore.getState().addTab("batch-" + i, "batchXYZ " + i);
  });
  const options = page.locator("#palette-listbox").getByRole("option");
  await expect(options).toHaveCount(32);
  for (let i = 1; i < 32; i++) await page.keyboard.press("ArrowDown");
  await expect(options.last()).toHaveAttribute("aria-selected", "true");
  await expect(options.last()).toBeInViewport();
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().closeTab("batch-31");
  });
  await expect(options).toHaveCount(31);
  await expect(input).toBeFocused();
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
  await expect(options.first()).toBeInViewport({ ratio: 0.99, timeout: 1500 });
  await page.keyboard.press("Enter");
  await expect(page.getByRole("tab", { selected: true })).toContainText("batchXYZ 0");
});

test("검색어를 Shift와 위아래 방향키로 선택해도 실행할 명령은 바뀌지 않는다", async ({ page }) => {
  await prepare(page);
  await page.getByTestId("command-palette-button").press("Enter");
  const input = page.getByRole("combobox", { name: "명령 팔레트" });
  await input.fill("탭 이동");
  await input.press("ArrowDown");
  const options = page.getByRole("listbox", { name: "명령 팔레트" }).getByRole("option");
  const second = options.nth(1);
  await expect(second).toHaveAttribute("aria-selected", "true");
  for (const key of ["Shift+ArrowUp", "Shift+ArrowDown"]) {
    await input.evaluate((el: HTMLInputElement) => el.setSelectionRange(2, 2));
    await input.press(key);
    await expect(second).toHaveAttribute("aria-selected", "true", { timeout: 1000 });
    expect(await input.evaluate((el: HTMLInputElement) => el.value.slice(el.selectionStart!, el.selectionEnd!)))
      .toBe(key === "Shift+ArrowUp" ? "탭 " : "이동");
  }
  await input.press("ArrowUp");
  await expect(options.first()).toHaveAttribute("aria-selected", "true");
});

test("검색 결과에서 Tab으로 이동하면 선택 표시와 실행 대상이 초점을 따른다", async ({ page }) => {
  await prepare(page);
  const panes = page.locator('.pane-body[data-phase="live"]');
  await expect(panes).toHaveCount(1);
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const shortcut = mac ? "Meta+Shift+p" : "Control+Shift+p";
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const input = dialog.getByRole("combobox");
  const options = dialog.getByRole("option");
  await page.keyboard.press(shortcut);
  await expect(input).toBeFocused();
  await input.fill("zzznomatch777");
  await expect(dialog.getByRole("status")).toContainText("일치하는 항목이 없습니다");
  await expect(options).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(input).toBeFocused();
  await input.fill("분할선");
  await expect(options).toHaveCount(2);
  const second = options.nth(1);
  await page.keyboard.press("ArrowDown");
  await expect(second).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Tab");
  await expect(options.first().locator("button")).toBeFocused();
  await page.keyboard.press("ArrowDown");
  await expect(second.locator("button")).toBeFocused({ timeout: 1500 });
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id"))!);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(panes).toHaveCount(1);
  await page.keyboard.press(shortcut);
  await input.fill("분할선");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(second.locator("button")).toBeFocused();
  await page.keyboard.press("ArrowUp");
  await expect(options.first().locator("button")).toBeFocused();
  await page.keyboard.press("End");
  await expect(second.locator("button")).toBeFocused();
  // 다른 결과 위로 포인터만 움직여도 Enter로 실행될 항목과 선택 안내가 일치해야 한다.
  await options.first().locator("button").hover();
  await expect(second.locator("button")).toBeFocused();
  await expect(second).toHaveAttribute("aria-selected", "true");
  await expect(input).toHaveAttribute("aria-activedescendant", (await second.getAttribute("id"))!);
  await page.keyboard.press("Enter");
  await expect(panes).toHaveCount(2);
  expect(await panes.evaluateAll(nodes => nodes[1].getBoundingClientRect().top > nodes[0].getBoundingClientRect().top)).toBe(true);
});

test("설정에서 팔레트로 동시 입력을 취소하면 설정에 남고 실행하면 터미널에서 켜진 상태를 보여 준다", async ({ page }) => {
  await prepare(page);
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const shortcut = mac ? "Meta+Shift+p" : "Control+Shift+p";
  const toggle = page.locator(".broadcast-toggle");
  await expect(toggle).toHaveAttribute("aria-pressed", "false");
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const settings = page.getByRole("navigation", { name: "설정 그룹" });
  await expect(settings).toBeVisible();
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await page.keyboard.press(shortcut);
  await expect(search).toBeFocused();
  await search.fill("동시 입력");
  await search.press("Escape");
  await expect(search).toHaveCount(0);
  await expect(settings).toBeVisible();
  await expect(toggle).toHaveAttribute("aria-pressed", "false");

  await page.keyboard.press(shortcut);
  await search.fill("동시 입력");
  await search.press("Enter");
  await expect(search).toHaveCount(0);
  await expect(toggle).toHaveAttribute("aria-pressed", "true");
  await expect(toggle).toBeVisible();
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
});

test("도움말과 설정에 팔레트를 여는 두 기본 조합을 표시하고 재정의하면 함께 숨긴다", async ({ page }) => {
  await prepare(page);
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const keys = mac ? ["⌘", "K", "⇧", "⌘", "P"] : ["Ctrl", "K", "Ctrl", "Shift", "P"];
  await page.getByTestId("command-palette-button").press(mac ? "Meta+Shift+p" : "Control+Shift+p");
  const search = page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox");
  await search.fill("단축키");
  await search.press("Enter");
  const cell = page.getByRole("row", { name: /명령 팔레트/ }).getByRole("cell");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await page.keyboard.press("Escape");

  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^단축키/ }).press("Enter");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await page.getByText("고급 — 조합 재정의", { exact: true }).press("Enter");
  const editor = page.getByRole("listitem").filter({ hasText: "명령 팔레트" });
  const change = editor.getByRole("button", { name: /변경/ });
  const defaults = mac ? "⌘K / ⇧⌘P" : "Ctrl+K / Ctrl+Shift+P";
  await expect(change).toHaveAccessibleDescription(`기본 · ${defaults}`);
  await change.press("Enter");
  await page.keyboard.press(mac ? "Meta+Shift+y" : "Control+Shift+y");
  await expect(cell).toHaveText(mac ? "⇧⌘Y" : "Ctrl+Shift+Y");
  await editor.getByRole("button", { name: /통과/ }).press("Enter");
  await expect(cell).toHaveText("터미널로 전달");
  await editor.getByRole("button", { name: /기본값으로/ }).press("Enter");
  await expect(cell.locator("kbd")).toHaveText(keys);
  await expect(change).toHaveAccessibleDescription(`기본 · ${defaults}`);
});

test("상단 바에서 포인터로 팔레트를 열고 검색한 뒤 터미널로 돌아온다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const trigger = page.getByTestId("command-palette-button");
  await expect(trigger).toBeVisible();
  await expect(trigger).toHaveAccessibleName("명령 팔레트");
  await expect(trigger).toHaveAttribute("title", /명령 팔레트.*K/);

  await trigger.click();
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  const search = dialog.getByRole("combobox");
  await expect(search).toBeFocused();
  await search.fill("탭 이동");
  await expect(dialog.getByRole("option")).toContainText(["탭을 왼쪽으로 이동", "탭을 오른쪽으로 이동"]);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
});

test("좁은 창에서도 키보드로 열고 호출 버튼으로 돌아와 명령을 실행한다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 600 });
  await prepare(page);
  const trigger = page.getByTestId("command-palette-button");
  await expect(trigger).toBeInViewport({ ratio: 1 });
  const box = await trigger.boundingBox();
  expect(box).not.toBeNull();
  expect(box!.width).toBeGreaterThanOrEqual(24);
  expect(box!.height).toBeGreaterThanOrEqual(24);

  await trigger.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "명령 팔레트" });
  await expect(dialog.getByRole("combobox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await page.keyboard.press("Enter");
  await dialog.getByRole("combobox").fill("새 탭");
  await page.keyboard.press("Enter");
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
});
