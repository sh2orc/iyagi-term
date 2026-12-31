import { expect, test, type Page } from "@playwright/test";
import type { MockDaemonClient } from "../../src/features/daemon/mockClient";
import { prepare } from "../mission-ui/helpers";

// 데몬과의 연결이 1분쯤 끊기면 창은 "세션에 연결하지 못했습니다"로 바뀌고 계속 다시 잇는다. 터미널은 끝나지 않았다:
// 그동안 자동 입력에서 고른 대상이 "종료되어 뺐습니다"로 사라지거나 다른 탭이 "끝난 터미널이 있습니다"로 보이면 안 된다.
const ENDED_BADGE = "끝난 터미널이 있습니다";
const REMOVED = /종료되어 선택에서 뺐습니다/;
const WAIT = /다시 연결될 때까지 기다리거나/;

async function openThreeTerminals(page: Page) {
  await prepare(page);
  await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  for (let i = 0; i < 2; i++) {
    // 새 탭 단추의 클릭이 반영되지 않은 실행이 있었다(WebKit, 6회 중 1회) — 빈 탭이 보일 때까지 다시 누른다.
    await expect(async () => {
      await page.getByTestId("new-tab-button").click();
      await expect(page.locator(".empty-actions button").first()).toBeVisible({ timeout: 2_000 });
    }).toPass();
    await page.locator(".empty-actions button").first().click();
    await expect(page.locator(".xterm-helper-textarea:focus")).toHaveCount(1);
  }
  await expect(page.locator('[role="tab"][data-tab-id]')).toHaveCount(3);
}

// 연결 점검은 두 함수가 모두 있을 때 돈다. 끊긴 동안의 재접속은 실제 클라이언트처럼 거절된다.
const breakConnection = (page: Page) => page.evaluateHandle(() => {
  const client = window.__mockDaemon!.client;
  const state = { connected: false, available: false };
  client.transportStatus = async () => ({
    controlAlive: state.connected, dataAlive: state.connected, generation: state.connected ? 2 : 1, daemonOutdated: false,
  });
  client.reconnectTransport = async () => {
    if (!state.available) throw new Error("daemon connection closed");
    state.connected = true;
  };
  return state;
});

const phases = (page: Page) => page.evaluate(async () => {
  const path = "/src/store/workbenchStore.ts";
  return Object.values((await import(path)).useWorkbenchStore.getState().panes as Record<string, { phase: string }>).map(pane => pane.phase);
});

// 연결은 살아 있고(`generation`을 올리면 새로 맺어진 것으로 본다) `timesOut`인 동안 창을 다시 붙이는 요청만 시간 초과한다.
const liveConnectionWithSlowAttach = (page: Page) => page.evaluateHandle(async () => {
  const path = "/src/features/daemon/client.ts";
  const { RpcClientError } = await import(path);
  const client = window.__mockDaemon!.client;
  const state = { generation: 1, timesOut: false, attaches: 0 };
  client.transportStatus = async () => ({ controlAlive: true, dataAlive: true, generation: state.generation, daemonOutdated: false });
  client.reconnectTransport = async () => {};
  const attach = client.sessionAttach.bind(client);
  client.sessionAttach = async (params: Parameters<typeof attach>[0]) => {
    state.attaches += 1;
    if (state.timesOut) throw new RpcClientError("BUSY", "rpc timed out", true);
    return attach(params);
  };
  return state;
});

async function waitUntilFailed(page: Page) {
  // 조용한 재시도(2·2·4·8·16·32초)가 다 실패한 뒤에야 창이 실패로 바뀐다.
  for (let second = 0; second < 90 && !(await phases(page)).every(phase => phase === "failed"); second++) await page.clock.runFor(1000);
  expect(await phases(page)).toEqual(["failed", "failed", "failed"]);
}

