import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AutomationRuleSnapshot } from "../../src/generated/AutomationRuleSnapshot";
import { prepare } from "../mission-ui/helpers";

// 좁은 분할 창(머리글 390px 이하)에서 CPU·RAM은 두 줄로 줄어든다(paneAgentBadge.css). 자동 입력 배지가 있으면
// 그 칸은 줄어들 수도 있다(automationBadge.css — 검토·⋯·×를 머리글 안에 남기려고). 두 규칙이 겹치면 칸이
// 13ch 아래로 눌려 "코어 · RAM 398"처럼 세·네 줄로 꺾인 글자 조각이 머리글에 걸렸다. 자동 입력 배지 옆에서는
// 칸을 통째로 비우고 오른쪽 정렬만 맡긴다 — 그 너비에서 어차피 "CPU…" 조각이 전부였다.

const TITLE = "멀티 자원 오케스트레이션 지원 범위와 격차";
/** 2×3 분할에서 pane 머리글의 내용 폭이 381~390px(두 규칙이 같이 쓰는 기준 390px 바로 아래)가 되는 창 폭 —
 *  비움 규칙의 기준이 두 줄 규칙보다 좁게 틀어지면(예: 380px) 그 사이 폭에서 조각이 돌아오므로 여기서 잡힌다. */
const NARROW = { width: 1205, height: 800 };
/** 소유자의 실제 배치(위아래 두 줄 × 가로 셋) — 머리글 내용 폭이 390px보다 넓다. */
const OWNER = { width: 1280, height: 800 };

async function splitKeys(page: Page): Promise<{ right: string; down: string; up: string }> {
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  return {
    right: darwin ? "Meta+d" : "Control+Shift+d",
    down: darwin ? "Meta+Shift+d" : "Control+Shift+e",
    up: darwin ? "Meta+ArrowUp" : "Control+Shift+ArrowUp",
  };
}

async function sixPanes(page: Page): Promise<void> {
  const keys = await splitKeys(page);
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press(keys.down);
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await page.keyboard.press(keys.right);
  await page.keyboard.press(keys.right);
  await expect(page.locator(".terminal-pane")).toHaveCount(4);
  await page.keyboard.press(keys.up);
  await page.keyboard.press(keys.right);
  await page.keyboard.press(keys.right);
  await expect(page.locator(".terminal-pane")).toHaveCount(6);
}

