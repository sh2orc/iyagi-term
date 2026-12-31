import { expect, test } from "@playwright/test";
import { prepare } from "../mission-ui/helpers";

test("연결을 다시 잇는 터미널을 관제 카드에서도 화면 복원이 아니라 다시 연결 중으로 적는다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  const pane = page.locator(".pane-body");
  await expect(pane).toHaveAttribute("data-phase", "live");
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const state = { connected: false, available: false };
    client.transportStatus = async () => ({
      controlAlive: state.connected, dataAlive: true, generation: state.connected ? 2 : 1, daemonOutdated: false,
    });
    client.reconnectTransport = async () => {
      if (!state.available) throw new Error("mock offline");
      state.connected = true;
    };
    return state;
  });
  await page.clock.fastForward(3000);
  await expect(pane.locator('.pane-overlay[role="status"]')).toContainText("다시 연결 중");
  // 창 머리글과 관제 카드는 같은 규칙에서 같은 말을 받는다.
  await expect(page.locator(".pane-state")).toHaveText("다시 연결 중…");

  await page.getByRole("button", { name: "터미널 관제", exact: true }).click();
  const card = page.locator(".terminal-overview").getByRole("article");
  const state = card.locator("[data-phase]");
  // 단계는 그대로 화면 복원(replaying)이다 — 필터와 색은 단계를 따른다.
  await expect(state).toHaveAttribute("data-phase", "replaying");
  await expect(state).toHaveText("다시 연결 중…");
  await expect(card.getByRole("button")).toHaveAccessibleName(/^터미널로 이동 · .+/);
  await expect(card.getByRole("button")).toHaveAccessibleDescription("다시 연결 중…");

  await probe.evaluate(state => { state.available = true; });
  await page.clock.fastForward(5000);
  await expect(state).toHaveText("실행 중");
  await expect(card.getByRole("button")).toHaveAccessibleDescription("실행 중");
});

test("상태 조회만 실패한 터미널을 관제 카드에서도 연결 해제로 단정하지 않는다", async ({ page }) => {
  await prepare(page);
  await expect(page.locator('.pane-body[data-phase="live"]')).toHaveCount(1);
  const probe = await page.evaluateHandle(() => {
    const client = window.__mockDaemon!.client;
    const state = { checks: 0, fail: false, release: () => {} };
    let hold: Promise<void> | undefined;
    client.transportStatus = async () => {
      state.checks++;
      if (state.fail) {
        state.fail = false;
        hold = new Promise(resolve => { state.release = resolve; });
        throw new Error("status timeout");
      }
      // 첫 실패 뒤의 조회는 풀어 줄 때까지 답하지 않는다 — 실패가 쌓여 실패 화면으로 넘어가지 않게 한다.
      await hold;
      return { controlAlive: true, dataAlive: true, generation: 1, daemonOutdated: false };
    };
    // 연결 점검은 두 함수가 모두 있을 때만 돈다.
    client.reconnectTransport = async () => undefined;
    return state;
  });
  await expect.poll(() => probe.evaluate(state => state.checks)).toBeGreaterThan(0);
  await probe.evaluate(state => { state.fail = true; });
  await expect(page.locator(".pane-state")).toHaveText("연결 상태 확인 실패");

  await page.getByRole("button", { name: "터미널 관제", exact: true }).click();
  const card = page.locator(".terminal-overview").getByRole("article");
  const state = card.locator("[data-phase]");
  await expect(state).toHaveAttribute("data-phase", "detached");
  await expect(state).toHaveText("연결 상태 확인 실패");
  await expect(card.getByRole("button")).toHaveAccessibleDescription("연결 상태 확인 실패");

  await probe.evaluate(state => state.release());
  await expect(state).toHaveText("실행 중");
});
