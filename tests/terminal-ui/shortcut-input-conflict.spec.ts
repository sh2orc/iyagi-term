import { expect, test } from "@playwright/test";
import { instrumentMissionSend, prepare, seedAndOpen, sendCount } from "../mission-ui/helpers";

test("⌘Enter로 미션 메시지를 전송하면 도움말에 표시된 새 탭 단축키가 함께 실행되지 않는다", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "platform", { value: "MacIntel" });
    Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh)" });
  });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.addLocatorHandler(page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" }),
    async shell => { await shell.getByRole("button", { name: "취소" }).click(); }, { times: 1 });
  await page.getByTestId("new-tab-button").click({ trial: true });
  const conflicts = await page.evaluate(async () => {
    const path = "/src/store/preferences.ts";
    const shortcuts = "/src/features/terminal/shortcuts.ts";
    const { validateShortcutOverrides, currentPlatform } = await import(shortcuts);
    const binding = { code: "Enter", meta: true, ctrl: false, shift: false };
    (await import(path)).usePreferences.getState().setShortcutOverride("new-tab", binding);
    return validateShortcutOverrides({ "new-tab": binding }, currentPlatform());
  });
  expect(conflicts).toEqual([]);
  await seedAndOpen(page, { agents: 1 });
  await instrumentMissionSend(page);
  const toggle = page.getByTestId("toggle-lead");
  await toggle.focus();
  await page.keyboard.press("Shift+Slash");
  const help = page.getByRole("dialog", { name: "키보드 단축키" });
  await expect(help.getByRole("row").filter({ hasText: "새 탭" })).toContainText("⌘Enter");
  await page.keyboard.press("Escape");
  await expect(toggle).toBeFocused();
  await page.keyboard.press("Enter");
  const composer = page.getByTestId("lead-composer");
  await composer.fill("진행 상황");
  await page.keyboard.press("Shift+Slash");
  await expect(composer).toHaveValue("진행 상황?");
  await expect(page.getByTestId("lead-send")).toBeEnabled();
  const tabs = page.getByRole("tab");
  const before = await tabs.count();
  await page.keyboard.press("Meta+Enter");
  await expect(tabs).toHaveCount(before);
  await expect.poll(() => sendCount(page)).toBe(1);
  await expect(composer).toHaveValue("");

  await toggle.focus();
  await page.keyboard.press("Meta+Enter");
  await expect(tabs).toHaveCount(before + 1);
  expect(await sendCount(page)).toBe(1);
});

for (const code of ["KeyA", "KeyZ"]) {
  test(`팔레트에 지정한 ⌘${code.slice(-1)}도 일반 검색란과 AI 목표에서는 기본 편집 동작을 유지한다`, async ({ page }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, "platform", { value: "MacIntel" });
      Object.defineProperty(navigator, "userAgent", { value: "Mozilla/5.0 (Macintosh)" });
    });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
    const conflicts = await page.evaluate(async code => {
      const path = "/src/store/preferences.ts";
      const shortcuts = "/src/features/terminal/shortcuts.ts";
      const { validateShortcutOverrides, currentPlatform } = await import(shortcuts);
      const binding = { code, meta: true, ctrl: false, shift: false };
      (await import(path)).usePreferences.getState().setShortcutOverride("palette", binding);
      return validateShortcutOverrides({ palette: binding }, currentPlatform());
    }, code);
    expect(conflicts).toEqual([]);
    const key = code === "KeyA" ? "Meta+a" : "Meta+z";
    const palette = page.getByRole("combobox", { name: "명령 팔레트" });
    await page.getByTestId("new-tab-button").press(key);
    await expect(palette).toBeVisible();
    await page.keyboard.press("Escape");

    for (const view of ["layout", "automation"]) {
      await page.evaluate(async view => {
        const path = "/src/store/workbenchStore.ts";
        (await import(path)).useWorkbenchStore.getState().setPage(view);
      }, view);
      if (view === "automation") await page.locator(".automation-ai-intro button").click();
      const field = page.locator(view === "layout" ? ".layout-roster-filter" : "#automation-goal");
      await field.press("Shift+Slash");
      await expect(field).toHaveValue("?");
      await field.press(key);
      await expect(palette).toBeHidden();
      await expect(field).toBeFocused();
      // navigator 모의 설정과 달리 브라우저의 기본 편집 키는 호스트 OS를 따른다.
      if (process.platform === "darwin") {
        if (code === "KeyA") {
          expect(await field.evaluate((el: HTMLInputElement | HTMLTextAreaElement) =>
            [el.selectionStart, el.selectionEnd])).toEqual([0, 1]);
        } else {
          await expect(field).toHaveValue("");
        }
      }
    }
  });
}
