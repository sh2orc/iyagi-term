import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

async function prepareReviews(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.dataset.theme = "light";
    const client = window.__mockDaemon!.client as MockDaemonClient;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "fake" });
    for (const submit of [false, true]) {
      const rule = await client.automationCreate({ spec: {
        name: submit ? "테스트 실행" : "변경 검토", priority: submit ? 1 : 0, target: { kind: "all" }, agents: [],
        trigger: { kind: "idle", quiet_ms: 300_000 }, text: "", writer: { goal: "검토" },
        protected: true, submit, max_fires: 3, pause_on_user_input: true,
      } });
      await client.automationUpdate({ rule_id: rule.rule_id, action: "fire_now" });
    }
    const { rules, history } = await client.automationList();
    rules[0].targets[0].pending_text = "첫 줄\n" + "변경 사항을 검토하세요.\n".repeat(20) + "마지막 줄";
    client.seedAutomationRules(rules, history);
  });
}

test("같은 터미널의 AI 지시를 키보드로 구별하고 Enter 전송 여부를 확인한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 400 });
  await prepareReviews(page);
  await page.locator(".automation-button").click();
  const jump = page.locator(".automation-review-jump");
  const header = page.locator(".automation-header");
  const rows = page.locator(".automation-target");
  const first = rows.first();
  const second = rows.nth(1);
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await expect(jump).toContainText("2건");
  await expect(header).toBeInViewport({ ratio: 1 });
  const ratios = await first.evaluate(row => {
    const luminance = (rgb: string) => {
      const [r, g, b] = rgb.match(/\d+/g)!.map(channel => {
        const v = Number(channel) / 255;
        return v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4;
      });
      return 0.2126 * r + 0.7152 * g + 0.0722 * b;
    };
    const background = luminance(getComputedStyle(row).backgroundColor);
    return [".automation-phase", ".review-pending"].map(selector => {
      const text = luminance(getComputedStyle(row.querySelector(selector)!).color);
      return (Math.max(background, text) + 0.05) / (Math.min(background, text) + 0.05);
    });
  });
  expect(Math.min(...ratios)).toBeGreaterThanOrEqual(4.5);
  await jump.press("Enter");
  const proposal = first.locator(".automation-review-text");
  await expect(proposal).toBeFocused();
  await expect(header).toBeInViewport({ ratio: 1 });
  expect((await proposal.boundingBox())!.y).toBeGreaterThan((await header.boundingBox())!.height);
  const terminal = await first.locator(".automation-target-name").innerText();
  const context = `변경 검토 · ${terminal} · Enter 없이 입력`;
  await expect(proposal).toHaveAccessibleName(context);
  await expect(proposal).toHaveAccessibleDescription(/^첫 줄 .*마지막 줄$/);
  const reject = first.getByRole("button", { name: "거절 · " + context, exact: true });
  await expect(reject).toBeVisible();
  await expect(reject).toHaveAccessibleDescription(/마지막 줄.*이 AI 입력을 보내지 않고 이번 차례를 마무리합니다\./);
  const approve = first.getByRole("button", { name: "입력만 승인 · " + context, exact: true });
  await expect(approve).toHaveAccessibleDescription(/마지막 줄.*보호 조건을 다시 확인한 뒤 표시된 내용만 입력합니다\. Enter는 누르지 않습니다\./);
  await page.keyboard.press(tab);
  await expect(approve).toBeFocused();
  await expect(first.locator(".automation-review-context")).toBeInViewport({ ratio: 1 });
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press("Enter");
  await expect(first.getByRole("status")).toHaveText("승인됨");
  await expect(page.locator(".toast")).toContainText("Enter 없이 입력");
  const phase = first.locator(".automation-phase");
  await expect(phase).toBeFocused();
  await expect(phase).toBeInViewport({ ratio: 1 });
  await expect(jump).toContainText("1건");

  // 한 열에서 두 열로 바뀌는 경계에서도 승인 결과와 대상 이름이 모두 읽혀야 한다.
  for (const width of [640, 900, 1024, 901]) {
    await page.setViewportSize({ width, height: 400 });
    for (const cell of [first.locator(".automation-target-name"), phase]) {
      expect(await cell.evaluate(el => el.scrollWidth <= el.clientWidth + 1), String(width)).toBe(true);
    }
  }
  await jump.press("Enter");
  await expect(second.locator(".automation-review-text")).toBeFocused();
  await expect(header).toBeInViewport({ ratio: 1 });
  await page.keyboard.press(tab);
  const send = second.getByRole("button", {
    name: `승인하고 전송 · 테스트 실행 · ${terminal} · 입력 후 Enter`, exact: true,
  });
  await expect(send).toBeFocused();
  // 이전 규칙의 승인 알림이 다음 단추를 덮어도 toBeInViewport 검사만으로는 알 수 없다.
  await expect(page.locator(".toast")).toBeVisible();
  expect(await send.evaluate(button => {
    const rect = button.getBoundingClientRect();
    return button.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
  })).toBe(true);
  await page.keyboard.press(tab);
  await expect(second.getByRole("button", { name: /^거절 · 테스트 실행/ })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(second.locator(".review-rejected")).toBeVisible();
  await expect(second.locator(".automation-phase")).toBeFocused();
  await expect(jump).toHaveCount(0);

  await page.locator(".automation-history-disclosure > summary").click();
  const history = page.locator(".automation-history-disclosure");
  const status = history.getByRole("combobox", { name: "상태", exact: true });
  await status.selectOption("approved");
  const row = history.locator(".automation-history-row");
  await row.locator("summary").press("Enter");
  await expect(row.getByRole("list").locator("li")).toHaveText([/승인 요청/, /승인/, /보냄/]);
  await expect(row).toContainText("Enter 없이 입력");
  await status.selectOption("rejected");
  await row.locator("summary").press("Enter");
  await expect(row.getByRole("list").locator("li")).toHaveText([/승인 요청/, /거절/]);
});

