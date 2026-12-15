import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 탭 단축키: Cmd+T(Windows/Linux Ctrl+Shift+T)로 새 탭, macOS Cmd+1…9로 그 번째 탭(9는 마지막). 예전에는
 * 새 탭이 + 버튼과 메뉴에만 있었고 탭을 번호로 고를 방법이 없었다. 숫자·T는 터미널에 입력되지 않는다.
 */

type ReceivedWindow = Window & { __received: string[] };

/** 세션들이 session.input으로 받은 글자. */
async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    (window as unknown as ReceivedWindow).__received = [];
    client.sessionInput = async (params) => {
      const bytes = Uint8Array.from(atob(params.data_b64), (char) => char.charCodeAt(0));
      (window as unknown as ReceivedWindow).__received.push(new TextDecoder().decode(bytes));
      return original(params);
    };
  });
}

const typed = (page: Page): Promise<string> =>
  page.evaluate(() => (window as unknown as ReceivedWindow).__received.join(""));

function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return Object.values(s.panes).find((pane) => pane.sessionId)?.sessionId ?? null;
  })`);
}

test("Cmd+T로 새 탭을 열고 Cmd+1…9로 그 번째·마지막 탭으로 간다 — 숫자와 T는 터미널에 가지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await expect.poll(() => firstSession(page)).not.toBeNull();
  await recordInput(page);
  const tabs = page.getByRole("tab");
  await expect(tabs).toHaveCount(1);
  const terminal = page.locator(".terminal-view:visible").first();
  await terminal.click();

  const newTab = darwin ? "Meta+t" : "Control+Shift+t";
  await page.keyboard.press(newTab);
  await expect(tabs).toHaveCount(2);
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press(newTab);
  await expect(tabs).toHaveCount(3);
  await expect(tabs.nth(2)).toHaveAttribute("aria-selected", "true");
  expect(await typed(page)).toBe("");
  if (!darwin) return; // 탭 번호는 macOS에만 있다 — 다른 OS의 숫자 조합은 셸 입력이다.

  const selected = (index: number) => expect(tabs.nth(index)).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Meta+1");
  await selected(0);
  // 첫 탭의 터미널이 키보드를 가진 채로(xterm 안에서) 누른다.
  await terminal.click();
  await page.keyboard.press("Meta+9");
  await selected(2);
  await page.keyboard.press("Meta+2");
  await selected(1);
  // 없는 번째는 아무 일도 없다.
  await page.keyboard.press("Meta+5");
  await selected(1);
  await page.keyboard.press("Meta+1");
  await selected(0);
  await terminal.click();
  await page.keyboard.press("Meta+3");
  await selected(2);
  await page.keyboard.press("Meta+1");
  await selected(0);

  // 탭을 오가도 첫 탭 터미널에는 사용자가 친 것만 간다.
  await terminal.click();
  await page.keyboard.type("ok");
  await expect.poll(() => typed(page)).toBe("ok");
});

test("탭 이름 편집은 Enter로만 저장하고 Escape는 취소하며 닫기 접근 이름도 갱신한다", async ({ page }) => {
  await prepare(page);
  const tab = page.getByRole("tab").first();
  const original = (await tab.locator(".tab-title").textContent())!;

  await tab.dblclick();
  const editor = page.locator(".tab-title-input");
  await expect(editor).toBeFocused();
  await editor.fill("취소할 이름");
  await editor.press("Escape");
  await expect(editor).toHaveCount(0);
  await expect(tab.locator(".tab-title")).toHaveText(original);
  await expect(tab.locator(".tab-close")).toHaveAttribute("aria-label", `탭 닫기 · ${original}`);

  await tab.dblclick();
  await expect(editor).toBeFocused();
  await editor.fill("새 이름");
  await editor.press("Enter");
  await expect(editor).toHaveCount(0);
  await expect(tab.locator(".tab-title")).toHaveText("새 이름");
  await expect(tab.locator(".tab-close")).toHaveAttribute("aria-label", "탭 닫기 · 새 이름");
});
