import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const provider of ["zai", "kimi", "minimax"]) {
  test(`320px ${provider} 키 저장 오류를 입력란에서 확인하고 수정한 키로 재시도한다`, async ({ page }) => {
    await prepare(page);
    const calls = await page.evaluateHandle(async id => {
      const writes: string[] = [];
      Object.assign(window, { __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { apiKey: string }) => {
          if (command === id + "_api_key_status") return { configured: false };
          if (command !== id + "_api_key_set") throw new Error("mock unavailable");
          writes.push(args.apiKey);
          if (writes.length === 1) throw new Error("credential_store_error");
          return { configured: true };
        },
      } });
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.getState().openSettings("integrations");
      return writes;
    }, provider);

    const panel = page.locator(`[data-setting-id="${provider === "zai" ? "zaiCodingPlan" : provider}"]`);
    const input = panel.getByLabel(/API 키$/);
    await expect(input).toBeVisible();
    await page.setViewportSize({ width: 320, height: 667 });
    await input.focus();
    await page.keyboard.type("mock-original");
    await page.keyboard.press("Enter");
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("암호화 저장소");
    await expect(input).toHaveValue("mock-original");
    await expect(input).toBeFocused();
    await expect.soft(input).toHaveAccessibleDescription(/암호화 저장소/, { timeout: 1000 });
    await expect.soft(alert).toBeInViewport({ ratio: 1, timeout: 1000 });

    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type("mock-corrected");
    await page.keyboard.press("Enter");
    await expect(panel.getByRole("status").filter({ hasText: "저장되었습니다" })).toBeVisible();
    await expect(alert).toHaveCount(0);
    await expect(input).toHaveCount(0);
    expect(await calls.jsonValue()).toEqual(["mock-original", "mock-corrected"]);
  });
}

test("Z.ai 단일 키 삭제 취소·실패 후 라우팅을 유지하고 키보드로 재시도한다", async ({ page, browserName }) => {
  await prepare(page);
  const mock = await page.evaluateHandle(async () => {
    const state = { attempts: 0, configured: true, release: () => {} };
    Object.assign(window, { __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        if (command === "zai_api_key_status") return { configured: state.configured };
        if (command !== "zai_api_key_remove") throw new Error("mock unavailable");
        if (++state.attempts === 1) {
          await new Promise<void>(resolve => { state.release = resolve; });
          throw new Error("credential_store_error");
        }
        state.configured = false;
        return { configured: false };
      },
    } });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.setState({ claudeProviderRouting: true });
    useWorkbenchStore.getState().openSettings("integrations");
    return state;
  });
  const card = page.locator('[data-setting-id="zaiCodingPlan"]');
  const remove = card.getByRole("button", { name: "키 삭제", exact: true });
  const confirm = card.getByRole("button", { name: "키 삭제 확인" });
  const route = card.getByRole("switch");
  const alert = card.getByRole("alert");
  await expect(remove).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await route.press("Space");
  await expect(route).toBeChecked();
  await remove.press("Enter");
  await expect(confirm).toHaveAccessibleDescription(/라우팅이 꺼집니다/);
  await page.keyboard.press("Enter");
  await expect(confirm).toHaveCount(0);
  expect(await mock.evaluate(s => s.attempts)).toBe(0);
  await expect(route).toBeChecked();

  await remove.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(remove).toBeDisabled();
  await mock.evaluate(s => s.release());
  await expect(alert).toBeVisible();
  await expect(alert).toContainText("암호화 저장소");
  await expect(remove).toBeFocused();
  await expect(route).toBeChecked();
  expect(await mock.evaluate(s => [s.attempts, s.configured])).toEqual([1, true]);

  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  const input = card.getByLabel("Z.ai API 키");
  await expect(input).toBeVisible();
  await expect(input).toBeFocused();
  await expect(route).not.toBeChecked();
  await expect(alert).toHaveCount(0);
  expect(await mock.evaluate(s => [s.attempts, s.configured])).toEqual([2, false]);
});

test("연동 설정의 확인창은 키보드 초점을 순환하고 Escape로 닫으면 호출 단추에 복귀한다", async ({ page }) => {
  await prepare(page);
  await page.evaluate(async () => {
    Object.assign(window, { __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        if (command === "kimi_api_key_status") return { configured: true };
        throw new Error("mock unavailable");
      },
    } });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openSettings("integrations");
  });
  const panel = page.locator('[data-setting-id="kimi"]');
  const opener = panel.getByRole("button", { name: "키 삭제", exact: true });
  const dialog = panel.getByRole("dialog", { name: /Kimi/ });
  const cancel = dialog.getByRole("button", { name: "취소" });
  const confirm = dialog.getByRole("button", { name: "키 삭제 확인" });
  await opener.press("Enter");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  await page.keyboard.down("Enter");
  await expect(cancel).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(cancel).toBeFocused({ timeout: 1000 });
  await page.keyboard.down("Enter");
  await expect(opener).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await expect(dialog).toHaveCount(0, { timeout: 1000 });
  await expect(opener).toBeFocused();
});
