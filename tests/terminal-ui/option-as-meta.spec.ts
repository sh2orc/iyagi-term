import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * macOS의 Option을 Meta로(설정 › 터미널). 끄면 xterm은 Option+글자를 특수문자 입력으로 넘겨 셸의 단어 이동
 * (Option+B·F)과 Claude Code의 Option+P 같은 단축키가 닿지 않았다. 켜면 ESC+글자를 보낸다 — 이미 열린
 * 터미널에도, 새로 여는 터미널에도.
 */

type Received = { session: string; data: string };
type ReceivedWindow = Window & { __received: Received[] };

/** 세션이 session.input으로 받은 것 — 터미널이 보낸 바이트. */
async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as ReceivedWindow).__received = [];
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as ReceivedWindow).__received.push({ session: params.session_id, data: new TextDecoder().decode(bytes) });
      return original(params);
    };
  });
}

const typed = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as ReceivedWindow).__received.map((r) => r.data).join(""));

function focusedSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return s.panes[s.focusedLeafId ?? ""]?.sessionId ?? null;
  })`);
}

/** 보이는 터미널에 Option+글자를 누르고, 그 뒤 보낸 것을 돌려준다(끝 표시 "." 까지). */
async function pressOption(page: Page, letter: string): Promise<string> {
  await page.locator(".terminal-view:visible").first().click();
  const before = (await typed(page)).length;
  await page.keyboard.press(`Alt+${letter}`);
  await page.keyboard.press(".");
  await expect.poll(async () => (await typed(page)).slice(before)).toContain(".");
  const sent = (await typed(page)).slice(before);
  return sent.slice(0, sent.lastIndexOf("."));
}

test("Option을 Meta로 켜면 열린 터미널과 새 터미널 모두 Option+글자를 ESC+글자로 보낸다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  // xterm은 앱과 달리 navigator.platform만 보므로 실제 macOS여야 한다.
  test.skip(!darwin || process.platform !== "darwin", "다른 OS의 Alt는 원래 Meta다 — 설정도 macOS에만 있다");
  await expect.poll(() => focusedSession(page)).not.toBeNull();
  await recordInput(page);

  // 기본(끔): Option+B는 특수문자 입력으로 남는다 — ESC b가 아니다.
  expect(await pressOption(page, "b")).not.toContain("\x1bb");

  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openSettings("terminal"))`);
  const toggle = page.getByRole("checkbox", { name: "Option 키를 Meta로 사용" });
  await expect(toggle).not.toBeChecked();
  await toggle.press("Space");
  await expect(toggle).toBeChecked();
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().setPage("terminal"))`);

  // 이미 열려 있던 터미널.
  expect(await pressOption(page, "b")).toBe("\x1bb");
  // 새로 연 터미널.
  await page.getByTestId("new-tab-button").click();
  await page.getByRole("button", { name: "새 터미널", exact: true }).click();
  await expect(page.getByRole("tab")).toHaveCount(2);
  await expect.poll(() => focusedSession(page)).not.toBeNull();
  expect(await pressOption(page, "f")).toBe("\x1bf");

  // 끄면 바로 원래대로.
  await page.evaluate(`import("/src/store/preferences.ts").then((m) => m.usePreferences.getState().setOptionAsMeta(false))`);
  expect(await pressOption(page, "f")).not.toContain("\x1bf");
});
