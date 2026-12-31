import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 끝난 pane 오버레이의 "이어서 열기" 한 번 — 눌렀는데 아무것도 열리지 않는 무음 실패가 있던 경로다.
 * 성공하면 그 자리에서 대화를 다시 띄우고, 같은 대화가 다른 터미널에서 돌고 있으면 새로 띄우지 않고
 * 옮겨 가며 그 사실을 알린다(조용히 끝나지 않는다).
 */

const panePhases = (page: Page) =>
  page.evaluate(`import("/src/store/workbenchStore.ts").then((m) =>
    Object.values(m.useWorkbenchStore.getState().panes).map((p) => p.phase).join(","))`);

/** 알림과 재개 버튼이 겹친 넓이·높이 — 0이면 알림이 그 버튼을 덮지 않는다. */
const toastOverlap = (page: Page, leafId: string) =>
  page.evaluate((id) => {
    const pane = document.querySelector(`[data-leaf-id="${id}"]`);
    const button = [...(pane?.querySelectorAll(".pane-overlay-resume button") ?? [])]
      .find((candidate) => candidate.textContent?.trim() === "이어서 열기");
    const toast = document.querySelector(".toast");
    if (!button || !toast) return null;
    const a = toast.getBoundingClientRect();
    const b = button.getBoundingClientRect();
    return {
      w: Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left)),
      h: Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top)),
    };
  }, leafId);

/** 재개 버튼 중심에서 실제로 클릭을 받는 버튼의 글자 — 알림이 덮으면 알림 문구가 된다. */
const resumeClickTarget = (page: Page, leafId: string) =>
  page.evaluate((id) => {
    const pane = document.querySelector(`[data-leaf-id="${id}"]`);
    const button = [...(pane?.querySelectorAll(".pane-overlay-resume button") ?? [])]
      .find((candidate) => candidate.textContent?.trim() === "이어서 열기");
    if (!button) return null;
    const rect = button.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return hit?.closest("button")?.textContent?.trim() ?? null;
  }, leafId);

const resumeInfo = `{
  recordId: "rec-0", agent: "claude", agentSessionId: "0123456789abcde0",
  cwd: "/home", title: "대화 0", program: "/usr/bin/claude",
}`;

test("끝난 대화의 '이어서 열기'를 누르면 그 자리에서 대화를 다시 연다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();

  // 데몬 재시작 뒤처럼 이 pane의 대화가 끝나 이어서 열기를 기다린다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    for (const id of Object.keys(panes)) {
      panes[id] = { ...panes[id], phase: "exited", agent: null, resume: ${resumeInfo} };
    }
    m.useWorkbenchStore.setState({ panes });
  })`);

  const overlay = page.locator(".pane-overlay-resume");
  await expect(overlay).toHaveCount(1);
  await overlay.getByRole("button", { name: "이어서 열기", exact: true }).click();

  await expect.poll(() => panePhases(page), { timeout: 10_000 }).toBe("live");
  await expect(page.locator(".pane-overlay-resume")).toHaveCount(0);
});

test("같은 대화가 다른 터미널에서 실행 중이면 새로 띄우지 않고 옮겨 가며 알린다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect.poll(() => panePhases(page)).toBe("live,live");

  // 한쪽은 끝나 이어서 열기를 기다리고, 다른 쪽은 같은 대화를 실행 중이다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    const [ended, running] = Object.keys(panes);
    const resume = ${resumeInfo};
    panes[ended] = { ...panes[ended], phase: "exited", agent: null, resume };
    panes[running] = { ...panes[running], resume };
    m.useWorkbenchStore.setState({ panes });
  })`);

  const overlay = page.locator(".pane-overlay-resume");
  await expect(overlay).toHaveCount(1);
  await overlay.getByRole("button", { name: "이어서 열기", exact: true }).click();

  await expect(page.locator(".toast")).toContainText("이 대화는 이미 다른 터미널에서 실행 중입니다");
  // 새 실행 없이 끝난 pane에 버튼이 그대로 남는다.
  await expect.poll(() => panePhases(page)).toBe("exited,live");
  await expect(overlay).toHaveCount(1);
});

