import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

// Claude 여러 개를 나란히 둔 분할(실사용 배치: 위아래 2줄 × 가로 3개, 1280×800에서 pane 폭 약 420px)에서
// 에이전트 배지(이름·세션·모델, 최대 340px)가 줄지 않아 제목이 0으로 줄고 ⋯·× 단추가 머리글 밖으로
// 밀려났다. 배지가 먼저 줄어 제목과 단추에 자리를 내줘야 한다.

const TITLE = "✳ 남은 작업 문서 이어서 진행하기";

async function splitKeys(page: Page): Promise<{ right: string; down: string; up: string }> {
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  return {
    right: darwin ? "Meta+d" : "Control+Shift+d",
    down: darwin ? "Meta+Shift+d" : "Control+Shift+e",
    up: darwin ? "Meta+ArrowUp" : "Control+Shift+ArrowUp",
  };
}

/** 위아래 두 줄, 줄마다 가로로 셋 — 소유자의 실제 작업 공간과 같은 모양. */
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

/** 모든 pane에 Claude Code가 돈다(데몬 감시 보고 흉내) — 세션·모델·effort까지 붙은 배지, 긴 작업 제목. */
async function claudeInEveryPane(page: Page): Promise<void> {
  // 셸 작업이 데몬에 등록된 뒤에 보고한다(먼저 보내면 "알 수 없는 작업"으로 거절된다).
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(await page.locator(".terminal-pane").count());
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    Object.values(m.useWorkbenchStore.getState().panes).forEach((pane, i) => {
      window.__mockDaemon.client.reportAgent(pane.workloadId, {
        agent: "claude", pid: 4242 + i, detected_at_ms: 1, session_status: "idle",
        session_id: "0123456789abcdef" + i, model: "Opus 5.5 (1M context)", effort: "xhigh", model_source: "transcript",
      });
    });
  })`);
  await expect.poll(() => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).filter((pane) => pane.agent?.agent === "claude").length)`)).toBe(await page.locator(".terminal-pane").count());
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    for (const id of Object.keys(panes)) {
      panes[id] = { ...panes[id], title: ${JSON.stringify(TITLE)}, cwd: "/home/project/iyagi-term", usage: { cpuCores: 3.6, residentBytes: 720 * 1024 ** 2 } };
    }
    m.useWorkbenchStore.setState({ panes });
  })`);
  await expect(page.locator(".pane-agent-badge")).toHaveCount(await page.locator(".terminal-pane").count());
}

test("나란히 둔 Claude pane 여섯(1280×800): 배지가 먼저 줄어 제목·사용량·⋯·×가 머리글 안에 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await sixPanes(page);
  await claudeInEveryPane(page);

  const headers = await page.locator(".terminal-pane .pane-header").all();
  expect(headers).toHaveLength(6);
  for (const header of headers) {
    const box = (await header.boundingBox())!;
    for (const selector of [".pane-usage", ".pane-menu", ".pane-close"]) {
      const part = (await header.locator(selector).boundingBox())!;
      expect(part.x + part.width, selector).toBeLessThanOrEqual(box.x + box.width + 0.5);
    }
    // 제목이 0으로 사라지지 않는다(한글 다섯 자 남짓 이상).
    expect((await header.locator(".pane-title").boundingBox())!.width).toBeGreaterThanOrEqual(60);
    // 배지는 아이콘이 들어갈 폭은 남긴다(자세한 내용은 툴팁에 있다).
    expect((await header.locator(".pane-agent-badge").boundingBox())!.width).toBeGreaterThanOrEqual(26);
  }
});

test("650px 좌우 분할에서도 사용량과 제목이 보이고 메뉴와 닫기를 누를 수 있다", async ({ page }) => {
  await page.setViewportSize({ width: 650, height: 650 });
  await prepare(page);
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press((await splitKeys(page)).right);
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await claudeInEveryPane(page);

  for (const header of await page.locator(".terminal-pane .pane-header").all()) {
    expect(await header.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
    await expect(header.locator(".pane-title-text")).toBeVisible();
    const usage = header.locator(".pane-usage");
    await expect(usage).toBeInViewport({ ratio: 0.99 });
    expect(await usage.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1)).toBe(true);
    await header.locator(".pane-menu").click();
    await expect(header.locator(".pane-menu")).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await header.locator(".pane-close").click();
    const dialog = page.locator('[data-kind="close-panes"]');
    await expect(dialog).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  }
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
});

test("넉넉한 pane(1280×800 한 개): 배지와 제목은 줄지 않고 다 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  await claudeInEveryPane(page);
  const header = page.locator(".terminal-pane .pane-header");
  const clipped = (selector: string) => header.locator(selector).evaluate((el) => el.scrollWidth > el.clientWidth);
  expect(await clipped(".pane-agent-badge")).toBe(false);
  expect(await clipped(".pane-title-text")).toBe(false);
  await expect(header.locator(".pane-agent-badge")).toContainText("Opus 5.5");
});
