import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("키 풀에서 삭제가 거절되면 같은 키를 다시 시도하고 추가 입력은 유지한다", async ({ page, browserName }) => {
  await prepare(page);
  const log = await page.evaluateHandle(async () => {
    const calls: string[] = [];
    let keys = [{ id: "a", label: "Alpha", created_epoch_ms: 1 }, { id: "b", label: "Beta", created_epoch_ms: 2 }];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    Object.assign(window, { __TAURI_INTERNALS__: {
      invoke: async (command: string, args: { id: string }) => {
        if (command === "zai_key_pool_list") return keys;
        if (command === "zai_key_pool_remove") {
          calls.push(args.id);
          if (calls.length === 1) {
            await pending;
            throw new Error("credential_store_error");
          }
          keys = keys.filter(key => key.id !== args.id);
          return keys;
        }
        throw new Error("mock unavailable");
      },
    } });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openSettings("integrations");
    return { calls, release };
  });
  const panel = page.locator('[data-setting-id="apiKeyPool"]');
  const buttons = panel.locator(".key-pool-remove");
  await expect(buttons).toHaveCount(2, { timeout: 3000 });
  await page.setViewportSize({ width: 320, height: 667 });
  const label = panel.getByLabel("키 별명(선택)");
  const key = panel.locator('input[type=password]');
  await label.focus();
  await page.keyboard.type("Gamma");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(key).toBeFocused();
  await page.keyboard.type("mock-value-only");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(buttons.last()).toBeFocused();
  const confirm = panel.getByRole("button", { name: "키 삭제 확인" });
  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(buttons.last()).toBeDisabled();
  await log.evaluate(m => m.release());
  await expect(panel.getByRole("alert")).toBeVisible();
  const retry = panel.getByRole("button", { name: "삭제 · Beta" });
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleDescription(/암호화 저장소/);
  await expect(panel.getByRole("alert")).toBeInViewport();
  await expect(label).toHaveValue("Gamma");
  await expect(key).toHaveValue("mock-value-only");
  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(confirm).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(buttons).toHaveCount(1);
  await expect(panel.getByRole("heading")).toBeFocused();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(buttons).toHaveAccessibleName("삭제 · Alpha");
  await expect(label).toHaveValue("Gamma");
  await expect(key).toHaveValue("mock-value-only");
  expect(await log.evaluate(m => m.calls)).toEqual(["b", "b"]);
});
