import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";

/**
 * "모두 재개 (n)"와 "모두 멈춤 (n)"은 같은 자리의 단추다 — 하나를 누르면 그 자리에 다른 하나가 온다.
 *
 * - 진행 중의 반복 입력은 요청을 다시 보내지 않는다: 규칙마다 재개 요청은 한 번이고, 거절 이유와 알림도 한 번 바뀐다.
 * - 같은 누름의 이어지는 누름(두 번 누르기·두 번 두드리기)은 그 자리에 새로 온 단추를 누르지 않는다:
 *   방금 켠 규칙이 멈추지 않고, 방금 멈춘 규칙이 다시 켜지지 않는다.
 * - 새로 누른 단추는 듣는다. 마우스는 바로, 터치는 같은 자리에서 0.5초 뒤다 — 둘째 두드림을 새 두드림과 같은
 *   click(누름 횟수 1)으로 알리는 브라우저가 있어(WebKit) 시간으로 가른다.
 */

type Mode = { held?: boolean; refuse?: string };

/** 규칙 셋이 모두 `status`인 자동 입력 화면을 열고 머리줄 단추의 가운데를 돌려준다. 보낸 요청과 뜬 알림을 적어 둔다. */
async function open(page: Page, status: "paused" | "active", mode: Mode = {}) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async ({ status, mode }) => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rule = (rule_id: string, at: number): AutomationRule => ({
      rule_id, status, created_at_ms: at, updated_at_ms: at, targets: [],
      spec: {
        name: rule_id, target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, pause_on_user_input: true,
      },
    });
    client.seedAutomationRules([rule("r-a", 1), rule("r-b", 2), rule("r-c", 3)]);
    const sent: string[] = [];
    const toasts: string[] = [];
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    Object.assign(window, { sent, toasts, release });
    new MutationObserver(() => {
      const text = document.querySelector(".toast")?.textContent;
      if (text && toasts[toasts.length - 1] !== text) toasts.push(text);
    }).observe(document.body, { childList: true, subtree: true, characterData: true });
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async (params) => {
      sent.push(params.rule_id + "/" + (params.action ?? "spec"));
      if (params.action === "resume") {
        if (mode.held) await held;
        if (params.rule_id === mode.refuse) throw new RpcClientError("INVALID_STATE", "boom");
      }
      return update(params);
    };
  }, { status, mode });
  await page.locator(".automation-button").click();
  const button = page.getByTestId(status === "paused" ? "resume-all-automation" : "pause-all-automation");
  await expect(button).toHaveText(status === "paused" ? "모두 재개 (3)" : "모두 멈춤 (3)", { timeout: 25_000 });
  const box = (await button.boundingBox())!;
  return [box.x + box.width / 2, box.y + box.height / 2] as const;
}

const sent = (page: Page) => page.evaluate(() => (window as unknown as { sent: string[] }).sent);
const toasts = (page: Page) => page.evaluate(() => (window as unknown as { toasts: string[] }).toasts);
const states = (page: Page) => page.locator(".automation-rule output").allTextContents();
const resumes = ["r-a/resume", "r-b/resume", "r-c/resume"];
const pauses = ["r-a/pause", "r-b/pause", "r-c/pause"];

test("진행 중에 다시 눌러도 규칙마다 재개 요청은 한 번이고 거절 이유와 알림은 한 번만 바뀐다", async ({ page }) => {
  const spot = await open(page, "paused", { held: true, refuse: "r-b" });
  const resumeAll = page.getByTestId("resume-all-automation");

  // 키보드: Enter 두 번, 길게 누른 Enter, Space. 첫 누름 뒤 포커스는 규칙 검색으로 간다.
  await resumeAll.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.down("Enter");
  await page.keyboard.up("Enter");
  await page.keyboard.press("Space");
  // 마우스: 응답을 기다리는 단추와 카드의 "재개"를 새로 누른다.
  await expect(resumeAll).toBeDisabled();
  await page.mouse.click(...spot);
  await page.mouse.click(...spot);
  const card = (await page.locator("#automation-rule-r-a").getByRole("button", { name: /^재개/ }).boundingBox())!;
  await page.mouse.click(card.x + card.width / 2, card.y + card.height / 2);
  expect((await sent(page)).sort()).toEqual(resumes);
  expect(await toasts(page)).toEqual([]);

  await page.evaluate(() => (window as unknown as { release(): void }).release());
  await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (2)");
  await expect(page.locator("#automation-rule-r-b").getByRole("alert")).toHaveText("처리하지 못했습니다: boom");
  await expect(page.locator(".automation-rule").getByRole("alert")).toHaveCount(1);
  expect(await toasts(page)).toEqual(["규칙 1개의 재개를 확인하지 못했습니다. 처리하지 못했습니다: boom"]);
  expect((await sent(page)).sort()).toEqual(resumes);
});

