import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("검색한 기록에서 규칙을 열 때 AI 초안을 보호하고 과거 입력을 재전송하지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 420 });
  await prepare(page);
  const writes = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rule = {
      rule_id: "review", status: "active" as const, ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "저장된 검토", target: { kind: "all" as const }, agents: [], trigger: { kind: "idle" as const, quiet_ms: 300_000 },
        text: "", writer: { goal: "저장된 목표" }, protected: true, submit: true, pause_on_user_input: true,
      },
      targets: [],
    };
    client.seedAutomationRules([rule], Array.from({ length: 65 }, (_, i) => ({
      rule_id: rule.rule_id, session_id: "session-a", change: i === 64 ? "failed" : "fired",
      at_ms: 10_000 - i, text: i === 64 ? "과거 입력" : "작업 " + i,
    })));
    const calls: string[] = [];
    for (const method of ["automationCreate", "automationUpdate", "sessionInput", "scheduleCreate"] satisfies (keyof MockDaemonClient)[]) {
      Object.assign(client, { [method]: async () => { calls.push(method); throw new Error(method); } });
    }
    return calls;
  });
  await page.locator(".automation-button").click();
  await page.locator(".automation-ai-intro button").click();
  const goal = page.locator("#automation-goal");
  await goal.fill("작성 중인 목표");
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const search = panel.getByRole("searchbox");
  await search.fill("과거 입력");
  const inputs = panel.locator(".automation-history-row code");
  await expect(inputs).toHaveText(["과거 입력"]);
  await panel.getByRole("combobox", { name: "상태", exact: true }).selectOption("failed");
  // 기록 행의 규칙 이름 단추는 동작을 이름에 담는다.
  const edit = panel.getByRole("button", { name: "규칙 편집 · 저장된 검토", exact: true });
  await expect(inputs).toHaveText(["과거 입력"]);
  await edit.press("Enter");
  const dialog = page.getByRole("dialog", { name: /저장된 검토/ });
  await expect(dialog.getByRole("button", { name: "초안 유지" })).toBeFocused();
  await expect(goal).toHaveValue("작성 중인 목표");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(edit).toBeFocused();
  await expect(search).toHaveValue("과거 입력");
  await expect(goal).toHaveValue("작성 중인 목표");
  await edit.click();
  await dialog.getByRole("button", { name: "초안 버리고 규칙 열기" }).click();
  await expect(page.locator("#automation-form-title")).toBeFocused();
  await expect(goal).toHaveValue("저장된 목표");
  expect(await writes.jsonValue()).toEqual([]);
});
