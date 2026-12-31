import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 자동 입력 폼의 여러 줄 칸(입력할 텍스트·단계·AI 목표)에서는 Enter가 줄바꿈이라, 키보드로는 Tab을 열두 번
 * 눌러 '만들기'까지 가야 했다(AI 작업 화면의 글 칸들은 Ctrl+Enter·⌘+Enter로 보낸다). 이제 그 칸에서
 * Ctrl+Enter 또는 ⌘+Enter가 '만들기'·'저장' 단추를 누른다.
 *
 * - 단추를 누른 것과 같다: 잘못된 값이면 같은 오류가 뜨고, 꺼진 단추는 듣지 않는다.
 * - 누르고 있는 키(반복), 글자 조합 중의 Enter, Shift를 더한 조합(창 최대화 단축키)은 제출하지 않는다.
 */

const CHORDS = ["Control+Enter", "Meta+Enter"] as const;

const savedSpecs = (page: Page) =>
  page.evaluate(async () => (await window.__mockDaemon!.client.automationList()).rules.map((rule) => rule.spec));

async function openForm(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().openAutomation()));
  await expect(page.locator(".automation-form")).toBeVisible();
}

/** 폼이 받은 제출 횟수 — 오류로 끝난 제출도 센다. */
async function countSubmits(page: Page) {
  await page.locator(".automation-form").evaluate((form) => {
    const counter = window as unknown as { submits: number };
    counter.submits = 0;
    form.addEventListener("submit", () => { counter.submits += 1; }, true);
  });
  return () => page.evaluate(() => (window as unknown as { submits: number }).submits);
}

for (const chord of CHORDS) {
  test(`입력할 텍스트 칸에서 ${chord}로 규칙을 만들고, 고치던 규칙을 저장한다`, async ({ page }) => {
    await openForm(page);
    const text = page.locator("#automation-text");
    await text.focus();
    await page.keyboard.type("continue");
    await page.keyboard.press(chord);
    await expect.poll(() => savedSpecs(page)).toHaveLength(1);
    // 줄바꿈이 들어가지 않고, 단추로 만들 때처럼 새 규칙의 상태로 초점이 간다.
    expect((await savedSpecs(page))[0].text).toBe("continue");
    await expect(page.locator(".automation-rule output").first()).toBeFocused();

    await page.locator(".automation-rule").first().getByRole("button", { name: "편집" }).click();
    await text.focus();
    await page.keyboard.press("End");
    await page.keyboard.type(" now");
    await page.keyboard.press(chord);
    await expect.poll(async () => (await savedSpecs(page)).map((spec) => spec.text)).toEqual(["continue now"]);
    await expect(page.locator("#automation-form-title")).toHaveText("새 규칙");
  });

  test(`AI 목표 칸에서 Enter는 줄바꿈이고 ${chord}가 규칙을 만든다`, async ({ page }) => {
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
    await page.evaluate(() => window.__mockDaemon!.client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" }));
    await page.locator(".automation-button").click();
    await page.locator(".automation-ai-intro button").click();
    const goal = page.locator("#automation-goal");
    await expect(page.locator("#automation-goal-hint")).toContainText("Ctrl+Enter 또는 ⌘+Enter");
    await goal.focus();
    await page.keyboard.type("빌드 결과 확인");
    await page.keyboard.press("Enter");
    await page.keyboard.type("실패하면 원인 찾기");
    expect(await savedSpecs(page)).toHaveLength(0);
    await page.keyboard.press(chord);
    await expect.poll(() => savedSpecs(page)).toHaveLength(1);
    expect((await savedSpecs(page))[0].writer?.goal).toBe("빌드 결과 확인\n실패하면 원인 찾기");
  });
}

test("단계 칸의 Ctrl+Enter는 단추처럼 오류를 알리고, 누르고 있어도 한 번만 제출한다", async ({ page }) => {
  await openForm(page);
  await page.locator('label:has(input[name="automation-text-mode"][value="steps"])').click();
  const first = page.locator(".automation-steps textarea").first();
  const submits = await countSubmits(page);
  await first.focus();
  await page.keyboard.down("Control");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.keyboard.up("Control");
  await expect(page.locator('.automation-form [role="alert"]')).toHaveText("차례대로 보낼 단계는 1개에서 50개까지입니다.");
  await expect(first).toBeFocused();
  await expect(first).toHaveValue("");
  expect(await submits()).toBe(1);
  expect(await savedSpecs(page)).toHaveLength(0);

  await page.keyboard.type("npm test");
  await page.keyboard.press("Control+Enter");
  await expect.poll(async () => (await savedSpecs(page)).map((spec) => spec.steps)).toEqual([["npm test"]]);
});

test("글자 조합 중의 Enter, Shift를 더한 조합, 꺼진 만들기 단추는 제출하지 않는다", async ({ page }) => {
  await openForm(page);
  const text = page.locator("#automation-text");
  const submits = await countSubmits(page);
  await text.fill("continue");
  // 한글 조합을 끝내는 Enter — 브라우저는 조합 중인 키를 isComposing으로 알린다.
  await text.evaluate((element) => {
    element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true, bubbles: true, cancelable: true }));
  });
  // Ctrl/⌘+Shift+Enter는 창 최대화 단축키다.
  await text.evaluate((element) => {
    for (const modifier of ["ctrlKey", "metaKey"]) {
      element.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", [modifier]: true, shiftKey: true, bubbles: true, cancelable: true }));
    }
  });
  // AI 연결이 없으면 '만들기'가 꺼져 있다 — 단축키도 듣지 않는다.
  await page.locator('label:has(input[name="automation-text-mode"][value="ai"])').click();
  const goal = page.locator("#automation-goal");
  await goal.fill("빌드 결과 확인");
  await expect(page.locator('.automation-form button[type="submit"]')).toBeDisabled();
  await goal.focus();
  await page.keyboard.press("Control+Enter");
  await page.keyboard.press("Meta+Enter");
  await expect(goal).toHaveValue("빌드 결과 확인");
  expect(await submits()).toBe(0);
  expect(await savedSpecs(page)).toHaveLength(0);
});
