import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import type { AutomationRule } from "../../src/generated/AutomationRule";
import { prepare } from "../mission-ui/helpers";

const detail = "Service unavailable " + "temporary-network-error-".repeat(6) + "request-42";

async function setup(page: Page) {
  await prepare(page);
  await page.evaluate(detail => {
    const rules = ["검토", "배포", "점검"].map((name, i) => ({
      rule_id: String(i), status: i === 2 ? "ended" : "active", ended_reason: i === 2 ? "max-fires" : null,
      created_at_ms: i, updated_at_ms: i,
      spec: { name, target: { kind: "all" }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 2, pause_on_user_input: true },
      targets: [{ session_id: "same-session", phase: i === 2 ? "done" : "watching", fires: 0, reason_code: "ai-error", detail }],
    }));
    const actions: string[] = [];
    Object.assign(window, { recoveryActions: actions });
    Object.assign(window.__mockDaemon!.client, {
      automationList: async () => structuredClone({ rules, history: [] }),
      automationUpdate: async ({rule_id, action}: {rule_id: string; action: string}) => {
        const rule = rules[Number(rule_id)];
        actions.push(rule_id + "/" + action);
        if (action === "pause" && rule_id === "1" && actions.filter(item => item === "1/pause").length === 1) {
          throw new Error("connection lost");
        }
        if (action === "pause" || action === "resume") rule.status = action === "pause" ? "paused" : "active";
        if (action === "retry_target") Object.assign(rule.targets[0], { reason_code: "ai-writing", detail: null, in_flight: true });
        return structuredClone(rule);
      },
    });
  }, detail);
  await page.locator(".automation-button").click();
  await expect(page.locator(".automation-rule")).toHaveCount(3);
}

test("실패와 종료 상태, 도구 배지의 명암비를 두 테마에서 유지한다", async ({ page }) => {
  await setup(page);
  await page.getByRole("button", { name: "멈춤 · 배포", exact: true }).press("Enter");
  await expect(page.getByRole("button", { name: "멈춤 확인 · 배포" })).toBeVisible();
  await page.locator(".automation-rule").nth(2).locator(".automation-rule-toggle").press("Enter");
  await page.locator(".automation-status").nth(1).focus();
  for (const theme of ["light", "dark"]) {
    await page.evaluate(theme => document.documentElement.dataset.theme = theme, theme);
    const measure = (selectors: string[]) => page.evaluate(selectors => {
      function luminance(color: number[]) {
        const [r,g,b] = color.map(c => c / 255 <= 0.04045 ? c / 3294.6 : ((c / 255 + 0.055) / 1.055) ** 2.4);
        return 0.2126*r + 0.7152*g + 0.0722*b;
      }
      const rgb = (color: string) => color.match(/[\d.]+/g)!.map(Number);
      const blend = (front: number[], back: number[], alpha: number) => front.map((c,i) => c*alpha + back[i]*(1-alpha));
      const contrast = (el: Element, property: "color" | "outlineColor" = "color") => {
        let ink = rgb(getComputedStyle(el)[property]).slice(0,3);
        let paper: number[] | undefined;
        let opacity = 1;
        for (let node: Element | null = el; node; node = node.parentElement) {
          const style = getComputedStyle(node);
          const bg = rgb(style.backgroundColor);
          if (bg[3] !== 0) {
            ink = blend(ink, bg, opacity);
            paper = paper ? blend(paper, bg, opacity) : bg.slice(0,3);
            opacity = 1;
          }
          opacity *= Number(style.opacity);
        }
        const a = luminance(ink), b = luminance(paper!);
        return (Math.max(a,b)+0.05)/(Math.min(a,b)+0.05);
      };
      return selectors.map(selector => {
        const el = [...document.querySelectorAll(selector)].find(candidate => candidate.getClientRects().length > 0);
        if (!el) throw new Error("Not visible: " + selector);
        return { selector, text: contrast(el), focus: contrast(el, "outlineColor"), outline: getComputedStyle(el).outlineStyle };
      });
    }, selectors);
    const [status, ...labels] = await measure([".automation-status:focus", ".automation-phase.attention",
      ".automation-target-detail", ".automation-error", ".automation-pause-issues button",
      ".automation-failure-detail summary", ".automation-status.status-active", ".automation-status.status-ended",
      ".automation-rule-ended", ".status-ended .automation-rule-meta"]);
    expect(status.outline).not.toBe("none");
    expect(status.focus).toBeGreaterThanOrEqual(3);
    await page.locator(".automation-return").press("Enter");
    await expect(page.locator(".automation-button.attention")).toHaveAccessibleDescription("규칙 2개 실행 중 · 멈춤 미확인 1개 · AI 오류 2건");
    await expect(page.locator(".automation-global-badge.state-unconfirmed")).toHaveText("미확인 1 · 오류 2");
    const badge = await measure([".automation-global-badge.state-unconfirmed"]);
    for (const { selector, text } of [...labels, ...badge]) {
      expect(text, theme + " " + selector).toBeGreaterThanOrEqual(4.5);
    }
    await page.locator(".automation-button").press("Enter");
    await page.locator(".automation-rule").nth(2).locator(".automation-rule-toggle").press("Enter");
    await page.getByRole("button", { name: "멈춤 확인 · 배포" }).press("Enter");
    await expect(page.locator(".automation-status").nth(1)).toBeFocused();
  }
});

