import { expect, test } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 자동 입력 규칙의 "AI CLI" 설정. 예전에는 AI CLI 터미널에서 폼을 열 때만 "AI CLI가 돌 때만"이 기본이었고, 맨 셸에서 열어
 * AI CLI 터미널을 고르거나 "모든 터미널"을 고르면 접힌 고급 설정 안의 "가리지 않음"이 그대로 저장됐다. 이제 그때도 "AI CLI가
 * 돌 때만"으로 두고, 접힌 채로도 어느 쪽인지 요약 줄로 보인다. 자동 입력은 터미널에 직접 치지 않으므로(초안 알림)
 * "가리지 않음"도 맨 셸에서 명령으로 실행되지 않는다 — 경고 대신 어느 프로그램이 앞에 있든 초안으로 알린다고 요약한다.
 */

type SpecWindow = Window & { __specs: Array<{ agents: string[] | null; target: unknown }> };

test("맨 셸에서 연 폼에 AI CLI 터미널·모든 터미널을 고르면 'AI CLI가 돌 때만'으로 만들고, 가리지 않음은 초안으로만 알린다고 요약한다", async ({ page }) => {
  await page.setViewportSize({ width: 1200, height: 800 });
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  // 첫 창에서 Claude Code가 돈다. 초점은 새로 연 맨 셸(둘째 창)에 있다.
  await page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const state = useWorkbenchStore.getState();
    const first = Object.values(state.panes).find((pane) => pane.leafId !== state.focusedLeafId)!;
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.reportAgent(first.workloadId!, { agent: "claude", pid: 4242, detected_at_ms: 1 });
    (window as unknown as SpecWindow).__specs = [];
    const create = client.automationCreate.bind(client);
    client.automationCreate = async (params) => {
      (window as unknown as SpecWindow).__specs.push(params.spec as SpecWindow["__specs"][number]);
      return create(params);
    };
  });
  await expect(page.locator(".pane-title-agent, .agent-icon").first()).toBeVisible();

  await page.getByRole("button", { name: "자동 입력", exact: true }).click();
  const summary = page.locator(".automation-safety-summary");
  const waits = summary.filter({ hasText: "AI CLI가 돌지 않는 동안" });
  const any = summary.filter({ hasText: "어느 프로그램이 앞에 있든" });
  const boxes = page.locator(".automation-picker-item input");
  await expect(boxes).toHaveCount(2);
  await expect(boxes.nth(1)).toBeChecked();
  await expect(summary).toHaveCount(1);

  await boxes.nth(0).check();
  await expect(waits).toBeVisible();
  await expect(page.locator(".automation-advanced")).not.toHaveAttribute("open", "");
  await page.locator('label:has(input[name="automation-trigger"][value="idle"])').click();
  await page.getByRole("button", { name: "continue", exact: true }).click();
  await page.locator('.automation-form button[type="submit"]').click();
  await expect.poll(() => page.evaluate(() => (window as unknown as SpecWindow).__specs.length)).toBe(1);
  expect(await page.evaluate(() => (window as unknown as SpecWindow).__specs[0].agents)).toEqual([]);

  // 새 폼(다시 맨 셸 하나)에서 "모든 터미널"도 같다. "가리지 않음"을 고르면 그 요약이 접힌 설정 밖에 보인다.
  await expect(summary).toHaveCount(1);
  // 칸 모양 선택지는 글자(label)를 누른다 — 안의 radio는 1px로 숨어 있다.
  await page.locator('label:has(input[name="automation-target"][value="all"])').click();
  await expect(waits).toBeVisible();
  await page.locator(".automation-advanced > summary").click();
  await expect(page.getByRole("radio", { name: "AI CLI가 돌 때만" })).toBeChecked();
  await page.locator('label:has(input[name="automation-agents"][value="any"])').click();
  await expect(any).toHaveText(/\(AI CLI가 끝난 뒤의 맨 셸 포함\) 터미널에 직접 치지 않고 보낼 글을 알림\(초안\)으로 보여 줍니다/);
  await expect(waits).toHaveCount(0);
  await page.locator(".automation-advanced > summary").click();
  await expect(page.locator(".automation-advanced")).not.toHaveAttribute("open", "");
  await expect(any).toBeVisible();
  // 요약 글자는 배경과 4.5:1 이상.
  const contrast = await any.evaluate((el) => {
    const rgb = (value: string) => value.match(/[\d.]+/g)!.slice(0, 3).map(Number);
    const lum = ([r, g, b]: number[]) => {
      const c = [r, g, b].map((v) => { const s = v / 255; return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4; });
      return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
    };
    let node: Element | null = el;
    let bg = "rgba(0, 0, 0, 0)";
    while (node && /rgba\(0, 0, 0, 0\)|transparent/.test(bg)) { bg = getComputedStyle(node).backgroundColor; node = node.parentElement; }
    const [a, b] = [lum(rgb(getComputedStyle(el).color)), lum(rgb(bg))];
    return (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
  });
  expect(contrast).toBeGreaterThanOrEqual(4.5);
});
