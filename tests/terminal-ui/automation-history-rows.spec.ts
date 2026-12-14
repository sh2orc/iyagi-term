import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("기록 펼침을 구분하고 Enter와 Space로 초점이 있는 행만 열고 닫는다", async ({ page, browserName }) => {
  const tab = browserName === "webkit" ? "Alt+Tab" : "Tab";
  await prepare(page);
  await page.setViewportSize({ width: 640, height: 480 });
  const writes = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.automationList = async () => ({ rules: [], history: [
      { rule_id: "a", name: "배포 준비", session_id: "closed-A", at_ms: 3000, change: "fired", text: "first-input" },
      { rule_id: "b", name: "빌드 확인", session_id: "closed-B", at_ms: 2000, change: "failed", detail: "error-only" },
      { rule_id: "c", name: "password=private", at_ms: 1000, change: "fired", text: "last-input" },
    ] });
    const calls: string[] = [];
    for (const method of ["automationCreate", "automationUpdate", "sessionInput"] as const) {
      Object.assign(client, { [method]: async () => { calls.push(method); throw new Error(method); } });
    }
    return calls;
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  await expect(rows).toHaveCount(3);
  for (const row of [rows.first(), rows.nth(1), rows.last()]) {
    await row.locator(".automation-collapse-toggle").click();
  }
  const first = rows.first().locator("summary");
  const second = rows.nth(1).locator("summary");
  for (const row of [rows.first(), rows.nth(1)]) {
    const labels = await row.locator(".automation-history-rule, .automation-history-change, .automation-history-time, .automation-history-target").allTextContents();
    const [time, change, name, target] = labels;
    await expect(row.locator("summary")).toHaveAccessibleName(`입력 및 상세 근거 ${name} ${change} ${time} ${target}`);
  }
  await expect(rows.last().locator("summary")).toHaveAccessibleName(/^입력 및 상세 근거 \[redacted\] 보냄/);
  await first.press("Enter");
  const copy = rows.first().getByRole("button", { name: /^결과 복사/ });
  await expect(copy).toBeVisible();
  await expect(first).toBeFocused();
  await expect(first).not.toHaveAccessibleName(/first-input/);
  await page.keyboard.press(tab);
  await expect(copy).toBeFocused();
  await page.keyboard.press(`Shift+${tab}`);
  await expect(first).toBeFocused();
  await page.keyboard.press("Space");
  await expect(rows.first().locator(".automation-history-copy")).toHaveCount(0);
  await page.keyboard.press(tab);
  await expect(rows.first().locator(".automation-collapse-toggle")).toBeFocused();
  await page.keyboard.press(tab);
  await expect(second).toBeFocused();
  await page.keyboard.press("Space");
  await expect(rows.nth(1).locator(".automation-history-copy-detail")).toHaveText("error-only");
  await expect(panel.locator(".automation-history-text[open]")).toHaveCount(1);
  await expect(second).not.toHaveAccessibleName(/error-only/);
  await page.keyboard.press("Enter");
  await expect(panel.locator(".automation-history-text[open]")).toHaveCount(0);
  await expect(second).toBeFocused();
  expect(await writes.jsonValue()).toEqual([]);
});
