import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// 저장하지 않은 자동 입력 초안은 이 문서의 메모리에만 있어 앱을 끝내면 사라진다(새로고침용 임시 저장은 앱을 다시 열면
// 남지 않는다). 그래서 종료 전에 전용 경고로 알린다: 초안이 있다는 사실만 알리고 내용은 보이지 않는다. 터미널이 없거나
// 종료 방식을 기억해 둔 경우에도 먼저 뜨고, 취소하면 초안이 그대로며, 종료를 고르면 터미널은 예전처럼 처리한다.
const GOAL = "토큰 갱신 흐름을 검토하고 테스트를 고친다";
const WARNING = "저장하지 않은 자동 입력 초안이 있습니다";

async function start(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({
    base_url: "http://localhost:11434/v1", model: "local",
  }));
}

async function writeGoal(page: Page) {
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  await page.locator("#automation-goal").fill(GOAL);
  await page.locator(".automation-return").click();
}

async function requestQuit(page: Page) {
  const mac = await page.evaluate(async () => {
    const path = "/src/features/terminal/shortcuts.ts";
    return (await import(path)).currentPlatform() === "darwin";
  });
  await page.keyboard.press(mac ? "Meta+Shift+p" : "Control+Shift+p");
  const palette = page.getByRole("combobox", { name: "명령 팔레트" });
  await palette.fill("IYAGI 종료");
  await palette.press("Enter");
}

const rememberQuit = (page: Page, behavior: "keep" | "terminate") => page.evaluate(async choice => {
  const path = "/src/store/preferences.ts";
  (await import(path)).usePreferences.getState().setQuitBehavior(choice);
}, behavior);

test("초안이 없으면 종료 요청은 예전처럼 터미널만 묻는다", async ({ page }) => {
  await start(page);
  await requestQuit(page);
  const modal = page.locator(".modal.quit-modal");
  await expect(modal.locator(".quit-cancel")).toBeFocused();
  await expect(modal.locator("#quit-title")).toHaveText("IYAGI를 종료할까요?");
  await expect(modal.locator(".quit-count")).toHaveText("터미널 1개 실행 중");
  await expect(modal).not.toContainText(WARNING);
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);

  // 기억해 둔 종료는 묻지 않는다.
  await rememberQuit(page, "keep");
  await requestQuit(page);
  await expect(page.getByRole("combobox", { name: "명령 팔레트" })).toHaveCount(0);
  await expect(modal).toHaveCount(0);
});

test("초안이 있으면 종료 전에 내용 없이 알리고, 취소하면 초안이 그대로며, 종료를 고르면 터미널을 묻는다", async ({ page }) => {
  await start(page);
  await writeGoal(page);
  await requestQuit(page);
  const modal = page.locator(".modal.quit-modal");
  const cancel = modal.locator(".quit-cancel");
  await expect(cancel).toBeFocused();
  await expect(modal.locator("#quit-title")).toHaveText(WARNING);
  await expect(modal).toHaveAccessibleName(WARNING);
  await expect(modal).toHaveAccessibleDescription(/저장하지 않은 내용이 사라집니다/);
  // 터미널 선택지는 아직 없고, 초안의 내용은 경고에도 저장소에도 없다.
  await expect(modal.locator(".quit-count, .quit-remember")).toHaveCount(0);
  await expect(modal).not.toContainText(GOAL);
  expect(await page.evaluate(() => JSON.stringify([Object.entries(sessionStorage), Object.entries(localStorage)]))).not.toContain(GOAL);

  // 취소: 종료하지 않고 초안이 그대로다.
  await page.keyboard.press("Escape");
  await expect(modal).toHaveCount(0);
  await page.locator(".automation-button").click();
  await expect(page.locator("#automation-goal")).toHaveValue(GOAL);
  await page.locator(".automation-return").click();

  // 종료를 고르면 예전의 터미널 확인이 같은 자리에서 이어진다.
  await requestQuit(page);
  await expect(modal.locator("#quit-title")).toHaveText(WARNING);
  await modal.getByRole("button", { name: /초안을 버리고 종료/ }).click();
  await expect(modal.locator("#quit-title")).toHaveText("IYAGI를 종료할까요?");
  await expect(modal.locator(".quit-count")).toHaveText("터미널 1개 실행 중");
  await expect(modal.locator(".quit-choice")).toHaveCount(2);
  await expect(cancel).toBeFocused();
  await cancel.click();
  await expect(modal).toHaveCount(0);
});

for (const behavior of ["keep", "terminate"] as const) {
  test(`종료 방식을 기억해 둔 경우(${behavior})에도 초안이 있으면 먼저 알리고, 취소하면 터미널을 건드리지 않는다`, async ({ page }) => {
    await start(page);
    await rememberQuit(page, behavior);
    await writeGoal(page);
    await requestQuit(page);
    const modal = page.locator(".modal.quit-modal");
    await expect(modal.locator(".quit-cancel")).toBeFocused();
    await expect(modal.locator("#quit-title")).toHaveText(WARNING);
    await modal.locator(".quit-cancel").click();
    await expect(modal).toHaveCount(0);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.locator(".automation-button").click();
    await expect(page.locator("#automation-goal")).toHaveValue(GOAL);
  });
}

for (const language of ["ko", "en"] as const) {
  test(`초안 손실 경고는 640×260 창에서도 스크롤 없이 다 보인다 (${language})`, async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 400 });
    await prepare(page);
    if (language === "en") await page.evaluate(`import("/src/i18n/index.ts").then((m) => m.useI18nStore.setState({ language: "en" }))`);
    await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openModal({ kind: "quit", sessions: 0, draftLoss: true }))`);
    const modal = page.locator(".modal.quit-modal");
    await expect(modal.locator(".quit-cancel")).toBeFocused();
    for (const height of [400, 260]) {
      await page.setViewportSize({ width: 640, height });
      for (const part of await modal.locator("#quit-title, #quit-description, .quit-choice, .quit-cancel").all()) {
        await expect(part).toBeInViewport({ ratio: 1 });
      }
      expect(await modal.evaluate(m => [m.scrollWidth - m.clientWidth, m.scrollHeight - m.clientHeight])).toEqual([0, 0]);
    }
    await expect(modal).not.toContainText("automation.leave.");
  });
}
