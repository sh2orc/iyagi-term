import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const viaButton of [false, true]) {
  test(`320×667 키 풀 추가 실패 후 입력을 유지하고 재시도한다 (${viaButton ? "추가 버튼" : "키 입력란"})`, async ({ page, browserName }) => {
    await prepare(page);
    const mock = await page.evaluateHandle(async () => {
      const calls: { label: string; apiKey: string }[] = [];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      Object.assign(window, { __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { label: string; apiKey: string }) => {
          if (command === "zai_key_pool_list") return [];
          if (command !== "zai_key_pool_add") throw new Error("mock unavailable");
          calls.push(args);
          if (calls.length === 1) {
            await pending;
            throw new Error("credential_store_error");
          }
          return [{ id: "mock", label: args.label, created_epoch_ms: 1 }];
        },
      } });
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.getState().openSettings("integrations");
      return { calls, release };
    });
    const panel = page.locator('[data-setting-id="apiKeyPool"]');
    const label = panel.getByLabel("키 별명(선택)");
    const key = panel.getByLabel("API 키", { exact: true });
    const add = panel.getByRole("button", { name: "추가", exact: true });
    await expect(label).toBeVisible();
    await page.setViewportSize({ width: 320, height: 667 });
    await label.focus();
    await page.keyboard.type("Example");
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await expect(key).toBeFocused();
    await page.keyboard.type("mock-key-only");
    if (viaButton) {
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
      await expect(add).toBeFocused();
    }
    await page.keyboard.press("Enter");
    await expect(add).toBeDisabled();
    await expect(key).toBeFocused();
    await mock.evaluate(m => m.release());
    const alert = panel.getByRole("alert");
    await expect(alert).toContainText("암호화 저장소");
    await expect(label).toHaveValue("Example");
    await expect(key).toHaveValue("mock-key-only");
    await expect(alert).toBeInViewport({ ratio: 1 });
    await expect(key).toBeFocused();
    await expect(key).toHaveAccessibleDescription(/암호화 저장소/);
    await expect(add).toBeEnabled();
    await page.keyboard.press("Enter");
    await expect(panel.locator(".key-pool-list code")).toHaveText("Example");
    await expect(alert).toHaveCount(0);
    await expect(key).not.toHaveAttribute("aria-describedby");
    await expect(key).toHaveValue("");
    await expect(label).toHaveValue("");
    expect(await mock.evaluate(m => m.calls)).toEqual(Array(2).fill({ label: "Example", apiKey: "mock-key-only" }));
  });
}
