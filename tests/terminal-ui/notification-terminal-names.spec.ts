import { expect, test, type Locator, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

/**
 * 알림 센터가 터미널을 부르는 이름 — 같은 탭에 같은 제목의 터미널이 둘일 때, 하나를 탭에서 빼기 전과 뒤.
 *
 * 예전에는 벨 알림이 제목만 적어 두 터미널의 알림이 똑같이 읽혔고, 순번이 붙는 자동 입력 알림은 같은 제목의
 * 터미널을 닫으면 먼저 쌓인 알림의 "#n"이 다른 터미널을 가리켰다. 지금은 알림이 그 터미널의 지금 이름으로 보이고,
 * 탭에서 뺀 터미널의 알림은 빠지기 직전의 이름에 닫힘 표시가 붙는다.
 *
 * CLI 훅 알림(제목이 CLI의 글이다)과 작업 종료 알림(작업을 실행할 때의 제목만 적었다)에는 터미널 이름이 없어, 같은
 * 글의 알림이 여러 터미널에서 오면 가릴 수 없었고 터미널을 닫은 뒤에는 어느 터미널의 일이었는지 남지 않았다.
 */

/** 첫 탭에 놓인 순서대로 본 [세션, 탭 이름]. */
function placed(page: Page): Promise<{ sessions: string[]; tab: string }> {
  return page.evaluate(async () => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const { listLeaves } = await import("/src/features/terminal/splitTree.ts");
    const { tabs, panes } = useWorkbenchStore.getState();
    const tab = tabs.find((candidate) => candidate.kind === "terminal" && candidate.root)!;
    return {
      sessions: listLeaves(tab.root!).flatMap((leaf) => panes[leaf.id]?.sessionId ?? []),
      tab: tab.title,
    };
  });
}

async function emit(page: Page, sessionId: string, text: string): Promise<void> {
  await page.evaluate(({ sessionId, text }) => {
    (window.__mockDaemon!.client as MockDaemonClient).emitProgramOutput(sessionId, new TextEncoder().encode(text));
  }, { sessionId, text });
}

/** 알림 패널의 제목들 — 최신이 앞. 읽고 나서 패널을 닫는다. */
async function rowTitles(page: Page): Promise<string[]> {
  await page.locator(".notif-bell").click();
  await expect(page.locator(".notif-panel")).toBeVisible();
  const titles = await page.locator(".notif-panel .notif-item .notif-title").allTextContents();
  await page.locator(".notif-bell").click();
  await expect(page.locator(".notif-panel")).toHaveCount(0);
  return titles;
}

/** 터미널 창을 닫는다 — 확인 창이 뜨면 터미널도 끝낸다. */
async function closePane(page: Page, pane: Locator): Promise<void> {
  const panes = page.locator(".terminal-pane");
  const count = await panes.count();
  await pane.locator(".pane-close").click();
  const confirm = page.locator('[role="dialog"][data-kind="close-panes"]');
  await expect.poll(async () => await confirm.count() > 0 || await panes.count() < count).toBe(true);
  if (await confirm.count() > 0) {
    // 창을 연 누름에 이어진 누름으로 읽히지 않게 잠시 쉰다(확인 창은 0.5초 안의 이어진 누름을 무시한다).
    await page.waitForTimeout(600);
    await confirm.getByRole("button", { name: "터미널도 종료" }).click();
  }
  await expect(panes).toHaveCount(count - 1);
}

