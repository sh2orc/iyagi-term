import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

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
    localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    localStorage.setItem("iyagi.shellprofiles.v1", JSON.stringify({
      state: { custom: [], defaultProfileId: "powershell" }, version: 0,
    }));
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async () => { throw new DOMException("Copy denied", "NotAllowedError"); } },
    });
  });
  await page.goto("/");
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  const mac = await page.evaluate(() => /Mac/i.test(navigator.platform));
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
