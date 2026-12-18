import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("좁은 화면에서 검색 밖의 실패·대기·초안·취소를 확인하고 전송 없이 해당 위치로 간다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(async () => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const client = window.__mockDaemon!.client;
    await client.automationAiSet({ base_url: "http://localhost:11434/v1", model: "local" });
    const rule = await client.automationCreate({ spec: {
      name: "점검-production-environment-deployment-verification-pipeline", target: { kind: "all" }, trigger: { kind: "idle", quiet_ms: 300_000 },
      text: "", writer: { goal: "private" }, submit: true, pause_on_user_input: true,
    } });
    const first = rule.targets[0];
    rule.targets.unshift({ session_id: "other", phase: "watching", fires: 1 });
    const calls: string[] = [];
    Object.assign(client, {
      automationList: async () => structuredClone({ rules: [rule], history: [] }),
      automationUpdate: async () => { calls.push("update"); return structuredClone(rule); },
      sessionInput: async () => { calls.push("input"); },
    });
    return { calls, update: async (reason: string) => {
      rule.status = reason === "cli-draft" || reason === "ai-cancelled" ? "paused" : "active";
      Object.assign(first, {
        phase: ["ai-auth", "ai-quota", "cli-draft"].includes(reason) ? "paused"
          : reason === "cli-quota" ? "held" : "watching",
        reason_code: reason, in_flight: reason === "ai-writing", detail: "private",
        next_fire_at_ms: ["ai-rate-limited", "ai-quota", "cli-quota"].includes(reason) ? Date.now() + 120_000 : null,
      });
      await useAutomationStore.getState().refresh(client);
    } };
  });
  const update = (phase: string) => probe.evaluate((p, value) => p.update(value), phase);
  await page.locator(".automation-button").click();
  const target = page.locator(".automation-target").last();
  const name = await target.locator(".automation-target-name").innerText();
  const search = page.locator('.automation-side input[type="search"]').first();
  await search.fill("unmatched");
  await page.setViewportSize({ width: 390, height: 844 });
  const recovery = page.locator(".automation-recovery");
  await update("ai-writing");
  await expect(page.locator(".automation-run-bar")).toContainText("AI 작성 중");
  await update("ai-rate-limited");
  const retry = recovery.getByRole("button", { name: "검색 해제 후 재시도 옵션" });
  await expect(retry).toBeInViewport({ ratio: 1 });
  await expect(retry).toHaveAccessibleDescription(/자동 재시도 대기.*요청이 너무 잦습니다.*다음 시도 예상/);
  await expect(recovery.locator('[aria-live="polite"]')).toContainText(name);
  // 터치 화면에서도 긴 규칙 이름 뒤의 대상 터미널을 툴팁 없이 구별할 수 있어야 한다.
  const label = recovery.locator(".automation-recovery-row span[title]");
  await expect(label).toContainText(name);
  expect(await label.evaluate(el => el.scrollWidth - el.clientWidth)).toBe(0);
  await expect(recovery).not.toContainText("private");
  await expect(search).toBeFocused();
  await retry.press("Enter");
  await expect(target).toBeFocused();
  await expect(target.getByRole("button", { name: /^이 터미널만 다시 시도/ })).toBeInViewport();
  await update("ai-auth");
  await expect(recovery).toContainText("AI 작성 실패");
  await expect(recovery).toContainText("API 키");
  await expect(recovery).not.toContainText("자동 재시도");
  await search.fill("점검");
  for (const reason of ["ai-quota", "cli-quota"]) {
    await update(reason);
    await expect(recovery).toContainText("자동 재시도 대기");
    await expect(recovery).toContainText("다음 시도 예상");
    await expect(recovery).not.toContainText("AI 작성 실패");
    await expect(target.locator(".automation-target-when")).toContainText("다음");
  }
  await update("cli-draft");
  await recovery.getByRole("button", { name: "초안 검토로" }).press("Space");
  await expect(target).toBeFocused();
  await expect(search).toHaveValue("점검");
  await update("ai-cancelled");
  await expect(recovery).toContainText("AI 작성 취소됨");
  await expect(recovery.getByRole("button")).toHaveCount(1);
  await recovery.getByRole("button", { name: "직접 입력할 터미널 선택" }).press("Enter");
  await expect(page.locator(".mobile-home-header")).toBeVisible();
  expect(await probe.evaluate(p => p.calls)).toEqual([]);
});