test("같은 제목의 두 터미널이 낸 벨 알림은 탭과 순번으로 구별되고, 하나를 닫은 뒤에도 어느 터미널의 알림인지 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const { sessions: [first, second], tab } = await placed(page);

  // 두 터미널에 같은 제목을 준다(OSC 0).
  for (const sessionId of [first, second]) await emit(page, sessionId, "\x1b]0;빌드\x07");
  await expect(page.locator(".terminal-pane .pane-title").filter({ hasText: "빌드" })).toHaveCount(2);

  // 다른 탭을 보는 동안 두 터미널이 차례로 벨을 울린다.
  await page.getByTestId("new-tab-button").click();
  await expect(page.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
  await emit(page, second, "done\x07\r\n");
  await expect(page.locator(".notif-bell .notif-count")).toHaveText("1");
  await emit(page, first, "done\x07\r\n");
  await expect(page.locator(".notif-bell .notif-count")).toHaveText("2");
  expect(await rowTitles(page)).toEqual([`${tab} · 빌드 #1`, `${tab} · 빌드 #2`]);

  // 첫 터미널을 탭에서 뺀다. 남은 터미널은 제목만으로 구별되고, 뺀 터미널의 알림은 빠지기 직전의 이름으로 남는다.
  await page.getByRole("tab").nth(0).click();
  await closePane(page, page.locator(".terminal-pane").first());
  expect(await rowTitles(page)).toEqual([`${tab} · 빌드 #1 (닫힘)`, "빌드"]);

  // 닫힌 터미널의 알림을 누르면 갈 곳이 없다고 알린다 — 이름에 적힌 대로다.
  await page.locator(".notif-bell").click();
  await page.locator(".notif-panel .notif-item > button").first().click();
  await expect(page.locator(".toast, [role='status']").filter({ hasText: "그 터미널은 닫혀 있습니다" }).first()).toBeVisible();
});

/** 데몬(mock)이 그 터미널의 CLI 훅에서 받은 승인 요청을 흘린다 — 글은 어느 터미널이든 같다. */
async function hook(page: Page, sessionId: string, id: string): Promise<void> {
  await page.evaluate(({ sessionId, id }) => {
    (window.__mockDaemon!.client as MockDaemonClient).pushIntervention({
      reported_at: new Date().toISOString(), report_id: id, kind: "permission", title: "Codex needs your approval",
      source: "hook", pty_session_id: sessionId,
    });
  }, { sessionId, id });
}

/** 데몬(mock)이 그 터미널의 관리 작업이 성공으로 끝났다고 알린다. */
async function finish(page: Page, sessionId: string): Promise<void> {
  await page.evaluate(async (sessionId) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    const workload = useWorkbenchStore.getState().workloadBySession.get(sessionId)!;
    (window.__mockDaemon!.client as unknown as { emit(event: unknown): void })
      .emit({ kind: "workload.changed", payload: { ...workload, mode: "managed", state: "SUCCEEDED" } });
  }, sessionId);
}

test("같은 글의 훅 알림과 작업 종료 알림도 어느 터미널의 일인지 보이고, 그 터미널을 닫은 뒤에도 남는다", async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await prepare(page);
  const live = page.locator('.pane-body[data-phase="live"]');
  await expect(live).toHaveCount(1);
  const darwin = await page.evaluate(async () =>
    (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.locator(".terminal-view").first().click();
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(live).toHaveCount(2);
  const { sessions: [first, second], tab } = await placed(page);
  for (const sessionId of [first, second]) await emit(page, sessionId, "\x1b]0;빌드\x07");
  await expect(page.locator(".terminal-pane .pane-title").filter({ hasText: "빌드" })).toHaveCount(2);

  // 다른 탭을 보는 동안 두 터미널의 CLI가 같은 글로 승인을 청하고, 첫 터미널의 작업이 끝난다.
  await page.getByTestId("new-tab-button").click();
  await expect(page.getByRole("tab").nth(1)).toHaveAttribute("aria-selected", "true");
  await hook(page, second, "report-second");
  await hook(page, first, "report-first");
  await expect(page.locator(".notif-bell .notif-count")).toHaveText("2");
  await finish(page, first);
  await expect(page.locator(".notif-bell .notif-count")).toHaveText("3");
  expect(await rowTitles(page)).toEqual([
    `${tab} · 빌드 #1 — 성공`, `${tab} · 빌드 #1 · Codex needs your approval`, `${tab} · 빌드 #2 · Codex needs your approval`,
  ]);

  // 첫 터미널을 탭에서 뺀다 — 그 터미널의 두 알림은 빠지기 직전의 이름으로, 남은 터미널의 알림은 지금 이름으로.
  await page.getByRole("tab").nth(0).click();
  await closePane(page, page.locator(".terminal-pane").first());
  expect(await rowTitles(page)).toEqual([
    `${tab} · 빌드 #1 (닫힘) — 성공`, `${tab} · 빌드 #1 (닫힘) · Codex needs your approval`, "빌드 · Codex needs your approval",
  ]);
});