test("멈춤 미확인 규칙을 검색 밖에서도 찾아 상태를 확인한 뒤 그 규칙만 멈춘다", async ({ page }) => {
  await page.setViewportSize({ width: 640, height: 480 });
  await setup(page);
  const search = page.locator(".automation-side input[type=search]");
  await search.fill("검토");
  await page.getByRole("button", { name: "모두 멈춤 (2)" }).press("Enter");
  const jump = page.getByRole("button", { name: "멈춤 확인 · 배포" });
  await expect(jump).toBeVisible();
  await expect(search).toBeFocused();
  await page.locator(".automation-return").press("Enter");
  const open = page.locator(".automation-button");
  await expect(open).toHaveAccessibleDescription("규칙 1개 실행 중 · 규칙 1개 멈춤 · 멈춤 미확인 1개 · AI 오류 2건");
  await open.press("Enter");
  await search.fill("검토");
  await jump.press("Enter");
  const card = page.locator(".automation-rule").nth(1);
  const status = card.locator(".automation-status");
  await expect(status).toBeFocused();
  await expect(status).toBeInViewport({ ratio: 1 });
  await expect(status).toHaveAccessibleDescription(/connection lost/);
  const actions = () => page.evaluate(() => (window as unknown as { recoveryActions: string[] }).recoveryActions);
  await page.keyboard.press("Enter");
  expect(await actions()).toEqual(["0/pause", "1/pause"]);
  await card.getByRole("button", { name: "멈춤 · 배포", exact: true }).press("Enter");
  await expect(status).toHaveText("멈춤");
  await expect(status).toBeFocused();
  await expect(jump).toHaveCount(0);
  await expect(card).not.toContainText("잠시 뒤 다시 합니다");
  await expect(card.getByRole("button", { name: /다시 시도/ })).toHaveCount(0);
  await page.keyboard.press("Enter");
  expect(await actions()).toEqual(["0/pause", "1/pause", "1/pause"]);
  await card.getByRole("button", { name: "재개 · 배포" }).press("Enter");
  await expect(status).toHaveText("실행 중");
  await expect(status).toBeFocused();
});

