import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

test("기록에서 키보드로 결과를 복사하고 권한 오류 뒤 초점을 잃지 않고 재시도한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 640, height: 480 });
  await prepare(page);
  const writes = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const base = { rule_id: "old", name: "변경 검토", session_id: "closed" };
    const history = [
      { ...base, change: "fired", text: "첫 줄\n  둘째 줄", at_ms: 4000 },
      { ...base, change: "failed", text: "보내려던 입력", detail: "연결 종료", at_ms: 3000 },
      { ...base, change: "fired", text: "API_KEY=private", at_ms: 2000 },
      { ...base, change: "created", at_ms: 1000 },
    ];
    Object.assign(client, { automationList: async () => structuredClone({ rules: [], history }) });
    // 사용자의 클립보드를 건드리지 않고 첫 쓰기만 거부한다.
    const calls: string[] = [];
    Object.defineProperty(navigator, "clipboard", { value: {
      async writeText(text: string) {
        calls.push(text);
        if (calls.length === 1) throw new DOMException("denied", "NotAllowedError");
      },
    } });
    return calls;
  });
  await page.locator(".automation-button").click();
  const panel = page.locator(".automation-history-disclosure");
  await panel.locator(":scope > summary").press("Enter");
  const rows = panel.locator(".automation-history-row");
  await expect(rows).toHaveCount(4);
  const first = rows.first();
  await first.locator("summary").press("Enter");
  const copy = first.getByRole("button", { name: /^결과 복사 · 기록된 입력 · 변경 검토/ });
  await expect(copy).toBeVisible();
  await page.keyboard.press("Tab");
  if (browserName === "webkit" && !await copy.evaluate(el => el === document.activeElement)) {
    await first.locator("summary").press("Alt+Tab");
  }
  await expect(copy).toBeFocused();
  const status = first.getByRole("status");
  await expect(status).toHaveAttribute("aria-atomic", "true");
  await page.keyboard.press("Enter");
  await expect(status).toContainText("복사하지 못했습니다");
  await expect(copy).toBeFocused();
  await page.keyboard.press("Space");
  await expect(status).toHaveText("결과를 복사했습니다.");
  await expect(copy).toBeFocused();
  if (browserName === "chromium") {
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const live = nodes.find(node => node.role?.value === "status" &&
      nodes.some(child => child.parentId === node.nodeId && child.name?.value === "결과를 복사했습니다."));
    expect(live?.properties).toContainEqual(expect.objectContaining({ name: "live", value: expect.objectContaining({ value: "polite" }) }));
    await session.detach();
  }
  await rows.nth(1).locator("summary").click();
  await rows.nth(1).getByRole("button", { name: /^결과 복사 · 상세 사유/ }).click();
  await expect(rows.nth(1).getByRole("status")).toHaveText("결과를 복사했습니다.");
  await rows.nth(2).locator("summary").click();
  await expect(rows.nth(2).locator("details")).toHaveAttribute("open", "");
  for (const i of [2, 3]) {
    await expect(rows.nth(i).getByRole("button", { name: /결과 복사/ })).toHaveCount(0);
  }
  expect(await writes.jsonValue()).toEqual(["첫 줄\n  둘째 줄", "첫 줄\n  둘째 줄", "연결 종료"]);
  expect(await panel.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});
