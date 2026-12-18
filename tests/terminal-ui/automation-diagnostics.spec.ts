import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("320×667에서 진단 재시도 후 초점과 실행 준비 안내가 화면에 남는다", async ({ page, browserName }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationDiagnostics.bind(client);
    client.automationDiagnostics = async () => {
      client.automationDiagnostics = read;
      throw new Error("offline");
    };
  });
  await page.locator(".automation-button").press("Enter");
  const panel = page.locator(".automation-diagnostics");
  await expect(panel).toBeVisible();
  await page.setViewportSize({ width: 320, height: 667 });
  const summary = panel.locator("summary");
  await summary.evaluate(el => el.scrollIntoView({ block: "center" }));
  await summary.press("Enter");
  await expect(panel.getByRole("alert")).toBeInViewport();
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const refresh = panel.getByRole("button", { name: "진단 새로고침" });
  await expect(refresh).toBeFocused();
  await page.keyboard.press("Space");
  const status = panel.getByRole("status");
  await expect(status).toContainText("실행 준비 완료");
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(refresh).toBeFocused();
  await expect(refresh).toBeInViewport({ ratio: 1 });
  await expect(status).toBeInViewport({ ratio: 1 });
});

test("키보드로 진단을 열어 저장 차단과 전송 지연 원인을 확인하고 복구 후 갱신한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 490 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationDiagnostics.bind(client);
    let requests = 0;
    client.automationDiagnostics = async () => {
      document.body.dataset.probes = String(++requests);
      const snapshot = await read();
      if (requests === 1) {
        snapshot.health = { live: true, ready: false, history_pending: true, condition: "audit_blocked", last_tick_age_ms: 8 };
        snapshot.metrics.job_p95_ms = 2123;
        snapshot.metrics.failed = 1;
        snapshot.recent = [
          { operation: "delivery", correlation_id: "03d63033-3808-4430-8044-fc6567c0c3c2", at_ms: Date.now(), elapsed_ms: 2040, fault: "timeout" },
          { operation: "API_KEY=hidden-url", correlation_id: "secret-value", at_ms: Date.now(), elapsed_ms: 13, fault: "request" },
        ];
      }
      return snapshot;
    };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-diagnostics");
  await expect(panel).toBeVisible();
  await expect(page.locator("body")).not.toHaveAttribute("data-probes", "1");
  await panel.locator("summary").press("Enter");
  await expect(panel.getByRole("status")).toContainText("실행 준비 안 됨");
  await expect(panel.getByRole("status")).toContainText("전송을 차단");
  await expect(panel).toContainText("2123 ms");
  const list = panel.getByRole("list", { name: "최근 오류와 조치" });
  await expect(list).toContainText("전송 확인 시간 초과");
  await expect(list).toContainText("다시 승인하기 전에");
  await expect(list).toContainText("03d63033-3808-4430-8044-fc6567c0c3c2");
  await expect(list).not.toContainText(/hidden-url|secret-value/);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  const refresh = panel.getByRole("button", { name: "진단 새로고침" });
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  await expect(refresh).toBeFocused();
  await refresh.press("Enter");
  await expect(panel.getByRole("status")).toContainText("실행 준비 완료");
  await expect(panel).toContainText("최근 오류가 없습니다");
  await expect(refresh).toBeFocused();
});

test("조회 실패 시 내부 오류 원문을 가리고 재시도하며 늦은 결과는 폐기한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const read = client.automationDiagnostics.bind(client);
    let requests = 0;
    client.automationDiagnostics = async () => {
      if (++requests === 1) throw new Error("password=secret-exception");
      if (requests === 2) {
        await new Promise(resolve => window.addEventListener("resolve-old", resolve, { once: true }));
        throw new Error("stale");
      }
      return read();
    };
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-diagnostics");
  const summary = panel.locator("summary");
  await summary.press("Enter");
  await expect(panel.getByRole("alert")).toContainText("데몬 연결과 버전");
  await expect(panel).not.toContainText("secret-exception");
  const refresh = panel.getByRole("button");
  await refresh.press("Enter");
  await expect(refresh).toBeDisabled();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await expect(panel.getByRole("status")).toContainText("데몬 상태를 확인하고 있습니다");
  await summary.press("Enter");
  await expect(refresh).toHaveCount(0);
  await summary.press("Enter");
  await expect(panel.getByRole("status")).toContainText("실행 준비 완료");
  await page.evaluate(() => window.dispatchEvent(new Event("resolve-old")));
  await expect(panel.getByRole("alert")).toHaveCount(0);
});

test("추적 ID로 관련 제안 기록에 이동하며 원문과 규칙 이름의 민감값은 가린다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const id = "9e2541b4-31ba-46ae-956c-c0e6908cccc8";
  await page.evaluate(proposal_id => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([], [
      { rule_id: "r1", change: "failed", at_ms: Date.now(), name: "TOKEN=hidden-name", text: "password=hidden-text",
        reason_code: "left-unsent", audit: { proposal_id, submit: true, trigger: "manual" } },
      { rule_id: "r2", change: "fired", at_ms: Date.now() - 10, name: "무관한 규칙" },
    ]);
  }, id);
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-diagnostics");
  await panel.locator("summary").press("Enter");
  await panel.getByRole("button", { name: "관련 기록 찾기 · " + id }).press("Enter");
  const history = page.locator(".automation-history-disclosure");
  await expect(history.locator(":scope > summary")).toBeFocused();
  await expect(history.getByRole("searchbox")).toHaveValue(id);
  await expect(history.locator(".automation-history-row")).toHaveCount(1);
  await expect(history.locator(".automation-history-row")).toContainText("[redacted]");
  await expect(panel).not.toContainText(/hidden-name|hidden-text/);
  await expect(history).not.toContainText(/hidden-name|hidden-text/);
});
