import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

for (const viewport of [{ width: 1280, height: 800 }, { width: 320, height: 667 }]) {
  test(`${viewport.width}px MiniMax 키 교체를 재시도한 Enter가 편집을 다시 열지 않는다`, async ({ page, browserName }) => {
    await prepare(page);
    const fakeKey = "mock-minimax-only";
    const calls = await page.evaluateHandle(async key => {
      const attempts = { saves: 0, refreshes: 0 };
      Object.assign(window, { __TAURI_INTERNALS__: {
        invoke: async (command: string, args: { apiKey?: string }) => {
          if (command === "minimax_api_key_status") return { configured: true };
          if (command === "minimax_api_key_set" && args.apiKey === key) {
            if (++attempts.saves === 1) throw new Error("credential_store_error");
            return { configured: true };
          }
          if (command === "subscription_usage_refresh") {
            if (++attempts.refreshes === 1) throw new Error("offline");
            return [{ provider: "minimax", displayName: "MiniMax", status: "ready", windows: [
              { id: "weekly", label: "주간", usedPercent: 24, remainingPercent: 76, windowDurationMinutes: 10080, resetsAt: null },
            ] }];
          }
          throw new Error("mock unavailable");
        },
      } });
      const path = "/src/store/workbenchStore.ts";
      const { useWorkbenchStore } = await import(path);
      useWorkbenchStore.setState({ claudeMinimaxRouting: true });
      useWorkbenchStore.getState().openSettings("integrations");
      return attempts;
    }, fakeKey);

    const panel = page.locator('[data-setting-id="minimax"]');
    const edit = panel.getByRole("button", { name: "편집" });
    const input = panel.getByLabel("MiniMax M Plan API 키");
    await edit.waitFor();
    await page.setViewportSize(viewport);
    await edit.press("Enter");
    await expect(input).toBeFocused();
    await expect(input).toHaveAttribute("type", "password");
    await page.keyboard.type("short");
    await page.keyboard.press("Enter");
    await expect(input).toHaveAccessibleDescription(/8자/);
    expect((await calls.jsonValue()).saves).toBe(0);
    await page.keyboard.press("ControlOrMeta+a");
    await page.keyboard.type(fakeKey);
    await page.keyboard.press("Enter");
    await expect(input).toHaveAccessibleDescription(/암호화 저장소/);
    await expect(panel.getByRole("alert")).toBeInViewport({ ratio: 1 });
    await expect(input).toBeFocused();
    await expect(input).toHaveValue(fakeKey);
    await expect(panel).not.toContainText(fakeKey);

    await page.keyboard.press("Enter");
    await expect(edit).toBeFocused();
    await expect(panel.getByRole("status")).toContainText("저장되었습니다");
    await expect(input).toHaveCount(0);
    await expect(panel.getByRole("alert")).toHaveCount(0);
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    const route = panel.getByRole("switch");
    await expect(route).toBeFocused();
    await page.keyboard.press("Space");
    await expect(route).toBeChecked();

    const usage = page.locator(".strip-subscription-button");
    await expect(usage).toHaveAttribute("aria-label", /새로고침하지 못했습니다/);
    await page.locator('[data-setting-id="codexUsage"] button').press("Enter");
    await expect(usage).toHaveAttribute("aria-label", /MiniMax 76%/);
    expect(await calls.jsonValue()).toEqual({ saves: 2, refreshes: 2 });
  });
}