test.describe("터치 화면의 AI 검토", () => {
  test.use({ isMobile: true, hasTouch: true });

  test("좁은 영어 화면에서 승인과 거절을 따로 탭할 수 있다", async ({ page }) => {
    await page.setViewportSize({ width: 640, height: 640 });
    await prepareReviews(page);
    await page.evaluate(async () => {
      const { useI18nStore } = await import("/src/i18n/index.ts");
      useI18nStore.setState({ language: "en" });
    });
    await page.locator(".automation-button").tap();
    const jump = page.locator(".automation-review-jump");
    await jump.tap();
    const row = page.locator(".automation-target").first();
    const reject = row.getByRole("button", { name: /^Reject · 변경 검토/ });
    const approve = row.getByRole("button", { name: /^Approve and type · 변경 검토 .*Type without Enter$/ });
    for (const button of [jump, approve, reject]) {
      const bounds = await button.boundingBox();
      expect(bounds?.height).toBeGreaterThanOrEqual(44);
      expect(bounds?.width).toBeGreaterThanOrEqual(44);
    }
    for (const width of [640, 901]) {
      await page.setViewportSize({ width, height: 640 });
      for (const area of [page.locator(".automation-header"), row, row.locator(".automation-review-context")]) {
        expect(await area.evaluate(el => el.scrollWidth <= el.clientWidth + 1), String(width)).toBe(true);
      }
    }
    await reject.tap();
    await expect(row.getByRole("status")).toHaveText("Rejected");
    await expect(row.locator(".automation-target-fires")).toHaveText(/^0\D/);
    await expect(jump).toContainText("(1)");
  });
});

test("위험한 지시는 차단 뒤 새로 확인하고, 연속 승인해도 실행 기록은 한 번만 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 640 });
  await prepareReviews(page);
  const calls = await page.evaluateHandle(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const { rules } = await client.automationList();
    const rule = rules[1];
    rule.targets[0].pending_text = "git push origin release";
    client.seedAutomationRules([rule]);
    const update = client.automationUpdate.bind(client);
    const ids: string[] = [];
    client.automationUpdate = async params => {
      if (params.action !== "approve") return update(params);
      ids.push(params.review_id!);
      if (ids.length > 1) return update(params);
      // A terminal guard intervenes between approval and the first write.
      const target = rule.targets[0];
      target.review_id = "second-review";
      client.seedAutomationRules([rule], [{
        rule_id: rule.rule_id, session_id: target.session_id, change: "failed",
        reason_code: "input-blocked", at_ms: Date.now(), text: target.pending_text,
      }]);
      return structuredClone(rule);
    };
    return ids;
  });
  await page.locator(".automation-button").click();
  const row = page.locator(".automation-target");
  const confirm = row.getByRole("checkbox", { name: "명령 전체와 적용 대상을 확인했습니다" });
  const approve = row.getByRole("button", { name: /^승인하고 전송/ });
  await expect(approve).toBeDisabled();
  await expect(confirm).toHaveAccessibleDescription(/원격 변경.*테스트 실행.*입력 후 Enter.*git push origin release/);
  await expect(row.getByRole("button", { name: /^거절/ })).toBeEnabled();
  await confirm.press("Space");
  await expect(approve).toBeEnabled();
  await approve.press("Enter");
  await expect(row).toContainText("이전 승인 후 전송이 중단됐습니다");
  await expect(confirm).not.toBeChecked();
  await expect(approve).toBeDisabled();
  await expect(row).toContainText("0회");
  await confirm.check();
  await expect(approve).toBeEnabled();
  await approve.evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await expect(row).toContainText("1회");
  await expect(confirm).toHaveCount(0);
  const sent = await calls.jsonValue();
  expect(sent).toHaveLength(2);
  expect(sent[0]).not.toBe(sent[1]);
  expect(sent[1]).toBe("second-review");
  await page.locator(".automation-history-disclosure > summary").click();
  await expect(page.locator(".automation-history-row.change-fired")).toHaveCount(1);
  await expect(page.locator(".automation-history-row.change-updated")).toContainText("승인");
});
