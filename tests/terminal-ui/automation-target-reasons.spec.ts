import { expect, test, type Locator } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { expandRuleCard, prepare } from "../mission-ui/helpers";

const DETAIL = "HTTP 401 Unauthorized: invalid api key provided for this organization (request id req_0123456789abcdef)";

const clipped = (locator: Locator) => locator.evaluate((el) => el.scrollWidth > el.clientWidth);
/** 글이 그려진 줄 수 — 글 조각이 여럿이어도 같은 줄은 한 번 센다. */
const lines = (locator: Locator) => locator.evaluate((el) => {
  const range = document.createRange();
  range.selectNodeContents(el);
  return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
});

test("사람이 할 일이 있는 터미널 행은 이유와 원인을 끝까지 보이고, 스스로 다시 하는 행은 한 줄로 둔다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await page.evaluate((detail) => {
    const spec = {
      name: "AI 드라이버", target: { kind: "all" }, agents: null, trigger: { kind: "agent_done" }, text: "",
      submit: true, stop_phrase: null, max_fires: 20, pause_on_user_input: true, writer: { goal: "테스트 통과" },
    };
    const rule = {
      rule_id: "r-1", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1, spec,
      targets: [
        { session_id: "gone-1", phase: "paused", fires: 1, reason_code: "ai-auth", detail },
        { session_id: "gone-2", phase: "held", fires: 0, reason_code: "cli-quota" },
        { session_id: "gone-3", phase: "watching", fires: 2, reason_code: "ai-error", detail, next_fire_at_ms: Date.now() + 60_000 },
      ],
    };
    // 화면이 2초마다 다시 읽으므로 조회 자체를 바꿔 둔다.
    Object.assign(window.__mockDaemon!.client, { automationList: async () => ({ rules: [rule], history: [] }) });
  }, DETAIL);
  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  await expandRuleCard(page);

  const rows = page.locator(".automation-target");
  await expect(rows).toHaveCount(3);
  // 키를 고치라는 안내와 Kimi 한도 뒤 직접 다시 하라는 안내는 문장 끝에 있다.
  for (const row of [rows.nth(0), rows.nth(1)]) {
    expect(await clipped(row.locator(".automation-phase"))).toBe(false);
  }
  // 원인은 title이 있는 칸이다 — "초안 준비 실패" 같은 짧은 표시도 같은 클래스를 쓴다.
  expect(await clipped(rows.nth(0).locator(".automation-target-detail[title]"))).toBe(false);
  // 30초 뒤 스스로 다시 하는 행은 원인을 한 줄로 줄이고 전체 원인은 툴팁으로 본다.
  const retryRow = rows.nth(2);
  await expect(retryRow).toHaveClass(/\battention\b/);
  await expect(retryRow.locator(".automation-phase")).toHaveClass(/\battention\b/);
  const retrying = retryRow.locator(".automation-target-detail[title]");
  expect(await clipped(retrying)).toBe(true);
  await expect(retrying).toHaveAttribute("title", DETAIL);
  // 줄이는 것은 원인뿐이다 — 한 줄에 다 넣으려다 이름이 "닫."으로, 다시 시도 단추가 한 글자씩 세로로 섰다.
  expect(await clipped(retryRow.locator(".automation-target-name"))).toBe(false);
  expect(await clipped(retryRow.locator(".automation-phase"))).toBe(false);
  expect(await lines(retryRow.getByRole("button", { name: /다시 시도/ }))).toBe(1);
});

test.describe("좁은 화면의 규칙 대상 상세", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("다음 전송과 마지막 전송 시각을 펼쳐도 터미널 이름과 감시 상태를 가리지 않는다", async ({ page }) => {
    await page.setViewportSize({ width: 844, height: 390 });
    await prepare(page);
    await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
    await page.evaluate(async () => {
      const client = window.__mockDaemon!.client as MockDaemonClient;
      const rule = await client.automationCreate({ spec: {
        name: "상태 확인", target: { kind: "all" }, agents: null, trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "echo ready", protected: true, submit: true, max_fires: 3, pause_on_user_input: true,
      } });
      Object.assign(rule.targets[0], {
        fires: 1, last_fired_at_ms: new Date(2026, 0, 1, 11, 28, 22).getTime(), next_fire_at_ms: Date.now() + 265_000,
      });
      client.seedAutomationRules([rule]);
    });
    await page.locator(".automation-button").tap();
    await expandRuleCard(page);
    const target = page.locator(".automation-target");
    const toggle = target.locator(".automation-collapse-toggle");
    const terminal = target.locator("button.automation-target-name");
    const phase = target.locator(".automation-phase");
    const times = target.locator(".automation-target-when");
    await page.setViewportSize({ width: 320, height: 568 });
    const expectTerminalTouchTarget = async () => {
      await expect(terminal).toBeVisible();
      const box = await terminal.boundingBox();
      expect(box!.width).toBeGreaterThanOrEqual(44);
      expect(box!.height).toBeGreaterThanOrEqual(44);
      await terminal.tap({ trial: true });
    };
    await expectTerminalTouchTarget();
    await toggle.tap();
    await expect(times).toHaveText([/^다음 .+ 후$/, /^마지막 /]);
    await expect(phase).toHaveText("감시 중");
    for (const width of [320, 360, 375]) {
      await page.setViewportSize({ width, height: 568 });
      await target.scrollIntoViewIfNeeded();
      for (const item of [terminal, phase, times.first(), times.last(), target]) {
        expect(await clipped(item), `${width}px · ${item}`).toBe(false);
        await expect(item).toBeInViewport({ ratio: 0.99 });
      }
      await expectTerminalTouchTarget();
    }
    await toggle.tap();
    await expect(times.first()).toBeHidden();
    await expect(terminal).toBeVisible();
    await expect(phase).toBeVisible();
  });
});
