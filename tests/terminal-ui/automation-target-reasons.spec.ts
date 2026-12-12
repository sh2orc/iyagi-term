import { expect, test, type Locator } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

const DETAIL = "HTTP 401 Unauthorized: invalid api key provided for this organization (request id req_0123456789abcdef)";

const clipped = (locator: Locator) => locator.evaluate((el) => el.scrollWidth > el.clientWidth);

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

  const rows = page.locator(".automation-target");
  await expect(rows).toHaveCount(3);
  // 키를 고치라는 안내와 Kimi 한도 뒤 직접 다시 하라는 안내는 문장 끝에 있다.
  for (const row of [rows.nth(0), rows.nth(1)]) {
    expect(await clipped(row.locator(".automation-phase"))).toBe(false);
  }
  expect(await clipped(rows.nth(0).locator(".automation-target-detail"))).toBe(false);
  // 30초 뒤 스스로 다시 하는 행은 한 줄로 두고 전체 원인은 툴팁으로 본다.
  await expect(rows.nth(2)).toHaveClass(/\battention\b/);
  await expect(rows.nth(2).locator(".automation-phase")).toHaveClass(/\battention\b/);
  const retrying = rows.nth(2).locator(".automation-target-detail");
  expect(await clipped(retrying)).toBe(true);
  await expect(retrying).toHaveAttribute("title", DETAIL);
});