test("같은 터미널의 실패 원인을 키보드로 펼쳐 보고 규칙별로 재시도한다", async ({ page, browserName }) => {
  await page.setViewportSize({ width: 901, height: 560 });
  await setup(page);
  const card = page.locator(".automation-rule").nth(1);
  const disclosure = card.locator(".automation-failure-detail");
  await card.locator(".automation-rule-toggle").press("Enter");
  if (browserName === "chromium") {
    // 처음부터 접혀 있는 details 본문은 Chromium의 실제 설명 계산에서 빠질 수 있다.
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    await session.detach();
    const button = nodes.find(node => node.role?.value === "button"
      && node.name?.value.startsWith("이 터미널만 다시 시도 · 배포 · "));
    expect(button?.description?.value).toContain(detail);
  }
  await disclosure.locator("summary").press("Enter");
  await expect(disclosure.locator("p")).toHaveText(detail);
  await expect(disclosure.locator("p")).toBeVisible();
  expect(await disclosure.locator("p").evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  await disclosure.locator("summary").press("Enter");
  const retry = page.getByRole("button", { name: /^이 터미널만 다시 시도 · 배포 · / });
  await expect(retry).toHaveAccessibleDescription(/AI를 부르지 못해 .*request-42/);
  await retry.press("Enter");
  await expect(card.locator(".automation-phase")).toBeFocused();
  await expect(card.locator(".automation-phase")).toHaveAccessibleName(/배포 .* AI가 다음 지시를 쓰는 중/);
  await expect(retry).toHaveCount(0);
  await expect(page.locator(".automation-rule").first().getByRole("button", { name: /다시 시도/ })).toBeEnabled();
  expect(await page.evaluate(() => (window as unknown as { recoveryActions: string[] }).recoveryActions)).toEqual(["1/retry_target"]);
});

test("부분 입력은 승인이나 재시도 대신 내용을 먼저 읽고 같은 검토 ID로만 복구한다", async ({ page, browserName }) => {
  await prepare(page);
  await page.evaluate(() => {
    const rule: AutomationRule = {
      rule_id: "partial", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: { name: "검토", target: { kind: "sessions", session_ids: ["terminal"] }, agents: [], trigger: { kind: "idle", quiet_ms: 300_000 },
        text: "", writer: { goal: "검토" }, protected: true, submit: true, max_fires: 2, pause_on_user_input: true },
      targets: [{ session_id: "terminal", phase: "paused", fires: 0, reason_code: "left-unsent",
        review_status: "partial", review_id: "original", pending_text: "테스트 결과를 알려 줘" }],
    };
    const actions: unknown[] = [];
    Object.assign(window, { recoveryActions: actions });
    const client = window.__mockDaemon!.client as MockDaemonClient;
    client.seedAutomationRules([rule]);
    const update = client.automationUpdate.bind(client);
    client.automationUpdate = async params => {
      actions.push(params);
      return update(params);
    };
  });
  await page.locator(".automation-button").click();
  const card = page.locator(".automation-rule");
  await expect(card.getByRole("button", { name: /^(승인|재개|이 터미널만 다시 시도)/ })).toHaveCount(0);
  const jump = page.getByRole("button", { name: "검토·복구 1건" });
  await jump.press("Enter");
  const text = card.getByRole("figure");
  await expect(text).toBeFocused();
  await expect(text).toHaveAccessibleDescription(/테스트 결과를 알려 줘 .*Enter/);
  await page.keyboard.press("Enter");
  await page.keyboard.press(browserName === "webkit" ? "Alt+Tab" : "Tab");
  const undo = card.getByRole("button", { name: /되돌리기 · 검토/ });
  await expect(undo).toBeFocused();
  await expect(undo).toHaveAccessibleDescription(/테스트 결과를 알려 줘.*Enter는 전송되지 않았습니다.*Ctrl-U를 한 번 보내 입력 줄을 지웁니다\./);
  await page.keyboard.press("Enter");
  await expect(card.locator(".automation-phase")).toBeFocused();
  await expect(jump).toHaveCount(0);
  await expect(undo).toHaveCount(0);
  expect(await page.evaluate(() => (window as unknown as { recoveryActions: unknown[] }).recoveryActions))
    .toEqual([{ rule_id: "partial", action: "undo", session_id: "terminal", review_id: "original" }]);
});
