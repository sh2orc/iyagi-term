import { expect, test, type Page } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

/**
 * 셸이 0이 아닌 코드로 끝나면 초점이 끝난 터미널의 입력 칸에 남았다 — 타자는 조용히 버려지고, Tab도 터미널이
 * 삼켜 "새 세션으로 다시 시작"·"닫기"에 키보드로 갈 수 없었다. 이제 초점이 다시 시작 단추로 가서 Enter 한 번으로
 * 새 셸이 뜨고, 초점은 그 새 터미널로 돌아와 바로 입력된다. 초점이 없는 창이 끝나면 초점을 빼앗지 않는다.
 */

type Recorded = { session: string; data: string };

async function recordInput(page: Page): Promise<void> {
  await page.evaluate(() => {
    const client = window.__mockDaemon!.client as unknown as {
      sessionInput: (params: { session_id: string; data_b64: string }) => Promise<unknown>;
    };
    const original = client.sessionInput.bind(client);
    const log: Recorded[] = [];
    (window as unknown as { __received: Recorded[] }).__received = log;
    client.sessionInput = async (params) => {
      log.push({ session: params.session_id, data: atob(params.data_b64) });
      return original(params);
    };
  });
}

const panes = (page: Page) => page.evaluate(() => import("/src/store/workbenchStore.ts").then((m) => {
  const state = m.useWorkbenchStore.getState();
  return { focused: state.focusedLeafId!, sessions: Object.fromEntries(Object.values(state.panes).map((pane) => [pane.leafId, pane.sessionId!])) };
}));

const kill = (page: Page, sessionId: string) =>
  page.evaluate((id) => (window.__mockDaemon!.client as unknown as { killSession(id: string, code: number): void }).killSession(id, 1), sessionId);

test("초점 터미널의 셸이 끝나면 Enter 한 번으로 다시 시작해 바로 입력하고, 다른 창이 끝나도 초점을 빼앗지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  await recordInput(page);
  const before = await panes(page);
  await page.locator(".xterm-helper-textarea").first().focus();

  await kill(page, before.sessions[before.focused]);
  const restart = page.getByRole("button", { name: "새 세션으로 다시 시작" });
  await expect(restart).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const after = await panes(page);
  expect(after.sessions[after.focused]).not.toBe(before.sessions[before.focused]);
  await expect(page.locator(".xterm-helper-textarea").first()).toBeFocused();
  await page.keyboard.type("pwd");
  await expect.poll(() => page.evaluate((id) => (window as unknown as { __received: Recorded[] }).__received
    .filter((entry) => entry.session === id).map((entry) => entry.data).join(""), after.sessions[after.focused])).toBe("pwd");

  // 옆 창을 열고(초점은 새 창) 초점이 없는 원래 창이 끝나도 초점은 새 창에 남는다.
  const darwin = await page.evaluate(async () => (await import("/src/features/terminal/shortcuts.ts")).currentPlatform() === "darwin");
  await page.keyboard.press(darwin ? "Meta+d" : "Control+Shift+d");
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(2);
  const split = await panes(page);
  const other = Object.keys(split.sessions).find((leafId) => leafId !== split.focused)!;
  const focusedTerminal = page.locator(`[data-leaf-id="${split.focused}"] .xterm-helper-textarea`);
  await expect(focusedTerminal).toBeFocused();
  await kill(page, split.sessions[other]);
  await expect(page.locator('.pane-body[data-phase="exited"]')).toHaveCount(1);
  await expect(focusedTerminal).toBeFocused();
});

test("셸 재시작 시 BUSY 거절과 rpc_deadline 응답 유실의 화면·재시도 설명을 구분한다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toBeVisible();
  const before = await panes(page);
  await kill(page, before.sessions[before.focused]);
  const restart = page.getByRole("button", { name: "새 세션으로 다시 시작" });
  await expect(restart).toBeFocused();
  await page.evaluate(async () => {
    const { RpcClientError } = await import("/src/features/daemon/client.ts");
    const client = window.__mockDaemon!.client;
    const launch = client.workloadLaunch.bind(client);
    let first = true;
    client.workloadLaunch = async request => {
      if (first) {
        first = false;
        throw new RpcClientError("BUSY", "no slot", true);
      }
      await launch(request);
      throw new RpcClientError("BUSY", "rpc timed out", true, { reason_code: "rpc_deadline" });
    };
  });

  const alert = page.locator('.pane-body[data-phase="failed"]').getByRole("alert");
  const message = alert.locator("p");
  const retry = alert.getByRole("button", { name: "재시도", exact: true });
  const rejected = "세션 시작에 실패했습니다";
  const uncertain = "터미널이 시작됐는지 확인할 수 없습니다. 새로 시작하기 전에 해당 호스트의 터미널 목록을 확인하세요.";
  const checkGuidance = async (expected: string, excluded: RegExp) => {
    await expect(message).toBeVisible();
    await expect(message).toHaveText(expected);
    await expect(alert).not.toContainText(excluded);
    await expect(retry).toHaveAccessibleDescription(expected);
    await expect(retry).not.toHaveAccessibleDescription(excluded);
  };

  await restart.press("Enter");
  await checkGuidance(`${rejected} (BUSY): no slot`, /시작됐는지 확인할 수 없습니다|호스트의 터미널 목록을 확인하세요/);
  await retry.press("Enter");
  await checkGuidance(`${uncertain} (BUSY): rpc timed out`, /세션 시작에 실패했습니다/);
});

test("백그라운드에서 종료된 탭으로 돌아오면 재시작 단추에 초점이 가고 새 세션으로 입력된다", async ({ page }) => {
  await prepare(page);
  const pane = page.locator(".pane-body:visible");
  await expect(pane).toHaveAttribute("data-phase", "live");
  const first = await panes(page);
  await page.getByTestId("new-tab-button").click();
  await page.locator(".empty-actions button").first().click();
  await expect(pane).toHaveAttribute("data-phase", "live");
  const input = pane.locator(".xterm-helper-textarea").first();
  await expect(input).toBeFocused();

  await kill(page, first.sessions[first.focused]);
  await expect.poll(() => page.evaluate(async (leafId) => {
    const { useWorkbenchStore } = await import("/src/store/workbenchStore.ts");
    return useWorkbenchStore.getState().panes[leafId]?.phase;
  }, first.focused)).toBe("exited");
  await expect(pane).toHaveAttribute("data-phase", "live");
  await expect(input).toBeFocused();

  await page.getByRole("tablist").getByRole("tab").first().click();
  await expect(pane).toHaveAttribute("data-phase", "exited");
  await expect(pane.getByRole("button", { name: "새 세션으로 다시 시작" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(pane).toHaveAttribute("data-phase", "live");
  const after = await panes(page);
  const session = after.sessions[after.focused];
  expect(session).not.toBe(first.sessions[first.focused]);
  await expect(input).toBeFocused();
  await recordInput(page);
  await page.keyboard.type("x");
  await expect.poll(() => page.evaluate(() => (window as unknown as { __received: Recorded[] }).__received))
    .toEqual([{ session, data: "x" }]);
});
