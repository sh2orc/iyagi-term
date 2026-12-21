import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare, seedAndOpen } from "../mission-ui/helpers";

/**
 * 창 제목(보고 있는 터미널·에이전트·작업 표시)이 네이티브 창에도 간다. Tauri 2는 document.title을 창에 옮기지 않아
 * 타이틀바·Window 메뉴·Alt+Tab에는 늘 "IYAGI Terminal"만 보였다. 앱이 뜬 뒤 Tauri 내부 객체를 흉내 내, 실제
 * @tauri-apps/api가 만드는 IPC 호출(plugin:window|set_title — capabilities의 core:window:allow-set-title)을 본다.
 */

type FakeTauriWindow = Window & { __titles: Array<{ label: string; value: string }> };

const titles = (page: Page) => page.evaluate(() => (window as unknown as FakeTauriWindow).__titles);

async function captureWindowTitles(page: Page) {
  await page.evaluate(() => {
    const w = window as unknown as FakeTauriWindow & { __TAURI_INTERNALS__: unknown };
    w.__titles = [];
    w.__TAURI_INTERNALS__ = {
      metadata: { currentWindow: { label: "main" }, currentWebview: { windowLabel: "main", label: "main" } },
      invoke: (cmd: string, args: { label: string; value: string }) => {
        if (cmd === "plugin:window|set_title") w.__titles.push(args);
        return Promise.resolve(null);
      },
    };
  });
}

async function checkTitle(page: Page, value: string) {
  await expect(page).toHaveTitle(value);
  await expect.poll(async () => (await titles(page)).at(-1)).toEqual({ label: "main", value });
}

for (const [name, trigger, heading, back] of [
  ["설정", 'button[aria-label="설정"]', "#settings-title", ".settings-return"],
  ["배치 편집", ".layout-editor-button", "#layout-editor-title", ".layout-editor-return"],
  ["자동 입력", ".automation-button", "#automation-title", ".automation-return"],
]) {
  test(`${name} 화면 전환과 복귀에 맞춰 창 제목이 바뀐다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    const original = await page.title();
    await captureWindowTitles(page);
    await page.locator(trigger).click();
    await expect(page.locator(heading)).toHaveText(name);
    await checkTitle(page, name + " — IYAGI Terminal");
    if (name === "설정") {
      await page.getByRole("combobox", { name: "언어", exact: true }).selectOption("en");
      await checkTitle(page, "Settings — IYAGI Terminal");
    }
    await page.locator(back).click();
    await checkTitle(page, original);
  });
}

test("AI 작업과 별도로 연 할 일의 창 제목이 화면을 따르고 터미널로 돌아오면 복원된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const terminal = await page.evaluate(() => window.__mockDaemon!.getActiveTabId());
  const original = await page.title();
  await captureWindowTitles(page);

  await seedAndOpen(page, { title: "문서 색인", agents: 1 });
  await checkTitle(page, "문서 색인 — IYAGI Terminal");
  // 저장된 배치에서 복원한 탭에는 이름이 없고, 작업 동기화가 끝나야 제목을 알 수 있다.
  await page.evaluate(async () => {
    const id = await window.__mockDaemon!.seedMission({ title: "내부 보고서", agents: 1 });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openMissionTab(id, "");
  });
  await expect(page.locator(".mission-header-title h2")).toHaveText("내부 보고서");
  await checkTitle(page, "내부 보고서 — IYAGI Terminal");
  await page.getByTestId("team-row").first().click();
  await page.getByRole("button", { name: "별도 탭에서 보기" }).click();
  await expect(page.locator(".mission-header-title h2")).toHaveText("작업 1");
  await checkTitle(page, "작업 1 — IYAGI Terminal");
  await page.locator(`[data-tab-id="${terminal}"]`).click();
  await checkTitle(page, original);
});

test("포커스한 터미널의 제목이 바뀌면 네이티브 창 제목도 같은 값으로 바뀐다", async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 700 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId: string = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await captureWindowTitles(page);

  // 프로그램이 OSC 0으로 제목을 바꾼다.
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode("\x1b]0;build-watch\x07"));
  }, { sessionId });
  await expect(page).toHaveTitle(/^build-watch — IYAGI Terminal$/);
  await expect.poll(async () => (await titles(page)).at(-1)).toEqual({ label: "main", value: "build-watch — IYAGI Terminal" });

  // 창을 나눠 초점이 새 터미널로 가면 창 제목도 따라간다 — 마지막으로 보낸 값이 지금 제목이다.
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect(page).not.toHaveTitle(/build-watch/);
  const now = await page.title();
  await expect.poll(async () => (await titles(page)).at(-1)?.value).toBe(now);
});

test("키보드로 배치 편집에서 돌아오면 이름을 지정한 빈 탭의 제목과 초점이 복원된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.addLocatorHandler(page.getByRole("dialog").filter({ hasText: "시작 터미널 선택" }),
    async shell => { await shell.getByRole("button", { name: "취소" }).click(); }, { times: 1 });
  const add = page.getByTestId("new-tab-button");
  await add.click({ trial: true });
  await add.focus();
  await page.keyboard.press("Enter");
  const tab = page.getByRole("tab", { selected: true });
  await tab.focus();
  await page.keyboard.press("Shift+F10");
  await expect(page.getByRole("menuitem", { name: "이름 바꾸기" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".tab-title-input")).toBeFocused();
  await page.keyboard.insertText("서버 준비");
  await page.keyboard.press("Enter");
  await expect(tab).toHaveAccessibleName("서버 준비");
  await expect(page).toHaveTitle("서버 준비 — IYAGI Terminal");

  const darwin = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await captureWindowTitles(page);
  await page.keyboard.press(darwin ? "Meta+Shift+g" : "Control+Shift+g");
  await expect(page.locator("#layout-editor-title")).toBeFocused();
  await checkTitle(page, "배치 편집 — IYAGI Terminal");
  await page.keyboard.press("Escape");
  await expect(tab).toHaveAccessibleName("서버 준비");
  await expect(page.locator(".empty-project .empty-actions .primary")).toBeFocused();
  await checkTitle(page, "서버 준비 — IYAGI Terminal");
});
