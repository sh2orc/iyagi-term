import { expect, test, type Locator, type Page } from "@playwright/test";
import type { AutomationRuleSnapshot } from "../../src/generated/AutomationRuleSnapshot";
import { prepare } from "../mission-ui/helpers";

// pane 머리글의 로컬 호스트 칩("이 컴퓨터")은 제목과 같이 줄어들어, 제목이 길면 "이 컴…", "이…", "…"로 잘렸다 —
// 1280×800의 2×3 분할(소유자의 배치)에서는 여섯 머리글 모두. 칩은 통째로 보이거나 보이지 않아야 한다: 로컬 pane은
// 칩이 없어도 구분되므로(원격 pane만 칩으로 표시한다) 좁은 머리글(520px 이하, paneHostBadge.css)에서는 숨기고,
// 그보다 넓으면 줄어들지 않는다. 원격 pane의 칩은 그대로 남는다.

const TITLE = "멀티 자원 오케스트레이션 지원 범위와 격차";
/** 규칙의 기준(머리글 내용 폭 520px) 바로 아래·바로 위가 되는, pane 두 개를 나란히 둔 창 폭. */
const TWO_PANES = { below: { width: 1040, height: 800 }, above: { width: 1100, height: 800 } };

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

async function twoPanes(page: Page): Promise<void> {
  await page.locator(".xterm-helper-textarea").first().focus();
  await page.keyboard.press((await splitKeys(page)).right);
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
}