/** 모든 pane에서 Claude Code가 돈다(모델이 붙은 배지) — 두 줄 규칙은 에이전트 배지가 있는 머리글에만 적용된다. */
async function claudeInEveryPane(page: Page): Promise<Array<{ sessionId: string }>> {
  // 터미널 여섯 개가 뜨는 데는 부하가 높으면 5초가 넘는다(부하 20~28에서 3~5개까지만 떴다) — 배치 시험이 그 때문에 붉어지지 않게 기다린다.
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(6, { timeout: 20_000 });
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    Object.values(m.useWorkbenchStore.getState().panes).forEach((pane, i) => {
      window.__mockDaemon.client.reportAgent(pane.workloadId, {
        agent: "claude", pid: 4242 + i, detected_at_ms: 1, session_status: "idle",
        session_id: "0123456789abcdef" + i, model: "glm-5.4[1m]", model_source: "transcript",
      });
    });
  })`);
  await expect(page.locator(".pane-agent-badge")).toHaveCount(6);
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    for (const id of Object.keys(panes)) {
      panes[id] = { ...panes[id], title: ${JSON.stringify(TITLE)}, cwd: "/Users/sh2orc/project/iyagi-term",
        usage: { cpuCores: 3.6, residentBytes: 720 * 1024 ** 2 } };
    }
    m.useWorkbenchStore.setState({ panes });
  })`);
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((pane) => ({ sessionId: pane.sessionId })))`);
}

/** 모든 pane을 겨누는 FULL ACCESS AI 작성 규칙 하나 — 두 pane은 지금 쓰는 중("AI 작성 중 ↵"까지 붙어 머리글이 가장 좁다). */
async function ruleOnEveryPane(page: Page, panes: Array<{ sessionId: string }>): Promise<void> {
  await page.evaluate(async (panes) => {
    const { useAutomationStore } = await import("/src/features/automation/automationStore.ts");
    const targets: AutomationRuleSnapshot["targets"] = panes.map((pane, index) => ({
      session_id: pane.sessionId, fires: 12 + index, phase: "watching",
      ...(index < 2 ? { reason_code: "ai-writing", in_flight: true } : {}),
    }));
    const rule: AutomationRuleSnapshot = {
      rule_id: "r-1", rule_revision: "7", status: "active", ended_reason: null, created_at_ms: 1, updated_at_ms: 1,
      spec: {
        name: "", target: { kind: "sessions", session_ids: panes.map((pane) => pane.sessionId) }, agents: [],
        trigger: { kind: "idle", quiet_ms: 10_000 }, text: "", submit: true, full_access: true, pause_on_user_input: true,
        writer: { goal: "개선", continuous: true },
      },
      targets,
    };
    // 화면이 2초마다 다시 읽으므로 조회 자체를 바꿔 둔다.
    Object.assign(window.__mockDaemon!.client, { automationList: async () => ({ rules: [rule], history: [] }) });
    useAutomationStore.setState({ rules: [rule] });
  }, panes);
  await expect(page.locator(".pane-automation", { hasText: "AI 작성 중" })).toHaveCount(2);
  await expect(page.locator(".pane-automation")).toHaveCount(6);
}

/** 머리글 내용 폭(좌우 여백 제외) — container query가 재는 값. */
function contentWidth(header: Locator): Promise<number> {
  return header.evaluate((el) => {
    const style = getComputedStyle(el);
    return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  });
}

/** CPU·RAM 칸에 지금 그려진 글 — "hidden" 비움 · "whole" 두 줄 안에 전부 · "clipped" 칸이나 머리글에 잘린 조각. */
function usageState(header: Locator): Promise<"hidden" | "whole" | "clipped"> {
  return header.locator(".pane-usage").evaluate((el) => {
    if (getComputedStyle(el).visibility === "hidden") return "hidden";
    const headerBox = el.closest(".pane-header")!.getBoundingClientRect();
    const box = el.getBoundingClientRect();
    const range = document.createRange();
    range.selectNodeContents(el);
    const glyphs = [...range.getClientRects()].filter((rect) => rect.width > 0.5);
    if (!glyphs.length) return "hidden";
    const lines = new Set(glyphs.map((rect) => Math.round(rect.top / 4))).size;
    // 줄이 맞으려면 모든 글자가 머리글(overflow: hidden) 안에 있고, 칸을 가로로 넘지 않고, 두 줄을 넘지 않아야 한다.
    // 글자 상자는 줄 상자보다 1~2px 크다(11px 글꼴·12px 줄 높이) — 세로는 머리글에서만 자른다.
    const insideHeader = glyphs.every((rect) => rect.top >= headerBox.top - 1 && rect.bottom <= headerBox.bottom + 1);
    const insideCell = glyphs.every((rect) => rect.left >= box.left - 0.5 && rect.right <= box.right + 0.5);
    return insideHeader && insideCell && lines <= 2 && el.scrollWidth <= el.clientWidth + 1 ? "whole" : "clipped";
  });
}

/** 머리글이 가로로 넘치지 않고 ⋯·×가 머리글 안에 있으며, ×가 오른쪽 끝에 붙는다. */
async function expectIntact(header: Locator, label: string): Promise<void> {
  expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth), `${label}: 머리글 가로 넘침`).toBeLessThanOrEqual(1);
  const box = (await header.boundingBox())!;
  for (const selector of [".pane-menu", ".pane-close"]) {
    const part = (await header.locator(selector).boundingBox())!;
    expect(part.x, `${label}: ${selector} 왼쪽`).toBeGreaterThanOrEqual(box.x - 0.5);
    expect(part.x + part.width, `${label}: ${selector} 오른쪽`).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
  const close = (await header.locator(".pane-close").boundingBox())!;
  expect(box.x + box.width - (close.x + close.width), `${label}: 닫기 단추 오른쪽 여백`).toBeLessThanOrEqual(8);
}

test("머리글이 390px 이하인 여섯 분할 창: 자동 입력 배지 옆의 CPU·RAM 칸은 꺾인 조각으로 남지 않는다", async ({ page }, testInfo) => {
  await page.setViewportSize(NARROW);
  await prepare(page);
  await sixPanes(page);
  await ruleOnEveryPane(page, await claudeInEveryPane(page));

  const headers = page.locator(".terminal-pane .pane-header");
  await expect(headers).toHaveCount(6);
  for (const [index, header] of (await headers.all()).entries()) {
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeGreaterThan(380);
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeLessThanOrEqual(390);
    // 눌려 여러 줄로 꺾인 글자 조각이 아니다.
    expect(await usageState(header), `${index}번 CPU·RAM 칸`).not.toBe("clipped");
    // 비워도 ⋯·×는 머리글 오른쪽 끝에 붙고 제목은 읽을 폭을 가진다.
    await expectIntact(header, `${index}번`);
    const { titleWidth, titleTruncated, cellWidth } = await header.evaluate((el) => {
      const title = el.querySelector<HTMLElement>(".pane-title")!;
      return { titleWidth: title.getBoundingClientRect().width, titleTruncated: title.scrollWidth > title.clientWidth + 1,
        cellWidth: el.querySelector(".pane-usage")!.getBoundingClientRect().width };
    });
    expect(titleWidth, `${index}번 제목 폭`).toBeGreaterThanOrEqual(60);
    // 제목이 잘려 있을 만큼 좁은데 빈 칸이 폭을 차지하지 않는다.
    expect(titleTruncated, `${index}번 제목이 잘려 있는가`).toBe(true);
    expect(cellWidth, `${index}번 빈 칸 폭`).toBe(0);
  }
  await page.screenshot({ path: testInfo.outputPath("pane-usage-automation-narrow.png") });
});

test("자동 입력 배지가 없는 좁은 분할 창에서는 CPU·RAM이 두 줄로 그대로 보인다", async ({ page }) => {
  await page.setViewportSize(NARROW);
  await prepare(page);
  await sixPanes(page);
  await claudeInEveryPane(page);
  await expect(page.locator(".pane-automation")).toHaveCount(0);

  const headers = page.locator(".terminal-pane .pane-header");
  await expect(headers).toHaveCount(6);
  for (const [index, header] of (await headers.all()).entries()) {
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeGreaterThan(380);
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeLessThanOrEqual(390);
    expect(await usageState(header), `${index}번 CPU·RAM 칸`).toBe("whole");
    await expect(header.locator(".pane-usage")).toContainText("CPU");
    await expectIntact(header, `${index}번`);
  }
});

test("소유자의 배치(1280×800, 2×3)에서는 자동 입력 배지 옆의 CPU·RAM 칸이 그대로 보인다", async ({ page }) => {
  await page.setViewportSize(OWNER);
  await prepare(page);
  await sixPanes(page);
  await ruleOnEveryPane(page, await claudeInEveryPane(page));

  const headers = page.locator(".terminal-pane .pane-header");
  await expect(headers).toHaveCount(6);
  for (const [index, header] of (await headers.all()).entries()) {
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeGreaterThan(390);
    await expect(header.locator(".pane-usage"), `${index}번 CPU·RAM 칸`).toBeVisible();
    await expect(header.locator(".pane-usage"), `${index}번 CPU·RAM 칸`).toContainText("CPU");
    await expectIntact(header, `${index}번`);
  }
});

/** 모든 pane의 Claude가 5시간 한도에 막혀 있다 — "⏳ 4시간 12분 · 다른 AI로 이어서" 배지가 붙는다. */
async function limitInEveryPane(page: Page): Promise<void> {
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const now = Date.now();
    Object.values(m.useWorkbenchStore.getState().panes).forEach((pane, i) => {
      window.__mockDaemon.client.reportAgent(pane.workloadId, {
        agent: "claude", pid: 4242 + i, detected_at_ms: 1, session_status: "idle",
        session_id: "0123456789abcdef" + i, model: "glm-5.4[1m]", model_source: "transcript",
        usage_limits: { observed_at_unix_ms: now, five_hour: { used_percent: 100, resets_at_unix_ms: now + 252 * 60_000 } },
      });
    });
  })`);
  await expect(page.locator(".pane-usage-limit")).toHaveCount(6);
}