test("연결이 1분 넘게 끊겨도 고른 자동 입력 대상을 끝난 터미널로 빼지 않고, 돌아오면 그대로 쓸 수 있다", async ({ page }) => {
  await page.clock.install();
  await openThreeTerminals(page);
  await page.locator(".automation-button").click();
  await page.locator('input[name="automation-target"][value="sessions"]').check();
  const items = page.locator(".automation-picker-item input");
  await expect(items).toHaveCount(3);
  await items.nth(0).check();
  await items.nth(1).check();
  await items.nth(2).uncheck();
  await page.locator("#automation-text").fill("continue");
  const chosen = page.locator(".automation-picker-item input:checked");
  await expect(chosen).toHaveCount(2);
  const names = await page.locator(".automation-picker-item:has(input:checked) .automation-picker-title").allTextContents();
  const submit = page.locator('.automation-form button[type="submit"]');
  await expect(submit).toBeEnabled();

  const connection = await breakConnection(page);
  await waitUntilFailed(page);
  // 고른 두 터미널은 그대로 고른 채로 남고, 끝났다는 안내 대신 기다리라는 안내가 뜬다.
  await expect(chosen).toHaveCount(2);
  expect(await page.locator(".automation-picker-item:has(input:checked) .automation-picker-title").allTextContents()).toEqual(names);
  await expect(page.locator(".automation-form")).not.toContainText(REMOVED);
  await expect(page.locator("#automation-submit-notice")).toHaveText(WAIT);
  // 연결이 없는 동안에는 만들 수 없다.
  await expect(submit).toBeDisabled();

  await connection.evaluate(state => { state.available = true; });
  await expect.poll(async () => { await page.clock.runFor(2000); return phases(page); }, { timeout: 60_000 }).toEqual(["live", "live", "live"]);
  // 돌아오면 세 터미널이 다시 보이고 고른 둘은 그대로다.
  await expect(items).toHaveCount(3);
  await expect(chosen).toHaveCount(2);
  expect(await page.locator(".automation-picker-item:has(input:checked) .automation-picker-title").allTextContents()).toEqual(names);
  await expect(page.locator(".automation-form")).not.toContainText(REMOVED);
  await expect(page.locator("#automation-submit-notice")).not.toHaveText(WAIT);
  await expect(submit).toBeEnabled();
});

test("연결이 1분 넘게 끊겨도 다른 탭을 끝난 터미널로 표시하지 않고, 보는 창에서 재시도하면 모두 돌아온다", async ({ page }) => {
  await page.clock.install();
  await openThreeTerminals(page);
  const badges = page.locator(".tab-badge-finished");
  const connection = await breakConnection(page);
  await waitUntilFailed(page);
  // 보는 창은 사유와 재시도를 보인다.
  const failure = page.locator(".pane-overlay-error");
  await expect(failure).toContainText("세션에 연결하지 못했습니다");
  await expect(badges).toHaveCount(0);

  await connection.evaluate(state => { state.available = true; });
  await failure.getByRole("button", { name: "재시도", exact: true }).click();
  await expect.poll(() => phases(page)).toEqual(["live", "live", "live"]);
  await expect(badges).toHaveCount(0);

  // 정말로 끝난 터미널의 탭에는 예전처럼 배지가 붙는다(정상 종료한 창은 스스로 닫히므로 오류 종료로 끝낸다).
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const { useWorkbenchStore } = await import(path);
    const state = useWorkbenchStore.getState();
    const other = state.tabs.find((tab: { id: string }) => tab.id !== state.activeTabId);
    (window.__mockDaemon!.client as MockDaemonClient).killSession(state.panes[other.root.id].sessionId, 1);
  });
  await expect(badges).toHaveCount(1);
  await expect(badges).toHaveText(ENDED_BADGE);
});

test("원격 호스트 재접속이 1분 넘게 실패해도 그 터미널의 탭을 끝난 터미널로 표시하지 않는다", async ({ page }) => {
  await page.clock.install();
  await prepare(page);
  await page.evaluate(() => window.__mockHosts!.add("host-a", "Host A"));
  await page.locator(".shell-picker .host-select").selectOption("host-a");
  await page.locator(".shell-picker > button.primary:not(.shell-picker-toggle)").click();
  const pane = page.locator(".terminal-pane").filter({ has: page.locator(".host-badge", { hasText: "Host A" }) });
  await expect(pane.locator('.pane-body[data-phase="live"]')).toBeVisible();
  // 원격 터미널이 있는 탭을 떠난다 — 배지는 보고 있지 않은 탭에만 붙는다.
  const tabs = page.locator('[role="tab"][data-tab-id]');
  await expect(async () => {
    await page.getByTestId("new-tab-button").click();
    await expect(tabs).toHaveCount(2, { timeout: 2_000 });
  }).toPass();
  const badges = page.locator(".tab-badge-finished");
  const remote = () => page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const panes = Object.values((await import(path)).useWorkbenchStore.getState().panes as Record<string, { hostId?: string; phase: string; reconnecting?: boolean }>);
    const pane = panes.find(item => item.hostId === "host-a")!;
    return { phase: pane.phase, reconnecting: pane.reconnecting === true };
  });

  await page.evaluate(() => {
    const hosts = window.__mockHosts!;
    const client = hosts.client("host-a");
    const snapshot = client.systemSnapshot.bind(client);
    client.systemSnapshot = async () => {
      if (!(await client.transportStatus!()).controlAlive) throw new Error("transport closed");
      return snapshot();
    };
    hosts.setConnected("host-a", false);
  });
  // 처음 다섯 번은 조용히 다시 잇고 여섯 번째 실패부터 실패 화면이다(multi-host.spec.ts와 같은 간격).
  for (const delay of [2000, 2000, 4000, 8000, 16000, 32000]) await page.clock.fastForward(delay);
  await expect.poll(remote).toEqual({ phase: "failed", reconnecting: true });
  await expect(badges).toHaveCount(0);
  // 그 탭으로 가면 창은 끝났다고 하지 않고 연결을 기다린다고 말한다.
  await tabs.first().click();
  await expect(pane.locator(".pane-owner[role=status]")).toContainText("연결 대기");
  await tabs.nth(1).click();
  await expect(badges).toHaveCount(0);

  await page.evaluate(() => window.__mockHosts!.setConnected("host-a", true));
  // 다음 자동 재접속은 길게는 60초 뒤다.
  await page.clock.fastForward(60_000);
  await expect.poll(async () => { await page.clock.runFor(500); return remote(); }).toEqual({ phase: "live", reconnecting: false });
  await expect(badges).toHaveCount(0);

  // 원격 터미널이 정말로 끝나면 예전처럼 배지가 붙는다.
  await page.evaluate(async () => {
    const path = "/src/store/workbenchStore.ts";
    const panes = Object.values((await import(path)).useWorkbenchStore.getState().panes as Record<string, { hostId?: string; sessionId: string }>);
    (window.__mockHosts!.client("host-a") as MockDaemonClient).killSession(panes.find(item => item.hostId === "host-a")!.sessionId, 1);
  });
  await expect(badges).toHaveCount(1);
  await expect(badges).toHaveText(ENDED_BADGE);
});

