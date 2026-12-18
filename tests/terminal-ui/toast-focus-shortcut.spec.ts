import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const shortcut = "Control+Shift+F8";

test("도움말과 설정에서 알림 이동 조합을 찾고 재지정하면 원래 안내가 사라진다", async ({ page }) => {
  await prepare(page);
  const mac = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(mac ? "Meta+k" : "Control+k");
  await expect(page.getByRole("combobox", { name: "명령 팔레트" })).toBeFocused();
  await page.keyboard.press("Shift+Slash");
  await page.keyboard.press("Enter");
  const table = page.getByRole("table", { name: "키보드 단축키" });
  const row = table.getByRole("row").filter({ hasText: "알림의 닫기 버튼" });
  await expect(row.getByRole("cell")).toHaveAccessibleName("Ctrl+Shift+F8");
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "설정", exact: true }).press("Enter");
  await page.getByRole("navigation", { name: "설정 그룹" }).getByRole("button", { name: /^단축키/ }).press("Enter");
  await page.getByRole("searchbox", { name: "동작 이름이나 키 조합으로 검색" }).fill(shortcut);
  await expect(row.getByRole("cell")).toHaveAccessibleName("Ctrl+Shift+F8");
  await page.evaluate(async () => {
    const { usePreferences } = await import("/src/store/preferences.ts");
    usePreferences.getState().setShortcutOverride("palette", { code: "F8", ctrl: true, shift: true, meta: false });
  });
  await expect(row).toHaveCount(0);
  await expect(table.getByRole("rowheader")).toContainText("명령 팔레트");
});

test("터미널에서 Tab과 Escape는 셸에 전달하고 별도 단축키로 토스트에 이동해 닫는다", async ({ page }) => {
  await prepare(page);
  const terminal = page.locator(".xterm-helper-textarea").first();
  await expect(terminal).toBeFocused();
  const received = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const send = client.sessionInput.bind(client);
    const bytes: number[] = [];
    client.sessionInput = async params => {
      bytes.push(...Array.from(atob(params.data_b64), char => char.charCodeAt(0)));
      return send(params);
    };
    return bytes;
  });
  const input = () => received.evaluate(bytes => bytes.slice());
  const dismiss = page.getByRole("button", { name: "작업 완료 — 알림 닫기" });
  for (const key of ["Escape", "Enter", "Space"]) {
    await page.evaluate(async () => {
      (await import("/src/store/workbenchStore.ts")).flashToast("작업 완료", 15000);
    });
    await expect(dismiss).toBeVisible();
    await expect(terminal).toBeFocused();
    if (key === "Escape") {
      await page.keyboard.press("Tab");
      await page.keyboard.press("Escape");
      await expect.poll(input).toEqual([9, 27]);
      await expect(terminal).toBeFocused();
    }
    await page.keyboard.press(shortcut);
    await expect(dismiss).toBeFocused({ timeout: 1500 });
    expect(await dismiss.evaluate(button => button.matches(":focus-visible"))).toBe(true);
    await page.keyboard.press(key);
    await expect(dismiss).toHaveCount(0);
    await expect(terminal).toBeFocused();
  }
  await page.keyboard.type("x");
  await expect.poll(input).toEqual([9, 27, 120]);
});

test("토스트가 없으면 이동 조합도 터미널에 전달한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
  await expect(page.locator(".toast")).toHaveCount(0);
  const sent = await page.evaluateHandle(() => {
    const data: string[] = [];
    const client = window.__mockDaemon!.client;
    const send = client.sessionInput.bind(client);
    client.sessionInput = async params => {
      data.push(atob(params.data_b64));
      return send(params);
    };
    return data;
  });
  await page.keyboard.press(shortcut);
  await expect.poll(() => sent.evaluate(data => data.join(""))).toBe("\x1b[19;6~");
});

test("같은 조합에 지정한 사용자 단축키를 우선한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
  await page.evaluate(async () => {
    const { usePreferences } = await import("/src/store/preferences.ts");
    usePreferences.getState().setShortcutOverride("palette", { code: "F8", ctrl: true, shift: true, meta: false });
    (await import("/src/store/workbenchStore.ts")).flashToast("단축키 확인", 15000);
  });
  await expect(page.locator(".toast-dismiss")).toBeVisible();
  await page.keyboard.press(shortcut);
  await expect(page.getByRole("dialog", { name: "명령 팔레트" }).getByRole("combobox")).toBeFocused();
});