/** 긴 작업 제목·작업 폴더·사용량 — 칩이 제목과 자리를 다투는 평소의 머리글. */
async function longTitleInEveryPane(page: Page): Promise<Array<{ sessionId: string }>> {
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(await page.locator(".terminal-pane").count());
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

/** 모든 pane에서 Claude Code가 돈다(모델이 붙은 배지) — 소유자의 여섯 pane과 같은 머리글. 원격 pane의 작업은 그 호스트의 데몬이 안다. */
async function claudeInEveryPane(page: Page): Promise<void> {
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    Object.values(m.useWorkbenchStore.getState().panes).forEach((pane, i) => {
      const daemon = pane.hostId && pane.hostId !== "local" ? window.__mockHosts.client(pane.hostId) : window.__mockDaemon.client;
      daemon.reportAgent(pane.workloadId, {
        agent: "claude", pid: 4242 + i, detected_at_ms: 1, session_status: "idle",
        session_id: "0123456789abcdef" + i, model: "glm-5.4[1m]", model_source: "transcript",
      });
    });
  })`);
  await expect(page.locator(".pane-agent-badge")).toHaveCount(await page.locator(".terminal-pane").count());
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
  await expect(page.locator(".pane-automation")).toHaveCount(await page.locator(".terminal-pane").count());
}

/** 머리글 내용 폭(좌우 여백 제외) — container query가 재는 값. */
function contentWidth(header: Locator): Promise<number> {
  return header.evaluate((el) => {
    const style = getComputedStyle(el);
    return el.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight);
  });
}

/** 호스트 칩에 지금 그려진 글 — "hidden" 숨김 · "whole" 통째로 · "clipped" 잘린 조각. */
function chipState(pane: Locator): Promise<"hidden" | "whole" | "clipped"> {
  return pane.locator(".pane-header > .host-badge").evaluate((el) => {
    const label = el.firstElementChild as HTMLElement | null;
    if (getComputedStyle(el).display === "none" || !label || label.getBoundingClientRect().width < 0.5) return "hidden";
    return el.scrollWidth <= el.clientWidth + 1 && label.scrollWidth <= label.clientWidth + 1 ? "whole" : "clipped";
  });
}

/** 머리글이 가로로 넘치지 않고 ⋯·×가 머리글 안에서 눌린다. */
async function expectIntact(pane: Locator, label: string): Promise<void> {
  const header = pane.locator(".pane-header");
  expect(await header.evaluate((el) => el.scrollWidth - el.clientWidth), `${label}: 머리글 가로 넘침`).toBeLessThanOrEqual(1);
  const box = (await header.boundingBox())!;
  for (const selector of [".pane-menu", ".pane-close"]) {
    const part = (await header.locator(selector).boundingBox())!;
    expect(part.x, `${label}: ${selector} 왼쪽`).toBeGreaterThanOrEqual(box.x - 0.5);
    expect(part.x + part.width, `${label}: ${selector} 오른쪽`).toBeLessThanOrEqual(box.x + box.width + 0.5);
  }
}

test("소유자의 배치(1280×800, 2×3)에서 로컬 호스트 칩은 잘린 조각으로 남지 않고 제목에 자리를 내준다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  await sixPanes(page);
  const panes = page.locator(".terminal-pane");
  const sessions = await longTitleInEveryPane(page);
  await claudeInEveryPane(page);
  await ruleOnEveryPane(page, sessions);

  await expect(panes).toHaveCount(6);
  for (const [index, pane] of (await panes.all()).entries()) {
    expect(await contentWidth(pane.locator(".pane-header")), `${index}번 머리글 내용 폭`).toBeLessThanOrEqual(520);
    // 좁은 머리글에서는 칩이 아예 없다 — "이" 하나만 남거나 말줄임표로 끝나지 않는다.
    expect(await chipState(pane), `${index}번 로컬 호스트 칩`).toBe("hidden");
    // 그만큼 제목이 읽힌다(칩이 "이" 조각으로 있을 때는 130px 남짓이었다).
    expect((await pane.locator(".pane-title").boundingBox())!.width, `${index}번 제목 폭`).toBeGreaterThanOrEqual(120);
    await expectIntact(pane, `${index}번`);
  }
});

for (const [side, viewport] of Object.entries(TWO_PANES)) {
  test(`pane 두 개(${viewport.width}px): 기준보다 ${side === "below" ? "좁으면 숨고" : "넓으면 긴 제목에도 통째로 보인다"}`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await prepare(page);
    await twoPanes(page);
    await longTitleInEveryPane(page);

    const panes = page.locator(".terminal-pane");
    await expect(panes).toHaveCount(2);
    for (const [index, pane] of (await panes.all()).entries()) {
      const width = await contentWidth(pane.locator(".pane-header"));
      if (side === "below") {
        expect(width, `${index}번 머리글 내용 폭`).toBeLessThanOrEqual(520);
        expect(width, `${index}번 머리글 내용 폭`).toBeGreaterThan(490);
        expect(await chipState(pane), `${index}번 로컬 호스트 칩`).toBe("hidden");
      } else {
        expect(width, `${index}번 머리글 내용 폭`).toBeGreaterThan(520);
        expect(await chipState(pane), `${index}번 로컬 호스트 칩`).toBe("whole");
        await expect(pane.locator(".pane-header > .host-badge")).toHaveText("이 컴퓨터");
      }
      expect((await pane.locator(".pane-title").boundingBox())!.width, `${index}번 제목 폭`).toBeGreaterThanOrEqual(60);
      await expectIntact(pane, `${index}번`);
    }
  });
}

test("좁은 머리글에서 사라지는 것은 로컬 칩뿐이다 — 원격 pane의 호스트 칩은 그대로 보인다", async ({ page }) => {
  await page.setViewportSize({ width: 1000, height: 800 });
  await prepare(page);
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  // 미리보기의 원격 호스트 하나(host-a · "Host A")에서 터미널을 연다 — 같은 탭에 로컬 pane 옆으로 붙는다.
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  await longTitleInEveryPane(page);
  await claudeInEveryPane(page);

  const local = page.locator(".terminal-pane:not([data-file-drop-disabled])");
  const remote = page.locator(".terminal-pane[data-file-drop-disabled]");
  await expect(local).toHaveCount(1);
  await expect(remote).toHaveCount(1);
  expect(await contentWidth(local.locator(".pane-header"))).toBeLessThanOrEqual(520);
  expect(await contentWidth(remote.locator(".pane-header"))).toBeLessThanOrEqual(520);
  expect(await chipState(local), "로컬 칩").toBe("hidden");
  expect(await chipState(remote), "원격 칩").not.toBe("hidden");
  await expect(remote.locator(".pane-header > .host-badge")).toHaveText("Host A");

  // 원격 pane을 나눠 더 좁아져도(머리글 320px 남짓) 원격 칩은 남고 로컬 칩은 없다.
  await remote.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press((await splitKeys(page)).right);
  await expect(remote).toHaveCount(2);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(3);
  await expect(local).toHaveCount(1);
  for (const [index, pane] of (await remote.all()).entries()) {
    expect(await contentWidth(pane.locator(".pane-header")), `원격 ${index}번 머리글 내용 폭`).toBeLessThanOrEqual(520);
    expect(await chipState(pane), `원격 ${index}번 칩`).not.toBe("hidden");
    await expect(pane.locator(".pane-header > .host-badge")).toHaveText("Host A");
    await expectIntact(pane, `원격 ${index}번`);
  }
  expect(await chipState(local), "로컬 칩").toBe("hidden");
  await expectIntact(local, "로컬");
});
