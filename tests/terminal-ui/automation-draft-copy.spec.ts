import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 자동 입력 초안: 알림의 "초안 복사"가 보낼 글만(이유·Enter 안내 없이) 클립보드에 담고 그 터미널로 데려간다.
 * 예전에는 상세 내용을 펼쳐 "이유: 글 ⏎ (끝에 Enter)" 가운데 글만 골라 복사한 뒤 터미널을 찾아가야 했다.
 */

type CopiedWindow = Window & { __copied: string[] };

const copied = (page: Page) => page.evaluate(() => (window as unknown as CopiedWindow).__copied);

/** 클립보드에 쓴 글을 기록한다(실제 클립보드 권한은 브라우저마다 다르다). */
function recordClipboard(page: Page): Promise<void> {
  return page.evaluate(() => {
    (window as unknown as CopiedWindow).__copied = [];
    Object.defineProperty(navigator.clipboard, "writeText", {
      configurable: true,
      value: async (text: string) => { (window as unknown as CopiedWindow).__copied.push(text); },
    });
  });
}

function firstSession(page: Page): Promise<string> {
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).find((pane) => pane.sessionId).sessionId)`);
}

test("초안 알림의 복사 단추는 보낼 글만 복사하고 그 터미널로 간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId = await firstSession(page);
  await recordClipboard(page);
  // 사람은 다른 탭에 있고, 데몬(mock)이 첫 탭 터미널에 낼 규칙의 초안을 알린다.
  await page.getByTestId("new-tab-button").click();
  const tabs = page.getByRole("tab");
  await expect(tabs.nth(1)).toHaveAttribute("aria-selected", "true");
  await page.evaluate(({ sessionId }) => {
    (window.__mockDaemon!.client as unknown as { emit(event: unknown): void }).emit({
      kind: "automation.changed",
      payload: {
        rule_id: "r-draft", change: "paused", session_id: sessionId, reason_code: "cli-draft",
        name: "driver", text: "run the tests", detail: null, at_ms: 1,
      },
    });
  }, { sessionId });
  await page.locator(".notif-bell").click();
  const panel = page.locator(".notif-panel");
  const copy = panel.getByRole("button", { name: "초안 복사" });
  await expect(copy).toBeVisible();
  // 단추가 패널 안에 다 보인다(긴 제목에 밀려 잘리지 않는다).
  const [panelBox, copyBox] = [(await panel.boundingBox())!, (await copy.boundingBox())!];
  expect(copyBox.x + copyBox.width).toBeLessThanOrEqual(panelBox.x + panelBox.width);

  await copy.click();
  expect(await copied(page)).toEqual(["run the tests"]);
  await expect(panel).toHaveCount(0);
  await expect(page.locator(".toast")).toHaveText("초안을 복사했습니다 — 터미널에 붙여넣어 직접 보내세요");
  await expect(tabs.nth(0)).toHaveAttribute("aria-selected", "true");
  const focused: string | null = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return s.panes[s.focusedLeafId]?.sessionId ?? null;
  })`);
  expect(focused).toBe(sessionId);
});

test("자동 입력 화면에서는 초안으로 멈춘 터미널 행에서 바로 복사하고 그 터미널로 간다 — 이 화면에는 벨이 없다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const sessionId = await firstSession(page);
  await recordClipboard(page);
  await page.evaluate(({ sessionId }) => {
    const spec = {
      name: "AI 드라이버", target: { kind: "all" }, agents: null, trigger: { kind: "agent_done" }, text: "",
      submit: true, stop_phrase: null, max_fires: 20, pause_on_user_input: null, writer: { goal: "테스트 통과" },
    };
    const rule = {
      rule_id: "r-1", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1, spec,
      targets: [{ session_id: sessionId, phase: "paused", fires: 1, reason_code: "cli-draft" }],
    };
    const history = [{
      rule_id: "r-1", change: "paused", session_id: sessionId, reason_code: "cli-draft", name: "AI 드라이버",
      text: "run the tests", detail: null, at_ms: 1,
    }];
    // 화면이 2초마다 다시 읽으므로 조회 자체를 바꿔 둔다.
    Object.assign(window.__mockDaemon!.client, { automationList: async () => ({ rules: [rule], history }) });
  }, { sessionId });
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();

  const row = page.locator(".automation-target");
  await expect(row).toHaveCount(1);
  const copy = row.getByRole("button", { name: "초안 복사" });
  await expect(copy).toBeVisible();
  const [rowBox, copyBox] = [(await row.boundingBox())!, (await copy.boundingBox())!];
  expect(copyBox.x + copyBox.width).toBeLessThanOrEqual(rowBox.x + rowBox.width);

  await copy.click();
  expect(await copied(page)).toEqual(["run the tests"]);
  await expect(page.locator(".toast")).toHaveText("초안을 복사했습니다 — 터미널에 붙여넣어 직접 보내세요");
  await expect(page.getByTestId("new-tab-button")).toBeVisible();
  const focused: string | null = await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const s = m.useWorkbenchStore.getState();
    return s.page === "terminal" ? s.panes[s.focusedLeafId]?.sessionId ?? null : null;
  })`);
  expect(focused).toBe(sessionId);
});
