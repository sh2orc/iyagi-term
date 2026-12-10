import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 터미널 찾기(Cmd+F / Ctrl+Shift+F)에 "대소문자 구분"과 "정규식"이 있다 — VS Code·iTerm2 찾기처럼. 예전에는 대소문자를
 * 가리지 않는 글자 그대로 찾기뿐이라 "Error"만, 또는 "fail(ed|ure)|panic" 같은 여러 낱말을 한 번에 찾을 수 없었다.
 * 잘못된 정규식은 "일치 항목이 없습니다" 대신 식이 틀렸다고 알린다.
 */

test("대소문자 구분과 정규식으로 찾은 개수가 바뀌고, 잘못된 식은 따로 알린다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.evaluate(({ sessionId }) => {
    const lines = ["Error: disk full", "error: retry 1", "build failed", "all ok", "ERROR again"];
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(lines.join("\r\n") + "\r\n"));
  }, { sessionId });

  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+f" : "Control+Shift+f");
  const input = page.locator(".search-dialog .palette-input");
  const status = page.locator('.search-dialog [role="status"]');
  const matchCase = page.getByRole("checkbox", { name: "대소문자 구분" });
  const regex = page.getByRole("checkbox", { name: "정규식" });
  /** 찾아서 "N개 중 …"의 N을 읽는다(없으면 0). */
  const count = async (): Promise<number> => {
    await input.press("Enter");
    const text = (await status.textContent()) ?? "";
    return text === "일치 항목이 없습니다." ? 0 : Number(/^(\d+)개 중/.exec(text)?.[1] ?? -1);
  };

  await input.fill("error");
  // 출력이 화면에 닿을 때까지 다시 찾는다(캔버스라 DOM 글자가 없다).
  await expect.poll(count).toBe(3);
  await matchCase.check();
  expect(await count()).toBe(1);

  await regex.check();
  await input.fill("[Ee]rror|failed");
  expect(await count()).toBe(3);
  await matchCase.uncheck();
  await input.fill("err(or)?\\b|fail");
  expect(await count()).toBe(4);

  await input.fill("fail(");
  await input.press("Enter");
  await expect(status).toHaveText("정규식이 올바르지 않습니다.");
  await expect(input).toHaveAttribute("aria-invalid", "true");
  // 정규식을 끄면 같은 글자를 그대로 찾는다(괄호까지).
  await regex.uncheck();
  await input.fill("full");
  expect(await count()).toBe(1);
  await expect(input).not.toHaveAttribute("aria-invalid", "true");
});
