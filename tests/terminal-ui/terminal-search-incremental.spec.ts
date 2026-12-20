import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { beginComposition } from "../compose";
import { prepare } from "../mission-ui/helpers";

/**
 * 터미널 검색(Cmd+F / Ctrl+Shift+F)은 글자를 칠 때마다 바로 찾는다 — 브라우저·편집기의 찾기처럼. 예전에는 Enter를
 * 눌러야 첫 결과가 나와, 오타가 있어도 눌러 보기 전에는 몰랐다. Enter는 다음 일치로 간다.
 */

/** 첫 탭 터미널의 세션 id(아직 없으면 null). */
function firstSession(page: Page): Promise<string | null> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId)?.sessionId ?? null)`);
}

test("검색창에 다시 초점을 맞추면 일치 항목 없음 안내를 읽고 검색어를 지우면 안내도 사라진다", async ({ page }) => {
  await prepare(page);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  const leafId = await page.locator(".terminal-pane.focused").getAttribute("data-leaf-id");
  const terminal = page.locator(`.terminal-pane[data-leaf-id="${leafId}"] .pane-body[data-phase="live"]`)
    .getByRole("textbox", { name: "터미널 입력", exact: true });
  await expect(terminal).toBeFocused();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const dialog = page.getByRole("dialog", { name: "터미널 검색" });
  const input = dialog.getByRole("textbox");
  await expect(input).toBeFocused();
  await page.keyboard.type("no-such-scrollback-result");
  await expect(dialog.getByRole("status")).toHaveText("일치 항목이 없습니다.");
  await page.keyboard.press("Tab");
  await expect(dialog.getByRole("radio", { checked: true })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(input).toBeFocused();
  const hint = "현재 터미널의 이전 출력에서 찾습니다. 검색창에서 ↑는 이전 결과로, ↓는 다음 결과로 이동합니다.";
  await expect(input).toHaveAccessibleDescription(hint + " 일치 항목이 없습니다.");
  await input.fill("");
  await expect(input).toHaveAccessibleDescription(hint);
  await page.keyboard.press("Escape");
  await expect(terminal).toBeFocused();
});

test("검색어를 입력하는 동안 Enter 없이 찾아 위치와 강조를 보여 주고, Enter는 다음 일치다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  await page.evaluate(({ sessionId }) => {
    const text = Array.from({ length: 6 }, (_, i) => `build step ${i + 1}: alpha ok\r\n`).join("")
      + "done ALPHA ok\r\n한글 찾기 첫째\r\n한글 찾기 둘째\r\n";
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId });

  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  const highlights = page.locator(".xterm-find-result-decoration");

  // 글자를 치는 동안 찾는다 — 출력이 화면에 닿을 때까지 다시 치지만 Enter는 누르지 않는다.
  await expect(async () => {
    await input.fill("");
    await input.pressSequentially("alpha", { delay: 20 });
    await expect(status).toHaveText(/^7개 중 \d번째$/, { timeout: 500 });
  }).toPass();
  // 일곱 일치 모두 강조되고 지금 일치 하나가 더 겹친다.
  await expect(highlights).toHaveCount(8);
  // 지금 일치에서 Enter는 다음 일치다.
  const current = Number(/중 (\d)번째/.exec((await status.textContent())!)![1]);
  await input.press("Enter");
  await expect(status).toHaveText(`7개 중 ${current === 7 ? 1 : current + 1}번째`);

  // 오타는 치는 즉시 "없음"이고 강조도 사라진다; 지우면 바로 돌아온다.
  await input.pressSequentially("x");
  await expect(status).toHaveText("일치 항목이 없습니다.");
  await expect(highlights).toHaveCount(0);
  await input.press("Backspace");
  await expect(status).toHaveText(/^7개 중 \d번째$/);
  await expect(highlights).toHaveCount(8);

  // 찾기 옵션을 바꾸면 Enter 없이 친 검색어를 그 옵션으로 다시 찾는다.
  await input.fill("ALPHA");
  await expect(status).toHaveText(/^7개 중 \d번째$/);
  const caseBox = page.getByLabel("대소문자 구분");
  await caseBox.check();
  await expect(status).toHaveText("1개 중 1번째");
  await expect(highlights).toHaveCount(2);
  await caseBox.uncheck();
  await expect(status).toHaveText(/^7개 중 \d번째$/);
  await expect(highlights).toHaveCount(8);

  // 어느 범위에서 지워도 다시 열면 직전 일치가 선택 텍스트로 되살아나지 않는다.
  for (const scope of ["scrollback", "journal"]) {
    if (scope === "journal") {
      await input.fill("alpha");
      await expect(status).toHaveText(/^7개 중 \d번째$/);
      await page.getByRole("radio", { name: "모든 기록(저널)" }).check();
      await expect(input).toHaveValue("alpha");
    }
    await input.fill("");
    await expect(highlights).toHaveCount(0);
    await input.press("Escape");
    await expect(input).toHaveCount(0);
    await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
    await expect(input).toBeFocused();
    await expect(input).toHaveValue("", { timeout: 1000 });
  }
});

test("한글 조합 중에는 찾지 않고 조합이 끝난 글자로 한 번만 찾는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId,
      new TextEncoder().encode("한글 찾기 첫째\r\nline ok\r\n한글 찾기 둘째\r\n"));
  }, { sessionId });
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  // 대화상자가 그려질 때까지 기다린다 — 아래 입력은 글자 칸을 바로 찾는다.
  await expect(input).toBeFocused();

  /** 입력기가 보내는 순서 그대로 — 조합 중 input(조합 중 플래그), 끝에 compositionend, (Chromium) 같은 글자의 input. */
  const type = (kind: "composing" | "compositionend" | "committed", value?: string) => page.evaluate(([kind, value]) => {
    const input = document.querySelector<HTMLInputElement>(".search-dialog .palette-input")!;
    if (kind === "compositionend") {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true, data: value ?? "" }));
      return;
    }
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true, isComposing: kind === "composing" }));
  }, [kind, value] as const);

  await type("composing", "한");
  await type("composing", "한글");
  await type("composing", "한글 찾기");
  await expect(status).toHaveCount(0);
  await type("compositionend", "한글 찾기");
  await expect(status).toHaveText("2개 중 1번째");
  // Chromium은 조합이 끝난 뒤 같은 글자의 input을 한 번 더 보낸다 — 다음 일치로 넘어가지 않는다.
  await type("committed", "한글 찾기");
  await expect(status).toHaveText("2개 중 1번째");
  // 새 글자를 치면 다시 찾는다.
  await type("committed", "한글 찾기 첫");
  await expect(status).toHaveText("1개 중 1번째");
});

test("실제 입력기 조합: 조합 중에는 찾지 않고 확정한 글자로 한 번 찾는다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId,
      new TextEncoder().encode("안녕하세요 첫째\r\nline ok\r\n안녕하세요 둘째\r\n"));
  }, { sessionId });
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  await expect(input).toBeFocused();

  // Chromium은 CDP로 실제 입력기 상태를 만들고, WebKit은 입력기가 보내는 순서 그대로 이벤트를 준다.
  const commit = await beginComposition(page, browserName, "안녕하세요");
  await expect(input).toBeFocused();
  await expect(input).toHaveValue("안녕하세요");
  await expect(status).toHaveCount(0);
  await commit();
  // 일치가 둘이라 두 번 찾으면 "2번째"가 된다.
  await expect(status).toHaveText("2개 중 1번째");
});

test("못 찾은 검색어에 글자를 더 붙여도 '없음'이고, 그 사이 출력이 오면 다시 찾는다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect.poll(() => firstSession(page)).not.toBeNull();
  const sessionId = (await firstSession(page))!;
  // 출력이 터미널에 닿았는지는 버퍼의 글자로 본다(아직 스크롤이 없어 출력은 맨 위 줄에 있다).
  const screenText = () => page.evaluate(`import("/src/store/workbenchStore.ts").then(({ useWorkbenchStore }) => {
    const view = document.querySelector(".terminal-view");
    const key = Object.keys(view).find((name) => name.startsWith("__reactFiber$"));
    let fiber = view[key];
    for (; fiber; fiber = fiber.return) {
      const registry = fiber.memoizedProps?.value?.registry;
      if (registry) {
        const pane = Object.values(useWorkbenchStore.getState().panes).find((p) => p.sessionId);
        const term = registry.get(pane.viewId).terminal;
        const buffer = term.buffer.active;
        const lines = [];
        for (let row = 0; row < buffer.length; row++) lines.push(buffer.getLine(row).translateToString(true));
        return lines.join("\\n");
      }
    }
    return null;
  })`);
  const emit = (text: string) => page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text } as const);
  await emit("line ok\r\nline ok\r\n");
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  await expect(input).toBeFocused();

  await input.pressSequentially("needle42");
  await expect(status).toHaveText("일치 항목이 없습니다.");
  // 글자를 더 붙여도, Enter로 다시 찾아도 없고 강조도 없다.
  await input.pressSequentially("3");
  await expect(status).toHaveText("일치 항목이 없습니다.");
  await expect(page.locator(".xterm-find-result-decoration")).toHaveCount(0);
  await input.press("Enter");
  await expect(status).toHaveText("일치 항목이 없습니다.");

  // 그 사이 터미널에 그 글자가 출력되면 — 출력이 닿은 뒤 친 글자부터는 찾는다.
  await emit("found needle4234 here\r\n");
  await expect.poll(screenText).toContain("needle4234");
  await input.pressSequentially("4");
  await expect(status).toHaveText("1개 중 1번째");
  // 지워서 앞선 검색어로 시작하지 않게 돼도 찾는다.
  await input.press("Backspace");
  await expect(status).toHaveText("1개 중 1번째");
});
