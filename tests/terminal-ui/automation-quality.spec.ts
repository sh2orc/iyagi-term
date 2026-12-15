import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("오탐 사유를 고른 뒤 거절하고 중복 지시를 새로 검토하면 규칙 품질과 기록에 반영된다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 550 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const id = await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    const rule = await client.automationCreate({ spec: {
      name: "품질 검토", target: { kind: "all" }, agents: [],
      trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "검토" },
      protected: true, submit: false, max_fires: 3, pause_on_user_input: true,
    } });
    await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    return rule.rule_id;
  });
  await page.locator(".automation-button").click();
  const target = page.locator(".automation-target").first();
  const reject = target.getByRole("button", { name: /^거절 ·/ });
  const approve = target.getByRole("button", { name: /^입력만 승인 ·/ });
  const feedback = target.getByRole("combobox", { name: /^오탐 사유 .*품질 검토/ });
  await reject.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(feedback).toBeFocused();
  await expect(reject).toHaveAccessibleDescription(/사유를 고른 뒤 거절/);
  await feedback.selectOption("wrong_context");
  await expect(approve).toBeDisabled();
  await expect(reject).toHaveAccessibleDescription(/맥락이 맞지 않음/);
  await reject.press("Enter");
  await expect(feedback).toHaveCount(0);
  const panel = page.locator(".automation-quality");
  await panel.locator(":scope > summary").press("Enter");
  const row = panel.locator(".automation-quality-row");
  await expect(row).toContainText("맥락이 맞지 않음 1");
  await expect(row.locator("dd")).toHaveText(["0% (0/1)", "100% (1/1)", "표본 없음", "100% (1/1)"]);
  await row.getByRole("button", { name: /품질 검토.*규칙 기록 보기/ }).press("Enter");
  const history = page.locator(".automation-history-disclosure");
  await expect(history.locator(":scope > summary")).toBeFocused();
  await expect(history.getByLabel("규칙으로 거르기")).toHaveValue(id);
  await history.locator(".automation-history-text > summary").first().press("Enter");
  await expect(history.locator("dl")).toContainText("맥락이 맞지 않음");
  await page.getByRole("button", { name: /지금 작성/ }).first().click();
  await expect(feedback).toHaveValue("");
  await expect(approve).toHaveAccessibleDescription(/최근 거절한 지시/);
  await approve.press("Enter");
  await expect(row.locator("dd")).toHaveText(["50% (1/2)", "50% (1/2)", "0% (0/1)", "50% (1/2)"]);
  await expect(row).toContainText("중복 제안 1건 중 자동 보류 0건");
  expect(await row.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await history.getByRole("button", { name: "전체 기록 삭제" }).press("Enter");
  await page.getByRole("dialog").getByRole("button", { name: "모두 삭제" }).press("Enter");
  await expect(panel.getByRole("status")).toContainText("아직 집계할 AI 제안이 없습니다");
  await expect(row).toHaveCount(0);
});

test("품질 순위는 열 때만 조회하고 키보드로 다음 페이지를 탐색하며 민감한 값을 숨긴다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], Array.from({ length: 21 }, (_, i) => ({
      rule_id: "rule-" + i, name: "TOKEN=hidden", text: "private proposal", at_ms: i + 1,
      change: "paused", reason_code: "ai-approval", session_id: "s",
      audit: { proposal_id: "p" + i, submit: true, trigger: "manual" },
    })));
    const read = client.automationQuality.bind(client);
    let fail = true;
    client.automationQuality = async (...args) => {
      document.body.dataset.qualityRead = "yes";
      if (fail) {
        fail = false;
        throw new Error("private provider error");
      }
      return read(...args);
    };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-quality");
  await expect(panel).toBeVisible();
  await expect(page.locator("body")).not.toHaveAttribute("data-quality-read", "yes");
  await panel.locator(":scope > summary").press("Enter");
  await expect(panel.getByRole("status")).toContainText("품질 지표를 불러오지 못했습니다");
  await expect(panel).not.toContainText("private provider error");
  await panel.getByRole("button", { name: "품질 지표 다시 조회" }).press("Enter");
  await expect(panel.locator(":scope > summary")).toBeFocused();
  await expect(panel.getByRole("listitem")).toHaveCount(20);
  await expect(panel).not.toContainText(/hidden|private proposal/);
  const next = panel.getByRole("button", { name: "다음 페이지" });
  await next.press("Enter");
  await expect(panel.getByRole("status")).toContainText("21–21");
  await expect(next).toBeFocused();
  await expect(next).toBeDisabled();
  await expect(panel.getByRole("listitem")).toHaveCount(1);
  await panel.getByRole("button", { name: "이전 페이지" }).press("Enter");
  await expect(panel.getByRole("listitem")).toHaveCount(20);
});

test("품질 순위가 목록 갱신보다 먼저 21개가 되면 표시한 순위의 버전으로 다음 페이지를 한 번만 읽는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const gate = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const history = Array.from({ length: 21 }, (_, i) => ({
      rule_id: "rule-" + String(i + 1).padStart(2, "0"), name: "규칙 " + (i + 1), at_ms: i + 1,
      change: "paused" as const, reason_code: "ai-approval", session_id: "s",
      audit: { proposal_id: "p" + i, submit: true, trigger: "manual" },
    }));
    // 상위 목록은 직전 조회 결과를 유지하고, 순위 조회는 새 기록까지 읽는다.
    client.seedAutomationRules([], history.slice(0, 20));
    const previous = await client.automationList();
    client.automationList = async () => previous;
    client.seedAutomationRules([], history);
    const read = client.automationQuality.bind(client);
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    const requests: { offset: number; revision?: string }[] = [];
    let firstRevision: string;
    client.automationQuality = async (offset = 0, revision) => {
      requests.push({ offset, revision });
      if (offset) await wait;
      const result = await read(offset, revision);
      if (offset === 0) firstRevision = result.revision;
      return result;
    };
    return { release, requests, firstRevision: () => firstRevision };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-quality");
  const status = panel.getByRole("status");
  const next = panel.getByRole("button", { name: "다음 페이지" });
  const prev = panel.getByRole("button", { name: "이전 페이지" });
  const rows = panel.getByRole("listitem");
  await panel.locator(":scope > summary").press("Enter");
  await expect(status).toHaveText("규칙 21개 중 1–20번째");
  await expect(rows).toHaveCount(20);
  await next.press("Enter");
  await expect(status).toContainText("불러오는 중");
  await expect(next).toBeDisabled();
  await expect(prev).toBeDisabled();
  await expect(rows).toHaveCount(0);
  await page.keyboard.press("Enter");
  const firstRevision = await gate.evaluate(g => g.firstRevision());
  expect(await gate.evaluate(g => g.requests[1])).toEqual({ offset: 20, revision: firstRevision });
  await gate.evaluate(g => g.release());
  await expect(status).toHaveText("규칙 21개 중 21–21번째");
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText("규칙 21");
  await expect(next).toBeDisabled();
  await prev.press("Enter");
  await expect(status).toHaveText("규칙 21개 중 1–20번째");
  expect(await gate.evaluate(g => g.requests.map(r => r.offset))).toEqual([0, 20, 0]);
});