test("연결은 살아 있고 창 다시 붙기만 1분 넘게 시간 초과해도 다른 탭을 끝난 터미널로 표시하지 않는다", async ({ page }) => {
  await page.clock.install();
  await openThreeTerminals(page);
  const badges = page.locator(".tab-badge-finished");
  const link = await liveConnectionWithSlowAttach(page);
  // 창이 붙은 지 10초가 지난 평소 상태에서 시작한다.
  await page.clock.runFor(15_000);
  expect(await phases(page)).toEqual(["live", "live", "live"]);
  await link.evaluate(state => { state.generation = 2; state.timesOut = true; });
  // 여덟 번까지는 조용히 다시 붙고(1·2·4·8·15·15·15·15초) 아홉 번째 실패부터 사유를 보인다.
  for (let second = 0; second < 120 && !(await phases(page)).every(phase => phase === "failed"); second++) await page.clock.runFor(1000);
  expect(await phases(page)).toEqual(["failed", "failed", "failed"]);
  const failure = page.locator(".pane-overlay-error");
  await expect(failure).toContainText("rpc timed out");
  await expect(badges).toHaveCount(0);
  // 실패 화면이 뜬 뒤에도 스스로 계속 붙는다.
  const before = await link.evaluate(state => state.attaches);
  await page.clock.runFor(16_000);
  expect(await link.evaluate(state => state.attaches)).toBeGreaterThan(before);
  await expect(badges).toHaveCount(0);

  await link.evaluate(state => { state.timesOut = false; });
  await expect.poll(async () => { await page.clock.runFor(2000); return phases(page); }).toEqual(["live", "live", "live"]);
  await expect(failure).toHaveCount(0);
  await expect(badges).toHaveCount(0);
});

test("붙은 지 얼마 안 된 창의 다시 붙기가 지연돼도 재시도를 멈추지 않고 모두 돌아온다", async ({ page }) => {
  await page.clock.install();
  await openThreeTerminals(page);
  const link = await liveConnectionWithSlowAttach(page);
  // 연결 점검이 지금의 연결을 기준으로 잡게 한 뒤, 창이 붙은 지 10초가 되기 전에 다시 붙기가 지연되기 시작한다.
  await page.clock.runFor(2500);
  await link.evaluate(state => { state.generation = 2; state.timesOut = true; });
  // 창이 붙은 지 10초째("정상으로 10초를 버텼다"는 타이머의 만료)를 지나는 20초.
  for (let second = 0; second < 20; second++) await page.clock.runFor(1000);
  expect(await phases(page)).toEqual(["replaying", "replaying", "replaying"]);
  // 창마다 복구 직후와 1·2·4·8초 뒤, 다섯 번 붙으려 했다 — 다음 재시도가 지워지면 세 번에서 멈춘다.
  expect(await link.evaluate(state => state.attaches)).toBeGreaterThanOrEqual(15);

  await link.evaluate(state => { state.timesOut = false; });
  // 다음 재시도는 길게는 15초 뒤다.
  await page.clock.runFor(16_000);
  await expect.poll(async () => { await page.clock.runFor(500); return phases(page); }).toEqual(["live", "live", "live"]);
  await expect(page.locator(".pane-overlay-error")).toHaveCount(0);
});