// 한도 배지는 CPU·RAM과 나란히 서려면 머리글이 570px쯤 필요하다. 그보다 좁으면 ⋯·×가 머리글 밖으로 밀려 잘렸다
// (1280px 창의 2×3에서 55px). 680px 이하에서는 CPU·RAM 칸을 비운다(paneAgentBadge.css).
for (const size of [OWNER, { width: 1440, height: 800 }, { width: 1728, height: 800 }]) {
  test(`사용량 한도 배지가 붙은 여섯 분할 창(${size.width}px)에서 ⋯·×가 머리글 안에 남고 배지는 잘리지 않는다`, async ({ page }) => {
    await page.setViewportSize(size);
    await prepare(page);
    await sixPanes(page);
    await claudeInEveryPane(page);
    await limitInEveryPane(page);

    for (const [index, header] of (await page.locator(".terminal-pane .pane-header").all()).entries()) {
      expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeLessThanOrEqual(680);
      await expectIntact(header, `${index}번`);
      const badge = header.locator(".pane-usage-limit");
      await expect(badge, `${index}번 한도 배지`).toContainText("다른 AI로 이어서");
      expect(await badge.evaluate((el) => el.scrollWidth - el.clientWidth), `${index}번 한도 배지 잘림`).toBeLessThanOrEqual(1);
      expect(await usageState(header), `${index}번 CPU·RAM 칸`).toBe("hidden");
    }
  });
}

