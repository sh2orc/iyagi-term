import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("로그인 시 시작 저장 후 누르고 있던 Enter로 설정이 다시 꺼지지 않는다", async ({ page }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "MacIntel" }));
  await prepare(page);
  const probe = await page.evaluateHandle(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = { writes: [] as boolean[], release: () => {} };
    Object.assign(window.__mockDaemon!.client, {
      loginAgent: async (enabled?: boolean) => {
        if (enabled === undefined) return "disabled";
        state.writes.push(enabled);
        if (enabled) await new Promise<void>(resolve => { state.release = resolve; });
        return enabled ? "registered" : "disabled";
      },
    });
    useWorkbenchStore.getState().openSettings("general");
    return state;
  });
  const row = page.locator('[data-setting-id="loginAgent"]');
  const enable = row.getByText("로그인 시 시작 켜기", { exact: true });
  const disable = row.getByText("로그인 시 시작 끄기", { exact: true });
  await expect(enable).toBeEnabled();
  await enable.focus();
  await page.keyboard.down("Enter");
  await expect(enable).toBeDisabled();
  await probe.evaluate(state => state.release());
  await expect(disable).toBeFocused();
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  expect(await probe.evaluate(state => state.writes)).toEqual([true]);
  await page.keyboard.press("Enter");
  await expect(enable).toBeEnabled();
  expect(await probe.evaluate(state => state.writes)).toEqual([true, false]);
});

test("320px 로그인 항목 복구에서 초점이 이동한 버튼의 이름이 현재 동작과 일치한다", async ({ page, browserName }) => {
  await page.addInitScript(() => Object.defineProperty(navigator, "platform", { value: "MacIntel" }));
  await prepare(page);
  await page.evaluate(() => {
    let fail = true;
    Object.assign(window.__mockDaemon!.client, {
      loginAgent: async (enabled?: boolean) => {
        if (enabled === undefined) return "needs_repair";
        if (fail) {
          fail = false;
          throw new Error("mock failure");
        }
        return enabled ? "registered" : "disabled";
      },
    });
  });
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  const row = page.locator('[data-setting-id="loginAgent"]');
  const repair = row.getByRole("button", { name: "등록 복구", exact: true });
  const disable = row.getByRole("button", { name: "로그인 시 시작 끄기", exact: true });
  await expect(repair).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  await repair.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(disable).toBeFocused();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Shift+Tab" : "Shift+Tab");
  await expect(repair).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row.getByRole("alert")).toBeVisible();
  await expect(row.getByRole("button", { name: "상태 다시 확인" })).toBeFocused();
  await page.keyboard.press("Space");
  await expect(repair).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(row.getByRole("status")).toContainText("다음 로그인용으로 등록됨");
  await expect(disable).toBeFocused();
  await expect(disable).toBeInViewport({ ratio: 1 });
});
