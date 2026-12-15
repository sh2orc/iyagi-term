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

test("AI 작업과 별도로 연 할 일의 창 제목이 화면을 따르고 터미널로 돌아오면 복원된다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const terminal = await page.evaluate(() => window.__mockDaemon!.getActiveTabId());
  const original = await page.title();
  await captureWindowTitles(page);
  const checkTitle = async (value: string) => {
    await expect(page).toHaveTitle(value);
    await expect.poll(async () => (await titles(page)).at(-1)).toEqual({ label: "main", value });
  };

  await seedAndOpen(page, { title: "문서 색인", agents: 1 });
  await checkTitle("문서 색인 — IYAGI Terminal");
  // 저장된 배치에서 복원한 탭에는 이름이 없고, 작업 동기화가 끝나야 제목을 알 수 있다.
  await page.evaluate(async () => {
    const id = await window.__mockDaemon!.seedMission({ title: "내부 보고서", agents: 1 });
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore }: typeof import("../../src/store/workbenchStore") = await import(path);
    useWorkbenchStore.getState().openMissionTab(id, "");
  });
  await expect(page.locator(".mission-header-title h2")).toHaveText("내부 보고서");
  await checkTitle("내부 보고서 — IYAGI Terminal");
  await page.getByTestId("team-row").first().click();
  await page.getByRole("button", { name: "별도 탭에서 보기" }).click();
  await expect(page.locator(".mission-header-title h2")).toHaveText("작업 1");
  await checkTitle("작업 1 — IYAGI Terminal");
  await page.locator(`[data-tab-id="${terminal}"]`).click();
  await checkTitle(original);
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