test("머리글이 350px보다 좁으면 사용량 한도 배지가 말줄임으로 줄어 ⋯·×를 밀어내지 않는다", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await prepare(page);
  await sixPanes(page);
  await claudeInEveryPane(page);
  await limitInEveryPane(page);

  for (const [index, header] of (await page.locator(".terminal-pane .pane-header").all()).entries()) {
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeLessThan(340);
    await expectIntact(header, `${index}번`);
    // 남은 시간이 보일 만큼은 남는다.
    expect((await header.locator(".pane-usage-limit").boundingBox())!.width, `${index}번 한도 배지 폭`).toBeGreaterThanOrEqual(100);
  }
});

test("넓은 분할 창에서는 사용량 한도 배지 옆의 CPU·RAM 칸이 그대로 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 2200, height: 800 });
  await prepare(page);
  await sixPanes(page);
  await claudeInEveryPane(page);
  await limitInEveryPane(page);

  for (const [index, header] of (await page.locator(".terminal-pane .pane-header").all()).entries()) {
    expect(await contentWidth(header), `${index}번 머리글 내용 폭`).toBeGreaterThan(680);
    await expect(header.locator(".pane-usage"), `${index}번 CPU·RAM 칸`).toContainText("CPU");
    expect(await usageState(header), `${index}번 CPU·RAM 칸`).toBe("whole");
    await expectIntact(header, `${index}번`);
    const badge = header.locator(".pane-usage-limit");
    expect(await badge.evaluate((el) => el.scrollWidth - el.clientWidth), `${index}번 한도 배지 잘림`).toBeLessThanOrEqual(1);
  }
});
