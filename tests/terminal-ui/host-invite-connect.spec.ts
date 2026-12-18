import { expect, test } from "@playwright/test";

for (const viaButton of [false, true]) {
  test(`모바일 초대 연결 시간 초과 후 입력을 유지하고 키보드로 재시도한다 (${viaButton ? "연결 버튼" : "초대 코드"})`, async ({ page, browserName }) => {
    await page.setViewportSize({ width: 320, height: 667 });
    await page.addInitScript(() => {
      localStorage.setItem("iyagi.language.v1", JSON.stringify({ state: { language: "ko" }, version: 0 }));
    });
    await page.goto("/");
    await page.locator(".mobile-home > button").press("Enter");
    const mock = await page.evaluateHandle(async () => {
      const path = "/src/features/bridge/hostClients.ts";
      const { HostClientManager }: typeof import("../../src/features/bridge/hostClients") = await import(path);
      const calls: unknown[] = [];
      let release!: () => void;
      const pending = new Promise<void>(resolve => { release = resolve; });
      HostClientManager.prototype.add = async input => {
        calls.push(input);
        if (calls.length === 1) {
          await pending;
          throw new Error("connection timed out");
        }
        return { host_id: input.host_id, name: "Mock", direct_addr: input.direct_addr,
          color: "blue", control_alive: true, data_alive: true };
      };
      return { calls, release };
    });
    const card = page.locator(".host-join");
    const field = card.getByLabel("초대 코드", { exact: true });
    const connect = card.getByRole("button", { name: "이 호스트에 연결" });
    const invite = `IYAGI1/${"AB".repeat(32)}/100.64.4.5:47391/ABCDEF23/${Date.now() + 300_000}`;
    await field.focus();
    await page.keyboard.type(invite);
    await expect(connect).toBeEnabled();
    if (viaButton) {
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
      await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
    }
    const trigger = viaButton ? connect : field;
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(connect).toBeDisabled();
    await expect(field).not.toBeEditable();
    // Chromium이 비활성화된 컨트롤에서 초점을 해제할 때까지 응답을 보류한다.
    await page.evaluate(() => new Promise<void>(resolve =>
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await mock.evaluate(m => m.release());
    const alert = page.locator(".hosts-panel > [role=alert]");
    await expect(alert).toContainText("호스트에 연결하지 못했습니다");
    await expect(field).toHaveValue(invite);
    await expect(field).toBeEditable();
    await expect(connect).toBeEnabled();
    expect(await mock.evaluate(m => m.calls.length)).toBe(1);
    await expect(trigger).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.locator(".host-notice")).toHaveText("호스트를 추가했습니다.");
    await expect(alert).toHaveCount(0);
    await expect(field).toHaveValue("");
    const request = { host_id: "ab".repeat(32), direct_addr: "100.64.4.5:47391", pairing_code: "ABCDEF23" };
    expect(await mock.evaluate(m => m.calls)).toEqual([request, request]);
  });
}