/** 두 pane을 나누고 둘 다 끝난 대화(각기 다른 대화)로 만든다. leaf id를 돌려준다. */
async function twoEndedPanes(page: Page): Promise<[string, string]> {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const darwin: boolean = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator(".terminal-pane")).toHaveCount(2);
  await expect.poll(() => panePhases(page)).toBe("live,live");
  return page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const panes = { ...m.useWorkbenchStore.getState().panes };
    const ids = Object.keys(panes);
    ids.forEach((id, i) => {
      panes[id] = { ...panes[id], phase: "exited", agent: null, resume: {
        recordId: "rec-" + i, agent: "claude", agentSessionId: "0123456789abcde" + i,
        cwd: "/home", title: "대화 " + i, program: "/usr/bin/claude",
      } };
    });
    m.useWorkbenchStore.setState({ panes });
    return ids;
  })`);
}

/** 첫째를 시작한 뒤 메모리를 부족 상태로 만들어, 느린 컴퓨터에서도 둘째가 줄에서 기다리게 한다. */
async function startFirstAndHoldSecond(page: Page, first: string, second: string) {
  const resume = (leafId: string) => page.locator(`[data-leaf-id="${leafId}"]`).getByRole("button", { name: "이어서 열기", exact: true });
  await resume(first).click();
  await expect.poll(() => panePhases(page), { timeout: 10_000 }).toBe("live,exited");
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as { nextHostSample(): object; emitResourceSnapshot(): void };
    const next = client.nextHostSample.bind(client);
    client.nextHostSample = () => ({ ...next(), pressure: "CRITICAL" });
    client.emitResourceSnapshot();
  });
  await expect.poll(() => page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.useWorkbenchStore.getState().host?.pressure)`)).toBe("CRITICAL");
  await resume(second).click();
  await expect(page.locator(`[data-leaf-id="${second}"] .pane-overlay-waiting`)).toBeVisible();
}

test("대기 중 자리가 바뀌어 버려지면 '이어서 열기'를 다시 누르라고 알린다", async ({ page }) => {
  const [first, second] = await twoEndedPanes(page);
  const pane = (leafId: string) => page.locator(`[data-leaf-id="${leafId}"]`);

  await startFirstAndHoldSecond(page, first, second);

  // 기다리는 사이 자동 복구가 이 자리를 새 view로 바꿨다 — 항목은 시작하지 않고 버려진다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => {
    const state = m.useWorkbenchStore.getState();
    const leafId = ${JSON.stringify(second)};
    m.useWorkbenchStore.setState({ panes: { ...state.panes, [leafId]: { ...state.panes[leafId], viewId: "view-changed" } } });
  })`);

  await expect(page.locator(".toast")).toContainText("창 상태가 바뀌어 이어서 열지 못했습니다");
  // 알림이 떠 있는 상태를 고정한다 — 자동으로 닫히면 경계 검증이 빗나간다.
  await page.evaluate(`import("/src/store/workbenchStore.ts").then((m) => m.setToastPaused(true))`);
  // 알림이 다시 누르라는 그 버튼을 덮지 않는다 — 덮으면 누를 자리가 알림에 가로채인다.
  // 가로 범위만 겹치고 세로로 떨어져 있으면 덮은 것이 아니므로 실제 교차 면적으로 본다.
  const overlap = await toastOverlap(page, second);
  expect(overlap && overlap.w * overlap.h).toBe(0);
  expect(await resumeClickTarget(page, second)).toBe("이어서 열기");
  // 버려진 자리에는 버튼이 그대로 남아 다시 누를 수 있다.
  await expect(pane(second).locator(".pane-overlay-resume")).toBeVisible();
  await expect(pane(second).getByRole("button", { name: "이어서 열기", exact: true })).toBeVisible();
  await expect.poll(() => panePhases(page), { timeout: 10_000 }).toBe("live,exited");
});

test("대기 중 창을 직접 닫으면 알리지 않는다", async ({ page }) => {
  const [first, second] = await twoEndedPanes(page);
  const pane = (leafId: string) => page.locator(`[data-leaf-id="${leafId}"]`);

  await startFirstAndHoldSecond(page, first, second);

  // 사용자가 직접 고른 일이다 — 버려진 이어서 열기에 다시 누르라는 안내를 띄우지 않는다.
  await pane(second).getByRole("button", { name: "닫기", exact: true }).click();
  await expect(page.locator(".terminal-pane")).toHaveCount(1);
  await expect(page.locator(".toast", { hasText: "창 상태가 바뀌어" })).toHaveCount(0);
});
