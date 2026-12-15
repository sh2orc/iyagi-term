import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// macOS WebKit의 기본 설정("텍스트 상자와 목록만")에서 Tab은 단추·체크 상자를 지나쳐 입력 칸·목록에만
// 멈춰 이 화면의 단추 대부분이 Option+Tab을 눌러야 닿았다. 화면이 단추에 tabindex="0"을 적어 둔다
// (src/app/plainTabStops.ts, 연결은 AutomationPagePlainTab.tsx). Chromium은 원래 닿는다 — 두 엔진에서 같은 줄을 밟는다.

async function openPage(page: Page) {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]').first()).toBeVisible();
  await page.evaluate(async () => {
    const client = window.__mockDaemon!.client as MockDaemonClient;
    const rules = [];
    for (const name of ["하나", "둘"]) {
      rules.push(await client.automationCreate({ spec: {
        name, target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "continue", submit: true, stop_phrase: null, max_fires: null, pause_on_user_input: true,
      } }));
    }
    client.seedAutomationRules(rules);
  });
  await page.locator(".automation-button").press("Enter");
  await expect(page.locator("#automation-title")).toBeFocused();
}

test("자동 입력: 제목에서 Tab이 머리말 단추와 폼 단추를 지나친다", async ({ page }) => {
  await openPage(page);
  await page.keyboard.press("Tab");
  await expect(page.locator(".automation-stop-all")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.locator(".automation-return")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(page.getByRole("button", { name: "AI 자동 입력 설정하기" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(page.locator(".automation-return")).toBeFocused();
});

test("자동 입력: 목록에서 Tab이 규칙 단추를 하나씩 지나가고 멈춤 뒤 초점은 상태로 돌아온다", async ({ page }) => {
  await openPage(page);
  const card = page.locator(".automation-rule").first();
  await expect(card).toBeVisible();
  await page.locator(".automation-rules").focus();
  await page.keyboard.press("Tab");
  await expect(card.locator(".automation-rule-toggle")).toBeFocused();
  // 카드 머리글의 단추 구성은 규칙 종류와 다른 변경에 따라 바뀐다 — 멈춤까지 몇 번의 Tab 안에 닿고,
  // 그 사이에 Tab이 카드 밖으로 나가지 않는지만 본다.
  const run = card.locator(".automation-rule-run");
  for (let step = 2; step <= 6 && !(await run.evaluate(node => node === document.activeElement)); step++) {
    await page.keyboard.press("Tab");
    expect(await page.evaluate(() => document.activeElement?.closest(".automation-rule")?.className ?? ""), `Tab ${step} left the rule cards`)
      .toContain("automation-rule");
  }
  await expect(run).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(card.locator("[data-rule-status]")).toBeFocused();
});

test("규칙의 편집·복사·삭제를 Tab으로 이동하고 Escape로 삭제 확인만 취소한다", async ({ page }) => {
  await openPage(page);
  const cards = page.locator(".automation-rule");
  const card = cards.nth(1);
  const name = (await card.locator(".automation-rule-title").innerText()).trim();
  const action = (label: string) => card.getByRole("button", { name: label + " · " + name, exact: true });
  await card.locator(".automation-rule-toggle").press("Enter");
  for (const label of ["지금 보내기", "멈춤", "편집", "복사해서 만들기", "삭제"]) {
    await page.keyboard.press("Tab");
    await expect(action(label)).toBeFocused();
  }
  await page.keyboard.press("Enter");
  await expect(action("한 번 더 누르면 삭제")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(action("삭제")).toBeFocused();
  await expect(cards).toHaveCount(2);
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("Shift+Tab");
  await expect(action("편집")).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#automation-form-title")).toBeFocused();
  await expect(page.locator("#automation-name")).toHaveValue(name);
});
