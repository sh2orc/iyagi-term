import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("320×667에서 모델 요청 차단 실패 후 키보드로 재시도하고 해제한다", async ({ page, browserName }) => {
  await prepare(page);
  const mock = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client;
    const save = client.gatewaySetPolicy.bind(client);
    await save({ enabled: true, blocked: false, pool_strategy: null });
    const calls: (boolean | null)[] = [];
    let release!: () => void;
    const pending = new Promise<void>(resolve => { release = resolve; });
    client.gatewaySetPolicy = async params => {
      calls.push(params.blocked);
      if (calls.length === 1) {
        await pending;
        throw new Error("mock policy failure");
      }
      return save(params);
    };
    Object.assign(window, { __TAURI_INTERNALS__: {
      invoke: async (command: string) => {
        if (command === "zai_key_pool_list") return [];
        throw new Error("mock unavailable");
      },
    } });
    const prefs = "/src/store/preferences.ts";
    const { usePreferences } = await import(prefs);
    usePreferences.setState({ gatewayObservability: true, gatewayBlocked: false });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    useWorkbenchStore.getState().openSettings("integrations");
    return { calls, release, blocked: () => usePreferences.getState().gatewayBlocked };
  });
  await page.setViewportSize({ width: 320, height: 667 });
  const panel = page.locator('[data-setting-id="gatewayObservability"]');
  const block = panel.getByRole("button", { name: /모델 요청 차단/ });
  const label = page.locator('[data-setting-id="apiKeyPool"]').getByLabel("키 별명(선택)");
  await label.focus();
  await page.keyboard.type("Example");
  await panel.getByRole("switch").focus();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(block).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(block).toBeDisabled();
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  await expect(block).toBeFocused();
  await page.keyboard.press("Enter");
  await mock.evaluate(m => m.release());
  await expect(panel.getByRole("alert")).toBeVisible();
  await expect(block).toBeEnabled();
  await expect(label).toHaveValue("Example");
  expect(await mock.evaluate(m => m.blocked())).toBe(false);
  await expect(block).toBeFocused();
  await page.keyboard.press("Space");
  const unblock = panel.getByRole("button", { name: "차단 해제" });
  await expect(unblock).toBeEnabled();
  await expect(unblock).toBeFocused();
  await expect(panel.getByRole("alert")).toContainText("차단됨");
  expect(await mock.evaluate(m => m.blocked())).toBe(true);
  await page.keyboard.press("Enter");
  await expect(block).toBeFocused();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(label).toHaveValue("Example");
  expect(await mock.evaluate(m => m.blocked())).toBe(false);
  expect(await mock.evaluate(m => m.calls)).toEqual([true, true, false]);
});