test("모두 재개를 두 번 눌러도 방금 켠 규칙이 멈추지 않고 새로 누른 모두 멈춤과 모두 재개는 바로 듣는다", async ({ page }) => {
  const spot = await open(page, "paused");
  const pauseAll = page.getByTestId("pause-all-automation");
  const resumeAll = page.getByTestId("resume-all-automation");

  // 두 번 누르기: 첫 누름의 응답이 오면 그 자리에 "모두 멈춤"이 온다 — 둘째 누름(누름 횟수 2)은 거기에 닿는다.
  await page.mouse.click(...spot);
  await expect(pauseAll).toBeEnabled();
  await page.mouse.down({ clickCount: 2 });
  await page.mouse.up({ clickCount: 2 });
  await expect(page.locator(".toast")).toHaveText("규칙 3개를 재개했습니다.");
  await expect(pauseAll).toHaveText("모두 멈춤 (3)");
  expect(await states(page)).toEqual(["실행 중", "실행 중", "실행 중"]);
  expect((await sent(page)).sort()).toEqual(resumes);

  // 새로 누른 "모두 멈춤"은 바로 듣는다. 이어서 새로 누른 "모두 재개"도 마우스로는 바로 듣는다.
  await page.mouse.click(...spot);
  await expect(page.locator(".toast")).toHaveText("규칙 3개를 멈췄습니다.");
  await expect(resumeAll).toBeEnabled();
  await page.mouse.click(...spot);
  await expect(page.locator(".toast")).toHaveText("규칙 3개를 재개했습니다.");
  await expect(pauseAll).toHaveText("모두 멈춤 (3)");
  expect((await sent(page)).sort()).toEqual([...pauses, ...resumes, ...resumes].sort());
  expect(await toasts(page)).toEqual(["규칙 3개를 재개했습니다.", "규칙 3개를 멈췄습니다.", "규칙 3개를 재개했습니다."]);
});

test.describe("터치 화면", () => {
  test.use({ hasTouch: true });

  test("모두 재개를 두 번 두드려도 방금 켠 규칙이 멈추지 않는다", async ({ page }) => {
    const spot = await open(page, "paused");
    await page.touchscreen.tap(...spot);
    await page.touchscreen.tap(...spot);
    await expect(page.getByTestId("pause-all-automation")).toHaveText("모두 멈춤 (3)");
    await page.waitForTimeout(600);
    expect(await states(page)).toEqual(["실행 중", "실행 중", "실행 중"]);
    expect((await sent(page)).sort()).toEqual(resumes);
    expect(await toasts(page)).toEqual(["규칙 3개를 재개했습니다."]);

    // 0.5초가 지난 새 두드림은 듣는다.
    await page.touchscreen.tap(...spot);
    await expect(page.locator(".toast")).toHaveText("규칙 3개를 멈췄습니다.");
    expect((await sent(page)).sort()).toEqual([...pauses, ...resumes].sort());
  });

  test("모두 멈춤을 두 번 두드려도 방금 멈춘 규칙이 다시 켜지지 않는다", async ({ page }) => {
    const spot = await open(page, "active");
    await page.touchscreen.tap(...spot);
    await page.touchscreen.tap(...spot);
    await expect(page.getByTestId("resume-all-automation")).toHaveText("모두 재개 (3)");
    await page.waitForTimeout(600);
    expect(await states(page)).toEqual(["멈춤", "멈춤", "멈춤"]);
    expect((await sent(page)).sort()).toEqual(pauses);
    expect(await toasts(page)).toEqual(["규칙 3개를 멈췄습니다."]);

    // 0.5초가 지난 새 두드림은 듣는다.
    await page.touchscreen.tap(...spot);
    await expect(page.locator(".toast")).toHaveText("규칙 3개를 재개했습니다.");
    expect((await sent(page)).sort()).toEqual([...pauses, ...resumes].sort());
  });
});
