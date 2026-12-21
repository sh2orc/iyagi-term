import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("진단 보고서 안에서 양방향으로 순환하고 Escape 후 원래 탭에 초점을 유지한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".pane-body[data-phase=live]")).toBeVisible();
  const opener = page.getByRole("tab", { selected: true });
  await opener.focus();
  await expect(opener).toBeFocused();
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openModal({ kind: "memory-diagnostics", report: "diagnostics" });
  });
  const dialog = page.getByRole("dialog");
  const report = dialog.getByRole("textbox");
  const confirm = dialog.getByRole("button");
  await expect(report).toBeFocused();
  for (const key of ["Tab", "Shift+Tab"]) {
    await page.keyboard.press(key);
    await expect(confirm).toBeFocused();
    await page.keyboard.press(key);
    await expect(report).toBeFocused();
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // 대화상자를 닫은 다음 프레임에 터미널이 초점을 다시 가져갈 수 있다.
  await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(opener).toBeFocused({ timeout: 1000 });
});

for (const theme of ["dark", "light"] as const) {
  test(`메모리 진단 보고서의 글자와 복사 영역 경계가 배경과 구분된다 (${theme})`, async ({ page }) => {
    await prepare(page);
    await page.evaluate(async theme => {
      const { usePreferences } = await import("/src/store/preferences.ts");
      const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
      usePreferences.getState().setTheme(theme);
      useWorkbenchStore.getState().openModal({ kind: "memory-diagnostics", report: "diagnostics\n".repeat(100) });
    }, theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
    const report = page.locator("#memory-diagnostics-report");
    await expect(report).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(report).not.toBeFocused();
    const ratios = await report.evaluate(el => {
      const luminance = (color: string) => {
        const [r, g, b] = color.match(/\d+/g)!.map(Number).map(value => {
          const c = value / 255;
          return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
        });
        return 0.2126 * r + 0.7152 * g + 0.0722 * b;
      };
      const ratio = (a: number, b: number) => (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
      const field = getComputedStyle(el);
      const panel = getComputedStyle(el.closest(".modal")!);
      return {
        text: ratio(luminance(field.color), luminance(field.backgroundColor)),
        edge: ratio(luminance(field.borderTopColor), luminance(panel.backgroundColor)),
      };
    });
    expect(ratios.text).toBeGreaterThanOrEqual(4.5);
    expect(ratios.edge).toBeGreaterThanOrEqual(3);
  });
}

test("진단 보고서를 확대한 뒤 창을 줄여도 확인 버튼이 가려지지 않는다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState()
    .openModal({ kind: "memory-diagnostics", report: "diagnostics\\n".repeat(100) }))`);
  const modal = page.locator('.modal[data-kind="memory-diagnostics"]');
  const report = modal.getByRole("textbox");
  await expect(report).toBeFocused();
  // 브라우저의 크기 조절 핸들이 남기는 인라인 크기를 재현한다.
  await report.evaluate(el => Object.assign(el.style, { width: "789px", height: "600px" }));
  for (const height of [561, 400]) {
    await page.setViewportSize({ width: 640, height });
    expect(await modal.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
    expect(await modal.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    await expect(modal.getByRole("button")).toBeInViewport({ ratio: 1 });
    expect(await report.evaluate(el => el.clientHeight > 60 && el.scrollHeight > el.clientHeight)).toBe(true);
  }
});

for (const language of ["ko", "en"]) {
  test(`640×400 메모리 진단에서 안내와 확인 버튼이 함께 보인다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await prepare(page);
    await page.evaluate(`import("/src/i18n/index.ts").then(m => m.useI18nStore.setState({ language: "${language}" }))`);
    await page.evaluate(`import("/src/store/workbenchStore.ts").then(m => m.useWorkbenchStore.getState()
      .openModal({ kind: "memory-diagnostics", report: "diagnostics\\n".repeat(100) }))`);
    const modal = page.locator('.modal[data-kind="memory-diagnostics"]');
    const report = modal.getByRole("textbox");
    await expect(report).toBeFocused();
    expect(await modal.evaluate(el => el.scrollHeight - el.clientHeight)).toBe(0);
    await expect(modal.getByRole("heading")).toBeInViewport({ ratio: 1 });
    await expect(modal.locator("#memory-diagnostics-copy-hint")).toBeInViewport({ ratio: 1 });
    await expect(modal.getByRole("button")).toBeInViewport({ ratio: 1 });
    expect(await report.evaluate(el => el.clientHeight > 60 && el.scrollHeight > el.clientHeight)).toBe(true);
  });
}

test("클립보드 복사가 거부되면 키보드로 복사할 수 있도록 진단 보고서 전체를 선택한다", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new DOMException("Copy denied", "NotAllowedError"); } },
    });
  });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const mac = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+Shift+p" : "Control+Shift+p");
  const search = page.getByRole("combobox", { name: "명령 팔레트" });
  await search.fill("터미널 메모리 진단 복사");
  await search.press("Enter");

  const dialog = page.getByRole("dialog", { name: "터미널 메모리 진단" });
  const report = dialog.getByRole("textbox", { name: "터미널 메모리 진단" });
  await expect(report).toBeFocused();
  await expect(report).toHaveAccessibleDescription(/선택된 진단 내용을 복사하세요/);
  await expect(report).toHaveValue(/iyagi memory diagnostics\n[\s\S]*live terminals: 1 \/ 1 panes/);
  expect(await report.evaluate((field: HTMLTextAreaElement) =>
    field.readOnly && field.selectionStart === 0 && field.selectionEnd === field.value.length,
  )).toBe(true);
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("button", { name: "확인" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(dialog).toBeHidden();
});
